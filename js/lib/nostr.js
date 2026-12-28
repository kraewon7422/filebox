// v9: signaling for phone ↔ PC transfer without our own server (the published site).
//
// The two browsers only need to swap a few small setup messages (WebRTC offer / answer); the files then go
// directly between them. Here those messages travel through public Nostr relays: small message boards on the
// internet that pass a signed message on to whoever listens for its tag and keep nothing (ephemeral kind).
//
// The room code is the secret. PBKDF2 (300 000 rounds) turns it into
//   topic: the tag both sides listen on (relays see only this)
//   key:   AES-GCM key for every message (relays can not read them)
// The slow derivation means the code can not be found from the public tag by trying all 2^50 codes.
// Each page signs with a fresh throwaway key (BIP-340 Schnorr, as Nostr requires), and that public key is
// bound into the encryption (AES-GCM additional data): a copied message re-signed by someone else fails to
// decrypt. Files never go through the relays.
import { schnorr } from '../../vendor/noble/secp256k1.js';

export const KIND = 25050;               // ephemeral range 20000–29999: relays forward, never store
export const RELAYS = [
  'wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net',
  'wss://relay.nostr.net', 'wss://relay.snort.social', 'wss://nostr.mom',
];
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I: easy to type from a screen
export const CODE_LEN = 10;                       // 32^10 = 2^50 possible codes
const ROUNDS = 300_000;
const HELLO_EVERY = 2500;
export const GUEST_WAIT = 45_000;                 // the phone gives up if no PC answers within this
export const CONNECT_WAIT = 9000;
const WINDOW = 3600;                              // seconds: events older or newer than this are ignored (clock skew)

export function newCode() {
  const r = crypto.getRandomValues(new Uint8Array(CODE_LEN));
  return [...r].map(b => ALPHA[b & 31]).join(''); // 256 = 8 × 32: every letter equally likely
}
export const isWebCode = code => code.length === CODE_LEN && [...code].every(c => ALPHA.includes(c));
export const showCode = code => `${code.slice(0, 5)}-${code.slice(5)}`;

const enc = new TextEncoder(), dec = new TextDecoder();
const hex = u8 => [...u8].map(b => b.toString(16).padStart(2, '0')).join('');
const unhex = h => Uint8Array.from(h.match(/../g) || [], b => parseInt(b, 16));
const sha = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof s === 'string' ? enc.encode(s) : s));
const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const rid = () => hex(crypto.getRandomValues(new Uint8Array(8)));
const eventId = ev => sha(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])).then(hex);

/** Code → { topic (hex), key (AES-GCM) }, slowly on purpose. */
export async function derive(code) {
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('filebox/1/room'), iterations: ROUNDS }, base, 512));
  return {
    topic: hex(await sha(bits.subarray(0, 32))),
    key: await crypto.subtle.importKey('raw', bits.subarray(32), 'AES-GCM', false, ['encrypt', 'decrypt']),
  };
}

/**
 * One side's signaling over Nostr. Callbacks: onMsg(msg), onReplaced(), onDead(reason).
 * Host: talks to the newest phone page (a hello carries when its page started; an older page never wins back).
 *   A hello that switches to another page arrives with newPeer: true.
 * Guest: says hello until an offer for it arrives; once it had one, an offer for another page of the same
 *   host means a newer tab took over.
 */
export class NostrSignal {
  constructor({ code, side, relays = RELAYS, onMsg, onReplaced, onDead }) {
    Object.assign(this, { code, side, relays, onMsg, onReplaced, onDead });
    const k = schnorr.keygen();
    this.sk = k.secretKey;
    this.pub = hex(k.publicKey);
    this.born = Date.now();      // when this page started (the newest phone page wins)
    this.peer = null;            // the other side's public key, once known
    this.peerBorn = 0;
    this.hadOffer = false;       // guest: the host has talked to this page
    this.seen = new Set();       // event ids already handled (one event arrives once per relay)
    this.hellos = new Set();     // hello ids the host has acted on
    this.sent = [];
    this.sockets = new Map();    // url → { ws, tries, timer }
    this.closed = false;
    this.ready = derive(code).then(d => { Object.assign(this, d); });
    this.ready.then(() => { for (const u of relays) this.open(u); });
    // no relay at all within a while: the internet (or every relay) is out of reach
    this.deadTimer = setTimeout(() => { if (!this.anyOpen && !this.closed) this.onDead?.('relays'); }, 12000);
  }

  get anyOpen() { return [...this.sockets.values()].some(s => s.ws?.readyState === 1); }

  open(url) {
    if (this.closed) return;
    const s = this.sockets.get(url) || { tries: 0 };
    let ws;
    try { ws = new WebSocket(url); } catch { return; }
    s.ws = ws;
    this.sockets.set(url, s);
    const sub = rid();
    ws.onopen = () => {
      s.tries = 0;
      ws.send(JSON.stringify(['REQ', sub, { kinds: [KIND], '#x': [this.topic], since: Math.floor(Date.now() / 1000) - WINDOW }]));
      for (const ev of this.recent()) ws.send(JSON.stringify(['EVENT', ev])); // what we said before this relay came up
    };
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m[0] === 'EVENT' && m[1] === sub && m[2]) this.receive(m[2]);
    };
    ws.onclose = () => {
      if (this.closed) return;
      s.tries++;
      clearTimeout(s.timer);
      s.timer = setTimeout(() => this.open(url), Math.min(30000, 1000 * 2 ** s.tries)); // try again, slower each time
    };
    ws.onerror = () => {};
  }

  /** Events this side sent in the last 20 s, for a relay that (re)connects late. */
  recent() { const now = Date.now(); this.sent = this.sent.filter(x => now - x.at < 20000); return this.sent.map(x => x.ev); }

  async receive(ev) {
    if (!ev || ev.kind !== KIND || ev.pubkey === this.pub || this.seen.has(ev.id)) return;
    if (!Array.isArray(ev.tags) || !ev.tags.some(t => t?.[0] === 'x' && t?.[1] === this.topic)) return;
    if (!(Math.abs(Date.now() / 1000 - ev.created_at) <= WINDOW)) return;
    if (!/^[0-9a-f]{64}$/.test(ev.pubkey) || !/^[0-9a-f]{128}$/.test(ev.sig) || typeof ev.content !== 'string') return;
    let env;
    try {
      // id and signature first: only then is the sender really the holder of that key
      const id = await eventId(ev);
      if (id !== ev.id || !(await schnorr.verifyAsync(unhex(ev.sig), unhex(id), unhex(ev.pubkey)))) return;
      if (this.seen.has(id)) return;
      this.seen.add(id);
      if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-2500));
      // the sender's key is part of the encryption: someone who copies the text and signs it again fails here
      const raw = unb64(ev.content);
      env = JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: enc.encode(ev.pubkey) }, this.key, raw.subarray(12))));
    } catch { return; } // not ours (other code) or damaged
    if (this.closed || !env?.m || env.side === this.side) return;
    const m = env.m;
    if (this.side === 'host') {
      if (m.t === 'hello') {
        if (this.hellos.has(m.hid)) return;                       // the same hello again: already answered
        const born = +m.born || 0;
        if (this.peer && ev.pubkey !== this.peer && born < this.peerBorn) return; // an older page: the newer one keeps it
        this.hellos.add(m.hid);
        const newPeer = ev.pubkey !== this.peer;
        this.peer = ev.pubkey; this.peerBorn = Math.max(born, this.peerBorn);
        this.onMsg?.({ ...m, newPeer });
        return;
      }
      if (ev.pubkey !== this.peer) return;                         // only the current phone page
    } else {
      if (env.to !== this.pub) {                                   // the host talks to another page of this code
        // only an offer meant for a page that started after this one (a copied old offer carries an older one)
        if (this.hadOffer && ev.pubkey === this.peer && m.t === 'offer' && +m.tb > this.born) this.onReplaced?.();
        return;
      }
      if (m.t === 'offer') {
        if (this.peer && ev.pubkey !== this.peer) return;          // a second host for the same code: ignore
        this.peer = ev.pubkey; this.hadOffer = true; this.stopHello();
      } else if (ev.pubkey !== this.peer) return;
    }
    this.onMsg?.(m);
  }

  /** Host: the phone page left; the next one may come from any page (its clock may be behind the old one's). */
  peerGone() { this.peerBorn = 0; }

  /** Send one message; resolves true once it went out on at least one relay. */
  async post(m) {
    await this.ready;
    if (this.closed) return false;
    if (m.t === 'hello' && this.side === 'guest') { m = { ...m, hid: rid(), born: this.born }; this.startHello(m); }
    return this.publish(m);
  }

  async publish(m) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    if (this.side === 'host' && m.t === 'offer') m = { ...m, tb: this.peerBorn }; // which phone page it is for
    const env = { side: this.side, to: this.side === 'host' ? this.peer : null, m };
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(this.pub) }, this.key, enc.encode(JSON.stringify(env))));
    const body = new Uint8Array(12 + ct.length); body.set(iv); body.set(ct, 12);
    const ev = { pubkey: this.pub, created_at: Math.floor(Date.now() / 1000), kind: KIND, tags: [['x', this.topic]], content: b64(body) };
    ev.id = await eventId(ev);
    ev.sig = hex(await schnorr.signAsync(unhex(ev.id), this.sk));
    this.recent();
    this.sent.push({ at: Date.now(), ev });
    const msg = JSON.stringify(['EVENT', ev]);
    let n = 0;
    for (const s of this.sockets.values()) if (s.ws?.readyState === 1) { try { s.ws.send(msg); n++; } catch { /* closing */ } }
    return n > 0;
  }

  /** The guest repeats its hello (same id) until an offer arrives: relays keep nothing for a late listener. */
  startHello(m) {
    this.stopHello();
    this.helloTimer = setInterval(() => { if (!this.closed) this.publish(m); }, HELLO_EVERY);
  }
  stopHello() { clearInterval(this.helloTimer); this.helloTimer = null; }

  /** Stop. `last`: one more message to send first (e.g. the host telling the phone it gave up). */
  async close(last = null) {
    if (this.closed) return;
    this.closed = true;
    this.stopHello();
    clearTimeout(this.deadTimer);
    if (last) {
      try { await this.ready; await this.publish(last); } catch { /* nothing more to do */ }
      await new Promise(r => setTimeout(r, 300)); // let the sockets send it
    }
    for (const s of this.sockets.values()) { clearTimeout(s.timer); try { s.ws?.close(); } catch { /* already */ } }
  }
}

/** Public STUN servers: they tell each device its own internet address, so a direct path can be found. */
export const STUN = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
