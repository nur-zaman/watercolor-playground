import { computed, effect, signal } from '@preact/signals';
import type { AppStore } from '../app/store';
import { persisted } from '../app/persisted';
import { showToast } from '../app/toast';
import { seededRandom, type DocumentSnapshot, type LayerId, type Params, type WholeDoc, type StrokeFrame, type StrokeHeader, type Tool } from '../engine/Engine';
import { PAPERS } from '../engine/papers';
import type { Pigment } from '../engine/spectral';
import { EDGE_CAP, fillSpeed, type FillSettings, type FillStore, type SharedFill } from '../fill/FillStore';
import { distanceField } from '../fill/region';
import { FORMAT_VERSION, readProject, writeProject, type ProjectData } from '../project/format';
import { binaryFrame, growLayer, packMask, readBinaryFrame, shrinkLayer, unpackMask, type PackedMask } from './wire';

// Painting together. Every device runs its own simulation; what travels is the input:
// stroke samples frame by frame (with the seed of their jitter), fills, Dry and the
// shared water settings. The sims drift apart a little (float GPUs, frame timing), so
// once the paper has settled the host sends its whole sheet and the others swap it in.
// Anyone who joins gets the host's sheet first, then the strokes that came after it.

export interface Peer { id: string; name: string; color: number; role: 'painter' | 'spectator' }
export type CollabStatus = 'off' | 'connecting' | 'joining' | 'live' | 'reconnecting';

/** Cursor colours, indexed by Peer.color (assigned by the room). */
export const PEER_COLORS = ['#d0306a', '#0e5a9c', '#e08a00', '#0b6e5a', '#6b3fa0', '#a0522d', '#2a8fbd', '#5c7d1e'];

/** The water settings every painter shares: they drive the one simulation of the sheet. */
const SIM_KEYS = ['flow', 'bleed', 'dry', 'edge', 'granulation'] as const;
type SimParams = Pick<Params, (typeof SIM_KEYS)[number]>;

/** Rooms are always this sheet, so every device can hold it and nobody's window decides. */
export const ROOM_SIZE: [number, number] = [1600, 1200];
const ROOM_PAPER = 'cold';

const FLUSH_MS = 40;           // stroke frames are batched this long before they are sent
const CURSOR_MS = 50;
const CHUNK = 256 * 1024;      // painting bytes per binary message
const SETTLE_MS = 1500;        // the sheet must be still this long before the host resyncs it
const JOIN_WAIT_MS = 3000;     // longest the host waits for strokes in flight before sending its sheet to a joiner
const JOIN_TIMEOUT_MS = 20000;

interface Cursor { x: number; y: number; tool: string; brush: string; hex: string }

type Op =
  | { k: 'stroke'; sid: number; h: StrokeHeader; f: StrokeFrame[] }
  | { k: 'fill'; mask: PackedMask; px: number; py: number; seed: number; settings: FillSettings; pigment: number[]; load: number }
  | { k: 'dry' }
  | { k: 'sim'; p: SimParams };
type OpMsg = Op & { t: 'op'; seq: number; from: string };

interface SnapHeader { to: string; k: 'snap'; from: string; sid: string; i: number; n: number; reason: 'join' | 'resync'; seen: Record<string, number> }

type ServerMsg =
  | { t: 'welcome'; me: Peer; peers: Peer[]; host: string | null }
  | { t: 'join'; peer: Peer }
  | { t: 'leave'; id: string }
  | { t: 'peer'; peer: Peer }
  | { t: 'host'; id: string | null }
  | { t: 'need'; id: string }
  | { t: 'want'; from: string }
  | { t: 'pong' }
  | OpMsg
  | ({ t: 'cur'; from: string } & (Cursor | { x: null }));

const roomFromHash = () => location.hash.match(/room=([a-z0-9]{4,32})/)?.[1] ?? null;
const newRoomId = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
const pigmentFrom = (a: number[]): Pigment => ({ coeffs: new Float32Array(a.slice(0, 7)), white: a[7] ?? 0 });

export class CollabStore {
  readonly status = signal<CollabStatus>('off');
  readonly room = signal<string | null>(null);
  readonly me = signal<Peer | null>(null);
  readonly peers = signal<Peer[]>([]);
  readonly host = signal<string | null>(null);
  readonly cursors = signal<Record<string, Cursor>>({});
  readonly profile = persisted('watercolor.profile', { name: '' }, v => ({ name: String(v.name ?? '').slice(0, 24) }));
  /** The name dialog is open; the action waits for it. */
  readonly askName = signal<null | 'start' | 'join'>(null);
  /** Bytes of the painting received so far while joining (0..1), or null. */
  readonly receiving = signal<number | null>(null);

  readonly active = computed(() => this.status.value !== 'off');
  readonly spectating = computed(() => this.me.value?.role === 'spectator');
  readonly isHost = computed(() => !!this.me.value && this.host.value === this.me.value.id);
  readonly link = computed(() => (this.room.value ? `${location.origin}${location.pathname}#room=${this.room.value}` : ''));

  private ws: WebSocket | null = null;
  private wanted = false;                       // we mean to be in the room (reconnect if dropped)
  private retry = 0;
  private retryTimer = 0;
  private seq = 0;                              // our last op
  private applied: Record<string, number> = {}; // the last op of each peer we have applied
  private pending: OpMsg[] | null = null;       // ops held back until the joining sheet arrives
  private joinTimer = 0;
  private batches = new Map<number, { h: StrokeHeader; f: StrokeFrame[] }>();
  private flushTimer = 0;
  private incoming = new Map<string, { from: string; parts: Uint8Array[]; got: number; header: SnapHeader }>();
  private dirty = false;                        // painted since the last resync
  private idleSince = 0;
  private settleTimer = 0;
  private remoteSim = false;
  private lastSim: SimParams | null = null;
  private simTimer = 0;
  private cursorAt = 0;
  private cursorShown = false;
  private disposers: (() => void)[] = [];

  constructor(private app: AppStore, canvas: HTMLCanvasElement) {
    const engine = app.engine;
    engine.resolveBrush = id => app.builtIn.find(b => b.id === id);
    app.panelTool<FillStore>('fill').onShare = f => void this.shareFill(f);

    // the water settings belong to the room: send ours when they change
    this.disposers.push(effect(() => {
      const p = app.params.value;
      const sim = Object.fromEntries(SIM_KEYS.map(k => [k, p[k]])) as SimParams;
      const same = this.lastSim && SIM_KEYS.every(k => this.lastSim![k] === sim[k]);
      this.lastSim = sim;
      if (same || this.remoteSim || this.status.peek() !== 'live') return;
      clearTimeout(this.simTimer);
      this.simTimer = window.setTimeout(() => this.sendOp({ k: 'sim', p: this.lastSim! }), 80);
    }));

    const move = (e: PointerEvent) => this.cursorMove(e);
    const away = (e: PointerEvent) => { if (e.type === 'pointerleave' || e.pointerType === 'touch') this.cursorAway(); };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerdown', move);
    canvas.addEventListener('pointerleave', away);
    canvas.addEventListener('pointerup', away);
    this.disposers.push(() => {
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerdown', move);
      canvas.removeEventListener('pointerleave', away);
      canvas.removeEventListener('pointerup', away);
    });
    const onHash = () => {
      const id = roomFromHash();
      if (id && id !== this.room.peek()) this.join(id);
    };
    window.addEventListener('hashchange', onHash);
    this.disposers.push(() => window.removeEventListener('hashchange', onHash));
    // keep the socket from idling out behind proxies
    const ping = window.setInterval(() => this.send({ t: 'ping' }), 25000);
    this.disposers.push(() => clearInterval(ping));
    const id = roomFromHash();
    if (id) queueMicrotask(() => this.join(id));
    this.tick();
  }

  /* -------------------------------------------------------------- actions */

  /** Start a new room with the painting as it is (moved onto the room's sheet). */
  start() {
    if (!this.profile.peek().name) { this.askName.value = 'start'; return; }
    const id = newRoomId();
    history.replaceState(null, '', `#room=${id}`);
    this.connect(id);
  }

  /** Join the room in a link. The painting here is replaced by the room's. */
  join(id: string) {
    if (this.room.peek() === id && this.active.peek()) return;
    if (this.active.peek()) this.leave(false);
    this.room.value = id;
    if (!this.profile.peek().name) { this.askName.value = 'join'; return; }
    this.connect(id);
  }

  /** The name dialog was answered (or dismissed with null). */
  setName(name: string | null) {
    const action = this.askName.peek();
    this.askName.value = null;
    if (name === null) {
      if (action === 'join') { this.room.value = null; history.replaceState(null, '', location.pathname + location.search); }
      return;
    }
    this.profile.value = { name: name.trim().slice(0, 24) || 'Painter' };
    if (this.ws) this.send({ t: 'name', name: this.profile.peek().name });
    if (action === 'start') this.start();
    else if (action === 'join' && this.room.peek()) this.connect(this.room.peek()!);
  }

  leave(clearHash = true) {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(1000, 'leave'); } catch { /* already closed */ }
    this.reset();
    this.status.value = 'off';
    this.room.value = null;
    this.me.value = null;
    this.app.engine.shared = false;
    this.app.engine.interactive = true;
    if (clearHash) history.replaceState(null, '', location.pathname + location.search);
  }

  /** Hand the link to the share sheet (phones) or the clipboard. */
  async share() {
    const url = this.link.peek();
    if (!url) return;
    try {
      if (navigator.share && matchMedia('(pointer: coarse)').matches) { await navigator.share({ title: 'Paint with me', text: 'Paint watercolours with me', url }); return; }
    } catch (e) { if (e instanceof DOMException && e.name === 'AbortError') return; }
    try { await navigator.clipboard.writeText(url); showToast('Link copied'); } catch { showToast('Copy the link from the box'); }
  }

  peerName(id: string) { return this.peers.peek().find(p => p.id === id)?.name ?? 'Someone'; }

  /* ----------------------------------------------------------- connection */

  private connect(id: string) {
    this.wanted = true;
    this.room.value = id;
    this.status.value = this.status.peek() === 'reconnecting' ? 'reconnecting' : 'connecting';
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/room/${id}?name=${encodeURIComponent(this.profile.peek().name)}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onmessage = e => {
      if (ws !== this.ws) return;
      if (typeof e.data === 'string') this.onMessage(JSON.parse(e.data) as ServerMsg);
      else void this.onBinary(e.data as ArrayBuffer);
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.ws = null;
      this.reset();
      if (!this.wanted) return;
      this.status.value = 'reconnecting';
      const wait = Math.min(10000, 1000 * 2 ** this.retry++);
      this.retryTimer = window.setTimeout(() => { if (this.wanted && this.room.peek()) this.connect(this.room.peek()!); }, wait);
    };
  }

  /** Forget everything about the last connection (ids are per connection). */
  private reset() {
    clearTimeout(this.joinTimer);
    clearTimeout(this.flushTimer);
    clearTimeout(this.settleTimer);
    this.batches.clear();
    this.incoming.clear();
    this.pending = null;
    this.seq = 0;
    this.applied = {};
    this.peers.value = [];
    this.cursors.value = {};
    this.host.value = null;
    this.receiving.value = null;
    this.dirty = false;
  }

  private send(msg: object | ArrayBuffer) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(msg instanceof ArrayBuffer ? msg : JSON.stringify(msg));
  }

  private onMessage(m: ServerMsg) {
    switch (m.t) {
      case 'welcome': return this.welcome(m.me, m.peers, m.host);
      case 'join':
        this.peers.value = [...this.peers.peek(), m.peer];
        showToast(m.peer.role === 'spectator' ? `${m.peer.name} is watching` : `${m.peer.name} joined`);
        return;
      case 'leave': {
        const name = this.peerName(m.id);
        this.peers.value = this.peers.peek().filter(p => p.id !== m.id);
        const { [m.id]: _gone, ...rest } = this.cursors.peek();
        this.cursors.value = rest;
        for (const [k, v] of this.incoming) if (v.from === m.id) this.incoming.delete(k);
        showToast(`${name} left`);
        return;
      }
      case 'peer':
        if (m.peer.id === this.me.peek()?.id) {
          const was = this.me.peek()!.role;
          this.me.value = m.peer;
          if (was === 'spectator' && m.peer.role === 'painter') showToast('A seat opened up: you can paint now');
        } else this.peers.value = this.peers.peek().map(p => (p.id === m.peer.id ? m.peer : p));
        return;
      case 'host':
        this.host.value = m.id;
        // the host left before our sheet arrived: ask the new one, or carry on with what we have
        if (this.pending) {
          if (this.isHost.peek()) this.goLive([]);
          else if (m.id) this.send({ t: 'want', to: m.id });
        }
        return;
      case 'need': return void this.sendJoinSnapshot(m.id);
      case 'want': if (this.isHost.peek() && !this.pending) void this.sendJoinSnapshot(m.from); return;
      case 'op': return this.onOp(m);
      case 'cur': {
        const { t: _t, from, ...c } = m;
        const next = { ...this.cursors.peek() };
        if (c.x === null) delete next[from]; else next[from] = c as Cursor;
        this.cursors.value = next;
        return;
      }
    }
  }

  private welcome(me: Peer, peers: Peer[], host: string | null) {
    this.retry = 0;
    this.me.value = me;
    this.peers.value = peers;
    this.host.value = host;
    const { app } = this, engine = app.engine;
    for (const p of app.panelTools.values()) p.tool.stop();
    if (app.brush.peek().custom) app.chooseBrush(app.builtIn[0]);
    if (peers.length === 0) {
      // first in: the room starts from this painting, on the room's sheet
      engine.shared = false;
      const [w, h] = engine.docSize;
      if (w !== ROOM_SIZE[0] || h !== ROOM_SIZE[1]) app.setPaperSize({ preset: 'custom', w: ROOM_SIZE[0], h: ROOM_SIZE[1] });
      const paper = PAPERS.find(p => p.id === ROOM_PAPER)!;
      if (app.paper.peek().id !== paper.id) app.choosePaper(paper);
      engine.shared = true;
      this.status.value = 'live';
      this.lastSim = null;
    } else {
      engine.shared = true;
      this.pending = [];
      this.status.value = 'joining';
      this.joinTimer = window.setTimeout(() => {
        if (!this.pending) return;
        showToast('Could not fetch the painting; carrying on with yours');
        this.goLive([]);
      }, JOIN_TIMEOUT_MS);
    }
  }

  private goLive(ops: OpMsg[]) {
    clearTimeout(this.joinTimer);
    this.pending = null;
    this.receiving.value = null;
    this.status.value = 'live';
    for (const op of ops) this.apply(op);
  }

  /* ---------------------------------------------------------------- ops */

  private sendOp(op: Op) {
    if (this.status.peek() !== 'live' || this.spectating.peek()) return;
    this.dirty = true;
    this.send({ t: 'op', seq: ++this.seq, ...op });
  }

  private onOp(m: OpMsg) {
    if (this.pending) { this.pending.push(m); return; }
    this.apply(m);
  }

  private apply(m: OpMsg) {
    const engine = this.app.engine;
    this.applied[m.from] = Math.max(this.applied[m.from] ?? 0, m.seq);
    this.dirty = true;
    switch (m.k) {
      case 'stroke': engine.remoteFrames(`${m.from}:${m.sid}`, m.h, m.f); break;
      case 'dry': engine.fix(); break;
      case 'sim': {
        this.remoteSim = true;
        this.app.setParams(m.p);
        this.remoteSim = false;
        break;
      }
      case 'fill': void this.replayFill(m); break;
    }
  }

  /** Engine callback: a frame of a stroke painted here. Frames go out in small batches. */
  strokeFrame(id: number, header: StrokeHeader, frame: StrokeFrame) {
    if (this.status.peek() !== 'live' || this.spectating.peek()) return;
    let b = this.batches.get(id);
    if (!b) this.batches.set(id, (b = { h: header, f: [] }));
    b.f.push(frame);
    if (frame.end) this.flush();
    else if (!this.flushTimer) this.flushTimer = window.setTimeout(() => this.flush(), FLUSH_MS);
  }

  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = 0;
    for (const [sid, b] of this.batches) this.sendOp({ k: 'stroke', sid, h: b.h, f: b.f });
    this.batches.clear();
  }

  dry() { this.sendOp({ k: 'dry' }); }

  private async shareFill(f: SharedFill) {
    if (this.status.peek() !== 'live') return;
    const [w, h] = this.app.engine.docSize;
    const p = this.app.current.peek().pigment;
    const seq = ++this.seq;   // claimed now, so strokes painted while the mask packs keep their order
    const mask = await packMask(f.mask, w, h);
    this.dirty = true;
    this.send({ t: 'op', seq, k: 'fill', mask, px: f.px, py: f.py, seed: f.seed, settings: f.settings, pigment: [...p.coeffs, p.white], load: this.app.params.peek().load });
  }

  private async replayFill(m: Extract<OpMsg, { k: 'fill' }>) {
    const engine = this.app.engine;
    const [dw, dh] = engine.docSize;
    if (m.mask.w !== dw || m.mask.h !== dh) return;
    const mask = await unpackMask(m.mask);
    const region = distanceField(mask, dw, dh, m.px, m.py, EDGE_CAP, undefined, seededRandom(m.seed));
    const key = `${m.from}:fill:${m.seq}`;
    if (region.count < 4 || !engine.fillBegin(region.field, region.bbox, 'Fill', key)) return;
    const s = m.settings, style = { pigment: pigmentFrom(m.pigment), load: m.load };
    const maxDist = region.maxDist + engine.fillMargin;
    let from = -0.5, last = performance.now();
    const frame = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      const to = Math.min(maxDist, from + fillSpeed(s.speed) * dt);
      if (!engine.fillStep(from, to, { strength: s.strength, water: s.water, soft: s.soft * 40, paint: s.mode === 'paint' }, key, style)) return;
      from = to;
      if (to >= maxDist) engine.fillEnd(key); else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  /* ------------------------------------------------------------ presence */

  private cursorMove(e: PointerEvent) {
    if (this.status.peek() !== 'live' || this.spectating.peek()) return;
    const now = performance.now();
    if (now - this.cursorAt < CURSOR_MS) return;
    this.cursorAt = now;
    const { app } = this;
    const [x, y] = app.engine.clientToDoc(e.clientX, e.clientY);
    const tool = app.shownTool.peek() as Tool | string;
    this.cursorShown = true;
    this.send({ t: 'cur', x: +x.toFixed(4), y: +y.toFixed(4), tool, brush: app.brush.peek().name, hex: app.previewHex.peek() });
  }

  private cursorAway() {
    if (!this.cursorShown) return;
    this.cursorShown = false;
    this.send({ t: 'cur', x: null });
  }

  /* ----------------------------------------------------- sending the sheet */

  /** The painting (or just `part` of it) as bytes, and which ops it already holds. */
  private async encodeSheet(part?: WholeDoc): Promise<{ bytes: Uint8Array; seen: Record<string, number> }> {
    const { app } = this;
    const s = app.engine.snapshot();
    if (part) s.whole = part;
    const seen = { ...this.applied, [this.me.peek()!.id]: this.seq };
    const layers = Object.fromEntries(Object.entries(s.whole.layers).map(([k, v]) => [k, shrinkLayer(v, k === 'wet' ? 1 : 4)])) as Record<LayerId, Uint16Array>;
    const data: ProjectData = {
      header: {
        app: 'watercolor', version: FORMAT_VERSION, created: new Date().toISOString(),
        doc: { w: s.whole.w, h: s.whole.h, sizePreset: 'custom' },
        paper: s.paper,
        paint: { rect: s.whole.rect, ...s.wet },
        reference: null,
        tool: { params: app.params.peek(), hex: app.current.peek().hex, brushId: app.brush.peek().id },
        brushes: [], view: null, blobs: [],
      },
      layers, reference: null, thumbnail: null,
    };
    const bytes = new Uint8Array(await (await writeProject(data)).arrayBuffer());
    return { bytes, seen };
  }

  private sendSheet(to: string, reason: SnapHeader['reason'], bytes: Uint8Array, seen: Record<string, number>) {
    const sid = Math.random().toString(36).slice(2, 10);
    const n = Math.max(1, Math.ceil(bytes.length / CHUNK));
    for (let i = 0; i < n; i++) {
      const header: SnapHeader = { to, k: 'snap', from: this.me.peek()!.id, sid, i, n, reason, seen };
      this.send(binaryFrame(header, bytes.subarray(i * CHUNK, (i + 1) * CHUNK)));
    }
  }

  /** Someone joined: send them the sheet once the strokes already on their way here have landed. */
  private async sendJoinSnapshot(to: string) {
    const start = performance.now();
    while (this.app.engine.remoteBusy && performance.now() - start < JOIN_WAIT_MS) await new Promise(r => setTimeout(r, 100));
    if (!this.peers.peek().some(p => p.id === to)) return;
    const { bytes, seen } = await this.encodeSheet();
    this.sendSheet(to, 'join', bytes, seen);
  }

  /** Host: once the paper has settled after painting, send the sheet so everyone's matches again. */
  tick() {
    clearTimeout(this.settleTimer);
    this.settleTimer = window.setTimeout(() => this.tick(), 500);
    const engine = this.app.engine;
    if (!engine.idle) { this.idleSince = 0; return; }
    const now = performance.now();
    if (!this.idleSince) this.idleSince = now;
    if (!this.dirty || now - this.idleSince < SETTLE_MS) return;
    if (this.status.peek() !== 'live' || !this.isHost.peek() || this.peers.peek().length === 0) return;
    this.dirty = false;
    const part = engine.takeChanged();
    if (part?.rect) void this.encodeSheet(part).then(({ bytes, seen }) => this.sendSheet('*', 'resync', bytes, seen));
  }

  private async onBinary(data: ArrayBuffer) {
    const f = readBinaryFrame<SnapHeader>(data);
    if (!f || f.header.k !== 'snap') return;
    const h = f.header;
    let got = this.incoming.get(h.sid);
    if (!got) this.incoming.set(h.sid, (got = { from: h.from, parts: [], got: 0, header: h }));
    got.parts[h.i] = f.payload.slice();
    got.got++;
    if (h.reason === 'join' && this.pending) this.receiving.value = got.got / h.n;
    if (got.got < h.n) return;
    this.incoming.delete(h.sid);
    await this.receiveSheet(new Blob(got.parts as BlobPart[]), h);
  }

  private async receiveSheet(blob: Blob, h: SnapHeader) {
    const { app } = this, engine = app.engine;
    const me = this.me.peek();
    if (!me) return;
    if (h.reason === 'resync') {
      // only when nothing here has happened that the sheet does not hold, and nothing is moving
      if (this.pending || !engine.idle) return;
      if ((h.seen[me.id] ?? 0) !== this.seq) return;
      for (const p of this.peers.peek()) if ((h.seen[p.id] ?? 0) !== (this.applied[p.id] ?? 0)) return;
    } else if (!this.pending) return;
    let data: ProjectData;
    try { data = await readProject(blob); } catch { return; }
    const hd = data.header;
    const layers = Object.fromEntries(Object.entries(data.layers).map(([k, v]) => [k, growLayer(v, k === 'wet' ? 1 : 4)])) as Record<LayerId, Uint16Array>;
    const whole: WholeDoc = { w: hd.doc.w, h: hd.doc.h, rect: hd.paint.rect, layers };
    if (h.reason === 'resync') {
      if ((h.seen[me.id] ?? 0) === this.seq) engine.applyChanged(whole);   // refuses if something started while it decoded
      return;
    }
    const snap: DocumentSnapshot = {
      whole,
      paper: hd.paper,
      wet: { wetAgo: hd.paint.wetAgo, wetPeak: hd.paint.wetPeak, active: hd.paint.active, painted: hd.paint.painted },
      reference: { image: null, rect: { x: 0, y: 0, w: 1, h: 1 }, opacity: 0.5, visible: true },
      view: { zoom: 1, pan: [0, 0], fitted: true },
    };
    try { engine.restore(snap, true); } catch (e) { showToast(e instanceof Error ? e.message : 'Could not open the shared painting'); return; }
    if (h.reason === 'join') {
      app.setParams(Object.fromEntries(SIM_KEYS.map(k => [k, hd.tool.params[k]])) as SimParams);
      const ops = (this.pending ?? []).filter(op => op.seq > (h.seen[op.from] ?? 0));
      for (const [id, n] of Object.entries(h.seen)) if (id !== me.id) this.applied[id] = n;
      this.goLive(ops);
      showToast(`Painting with ${this.peerName(h.from)}`);
    }
  }

  destroy() {
    this.leave(false);
    this.disposers.forEach(d => d());
  }
}
