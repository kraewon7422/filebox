// i18n: every Korean string the app can show has English, and the translator fills values in.
import { extractKeys } from './i18n-keys.mjs';

export default async function ({ test, eq, ok }) {
  const { default: EN } = await import('../js/i18n-en.js');
  const I = await import('../js/i18n.js');

  await test('i18n: dictionary covers every shown Korean string', async () => {
    const missing = extractKeys().filter(k => EN[k] === undefined && EN[k.trim()] === undefined);
    eq(missing, [], 'missing English');
  });
  await test('i18n: no English value contains Hangul except deliberate ones', async () => {
    const bad = Object.entries(EN).filter(([k, v]) => /[가-힣]/.test(v) && !v.includes('"올리기"'));
    eq(bad, []);
  });
  await test('i18n: placeholders survive translation', async () => {
    const bad = Object.entries(EN).filter(([k, v]) => {
      const a = (k.match(/\{\w+\}/g) || []).sort().join(), b = (v.match(/\{\w+\}/g) || []).sort().join();
      return a !== b;
    });
    eq(bad, []);
  });
  await test('i18n: Korean mode returns Korean; English mode translates t() and built strings', async () => {
    I.setLang('ko');
    eq(I.t('{n}개 저장', { n: 3 }), '3개 저장');
    eq(I.tr('PDF 합치기'), 'PDF 합치기');
    I.setLang('en');
    eq(I.t('{n}개 저장', { n: 3 }), 'Save 3');
    eq(I.tr('PDF 합치기'), 'Merge PDFs');
    eq(I.tr('보고서.pdf: 12쪽'), '보고서.pdf: 12 pages', 'template keeps file name');
    eq(I.tr('모든 쪽에 서명'), 'Signed on every page', 'exact key inside a value');
    eq(I.tr('파일 5개 · 풀면 2 MB'), 'Files: 5 · 2 MB unpacked');
    eq(I.tr('색 '), 'Color ', 'trailing space kept');
    eq(I.tr('a.pdf'), 'a.pdf', 'non-Korean untouched');
    ok(I.tr('지움: 위치(GPS), 기기 X').startsWith('Removed: '), I.tr('지움: 위치(GPS), 기기 X'));
    I.setLang('ko');
  });
  await test('i18n: file names and user text are never rewritten in English mode', async () => {
    I.setLang('en');
    eq(I.tr('보고서_합침.pdf'), '보고서_합침.pdf', 'output-name pattern not applied to names');
    eq(I.tr('보고서_암호.pdf: 암호를 적어 주세요.'), '보고서_암호.pdf: Enter the password.');
    eq(I.tr('보고서_암호.pdf: 암호를 몰라서 멈췄어요.'), '보고서_암호.pdf: stopped, no password.');
    eq(I.tr('3쪽.pdf 읽는 중…'), 'Reading 3쪽.pdf…', 'captured name kept');
    eq(I.tr('사진 · 화질 80%'), '사진 · quality 80%', 'empty trailing value');
    eq(I.tr('PDF 합치기: 2개 결과 (0.4초)'), 'Merge PDFs: 2 results (0.4 s)', 'tool name is an exact key');
    I.setLang('ko');
  });
}
