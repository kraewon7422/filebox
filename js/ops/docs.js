// 한글·문서 tools: HWP/HWPX → PDF / text / Markdown, plain text → PDF.
// The HWP parser is our own Python module (js/py/hwp_fast.py) running on Pyodide in a worker.
import { defineOp, all, isExt, checkCancel } from './registry.js';
import { hwpClient } from '../lib/hwp-client.js';
import { withExt, splitName } from '../core/bytes.js';
import { readText } from '../ui.js';
import { plainMarks } from '../core/textpdf.js';

const isHwp = it => (it.det?.ext === 'hwp' && it.det.detail !== 'hwp3') || it.det?.ext === 'hwpx';

const PAGE = { key: 'pageSize', label: '종이 크기', type: 'select', default: 'A4', options: [['A4', 'A4'], ['B5', 'B5'], ['Letter', 'Letter (미국)']] };
const FONT = { key: 'fontSize', label: '글자 크기 (pt)', type: 'number', default: 10.5, min: 7, max: 20, step: 0.5 };
const NUMS = { key: 'pageNumbers', label: '쪽 번호 넣기', type: 'checkbox', default: true };

function noteOf(r, extra = '') {
  const bits = [`${r.pages}쪽`];
  const miss = r.missing.reduce((s, [, n]) => s + n, 0);
  const img = r.imaged.reduce((s, [, n]) => s + n, 0);
  if (img) bits.push(`특수 글자 ${img}개는 그림으로 넣음`);
  if (miss) bits.push(`그릴 수 없는 글자 ${miss}개는 □로 표시`);
  return bits.join(' · ') + extra;
}

/** Let the 멈추기 button stop the worker. */
const wireCancel = ctx => ctx.signal?.addEventListener('abort', () => hwpClient.abort(), { once: true });

defineOp({
  id: 'hwp-to-pdf', group: '한글·문서', title: '한글 → PDF',
  desc: '한글 프로그램 없이 .hwp/.hwpx를 PDF로 바꿔요. 글자·표·각주는 빠짐없이 옮기고, 쪽 모양은 깔끔한 기본 양식으로 다시 짜요.',
  accepts: items => all(items, isHwp),
  suggest: () => true,
  params: [PAGE, FONT, NUMS, { key: 'includeHeaders', label: '머리말·꼬리말도 넣기', type: 'checkbox', default: false }],
  async run(items, p, ctx) {
    wireCancel(ctx);
    const out = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      const bytes = new Uint8Array(await it.blob.arrayBuffer());
      const r = await hwpClient.toPdf(bytes, { ...p, title: splitName(it.name).base },
        (f, note) => ctx.progress((i + f) / items.length, `${it.name}: ${note}`));
      const extra = r.meta?.distribution ? ' · 배포용 문서 풀어서 변환' : '';
      out.push({ name: withExt(it.name, 'pdf'), blob: new Blob([r.bytes], { type: 'application/pdf' }), note: noteOf(r, extra) });
      ctx.log(`${it.name} → PDF ${r.pages}쪽`);
    }
    return out;
  },
});

/** Same text output as hwp_fast's to_text / to_markdown (kept in step with hwp-mcp). */
function docToText(doc, fmt) {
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
  id: 'hwp-to-text', group: '한글·문서', title: '한글 → 글자만 (TXT·MD)',
  desc: '한글 문서의 글자와 표를 텍스트나 마크다운으로 뽑아요. 복사·검색·AI에 넣기 좋아요.',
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

defineOp({
  id: 'text-to-pdf', group: '한글·문서', title: '텍스트 → PDF',
  desc: '.txt·.md 같은 글 파일을 한글 글꼴로 깔끔한 PDF로 만들어요. EUC-KR(CP949) 파일도 알아서 읽어요.',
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
