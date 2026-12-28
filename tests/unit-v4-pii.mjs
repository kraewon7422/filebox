// v4: personal information finder (all values are made up).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export default async function ({ test, eq, ok, S }) {
  const P = await import('../js/core/pii.js');
  const kinds = s => P.findPii(s).map(h => [h.kind, h.text]);

  await test('pii: fixture document → every planted value, nothing in the plain sentence', async () => {
    const txt = readFileSync(join(S, 'pii-doc.txt'), 'utf8');
    const hits = kinds(txt);
    eq(hits, [
      ['name', '홍길동'], ['rrn', '900101-1234568'], ['phone', '010-1234-5678'], ['email', 'hong.gildong@example.com'],
      ['address', '경기도 가상시 행복구 꿈나무로 12-3'], ['card', '1234-5678-9012-3456'],
    ]);
  });
  await test('pii: number shapes', async () => {
    eq(kinds('외국인 850315-5123456 끝'), [['rrn', '850315-5123456']]);
    eq(kinds('가린 번호 030405-4******'), [['rrn', '030405-4******']]);
    eq(kinds('날짜 991332-1234567'), [], 'month 13 is not a date');
    eq(kinds('주문번호 123456-1234567890'), [], 'longer number is not an RRN');
    eq(kinds('02-123-4567, 031 234 5678, 070-1234-5678, 1588-1234, +82 10-9876-5432').map(x => x[1]),
      ['02-123-4567', '031 234 5678', '070-1234-5678', '1588-1234', '+82 10-9876-5432']);
    eq(kinds('여권 M12345678, 신여권 M123A4567'), [['passport', 'M12345678'], ['passport', 'M123A4567']]);
    eq(kinds('면허 11-22-333333-44'), [['license', '11-22-333333-44']]);
    eq(kinds('카드 4111111111111111 / 1234567890123456'), [['card', '4111111111111111']], 'plain 16 digits need Luhn');
    eq(kinds('입금 계좌: 국민은행 123-45-678901'), [['account', '123-45-678901']]);
    eq(kinds('생년월일: 2009.03.14'), [['birth', '2009.03.14']]);
  });
  await test('pii: OCR mistakes still caught, offsets point at the original text', async () => {
    const s = '전화 O1O-l234-5678 그리고 9OO1O1 - 1234568';
    const h = P.findPii(s);
    eq(h.map(x => [x.kind, x.text]), [['phone', 'O1O-l234-5678'], ['rrn', '9OO1O1 - 1234568']]);
    ok(s.slice(h[0].start, h[0].end) === 'O1O-l234-5678');
  });
  await test('pii: a labelled value never runs into the next line', async () => {
    eq(kinds('이름: 홍길동\n주민등록번호: 900101-1234568'), [['name', '홍길동'], ['rrn', '900101-1234568']]);
    eq(kinds('주소: 서울시 어딘가 1\n전화: 02-123-4567').map(x => x[1]), ['서울시 어딘가 1', '02-123-4567']);
    eq(kinds('성명: 기재하지않음표시'), [], 'a long word is not a name');
  });
  await test('pii: real-world spellings (reviewer cases)', async () => {
    eq(kinds('010 - 1234 - 5678'), [['phone', '010 - 1234 - 5678']]);
    eq(kinds('9001011234568 / 900101 1234568').map(x => x[0]), ['rrn', 'rrn']);
    eq(kinds('성명  홍길동'), [['name', '홍길동']], 'no colon in a table cell');
    eq(kinds('성명(한글): 김철수'), [['name', '김철수']]);
    eq(kinds('성   명 : 이 준'), [['name', '이 준']], 'spaced label and OCR-spaced name');
    eq(kinds('서울 강남구 테헤란로 4길 12, 101동 202호'), [['address', '서울 강남구 테헤란로 4길 12, 101동 202호']]);
    eq(kinds('서울특별시 강남구 역삼동 123-45'), [['address', '서울특별시 강남구 역삼동 123-45']], 'lot address');
    eq(kinds('여권 M12345678, S123A4567').map(x => x[1]), ['M12345678', 'S123A4567']);
    eq(kinds('3712 345678 12345'), [['card', '3712 345678 12345']], 'Amex 4-6-5');
    eq(kinds('담당자 박지민 (인)'), [['name', '박지민']]);
  });
  await test('pii: ranges, years and form words are not personal', async () => {
    eq(kinds('1500~2000원, 1999-2000, 1520-1535쪽, 1600-1650년'), []);
    eq(kinds('2021 2022\n2023 2024'), [], 'a column of years is not a card');
    eq(kinds('010\n1234\n5678'), [], 'a phone never spans lines');
    eq(kinds('이름을 입력하세요. 성명 및 주소'), []);
    eq(kinds('1588-1234'), [['phone', '1588-1234']]);
  });
  await test('pii: a name never takes the next word; dotted numbers match dashed ones', async () => {
    eq(kinds('성명 홍길동 전화: 없음'), [['name', '홍길동']]);
    eq(kinds('이름: 김철수 학번: 1'), [['name', '김철수']]);
    eq(P.core('1990.01.02'), P.core('1990-01-02'));
    eq(P.core('hong.gd@example.com'), 'hong.gd@example.com', 'e-mail keeps its dots');
    eq(P.findRepeats('생일 1990-01-02, 19900102', ['1990.01.02']).map(x => x.text), ['1990-01-02', '19900102']);
  });
  await test('pii: findRepeats finds a value again, any spacing', async () => {
    const r = P.findRepeats('신청인 홍길동 (인)\n홍 길 동 / 010.1234.5678 / 0101234567890', ['홍길동', '010-1234-5678']);
    eq(r.map(x => x.text), ['홍길동', '홍 길 동', '010.1234.5678']);
  });
  await test('pii: ordinary text gives no hits', async () => {
    eq(kinds('2026-12-28 회의록. 참석 12명, 예산 1,234,000원. 버전 3.10.2, 쪽 12-34'), []);
    eq(kinds('ISBN 978-89-123-4567-8'), []);
  });
  await test('pii: maskText keeps separators and length', async () => {
    const s = '전화: 010-1234-5678.';
    const m = P.maskText(s, P.findPii(s));
    eq(m, '전화: ***-****-****.');
    eq(m.length, s.length);
  });
}
