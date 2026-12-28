// Minimal Nostr relay for tests: REQ with kinds / #x filters, EVENT fan-out, OK replies. Keeps a log of what
// passed through, and can inject an event (to play an attacker on the relay).
import { WebSocketServer } from 'ws';

export function miniRelay() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const log = [];
  const subs = new Map(); // ws → Map(subId → filter)
  const fanOut = ev => {
    for (const [c, ss] of subs) for (const [id, f] of ss) {
      if (f.kinds && !f.kinds.includes(ev.kind)) continue;
      if (f['#x'] && !ev.tags.some(t => t[0] === 'x' && f['#x'].includes(t[1]))) continue;
      if (c.readyState === 1) c.send(JSON.stringify(['EVENT', id, ev]));
    }
  };
  wss.on('connection', ws => {
    subs.set(ws, new Map());
    ws.on('message', data => {
      let m; try { m = JSON.parse(String(data)); } catch { return; }
      if (m[0] === 'REQ') subs.get(ws).set(m[1], m[2] || {});
      else if (m[0] === 'CLOSE') subs.get(ws).delete(m[1]);
      else if (m[0] === 'EVENT') {
        log.push(m[1]);
        ws.send(JSON.stringify(['OK', m[1].id, true, '']));
        fanOut(m[1]);
      }
    });
    ws.on('close', () => subs.delete(ws));
  });
  return new Promise(r => wss.on('listening', () => r({
    url: `ws://127.0.0.1:${wss.address().port}`,
    log,
    inject: fanOut,
    close: () => { for (const c of wss.clients) c.terminate(); wss.close(); },
  })));
}
