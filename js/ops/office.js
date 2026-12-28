// v10: Office documents → PDF, and between Office formats (LibreOffice engine, js/lib/office.js).
import { defineOp, all, checkCancel, Cancelled } from './registry.js';
import { withExt, splitName } from '../core/bytes.js';
import { convertOffice, officeReady } from '../lib/office.js';
import { t } from '../i18n.js';

// what the engine reads, by family (the detected type, not the file name, decides)
const WRITER = ['docx', 'doc', 'odt', 'rtf'];
const CALC = ['xlsx', 'xls', 'ods', 'csv'];
const IMPRESS = ['pptx', 'ppt', 'odp'];
const ext = it => it.det?.ext;
const encrypted = it => it.det?.ext === 'ole' && it.det.detail === 'encrypted-ooxml';
const isOffice = it => [...WRITER, ...CALC, ...IMPRESS].includes(ext(it)) || encrypted(it);
const BIG = 200 * 2 ** 20; // the whole document is held in the engine's memory

const MIME = {
  pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword',
  odt: 'application/vnd.oasis.opendocument.text', rtf: 'application/rtf', txt: 'text/plain;charset=utf-8', html: 'text/html;charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
  ods: 'application/vnd.oasis.opendocument.spreadsheet', csv: 'text/csv;charset=utf-8',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppt: 'application/vnd.ms-powerpoint',
  odp: 'application/vnd.oasis.opendocument.presentation',
};

const PASSWORD = { key: 'password', label: '문서 암호', type: 'password', default: '', help: '암호가 걸린 문서만. 비워 두면 암호 없이 열어요.' };

async function runAll(items, to, p, ctx, extra = {}) {
  const out = [];
  for (const [i, it] of items.entries()) {
    checkCancel(ctx.signal);
    if (it.blob.size > BIG) throw new Error(t('{0}: 200MB보다 큰 문서는 변환할 수 없어요.', { 0: it.name }));
    if (encrypted(it) && !p.password) throw new Error(t("{0}: 암호가 걸린 문서예요. '문서 암호'에 암호를 넣어 주세요.", { 0: it.name }));
    let bytes = new Uint8Array(await it.blob.arrayBuffer());
    let from = encrypted(it) ? undefined : ext(it);
    // CSV: this engine build opens CSV as an empty sheet, so read it here (CP949 or UTF-8, , ; or tab) and hand
    // the engine a real XLSX. CSV → XLSX and CSV → CSV need no engine at all.
    if (from === 'csv') {
      const { readText } = await import('../ui.js');
      const X = await import('../core/xlsx.js');
      const text = (await readText(it.blob, Infinity)).replace(/^\uFEFF/, '');
      if (to === 'csv') { out.push({ name: withExt(it.name, 'csv'), blob: new Blob(['\uFEFF' + text], { type: MIME.csv }) }); continue; }
      bytes = await X.writeXlsx([{ name: splitName(it.name).stem, rows: X.parseCsv(text, X.sniffDelimiter(text)) }]);
      from = 'xlsx';
      if (to === 'xlsx') { out.push({ name: withExt(it.name, 'xlsx'), blob: new Blob([bytes], { type: MIME.xlsx }) }); continue; }
    }
    // CSV → XLSX / CSV needed no engine; anything else does
    const ready = officeReady();
    if (!ready.ok) throw new Error(t(ready.why));
    let data;
    try {
      data = await convertOffice(bytes, { from, to, password: p.password || undefined, pdfa: !!p.pdfa, name: it.name, ...extra },
        { signal: ctx.signal, onProgress: msg => ctx.progress((i + 0.5) / items.length, `${it.name}: ${t(msg)}`) });
    } catch (e) {
      if (e?.name === 'AbortError') throw new Cancelled();
      throw new Error(`${it.name}: ${t(e.message)}`);
    }
    out.push({ name: withExt(it.name, to), blob: new Blob([data], { type: MIME[to] || 'application/octet-stream' }) });
    ctx.log(`${it.name} → ${to.toUpperCase()}`);
  }
  return out;
}

defineOp({
  id: 'office-to-pdf', group: '문서', icon: 'docpdf', title: '오피스 → PDF',
  desc: 'Word, Excel, PowerPoint를 PDF로',
  accepts: items => all(items, isOffice),
  suggest: () => true,
  params: [
    { key: 'pdfa', label: '보관용 PDF/A로 만들기', type: 'checkbox', default: false, help: '글꼴을 모두 넣어 오래 지나도 같은 모양으로 열려요. 파일이 조금 커져요.' },
    PASSWORD,
  ],
  run: (items, p, ctx) => runAll(items, 'pdf', p, ctx),
});

defineOp({
  id: 'word-convert', group: '문서', icon: 'text', title: '문서 형식 바꾸기',
  desc: 'DOCX, DOC, ODT, RTF 사이 변환',
  accepts: items => all(items, it => WRITER.includes(ext(it))),
  params: [
    { key: 'to', label: '바꿀 형식', type: 'select', default: 'docx', options: [['docx', 'Word (.docx)'], ['doc', 'Word 97-2003 (.doc)'], ['odt', 'OpenDocument (.odt)'], ['rtf', 'RTF (.rtf)'], ['txt', '텍스트 (.txt)'], ['html', '웹 페이지 (.html)']] },
    PASSWORD,
  ],
  run: (items, p, ctx) => runAll(items, p.to, p, ctx),
});

defineOp({
  id: 'sheet-convert', group: '문서', icon: 'text', title: '표 형식 바꾸기',
  desc: 'XLSX, XLS, ODS, CSV 사이 변환',
  accepts: items => all(items, it => CALC.includes(ext(it))),
  params: [
    { key: 'to', label: '바꿀 형식', type: 'select', default: 'xlsx', options: [['xlsx', 'Excel (.xlsx)'], ['xls', 'Excel 97-2003 (.xls)'], ['ods', 'OpenDocument (.ods)'], ['csv', 'CSV (.csv, 첫 시트)']] },
    PASSWORD,
  ],
  run: (items, p, ctx) => runAll(items, p.to, p, ctx),
});

defineOp({
  id: 'slide-convert', group: '문서', icon: 'text', title: '발표 자료 형식 바꾸기',
  desc: 'PPTX, PPT, ODP 사이 변환',
  accepts: items => all(items, it => IMPRESS.includes(ext(it))),
  params: [
    { key: 'to', label: '바꿀 형식', type: 'select', default: 'pptx', options: [['pptx', 'PowerPoint (.pptx)'], ['ppt', 'PowerPoint 97-2003 (.ppt)'], ['odp', 'OpenDocument (.odp)']] },
    PASSWORD,
  ],
  run: (items, p, ctx) => runAll(items, p.to, p, ctx),
});
