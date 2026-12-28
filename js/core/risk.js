// Risk scan for archive contents: run before extracting anything.
import { splitName } from './bytes.js';

const EXEC = new Set(['exe', 'scr', 'com', 'pif', 'bat', 'cmd', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'msi', 'msp',
  'ps1', 'psm1', 'lnk', 'cpl', 'dll', 'jar', 'reg', 'iso', 'img', 'vhd', 'vhdx', 'chm', 'apk', 'appx', 'msix', 'sh', 'scf', 'url', 'xll', 'docm', 'xlsm', 'pptm', 'one']);
const DOCLIKE = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'hwp', 'hwpx', 'jpg', 'jpeg', 'png', 'gif', 'txt', 'mp3', 'mp4', 'zip', 'avi', 'csv']);
const ARCHIVE = new Set(['zip', '7z', 'rar', 'alz', 'egg', 'gz', 'tgz', 'bz2', 'xz', 'tar', 'cab', 'zst']);

export const LEVEL = { info: 0, warn: 1, danger: 2 };

/**
 * @param {{path:string, usize:number, csize:number, encrypted?:boolean, isDir?:boolean}[]} entries
 * @param {{overlaps?:number, archiveSize?:number}} meta
 * @returns {{level:'ok'|'info'|'warn'|'danger', summary:string[], perEntry: Map<string,{level:string, reasons:string[]}>, totals:object}}
 */
export function scanEntries(entries, meta = {}) {
  const perEntry = new Map();
  const summary = [];
  const flag = (e, level, why) => {
    const cur = perEntry.get(e.path) || { level: 'info', reasons: [] };
    if (LEVEL[level] > LEVEL[cur.level]) cur.level = level;
    cur.reasons.push(why);
    perEntry.set(e.path, cur);
  };
  let usize = 0, csize = 0, files = 0, execs = 0, nested = 0, encrypted = 0, traversal = 0;
  for (const e of entries) {
    if (e.isDir) continue;
    files++;
    usize += e.usize || 0; csize += e.csize || 0;
    const p = e.path;
    // Windows drops trailing dots/spaces: "a.jpg.exe." becomes a real .exe
    const base = splitName(p).base.replace(/[. ]+$/, '');
    const parts = base.toLowerCase().split('.');
    const last = parts.length > 1 ? parts[parts.length - 1] : '';
    if (/(^|\/)\.\.(\/|$)/.test(p) || /^([A-Za-z]:|\/|\\\\)/.test(p)) { flag(e, 'danger', '압축 밖 폴더로 빠져나가는 경로(zip slip)'); traversal++; }
    if (/[\u202A-\u202E\u2066-\u2069]/.test(p)) flag(e, 'danger', '글자 방향을 뒤집는 숨은 문자가 이름에 있어요(확장자 위장)');
    if (EXEC.has(last)) {
      execs++;
      const prev = parts.length > 2 ? parts[parts.length - 2] : '';
      if (DOCLIKE.has(prev)) flag(e, 'danger', `문서인 척하는 실행 파일 (.${prev}.${last})`);
      else flag(e, 'warn', `실행할 수 있는 파일 (.${last})`);
    }
    if (/\s{5,}\.[a-z0-9]+$/i.test(base)) flag(e, 'danger', '공백으로 진짜 확장자를 숨긴 이름');
    if (ARCHIVE.has(last)) nested++;
    if (e.isLink) flag(e, 'info', `링크(${e.linkTarget || '?'}) — 내용 없이 건너뛰어요`);
    if (e.encrypted) encrypted++;
    const ratio = e.csize > 0 ? e.usize / e.csize : 0;
    if (ratio > 1000 && e.usize > 50 * 2 ** 20) flag(e, 'danger', `압축률 ${Math.round(ratio)}배 — 압축 폭탄 의심`);
    else if (ratio > 200 && e.usize > 200 * 2 ** 20) flag(e, 'warn', `압축률 ${Math.round(ratio)}배로 매우 높아요`);
    if (p.length > 240) flag(e, 'warn', '경로가 너무 길어서 Windows에서 못 만들 수 있어요');
  }
  const totalRatio = csize > 0 ? usize / csize : 0;
  if (meta.overlaps > 0) summary.push(['danger', `항목 ${meta.overlaps}개가 같은 데이터를 겹쳐 써요 — 겹침형 압축 폭탄의 특징이에요`]);
  if (usize > 8 * 2 ** 30 || (totalRatio > 1000 && usize > 1 * 2 ** 30)) summary.push(['danger', `다 풀면 ${(usize / 2 ** 30).toFixed(1)} GB — 압축 폭탄일 수 있어요`]);
  else if (usize > 2 * 2 ** 30) summary.push(['warn', `다 풀면 ${(usize / 2 ** 30).toFixed(1)} GB예요. 필요한 파일만 고르세요`]);
  if (files > 20000) summary.push(['warn', `파일이 ${files.toLocaleString()}개나 돼요`]);
  if (traversal) summary.push(['danger', `압축 밖으로 빠져나가려는 경로 ${traversal}개 (안전하게 고쳐서 풀어요)`]);
  if (execs) summary.push(['warn', `실행 파일 ${execs}개 — 보낸 사람을 믿을 수 있을 때만 여세요`]);
  if (nested) summary.push(['info', `압축 안에 압축이 ${nested}개 있어요`]);
  if (encrypted) summary.push(['info', `암호 걸린 파일 ${encrypted}개`]);
  for (const [, v] of perEntry) if (v.level === 'danger' && !summary.some(s => s[0] === 'danger')) summary.push(['danger', '위험한 파일이 섞여 있어요']);
  const level = summary.some(s => s[0] === 'danger') || [...perEntry.values()].some(v => v.level === 'danger') ? 'danger'
    : summary.some(s => s[0] === 'warn') || [...perEntry.values()].some(v => v.level === 'warn') ? 'warn'
    : summary.length ? 'info' : 'ok';
  return { level, summary, perEntry, totals: { files, usize, csize, ratio: totalRatio, execs, nested, encrypted } };
}
