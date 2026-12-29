// v15: accurate text recognition (PaddleOCR PP-OCRv5 in the browser) — default engine of the OCR tool, our own
// spacing from the picture, two-column reading order, searchable PDF, the engine choice on screen (PC + phone).
// The test pages are drawn in the page with the app's own font, so their text is known exactly.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

const LINES = [
  '실험은 세 번 반복했고, 측정값의 평균을 기록했다.',
  '이번 대회 참가자는 모두 128명으로 지난해보다 21명 늘었다.',
  '발표 자료는 PDF로 바꿔서 USB에 담아 오면 된다.',
];
const LEFT = ['왼쪽 단의 첫 줄은 이렇게 길게 씁니다', '왼쪽 단의 둘째 줄도 길게 이어집니다', '왼쪽 단의 셋째 줄로 끝을 맺습니다'];
const RIGHT = ['오른쪽 단의 첫 줄도 길게 씁니다', '오른쪽 단의 둘째 줄이 이어집니다', '오른쪽 단의 셋째 줄로 마칩니다'];

/** draw lines of text on a white canvas (two columns if `right`), put it on the workbench as a PNG */
const drawPage = (page, name, lines, right = null) => page.evaluate(async (name, lines, right) => {
  await document.fonts.load('32px Pretendard');
  const c = document.createElement('canvas'); c.height = 120 + lines.length * 70;
  let g = c.getContext('2d');
  g.font = '32px Pretendard';
  // a real two-column page: the gutter (120 px) is narrow next to the lines
  const colX = 60 + Math.max(...lines.map(l => g.measureText(l).width)) + 120;
  c.width = right ? colX + Math.max(...right.map(l => g.measureText(l).width)) + 60 : 1400;
  g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#111'; g.font = '32px Pretendard'; g.textBaseline = 'top';
  lines.forEach((l, i) => g.fillText(l, 60, 60 + i * 70));
  right?.forEach((l, i) => g.fillText(l, colX, 60 + i * 70));
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  await window.filebox.addFiles([{ name, blob }]);
}, name, lines, right);

const idOf = (page, name) => page.evaluate(n => window.filebox.state.items.findLast(i => i.name === n)?.id, name);
const ocrTxt = async (page, name, params = {}) => {
  const id = await idOf(page, name);
  return page.evaluate(async (id, params) => {
    const [r] = await window.filebox.runOp('ocr', [id], { output: 'txt', pages: '', ...params });
    return r.blob.text();
  }, id, params);
};

export default async function ({ browser, test, eq, ok }) {
  const page = await openApp(browser, { width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await test('v15 OCR: accurate engine is the default and reads words with the right spaces', async () => {
    await drawPage(page, 'spacing.png', LINES);
    const t0 = Date.now();
    const text = await ocrTxt(page, 'spacing.png');
    const got = text.trim().split('\n').map(s => s.trim()).filter(Boolean);
    console.log(`      ${Date.now() - t0} ms (with model download)`);
    eq(got, LINES);
  });

  await test('v15 OCR: two columns are read one after the other', async () => {
    await drawPage(page, 'twocol.png', LEFT, RIGHT);
    const got = (await ocrTxt(page, 'twocol.png')).trim().split('\n').map(s => s.trim()).filter(Boolean);
    eq(got, [...LEFT, ...RIGHT]);
  });

  await test('v15 OCR: a page turned a quarter clockwise is still read', async () => {
    await page.evaluate(async lines => {
      await document.fonts.load('32px Pretendard');
      const c = document.createElement('canvas'); c.width = 1400; c.height = 300;
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = '#111'; g.font = '32px Pretendard'; g.textBaseline = 'top';
      lines.forEach((l, i) => g.fillText(l, 60, 60 + i * 70));
      const r = document.createElement('canvas'); r.width = c.height; r.height = c.width;
      const h = r.getContext('2d');
      h.translate(r.width, 0); h.rotate(Math.PI / 2); h.drawImage(c, 0, 0); // text now runs top to bottom
      await window.filebox.addFiles([{ name: 'sideways.png', blob: await new Promise(res => r.toBlob(res, 'image/png')) }]);
    }, LINES);
    const text = await ocrTxt(page, 'sideways.png');
    const sq = s => s.replace(/\s/g, '');
    for (const l of LINES) ok(sq(text).includes(sq(l)), `${l}\n--- got:\n${text}`);
  });

  await test('v15 OCR: the fast engine still works when chosen', async () => {
    const text = await ocrTxt(page, 'spacing.png', { engine: 'tesseract' });
    ok(text.replace(/\s/g, '').includes('측정값의평균을기록했다'), text);
  });

  await test('v15 OCR: scanned PDF → searchable PDF with spaced words', async () => {
    await upload(page, [join(S, 'pii-scan.pdf')]);
    const id = await idOf(page, 'pii-scan.pdf');
    const words = await page.evaluate(async id => {
      const [r] = await window.filebox.runOp('ocr', [id], { output: 'pdf', pages: '' });
      const J = await import('/js/lib/pdfjs.js');
      return (await J.pdfText(new Uint8Array(await r.blob.arrayBuffer()))).join('\n');
    }, id);
    ok(words.includes('홍길동') && /개인정보\s+시험/.test(words), words.slice(0, 300));
  });

  await test('v15 OCR: engine choice on screen, nothing clipped (PC and phone)', async () => {
    const id = await idOf(page, 'spacing.png');
    await page.evaluate(id => window.filebox.select([id]), id);
    const opts = await page.evaluate(() => {
      document.querySelector('.tool[data-op="ocr"]').click();
      return [...document.querySelectorAll('#opForm option')].map(o => o.textContent);
    });
    ok(opts.includes('정확하게 (처음 한 번 18 MB)') && opts.includes('빠르게 (2 MB)'), opts.join(','));
    await shot(page, 'v15-pc-ocr');
    eq(await overflowScan(page, '#opForm'), []);
    const ph = await openApp(browser, { width: 390, height: 844, dpr: 3, mobile: true });
    await drawPage(ph, 'a.png', LINES.slice(0, 1));
    const pid = await idOf(ph, 'a.png');
    await ph.evaluate(id => window.filebox.select([id]), pid);
    await ph.evaluate(() => document.querySelector('.tool[data-op="ocr"]').click());
    await shot(ph, 'v15-phone-ocr');
    eq(await overflowScan(ph, '#opForm'), []);
    await ph.close();
  });

  await test('v15 OCR: no page errors', async () => { eq(errors, []); });
  await page.close();
}
