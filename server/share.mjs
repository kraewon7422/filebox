// v8: the small server for phone ↔ PC transfer. Plain Node, no packages.
//
//   npm run share            → serves the app on this computer's Wi-Fi address (port 8790)
//
// What it does:
//   1. Serves the app's own files (and nothing else) so a phone on the same Wi-Fi can open it.
//   2. Introduces two browsers to each other ("signaling"): a room with a 6-letter code; messages between
//      the two are passed on through Server-Sent Events. The files themselves then go straight from one
//      browser to the other (WebRTC) and never touch this server.
//   3. Relay, only when a direct connection can't be made: the bytes are piped from one browser to the
//      other through this server's memory as they arrive, never written to disk.
//
// It is plain HTTP for a home network: anyone on the same Wi-Fi can reach it while it runs.
import http from 'node:http';
import { createReadStream, statSync, readFileSync } from 'node:fs';
import { pipeline } from 'node:stream';
import { join, normalize, sep, extname, dirname } from 'node:path';
import { randomBytes, randomInt } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// only these are served: the app, never tests, samples, notes or git
export const PUBLIC = [/^index\.html$/, /^app\.css$/, /^icon\.svg$/, /^manifest\.webmanifest$/, /^sw\.js$/, /^THIRD_PARTY_NOTICES\.md$/, /^assets\/[\w\-.]+$/, /^js\/(?!.*__pycache__)[\w\-./]+$/, /^vendor\/[\w\-./@+]+$/];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.wasm': 'application/wasm',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.py': 'text/plain; charset=utf-8', '.zip': 'application/zip',
  '.gz': 'application/gzip', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream',
};

export const LIMITS = {
  rooms: 50,               // open rooms at once
  roomLife: 3 * 3600_000,  // a room closes 3 hours after its last message (never while a relay runs)
  idle: 2 * 60_000,        // … or 2 minutes after both sides left
  message: 64 * 1024,      // one signaling message
  messages: 3000,          // signaling messages per room per minute (clients retry after a 429)
  queued: 256 * 1024,      // bytes kept for a side that is briefly away
  stream: 1024 * 1024,     // an events stream that stops reading is cut off past this backlog
  perIp: 30,               // room creations, join attempts and wrong codes/keys per address per 10 minutes
  window: 10 * 60_000,
  relays: 8,               // relay transfers waiting or running per room
  relayWait: 60_000,       // how long one side of a relay waits for the other
  relayMax: 4 * 2 ** 30,   // 4 GB per file
};
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I

const VIRTUAL = /vethernet|wsl|hyper-v|virtualbox|vmware|vmnet|docker|tailscale|zerotier|hamachi|wireguard|vpn|loopback|bluetooth/i;
/**
 * This computer's IPv4 addresses, the one a phone on the same Wi-Fi can reach first: Wi-Fi and Ethernet adapters
 * with home-network addresses (192.168.x, 10.x, 172.16–31.x) before VPNs (100.64/10, Tailscale) and virtual
 * adapters (WSL, Hyper-V, Docker). Link-local 169.254.x is left out.
 */
export function rankAddresses(interfaces) {
  const out = [];
  for (const [name, list] of Object.entries(interfaces)) for (const a of list || []) {
    if (a.family !== 'IPv4' && a.family !== 4) continue;
    if (a.internal || a.address.startsWith('169.254.')) continue;
    const [x, y] = a.address.split('.').map(Number);
    const privateLan = x === 192 && y === 168 || x === 10 || x === 172 && y >= 16 && y <= 31;
    const cgnat = x === 100 && y >= 64 && y <= 127;
    let score = privateLan ? 0 : cgnat ? 3 : 2;
    if (VIRTUAL.test(name)) score += 4;
    else if (/wi-?fi|wlan|wireless|무선/i.test(name)) score -= 1;
    out.push({ address: a.address, score });
  }
  return out.sort((p, q) => p.score - q.score).map(a => a.address);
}

export function createShareServer({ root = ROOT, limits = LIMITS, log = () => {} } = {}) {
  const rooms = new Map(); // code → room
  const hits = new Map();  // ip → [times]
  const port = () => server.address()?.port;

  const tooMany = ip => {
    const now = Date.now();
    const list = (hits.get(ip) || []).filter(x => now - x < limits.window);
    list.push(now);
    hits.set(ip, list);
    if (hits.size > 10_000) hits.delete(hits.keys().next().value);
    return list.length > limits.perIp;
  };
  const newCode = () => { for (;;) { let c = ''; for (let i = 0; i < 6; i++) c += CODE_CHARS[randomInt(CODE_CHARS.length)]; if (!rooms.has(c)) return c; } };
  const key = () => randomBytes(16).toString('hex');
  const sideOf = (room, k) => (k && k === room.keys.host ? 'host' : k && k === room.keys.guest ? 'guest' : null);
  const other = s => (s === 'host' ? 'guest' : 'host');

  function closeRoom(code) {
    const room = rooms.get(code);
    if (!room) return;
    rooms.delete(code);
    clearTimeout(room.timer);
    for (const s of ['host', 'guest']) for (const res of room.streams[s]) { try { res.end(); } catch { /* gone */ } }
    for (const r of [...room.relays.values()]) r.fail?.();
    log(`room ${code} closed`);
  }
  function touch(room, active = false) {
    if (active) room.last = Date.now();
    clearTimeout(room.timer);
    const alive = room.streams.host.size + room.streams.guest.size > 0 || room.relays.size > 0;
    const left = Math.max(0, room.last + limits.roomLife - Date.now());
    room.timer = setTimeout(() => {
      if (room.relays.size) { touch(room, true); return; } // a file is still going through: wait for it
      closeRoom(room.code);
    }, alive ? left : Math.min(left, limits.idle));
    room.timer.unref?.();
  }
  function emit(room, side, event, data) {
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    if (!room.streams[side].size) {
      // briefly away: keep a little, oldest dropped first
      const q = room.queue[side];
      q.push(line);
      room.queued[side] += line.length;
      while (room.queued[side] > limits.queued && q.length) room.queued[side] -= q.shift().length;
      return;
    }
    for (const res of room.streams[side]) {
      // a reader that stopped reading is cut off instead of growing this server's memory
      if (res.writableLength > limits.stream) { res.destroy(); continue; }
      res.write(line);
    }
  }

  const json = (res, code, body) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req, max) => new Promise((resolve, reject) => {
    let over = false;
    let size = 0; const parts = [];
    // past the limit: stop keeping it, but read the rest (up to 1 MB) so the sender gets the 413 answer
    req.on('data', c => {
      size += c.length;
      if (size <= max) { parts.push(c); return; }
      if (!over) { over = true; parts.length = 0; reject(Object.assign(new Error('too big'), { status: 413 })); }
      if (size > max + 2 ** 20) req.destroy();
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });

  const lanUrls = () => rankAddresses(networkInterfaces()).map(a => `http://${a}:${port()}`);

  async function api(req, res, url, ip) {
    const parts = url.pathname.split('/').filter(Boolean); // api, rooms, CODE, …
    if (req.method === 'GET' && url.pathname === '/api/info') return json(res, 200, { app: 'filebox', share: 1, lan: lanUrls(), port: port() });
    if (parts[1] !== 'rooms') return json(res, 404, { error: 'not found' });

    if (req.method === 'POST' && parts.length === 2) { // new room (the PC)
      if (tooMany(ip)) return json(res, 429, { error: 'too many' });
      if (rooms.size >= limits.rooms) return json(res, 503, { error: 'busy' });
      const code = newCode();
      const room = {
        code, born: Date.now(), last: Date.now(), keys: { host: key(), guest: null }, streams: { host: new Set(), guest: new Set() },
        queue: { host: [], guest: [] }, queued: { host: 0, guest: 0 }, relays: new Map(), timer: null, msgs: [],
      };
      rooms.set(code, room);
      touch(room);
      log(`room ${code} opened`);
      return json(res, 200, { code, key: room.keys.host, side: 'host' });
    }

    const code = String(parts[2] || '').toUpperCase();
    const room = rooms.get(code);
    if (req.method === 'POST' && parts[3] === 'join' && parts.length === 4) { // the phone
      if (tooMany(ip)) return json(res, 429, { error: 'too many' });
      if (!room) return json(res, 404, { error: 'no room' });
      let body = {};
      try { body = JSON.parse((await readBody(req, 1024)).toString('utf8') || '{}'); } catch { /* none */ }
      // one phone per room. The same phone may come back (reload, Wi-Fi blip) with the key it was given;
      // a different device can not take the place, even while the first one is briefly away.
      if (room.keys.guest && body.key !== room.keys.guest) return json(res, 409, { error: 'taken' });
      room.keys.guest ||= key();
      emit(room, 'host', 'peer', { joined: true });
      touch(room);
      return json(res, 200, { code, key: room.keys.guest, side: 'guest' });
    }
    // a wrong code or key counts like a join attempt (no free guessing), and both get the same answer
    const side = room && sideOf(room, url.searchParams.get('key'));
    if (!side) { if (tooMany(ip)) return json(res, 429, { error: 'too many' }); return json(res, 404, { error: 'no room' }); }

    if (req.method === 'GET' && parts[3] === 'events' && parts.length === 4) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': hello\n\n');
      // one page per side: a newer page (the QR scanned again in a new tab) takes over, the older one is told and let go
      for (const old of [...room.streams[side]]) {
        room.streams[side].delete(old);
        try { old.end('event: replaced\ndata: {}\n\n'); } catch { /* gone */ }
      }
      room.streams[side].add(res);
      for (const line of room.queue[side].splice(0)) res.write(line);
      room.queued[side] = 0;
      // both sides learn the other is there (also after either one reconnects)
      if (room.streams[other(side)].size) { emit(room, other(side), 'peer', { online: side, joined: true }); emit(room, side, 'peer', { online: other(side), joined: true }); }
      const ping = setInterval(() => { if (!res.destroyed) res.write(': ping\n\n'); }, 20_000);
      req.on('close', () => {
        clearInterval(ping);
        room.streams[side].delete(res);
        if (!room.streams[side].size && rooms.has(code)) emit(room, other(side), 'peer', { left: side });
        touch(room);
      });
      touch(room);
      return;
    }
    if (req.method === 'POST' && parts[3] === 'msg' && parts.length === 4) {
      const now = Date.now();
      room.msgs = room.msgs.filter(x => now - x < 60_000);
      if (room.msgs.length >= limits.messages) return json(res, 429, { error: 'too many' });
      room.msgs.push(now);
      let body;
      try { body = JSON.parse((await readBody(req, limits.message)).toString('utf8')); }
      catch (e) { return json(res, e.status || 400, { error: e.status ? 'too big' : 'bad json' }); }
      emit(room, other(side), 'msg', body);
      touch(room, true);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[3] === 'close' && parts.length === 4) { closeRoom(code); return json(res, 200, { ok: true }); }

    // relay: PUT from the sender, GET from the receiver; piped as it arrives, never stored
    if (parts[3] === 'relay' && parts.length === 5 && /^[\w-]{1,40}$/.test(parts[4])) {
      const id = parts[4];
      let slot = room.relays.get(id);
      if (!slot) {
        if (room.relays.size >= limits.relays) return json(res, 503, { error: 'busy' });
        slot = {};
        room.relays.set(id, slot);
      }
      const done = () => { clearTimeout(slot.timer); if (room.relays.get(id) === slot) room.relays.delete(id); touch(room); };
      slot.fail ||= () => {
        // both ends get an answer if they have none yet, and the pipe (if any) is cut
        for (const r of [slot.up?.res, slot.down?.res]) {
          if (!r) continue;
          if (r.headersSent) r.destroy(); // mid-pipe: cut it, the receiver sees a short file
          else json(r, 410, { error: 'gone' });
        }
        const up = slot.up?.req;
        if (up) { up.removeAllListeners('data'); up.resume(); const t = setTimeout(() => up.destroy(), 300); t.unref?.(); } // let the 410 go out, then stop the upload
        done();
      };
      const pair = () => {
        if (!slot.up || !slot.down) return;
        clearTimeout(slot.timer);
        const { req: upReq, res: upRes } = slot.up, downRes = slot.down.res;
        let sent = 0;
        downRes.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', ...(slot.size ? { 'content-length': slot.size } : {}) });
        upReq.on('data', c => {
          sent += c.length;
          if (sent > limits.relayMax) { slot.fail(); return; }
          if (!downRes.write(c)) { upReq.pause(); downRes.once('drain', () => upReq.resume()); }
        });
        upReq.on('end', () => { downRes.end(); json(upRes, 200, { ok: true, bytes: sent }); done(); });
        upReq.on('error', () => { downRes.destroy(); done(); });
        downRes.on('close', () => { if (!downRes.writableFinished) { json(upRes, 499, { error: 'receiver left' }); upReq.destroy(); done(); } });
        upReq.resume();
      };
      if (!slot.timer) { slot.timer = setTimeout(() => slot.fail(), limits.relayWait); slot.timer.unref?.(); }
      if (req.method === 'PUT' && !slot.up) {
        const size = Number(req.headers['content-length'] || 0);
        if (size > limits.relayMax) { done(); return json(res, 413, { error: 'too big' }); }
        if (slot.down && slot.downSide === side) { slot.fail(); return json(res, 400, { error: 'own file' }); }
        req.pause();
        slot.up = { req, res }; slot.size = size; slot.from = side;
        req.on('close', () => { if (!slot.down) done(); }); // sender gave up before the receiver came
        return pair();
      }
      if (req.method === 'GET' && !slot.down) {
        if (slot.from === side) return json(res, 400, { error: 'own file' });
        slot.down = { res }; slot.downSide = side;
        res.on('close', () => { if (!slot.up) done(); });
        return pair();
      }
      return json(res, 409, { error: 'busy' });
    }
    return json(res, 404, { error: 'not found' });
  }

  function serveFile(req, res, url) {
    let rel;
    try { rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html'; } catch { res.writeHead(400).end(); return; }
    const clean = normalize(rel).split(sep).join('/');
    if (clean !== rel || clean.split('/').some(p => p.startsWith('.')) || !PUBLIC.some(re => re.test(clean))) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
    const full = join(root, clean);
    let st;
    try { st = statSync(full); } catch { st = null; }
    if (!st?.isFile()) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
    if (clean === 'index.html') {
      // the page says it came from this server, so the app asks /api/info only here (on a plain host it would 404)
      const page = Buffer.from(readFileSync(full, 'utf8').replace('<head>', '<head>\n<meta name="filebox-share" content="1">'));
      // cross-origin isolated, like the service worker serves it (the Office engine needs it)
      res.writeHead(200, { 'content-type': MIME['.html'], 'content-length': page.length, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' });
      res.end(req.method === 'HEAD' ? undefined : page);
      return;
    }
    // every file, not only the page: an isolated page starts a worker only if the worker script carries COEP too
    res.writeHead(200, { 'content-type': MIME[extname(full).toLowerCase()] || 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' });
    if (req.method === 'HEAD') { res.end(); return; }
    // pipeline closes the file if the browser goes away, and a read error ends the reply instead of the server
    pipeline(createReadStream(full), res, () => {});
  }

  const server = http.createServer(async (req, res) => {
    const ip = req.socket.remoteAddress || '?';
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400).end(); return; }
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, res, url, ip);
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
      serveFile(req, res, url);
    } catch (e) {
      log(`error ${e.message}`);
      if (!res.headersSent) json(res, 500, { error: 'server' }); else res.destroy();
    }
  });
  // a big file over slow Wi-Fi takes longer than Node's default 5 minutes per request
  server.requestTimeout = 0;
  server.rooms = rooms;
  server.closeAll = () => { for (const c of [...rooms.keys()]) closeRoom(c); server.closeAllConnections?.(); };
  return server;
}

// ── run from the command line ──
if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
  const port = Number(arg('port', process.env.PORT || 8790));
  const host = arg('host', '0.0.0.0');
  const server = createShareServer({ log: m => console.log(new Date().toLocaleTimeString('ko-KR', { hour12: false }), m) });
  server.listen(port, host, () => {
    const [best, ...rest] = rankAddresses(networkInterfaces());
    console.log(`PC에서 열기:  http://localhost:${port}`);
    if (best) console.log(`폰에서 열기 (같은 와이파이):  http://${best}:${port}`);
    for (const a of rest) console.log(`  안 되면 이 주소:  http://${a}:${port}`);
    console.log('집 와이파이에서만 쓰세요. 같은 와이파이의 누구나 이 주소에 들어올 수 있습니다.');
    console.log('끄려면 이 창에서 Ctrl+C');
  });
}
