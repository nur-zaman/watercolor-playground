// The relay for painting together. The Worker serves the built app (dist/) and hands
// /api/room/<id> WebSockets to one Durable Object per room. The room keeps no painting:
// it only knows who is connected, decides who may paint and who hosts (the oldest
// painter, who sends the sheet to anyone who joins), and forwards messages.
//
// Text frames are JSON. Binary frames (a painting on its way to a joiner) are
// [u32 header length][header JSON with `to`][payload] and are forwarded untouched.

interface Env {
  ASSETS: Fetcher;
  ROOMS: DurableObjectNamespace;
}

interface Peer { id: string; name: string; color: number; role: 'painter' | 'spectator'; joined: number }

const MAX_PAINTERS = 2;
const COLORS = 8;
const ROOM_ID = /^[a-z0-9]{4,32}$/;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/api\/room\/([^/]+)$/);
    if (m) {
      if (!ROOM_ID.test(m[1])) return new Response('bad room', { status: 400 });
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected a websocket', { status: 426 });
      return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(req);
    }
    return env.ASSETS.fetch(req);
  },
};

export class Room {
  constructor(private ctx: DurableObjectState, _env: Env) {}

  private peers(): { ws: WebSocket; peer: Peer }[] {
    return this.ctx.getWebSockets()
      .map(ws => ({ ws, peer: ws.deserializeAttachment() as Peer | null }))
      .filter((p): p is { ws: WebSocket; peer: Peer } => !!p.peer)
      .sort((a, b) => a.peer.joined - b.peer.joined);
  }

  private host(list = this.peers()): string | null {
    list = [...list].sort((a, b) => a.peer.joined - b.peer.joined);
    return (list.find(p => p.peer.role === 'painter') ?? list[0])?.peer.id ?? null;
  }

  private send(ws: WebSocket, msg: unknown) {
    try { ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); } catch { /* closing */ }
  }

  private broadcast(msg: unknown, except?: WebSocket) {
    const text = JSON.stringify(msg);
    for (const { ws } of this.peers()) if (ws !== except) this.send(ws, text);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const list = this.peers();
    const used = new Set(list.map(p => p.peer.color));
    const painters = list.filter(p => p.peer.role === 'painter').length;
    const peer: Peer = {
      id: crypto.randomUUID().slice(0, 8),
      name: (url.searchParams.get('name') || 'Painter').slice(0, 24),
      color: [...Array(COLORS).keys()].find(c => !used.has(c)) ?? list.length % COLORS,
      role: painters < MAX_PAINTERS ? 'painter' : 'spectator',
      joined: Date.now() + Math.random() / 1000,
    };
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(peer);
    const all = [...list, { ws: server, peer }];
    const host = this.host(all);
    this.send(server, { t: 'welcome', me: peer, peers: list.map(p => p.peer), host });
    this.broadcast({ t: 'join', peer }, server);
    // whoever hosts sends the sheet as it is now
    const h = all.find(p => p.peer.id === host);
    if (h && h.ws !== server) this.send(h.ws, { t: 'need', id: peer.id });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const me = ws.deserializeAttachment() as Peer | null;
    if (!me) return;
    if (typeof data !== 'string') {
      const bytes = new Uint8Array(data);
      if (bytes.length < 4) return;
      const len = new DataView(data).getUint32(0, true);
      let to = '*';
      try { to = (JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + len))) as { to?: string }).to ?? '*'; } catch { return; }
      for (const { ws: other, peer } of this.peers()) if (other !== ws && (to === '*' || peer.id === to)) { try { other.send(data); } catch { /* closing */ } }
      return;
    }
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(data) as Record<string, unknown>; } catch { return; }
    if (msg.t === 'name' && typeof msg.name === 'string') {
      me.name = msg.name.slice(0, 24);
      ws.serializeAttachment(me);
      this.broadcast({ t: 'peer', peer: me });
      return;
    }
    if (msg.t === 'ping') { this.send(ws, { t: 'pong' }); return; }
    // spectators watch: their paint never reaches anyone
    if (msg.t === 'op' && me.role !== 'painter') return;
    msg.from = me.id;
    const text = JSON.stringify(msg);
    const to = typeof msg.to === 'string' ? msg.to : null;
    for (const { ws: other, peer } of this.peers()) if (other !== ws && (!to || peer.id === to)) this.send(other, text);
  }

  async webSocketClose(ws: WebSocket) { this.leave(ws); }
  async webSocketError(ws: WebSocket) { this.leave(ws); }

  private leave(ws: WebSocket) {
    const me = ws.deserializeAttachment() as Peer | null;
    if (!me) return;
    ws.serializeAttachment(null);
    try { ws.close(1000, 'bye'); } catch { /* already closed */ }
    const before = this.host([...this.peers(), { ws, peer: me }]);
    this.broadcast({ t: 'leave', id: me.id });
    const list = this.peers();
    // a painter's seat frees up: the longest-waiting spectator takes it
    if (me.role === 'painter') {
      const next = list.find(p => p.peer.role === 'spectator');
      if (next) {
        next.peer.role = 'painter';
        next.ws.serializeAttachment(next.peer);
        this.broadcast({ t: 'peer', peer: next.peer });
      }
    }
    const host = this.host();
    if (host !== before) this.broadcast({ t: 'host', id: host });
  }
}
