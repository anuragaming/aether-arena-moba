// Cloudflare Worker entry: serves the static game (public/) and upgrades
// room WebSockets to a Durable Object that runs the authoritative match.
import { createRoomCore } from './public/js/roomCore.js';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function randomCode() {
  let code = '';
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  for (let i = 0; i < 4; i++) code += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
  return code;
}

export class ArenaRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.core = null;
    this.sockets = new Map(); // WebSocket -> clientId
    this.tickScheduled = false;
  }

  ensureCore(mode) {
    if (!this.core) this.core = createRoomCore({ mode: mode === 'aram' ? 'aram' : 'normal' });
    return this.core;
  }

  scheduleTick() {
    if (this.tickScheduled) return;
    this.tickScheduled = true;
    this.ctx.storage.setAlarm(Date.now() + 50).catch(() => {});
  }

  async alarm() {
    this.tickScheduled = false;
    if (!this.core) return;
    try {
      this.core.tick(0.05);
      this.core.broadcast();
    } catch (e) {
      // Never let one bad tick kill the room silently in logs.
      console.error('[ArenaRoom] tick error', e);
    }
    if (this.sockets.size > 0) this.scheduleTick();
    else if (this.core.isEmpty()) this.core = null; // room evaporates when empty
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/init') {
      this.ensureCore(url.searchParams.get('mode'));
      return Response.json({ ok: true });
    }
    if (!url.pathname.endsWith('/ws')) return new Response('Not found', { status: 404 });

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const core = this.ensureCore(url.searchParams.get('mode'));
    const clientId = crypto.randomUUID();
    const name = url.searchParams.get('name') || 'Người Chơi';
    const hero = url.searchParams.get('hero') || 'warrior';
    const heroObj = core.addClient(clientId, (obj) => {
      try { server.send(JSON.stringify(obj)); } catch { /* socket closed */ }
    }, { name, hero });
    if (!heroObj) {
      try { server.send(JSON.stringify({ t: 'error', text: 'Phòng đã đủ 10 người chơi.' })); } catch {}
      server.close(1008, 'room full');
      return new Response('Room full', { status: 409 });
    }
    this.sockets.set(server, clientId);
    core.broadcast();
    this.scheduleTick();

    server.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.t === 'restart' && core.state.phase === 'ended') {
        core.reset();
        core.broadcast();
        return;
      }
      core.handleMessage(clientId, msg);
    });
    const cleanup = () => {
      if (this.sockets.delete(server)) {
        core.removeClient(clientId);
        if (this.sockets.size === 0) this.core = null;
      }
    };
    server.addEventListener('close', cleanup);
    server.addEventListener('error', cleanup);
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/room' && request.method === 'POST') {
      let code = randomCode();
      let stub = env.ARENA_ROOM.get(env.ARENA_ROOM.idFromName(code));
      // Make sure the DO exists so the first WS upgrade is instant.
      // ?mode=aram fixes this room to the single-lane ARAM ruleset.
      const mode = url.searchParams.get('mode') === 'aram' ? 'aram' : 'normal';
      await stub.fetch(`https://room.internal/init?mode=${mode}`);
      return Response.json({ code, mode }, { headers: { 'cache-control': 'no-store' } });
    }
    const wsMatch = url.pathname.match(/^\/api\/room\/([A-Z0-9]{4,8})\/ws$/i);
    if (wsMatch) {
      const code = wsMatch[1].toUpperCase();
      const stub = env.ARENA_ROOM.get(env.ARENA_ROOM.idFromName(code));
      return stub.fetch(request);
    }
    if (url.pathname.startsWith('/api/')) {
      return Response.json({ error: 'not found' }, { status: 404 });
    }
    // Static assets (game client in public/)
    const res = await env.ASSETS.fetch(request);
    if (res.status === 404 && request.method === 'GET' && !url.pathname.includes('.')) {
      return env.ASSETS.fetch(new URL('/index.html', url.origin));
    }
    return res;
  },
};
