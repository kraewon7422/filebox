// v8: the share server (signaling + relay + app files), tested over real HTTP on a free port.
export default async function ({ test, eq, ok }) {
  const { createShareServer, LIMITS } = await import('../server/share.mjs');
  const limits = { ...LIMITS, perIp: 1000, relayWait: 1500, rooms: 5, relays: 3, messages: 40, queued: 2000 };
  const server = createShareServer({ limits });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, o) => fetch(base + p, o);
  const post = (p, body = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  /** Read Server-Sent Events from a stream until `until(events)` holds. */
  async function listen(url) {
    const ctrl = new AbortController();
    const r = await fetch(base + url, { signal: ctrl.signal });
    const reader = r.body.getReader();
    const events = [];
    let buf = '';
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += new TextDecoder().decode(value);
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            const ev = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
            if (ev) events.push({ ev, data: JSON.parse(data) });
          }
        }
      } catch { /* closed */ }
    })();
    const wait = async (until, ms = 3000) => { const t0 = Date.now(); while (!until(events)) { if (Date.now() - t0 > ms) throw new Error(`timeout: ${JSON.stringify(events)}`); await new Promise(r => setTimeout(r, 20)); } };
    return { status: r.status, events, wait, close: () => { ctrl.abort(); return pump; } };
  }

  await test('share server: the Wi-Fi address comes first, VPN and virtual adapters last', async () => {
    const { rankAddresses } = await import('../server/share.mjs');
    const ifs = {
      Tailscale: [{ family: 'IPv4', address: '100.64.0.7', internal: false }],
      'vEthernet (WSL (Hyper-V firewall))': [{ family: 'IPv4', address: '172.20.0.1', internal: false }],
      'Wi-Fi': [{ family: 'IPv6', address: 'fe80::1', internal: false }, { family: 'IPv4', address: '192.168.1.20', internal: false }],
      'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
      이더넷: [{ family: 'IPv4', address: '169.254.3.3', internal: false }],
    };
    const r = rankAddresses(ifs);
    eq([r[0], r.slice(1).sort()], ['192.168.1.20', ['100.64.0.7', '172.20.0.1']]);
    eq(rankAddresses({ eth0: [{ family: 4, address: '10.0.0.5', internal: false }] }), ['10.0.0.5']);
  });

  try {
    await test('share server: serves the app, nothing else', async () => {
      eq((await get('/')).status, 200);
      eq((await get('/js/app.js')).headers.get('content-type'), 'text/javascript; charset=utf-8');
      for (const p of ['/package.json', '/tests/unit.mjs', '/CONTINUE.md', '/.git/config', '/js/../package.json', '/%2e%2e/package.json', '/js/%2e%2e/%2e%2e/package.json', '/samples/generated/img.jpg', '/server/share.mjs', '/js/..%5c..%5cpackage.json']) {
        eq((await get(p)).status, 404, p);
      }
      eq((await post('/index.html')).status, 405);
      const info = await (await get('/api/info')).json();
      eq([info.app, info.share], ['filebox', 1]);
    });

    await test('share server: a room passes messages both ways; keys are checked; one phone per room', async () => {
      const room = await (await post('/api/rooms')).json();
      ok(/^[A-HJ-NP-Z2-9]{6}$/.test(room.code) && room.key.length === 32, JSON.stringify(room));
      const hostEv = await listen(`/api/rooms/${room.code}/events?key=${room.key}`);
      eq((await get(`/api/rooms/${room.code}/events?key=nope`)).status, 404, 'wrong key looks like a wrong code');
      const guest = await (await post(`/api/rooms/${room.code.toLowerCase()}/join`)).json();
      eq(guest.side, 'guest');
      const guestEv = await listen(`/api/rooms/${room.code}/events?key=${guest.key}`);
      await hostEv.wait(ev => ev.some(e => e.ev === 'peer' && e.data.online));
      eq((await post(`/api/rooms/${room.code}/join`)).status, 409, 'a second phone is refused while the first is there');
      eq((await post(`/api/rooms/${room.code}/msg?key=${room.key}`, { t: 'offer', sdp: 'x' })).status, 200);
      await guestEv.wait(ev => ev.some(e => e.ev === 'msg' && e.data.t === 'offer'));
      await post(`/api/rooms/${room.code}/msg?key=${guest.key}`, { t: 'answer' });
      await hostEv.wait(ev => ev.some(e => e.ev === 'msg' && e.data.t === 'answer'));
      ok(!guestEv.events.some(e => e.data.t === 'answer'), 'own messages are not echoed');
      eq((await post(`/api/rooms/${room.code}/msg?key=${guest.key}`, 'x'.repeat(70_000))).status, 413);
      eq((await post(`/api/rooms/${room.code}/msg?key=${guest.key}`, '{bad')).status, 400);
      await guestEv.close();
      await hostEv.wait(ev => ev.some(e => e.ev === 'peer' && e.data.left === 'guest'));
      eq((await post(`/api/rooms/${room.code}/join`)).status, 409, 'another device can not take the place while the phone is away');
      const again = await post(`/api/rooms/${room.code}/join`, { key: guest.key });
      eq([again.status, (await again.json()).key], [200, guest.key], 'the phone comes back with its own key');
      await post(`/api/rooms/${room.code}/close?key=${room.key}`);
      ok(!server.rooms.has(room.code));
      await hostEv.close();
    });

    await test('share server: relay pipes bytes from one side to the other, whoever comes first', async () => {
      const room = await (await post('/api/rooms')).json();
      const guest = await (await post(`/api/rooms/${room.code}/join`)).json();
      const data = new Uint8Array(3 * 2 ** 20).map((_, i) => (i * 7) & 255);
      const url = k => `/api/rooms/${room.code}/relay/f1?key=${k}`;
      const down = get(url(guest.key)); // receiver first
      await new Promise(r => setTimeout(r, 100));
      // the receiver reads while the sender sends (the server passes bytes on only as fast as they are read)
      const [upJson, got] = await Promise.all([
        fetch(base + url(room.key), { method: 'PUT', body: data }).then(r => r.json()),
        down.then(r => r.arrayBuffer()).then(b => new Uint8Array(b)),
      ]);
      eq(upJson.bytes, data.length);
      eq([got.length, got.every((b, i) => b === data[i])], [data.length, true]);
      eq((await fetch(base + url(room.key).replace('f1', 'f2'), { method: 'GET' })).status, 410, 'nobody sends: gives up after the wait');
      const own = fetch(base + `/api/rooms/${room.code}/relay/f3?key=${room.key}`, { method: 'PUT', body: new Uint8Array(10) });
      await new Promise(r => setTimeout(r, 50));
      eq((await get(`/api/rooms/${room.code}/relay/f3?key=${room.key}`)).status, 400, 'a sender can not fetch its own file');
      await own.catch(() => {});
      eq((await get(`/api/rooms/${room.code}/relay/..%2Fx?key=${room.key}`)).status, 404);
      await post(`/api/rooms/${room.code}/close?key=${room.key}`);
    });

    await test('share server: closing a room in the middle of a relay answers both sides and the server keeps running', async () => {
      const room = await (await post('/api/rooms')).json();
      const guest = await (await post(`/api/rooms/${room.code}/join`)).json();
      const url = k => base + `/api/rooms/${room.code}/relay/big?key=${k}`;
      // a slow upload: 1 MB now, then it waits
      let push;
      const body = new ReadableStream({ start(c) { push = c; c.enqueue(new Uint8Array(2 ** 20)); } });
      const up = fetch(url(room.key), { method: 'PUT', body, duplex: 'half' }).then(r => r.status, () => 'cut');
      const down = await fetch(url(guest.key));
      const reader = down.body.getReader();
      await reader.read();
      await post(`/api/rooms/${room.code}/close?key=${room.key}`);
      let rest = 'more';
      for (let i = 0; i < 1000 && rest === 'more'; i++) rest = await reader.read().then(x => x.done ? 'ended' : 'more', () => 'cut');
      ok(['ended', 'cut'].includes(rest), rest);
      try { push.close(); } catch { /* already cut */ }
      ok([410, 'cut'].includes(await up), String(await up));
      eq((await get('/api/info')).status, 200, 'still running');
    });

    await test('share server: relay slots per room are capped; messages per room are rate limited; a away side keeps only a little', async () => {
      const room = await (await post('/api/rooms')).json();
      const waits = [0, 1, 2].map(i => get(`/api/rooms/${room.code}/relay/s${i}?key=${room.key}`));
      await new Promise(r => setTimeout(r, 100));
      eq((await get(`/api/rooms/${room.code}/relay/s9?key=${room.key}`)).status, 503);
      await Promise.all(waits);
      const statuses = [];
      for (let i = 0; i < 45; i++) statuses.push((await post(`/api/rooms/${room.code}/msg?key=${room.key}`, { t: 'x', pad: 'y'.repeat(200) })).status);
      eq([statuses.filter(x => x === 200).length, statuses.at(-1)], [40, 429]);
      const r = server.rooms.get(room.code);
      ok(r.queued.guest <= 2000 && r.queue.guest.join('').length <= 2000, `queued ${r.queued.guest}`);
      await post(`/api/rooms/${room.code}/close?key=${room.key}`);
    });

    await test('share server: guessing codes or keys and making rooms are rate limited', async () => {
      const strict = createShareServer({ limits: { ...LIMITS, perIp: 8 } });
      await new Promise(r => strict.listen(0, '127.0.0.1', r));
      const b2 = `http://127.0.0.1:${strict.address().port}`;
      try {
        let last = 0;
        for (let i = 0; i < 12; i++) last = (await fetch(`${b2}/api/rooms/ZZZZZZ/events?key=x`)).status;
        eq(last, 429, 'event-stream guessing is counted too');
      } finally { strict.closeAll(); await new Promise(r => strict.close(r)); }
    });
  } finally {
    server.closeAll();
    await new Promise(r => server.close(r));
  }
}
