// v14: the cutting screen — watch the video, mark the start and the end, then cut through the normal tool run
// (progress, stop button, busy sign, results on the workbench).
import { h } from '../ui.js';
import { t } from '../i18n.js';
import { parseClock, clock } from '../core/video.js';

const STEP = 1 / 30; // one frame at 30 fps (the exact rate is not known without reading the file)
/** a time for the fields, to the millisecond (a mark between frames must not be rounded to 0.1 s): "1:02.567" */
const exact = s => {
  const ms = Math.round(s * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, r = (ms % 60000) / 1000;
  const sec = r.toFixed(3).replace(/\.?0+$/, '').padStart(2, '0').replace(/^(\d)\./, '0$1.');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};

export function openTrimmer(it, ctx) {
  const { body, close, onGone, alive } = ctx.sheet(t('구간 자르기'), it.name);
  const url = URL.createObjectURL(it.blob);
  const media = h('video.tr-media', { src: url, preload: 'auto', playsInline: true, muted: false });
  onGone(() => { media.pause(); media.removeAttribute('src'); media.load(); URL.revokeObjectURL(url); });
  const state = { start: 0, end: null, dur: 0, stopAt: null };

  const now = h('span.tr-now', '0:00');
  const scrub = h('input.tr-scrub', { type: 'range', min: 0, max: 1, step: 0.01, value: 0, 'aria-label': t('재생 위치'), disabled: true });
  const startIn = h('input', { id: 'tr-start', type: 'text', value: '0:00', inputmode: 'decimal', autocomplete: 'off' });
  const endIn = h('input', { id: 'tr-end', type: 'text', value: '', inputmode: 'decimal', autocomplete: 'off', placeholder: t('끝까지') });
  const mode = h('select', { id: 'tr-mode' },
    h('option', { value: 'copy' }, t('정확하게, 화질 그대로 (빠름)')),
    h('option', { value: 'exact' }, t('다시 압축 (숨은 부분 없음, 느림)')));
  const info = h('p.tr-info', '');
  const warn = h('p.tr-warn', { hidden: true });
  const play = h('button.btn', { type: 'button', onclick: () => toggle() }, t('재생'));

  const paint = () => {
    const d = state.dur || 1, a = state.start / d * 100, b = (state.end ?? d) / d * 100;
    scrub.style.setProperty('--a', `${a}%`);
    scrub.style.setProperty('--b', `${b}%`);
    const len = (state.end ?? state.dur) - state.start;
    info.textContent = state.dur ? t('고른 길이 {0} (전체 {1})', { 0: clock(Math.max(0, len)), 1: clock(state.dur) }) : '';
  };
  const seek = s => { media.currentTime = Math.max(0, Math.min(state.dur || 0, s)); };
  const toggle = () => { if (media.paused) { state.stopAt = null; media.play().catch(() => {}); } else media.pause(); };
  // the length may be unknown (a format the browser cannot play): then typed times are taken as they are
  const setStart = s => { state.start = Math.max(0, Math.min(s, (state.end ?? (state.dur || Infinity)) - 0.05)); startIn.value = exact(state.start); paint(); };
  const setEnd = s => { state.end = state.dur && s >= state.dur - 0.01 ? null : Math.max(state.start + 0.05, s); endIn.value = state.end == null ? '' : exact(state.end); paint(); };

  media.addEventListener('loadedmetadata', () => {
    state.dur = Number.isFinite(media.duration) ? media.duration : 0;
    scrub.max = String(state.dur); scrub.disabled = !state.dur;
    now.textContent = `${clock(media.currentTime)} / ${clock(state.dur)}`;
    // phones paint nothing until the first seek: ask for the first picture
    if (media.currentTime === 0) media.currentTime = 0.001;
    paint();
  });
  media.addEventListener('timeupdate', () => {
    now.textContent = `${clock(media.currentTime)} / ${clock(state.dur)}`;
    if (document.activeElement !== scrub) scrub.value = String(media.currentTime);
    if (state.stopAt != null && media.currentTime >= state.stopAt) { media.pause(); state.stopAt = null; }
  });
  media.addEventListener('play', () => { play.textContent = t('일시정지'); });
  media.addEventListener('pause', () => { play.textContent = t('재생'); });
  media.addEventListener('error', () => {
    warn.hidden = false;
    warn.textContent = t('이 형식은 브라우저에서 미리 볼 수 없어요. 시작과 끝을 직접 적어 주세요.');
    media.hidden = true;
  });
  scrub.addEventListener('input', () => seek(+scrub.value));
  startIn.addEventListener('change', () => { const v = parseClock(startIn.value); if (Number.isFinite(v)) { setStart(v); seek(state.start); } else startIn.value = exact(state.start); });
  endIn.addEventListener('change', () => {
    const v = parseClock(endIn.value);
    if (v === null) { state.end = null; paint(); } else if (Number.isFinite(v)) setEnd(v); else endIn.value = state.end == null ? '' : exact(state.end);
  });
  const btn = (label, fn, extra = {}) => h('button.btn.small', { type: 'button', onclick: fn, ...extra }, label);
  const step = d => { media.pause(); seek(media.currentTime + d); };

  // keys: space play, ← → one frame (Shift: one second), I start here, O end here
  const keys = e => {
    if (!alive() || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target !== scrub) return;
    const k = e.key;
    if (k === ' ') { if (e.target.tagName === 'BUTTON') return; e.preventDefault(); toggle(); } // Space on a button presses it
    else if (k === 'ArrowLeft' || k === 'ArrowRight') { e.preventDefault(); step((k === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : STEP)); }
    else if (k === 'i' || k === 'I') setStart(media.currentTime);
    else if (k === 'o' || k === 'O') setEnd(media.currentTime);
  };
  document.addEventListener('keydown', keys);
  onGone(() => document.removeEventListener('keydown', keys));

  const syncWarn = () => {
    if (!media.hidden) {
      warn.hidden = mode.value !== 'copy';
      warn.textContent = t('화질 그대로 자르면 시작 바로 앞 키프레임부터의 몇 초가 파일 안에 숨어 남아요. 보이면 안 되는 장면을 잘라 낼 때는 "다시 압축"을 고르세요.');
    }
  };
  mode.addEventListener('change', syncWarn);

  const apply = h('button.btn.primary', { type: 'button', onclick: async () => {
    const s = parseClock(startIn.value), e = parseClock(endIn.value);
    if (!Number.isFinite(s) || (e !== null && !Number.isFinite(e))) { warn.hidden = false; warn.textContent = t('시작과 끝은 1:30 이나 90 처럼 적어 주세요.'); return; }
    if (e !== null && e <= s) { warn.hidden = false; warn.textContent = t('끝이 시작보다 뒤여야 해요.'); return; }
    if (ctx.running?.()) { warn.hidden = false; warn.textContent = t('다른 작업이 아직 돌고 있어요.'); return; } // keep the marks
    const params = { start: startIn.value.trim() || '0', end: endIn.value.trim(), mode: mode.value };
    close();
    await ctx.runOp(params, [it]);
  } }, t('자르기'));

  body.append(h('div.trimmer',
    media,
    h('div.tr-bar', play, now),
    scrub,
    h('div.tr-steps',
      btn('-1초', () => step(-1)), btn('‹ 1프레임', () => step(-STEP), { 'aria-label': t('한 프레임 뒤로') }),
      btn('1프레임 ›', () => step(STEP), { 'aria-label': t('한 프레임 앞으로') }), btn('+1초', () => step(1))),
    h('div.tr-marks',
      btn('여기를 시작으로', () => setStart(media.currentTime)),
      btn('여기를 끝으로', () => setEnd(media.currentTime)),
      btn('고른 구간 재생', () => { seek(state.start); state.stopAt = state.end ?? state.dur; media.play().catch(() => {}); })),
    h('div.tr-fields',
      h('label.field', { for: 'tr-start' }, h('span', t('시작')), startIn),
      h('label.field', { for: 'tr-end' }, h('span', t('끝')), endIn),
      h('label.field', { for: 'tr-mode' }, h('span', t('방식')), mode)),
    info, warn,
    h('p.tr-keys', t('단축키: 스페이스 재생, ← → 한 프레임 (Shift: 1초), I 시작, O 끝')),
    h('div.row-end', h('button.btn.ghost', { type: 'button', onclick: close }, t('닫기')), apply)));
  syncWarn();
  paint();
}
