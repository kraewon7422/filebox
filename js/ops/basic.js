// v0 tools: inspect (file detective + preview), fix extension, pack into zip.
import { defineOp, all, checkCancel } from './registry.js';
import { extMismatch, KIND_LABEL } from '../core/detect.js';
import { humanSize, sha256Hex, withExt, readAt } from '../core/bytes.js';
import { writeZip } from '../core/zip.js';
import { h, readText, previewUrl, text, raw } from '../ui.js';
import { t } from '../i18n.js';

defineOp({
  id: 'inspect', group: '정보', icon: 'info', title: '파일 정보',
  desc: '내용으로 실제 형식 확인, 미리보기',
  accepts: items => items.length === 1,
  async view([it], ctx) {
    const { body, alive, onGone } = ctx.sheet('파일 정보', it.name);
    const d = it.det;
    const mm = extMismatch(it.name, d);
    const kv = h('dl.kv',
      h('dt', '진짜 형식'), h('dd', d.label, d.ext ? ` (.${d.ext})` : null),
      h('dt', '종류'), h('dd', KIND_LABEL[d.kind] || d.kind),
      h('dt', '크기'), h('dd', `${humanSize(it.blob.size)} (${it.blob.size.toLocaleString()} 바이트)`),
      d.detail ? [h('dt', '세부'), h('dd', d.detail)] : null,
      mm ? [h('dt', '확장자'), h('dd', h('span.flag.danger', `이름은 .${mm.actual}인데 내용은 .${mm.expected}예요`))] : null,
      h('dt', '첫 바이트'), h('dd', h('code', [...await readAt(it.blob, 0, 16)].map(x => x.toString(16).padStart(2, '0')).join(' '))),
      h('dt', 'SHA-256'), h('dd', h('code#sha', it.blob.size > 512 * 2 ** 20 ? '(512 MB 넘는 파일은 생략)' : '계산 중…')),
    );
    if (!alive()) return; // another window opened while reading
    const pv = h('div.preview');
    body.append(pv, h('h3.pv-info', '파일 정보'), kv); // v13: the preview first, the details under it
    const sha = kv.querySelector('#sha');
    if (it.blob.size <= 512 * 2 ** 20) sha256Hex(it.blob).then(x => { sha.textContent = x; });
    await renderPreview(it, pv, { alive, onGone });
  },
});

/** Render a quick preview of an item into `el`. Later versions register more renderers. */
export const PREVIEWERS = [];
/**
 * vctx: { alive(), onGone(fn) } of the window the preview sits in. Without one (a preview inside another view),
 * the preview counts as alive while its box is on the page, and frees its resources once the box is gone.
 */
export async function renderPreview(it, el, vctx) {
  const d = it.det;
  const box = h('div.pv');
  el.append(box);
  if (!vctx) {
    const fns = [];
    const timer = setInterval(() => { if (!box.isConnected) { clearInterval(timer); fns.splice(0).forEach(f => { try { f(); } catch { /* ignore */ } }); } }, 1500);
    vctx = { alive: () => box.isConnected, onGone: fn => { if (box.isConnected) fns.push(fn); else fn(); } };
  }
  const { VIEWERS } = await import('../lib/viewer.js');
  for (const p of [...PREVIEWERS, ...VIEWERS]) {
    if (!p.accepts(it)) continue;
    try { return await p.render(it, box, vctx); } catch (e) {
      console.warn('preview failed', e);
      if (vctx.alive()) box.replaceChildren(h('p.flag.danger', raw(t(e?.message || String(e)))));
      return;
    }
  }
  el = box;
  const url = () => previewUrl(new Blob([it.blob], { type: d.mime }));
  if (d.kind === 'image' && ['png', 'jpg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'].includes(d.ext)) {
    el.append(h('img', { src: url(), alt: raw(it.name) }));
  } else if (d.kind === 'video' && ['mp4', 'webm', 'mov', 'ogv', 'mkv'].includes(d.ext)) {
    el.append(h('video', { src: url(), controls: true }));
  } else if (d.kind === 'audio' && ['mp3', 'wav', 'ogg', 'opus', 'flac', 'm4a', 'aac'].includes(d.ext)) {
    el.append(h('audio', { src: url(), controls: true }));
  } else if (d.kind === 'text') {
    const body = await readText(it.blob, 128 * 1024);
    el.append(h('pre', text(body), it.blob.size > 128 * 1024 ? '\n…(앞부분만 보여 줘요)' : null));
  } else {
    el.append(h('p.hint', '이 형식은 미리보기가 없어요. 맞는 도구를 오른쪽에서 골라 보세요.'));
  }
}

defineOp({
  id: 'fix-ext', group: '정보', icon: 'tag', title: '확장자 고치기',
  desc: '실제 형식에 맞는 확장자로 사본 만들기',
  accepts: items => all(items, it => !!extMismatch(it.name, it.det)),
  suggest: () => true,
  async run(items) {
    return items.map(it => ({ name: withExt(it.name, it.det.ext), blob: it.blob, note: `.${it.det.ext}로 고침` }));
  },
});

defineOp({
  id: 'pack-zip', group: '압축', icon: 'zip', title: 'ZIP으로 압축',
  desc: '고른 파일을 ZIP 하나로, 한글 이름 깨짐 방지',
  accepts: items => items.length >= 1 && items.every(it => it.blob.size < 3.5 * 2 ** 30),
  params: [
    { key: 'name', label: '묶음 이름', type: 'text', default: '묶음.zip' },
    { key: 'password', label: '암호 (비우면 없음)', type: 'password', default: '', help: 'ZipCrypto 방식. 어디서나 열리지만 보안은 약함' },
  ],
  async run(items, p, ctx) {
    const total = items.reduce((s, it) => s + it.blob.size, 0);
    if (total > 3.9 * 2 ** 30) throw new Error('4 GB가 넘으면 이 도구로 묶을 수 없어요.');
    const files = [];
    const used = new Set();
    let done = 0;
    for (const it of items) {
      checkCancel(ctx.signal);
      let path = it.name;
      for (let n = 2; used.has(path); n++) path = it.name.replace(/(\.[^./]+)?$/, ` (${n})$1`);
      used.add(path);
      files.push({ path, data: new Uint8Array(await it.blob.arrayBuffer()), password: p.password || undefined });
      done += it.blob.size;
      ctx.progress(done / total * 0.5, `${path} 읽는 중`);
    }
    ctx.progress(0.6, '압축하는 중');
    const z = await writeZip(files);
    let name = (p.name || '묶음.zip').trim();
    if (!/\.zip$/i.test(name)) name += '.zip';
    return [{ name, blob: new Blob([z], { type: 'application/zip' }), note: `${items.length}개 묶음` }];
  },
});

/* ── v11: 7Z and TAR archives ── */
const PACK_FORMATS = [['7z', '7Z (작고 암호 가능)'], ['tar.gz', 'TAR.GZ (리눅스, 맥)'], ['tar.xz', 'TAR.XZ (더 작게)'], ['tar', 'TAR (압축 없음)']];
const LEVELS = [['1', '빠르게'], ['5', '보통'], ['9', '가장 작게']];

defineOp({
  id: 'pack-archive', group: '압축', icon: 'zip', title: '7Z, TAR로 압축',
  desc: '7Z, TAR.GZ, TAR.XZ로 묶기',
  accepts: items => items.length >= 1,
  params: [
    { key: 'format', label: '형식', type: 'select', default: '7z', options: PACK_FORMATS },
    { key: 'level', label: '압축 정도', type: 'select', default: '5', options: LEVELS, help: 'TAR.GZ는 브라우저 기본 압축이라 늘 같아요' },
    { key: 'name', label: '묶음 이름', type: 'text', default: '묶음' },
    { key: 'password', label: '암호 (7Z만, 비우면 없음)', type: 'password', default: '', help: 'AES-256. 파일 이름도 숨겨요' },
  ],
  async run(items, p, ctx) {
    const total = items.reduce((s, it) => s + it.blob.size, 0);
    const engine = p.format === '7z' || p.format === 'tar.xz';
    // the 7-Zip engine holds the whole result in memory (about 3× the input at peak): phones get a lower cap
    const phone = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    const cap = phone ? 0.5 * 2 ** 30 : 1.5 * 2 ** 30;
    if (engine && total > cap) throw new Error(t('7Z, TAR.XZ는 {0}까지 묶을 수 있어요. TAR.GZ나 ZIP을 써 주세요.', { 0: phone ? '500 MB' : '1.5 GB' }));
    if (!engine && total > 8 * 2 ** 30) throw new Error(t('8 GB가 넘으면 묶을 수 없어요.'));
    if (p.password && p.format !== '7z') throw new Error(t('암호는 7Z 형식에만 걸 수 있어요.'));
    // unique paths, ignoring case (Windows and macOS would overwrite A.txt with a.txt), and never a file named like a
    // folder another file sits in ('docs' next to 'docs/a.txt' would lose one of them)
    const files = [], used = new Set(), dirs = new Set();
    for (const it of items) { const parts = it.name.split('/'); for (let k = 1; k < parts.length; k++) dirs.add(parts.slice(0, k).join('/').toLowerCase()); }
    for (const it of items) {
      let path = it.name;
      for (let n = 2; used.has(path.toLowerCase()) || dirs.has(path.toLowerCase()); n++) path = it.name.replace(/(\.[^./]+)?$/, ` (${n})$1`);
      used.add(path.toLowerCase());
      files.push({ path, blob: it.blob, mtime: it.blob.lastModified });
    }
    if (p.format === '7z') { // the engine's file system cuts names at 255 bytes, and 7-Zip would then skip the file
      const enc = new TextEncoder();
      const long = files.find(f => f.path.split('/').some(seg => enc.encode(seg).length > 255));
      if (long) throw new Error(t('이름이 너무 긴 파일은 7Z에 넣을 수 없어요 (한글 약 85자까지): {0}. 이름을 줄이거나 TAR.GZ를 써 주세요.', { 0: long.path }));
    }
    let name = (p.name || t('묶음')).trim().replace(/\.(7z|tar|tar\.gz|tgz|tar\.xz|txz)$/i, '') || t('묶음');
    name += '.' + p.format;
    const level = Number(p.level) || 5;
    const { sevenZipClient } = await import('../lib/sevenzip-client.js');
    const stop = () => sevenZipClient.abort();
    ctx.signal?.addEventListener('abort', stop, { once: true });
    try {
      let blob;
      if (p.format === '7z') {
        ctx.progress(null, t('7Z로 압축하는 중'));
        checkCancel(ctx.signal); // Stop pressed while the engine was loading
        blob = new Blob([await sevenZipClient.pack7z(files, level, p.password || '')], { type: 'application/x-7z-compressed' });
      } else {
        const { tarBlob, gzipBlob } = await import('../core/tarwrite.js');
        const tar = tarBlob(files);
        if (p.format === 'tar') blob = tar;
        else if (p.format === 'tar.gz') blob = await gzipBlob(tar, ctx.signal, n => ctx.progress(n / tar.size, t('TAR.GZ로 압축하는 중')));
        else {
          ctx.progress(null, t('TAR.XZ로 압축하는 중'));
          checkCancel(ctx.signal);
          blob = new Blob([await sevenZipClient.xz(tar, 'archive.tar', level)], { type: 'application/x-xz' });
        }
      }
      checkCancel(ctx.signal);
      return [{ name, blob, note: t('{0}개 묶음 · {1}', { 0: items.length, 1: humanSize(blob.size) }) }];
    } finally {
      ctx.signal?.removeEventListener('abort', stop);
    }
  },
});

