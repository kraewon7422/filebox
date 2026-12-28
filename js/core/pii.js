// Finds Korean personal information in text: resident/foreigner registration numbers, phone numbers,
// e-mail, card numbers, passport and driver's licence numbers, bank accounts, road addresses, and values
// after labels such as "이름:" / "주소:". Returns character ranges, so callers can map them back to
// boxes (PDF text items, OCR words) or mask a text file in place.
//
// OCR mistakes are tolerated: O/o/D → 0, l/I/|/! → 1, S → 5, B → 8 when they sit next to digits, and spaces
// around hyphens. The check is done on a same-length normalised copy, so offsets stay valid. Separators never
// cross a line break: a value is always on one line.

export const KINDS = {
  rrn: '주민등록번호',
  phone: '전화번호',
  email: '이메일',
  card: '카드 번호',
  passport: '여권 번호',
  license: '운전면허 번호',
  account: '계좌 번호',
  address: '주소',
  name: '이름',
  birth: '생년월일',
};

const OCR_DIGIT = { O: '0', o: '0', D: '0', Q: '0', l: '1', I: '1', '|': '1', '!': '1', S: '5', B: '8', Z: '2' };
const isDigit = c => c >= '0' && c <= '9';

/** Same-length copy where OCR look-alikes next to digits become digits, and dash variants become '-'. */
export function normalise(s) {
  const a = s.split('').map(c => (/[‐-―−]/.test(c) ? '-' : c)); // UTF-16 units: offsets stay valid. '~' stays: 1500~2000 is a range
  // two passes so "0l0" and "l0l" both settle
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < a.length; i++) {
      const d = OCR_DIGIT[a[i]];
      if (!d) continue;
      const near = (j, step) => { for (let k = j + step, n = 0; k >= 0 && k < a.length && n < 2; k += step, n++) { if (isDigit(a[k])) return true; if (a[k] !== '-' && a[k] !== ' ') return false; } return false; };
      if (near(i, -1) || near(i, 1)) a[i] = d;
    }
  }
  return a.join('');
}

const D = '[ \\t]?-[ \\t]?'; // a dash, maybe with OCR spaces
const SEP = '(?:[ \\t]?[.\\-][ \\t]?|[ \\t])?'; // "-", " - ", ".", " " or nothing
const NB = '(?<![0-9A-Za-z])'; // not inside a longer number or word
const NA = '(?![0-9A-Za-z])';

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = +digits[digits.length - 1 - i];
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

const PROV = '(?:서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|충청북|충청남|전북|전남|전라북|전라남|경북|경남|경상북|경상남|제주)';
const TAIL = '(?:[ \\t]*,?[ \\t]*(?:\\d{1,5}(?:동|호|층)|[가-힣A-Za-z0-9]{1,20}(?:아파트|빌라|오피스텔)))*';

const RULES = [
  // resident / foreigner registration number: YYMMDD-GNNNNNN (G = 1-8). Back half may be masked with *.
  { kind: 'rrn', re: new RegExp(`${NB}\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])(?:${D}|[ \\t])?[1-8][\\d*]{6}${NA}`, 'g') },
  // driver's licence: 11-22-333333-44 (region code or region name first)
  { kind: 'license', re: new RegExp(`${NB}(?:\\d{2}|서울|부산|대구|인천|광주|대전|울산|경기|강원|충북|충남|전북|전남|경북|경남|제주)${D}\\d{2}${D}\\d{6}${D}\\d{2}${NA}`, 'g') },
  // card: 4-4-4-4 with separators always counts; 16 plain digits only with a valid Luhn check
  { kind: 'card', re: new RegExp(`${NB}\\d{4}([ -])\\d{4}\\1\\d{4}\\1\\d{4}${NA}`, 'g') },
  { kind: 'card', re: new RegExp(`${NB}3[47]\\d{2}([ -])\\d{6}\\1\\d{5}${NA}`, 'g') }, // American Express 4-6-5
  { kind: 'card', re: new RegExp(`${NB}\\d{16}${NA}`, 'g'), ok: m => luhn(m) },
  // phones: mobile, area codes, 070/050x, 1588-style, +82
  { kind: 'phone', re: new RegExp(`${NB}(?:\\+82${SEP}\\(?0?\\)?|0)1[016789]\\)?${SEP}\\d{3,4}${SEP}\\d{4}${NA}`, 'g') },
  { kind: 'phone', re: new RegExp(`${NB}(?:\\+82${SEP})?\\(?0(?:2|[3-6][1-5]|70|50[2-8])\\)?(?:[ \\t]?[-.)][ \\t]?|[ \\t])\\d{3,4}(?:[ \\t]?[-.][ \\t]?|[ \\t])\\d{4}${NA}`, 'g') },
  // 1588-style numbers. "1600-1650" (a range of years or pages) is not one: see ok()
  { kind: 'phone', re: new RegExp(`${NB}1[568]\\d{2}[ \\t]?-[ \\t]?\\d{4}${NA}`, 'g'), ok: d => !(+d.slice(4) > +d.slice(0, 4) && +d.slice(4) - +d.slice(0, 4) < 400) },
  // e-mail
  { kind: 'email', re: /[A-Za-z0-9._%+-]+\s?@\s?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  // passport: M12345678 (old) or M123A4567 (2021+)
  { kind: 'passport', re: new RegExp(`${NB}[MSRODG](?:\\d{8}|\\d{3}[A-Z]\\d{4})${NA}`, 'g') },
  // addresses. Road: [시/도] 시/군/구 [읍/면] ○○로/길 [n번길] 12[-3] [, 101동 202호]. Lot (지번): … ○○동/리/가 [산]123-45
  { kind: 'address', re: new RegExp(`(?:${PROV}[가-힣]{0,5}[ \\t]+)?(?:[가-힣]{1,10}(?:시|군|구)[ \\t]+){1,2}(?:[가-힣]{1,10}(?:읍|면)[ \\t]+)?[가-힣0-9]{1,15}(?:로|길)(?:[ \\t]?\\d{1,4}(?:번길|길))?[ \\t]?\\d{1,5}(?:-\\d{1,5})?${TAIL}`, 'g') },
  { kind: 'address', re: new RegExp(`(?:${PROV}[가-힣]{0,5}[ \\t]+)?(?:[가-힣]{1,10}(?:시|군|구)[ \\t]+){1,2}(?:[가-힣]{1,10}(?:읍|면)[ \\t]+)?[가-힣0-9]{1,10}(?:동|리|가)[ \\t]?(?:산[ \\t]?)?\\d{1,5}(?:-\\d{1,5})?(?:번지)?${TAIL}`, 'g') },
];

// "label: value" rules: the value (on the same line, in a set shape) is personal. [ \t] not \s: a value
// never continues on the next line. Forms often have no colon ("성명  홍길동" in a table cell), a note in
// brackets ("성명(한글):") or spaced labels ("성   명"); names may come spaced out by OCR ("홍 길 동").
const LB = '[ \\t]*(?:\\([^)\\n]{1,8}\\))?[ \\t]*[:：]?[ \\t]*';
const LABELS = [
  { kind: 'name', re: new RegExp(`(?:이[ \\t]*름|성[ \\t]*명|성함|보호자|학생명|환자명|신청인|작성자|대표자|담당자|예금주|수신인|받는[ \\t]?분|보내는[ \\t]?분)${LB}([가-힣]{2,5}(?![가-힣])|[가-힣](?:[ \\t][가-힣]){1,4}(?![가-힣])|[A-Z][A-Za-z]+(?: [A-Z][A-Za-z]+){0,2})`, 'g'), name: true },
  { kind: 'address', re: new RegExp(`(?:주[ \\t]*소|거주지|자택|소재지)${LB}([^\\n]{4,80})`, 'g') },
  { kind: 'birth', re: new RegExp(`(?:생년월일|생일|출생일)${LB}(\\d{2,4} ?[.\\-/년] ?\\d{1,2} ?[.\\-/월] ?\\d{1,2}일?)`, 'g') },
  { kind: 'account', re: /(?:계좌|계좌번호|입금 ?계좌|account)[ \t]*(?:번호)?[ \t]*[:：]?[ \t]*(?:[가-힣A-Z]{2,8}(?:은행)?[ \t]*)?(\d[\d \t-]{8,22}\d)/gi },
];

/**
 * Find personal information. Returns sorted, non-overlapping [{kind, label, start, end, text}].
 * `kinds` (optional Set) limits what is looked for.
 */
export function findPii(text, { kinds = null } = {}) {
  const norm = normalise(text);
  const hits = [];
  const want = k => !kinds || kinds.has(k);
  for (const r of RULES) {
    if (!want(r.kind)) continue;
    r.re.lastIndex = 0;
    const src = r.kind === 'passport' || r.kind === 'email' ? text : norm; // letters matter there
    for (let m; (m = r.re.exec(src));) {
      const digits = m[0].replace(/\D/g, '');
      if (r.ok && !r.ok(digits)) continue;
      hits.push({ kind: r.kind, start: m.index, end: m.index + m[0].length });
    }
  }
  for (const r of LABELS) {
    if (!want(r.kind)) continue;
    r.re.lastIndex = 0;
    for (let m; (m = r.re.exec(norm));) {
      const v = m[1].replace(/\s+$/, '');
      // "이름 입력란", "성명 및 주소": common words after a label are not names
      if (r.name && (/^(?:및|또는|입력|기재|작성|서명|란|칸)/.test(v.replace(/[ \t]/g, '')) || /^[을를은는과와의도][ \t]/.test(v))) continue;
      const start = m.index + m[0].lastIndexOf(m[1]);
      hits.push({ kind: r.kind, start, end: start + v.length });
    }
  }
  // merge overlaps; the earlier, longer hit names the kind
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const h of hits) {
    const last = out[out.length - 1];
    if (last && h.start < last.end) { last.end = Math.max(last.end, h.end); continue; }
    out.push({ ...h });
  }
  for (const h of out) { h.text = text.slice(h.start, h.end); h.label = KINDS[h.kind]; }
  return out;
}

/** Replace found values with ＊ (separators kept so the layout stays readable). */
export function maskText(text, hits) {
  let s = text;
  for (const h of [...hits].sort((a, b) => b.start - a.start)) {
    s = s.slice(0, h.start) + h.text.replace(/[^\s\-.@:/,]/g, '*') + s.slice(h.end);
  }
  return s;
}

/** Digits/letters of a value, for "is it still in there?" checks that ignore spacing and dashes. */
export const core = s => normalise(s).replace(/(\d)\.(?=\d)/g, '$1').replace(/[^0-9A-Za-z가-힣@.]/g, '').toLowerCase(); // dots only matter in e-mail

/**
 * Every place a found value appears again in `text` (the same digits/letters, any spacing or dashes between
 * them). A name found after "성명:" is usually written again further down ("신청인 홍길동 (인)").
 */
export function findRepeats(text, values) {
  const norm = normalise(text);
  const out = [];
  for (const v of values) {
    const chars = core(v).split('');
    if (chars.length < 2) continue;
    const esc = chars.map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const isNum = /^[0-9]/.test(chars[0]);
    const re = new RegExp(`${isNum ? '(?<![0-9])' : ''}${esc.join('[ \\t.\\-]{0,2}')}${isNum ? '(?![0-9])' : ''}`, 'gi');
    for (let m; (m = re.exec(norm));) out.push({ value: v, start: m.index, end: m.index + m[0].length, text: text.slice(m.index, m.index + m[0].length) });
  }
  return out;
}

