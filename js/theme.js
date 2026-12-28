// Theme palette: 나무 (default, follows the system's dark mode), 대리석, 흑백, 밤.
// index.html sets data-theme / data-mode before the first paint; this module runs the menu and keeps the
// wood theme in step with the system setting.
const THEMES = ['wood', 'marble', 'mono', 'night'];
const BAR = { wood: ['#f4f1ea', '#1b1a18'], marble: ['#f8f8f6', '#f8f8f6'], mono: ['#fbfbfb', '#fbfbfb'], night: ['#16171a', '#16171a'] };
const KEY = 'filebox-theme';
const sys = matchMedia('(prefers-color-scheme: dark)');

export const getTheme = () => document.documentElement.dataset.theme || 'wood';

export function applyTheme(t) {
  if (!THEMES.includes(t)) t = 'wood';
  const dark = t === 'night' || (t === 'wood' && sys.matches);
  const r = document.documentElement;
  r.dataset.theme = t;
  r.dataset.mode = dark ? 'dark' : 'light';
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = BAR[t][dark ? 1 : 0];
  for (const b of document.querySelectorAll('[data-theme-pick]')) b.setAttribute('aria-checked', String(b.dataset.themePick === t));
}

export function setTheme(t) {
  applyTheme(t);
  try { localStorage.setItem(KEY, getTheme()); } catch { /* private mode: this visit only */ }
}

export function initThemeMenu() {
  const btn = document.getElementById('themeBtn'), menu = document.getElementById('themeMenu');
  if (!btn || !menu) return;
  applyTheme(getTheme());
  sys.addEventListener('change', () => applyTheme(getTheme()));
  const items = () => [...menu.querySelectorAll('[data-theme-pick]')];
  const open = () => {
    menu.hidden = false; btn.setAttribute('aria-expanded', 'true');
    (items().find(b => b.getAttribute('aria-checked') === 'true') || items()[0]).focus();
  };
  const close = (focusBtn = true) => {
    if (menu.hidden) return;
    menu.hidden = true; btn.setAttribute('aria-expanded', 'false');
    if (focusBtn) btn.focus();
  };
  btn.addEventListener('click', () => (menu.hidden ? open() : close()));
  menu.addEventListener('click', e => {
    const b = e.target.closest('[data-theme-pick]');
    if (b) { setTheme(b.dataset.themePick); close(); }
  });
  menu.addEventListener('keydown', e => {
    const list = items(), i = list.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length].focus();
    } else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); list[e.key === 'Home' ? 0 : list.length - 1].focus(); }
    else if (e.key === 'Tab') close(false);
  });
  document.addEventListener('pointerdown', e => { if (!menu.hidden && !menu.contains(e.target) && !btn.contains(e.target)) close(false); });
}
