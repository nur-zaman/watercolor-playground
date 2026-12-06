import { useEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../app/context';
import { viewTick } from '../app/resize';
import { PEER_COLORS, type Peer } from '../collab/CollabStore';
import { Icon } from '../ui/Icon';
import { Panel, PanelHead } from '../ui/Panel';

const initial = (name: string) => (name.trim()[0] ?? '?').toUpperCase();

function Avatar({ peer, size = 22 }: { peer: Peer; size?: number }) {
  return <i class={`avatar${peer.role === 'spectator' ? ' watching' : ''}`} style={{ background: PEER_COLORS[peer.color % PEER_COLORS.length], width: `${size}px`, height: `${size}px` }}>{initial(peer.name)}</i>;
}

const STATUS: Record<string, string> = {
  connecting: 'Connecting…', joining: 'Fetching the painting…', live: 'Live', reconnecting: 'Reconnecting…',
};

/** The Together popover: start a room, or the room's link and who is in it. */
export function TogetherPanel() {
  const app = useApp();
  const c = app.collab;
  const open = app.popover.value === 'together';
  const status = c.status.value, me = c.me.value, host = c.host.value;
  const people = me ? [me, ...c.peers.value] : [];
  if (!c.active.value) {
    return (
      <Panel class="popover together" open={open} role="dialog" label="Paint together">
        <PanelHead title="Paint together" sub="Start a room and send the link to a friend. Two of you paint; anyone else who opens it watches." onClose={() => app.closePopovers()} />
        <ul class="facts">
          <li>The room starts from this painting, on a 1600 × 1200 Cold Press sheet.</li>
          <li>There's no undo while you share, as with real paint. Dry still works.</li>
          <li>Nothing is stored: save a PNG or project before everyone leaves.</li>
        </ul>
        <button class="primary" onClick={() => { app.closePopovers(); c.start(); }}><Icon name="together" size={16} /><span>Start a room</span></button>
      </Panel>
    );
  }
  return (
    <Panel class="popover together" open={open} role="dialog" label="Painting together">
      <PanelHead title="Painting together" sub={STATUS[status]} onClose={() => app.closePopovers()} />
      <div class="field">
        <span>Invite link</span>
        <div class="link-row">
          <input class="text-input link" readOnly value={c.link.value} onFocus={e => (e.currentTarget as HTMLInputElement).select()} />
          <button class="primary" onClick={() => void c.share()}><Icon name="share" size={16} /><span>Share</span></button>
        </div>
      </div>
      <ul class="people">
        {people.map(p => (
          <li key={p.id}>
            <Avatar peer={p} />
            <span class="who">{p.name}{p.id === me?.id && <em> (you)</em>}</span>
            <span class="tags">{p.id === host && <b>host</b>}{p.role === 'spectator' && <b>watching</b>}</span>
          </li>
        ))}
      </ul>
      {people.length < 2 && status === 'live' && <p class="note">Waiting for your friend to open the link…</p>}
      {c.spectating.value && <p class="note">Two people are already painting. You're watching, and you'll get a brush if one of them leaves.</p>}
      <button class="leave" onClick={() => { app.closePopovers(); c.leave(); }}><Icon name="leave" size={16} /><span>Leave room</span></button>
    </Panel>
  );
}

/** Asks for a name the first time someone starts or joins a room. */
export function NameDialog() {
  const c = useApp().collab;
  const asking = c.askName.value;
  const [name, setName] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (asking) { setName(c.profile.peek().name); setTimeout(() => input.current?.focus(), 50); } }, [asking]);
  if (!asking) return null;
  return (
    <div class="scrim" role="dialog" aria-modal="true" onPointerDown={e => { if (e.target === e.currentTarget) c.setName(null); }}>
      <form class="panel name-dialog" aria-label="Your name" onSubmit={e => { e.preventDefault(); c.setName(name); }}>
        <PanelHead title={asking === 'join' ? 'Join the painting' : 'Paint together'} sub="What should your friend see next to your brush?" />
        <input ref={input} class="text-input" maxLength={24} placeholder="Your name" value={name} autoComplete="nickname"
          onInput={e => setName((e.currentTarget as HTMLInputElement).value)} />
        <div class="row">
          <button type="button" onClick={() => c.setName(null)}><span>Cancel</span></button>
          <button type="submit" class="primary" disabled={!name.trim()}><span>{asking === 'join' ? 'Join' : 'Start'}</span></button>
        </div>
      </form>
    </div>
  );
}

/** The other painters' cursors on the paper, with their name, brush and pigment. */
export function Presence() {
  const app = useApp();
  const c = app.collab;
  viewTick.value;   // follow zoom and pan
  const cursors = c.cursors.value, peers = c.peers.value;
  if (!c.active.value) return null;
  return (
    <div class="presence" aria-hidden="true">
      {Object.entries(cursors).map(([id, cur]) => {
        const peer = peers.find(p => p.id === id);
        if (!peer || cur.x < 0 || cur.y < 0 || cur.x > 1 || cur.y > 1) return null;
        const [x, y] = app.engine.docToClient(cur.x, cur.y);
        const color = PEER_COLORS[peer.color % PEER_COLORS.length];
        return (
          <div key={id} class={`peer-cursor${x > innerWidth - 150 ? ' flip' : ''}`} style={{ transform: `translate(${x}px, ${y}px)`, '--peer': color }}>
            <svg width="16" height="16" viewBox="0 0 16 16"><path d="M1 1l5.5 14 2-6 6-2Z" /></svg>
            <span class="tag"><i style={{ background: cur.hex }} />{peer.name}<em>{cur.tool === 'brush' ? cur.brush : cur.tool}</em></span>
          </div>
        );
      })}
    </div>
  );
}

/** Who is here, at a glance; opens the Together panel. Also the joining progress. */
export function RoomPill() {
  const app = useApp();
  const c = app.collab;
  if (!c.active.value) return null;
  const me = c.me.value, status = c.status.value, rx = c.receiving.value;
  const people = me ? [me, ...c.peers.value] : [];
  return <>
    <button class={`panel room-pill ${status}`} title="Painting together" onClick={() => app.togglePopover('together')}>
      <span class="dot" />
      <span class="avatars">{people.map(p => <Avatar key={p.id} peer={p} size={20} />)}</span>
      <span class="state">{status === 'live' ? (c.spectating.value ? 'Watching' : people.length > 1 ? 'Together' : 'Waiting') : STATUS[status]}</span>
    </button>
    {status === 'joining' && (
      <div class="joining" role="status">
        <p>Fetching the painting…</p>
        <div class="bar"><i style={{ width: `${Math.round((rx ?? 0) * 100)}%` }} /></div>
      </div>
    )}
  </>;
}
