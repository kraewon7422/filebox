// 문서 tools: HWP/HWPX → PDF / text / Markdown, plain text → PDF.
// The HWP parser is our own Python module (js/py/hwp_fast.py) running on Pyodide in a worker.
import { defineOp, all, isExt, checkCancel } from './registry.js';
import { hwpClient } from '../lib/hwp-client.js';
import { rhwpToPdf, abortRhwp } from '../lib/rhwp-client.js';
import { withExt, splitName } from '../core/bytes.js';
import { readText } from '../ui.js';
import { plainMarks } from '../core/textpdf.js';
import { t } from '../i18n.js';

const isHwp = it => (it.det?.ext === 'hwp' && it.det.detail !== 'hwp3') || it.det?.ext === 'hwpx';

const PAGE = { key: 'pageSize', label: '종이 크기', type: 'select', default: 'A4', options: [['A4', 'A4'], ['B5', 'B5'], ['Letter', 'Letter (미국)']] };
const FONT = { key: 'fontSize', label: '글자 크기 (pt)', type: 'number', default: 10.5, min: 7, max: 20, step: 0.5 };
const NUMS = { key: 'pageNumbers', label: '쪽 번호 넣기', type: 'checkbox', default: true };

function noteOf(r, extra = '') {
  const bits = [`총 ${r.pages}쪽`];
  const miss = r.missing.reduce((s, [, n]) => s + n, 0);
  const img = r.imaged.reduce((s, [, n]) => s + n, 0);
  if (img) bits.push(`특수 글자 ${img}개는 그림으로 넣음`);
  if (miss) bits.push(`그릴 수 없는 글자 ${miss}개는 □로 표시`);
  return bits.join(' · ') + extra;
}

/** What the page-layout engine could not draw exactly, said plainly (nothing when everything was drawn). */
function layoutNote(r) {
  const s = r.stats || {};
  const bits = [`총 ${r.pages}쪽 · 원본 쪽 모양`];
  const sk = Object.values(s.skipped || {}).reduce((a, b) => a + b, 0);
  const ap = Object.values(s.approx || {}).reduce((a, b) => a + b, 0);
  if (s.missing) bits.push(`그릴 수 없는 글자 ${s.missing}개`);
  if (s.skipped?.image) bits.push(`넣지 못한 그림 ${s.skipped.image}개`);
  if (sk - (s.skipped?.image || 0) > 0) bits.push(`단순하게 그린 효과 ${sk - (s.skipped?.image || 0)}곳`);
  if (ap) bits.push(`무늬·그러데이션 ${ap}곳은 한 색으로`);
  return bits.join(' · ');
}

/** Let the 멈추기 button stop the worker. */
const wireCancel = ctx => ctx.signal?.addEventListener('abort', () => { hwpClient.abort(); abortRhwp(); }, { once: true });

// v9.5: the page-layout engine (rhwp) is the default; the text re-flow stays for picking paper and font size
const LAYOUT = { key: 'layout', label: '변환 방식', type: 'select', default: 'page', options: [['page', '원본 쪽 모양 그대로'], ['text', '글자만 다시 배치 (종이·글자 크기 선택)']] };
const onlyText = x => ({ ...x, when: { layout: 'text' } });

defineOp({
  id: 'hwp-to-pdf', group: '문서', icon: 'docpdf', title: 'HWP → PDF',
  desc: '한글 프로그램 없이 PDF로 변환',
  accepts: items => all(items, isHwp),
  suggest: () => true,
  params: [LAYOUT, ...[PAGE, FONT, NUMS, { key: 'includeHeaders', label: '머리말·꼬리말도 넣기', type: 'checkbox', default: false }].map(onlyText)],
  async run(items, p, ctx) {
    wireCancel(ctx);
    const out = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      const bytes = new Uint8Array(await it.blob.arrayBuffer());
      checkCancel(ctx.signal);
      const step = (f, note) => ctx.progress((i + f) / items.length, `${it.name}: ${note}`);
      let fellBack = '';
      if (p.layout !== 'text') {
        try {
          const r = await rhwpToPdf(bytes.slice(), { title: splitName(it.name).base }, step);
          checkCancel(ctx.signal);
          out.push({ name: withExt(it.name, 'pdf'), blob: new Blob([r.bytes], { type: 'application/pdf' }), note: layoutNote(r) });
          ctx.log(`${it.name} → PDF ${r.pages}쪽 (쪽 모양 엔진)`);
          continue;
        } catch (e) {
          checkCancel(ctx.signal);
          if (!['RHWP_OPEN', 'RHWP_EMPTY', 'RHWP_RENDER'].includes(e.code)) throw e;
          fellBack = ' · 쪽 모양 엔진이 못 열어서 글자만 다시 배치';
          ctx.log(`${it.name}: ${e.message}`);
        }
      }
      const r = await hwpClient.toPdf(bytes, { ...p, title: splitName(it.name).base },
        (f, note) => ctx.progress((i + f) / items.length, `${it.name}: ${note}`));
      const extra = (r.meta?.distribution ? ' · 배포용 문서 풀어서 변환' : '') + fellBack;
      out.push({ name: withExt(it.name, 'pdf'), blob: new Blob([r.bytes], { type: 'application/pdf' }), note: noteOf(r, extra) });
      ctx.log(`${it.name} → PDF ${r.pages}쪽`);
    }
    return out;
  },
});

/** Same text output as hwp_fast's to_text / to_markdown (kept in step with hwp-mcp). */
export function docToText(doc, fmt) {
  if (fmt !== 'md') doc = plainMarks(doc);
  const out = [];
  const cell = t => t.replace(/\|/g, '\\|').replace(/\n/g, '<br>').trim();
  if (fmt === 'md') {
    for (const h of doc.headers) out.push('> [머리말/꼬리말] ' + h.replace(/\n/g, ' '));
    for (const b of doc.blocks) {
      if (b.type === 'p') { out.push(b.text); continue; }
      const g = b.cells;
      if (!g.length || !g[0].length) continue;
      if (g.length === 1 && g[0].length === 1) { out.push(g[0][0].split('\n').map(l => '> ' + l).join('\n')); continue; }
      const lines = ['| ' + g[0].map(cell).join(' | ') + ' |', '|' + '---|'.repeat(g[0].length)];
      for (const row of g.slice(1)) lines.push('| ' + row.map(cell).join(' | ') + ' |');
      out.push(lines.join('\n'));
    }
    doc.footnotes.forEach((f, i) => out.push(`[^${i + 1}]: ` + f.replace(/\n/g, ' ')));
    return out.join('\n\n') + '\n';
  }
  out.push(...doc.headers);
  for (const b of doc.blocks) {
    if (b.type === 'p') out.push(b.text);
    else out.push(b.cells.map(row => row.map(c => c.replace(/\n/g, ' ')).join('\t')).join('\n'));
  }
  doc.footnotes.forEach((f, i) => out.push(`[${i + 1}] ${f}`));
  return out.join('\n') + '\n';
}

defineOp({
  id: 'hwp-to-text', group: '문서', icon: 'text', title: 'HWP → 텍스트',
  desc: '글자와 표를 TXT 또는 MD로',
  accepts: items => all(items, isHwp),
  params: [
    { key: 'format', label: '형식', type: 'select', default: 'md', options: [['md', '마크다운 (.md, 표 유지)'], ['txt', '텍스트 (.txt)']] },
    { key: 'headers', label: '머리말·꼬리말도 넣기', type: 'checkbox', default: false },
  ],
  async run(items, p, ctx) {
    wireCancel(ctx);
    const out = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      const doc = await hwpClient.parse(new Uint8Array(await it.blob.arrayBuffer()),
        (f, note) => ctx.progress((i + f) / items.length, `${it.name}: ${note}`));
      if (!p.headers) doc.headers = [];
      const text = docToText(doc, p.format);
      out.push({ name: withExt(it.name, p.format), blob: new Blob([text], { type: 'text/plain;charset=utf-8' }), note: `${text.length.toLocaleString()}자` });
    }
    return out;
  },
});

/* ── v10: HWP/HWPX → Word (.docx) or HWPX, text and tables ── */
defineOp({
  id: 'hwp-to-word', group: '문서', icon: 'text', title: 'HWP → Word',
  desc: 'DOCX나 HWPX로. 글자와 표를 옮김',
  accepts: items => all(items, isHwp),
  params: [
    { key: 'format', label: '형식', type: 'select', default: 'docx', options: [['docx', 'Word (.docx)'], ['hwpx', '한글 HWPX (.hwpx)']], help: '글꼴, 그림, 쪽 모양은 옮기지 않아요' },
    { key: 'headers', label: '머리말·꼬리말도 넣기', type: 'checkbox', default: false },
  ],
  async run(items, p, ctx) {
    wireCancel(ctx);
    const D = await import('../core/docwrite.js');
    const out = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      const doc = await hwpClient.parse(new Uint8Array(await it.blob.arrayBuffer()),
        (f, note) => ctx.progress((i + f) / items.length, `${it.name}: ${note}`));
      const plain = plainMarks(doc); // footnote marks [^1] → [1]; the notes themselves go at the end
      const blocks = [
        ...(p.headers ? (doc.headers || []).map(h => ({ type: 'p', text: h })) : []),
        ...plain.blocks.map(b => (b.type === 'table' ? { type: 'table', rows: b.cells } : { type: 'p', text: b.text })).filter(b => b.type === 'p' || b.rows?.length),
        ...(doc.footnotes || []).map((f, k) => ({ type: 'p', text: `[${k + 1}] ${f}` })),
      ];
      if (!blocks.length) throw new Error(t('{0}: 옮길 글자가 없어요.', { 0: it.name }));
      const model = { title: splitName(it.name).stem, blocks };
      const bytes = p.format === 'hwpx' ? await D.writeHwpx(model) : await D.writeDocx(model);
      const same = p.format === 'hwpx' && it.det?.ext === 'hwpx';
      out.push({
        name: same ? `${splitName(it.name).stem}${t('_변환')}.hwpx` : withExt(it.name, p.format),
        blob: new Blob([bytes], { type: p.format === 'hwpx' ? 'application/hwp+zip' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
        note: t('문단 {0}개 · 표 {1}개', { 0: blocks.filter(b => b.type === 'p').length, 1: blocks.filter(b => b.type === 'table').length }),
      });
    }
    return out;
  },
});

defineOp({
  id: 'text-to-pdf', group: '문서', icon: 'docpdf', title: '텍스트 → PDF',
  desc: 'TXT, MD를 PDF로. EUC-KR 파일 지원',
  accepts: items => all(items, isExt('txt')) && items.every(it => it.blob.size < 20 * 2 ** 20),
  params: [PAGE, FONT, NUMS],
  async run(items, p, ctx) {
    wireCancel(ctx);
    const out = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      const text = await readText(it.blob, Infinity);
      const doc = { blocks: text.replace(/\r\n?/g, '\n').split('\n').map(t => ({ type: 'p', text: t })), footnotes: [], headers: [] };
      const r = await hwpClient.docToPdf(doc, { ...p, title: splitName(it.name).base, compact: true },
        (f, note) => ctx.progress((i + f) / items.length, `${it.name}: ${note}`));
      out.push({ name: withExt(it.name, 'pdf'), blob: new Blob([r.bytes], { type: 'application/pdf' }), note: noteOf(r) });
    }
    return out;
  },
});

export const _test = { docToText };
