// v8: phone ↔ PC transfer screen. The PC shows a QR code; the phone scans it and joins; then either side can
// send files. Received files land on the workbench.
// Two ways to meet: the share server on this PC (npm run share: the phone opens the app from this PC), or,
// on the published site, public relays for the setup messages only (v9, js/lib/nostr.js).
import { defineOp } from './registry.js';
import { humanSize } from '../core/bytes.js';
import { h, toast, raw, downloadBlob } from '../ui.js';
import { t } from '../i18n.js';

const lazy = { link: () => import('../lib/transfer.js'), qr: () => import('../../vendor/qrcode/qrcode.mjs') };
const BIG_ON_PHONE = 1024 * 2 ** 20; // above this, a phone may run out of memory while receiving

defineOp({
  id: 'transfer', group: '전송', icon: 'phone', title: '폰 ↔ PC 전송',
  desc: '같은 와이파이에서 QR로 연결해 파일 주고받기',
  standalone: true,
  accepts: () => true,
  view: transferView,
});

/** A join code from the page address (?join=ABC123), taken once. */
export function takeJoinCode() {
  const u = new URL(location.href);
  const code = u.searchParams.get('join');
  if (!code) return null;
  u.searchParams.delete('join');
  history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || null;
}

async function qrSvg(text) {
  const { default: qrcode } = await lazy.qr();
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true, alt: t('접속 QR 코드') });
}

const isPhone = () => matchMedia('(pointer: coarse)').matches || (navigator.deviceMemory || 8) <= 4;

async function transferView(items, ctx, { join = null } = {}) {
  const { body, alive, onGone, dialog } = ctx.sheet('폰 ↔ PC 전송');
  const T = await lazy.link();
  const info = await T.shareInfo();
  if (!alive()) return;
  const web = !info; // no share server here: meet through public relays
  if (web && !window.isSecureContext) {
    body.replaceChildren(h('p.flag.info', '이 주소에서는 전송을 쓸 수 없어요. https 주소나 이 컴퓨터(localhost)에서 연 파일상자에서 쓰세요.'));
    return;
  }
  let link = null;
  onGone(() => link?.close());
  // closing by Esc or a tap outside while files are moving: the first try only warns
  let warned = 0;
  const guard = e => {
    if (!link?.busy || Date.now() - warned < 5000) return;
    e.preventDefault();
    warned = Date.now();
    toast(t('파일을 주고받는 중이에요. 그래도 닫으려면 한 번 더 누르세요.'), 'err');
  };
  dialog?.addEventListener('cancel', guard);
  onGone(() => dialog?.removeEventListener('cancel', guard));

  const rows = new Map(); // file id → { el, fill, note, … }
  const status = h('p.xfer-status', { role: 'status' });
  const listEl = h('ul.xfer-list');
  const sendIn = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => { const fs = [...sendIn.files]; sendIn.value = ''; sendFiles(fs.map(f => ({ name: f.name, blob: f }))); } });

  const STATE = {
    waiting: web ? '폰에서 QR 코드를 찍으세요. 같은 와이파이면 가장 잘 됩니다.' : '폰에서 QR 코드를 찍으세요. 같은 와이파이여야 합니다.',
    connecting: '연결하는 중…',
    direct: '연결됨. 파일은 서버를 거치지 않고 바로 갑니다.',
    relay: '연결됨. 직접 연결이 안 돼서 이 컴퓨터의 전송 서버를 거쳐 보냅니다.',
    left: '상대가 잠시 나갔어요. 다시 돌아오면 이어집니다.',
    closed: '연결이 끝났어요. 다시 하려면 아래 버튼을 누르세요.',
  };
  const again = h('button.btn', { type: 'button', id: 'xferAgain', hidden: true, onclick: () => restart() }, '새로 연결');
  const setStatus = (s, why) => {
    const whyText = { replaced: '다른 탭에서 이 연결을 이어받았어요. 이 탭은 닫아도 됩니다.', nodirect: T.ERR.noDirect, nosignal: T.ERR.noSignal, nohost: T.ERR.noHost }[why];
    status.textContent = t(s === 'closed' && whyText ? whyText : why === 'replaced' ? whyText : STATE[s] || s); status.dataset.state = s;
    sendBtns.forEach(b => { b.disabled = !link?.ready; });
    again.hidden = s !== 'closed' && s !== 'left';
  };
  const fail = msg => { status.textContent = t(msg); status.dataset.state = 'closed'; again.hidden = false; };

  function row(id, name, size, dir) {
    let r = rows.get(id);
    if (r) return r;
    const fill = h('i');
    const note = h('small', `${dir === 'in' ? '↓' : '↑'} ${humanSize(size)}`);
    const el = h('li', { dataset: { id, dir } }, h('div.xfer-name', h('span.dupe-path', raw(name)), note), h('div.bar', fill));
    listEl.prepend(el);
    r = { el, fill, note, name, size, dir };
    rows.set(id, r);
    return r;
  }
  const failRow = (r, error) => { r.el.classList.add('failed'); r.note.textContent = `${r.dir === 'in' ? '↓' : '↑'} ${t('실패')}: ${t(error)}`; };

  async function sendFiles(files) {
    if (!link?.ready) { toast(t('아직 연결되지 않았어요.'), 'err'); return; }
    for (const f of files) {
      const id = T.newFileId();
      const r = row(id, f.name, f.blob.size, 'out');
      r.note.textContent = `↑ ${humanSize(r.size)} · ${t('기다리는 중')}`;
      link.send(f.blob, f.name, id).then(() => {
        r.fill.style.width = '100%'; r.el.classList.add('done');
        r.note.textContent = `↑ ${humanSize(r.size)} · ${t('보냄')}`;
        ctx.log(t('전송: {0} 보냄', { 0: f.name }), 'ok');
      }, e => failRow(r, e.message));
    }
  }

  function wire(l) {
    link = l;
    l.addEventListener('state', e => { setStatus(e.detail.state, e.detail.why); qrBox.hidden = l.ready || e.detail.state === 'closed'; });
    l.addEventListener('incoming', e => {
      const r = row(e.detail.id, e.detail.name, e.detail.size, 'in');
      if (e.detail.size > BIG_ON_PHONE && isPhone()) r.note.textContent = `↓ ${humanSize(e.detail.size)} · ${t('큰 파일이라 폰 메모리가 모자라면 실패할 수 있어요')}`;
    });
    l.addEventListener('progress', e => {
      const d = e.detail;
      const r = rows.get(d.id);
      if (!r) return;
      r.fill.style.width = `${d.size ? Math.round(d.done / d.size * 100) : 100}%`;
      if (d.dir === 'out' && d.done) r.note.textContent = `↑ ${humanSize(r.size)} · ${d.done >= d.size ? t('확인 기다리는 중') : t('보내는 중')}`;
    });
    l.addEventListener('file', async e => {
      const d = e.detail;
      const r = row(d.id, d.name, d.blob.size, 'in');
      r.fill.style.width = '100%'; r.el.classList.add('done');
      r.note.textContent = `↓ ${humanSize(d.blob.size)} · ${t('받음')}`;
      r.el.append(h('button.btn.small', { type: 'button', onclick: () => downloadBlob(d.blob, d.name) }, '저장'));
      await ctx.add([{ name: d.name, blob: d.blob }], t('폰 ↔ PC 전송'));
      ctx.log(t('전송: {0} 받음', { 0: d.name }), 'ok');
    });
    l.addEventListener('failed', e => {
      if (e.detail.dir === 'out') return; // the send promise reports it
      failRow(rows.get(e.detail.id) || row(e.detail.id, e.detail.name || '?', 0, 'in'), e.detail.error);
    });
    setStatus(l.state);
  }

  const sendBtns = [];
  const pickBtn = h('button.btn.primary', { type: 'button', id: 'xferPick', disabled: true, onclick: () => sendIn.click() }, '파일 골라 보내기');
  sendBtns.push(pickBtn);
  if (items.length) {
    sendBtns.push(h('button.btn', { type: 'button', id: 'xferChosen', disabled: true, onclick: () => sendFiles(items.map(it => ({ name: it.name, blob: it.blob }))) }, t('고른 파일 {0}개 보내기', { 0: items.length })));
  }
  const qrBox = h('div.xfer-qr');

  /** Open a link; if the sheet was closed meanwhile, close it again at once. */
  async function open(make) {
    let l;
    try { l = await make(); } catch (e) { if (alive()) fail(e.message); return false; }
    if (!alive()) { l.close(); return false; }
    wire(l);
    return true;
  }

  async function host() {
    if (!await open(() => T.Link.host({ ...T.defaults, web }))) return;
    const lan = web ? [] : info.lan || [];
    const pick = h('select', { id: 'xferAddr', onchange: () => draw() }, lan.map(u => h('option', { value: u }, raw(u))));
    const codeEl = h('b.xfer-code', raw(web ? T.showCode(link.code) : link.code));
    const urlEl = h('span.dupe-path');
    const pic = h('div.xfer-qr-img');
    async function draw() {
      // web: this very page (works under a sub-folder such as /filebox/); share server: this PC's Wi-Fi address
      const url = web ? `${location.origin}${location.pathname}?join=${link.code}` : `${pick.value || location.origin}/?join=${link.code}`;
      urlEl.textContent = url;
      pic.innerHTML = await qrSvg(url); // the SVG is made here from our own text, not taken from anywhere
    }
    qrBox.hidden = false;
    qrBox.replaceChildren(pic,
      h('div.xfer-how', ...[
        h('p', '폰 카메라로 QR을 찍으세요. 또는 폰 브라우저에서 아래 주소를 엽니다.'),
        urlEl,
        h('p', t('연결 코드'), ' ', codeEl),
        ...(web ? [
          h('p.hint', '연결을 잇는 메시지만 공개 중계 서버를 거치고, 암호화돼 있어요. 파일은 두 기기 사이로 바로 갑니다.'),
          h('p.hint', '코드를 아는 사람은 누구나 들어올 수 있어요. 코드를 남에게 보여 주지 마세요.'),
        ] : [
          lan.length > 1 ? h('label.field', { for: 'xferAddr' }, h('span', '이 컴퓨터 주소'), pick) : null,
          !lan.length ? h('p.flag.danger', '와이파이 주소를 찾지 못했어요. 이 컴퓨터가 와이파이에 연결돼 있는지 확인하세요.') : null,
          h('p.hint', '집 와이파이에서만 쓰세요. 같은 와이파이의 누구나 이 주소에 들어올 수 있어요.'),
          h('p.hint', 'Windows 방화벽이 물으면 "개인 네트워크"에서 허용을 누르세요.'),
        ]),
      ].filter(Boolean)));
    await draw();
  }

  async function guest(code) { await open(() => T.Link.join(code, { ...T.defaults })); }

  async function restart() {
    link?.close(); link = null;
    again.hidden = true;
    setStatus(join ? 'connecting' : 'waiting');
    if (join) await guest(join); else await host();
  }

  const codeIn = h('input', { id: 'xferCode', maxlength: 11, autocomplete: 'off', inputmode: 'text', placeholder: web ? 'ABCDE-FGHJK' : 'ABC123', style: 'text-transform: uppercase' });
  const joinForm = h('form.xfer-join', { onsubmit: e => { e.preventDefault(); link?.close(); link = null; qrBox.hidden = true; qrBox.replaceChildren(); join = codeIn.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); guest(join); } },
    h('label.field', { for: 'xferCode' }, h('span', '연결 코드로 들어가기'), codeIn), h('button.btn', { type: 'submit' }, '연결'));

  body.append(status, qrBox, h('div.row.xfer-send', ...sendBtns, again, sendIn), listEl);
  if (!join) body.append(h('details.xfer-more', h('summary', '이 기기가 폰이라면'), joinForm));
  if (join) await guest(join); else await host();
}
