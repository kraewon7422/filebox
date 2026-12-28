// v10: CSV reading and the XLSX writer.
export default async function ({ test, eq, ok }) {
  const X = await import('../js/core/xlsx.js');
  const Z = await import('../js/core/zip.js');

  await test('csv: quotes, doubled quotes, line breaks inside quotes, CRLF, BOM', () => {
    eq(X.parseCsv('\uFEFF이름,메모\r\n"홍, 길동","줄1\n줄2"\r\n"따옴표 ""안""",3\r\n'), [['이름', '메모'], ['홍, 길동', '줄1\n줄2'], ['따옴표 "안"', '3']]);
    eq(X.parseCsv('a,b'), [['a', 'b']]);
  });

  await test('csv: delimiter is sniffed (comma, semicolon, tab)', () => {
    eq([X.sniffDelimiter('a,b,c\n1,2,3'), X.sniffDelimiter('a;b;c\n1;2;3'), X.sniffDelimiter('a\tb\n1\t2'), X.sniffDelimiter('"x;y",z\n"1;2",3')], [',', ';', '\t', ',']);
  });

  await test('xlsx: numbers stay numbers, phone numbers and leading zeros stay text, XML is escaped', async () => {
    const bytes = await X.writeXlsx([{ name: '성적/1', rows: [['이름', '점수'], ['가람', '88'], ['<나래>&', '1,234.5'], ['전화', '010-1234-5678'], ['코드', '007']] }]);
    const blob = new Blob([bytes]);
    const z = await Z.readZip(blob);
    const read = async p => new TextDecoder().decode(await Z.extractEntry(blob, z.entries.find(e => e.path === p)));
    const sheet = await read('xl/worksheets/sheet1.xml');
    ok(sheet.includes('<c r="B2"><v>88</v></c>') && sheet.includes('<c r="B3"><v>1234.5</v></c>'), sheet);
    ok(sheet.includes('&lt;나래&gt;&amp;') && sheet.includes('010-1234-5678') && sheet.includes('<t xml:space="preserve">007</t>'), sheet);
    ok((await read('xl/workbook.xml')).includes('name="성적 1"'), 'sheet name cleaned');
  });

  await test('xlsx: 300 000 rows do not overflow the stack', async () => {
    const rows = Array.from({ length: 300000 }, (_, i) => [String(i), '가']);
    ok((await X.writeXlsx([{ name: 'big', rows }])).length > 1000);
  });
}
