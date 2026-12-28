// v9: the server-free signaling layer (js/lib/nostr.js) in Node, through a local relay (tests/lib-relay.mjs).
// Node has WebSocket and WebCrypto built in, so the same module runs here as in the browser.
import { createHash } from 'node:crypto';
import { miniRelay } from './lib-relay.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timed out'); await wait(30); } };

export default async function ({ test, eq, ok }) {
  const { NostrSignal, newCode, isWebCode, derive } = await import('../js/lib/nostr.js');
  const { schnorr } = await import('../vendor/noble/secp256k1.js');
  const relay = await miniRelay();
  const open = [];
  const side = (code, s, extra = {}) => {
    const got = [];
    const sig = new NostrSignal({ code, side: s, relays: [relay.url], onMsg: m => got.push(m), onReplaced: () => { got.replaced = true; }, ...extra });
    open.push(sig);
    return { sig, got };
  };
  /** Copy an event and sign it again with a stranger's key (what a relay watcher without the code can do). */
  const resign = async ev => {
    const k = schnorr.keygen();
    const e = { pubkey: Buffer.from(k.publicKey).toString('hex'), created_at: Math.floor(Date.now() / 1000), kind: ev.kind, tags: ev.tags, content: ev.content };
    e.id = createHash('sha256').update(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])).digest('hex');
    e.sig = Buffer.from(await schnorr.signAsync(Buffer.from(e.id, 'hex'), k.secretKey)).toString('hex');
    return e;
  };

  try {
    await test('nostr: codes are 10 letters from the 32-letter alphabet, all letters used evenly', async () => {
      const counts = {};
      for (let i = 0; i < 4000; i++) { const c = newCode(); ok(isWebCode(c), c); for (const ch of c) counts[ch] = (counts[ch] || 0) + 1; }
      const n = Object.values(counts);
      eq(n.length, 32);
      ok(Math.min(...n) > 1050 && Math.max(...n) < 1450, `even: ${Math.min(...n)}..${Math.max(...n)}`);
    });

    await test('nostr: the topic is slow to derive and is not a plain hash of the code', async () => {
      const t0 = Date.now();
      const d = await derive('ABCDEFGHJK');
      const ms = Date.now() - t0;
      ok(ms > 40, `PBKDF2 takes time: ${ms} ms`);
      ok(d.topic !== createHash('sha256').update('ABCDEFGHJK').digest('hex') && /^[0-9a-f]{64}$/.test(d.topic));
      eq((await derive('ABCDEFGHJK')).topic, d.topic, 'same code, same topic');
      ok((await derive('ABCDEFGHJL')).topic !== d.topic);
    });

    const code = newCode();
    const host = side(code, 'host');
    const phoneA = side(code, 'guest');
    await test('nostr: hello reaches the host; an offer reaches only the phone it is for', async () => {
      await phoneA.sig.post({ t: 'hello' });
      await until(() => host.got.some(m => m.t === 'hello'));
      ok(host.got[0].newPeer === true, 'first phone page is new');
      await host.sig.post({ t: 'offer', sdp: 'v=0 A', oid: 'o1' });
      await until(() => phoneA.got.some(m => m.t === 'offer'));
      eq(phoneA.got.filter(m => m.t === 'offer').length, 1);
      ok(!phoneA.sig.helloTimer, 'hello stops once the offer came');
    });

    await test('nostr: the same hello repeated is acted on once', async () => {
      const n = host.got.length;
      await wait(3000); // phone A repeats its hello only until the offer: no more now
      eq(host.got.length, n);
    });

    await test('nostr: a stranger who copies a message and signs it again is ignored (key bound into the encryption)', async () => {
      const offer = [...relay.log].reverse().find(e => e.pubkey === host.sig.pub);
      const before = phoneA.got.length;
      relay.inject(await resign(offer));
      const hello = relay.log.find(e => e.pubkey === phoneA.sig.pub);
      const hb = host.got.length;
      relay.inject(await resign(hello));
      await wait(800);
      eq(phoneA.got.length, before, 'phone');
      eq(host.got.length, hb, 'host');
    });

    const phoneB = side(code, 'guest');
    let offerToA;
    await test('nostr: a newer phone page takes over; the older page is told it was replaced', async () => {
      offerToA = [...relay.log].reverse().find(e => e.pubkey === host.sig.pub);
      await wait(20); // B's page started after A's
      await phoneB.sig.post({ t: 'hello' });
      await until(() => host.got.filter(m => m.t === 'hello').length === 2);
      ok(host.got.at(-1).newPeer === true);
      await host.sig.post({ t: 'offer', sdp: 'v=0 B', oid: 'o2' });
      await until(() => phoneB.got.some(m => m.t === 'offer'));
      await until(() => phoneA.got.replaced === true);
      ok(!phoneB.got.replaced);
    });

    await test('nostr: an older page saying hello again does not win the PC back', async () => {
      const n = host.got.length;
      await phoneA.sig.post({ t: 'hello' });
      await wait(800);
      eq(host.got.length, n);
    });

    await test('nostr: replaying the old offer (to page A) word for word does not close page B', async () => {
      // a different relay connection delivers it: page B never saw this event id
      relay.inject(offerToA);
      await wait(800);
      ok(!phoneB.got.replaced, 'B still in place');
    });

    await test('nostr: after the phone left, a page whose clock is behind may join', async () => {
      host.sig.peerGone();
      const late = side(code, 'guest');
      late.sig.born -= 10 * 60_000; // its clock is 10 minutes behind
      await late.sig.post({ t: 'hello' });
      await until(() => host.got.filter(m => m.t === 'hello' && m.newPeer).length === 3);
    });

    await test('nostr: the host can send a last message while closing (the phone hears that it gave up)', async () => {
      const c2 = newCode();
      const h = side(c2, 'host'), p = side(c2, 'guest');
      await p.sig.post({ t: 'hello' });
      await until(() => h.got.length === 1);
      await h.sig.post({ t: 'offer', sdp: 'x', oid: 'o' });
      await until(() => p.got.length === 1);
      await h.sig.close({ t: 'bye', why: 'nodirect' });
      await until(() => p.got.some(m => m.t === 'bye' && m.why === 'nodirect'));
      ok(h.sig.closed);
    });

    await test('nostr: a different code hears nothing', async () => {
      const other = side(newCode(), 'host');
      await wait(500);
      eq(other.got, []);
    });
  } finally {
    for (const s of open) s.close();
    relay.close();
  }
}
