// Soak test: ONE tab uses every heavy engine in a row, several rounds, the way a person might in one sitting
// (Office, HWP, video, GIF, background removal on GPU and CPU, both OCR engines, previews). After each step the
// memory of the whole browser (all its processes) is recorded. Passes when the tab never dies and memory stops
// growing after the first round (engines are reused or freed, not piled up).
//
//   node tests/soak.mjs [rounds=3]
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, launch, openApp, upload, root, S } from './lib.mjs';

const ROUNDS = Number(process.argv[2] || 3);
const big = join(root, 'bench', 'corpus', 'video-1080p.mp4'); // local bench file when present: a heavier, real video
const video = existsSync(big) ? big : join(S, 'sample-720p.mp4');
const hwpDir = join(root, 'samples', 'public', 'hwp');
const hwp = join(hwpDir, readdirSync(hwpDir).includes('plain.hwp') ? 'plain.hwp' : readdirSync(hwpDir).find(f => /\.hwp$/i.test(f)));

/** private memory (MB) of a process and all its descendants (Windows), in total and by Chrome process type */
let parts = '';
function treeMB(pid) {
  const ps = `$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,PrivatePageCount,CommandLine;
    $set = @{${pid}=1}; do { $n = $set.Count; foreach ($p in $all) { if ($set.ContainsKey([int]$p.ParentProcessId)) { $set[[int]$p.ProcessId] = 1 } } } while ($set.Count -ne $n);
    $mine = $all | Where-Object { $set.ContainsKey([int]$_.ProcessId) };
    $g = $mine | Group-Object { if ($_.CommandLine -match '--type=([a-z-]+)') { $matches[1] } else { 'browser' } } |
      ForEach-Object { '{0}={1}' -f $_.Name, [int](($_.Group | Measure-Object PrivatePageCount -Sum).Sum / 1MB) };
    $t = [int](($mine | Measure-Object PrivatePageCount -Sum).Sum / 1MB); "$t $($g -join ',')"`;
  const [total, p] = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim().split(' ');
  parts = p;
  return Number(total);
}

const server = await startServer();
const browser = await launch();
const pid = browser.process().pid;
let crashed = null;
browser.on('disconnected', () => { crashed ||= 'browser closed'; });
const log = [];
try {
  const page = await openApp(browser, { width: 1440, height: 900 });
  page.setDefaultTimeout(0);
  page.on('error', e => { crashed ||= `tab crashed: ${e.message}`; });
  await upload(page, [join(S, 'office.docx'), join(S, 'img.jpg'), join(S, 'pii-scan.pdf'), join(S, 'sample-3p.pdf'), hwp, video]);
  const id = name => page.evaluate(n => window.filebox.state.items.find(i => i.name === n).id, name);
  const name = p => p.split(/[\\/]/).pop();
  const ids = {
    docx: await id('office.docx'), img: await id('img.jpg'), scan: await id('pii-scan.pdf'), pdf: await id('sample-3p.pdf'),
    hwp: await id(name(hwp)), video: await id(name(video)),
  };
  const run = (op, i, params = {}) => page.evaluate(async (o, i, p) => {
    const out = await window.filebox.runOp(o, i, p);
    const n = out.length;
    window.filebox.remove(out.map(x => x.id)); // results are not kept, as a person who saves and clears them
    return n;
  }, op, i, params);
  const preview = itemId => page.evaluate(async itemId => {
    document.querySelector(`.item[data-id="${itemId}"] .item-actions button`).click();
    for (let k = 0; k < 600; k++) { if (document.querySelector('#sheetBody .pv-page canvas')) break; await new Promise(r => setTimeout(r, 100)); }
    const n = document.querySelectorAll('#sheetBody .pv-page canvas').length;
    document.getElementById('sheet').close();
    if (!n) throw new Error('the preview drew no page within 60 s');
    return n;
  }, itemId);
  const steps = [
    ['Office → PDF', () => run('office-to-pdf', [ids.docx])],
    ['Office preview', () => preview(ids.docx)],
    ['HWP → PDF', () => run('hwp-to-pdf', [ids.hwp])],
    ['HWP preview', () => preview(ids.hwp)],
    ['video → MP4 720p', () => run('video-convert', [ids.video], { format: 'mp4', height: '720', quality: 'normal' })],
    ['GIF', () => run('make-gif', [ids.video], { start: '0', length: 3, width: '480', fps: '10' })],
    ['background removal (GPU)', () => run('img-bg-remove', [ids.img], { subject: 'object', output: 'png' })],
    ['background removal (person)', () => run('img-bg-remove', [ids.img], { subject: 'person', output: 'png' })],
    ['OCR accurate (scan PDF → PDF)', () => run('ocr', [ids.scan], { output: 'pdf', pages: '', engine: 'paddle' })],
    ['OCR fast', () => run('ocr', [ids.img], { output: 'txt', pages: '', engine: 'tesseract' })],
    ['redaction (both engines)', () => run('redact', [ids.scan], {})],
    ['PDF preview', () => preview(ids.pdf)],
  ];
  const usable = steps;
  console.log(`video ${name(video)}; start ${treeMB(pid)} MB`);
  for (let r = 1; r <= ROUNDS && !crashed; r++) {
    for (const [label, fn] of usable) {
      if (crashed) break;
      const t0 = Date.now();
      let res;
      try { res = await fn(); } catch (e) { res = `ERROR ${e.message.slice(0, 120)}`; }
      const mb = treeMB(pid);
      log.push({ round: r, label, mb, s: (Date.now() - t0) / 1000, res });
      console.log(`r${r} ${label.padEnd(32)} ${String(mb).padStart(6)} MB ${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s  ${res}  ${parts}`);
    }
  }
  const peak = r => Math.max(...log.filter(x => x.round === r).map(x => x.mb));
  const errors = log.filter(x => String(x.res).startsWith('ERROR'));
  console.log(`\npeak per round: ${[...Array(ROUNDS)].map((_, k) => peak(k + 1)).join(' / ')} MB`);
  const grow = ROUNDS > 1 ? peak(ROUNDS) - peak(1) : 0;
  const ok = !crashed && !errors.length && grow < 0.25 * peak(1);
  console.log(crashed ? `CRASH: ${crashed}` : errors.length ? `${errors.length} step(s) failed` : `no crash; growth after round 1: ${grow} MB`);
  console.log(ok ? 'SOAK PASSED' : 'SOAK FAILED');
  process.exitCode = ok ? 0 : 1;
} finally {
  await browser.close().catch(() => {});
  server.stop();
}
