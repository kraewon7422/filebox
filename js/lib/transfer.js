// v8: phone ↔ PC transfer, browser side.
//
// Two browsers meet in a room on the share server (server/share.mjs), then talk directly over WebRTC.
// Files go in 64 KB pieces over one data channel, one file at a time, each checked with CRC-32 at the end;
// the receiver answers ok / not ok, and only then does the sender count the file as sent.
// If no direct connection comes up within a few seconds, files go through the server's relay instead
// (a plain upload from one side piped to a download on the other).
//
// Error messages are Korean sentences (the interface translates them for English).
import { crc32 } from '../core/bytes.js';
import { NostrSignal, newCode, isWebCode, showCode, STUN, CONNECT_WAIT, GUEST_WAIT } from './nostr.js';

export { isWebCode, showCode };

const CHUNK = 64 * 1024;
const HIGH = 4 * 2 ** 20, LOW = 1 * 2 ** 20; // data channel buffer limits (send waits above HIGH until LOW)
const FOLD = 16 * 2 ** 20;                   // received pieces are folded into a Blob every 16 MB (lets the browser keep them off the heap)
const P2P_WAIT = 8000;
const ACK_WAIT = 60_000;
export const MAX_FILE = 4 * 2 ** 30;

export const ERR = {
  server: '전송 서버에 연결할 수 없어요. 서버 창(npm run share)이 켜져 있는지 보세요.',
  noRoom: '코드에 맞는 연결이 없어요. PC 화면의 QR을 다시 찍으세요.',
  taken: '이미 다른 기기가 연결했어요.',
  tooMany: '시도가 너무 많아요. 몇 분 뒤에 다시 해 보세요.',
  busy: '전송 서버가 바빠요. 잠시 뒤에 다시 해 보세요.',
  notConnected: '아직 연결되지 않았어요.',
  lost: '연결이 끊겨 보내지 못했어요. 다시 연결한 뒤 보내세요.',
  lostIn: '연결이 끊겨 받다가 멈췄어요.',
  tooBig: '4 GB보다 큰 파일은 보낼 수 없어요.',
  check: '받은 파일이 보낸 파일과 달라서 버렸어요. 다시 보내세요.',
  noAnswer: '받는 쪽이 응답하지 않아요. 다시 보내세요.',
  relay: '전송 서버를 거쳐 보내다가 실패했어요. 다시 보내세요.',
  closed: '연결을 닫았어요.',
  noDirect: '두 기기를 직접 잇지 못했어요. 같은 와이파이에 연결한 뒤 다시 해 보세요.',
  noSignal: '연결 중계 서버에 닿지 않아요. 인터넷 연결을 확인하세요.',
  noHost: 'PC를 찾지 못했어요. PC 화면에 QR이 열려 있는지 보고 다시 찍으세요.',
};

/** Is this page served by the share server? → { lan: [urls], port } | null */
export async function shareInfo() {
  if (!document.querySelector('meta[name=filebox-share]')) return null; // not served by the share server
  try {
    const r = await fetch('api/info', { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.app === 'filebox' && j.share ? j : null;
  } catch { return null; }
}

const api = async (path, opts = {}) => {
  let r;
  try { r = await fetch(`api/${path}`, { cache: 'no-store', ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } }); }
  catch { throw Object.assign(new Error(ERR.server), { status: 0 }); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = r.status === 404 ? ERR.noRoom : r.status === 409 ? ERR.taken : r.status === 429 ? ERR.tooMany : r.status === 503 ? ERR.busy : `${ERR.server} (${r.status})`;
    throw Object.assign(new Error(msg), { status: r.status, code: j.error });
  }
  return j;
};

/** Developer override (tests): a JSON list in localStorage, e.g. local relays instead of the public ones. */
function devList(key) {
  try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return Array.isArray(v) ? v : null; } catch { return null; }
}

let nextId = 0;
const fileId = () => `${Date.now().toString(36)}-${(nextId++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
export const newFileId = fileId;
/** Options every new link starts with (tests force the relay with { relayOnly: true }). */
export const defaults = {};

/** Collects received bytes, folding them into Blobs as it goes, with a running CRC. */
class Sink {
  constructor(meta) { Object.assign(this, meta); this.parts = []; this.blobs = []; this.pending = 0; this.got = 0; this.crc = 0; }
  push(u8) {
    this.crc = crc32(u8, this.crc); this.got += u8.length;
    this.parts.push(u8); this.pending += u8.length;
    if (this.pending >= FOLD) { this.blobs.push(new Blob(this.parts)); this.parts = []; this.pending = 0; }
  }
  blob() { return new Blob([...this.blobs, ...this.parts], { type: this.type }); }
}
const keyStore = code => `filebox-join-${code}`;

/**
 * One link between two browsers. Events (CustomEvent detail):
 *   state    { state: 'waiting' | 'connecting' | 'direct' | 'relay' | 'left' | 'closed', why? }
 *   incoming { id, name, size }                 a file starts arriving
 *   progress { id, dir: 'in'|'out', done, size }
 *   file     { id, name, type, blob }           a file arrived whole and checked
 *   failed   { id, dir, name, error }
 */
export class Link extends EventTarget {
  static async host(opts = {}) {
    if (opts.web) return new Link({ code: newCode(), side: 'host', web: true }, opts);
    const r = await api('rooms', { method: 'POST', body: '{}' }); return new Link(r, opts);
  }
  static async join(code, opts = {}) {
    code = String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (isWebCode(code)) return new Link({ code, side: 'guest', web: true }, opts);
    // a short code belongs to a share server; without one here it can only be a typo
    if (!document.querySelector('meta[name=filebox-share]')) throw Object.assign(new Error(ERR.noRoom), { status: 404 });
    let old = null;
    try { old = localStorage.getItem(keyStore(code)); } catch { /* private mode */ }
    const r = await api(`rooms/${code}/join`, { method: 'POST', body: JSON.stringify(old ? { key: old } : {}) });
    try { localStorage.setItem(keyStore(code), r.key); } catch { /* private mode */ }
    return new Link(r, opts);
  }

  constructor({ code, key, side, web = false }, { relayOnly = false, iceServers, ackWait = ACK_WAIT, relays, guestWait = GUEST_WAIT } = {}) {
    super();
    // web: the published site, no share server; signaling over public relays, direct connection only
    Object.assign(this, { code, key, side, web, relayOnly, ackWait, iceServers: iceServers ?? devList('filebox-ice') ?? (web ? STUN : []) });
    this.guestWait = guestWait;
    this.tries = 0;
    this.oid = null;                // web: id of the current offer (a late answer to an older one is ignored)
    this.seenOffers = new Set();
    this.checking = 0;              // relay files whose CRC is being worked out
    this.state = side === 'host' ? 'waiting' : 'connecting';
    this.outQueue = Promise.resolve();
    this.incoming = null;          // file being received over the data channel
    this.acks = new Map();         // id → { resolve, reject } waiting for the receiver's answer
    this.relayDone = new Map();    // id → crc told by the sender (relay), or a waiter
    this.relayJobs = new Set();    // AbortControllers of running relay downloads
    this.uploads = new Set();      // running relay uploads (XMLHttpRequest)
    if (web) {
      this.sig = new NostrSignal({
        code, side, relays: relays ?? devList('filebox-relays') ?? undefined,
        onMsg: m => this.onSignal(m),
        onReplaced: () => this.close('replaced'),
        onDead: () => { if (!this.ready) this.close('nosignal'); },
      });
      if (side === 'guest') { this.post({ t: 'hello' }); this.armGuestWait(); }
      return;
    }
    this.es = new EventSource(`api/rooms/${code}/events?key=${key}`);
    this.es.addEventListener('peer', e => this.onPeer(JSON.parse(e.data)));
    this.es.addEventListener('msg', e => this.onSignal(JSON.parse(e.data)));
    this.es.addEventListener('replaced', () => this.close('replaced')); // another tab of this device took over
    this.es.onerror = () => { if (this.state !== 'closed' && this.es.readyState === EventSource.CLOSED) this.close('server'); };
    // the phone says hello once its own message stream is open, so the answer can not go to an older tab
    if (side === 'guest') this.es.addEventListener('open', () => this.post({ t: 'hello' }), { once: true });
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  setState(state, why) {
    if (this.state === state) return;
    this.state = state;
    if (state === 'direct') { this.tries = 0; clearTimeout(this.guestTimer); }
    if (state === 'closed') clearTimeout(this.guestTimer);
    if (state === 'left' && this.side === 'host') this.sig?.peerGone();
    this.emit('state', { state, why });
    // web: no server tells the phone that the PC is back, so the phone says hello until it is (for a while)
    if (this.web && this.side === 'guest' && state === 'left') { this.post({ t: 'hello' }); this.armGuestWait(); }
  }
  /** Web, phone: give up with a message if no PC answers in time (wrong code, PC tab closed, PC gave up). */
  armGuestWait() {
    clearTimeout(this.guestTimer);
    this.guestTimer = setTimeout(() => { if (!this.ready && this.state !== 'closed') this.close('nohost'); }, this.guestWait);
  }
  /** Send a signaling message; a busy server (429) is tried again a few times. */
  async post(msg) {
    if (this.sig) return this.sig.post(msg).catch(() => null);
    for (let i = 0; i < 6; i++) {
      try { return await api(`rooms/${this.code}/msg?key=${this.key}`, { method: 'POST', body: JSON.stringify(msg) }); }
      catch (e) { if (e.status !== 429 || this.state === 'closed') return null; await new Promise(r => setTimeout(r, 500 * 2 ** i)); }
    }
    return null;
  }
  get ready() { return this.state === 'direct' || this.state === 'relay'; }
  get directOpen() { return this.dc?.readyState === 'open'; }
  /** Something is being sent or received right now. */
  get busy() { return !!this.incoming || this.acks.size > 0 || this.relayJobs.size > 0 || this.uploads.size > 0 || this.checking > 0; }

  onPeer(p) {
    if (p.left) {
      // the other side's server connection dropped; a working direct channel does not need it
      if (this.state === 'direct' && this.directOpen) return;
      if (this.state !== 'closed' && this.state !== 'waiting') this.setState('left');
      return;
    }
    if (!p.online && !p.joined) return;
    if (this.side === 'host') {
      if (this.state === 'relay' || (this.state === 'left' && this.mode === 'relay')) { this.post({ t: 'relay' }); this.setState('relay'); }
      else if (this.state === 'waiting' || this.state === 'left' || (this.state === 'direct' && !this.directOpen)) this.connect();
    } else if (this.state === 'left') this.post({ t: 'hello' });
  }

  /** Host: start a connection (offer). The guest answers in onSignal. */
  async connect() {
    clearTimeout(this.p2pTimer); // an older attempt's timer must not end this one
    this.oid = null;              // until this offer goes out, no answer fits
    this.setState('connecting');
    if (this.relayOnly) { this.useRelay('test'); return; }
    this.newPc();
    const pc = this.pc;
    this.useChannel(pc.createDataChannel('files', { ordered: true }));
    try { await pc.setLocalDescription(await pc.createOffer()); } catch { return; } // replaced by a newer attempt
    if (this.web) await gathered(pc); // one message with every address in it: fewer relay messages
    if (pc !== this.pc || this.state === 'closed') return;
    this.oid = newFileId();
    this.post({ t: 'offer', sdp: pc.localDescription.sdp, oid: this.oid });
    clearTimeout(this.p2pTimer);
    this.p2pTimer = setTimeout(() => { if (this.state === 'connecting') this.useRelay('timeout'); }, this.web ? CONNECT_WAIT : P2P_WAIT);
  }

  newPc() {
    if (this.pc) this.dropDirect(ERR.lostIn); // a file half way over the old connection will not finish
    this.pc?.close();
    const pc = this.pc = new RTCPeerConnection({ iceServers: this.iceServers });
    pc.onicecandidate = e => { if (e.candidate && !this.web) this.post({ t: 'ice', c: e.candidate.toJSON() }); };
    pc.ondatachannel = e => this.useChannel(e.channel);
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      if (pc.connectionState !== 'failed') return;
      if (this.web && this.state !== 'connecting') {
        // the phone left (or the network dropped) after being connected: wait for its next hello, never give up here
        this.dropDirect(ERR.lostIn);
        if (this.state === 'direct') this.setState('left');
        return;
      }
      if (this.side === 'host' && this.state !== 'relay') this.useRelay('failed');
      // 'disconnected' can recover by itself; the channel's own close event handles a real loss
    };
  }

  useChannel(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW;
    dc.onopen = () => { clearTimeout(this.p2pTimer); this.mode = 'direct'; this.setState('direct'); };
    dc.onmessage = e => this.onData(e.data);
    dc.onclose = () => {
      if (this.dc !== dc) return;
      this.dropDirect(ERR.lostIn);
      if (this.state === 'direct') this.setState('left');
    };
  }

  dropIncoming(why) { if (this.incoming) { const f = this.incoming; this.incoming = null; this.emit('failed', { id: f.id, dir: 'in', name: f.name, error: why }); } }
  /** The direct channel is gone: whatever was on it failed. */
  dropDirect(why) {
    this.dropIncoming(why);
    for (const [id, w] of [...this.acks]) if (w.direct) { this.acks.delete(id); w.reject(new Error(ERR.lost)); }
  }

  useRelay(why) {
    clearTimeout(this.p2pTimer);
    if (this.web) { // no relay without our server: try the direct way twice more, then give up with a reason
      if (this.side !== 'host') return;
      if (++this.tries <= 2) { this.connect(); return; }
      this.lastWords = { t: 'bye', why: 'nodirect' }; // tell the phone too, so it does not wait
      this.close('nodirect');
      return;
    }
    this.pc?.close(); this.pc = null; this.dc = null;
    this.mode = 'relay';
    if (this.side === 'host') this.post({ t: 'relay' });
    this.setState('relay', why);
  }

  async onSignal(m) {
    try {
      if (m.t === 'hello' && this.side === 'host') {
        // a hello means the phone has no channel (new page, reload): make one, even if an old one looks open here
        if (this.state === 'relay' || this.mode === 'relay' && this.state === 'left') { this.post({ t: 'relay' }); this.setState('relay'); }
        // web: a newer phone page (newPeer) takes over even while connecting to the older one
        else if (this.state !== 'connecting' || m.newPeer) { this.dropDirect(ERR.lostIn); this.tries = 0; this.connect(); }
      } else if (m.t === 'offer' && this.side === 'guest') {
        if (m.oid) { if (this.seenOffers.has(m.oid)) return; this.seenOffers.add(m.oid); }
        this.newPc();
        await this.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        const pc = this.pc;
        await pc.setLocalDescription(await pc.createAnswer());
        if (this.web) await gathered(pc);
        if (pc === this.pc && this.state !== 'closed') this.post({ t: 'answer', sdp: pc.localDescription.sdp, oid: m.oid });
      } else if (m.t === 'bye' && this.side === 'guest') this.close(m.why === 'nodirect' ? 'nodirect' : 'nohost');
      else if (m.t === 'answer' && this.side === 'host' && this.pc && (!this.web || m.oid === this.oid) && this.pc.signalingState === 'have-local-offer') await this.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
      else if (m.t === 'ice' && this.pc) await this.pc.addIceCandidate(m.c).catch(() => {});
      else if (m.t === 'relay') this.useRelay('peer');
      else if (m.t === 'file' && m.relay) this.receiveRelay(m);
      else if (m.t === 'done' && m.relay) { const w = this.relayDone.get(m.id); if (typeof w === 'function') w(m); else this.relayDone.set(m.id, m); }
      else if (m.t === 'ack') this.onAck(m);
    } catch (e) { console.warn('signal', e); }
  }

  /* ── sending ── */

  /** Queue a file; resolves with its id once the other side has checked it. */
  send(blob, name, id = fileId()) {
    const job = this.outQueue.then(() => this.sendNow(id, blob, name));
    this.outQueue = job.catch(() => {});
    return job;
  }

  /**
   * Wait for the receiver's ok for this file. The wait only starts counting once everything is sent
   * (arm), so a long transfer is never mistaken for a silent receiver.
   */
  waitAck(id, direct) {
    let timer = null;
    const p = new Promise((resolve, reject) => {
      this.acks.set(id, {
        direct,
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
    });
    p.arm = () => { timer = setTimeout(() => { const w = this.acks.get(id); if (w) { this.acks.delete(id); w.reject(new Error(ERR.noAnswer)); } }, this.ackWait); };
    p.catch(() => {});
    return p;
  }
  onAck(m) {
    const w = this.acks.get(m.id);
    if (!w) return;
    this.acks.delete(m.id);
    if (m.ok) w.resolve(); else w.reject(new Error(ERR.check));
  }
  answer(id, ok) {
    const m = { t: 'ack', id, ok };
    if (this.directOpen) { try { this.dc.send(JSON.stringify(m)); return; } catch { /* fall back */ } }
    this.post(m);
  }

  async sendNow(id, blob, name) {
    try {
      if (!this.ready) throw new Error(ERR.notConnected);
      if (blob.size > MAX_FILE) throw new Error(ERR.tooBig);
      const head = { t: 'file', id, name, size: blob.size, type: blob.type || '' };
      if (this.state === 'relay') { await this.sendRelay(head, blob); return id; }
      const dc = this.dc;
      const ack = this.waitAck(id, true);
      dc.send(JSON.stringify(head));
      let crc = 0;
      for (let off = 0; off < blob.size; off += CHUNK) {
        const part = new Uint8Array(await blob.slice(off, off + CHUNK).arrayBuffer());
        crc = crc32(part, crc);
        if (dc.bufferedAmount > HIGH) await waitLow(dc);
        if (dc.readyState !== 'open') throw new Error(ERR.lost);
        dc.send(part);
        this.emit('progress', { id, dir: 'out', done: Math.min(blob.size, off + part.length), size: blob.size, name });
      }
      if (dc.readyState !== 'open') throw new Error(ERR.lost);
      dc.send(JSON.stringify({ t: 'done', id, crc }));
      if (!blob.size) this.emit('progress', { id, dir: 'out', done: 0, size: 0, name });
      ack.arm();
      await ack;
      return id;
    } catch (e) {
      const w = this.acks.get(id);
      if (w) { this.acks.delete(id); w.reject(e); }
      this.emit('failed', { id, dir: 'out', name, error: e.message });
      throw e;
    }
  }

  async sendRelay(head, blob) {
    // CRC first (read in 1 MB slices, never the whole file at once), then a plain upload of the Blob:
    // a streamed request body is not supported by every browser and some send garbage instead of failing
    let crc = 0;
    this.checking++;
    try {
      for (let off = 0; off < blob.size; off += 2 ** 20) {
        if (this.state === 'closed') throw new Error(ERR.closed);
        crc = crc32(new Uint8Array(await blob.slice(off, off + 2 ** 20).arrayBuffer()), crc);
      }
    } finally { this.checking--; }
    if (this.state === 'closed') throw new Error(ERR.closed);
    const ack = this.waitAck(head.id, false);
    await this.post({ ...head, relay: true });
    if (this.state === 'closed') throw new Error(ERR.closed);
    await new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      this.uploads.add(x);
      x.open('PUT', `api/rooms/${this.code}/relay/${head.id}?key=${this.key}`);
      x.upload.onprogress = e => this.emit('progress', { id: head.id, dir: 'out', done: e.loaded, size: blob.size, name: head.name });
      x.onload = () => { this.uploads.delete(x); x.status === 200 ? resolve() : reject(new Error(ERR.relay)); };
      x.onerror = x.onabort = () => { this.uploads.delete(x); reject(new Error(this.state === 'closed' ? ERR.closed : ERR.relay)); };
      x.send(blob);
    });
    this.emit('progress', { id: head.id, dir: 'out', done: blob.size, size: blob.size, name: head.name });
    await this.post({ t: 'done', id: head.id, crc, relay: true });
    ack.arm();
    await ack;
  }

  /* ── receiving ── */

  onData(d) {
    if (typeof d === 'string') {
      let m; try { m = JSON.parse(d); } catch { return; }
      if (m.t === 'file') {
        if (!(m.size >= 0 && m.size <= MAX_FILE)) return;
        if (this.incoming) this.dropIncoming(ERR.lostIn); // a new file before the last one ended
        this.incoming = new Sink({ id: String(m.id), name: String(m.name || 'file'), type: String(m.type || ''), size: m.size });
        this.emit('incoming', { id: this.incoming.id, name: this.incoming.name, size: m.size });
      } else if (m.t === 'done' && this.incoming?.id === m.id) {
        const f = this.incoming;
        this.incoming = null;
        this.finish(f, m.crc);
      } else if (m.t === 'ack') this.onAck(m);
      return;
    }
    const f = this.incoming;
    if (!f) return;
    f.push(new Uint8Array(d));
    this.emit('progress', { id: f.id, dir: 'in', done: f.got, size: f.size, name: f.name });
  }

  finish(f, crc) {
    const ok = f.got === f.size && f.crc === crc;
    this.answer(f.id, ok);
    if (!ok) { this.emit('failed', { id: f.id, dir: 'in', name: f.name, error: ERR.check }); return; }
    this.emit('file', { id: f.id, name: f.name, type: f.type, blob: f.blob() });
  }

  async receiveRelay(m) {
    if (!(m.size >= 0 && m.size <= MAX_FILE)) return;
    const f = new Sink({ id: String(m.id), name: String(m.name || 'file'), type: String(m.type || ''), size: m.size });
    const ctrl = new AbortController();
    this.relayJobs.add(ctrl);
    this.emit('incoming', { id: f.id, name: f.name, size: f.size });
    try {
      const r = await fetch(`api/rooms/${this.code}/relay/${encodeURIComponent(f.id)}?key=${this.key}`, { cache: 'no-store', signal: ctrl.signal });
      if (!r.ok) throw new Error(ERR.relay);
      const reader = r.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        f.push(value);
        this.emit('progress', { id: f.id, dir: 'in', done: f.got, size: f.size, name: f.name });
      }
      let told = this.relayDone.get(f.id);
      if (!told || typeof told === 'function') told = await new Promise(res => { this.relayDone.set(f.id, res); setTimeout(() => res(null), 15000); });
      this.relayDone.delete(f.id);
      if (!told) throw new Error(ERR.noAnswer);
      this.finish(f, told.crc);
    } catch (e) {
      const known = Object.values(ERR).includes(e.message);
      this.emit('failed', { id: f.id, dir: 'in', name: f.name, error: ctrl.signal.aborted ? ERR.lostIn : known ? e.message : ERR.relay });
    } finally { this.relayJobs.delete(ctrl); }
  }

  close(why) {
    if (this.state === 'closed') return;
    clearTimeout(this.p2pTimer);
    this.setState('closed', why);
    this.es?.close();
    this.sig?.close(this.lastWords);
    this.dropDirect(ERR.closed);
    for (const [id, w] of [...this.acks]) { this.acks.delete(id); w.reject(new Error(ERR.closed)); }
    for (const c of this.relayJobs) c.abort();
    for (const x of this.uploads) x.abort();
    this.pc?.close();
    if (!this.web && this.side === 'host' && why !== 'replaced') api(`rooms/${this.code}/close?key=${this.key}`, { method: 'POST', body: '{}' }).catch(() => {});
  }
}

/** Wait until the browser has found its network addresses (at most 2.5 s; whatever is there by then is used). */
function gathered(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const t = setTimeout(done, 2500);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/**
 * Wait until the channel's buffer drains, or the channel is no longer open (then the caller sees it).
 * Closing the connection from this side does not fire the channel's close event, so it is also checked often.
 */
function waitLow(dc) {
  return new Promise(resolve => {
    const done = () => { clearInterval(poll); dc.removeEventListener('bufferedamountlow', done); dc.removeEventListener('close', done); resolve(); };
    const poll = setInterval(() => { if (dc.readyState !== 'open' || dc.bufferedAmount <= LOW) done(); }, 500);
    dc.addEventListener('bufferedamountlow', done);
    dc.addEventListener('close', done);
    if (dc.readyState !== 'open' || dc.bufferedAmount <= LOW) done();
  });
}
