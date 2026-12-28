// v10: subtitles. Reads SMI (SAMI, common for Korean subtitles), SRT and WebVTT into one cue list, shifts or
// rescales the timing, and writes any of the three.
//
// cue = { start, end, text }   times in milliseconds; text keeps line breaks ('\n') and simple style tags
// (<b> <i> <u> <font color="…">), which SRT and VTT players understand too.

const KEEP = /^(b|i|u|font)$/i;

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|nbsp|amp|lt|gt|quot|apos);?/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'nbsp') return ' ';
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    const n = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
  });
}

/** Clean one cue's markup: <br> → newline, keep b/i/u/font, drop other tags, tidy spaces. */
function cleanText(html) {
  let s = html.replace(/\r\n?/g, '\n').replace(/\n/g, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/?([a-z][a-z0-9]*)\b[^>]*>/gi, (tag, name) => {
    if (!KEEP.test(name)) return '';
    if (/^font$/i.test(name) && !tag.startsWith('</')) {
      const c = /color\s*=\s*["']?(#?[0-9a-z]+)/i.exec(tag);
      return c ? `<font color="${c[1]}">` : '';
    }
    return tag.startsWith('</') ? `</${name.toLowerCase()}>` : `<${name.toLowerCase()}>`;
  });
  s = decodeEntities(s);
  return s.split('\n').map(l => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    // an empty line would end the cue in SRT/VTT: keep the break, drop the blank
    .join('\n').replace(/\n{2,}/g, '\n').replace(/^\n+|\n+$/g, '');
}
/** visible text only (for "is this cue empty?") */
const visible = s => s.replace(/<[^>]*>/g, '').trim();

/** Which format is this text? 'smi' | 'srt' | 'vtt' | null */
export function sniffSubs(text) {
  const head = text.slice(0, 4000).replace(/^\uFEFF/, '');
  if (/^WEBVTT/.test(head)) return 'vtt';
  if (/<sami\b|<sync\s+start\s*=/i.test(head)) return 'smi';
  if (/\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(head)) return 'srt';
  return null;
}

/**
 * SMI → { langs: [{cls, name}], cues: {cls: [cue]} }. Each <SYNC Start=…> starts a cue that runs until the next
 * SYNC; a SYNC with only &nbsp; just ends the one before. A file can hold several languages (P Class=KRCC, ENCC …).
 */
export function parseSmi(text) {
  const src = text.replace(/^\uFEFF/, '');
  const names = {};
  // class names from the style block: .KRCC { Name: Korean; lang: ko-KR; }
  for (const m of src.matchAll(/\.([a-z0-9_-]+)\s*\{([^}]*)\}/gi)) {
    const n = /name\s*:\s*([^;]+)/i.exec(m[2]);
    const l = /lang\s*:\s*([^;]+)/i.exec(m[2]);
    names[m[1].toUpperCase()] = (n?.[1] || l?.[1] || m[1]).trim();
  }
  const body = src.replace(/<!--[\s\S]*?-->/g, '');
  const syncs = [...body.matchAll(/<sync\b([^>]*)>/gi)].map(m => {
    const st = /start\s*=\s*["']?(-?\d+)/i.exec(m[1]);
    return { at: m.index, after: m.index + m[0].length, start: st ? Number(st[1]) : NaN };
  }).filter(s => Number.isFinite(s.start));
  const byCls = {};
  const open = {}; // cls → cue waiting for its end
  for (const [i, s] of syncs.entries()) {
    let chunk = body.slice(s.after, i + 1 < syncs.length ? syncs[i + 1].at : body.length);
    chunk = chunk.replace(/<\/body>[\s\S]*$/i, '').replace(/<\/sync>/gi, '');
    // split into <P Class=…> parts; text before any <P> belongs to a default class
    const parts = [];
    const re = /<p\b([^>]*)>/gi;
    let last = 0, cls = '', m;
    while ((m = re.exec(chunk))) {
      if (m.index > last) parts.push([cls, chunk.slice(last, m.index)]);
      const c = /class\s*=\s*["']?([a-z0-9_-]+)/i.exec(m[1]);
      cls = c ? c[1].toUpperCase() : '';
      last = m.index + m[0].length;
    }
    parts.push([cls, chunk.slice(last)]);
    const seen = new Set();
    for (const [c, html] of parts) {
      const key = c || 'DEFAULT';
      const t = cleanText(html.replace(/<\/p>/gi, ''));
      if (!c && !visible(t)) continue; // whitespace between <SYNC> and the first <P>
      seen.add(key);
      if (open[key]) { open[key].end = s.start; open[key] = null; }
      if (visible(t)) {
        const cue = { start: s.start, end: NaN, text: t };
        (byCls[key] ||= []).push(cue);
        open[key] = cue;
      }
    }
    // a language with no part in this SYNC also ends here (an empty SYNC is common)
    for (const key of Object.keys(open)) if (open[key] && !seen.has(key)) { open[key].end = s.start; open[key] = null; }
  }
  for (const list of Object.values(byCls)) for (const c of list) if (!Number.isFinite(c.end) || c.end <= c.start) c.end = c.start + 4000;
  const langs = Object.keys(byCls).map(cls => ({ cls, name: names[cls] || (cls === 'DEFAULT' ? '' : cls), count: byCls[cls].length }));
  return { langs, cues: byCls };
}

const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
function parseTime(s) {
  const m = TIME.exec(s);
  if (!m) return NaN;
  return ((Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4].padEnd(3, '0'));
}

/** SRT or WebVTT → [cue] */
export function parseSrt(text) {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const cues = [];
  let cur = null;
  for (const line of lines) {
    const arrow = line.indexOf('-->');
    if (arrow > 0 && TIME.test(line.slice(0, arrow)) && TIME.test(line.slice(arrow + 3))) {
      if (cur) cues.push(cur);
      cur = { start: parseTime(line.slice(0, arrow)), end: parseTime(line.slice(arrow + 3)), lines: [] };
      continue;
    }
    if (!cur) continue;
    if (line.trim() === '') { cues.push(cur); cur = null; continue; }
    cur.lines.push(line);
  }
  if (cur) cues.push(cur);
  return cues.map(c => ({ start: c.start, end: c.end, text: cleanText(c.lines.join('<br>')) }))
    .filter(c => Number.isFinite(c.start) && Number.isFinite(c.end) && visible(c.text));
}

/**
 * Shift by `shiftMs` (negative = earlier) and rescale by `ratio` (frame-rate change: 25 → 23.976 is 25/23.976).
 * Cues that end before 0 are dropped; a cue that starts before 0 starts at 0. Result sorted by start.
 */
export function retime(cues, { shiftMs = 0, ratio = 1 } = {}) {
  return cues.map(c => ({ ...c, start: Math.round(c.start * ratio + shiftMs), end: Math.round(c.end * ratio + shiftMs) }))
    .filter(c => c.end > 0)
    .map(c => ({ ...c, start: Math.max(0, c.start) }))
    .sort((a, b) => a.start - b.start);
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
function stamp(ms, sep) {
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)}${sep}${pad(ms % 1000, 3)}`;
}

export function writeSrt(cues) {
  return cues.map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${c.text}\n`).join('\n');
}

export function writeVtt(cues) {
  return 'WEBVTT\n\n' + cues.map(c => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${c.text.replace(/<font[^>]*>|<\/font>/g, '')}\n`).join('\n');
}

const esc = s => s.replace(/&(?![a-z]+;|#\d+;)/gi, '&amp;');
/** SMI, one language (class KRCC unless given). Text keeps b/i/u/font tags; line breaks become <br>. */
export function writeSmi(cues, { cls = 'KRCC', name = 'Korean', lang = 'ko-KR', title = '' } = {}) {
  const out = ['<SAMI>', '<HEAD>', `<TITLE>${esc(title)}</TITLE>`, '<STYLE TYPE="text/css">', '<!--',
    'P { margin-left: 8pt; margin-right: 8pt; margin-bottom: 2pt; margin-top: 2pt; text-align: center; font-size: 20pt; font-family: sans-serif; font-weight: normal; color: white; }',
    `.${cls} { Name: ${name}; lang: ${lang}; SAMIType: CC; }`, '-->', '</STYLE>', '</HEAD>', '<BODY>'];
  for (const [i, c] of cues.entries()) {
    out.push(`<SYNC Start=${c.start}><P Class=${cls}>${esc(c.text).replace(/\n/g, '<br>')}`);
    const next = cues[i + 1];
    if (!next || next.start > c.end) out.push(`<SYNC Start=${c.end}><P Class=${cls}>&nbsp;`);
  }
  out.push('</BODY>', '</SAMI>');
  return out.join('\r\n') + '\r\n';
}
