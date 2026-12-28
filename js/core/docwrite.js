// v10: write a simple document (paragraphs, headings, tables, page breaks) as Word (.docx) or Hangul (.hwpx).
// Both are ZIP packages of XML, written here from scratch. Used by PDF → Word/HWPX and HWP → Word/HWPX.
//
// model: { title?, blocks: [
//   { type: 'p', text, level?: 0|1|2|3 (heading), align?: 'left'|'center'|'right', bold? },
//   { type: 'table', rows: [[string]] },        // "\n" inside a cell or paragraph = line break
//   { type: 'pagebreak' } ] }
import { writeZip } from './zip.js';

const enc = new TextEncoder();
// names inside the files (Hangul and Word look fonts and styles up by these exact Korean names)
const HCR_DOTUM = '함초롬돋움', NORMAL_KO = '바탕글', MALGUN_KO = '맑은 고딕';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ''); // characters XML cannot hold
const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const tableWidth = rows => rows.reduce((m, r) => Math.max(m, r.length), 0);
// Word holds at most 63 columns; wider tables (an HWP may have up to 200) are cut into side-by-side pieces, one after another
const MAX_COLS = 63;
function splitWide(rows) {
  const n = tableWidth(rows);
  if (n <= MAX_COLS) return [rows];
  const out = [];
  for (let c = 0; c < n; c += MAX_COLS) out.push(rows.map(r => r.slice(c, c + MAX_COLS)));
  return out;
}

/* ───────────────────────── Word (.docx) ───────────────────────── */
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const SIZE = { 0: 20, 1: 32, 2: 26, 3: 22 }; // half-points: 10, 16, 13, 11 pt

function wRuns(text, bold) {
  const rpr = bold ? '<w:rPr><w:b/></w:rPr>' : '';
  const tabbed = line => line.split('\t').map(part => `<w:t xml:space="preserve">${esc(part)}</w:t>`).join('<w:tab/>');
  return String(text ?? '').split('\n').map((line, i) => `<w:r>${rpr}${i ? '<w:br/>' : ''}${tabbed(line)}</w:r>`).join('');
}
function wPara(b) {
  const ppr = [b.level ? `<w:pStyle w:val="Heading${b.level}"/>` : '', b.align && b.align !== 'left' ? `<w:jc w:val="${b.align === 'center' ? 'center' : 'right'}"/>` : ''].join('');
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${wRuns(b.text, b.bold)}</w:p>`;
}
function wTable(rows) {
  const n = tableWidth(rows), col = Math.floor(9026 / Math.max(1, n)); // A4 text width in twips
  const border = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(k => `<w:${k} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`).join('');
  const cell = v => `<w:tc><w:tcPr><w:tcW w:w="${col}" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0"/></w:pPr>${wRuns(v)}</w:p></w:tc>`;
  return `<w:tbl><w:tblPr><w:tblW w:w="${col * n}" w:type="dxa"/><w:tblBorders>${border}</w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr>`
    + `<w:tblGrid>${Array(n).fill(`<w:gridCol w:w="${col}"/>`).join('')}</w:tblGrid>`
    + rows.map(r => `<w:tr>${Array.from({ length: n }, (_, c) => cell(r[c] ?? '')).join('')}</w:tr>`).join('')
    + '</w:tbl><w:p/>'; // Word needs a paragraph after a table
}

export async function writeDocx(model) {
  const body = model.blocks.map(b => b.type === 'table' ? splitWide(b.rows).map(wTable).join('') : b.type === 'pagebreak' ? '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' : wPara(b)).join('');
  const fonts = `<w:rFonts w:ascii="Malgun Gothic" w:hAnsi="Malgun Gothic" w:eastAsia="${MALGUN_KO}" w:cs="Malgun Gothic"/>`;
  const heading = l => `<w:style w:type="paragraph" w:styleId="Heading${l}"><w:name w:val="heading ${l}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${l === 1 ? 360 : 240}" w:after="120"/><w:outlineLvl w:val="${l - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${SIZE[l]}"/></w:rPr></w:style>`;
  const files = [
    ['[Content_Types].xml', X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'],
    ['_rels/.rels', X + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`],
    ['docProps/core.xml', X + `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(model.title || '')}</dc:title></cp:coreProperties>`],
    ['word/_rels/document.xml.rels', X + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${R}/settings" Target="settings.xml"/></Relationships>`],
    ['word/settings.xml', X + `<w:settings xmlns:w="${W}"><w:defaultTabStop w:val="800"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`],
    ['word/styles.xml', X + `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr>${fonts}<w:sz w:val="20"/><w:lang w:val="ko-KR" w:eastAsia="ko-KR"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>`
      + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' + [1, 2, 3].map(heading).join('')
      + '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>'],
    ['word/document.xml', X + `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr></w:body></w:document>`],
  ];
  return writeZip(files.map(([path, s]) => ({ path, data: enc.encode(s) })));
}

/* ───────────────────────── Hangul (.hwpx, OWPML) ───────────────────────── */
const NS = 'xmlns:ha="http://www.hancom.co.kr/hwpml/2011/app" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph" xmlns:hp10="http://www.hancom.co.kr/hwpml/2016/paragraph" xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core" xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head" xmlns:hhs="http://www.hancom.co.kr/hwpml/2011/history" xmlns:hm="http://www.hancom.co.kr/hwpml/2011/master-page" xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf/" xmlns:ooxmlchart="http://www.hancom.co.kr/hwpml/2016/ooxmlchart" xmlns:hwpunitchar="http://www.hancom.co.kr/hwpml/2016/HwpUnitChar" xmlns:epub="http://www.idpf.org/2007/ops" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"';
const LANGS = ['HANGUL', 'LATIN', 'HANJA', 'JAPANESE', 'OTHER', 'SYMBOL', 'USER'];
const PAGE = { w: 59528, h: 84186, left: 8504, right: 8504, top: 5668, bottom: 4252, header: 4252, footer: 4252 }; // A4, HWPUNIT (1/7200 in)
const TEXT_W = PAGE.w - PAGE.left - PAGE.right;
// character shapes: 0 body 10 pt, 1 body bold, 2 heading 1 (16 pt bold), 3 heading 2 (13 pt bold), 4 heading 3 (11 pt bold)
const CHARS = [[1000, false], [1000, true], [1600, true], [1300, true], [1100, true]];
// paragraph shapes: 0 body (justified), 1 heading (left, space around), 2 centred, 3 right, 4 table cell (left, tight),
// 5 centred heading
const PARAS = [['JUSTIFY', 0, 0, 160], ['LEFT', 1200, 600, 160], ['CENTER', 0, 0, 160], ['RIGHT', 0, 0, 160], ['LEFT', 0, 0, 130], ['CENTER', 1200, 600, 160]];
const HEADING_PARAS = new Set([1, 5]);

function hwpxHeader() {
  const per = v => LANGS.map(l => `${l.toLowerCase()}="${v}"`).join(' ');
  const fonts = LANGS.map(l => `<hh:fontface lang="${l}" fontCnt="1"><hh:font id="0" face="${HCR_DOTUM}" type="TTF" isEmbedded="0"><hh:typeInfo familyType="FCAT_GOTHIC" weight="6" proportion="4" contrast="0" strokeVariation="1" armStyle="1" letterform="1" midline="1" xHeight="1"/></hh:font></hh:fontface>`).join('');
  const side = (k, type) => `<hh:${k} type="${type}" width="0.12 mm" color="#000000"/>`;
  const fill = (id, type) => `<hh:borderFill id="${id}" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0"><hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>${['leftBorder', 'rightBorder', 'topBorder', 'bottomBorder'].map(k => side(k, type)).join('')}<hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/></hh:borderFill>`;
  const charPr = ([height, bold], id) => `<hh:charPr id="${id}" height="${height}" textColor="#000000" shadeColor="none" useFontSpace="0" useKerning="0" symMark="NONE" borderFillIDRef="1"><hh:fontRef ${per(0)}/><hh:ratio ${per(100)}/><hh:spacing ${per(0)}/><hh:relSz ${per(100)}/><hh:offset ${per(0)}/>${bold ? '<hh:bold/>' : ''}<hh:underline type="NONE" shape="SOLID" color="#000000"/><hh:strikeout shape="NONE" color="#000000"/><hh:outline type="NONE"/><hh:shadow type="NONE" color="#C0C0C0" offsetX="10" offsetY="10"/></hh:charPr>`;
  const margin = (prev, next, line) => `<hh:margin><hc:intent value="0" unit="HWPUNIT"/><hc:left value="0" unit="HWPUNIT"/><hc:right value="0" unit="HWPUNIT"/><hc:prev value="${prev}" unit="HWPUNIT"/><hc:next value="${next}" unit="HWPUNIT"/></hh:margin><hh:lineSpacing type="PERCENT" value="${line}" unit="HWPUNIT"/>`;
  const paraPr = ([align, prev, next, line], id) => `<hh:paraPr id="${id}" tabPrIDRef="0" condense="0" fontLineHeight="0" snapToGrid="1" suppressLineNumbers="0" checked="0" textDir="LTR"><hh:align horizontal="${align}" vertical="BASELINE"/><hh:heading type="NONE" idRef="0" level="0"/><hh:breakSetting breakLatinWord="KEEP_WORD" breakNonLatinWord="KEEP_WORD" widowOrphan="0" keepWithNext="${HEADING_PARAS.has(id) ? 1 : 0}" keepLines="0" pageBreakBefore="0" lineWrap="BREAK"/><hh:autoSpacing eAsianEng="0" eAsianNum="0"/><hp:switch><hp:case hp:required-namespace="http://www.hancom.co.kr/hwpml/2016/HwpUnitChar">${margin(prev, next, line)}</hp:case><hp:default>${margin(prev, next, line)}</hp:default></hp:switch><hh:border borderFillIDRef="1" offsetLeft="0" offsetRight="0" offsetTop="0" offsetBottom="0" connect="0" ignoreMargin="0"/></hh:paraPr>`;
  return X + `<hh:head ${NS} version="1.5" secCnt="1"><hh:beginNum page="1" footnote="1" endnote="1" pic="1" tbl="1" equation="1"/><hh:refList>`
    + `<hh:fontfaces itemCnt="${LANGS.length}">${fonts}</hh:fontfaces>`
    + `<hh:borderFills itemCnt="2">${fill(1, 'NONE')}${fill(2, 'SOLID')}</hh:borderFills>`
    + `<hh:charProperties itemCnt="${CHARS.length}">${CHARS.map(charPr).join('')}</hh:charProperties>`
    + '<hh:tabProperties itemCnt="1"><hh:tabPr id="0" autoTabLeft="0" autoTabRight="0"/></hh:tabProperties>'
    + `<hh:paraProperties itemCnt="${PARAS.length}">${PARAS.map(paraPr).join('')}</hh:paraProperties>`
    + `<hh:styles itemCnt="1"><hh:style id="0" type="PARA" name="${NORMAL_KO}" engName="Normal" paraPrIDRef="0" charPrIDRef="0" nextStyleIDRef="0" langID="1042" lockForm="0"/></hh:styles>`
    + '</hh:refList><hh:compatibleDocument targetProgram="HWP201X"><hh:layoutCompatibility/></hh:compatibleDocument><hh:docOption><hh:linkinfo path="" pageInherit="0" footnoteInherit="0"/></hh:docOption><hh:trackchageConfig flags="56"/></hh:head>';
}

const SEC_PR = `<hp:secPr id="" textDirection="HORIZONTAL" spaceColumns="1134" tabStop="8000" tabStopVal="4000" tabStopUnit="HWPUNIT" outlineShapeIDRef="0" memoShapeIDRef="0" textVerticalWidthHead="0" masterPageCnt="0"><hp:grid lineGrid="0" charGrid="0" wonggojiFormat="0"/><hp:startNum pageStartsOn="BOTH" page="0" pic="0" tbl="0" equation="0"/><hp:visibility hideFirstHeader="0" hideFirstFooter="0" hideFirstMasterPage="0" border="SHOW_ALL" fill="SHOW_ALL" hideFirstPageNum="0" hideFirstEmptyLine="0" showLineNumber="0"/><hp:lineNumberShape restartType="0" countBy="0" distance="0" startNumber="0"/><hp:pagePr landscape="WIDELY" width="${PAGE.w}" height="${PAGE.h}" gutterType="LEFT_ONLY"><hp:margin header="${PAGE.header}" footer="${PAGE.footer}" gutter="0" left="${PAGE.left}" right="${PAGE.right}" top="${PAGE.top}" bottom="${PAGE.bottom}"/></hp:pagePr><hp:footNotePr><hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/><hp:noteLine length="-1" type="SOLID" width="0.12 mm" color="#000000"/><hp:noteSpacing betweenNotes="283" belowLine="567" aboveLine="850"/><hp:numbering type="CONTINUOUS" newNum="1"/><hp:placement place="EACH_COLUMN" beneathText="0"/></hp:footNotePr><hp:endNotePr><hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/><hp:noteLine length="14692344" type="SOLID" width="0.12 mm" color="#000000"/><hp:noteSpacing betweenNotes="0" belowLine="567" aboveLine="850"/><hp:numbering type="CONTINUOUS" newNum="1"/><hp:placement place="END_OF_DOCUMENT" beneathText="0"/></hp:endNotePr>${['BOTH', 'EVEN', 'ODD'].map(t => `<hp:pageBorderFill type="${t}" borderFillIDRef="1" textBorder="PAPER" headerInside="0" footerInside="0" fillArea="PAPER"><hp:offset left="1417" right="1417" top="1417" bottom="1417"/></hp:pageBorderFill>`).join('')}</hp:secPr>`
  + '<hp:ctrl><hp:colPr id="" type="NEWSPAPER" layout="LEFT" colCount="1" sameSz="1" sameGap="0"/></hp:ctrl>';

/** text with line breaks → the inside of one <hp:t> */
const hText = s => String(s ?? '').split('\n').map(line => line.split('\t').map(esc).join('<hp:tab width="4000" leader="0" type="1"/>')).join('<hp:lineBreak/>');

function hPara({ text = '', para = 0, char = 0, first = false, pageBreak = false, inner = '' }) {
  return `<hp:p id="0" paraPrIDRef="${para}" styleIDRef="0" pageBreak="${pageBreak ? 1 : 0}" columnBreak="0" merged="0">`
    + (first ? `<hp:run charPrIDRef="0">${SEC_PR}</hp:run>` : '')
    + `<hp:run charPrIDRef="${char}">${inner}<hp:t>${hText(text)}</hp:t></hp:run></hp:p>`;
}

let tblId = 1000;
function hTable(rows) {
  const n = Math.max(1, tableWidth(rows)), cw = Math.floor((TEXT_W - 566) / n), rh = 1800;
  const m = Math.min(510, Math.floor(cw / 5)); // narrow cells get narrow margins (the text still needs room)
  const cell = (v, r, c) => `<hp:tc name="" header="${r === 0 ? 1 : 0}" hasMargin="0" protect="0" editable="0" dirty="0" borderFillIDRef="2"><hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="CENTER" linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">${hPara({ text: v, para: 4 })}</hp:subList><hp:cellAddr colAddr="${c}" rowAddr="${r}"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="${cw}" height="${rh}"/><hp:cellMargin left="${m}" right="${m}" top="141" bottom="141"/></hp:tc>`;
  const tbl = `<hp:tbl id="${tblId++}" zOrder="0" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" repeatHeader="1" rowCnt="${rows.length}" colCnt="${n}" cellSpacing="0" borderFillIDRef="2" noAdjust="0">`
    + `<hp:sz width="${cw * n}" widthRelTo="ABSOLUTE" height="${rh * rows.length}" heightRelTo="ABSOLUTE" protect="0"/><hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/><hp:outMargin left="283" right="283" top="283" bottom="283"/><hp:inMargin left="${m}" right="${m}" top="141" bottom="141"/>`
    + rows.map((row, r) => `<hp:tr>${Array.from({ length: n }, (_, c) => cell(row[c] ?? '', r, c)).join('')}</hp:tr>`).join('')
    + '</hp:tbl>';
  return hPara({ inner: tbl }) + hPara({}); // a blank line after the table, as Word has
}

export async function writeHwpx(model) {
  const parts = [];
  let breakNext = false;
  for (const b of model.blocks) {
    if (b.type === 'pagebreak') { breakNext = true; continue; }
    let x;
    if (b.type === 'table') x = splitWide(b.rows).map(hTable).join('');
    else {
      const level = Math.min(3, b.level || 0);
      x = hPara({ text: b.text, char: level ? level + 1 : b.bold ? 1 : 0, para: level ? (b.align === 'center' ? 5 : 1) : b.align === 'center' ? 2 : b.align === 'right' ? 3 : 0 });
    }
    if (breakNext) { x = x.replace('pageBreak="0"', 'pageBreak="1"'); breakNext = false; }
    parts.push(x);
  }
  // the first paragraph carries the page setup
  if (!parts.length || parts[0].includes('<hp:tbl ')) parts.unshift(hPara({}));
  parts[0] = parts[0].replace(/^(<hp:p [^>]*>)/, `$1<hp:run charPrIDRef="0">${SEC_PR}</hp:run>`);
  const section = X + `<hs:sec ${NS}>${parts.join('')}</hs:sec>`;
  const title = esc(model.title || '');
  const files = [
    ['mimetype', 'application/hwp+zip'],
    ['version.xml', X + '<hv:HCFVersion xmlns:hv="http://www.hancom.co.kr/hwpml/2011/version" tagetApplication="WORDPROCESSOR" major="5" minor="1" micro="1" buildNumber="0" os="1" xmlVersion="1.5" application="Filebox" appVersion="1, 0, 0, 0"/>'],
    ['Contents/header.xml', hwpxHeader()],
    ['Contents/section0.xml', section],
    ['Preview/PrvText.txt', model.blocks.filter(b => b.type === 'p').map(b => b.text).join('\r\n').slice(0, 1024)],
    ['settings.xml', X + '<ha:HWPApplicationSetting xmlns:ha="http://www.hancom.co.kr/hwpml/2011/app" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"><ha:CaretPosition listIDRef="0" paraIDRef="0" pos="0"/></ha:HWPApplicationSetting>'],
    ['META-INF/container.xml', X + '<ocf:container xmlns:ocf="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf"><ocf:rootfiles><ocf:rootfile full-path="Contents/content.hpf" media-type="application/hwpml-package+xml"/><ocf:rootfile full-path="Preview/PrvText.txt" media-type="text/plain"/></ocf:rootfiles></ocf:container>'],
    ['META-INF/manifest.xml', X + '<odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>'],
    ['Contents/content.hpf', X + `<opf:package ${NS} version="" unique-identifier="" id=""><opf:metadata><opf:title>${title}</opf:title><opf:language>ko</opf:language></opf:metadata><opf:manifest><opf:item id="header" href="Contents/header.xml" media-type="application/xml"/><opf:item id="section0" href="Contents/section0.xml" media-type="application/xml"/><opf:item id="settings" href="settings.xml" media-type="application/xml"/></opf:manifest><opf:spine><opf:itemref idref="header" linear="yes"/><opf:itemref idref="section0" linear="yes"/></opf:spine></opf:package>`],
  ];
  // "mimetype" first and stored (not compressed), like EPUB/ODF
  return writeZip(files.map(([path, s]) => ({ path, data: enc.encode(s), store: path === 'mimetype' })));
}
