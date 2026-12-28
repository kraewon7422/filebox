// v10: subtitles (SMI / SRT / VTT).
export default async function ({ test, eq, ok }) {
  const S = await import('../js/core/subs.js');

  const SMI = `<SAMI>
<HEAD><TITLE>테스트</TITLE>
<STYLE TYPE="text/css"><!--
P { font-size: 20pt; }
.KRCC { Name: 한국어; lang: ko-KR; SAMIType: CC; }
.ENCC { Name: English; lang: en-US; SAMIType: CC; }
--></STYLE></HEAD>
<BODY>
<SYNC Start=1000><P Class=KRCC>안녕하세요<br>반가워요
<P Class=ENCC>Hello<br>Nice to meet you
<SYNC Start=3500><P Class=KRCC>&nbsp;
<P Class=ENCC>&nbsp;
<SYNC Start=4000><P Class=KRCC><font color="#ffff00">노란</font> 글자 &amp; 기호
<SYNC Start=6000><P Class=KRCC>마지막 줄
</BODY></SAMI>`;

  await test('subs: SMI with two languages → cues per language, ends from the next SYNC', () => {
    const r = S.parseSmi(SMI);
    eq(r.langs.map(l => [l.cls, l.name, l.count]), [['KRCC', '한국어', 3], ['ENCC', 'English', 1]]);
    eq(r.cues.KRCC.map(c => [c.start, c.end, c.text]), [
      [1000, 3500, '안녕하세요\n반가워요'],
      [4000, 6000, '<font color="#ffff00">노란</font> 글자 & 기호'],
      [6000, 10000, '마지막 줄'],
    ]);
    eq(r.cues.ENCC.map(c => [c.start, c.end, c.text]), [[1000, 3500, 'Hello\nNice to meet you']]);
  });

  await test('subs: SMI without classes and with lower-case tags', () => {
    const r = S.parseSmi('<sami><body><sync start="500">하나<sync start="1500">&nbsp;<sync start="2000">둘</body></sami>');
    eq(r.cues.DEFAULT.map(c => [c.start, c.end, c.text]), [[500, 1500, '하나'], [2000, 6000, '둘']]);
  });

  await test('subs: SRT and VTT parse the same cues (comma or dot, hours optional in VTT, cue settings ignored)', () => {
    const srt = '\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\n안녕하세요\r\n반가워요\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,000\r\n<i>기울임</i>\r\n';
    const vtt = 'WEBVTT\n\nintro\n00:01.000 --> 00:03.500 align:middle\n안녕하세요\n반가워요\n\n00:00:04.000 --> 00:00:06.000\n<i>기울임</i>\n';
    const want = [[1000, 3500, '안녕하세요\n반가워요'], [4000, 6000, '<i>기울임</i>']];
    eq(S.parseSrt(srt).map(c => [c.start, c.end, c.text]), want);
    eq(S.parseSrt(vtt).map(c => [c.start, c.end, c.text]), want);
    eq([S.sniffSubs(srt), S.sniffSubs(vtt), S.sniffSubs(SMI), S.sniffSubs('그냥 글')], ['srt', 'vtt', 'smi', null]);
  });

  await test('subs: SMI → SRT → SMI round trip keeps times and text', () => {
    const cues = S.parseSmi(SMI).cues.KRCC;
    const srt = S.writeSrt(cues);
    ok(srt.startsWith('1\n00:00:01,000 --> 00:00:03,500\n안녕하세요\n반가워요\n'), srt);
    const back = S.parseSrt(srt);
    eq(back, cues);
    const smi = S.writeSmi(back, { title: 'x' });
    eq(S.parseSmi(smi).cues.KRCC, cues);
    ok(smi.includes('<SYNC Start=3500><P Class=KRCC>&nbsp;'), 'end marker where a gap follows');
    ok(!smi.includes('<SYNC Start=6000><P Class=KRCC>&nbsp;'), 'no end marker when the next cue starts right then');
    ok(smi.includes('글자 &amp; 기호'), 'ampersand escaped');
  });

  await test('subs: shift earlier/later, frame-rate ratio, cues before 0 dropped or clipped', () => {
    const cues = [{ start: 500, end: 1500, text: 'a' }, { start: 2000, end: 3000, text: 'b' }];
    eq(S.retime(cues, { shiftMs: 1000 }).map(c => [c.start, c.end]), [[1500, 2500], [3000, 4000]]);
    eq(S.retime(cues, { shiftMs: -1000 }).map(c => [c.start, c.end]), [[0, 500], [1000, 2000]]);
    eq(S.retime(cues, { shiftMs: -1600 }).map(c => c.text), ['b']);
    eq(S.retime(cues, { ratio: 25 / 23.976 }).map(c => c.start), [521, 2085]);
  });

  await test('subs: VTT output drops font tags and starts with WEBVTT', () => {
    const v = S.writeVtt([{ start: 0, end: 61001, text: '<font color="red">빨강</font>' }]);
    eq(v, 'WEBVTT\n\n00:00:00.000 --> 00:01:01.001\n빨강\n');
  });

  await test('subs: blank lines inside an SMI cue do not end the SRT cue', async () => {
    const S = await import('../js/core/subs.js');
    const cues = S.parseSmi('<SAMI><BODY><SYNC Start=0><P Class=KRCC>위<br><br>&nbsp;<br>아래\n<SYNC Start=2000><P Class=KRCC>&nbsp;</BODY></SAMI>');
    const srt = S.writeSrt(cues.cues.KRCC);
    eq(S.parseSrt(srt)[0].text, '위\n아래');
  });
}
