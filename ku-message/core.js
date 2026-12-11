'use strict';
/* KU Message — мессенджер Kozybayev University (отдельное приложение под /ku-message/ на сервере портала).
 * core.js — состояние, API, вход, оформление, файлы, уведомления; views.js — экраны.
 *
 * Вход: портал передаёт одноразовый код в адресе после # (#code=…), он обменивается на свой сеанс
 * (/api/message/redeem) — пароль заново не нужен. Вместе с кодом приходят оформление и язык портала
 * (theme, mode, lang) и адрес возврата (back). API — /api/message/*, /api/files, /api/settings, /api/inbox.
 */
const app = document.getElementById('app');
const M = { token: null, user: null, srv: null, tab: 'chats', ch: null, list: null, clubs: null, q: '' };
const PORTAL_URL = /\.github\.io$/i.test(location.hostname)
  ? location.origin + '/ku-portal/'
  : location.origin + (window.KU_BASE_PATH || '') + '/'; // если портал не передал адрес возврата — на этот экземпляр приложения

/* ------------------------------ Иконки ------------------------------ */
const I = {
  /* логотип KU Message — две реплики диалога (как «шапочка» у онлайн-экзамена) */
  logo: '<path d="M3.5 6.2a2.2 2.2 0 0 1 2.2-2.2h8.6a2.2 2.2 0 0 1 2.2 2.2v5.1a2.2 2.2 0 0 1-2.2 2.2H9.2L5.8 16.3v-2.8h-.1a2.2 2.2 0 0 1-2.2-2.2z"/><path d="M19.6 9.4h.2a2 2 0 0 1 2 2v4.6a2 2 0 0 1-2 2h-.3v2.6l-3.1-2.6h-4.3a2 2 0 0 1-1.9-1.4"/><path d="M7.2 8.6h5.6"/>',
  user: '<circle cx="12" cy="8.3" r="3.8"/><path d="M5.6 20a6.4 6.4 0 0 1 12.8 0"/>',
  palette: '<path d="M12 3.5a8.5 8.5 0 0 0 0 17c1.2 0 1.8-.8 1.8-1.7 0-1.3-1-1.6-1-2.8 0-1 .8-1.6 1.8-1.6h2c2.2 0 3.9-1.7 3.9-3.9 0-3.9-3.8-7-8.5-7z"/><circle cx="7.6" cy="11.3" r="1.1"/><circle cx="10.4" cy="7.6" r="1.1"/><circle cx="15" cy="7.9" r="1.1"/>',
  bell: '<path d="M6.2 10.2a5.8 5.8 0 1 1 11.6 0c0 2.9.7 4.5 1.4 5.3.4.4.1 1.1-.5 1.1H5.3c-.6 0-.9-.7-.5-1.1.7-.8 1.4-2.4 1.4-5.3z"/><path d="M10.4 19.7a1.9 1.9 0 0 0 3.2 0"/>',
  globe: '<circle cx="12" cy="12" r="8.6"/><path d="M3.4 12h17.2M12 3.4c2.3 2.4 3.4 5.3 3.4 8.6s-1.1 6.2-3.4 8.6c-2.3-2.4-3.4-5.3-3.4-8.6s1.1-6.2 3.4-8.6z"/>',
  sun: '<circle cx="12" cy="12" r="3.8"/><path d="M12 2.8v2M12 19.2v2M2.8 12h2M19.2 12h2M5.5 5.5l1.4 1.4M17.1 17.1l1.4 1.4M5.5 18.5l1.4-1.4M17.1 6.9l1.4-1.4"/>',
  moon: '<path d="M19.5 14.6A7.6 7.6 0 0 1 9.4 4.5a7.6 7.6 0 1 0 10.1 10.1z"/>',
  device: '<rect x="3.5" y="4.5" width="17" height="11.5" rx="2"/><path d="M8.5 20h7M12 16v4"/>',
  book: '<path d="M12 6.6C10.5 5.1 8.6 4.3 6.2 4.3c-1.1 0-2 .2-2.7.5v13.4c.8-.3 1.7-.5 2.7-.5 2.4 0 4.3.9 5.8 2.4 1.5-1.5 3.4-2.4 5.8-2.4 1 0 1.9.2 2.7.5V4.8c-.8-.3-1.7-.5-2.7-.5-2.4 0-4.3.9-5.8 2.4z"/><path d="M12 6.6v13.5"/>',
  chat: '<path d="M4.5 6.5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H10l-4.5 3.5v-3.5h-1z"/>',
  users: '<circle cx="9" cy="8.4" r="3.3"/><path d="M3.4 19.5a5.6 5.6 0 0 1 11.2 0"/><path d="M15.6 5.4a3.2 3.2 0 0 1 0 6.1M17.4 14.3a5.5 5.5 0 0 1 3.2 5.2"/>',
  gear: '<circle cx="12" cy="12" r="3.1"/><path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.4 7.4 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.4 7.4 0 0 0 2.6-1.5l2.4 1 2-3.4z"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  back: '<path d="M14.5 5.5 8 12l6.5 6.5"/>',
  home: '<path d="M4 11.3 12 4.4l8 6.9"/><path d="M6.6 9.9v9.6h10.8V9.9"/>',
  send: '<path d="M20.5 3.5 10.3 13.7M20.5 3.5 14 20.5l-3.7-6.8L3.5 10z"/>',
  clip: '<path d="M20 11.5 12.3 19.2a5 5 0 0 1-7.1-7.1l8.1-8.1a3.4 3.4 0 0 1 4.8 4.8l-8 8a1.7 1.7 0 0 1-2.4-2.4l7.3-7.3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  checks: '<path d="m2.5 12.5 4.5 4.5L16.5 7.5"/><path d="m11 16.5.5.5L21 7.5"/>',
  edit: '<path d="M4.5 19.5h4l10-10-4-4-10 10z"/><path d="m13 7 4 4"/>',
  trash: '<path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.9 12.2c.1.8.7 1.3 1.5 1.3h6.2c.8 0 1.4-.5 1.5-1.3L17.5 7"/>',
  clock: '<circle cx="12" cy="12" r="8.4"/><path d="M12 7.6V12l3.1 1.9"/>',
  file: '<path d="M7 3.5h7l4.5 4.5v12.5H7z"/><path d="M14 3.5V8h4.5"/>',
  quote: '<path d="M5 18h4.5v-5H6.5c0-2.5 1-4 3-4.5V6C6.5 6.5 5 9 5 13zM14 18h4.5v-5h-3c0-2.5 1-4 3-4.5V6c-3 .5-4.5 3-4.5 7z"/>',
  flag: '<path d="M5.5 20.5v-16"/><path d="M5.5 4.8h11.2l-2.2 4.1 2.2 4.1H5.5"/>',
  ball: '<circle cx="12" cy="12" r="8.5"/><path d="m12 7.6 3.6 2.6-1.4 4.2H9.8l-1.4-4.2z"/><path d="M12 3.5v4.1M15.6 10.2l4.1-1.1M14.2 14.4l2.4 3.5M9.8 14.4l-2.4 3.5M8.4 10.2 4.3 9.1"/>',
  hoop: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5v17"/><path d="M6 6a8.5 8.5 0 0 1 0 12M18 6a8.5 8.5 0 0 0 0 12"/>',
  heart: '<path d="M12 19.5s-7.5-4.4-7.5-10a4.2 4.2 0 0 1 7.5-2.6 4.2 4.2 0 0 1 7.5 2.6c0 5.6-7.5 10-7.5 10z"/>',
  crown: '<path d="m4 8 4 4 4-6.5 4 6.5 4-4-1.6 10H5.6z"/><path d="M5.6 20h12.8"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M8 3.3v3.4M16 3.3v3.4M3.5 10.2h17"/>',
  clipboard: '<path d="M5.5 4.7h13a1.5 1.5 0 0 1 1.5 1.5v13.3a1.5 1.5 0 0 1-1.5 1.5h-13a1.5 1.5 0 0 1-1.5-1.5V6.2a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M9 3h6v3.4H9z"/><path d="M8.7 13.4l2.2 2.2 4.4-4.6"/>',
  star: '<path d="M12 3.5l2.6 5.4 6 .8-4.3 4.2 1 6-5.3-2.8-5.3 2.8 1-6-4.3-4.2 6-.8z"/>',
  building: '<path d="M5 20.5V5a1.5 1.5 0 0 1 1.5-1.5h11A1.5 1.5 0 0 1 19 5v15.5M3.5 20.5h17M9 8h1.5M13.5 8H15M9 12h1.5M13.5 12H15M10.5 20.5v-4h3v4"/>',
  pin: '<path d="M9 4h6l-1 6 3.5 3.5h-11L10 10z"/><path d="M12 13.5V20"/>',
  info: '<circle cx="12" cy="12" r="8.6"/><path d="M12 11v5"/><path d="M12 8v.01"/>',
  megaphone: '<path d="M4 10v4a1 1 0 0 0 1 1h2l5 4V5L7 9H5a1 1 0 0 0-1 1z"/><path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12"/>',
  logout: '<path d="M14.5 4.5h3a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3"/><path d="M10 16.5 5.5 12 10 7.5M5.5 12h10"/>',
  chev: '<path d="M9.5 5.5 16 12l-6.5 6.5"/>',
  shield: '<path d="M12 3.5 5 6.3v5.2c0 4.3 3 7.6 7 9 4-1.4 7-4.7 7-9V6.3z"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.2"/><path d="M8.3 10.5V7.8a3.7 3.7 0 0 1 7.4 0v2.7"/>',
  unlock: '<rect x="5" y="10.5" width="14" height="10" rx="2.2"/><path d="M8.3 10.5V7.8a3.7 3.7 0 0 1 7.1-1.4"/>',
  video: '<rect x="3" y="6.2" width="13.5" height="11.6" rx="2.2"/><path d="m16.5 10.2 4.5-2.7v9l-4.5-2.7z"/>',
  videoOff: '<path d="M10.5 6.2H14.3a2.2 2.2 0 0 1 2.2 2.2v3.3M16.5 10.2l4.5-2.7v9l-3.6-2.2M15.8 17.8H5.2A2.2 2.2 0 0 1 3 15.6V8.4c0-.9.5-1.6 1.2-2M3 3l18 18"/>',
  mic: '<rect x="9" y="3.5" width="6" height="10.5" rx="3"/><path d="M5.5 11.2a6.5 6.5 0 0 0 13 0M12 17.7V21M8.8 21h6.4"/>',
  micOff: '<path d="M9 9.2V6.5a3 3 0 0 1 5.9-.8M15 11v.2M18.3 12.6a6.5 6.5 0 0 1-1.3 2.8M14.8 17a6.5 6.5 0 0 1-9.3-5.8M12 17.7V21M8.8 21h6.4M3 3l18 18"/>',
  screen: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20.5h7M12 16.5v4M9.5 10.5 12 8l2.5 2.5M12 8v5.5"/>',
  screenOff: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20.5h7M12 16.5v4M9.5 8.5l5 5M14.5 8.5l-5 5"/>',
  hand: '<path d="M18 11.5V6.8a1.3 1.3 0 0 0-2.6 0V11M15.4 10.5V5.2a1.3 1.3 0 0 0-2.6 0v5.3M12.8 10.5V5.8a1.3 1.3 0 0 0-2.6 0v5.7M10.2 11.5V8a1.3 1.3 0 0 0-2.6 0v6.2c0 3.3 2.5 5.8 5.6 5.8h.4c2.8 0 4.8-2.2 4.8-5.1v-3.4a1.3 1.3 0 0 0-2.4-.7"/>',
  phoneOff: '<path d="M3.5 14.5c4.8-3.8 12.2-3.8 17 0l-1.9 3.1a1.5 1.5 0 0 1-2 .5l-2.4-1.2a1.5 1.5 0 0 1-.8-1.3v-1.2a11 11 0 0 0-2.8 0v1.2a1.5 1.5 0 0 1-.8 1.3l-2.4 1.2a1.5 1.5 0 0 1-2-.5z"/>',
  expand: '<path d="M4.5 9.5V4.5h5M19.5 9.5V4.5h-5M4.5 14.5v5h5M19.5 14.5v5h-5"/>',
  headphones: '<path d="M4 13v-1a8 8 0 1 1 16 0v1"/><rect x="3.5" y="13" width="3.5" height="6.5" rx="1.5"/><rect x="17" y="13" width="3.5" height="6.5" rx="1.5"/>',
  smile: '<circle cx="12" cy="12" r="8.5"/><path d="M8.7 14.3a3.7 3.7 0 0 0 6.6 0"/><circle cx="9.2" cy="10" r=".9" fill="currentColor"/><circle cx="14.8" cy="10" r=".9" fill="currentColor"/>',
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  minimize: '<path d="M14 10h5.5V4.5M19.5 4.5 13.5 10.5M10 14H4.5v5.5M4.5 19.5l6-6"/>',
  sliders: '<path d="M4 7h16M4 17h16M9 4.5v5M15 14.5v5"/>',
  more: '<circle cx="6" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.7" fill="currentColor" stroke="none"/>',
  moreV: '<circle cx="12" cy="5.5" r="1.75" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.75" fill="currentColor" stroke="none"/><circle cx="12" cy="18.5" r="1.75" fill="currentColor" stroke="none"/>',
  flipCam: '<path d="M4 9a7 7 0 0 1 12.6-3.2L19 8M20 4v4h-4"/><path d="M20 15a7 7 0 0 1-12.6 3.2L5 16M4 20v-4h4"/>',
  rec: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.6" fill="currentColor" stroke="none"/>',
  play: '<polygon points="8 5.5 19 12 8 18.5" fill="currentColor" stroke="none"/>',
  download: '<path d="M12 4.5v10.5M7.5 11.5 12 16l4.5-4.5M5 19.5h14"/>',
  userMinus: '<circle cx="9.5" cy="8.3" r="3.6"/><path d="M3.5 19.5a6 6 0 0 1 12 0"/><path d="M15.5 11h5"/>',
  ban: '<circle cx="12" cy="12" r="8.5"/><path d="m6.2 6.2 11.6 11.6"/>',
};
function svg(name) { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${I[name] || ''}</svg>`; }

/* ------------------------------ Хелперы ------------------------------ */
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const isoOf = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const todayIso = () => isoOf(Date.now());
const LOC = () => ({ en: 'en-GB', kk: 'kk-KZ' }[getLang()] || 'ru-RU');
const timeOf = (ts) => new Date(ts).toLocaleTimeString(LOC(), { hour: '2-digit', minute: '2-digit' });
const whenShort = (ts) => (!ts ? '' : isoOf(ts) === todayIso() ? timeOf(ts) : fmtDay(isoOf(ts)));
const fmtSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' ' + t('МБ') : Math.max(1, Math.round(n / 1024)) + ' ' + t('КБ'));
const daysLeft = (iso) => Math.round((new Date(iso + 'T00:00') - new Date(todayIso() + 'T00:00')) / 864e5);
/* Цвет аватара по id — как в Telegram: у каждого собеседника свой */
function hue(s) { let h = 0; for (const ch of String(s || '')) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; }
const CLUB_ICON = { ball: 'ball', hoop: 'hoop', heart: 'heart', msg: 'chat', crown: 'crown' };
const clubIco = (c, cls) => `<span class="cl-ico ${cls || ''}" style="--h:${hue(c.id)}">${svg(CLUB_ICON[c.icon] || 'flag')}</span>`;
function initials(fio) { const w = String(fio || '?').trim().split(/\s+/); return esc(((w[1] || '')[0] || '') + ((w[0] || '?')[0])).toUpperCase(); }
/* Только **жирный** и ссылки; всё остальное — экранированный текст */
function md(s) {
  return esc(s).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
}
function toast(text, isErr) {
  const el = document.createElement('div');
  el.className = 'toast' + (isErr ? ' err' : '');
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}
function modal(title, bodyHTML, onMount) {
  const ov = document.createElement('div');
  ov.className = 'ov';
  ov.innerHTML = `<div class="dlg" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="dlg-h"><b>${esc(title)}</b><button class="ib" data-x aria-label="${t('Закрыть')}">${svg('x')}</button></div>
    <div class="dlg-b">${bodyHTML}</div></div>`;
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  ov.addEventListener('click', (e) => { if (e.target === ov || e.target.closest('[data-x]')) close(); });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(ov);
  const f = ov.querySelector('input:not([type=checkbox]), textarea'); if (f) setTimeout(() => f.focus(), 50);
  if (onMount) onMount(ov.querySelector('.dlg-b'), close);
  return close;
}
async function api(path, o) {
  o = o || {};
  o.headers = Object.assign({ 'Content-Type': 'application/json' }, M.token ? { Authorization: 'Bearer ' + M.token } : {});
  if (o.body && typeof o.body !== 'string') o.body = JSON.stringify(o.body);
  const r = await fetch((window.KU_BASE_PATH || '') + '/api' + path, o);
  if (r.status === 401 && M.token && path !== '/message/redeem') { signOut(true); throw new Error(t('Сессия истекла')); }
  const j = await r.json().catch(() => ({ error: 'Ошибка сервера' }));
  if (!r.ok) throw new Error(tv(j.error || 'Ошибка сервера'));
  return j;
}

/* ------------------------------ Оформление ------------------------------
   По умолчанию — как в KU Portal (тема и цвет приходят при переходе); в настройках KU Message можно выбрать свои тему,
   акцентный цвет и стиль — они применяются ко всему KU Message, включая чаты, предметы и конференции. */
const PALETTES = {
  ku: '#05a4ba',
  arizona: '#006FBF',
  blue: '#2563eb',
  emerald: '#1f9d6b',
  violet: '#6d4bd8',
  amber: '#d97706',
  coral: '#e0603f',
  graphite: '#3f4a56',
  pink: '#d63384'
};
const PREF_DEFAULTS = {
  followPortal: true,
  mode: 'light',       // 'light' | 'dark' | 'midnight' | 'amoled' | 'system'
  palette: 'auto',
  enterSend: true,
  previews: true,
  sound: true,
  push: true
};
const prefsKey = () => 'kum_prefs:' + (M.user ? M.user.id : 'guest');
function getPrefs() { try { return Object.assign({}, PREF_DEFAULTS, JSON.parse(localStorage.getItem(prefsKey()) || '{}')); } catch { return Object.assign({}, PREF_DEFAULTS); } }
function setPref(k, v) { const p = getPrefs(); p[k] = v; try { localStorage.setItem(prefsKey(), JSON.stringify(p)); } catch { } applyTheme(); }
let portalLook = null;
try { portalLook = JSON.parse(sessionStorage.getItem('kum_look') || 'null'); } catch { }
function applyTheme() {
  const p = getPrefs(), look = p.followPortal && portalLook ? portalLook : null;
  const program = M.user && M.user.program === 'arizona' ? 'arizona' : 'ku';
  const own = PALETTES[p.palette] ? p.palette : program; // «Авто» — цвет программы пользователя
  const palette = look ? (PALETTES[look.palette] ? look.palette : program) : own;
  const mode = look ? look.mode : p.mode;
  const isCustomDark = mode === 'midnight' || mode === 'amoled';
  const dark = isCustomDark || mode === 'dark' || (mode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  const r = document.documentElement;
  if (palette !== 'ku') r.dataset.palette = palette; else delete r.dataset.palette;
  if (dark) r.dataset.mode = 'dark'; else delete r.dataset.mode;
  if (isCustomDark) r.dataset.surface = mode; else delete r.dataset.surface;
  delete r.dataset.radius;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = mode === 'amoled' ? '#000000' : mode === 'midnight' ? '#0d1526' : (dark ? '#16191d' : '#ffffff');
  try { localStorage.setItem('kum_theme', JSON.stringify({ palette, dark, surface: isCustomDark ? mode : '' })); } catch { }
  if (window.KUConf && typeof window.KUConf.syncAppearance === 'function') window.KUConf.syncAppearance();
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

/* ------------------------------ Файлы ------------------------------ */
const FILE_LIMIT = 10 * 1024 * 1024;
// только документы и фото — без архивов и программ (ревью п.12; сервер проверяет ещё и содержимое — server/files.js)
const FILE_ACCEPT = '.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.txt,.rtf,.odt,.odp,.ods,.csv,.png,.jpg,.jpeg,.gif,.webp';
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
const isImageName = (name) => IMAGE_EXT.includes((String(name).split('.').pop() || '').toLowerCase());
function pickFile() {
  return new Promise((resolve) => { const i = document.createElement('input'); i.type = 'file'; i.accept = FILE_ACCEPT; i.onchange = () => resolve(i.files[0] || null); i.click(); });
}
async function uploadFile(file) {
  if (file.size > FILE_LIMIT) throw new Error(t('Файл больше 10 МБ'));
  const data = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(new Error(t('Не удалось прочитать файл')));
    fr.readAsDataURL(file);
  });
  return api('/files', { method: 'POST', body: { name: file.name, data } });
}
async function downloadFile(id, name) {
  try {
    const r = await fetch((window.KU_BASE_PATH || '') + '/api/files/' + id, { headers: { Authorization: 'Bearer ' + M.token } });
    if (!r.ok) throw new Error(t('Файл не найден'));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await r.blob()); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } catch (e) { toast(e.message, true); }
}
/* Вложение: фото показывается картинкой прямо в сообщении (ревью п.11), остальное — карточкой файла */
const IMG_CACHE = new Map(); // id → Promise<objectURL>
const IMG_URLS = new Map();  // id → objectURL (синхронно, чтобы фото не мигали при обновлении списка)
function fileCard(f) {
  if (isImageName(f.name)) {
    const cached = IMG_URLS.get(f.id);
    return cached
      ? `<button class="file-img" type="button" data-file="${esc(f.id)}" data-name="${esc(f.name)}" data-img title="${esc(f.name)}"><img alt="${esc(f.name)}" src="${esc(cached)}"></button>`
      : `<button class="file-img" type="button" data-file="${esc(f.id)}" data-name="${esc(f.name)}" data-img title="${esc(f.name)}"><img alt="${esc(f.name)}" hidden><span class="file-img-ph">${svg('file')}</span></button>`;
  }
  const ext = (f.name.split('.').pop() || '').toLowerCase().slice(0, 4);
  return `<button class="file" type="button" data-file="${esc(f.id)}" data-name="${esc(f.name)}"><span class="file-ic">${esc(ext)}</span><span class="file-t"><b>${esc(f.name)}</b><small>${fmtSize(f.size)}</small></span></button>`;
}
/* Фото загружаются с сеансом (Authorization) и кешируются как blob: на время открытой вкладки */
const VIDEO_EXT = ['mp4', 'webm', 'mov', 'ogg'];
const isVideoName = (name) => VIDEO_EXT.includes((String(name).split('.').pop() || '').toLowerCase());
function imageUrl(id) {
  if (!IMG_CACHE.has(id)) {
    IMG_CACHE.set(id, fetch((window.KU_BASE_PATH || '') + '/api/files/' + id + '?inline=1', { headers: { Authorization: 'Bearer ' + M.token } })
      .then((r) => { if (!r.ok) throw new Error(t('Файл не найден')); return r.blob(); })
      .then((b) => { const u = URL.createObjectURL(b); IMG_URLS.set(id, u); return u; })
      .catch((e) => { IMG_CACHE.delete(id); throw e; }));
  }
  return IMG_CACHE.get(id);
}
/* Полноэкранный просмотрщик фото/видео в стиле Telegram / WhatsApp:
   - кнопка скачивания в левом верхнем углу;
   - листание предыдущих и следующих фото снизу (миниатюры + стрелки), с клавиатуры (←/→/Esc) и свайпом на телефоне. */
function openMediaLightbox(items, startIdx) {
  const list = Array.isArray(items) && items.length ? items : [];
  if (!list.length) return;
  const prevOv = document.getElementById('kmMediaViewer');
  if (prevOv) prevOv.remove();

  let cur = Math.max(0, Math.min(list.length - 1, Number(startIdx) || 0));
  let reqSeq = 0;

  const ov = document.createElement('div');
  ov.id = 'kmMediaViewer';
  ov.className = 'mv-ov';
  ov.setAttribute('role', 'dialog');
  ov.setAttribute('aria-modal', 'true');
  ov.setAttribute('aria-label', t('Просмотр медиа'));
  ov.innerHTML = `
    <header class="mv-top">
      <div class="mv-top-l">
        <button type="button" class="mv-btn mv-dl" id="mvDownloadBtn" title="${t('Скачать')}">
          ${svg('download')}<span>${t('Скачать')}</span>
        </button>
      </div>
      <div class="mv-meta">
        <b id="mvTitle"></b>
        <small id="mvCounter"></small>
      </div>
      <div class="mv-top-r">
        <button type="button" class="mv-btn mv-close" id="mvCloseBtn" aria-label="${t('Закрыть')}">${svg('x')}</button>
      </div>
    </header>
    <div class="mv-stage" id="mvStage">
      <div class="mv-media-box" id="mvMediaBox">
        <img id="mvImg" class="mv-media" alt="" hidden>
        <video id="mvVid" class="mv-media" controls playsinline hidden></video>
        <div id="mvLoad" class="mv-load" hidden>${t('Загрузка…')}</div>
      </div>
    </div>
    ${list.length > 1 ? `
      <footer class="mv-bottom">
        <button type="button" class="mv-nav-btn" id="mvPrevBtn" aria-label="${t('Предыдущее фото')}" title="${t('Предыдущее фото')}">${svg('back')}</button>
        <div class="mv-thumbs" id="mvThumbs">
          ${list.map((it, i) => {
            const cached = IMG_URLS.get(it.id);
            const isVid = it.kind === 'video' || isVideoName(it.name);
            return `<button type="button" class="mv-thumb ${i === cur ? 'on' : ''}" data-mv-idx="${i}" title="${esc(it.name)}">
              ${isVid
                ? `<span class="mv-thumb-vid">${svg('play')}</span>`
                : (cached ? `<img src="${esc(cached)}" alt="">` : `<span class="mv-thumb-ph">${svg('file')}</span>`)}
            </button>`;
          }).join('')}
        </div>
        <button type="button" class="mv-nav-btn" id="mvNextBtn" aria-label="${t('Следующее фото')}" title="${t('Следующее фото')}">${svg('chev')}</button>
      </footer>
    ` : ''}
  `;

  const imgEl = ov.querySelector('#mvImg');
  const vidEl = ov.querySelector('#mvVid');
  const loadEl = ov.querySelector('#mvLoad');
  const titleEl = ov.querySelector('#mvTitle');
  const counterEl = ov.querySelector('#mvCounter');
  const dlBtn = ov.querySelector('#mvDownloadBtn');
  const closeBtn = ov.querySelector('#mvCloseBtn');
  const prevBtn = ov.querySelector('#mvPrevBtn');
  const nextBtn = ov.querySelector('#mvNextBtn');
  const thumbsBox = ov.querySelector('#mvThumbs');
  const stageEl = ov.querySelector('#mvStage');

  const close = () => {
    try { if (vidEl) { vidEl.pause(); vidEl.src = ''; } } catch {}
    document.removeEventListener('keydown', onKey);
    ov.remove();
  };

  function hydrateThumb(idx) {
    const it = list[idx];
    if (!it || it.kind === 'video' || isVideoName(it.name) || !thumbsBox) return;
    if (IMG_URLS.has(it.id)) return;
    imageUrl(it.id).then((src) => {
      if (!ov.isConnected) return;
      const btn = thumbsBox.querySelector(`[data-mv-idx="${idx}"]`);
      if (btn && !btn.querySelector('img')) {
        btn.innerHTML = `<img src="${esc(src)}" alt="">`;
      }
    }).catch(() => {});
  }

  function paintIndex(nextIdx) {
    cur = Math.max(0, Math.min(list.length - 1, nextIdx));
    const item = list[cur];
    const seq = ++reqSeq;
    const isVid = item.kind === 'video' || isVideoName(item.name);

    if (titleEl) titleEl.textContent = item.name || '';
    if (counterEl) counterEl.textContent = list.length > 1 ? `${cur + 1} / ${list.length}` : '';
    if (dlBtn) {
      dlBtn.onclick = () => {
        if (item.url) {
          const a = document.createElement('a');
          a.href = item.url;
          a.download = item.name || 'media';
          document.body.appendChild(a);
          a.click();
          a.remove();
        } else {
          downloadFile(item.id, item.name);
        }
      };
    }

    const atStart = cur <= 0;
    const atEnd = cur >= list.length - 1;
    if (prevBtn) prevBtn.disabled = atStart;
    if (nextBtn) nextBtn.disabled = atEnd;

    if (thumbsBox) {
      thumbsBox.querySelectorAll('[data-mv-idx]').forEach((b) => {
        const on = Number(b.dataset.mvIdx) === cur;
        b.classList.toggle('on', on);
        if (on && typeof b.scrollIntoView === 'function') {
          try { b.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch {}
        }
      });
    }

    try { if (vidEl) { vidEl.pause(); vidEl.hidden = true; vidEl.src = ''; } } catch {}
    if (imgEl) imgEl.hidden = true;
    if (loadEl) loadEl.hidden = false;

    const srcPromise = item.url ? Promise.resolve(item.url) : imageUrl(item.id);
    srcPromise.then((src) => {
      if (seq !== reqSeq || !ov.isConnected) return;
      if (loadEl) loadEl.hidden = true;
      if (isVid && vidEl) {
        vidEl.src = src;
        vidEl.hidden = false;
      } else if (imgEl) {
        imgEl.src = src;
        imgEl.alt = item.name || '';
        imgEl.hidden = false;
      }
      if (thumbsBox) {
        const btn = thumbsBox.querySelector(`[data-mv-idx="${cur}"]`);
        if (btn && !isVid && !btn.querySelector('img')) btn.innerHTML = `<img src="${esc(src)}" alt="">`;
      }
    }).catch((e) => {
      if (seq !== reqSeq || !ov.isConnected) return;
      if (loadEl) loadEl.textContent = (e && e.message) || t('Файл не найден');
    });

    // Подгружаем соседние миниатюры и фото заранее для мгновенного перелистывания
    for (let d = -2; d <= 2; d++) {
      if (d !== 0 && cur + d >= 0 && cur + d < list.length) hydrateThumb(cur + d);
    }
  }

  const step = (delta) => {
    const next = cur + delta;
    if (next >= 0 && next < list.length) paintIndex(next);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
  };

  if (closeBtn) closeBtn.onclick = close;
  if (prevBtn) prevBtn.onclick = () => step(-1);
  if (nextBtn) nextBtn.onclick = () => step(1);
  if (thumbsBox) {
    thumbsBox.querySelectorAll('[data-mv-idx]').forEach((b) => {
      b.onclick = () => paintIndex(Number(b.dataset.mvIdx) || 0);
    });
  }
  if (stageEl) {
    stageEl.addEventListener('click', (e) => {
      if (e.target === stageEl || e.target.id === 'mvMediaBox') close();
    });
    let sx = 0, sy = 0;
    stageEl.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
    }, { passive: true });
    stageEl.addEventListener('touchend', (e) => {
      if (!sx || !e.changedTouches || !e.changedTouches.length) return;
      const dx = e.changedTouches[0].clientX - sx;
      const dy = e.changedTouches[0].clientY - sy;
      sx = 0; sy = 0;
      if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.25) step(dx < 0 ? 1 : -1);
    }, { passive: true });
  }

  document.addEventListener('keydown', onKey);
  document.body.appendChild(ov);
  paintIndex(cur);
  // Подгружаем миниатюры в нижней ленте постепенно
  if (list.length > 1) {
    list.forEach((_, i) => { if (i !== cur) hydrateThumb(i); });
  }
}

function showImage(id, name, gallery, idx) {
  if (Array.isArray(gallery) && gallery.length) {
    openMediaLightbox(gallery, typeof idx === 'number' ? idx : Math.max(0, gallery.findIndex((x) => x.id === id)));
    return;
  }
  openMediaLightbox([{ id, name, kind: isVideoName(name) ? 'video' : 'image' }], 0);
}
function bindFiles(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const mediaEls = [...root.querySelectorAll('[data-file][data-img], [data-file][data-vid]')];
  const gallery = mediaEls.map((el) => ({
    id: el.dataset.file,
    name: el.dataset.name,
    kind: 'vid' in el.dataset ? 'video' : 'image'
  }));
  root.querySelectorAll('[data-file]').forEach((b) => {
    const isMedia = ('img' in b.dataset) || ('vid' in b.dataset);
    if (!isMedia) { b.onclick = () => downloadFile(b.dataset.file, b.dataset.name); return; }
    const idx = mediaEls.indexOf(b);
    b.onclick = () => openMediaLightbox(gallery, idx >= 0 ? idx : 0);
    if (!('img' in b.dataset) || IMG_URLS.has(b.dataset.file)) return;
    imageUrl(b.dataset.file).then((src) => {
      const img = b.querySelector('img'), ph = b.querySelector('.file-img-ph');
      if (img) { img.src = src; img.hidden = false; }
      if (ph) ph.remove();
    }, () => { b.classList.add('broken'); });
  });
}

/* ------------------------------ Уведомления ------------------------------
   Источник — /api/inbox портала и SSE /api/message/events: личные сообщения, лекции, практики, задания, конференции,
   а также события других порталов (начало экзамена, оценки, расписание, общежитие, обращения).
   Крупная карточка сверху, запоминающийся звук (в т.ч. в фоновой вкладке), системное уведомление браузера и список с очисткой. */
const NOTIF = { items: [], unread: 0, seen: null, timer: null, modalRefresh: null };
const NOTIF_LIVE_CARDS = new Set();
const DORM_STATUS_TEXT = { new: 'Принята', work: 'В работе', done: 'Выполнена', rejected: 'Отклонена' };
const HELP_STATUS_TEXT = { new: 'Принято', work: 'В работе', done: 'Решено', rejected: 'Отклонено' };
function sortNotifs(list) {
  return (Array.isArray(list) ? list : []).slice().sort((a, b) => (Number(b && b.at) || 0) - (Number(a && a.at) || 0));
}
function fmtNotifWhen(ts) {
  if (!ts) return '—';
  const d = new Date(ts), loc = { en: 'en-GB', kk: 'kk-KZ' }[getLang()] || 'ru-RU';
  return d.toLocaleString(loc, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}
function portalHashUrl(hash) {
  const base = backUrl().replace(/#.*$/, '');
  return base + (hash || '#/');
}
function notifText(n) {
  if (n.type === 'msg') return [t('Новое сообщение'), [n.from, n.text].filter(Boolean).join(': ')];
  if (n.type === 'material') return [t('Новый материал'), `${tv(n.subject)} — ${n.title}`];
  if (n.type === 'club') return [t(n.accepted ? 'Заявка принята' : 'Заявка отклонена'), n.accepted ? t('Вы в клубе «{c}» — канал и чат открыты', { c: tv(n.club) }) : tv(n.club)];
  if (n.type === 'task') return [n.moved ? t('Срок задания изменён') : t('Новое задание'), `${tv(n.subject)} — ${n.title}${n.due ? ' · ' + t('до {d}', { d: fmtDay(n.due) }) : ''}`];
  if (n.type === 'conf') {
    const subj = n.subj ? tv(n.subj) : '';
    const title = n.title || '';
    const body = subj && title && !title.toLowerCase().includes(subj.toLowerCase()) ? `${subj} — ${title}` : (title || subj);
    return [t('Конференция началась'), body];
  }
  if (n.type === 'exam') return [t('Экзамен открыт'), n.title || ''];
  if (n.type === 'grade') return [t('Новая оценка'), `${tv(n.subject)} — ${n.score}`];
  if (n.type === 'schedule') return [t('Изменение в расписании'), `${tv(n.subject)} · ${weekdayName(n.day)} ${n.start}${n.room ? ' · ' + t('ауд.') + ' ' + n.room : ''}`];
  if (n.type === 'login') return [t('Новый вход в аккаунт'), [n.device, n.ip].filter(Boolean).join(' · ')];
  if (n.type === 'help') return [t('Ответ на обращение'), [t(HELP_STATUS_TEXT[n.status] || ''), n.reply].filter(Boolean).join(' · ')];
  if (n.type === 'dorm') return [t('Обращение в общежитие'), [t(DORM_STATUS_TEXT[n.status] || ''), n.category ? tv(n.category) : '', n.reply].filter(Boolean).join(' · ')];
  return [t('Уведомление'), n.title || ''];
}
function notifTarget(n) {
  if (n.type === 'conf') return n.confId ? () => { location.hash = '#/conf/' + encodeURIComponent(n.confId); } : null;
  if (n.type === 'msg' && n.ch) return () => { location.hash = '#/d/' + encodeURIComponent(n.ch); };
  if ((n.type === 'material' || n.type === 'task') && n.ch) return () => { location.hash = '#/s/' + encodeURIComponent(n.ch); };
  if (n.type === 'club' && n.accepted && n.clubId) return () => { location.hash = '#/c/' + encodeURIComponent(n.clubId); };
  const portalMap = { exam: '#/exam', grade: '#/grades', schedule: '#/schedule', dorm: '#/dorm', help: '#/help', login: '#/profile/security', club: '#/clubs' };
  const h = portalMap[n.type];
  return h ? () => { location.href = portalHashUrl(h); } : null;
}
function notifMeta(n) {
  if (n.type === 'conf') return { icon: n.kind === 'audio_lecture' ? 'headphones' : n.kind === 'practice' ? 'users' : 'video', tone: 'live', action: t('Подключиться') };
  if (n.type === 'exam') return { icon: 'clipboard', tone: 'warn', action: t('Перейти к экзамену') };
  if (n.type === 'msg') return { icon: 'chat', tone: 'accent', action: t('Открыть') };
  if (n.type === 'material') return { icon: 'book', tone: 'accent', action: t('Открыть') };
  if (n.type === 'task') return { icon: 'clock', tone: 'warn', action: t('Открыть') };
  if (n.type === 'club') return { icon: 'flag', tone: n.accepted ? 'ok' : 'accent', action: t('Открыть') };
  if (n.type === 'grade') return { icon: 'star', tone: 'ok', action: t('Открыть') };
  if (n.type === 'schedule') return { icon: 'calendar', tone: 'warn', action: t('Открыть') };
  if (n.type === 'dorm') return { icon: 'building', tone: 'accent', action: t('Открыть') };
  if (n.type === 'help') return { icon: 'info', tone: 'accent', action: t('Открыть') };
  if (n.type === 'login') return { icon: 'shield', tone: 'warn', action: t('Открыть') };
  return { icon: 'bell', tone: 'accent', action: t('Открыть') };
}
let audioCtx = null;
function ensureAudioCtx() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === 'suspended') { try { audioCtx.resume().catch(() => { }); } catch { } }
  return audioCtx;
}
function unlockAudio() {
  const ctx = ensureAudioCtx();
  if (!ctx) return;
  if (ctx.state === 'running') {
    window.removeEventListener('pointerdown', unlockAudio);
    window.removeEventListener('keydown', unlockAudio);
    window.removeEventListener('touchstart', unlockAudio);
  }
}
window.addEventListener('pointerdown', unlockAudio, { passive: true });
window.addEventListener('keydown', unlockAudio, { passive: true });
window.addEventListener('touchstart', unlockAudio, { passive: true });

function claimChimeSlot(dedupId) {
  if (!dedupId) return true;
  try {
    const key = 'ku_last_chime';
    const prev = JSON.parse(localStorage.getItem(key) || 'null');
    const now = Date.now();
    if (prev && prev.id === dedupId && now - prev.at < 2500) return false;
    localStorage.setItem(key, JSON.stringify({ id: dedupId, at: now }));
  } catch { }
  return true;
}
function playBellNotes(ctx, notes, peakGain) {
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 3400;
  filter.Q.value = 0.7;
  const master = ctx.createGain();
  master.gain.value = peakGain;
  filter.connect(master);
  master.connect(ctx.destination);
  const now = ctx.currentTime + 0.015;
  notes.forEach(([freq, offset, dur, vol]) => {
    const t0 = now + offset;
    const o1 = ctx.createOscillator(), g1 = ctx.createGain();
    o1.type = 'triangle';
    o1.frequency.setValueAtTime(freq, t0);
    g1.gain.setValueAtTime(0.0001, t0);
    g1.gain.linearRampToValueAtTime(vol, t0 + 0.012);
    g1.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o1.connect(g1); g1.connect(filter);
    o1.start(t0); o1.stop(t0 + dur + 0.02);

    const o2 = ctx.createOscillator(), g2 = ctx.createGain();
    o2.type = 'sine';
    o2.frequency.setValueAtTime(freq * 2, t0);
    g2.gain.setValueAtTime(0.0001, t0);
    g2.gain.linearRampToValueAtTime(vol * 0.24, t0 + 0.01);
    g2.gain.exponentialRampToValueAtTime(0.0001, t0 + dur * 0.68);
    o2.connect(g2); g2.connect(filter);
    o2.start(t0); o2.stop(t0 + dur * 0.72 + 0.02);
  });
}
function chime(kind, dedupId) {
  try {
    if (!claimChimeSlot(dedupId)) return;
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    const isConf = kind === 'conf';
    const isExam = kind === 'exam';
    const notes = isConf
      ? [[523.25, 0, 0.28, 0.72], [659.25, 0.1, 0.3, 0.8], [783.99, 0.2, 0.34, 0.88], [1046.5, 0.31, 0.62, 0.96]]
      : isExam
        ? [[698.46, 0, 0.24, 0.74], [880.0, 0.1, 0.28, 0.82], [1046.5, 0.2, 0.32, 0.9], [1396.91, 0.31, 0.56, 0.94]]
        : [[659.25, 0, 0.24, 0.78], [830.61, 0.11, 0.28, 0.86], [987.77, 0.22, 0.48, 0.95]];
    const peak = isConf || isExam ? 0.28 : 0.26;
    const run = () => playBellNotes(ctx, notes, peak);
    if (ctx.state === 'suspended') ctx.resume().then(run).catch(() => { });
    else run();
  } catch { }
}
function showNotifCard(opts) {
  let stack = document.getElementById('notif-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'notif-stack';
    stack.className = 'notif-stack';
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  while (stack.children.length >= 4) stack.firstElementChild.remove();
  const duration = opts.duration || (opts.tone === 'live' ? 14000 : 9000);
  const card = document.createElement('div');
  card.className = `notif-pop tone-${opts.tone || 'accent'}${opts.onClick ? ' clickable' : ''}`;
  card.setAttribute('role', opts.tone === 'live' ? 'alert' : 'status');
  card.innerHTML = `
    <div class="np-ic">${svg(opts.icon || 'bell')}${opts.tone === 'live' ? '<i class="np-live"></i>' : ''}</div>
    <div class="np-body">
      <div class="np-top"><b>${esc(opts.title)}</b><button class="np-close" type="button" aria-label="${t('Закрыть')}">${svg('x')}</button></div>
      ${opts.body ? `<div class="np-msg">${esc(opts.body)}</div>` : ''}
      ${opts.onClick ? `<div class="np-foot"><span class="np-act">${esc(opts.action || t('Открыть'))}${svg('chev')}</span></div>` : ''}
    </div>
    <div class="np-bar"><i></i></div>`;
  stack.appendChild(card);

  let remaining = duration, startedAt = 0, timer = null, hovered = false, closed = false;
  const bar = card.querySelector('.np-bar i');
  const remove = () => {
    if (closed) return;
    closed = true; clearTimeout(timer); NOTIF_LIVE_CARDS.delete(ctrl);
    card.classList.add('out'); setTimeout(() => card.remove(), 220);
  };
  const pause = () => {
    if (closed || !timer) return;
    clearTimeout(timer); timer = null;
    remaining = Math.max(800, remaining - (Date.now() - startedAt));
    if (bar) { bar.style.transition = 'none'; bar.style.width = Math.max(0, Math.min(100, (remaining / duration) * 100)) + '%'; }
  };
  const resume = () => {
    if (closed || hovered || document.visibilityState !== 'visible') return;
    clearTimeout(timer); startedAt = Date.now(); timer = setTimeout(remove, remaining);
    if (bar) requestAnimationFrame(() => { if (!closed && timer) { bar.style.transition = `width ${remaining}ms linear`; bar.style.width = '0%'; } });
  };
  const ctrl = { pause, resume, remove };
  NOTIF_LIVE_CARDS.add(ctrl);
  card.addEventListener('mouseenter', () => { hovered = true; pause(); });
  card.addEventListener('mouseleave', () => { hovered = false; resume(); });
  card.querySelector('.np-close').onclick = (e) => { e.stopPropagation(); remove(); };
  if (opts.onClick) {
    card.tabIndex = 0;
    card.onclick = (e) => { if (e.target.closest('.np-close')) return; remove(); opts.onClick(); };
    card.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); remove(); opts.onClick(); } };
  }
  requestAnimationFrame(() => { card.classList.add('in'); resume(); });
  return card;
}
document.addEventListener('visibilitychange', () => {
  NOTIF_LIVE_CARDS.forEach((c) => (document.visibilityState === 'visible' ? c.resume() : c.pause()));
});
function deliverNotif(n) {
  const pair = notifText(n);
  if (!pair) return;
  const [title, body] = pair;
  // Если пользователь прямо сейчас в этом же DM-чате или этой же конференции и вкладка активна — не шумим лишний раз
  if (n.type === 'msg' && M.ch === n.ch && document.visibilityState === 'visible') return;
  if (n.type === 'conf' && n.confId && M.ch === 'conf:' + n.confId && document.visibilityState === 'visible') return;
  const p = getPrefs();
  const meta = notifMeta(n);
  const go = notifTarget(n) || undefined;
  showNotifCard({
    title,
    body,
    icon: meta.icon,
    tone: meta.tone,
    action: meta.action,
    duration: n.type === 'exam' ? 12000 : undefined,
    onClick: go,
  });
  if (p.sound) chime(n.type === 'conf' ? 'conf' : (n.type === 'exam' ? 'exam' : 'default'), n.id);
  if (p.push && 'Notification' in window && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
    try {
      const x = new Notification(title, { body, icon: '../icon-192.png', tag: 'ku-' + (n.id || n.type), renotify: true, silent: !!p.sound });
      x.onclick = () => { window.focus(); x.close(); if (go) go(); };
    } catch { }
  }
}
function paintKmBell(pulse) {
  document.querySelectorAll('[data-km-bell]').forEach((b) => {
    b.classList.toggle('has-unread', NOTIF.unread > 0);
    const em = b.querySelector('em');
    if (em) {
      em.hidden = !NOTIF.unread;
      em.textContent = NOTIF.unread > 9 ? '9+' : String(NOTIF.unread || '');
    }
    if (pulse) {
      b.classList.remove('ring');
      void b.offsetWidth;
      b.classList.add('ring');
      setTimeout(() => b.classList.remove('ring'), 750);
    }
  });
}
function handleInboxPush(item, unread) {
  if (!M.user || !item || !item.id) return;
  if (!NOTIF.seen) NOTIF.seen = new Set(NOTIF.items.map((x) => x.id));
  const isNew = !NOTIF.seen.has(item.id);
  NOTIF.seen.add(item.id);
  if (!NOTIF.items.some((x) => x.id === item.id)) {
    NOTIF.items = sortNotifs([item, ...NOTIF.items]).slice(0, 50);
  }
  if (typeof unread === 'number') NOTIF.unread = unread;
  else if (isNew && !item.read) NOTIF.unread += 1;
  if (isNew && !item.read) deliverNotif(item);
  paintKmBell(isNew);
  if (NOTIF.modalRefresh) NOTIF.modalRefresh();
}
function handleInboxRead() {
  NOTIF.unread = 0;
  NOTIF.items.forEach((x) => { x.read = true; });
  paintKmBell(false);
  if (NOTIF.modalRefresh) NOTIF.modalRefresh();
}
function handleInboxClear(d) {
  if (!d) return;
  if (d.all) {
    NOTIF.items = [];
    NOTIF.unread = 0;
  } else if (d.id) {
    NOTIF.items = NOTIF.items.filter((x) => x.id !== d.id);
    NOTIF.unread = typeof d.unread === 'number' ? d.unread : NOTIF.items.filter((x) => !x.read).length;
  }
  paintKmBell(false);
  if (NOTIF.modalRefresh) NOTIF.modalRefresh();
}
async function clearKmInbox(id) {
  await api('/inbox/clear', { method: 'POST', body: id ? { id } : {} });
  if (id) {
    NOTIF.items = NOTIF.items.filter((x) => x.id !== id);
    NOTIF.unread = NOTIF.items.filter((x) => !x.read).length;
  } else {
    NOTIF.items = [];
    NOTIF.unread = 0;
  }
  paintKmBell(false);
  if (NOTIF.modalRefresh) NOTIF.modalRefresh();
}
function openInboxModal() {
  const renderBody = (box, close) => {
    const list = sortNotifs(NOTIF.items);
    const needPerm = 'Notification' in window && Notification.permission === 'default';
    const perm = needPerm
      ? `<div class="km-inbox-perm" id="kmInboxPerm">
          <div><b>${t('Уведомления на других вкладках')}</b><span>${t('Разрешите уведомления браузера, чтобы не пропустить экзамены, сообщения и конференции')}</span></div>
          <button class="btn pri" type="button" id="kmInboxPermBtn">${t('Включить')}</button>
        </div>` : '';
    const bar = list.length
      ? `<div class="km-inbox-bar">
          <span class="km-inbox-hint">${t('Сначала новые')} · ${list.length}</span>
          <button class="btn ghost km-inbox-clear" type="button" id="kmInboxClearAll">${svg('trash')}<span>${t('Очистить')}</span></button>
        </div>` : '';
    box.innerHTML = perm + bar + (list.length
      ? `<div class="km-inbox">${list.map((n, i) => {
        const pair = notifText(n) || [t('Уведомление'), ''];
        const m = notifMeta(n), go = !!notifTarget(n), tag = go ? 'button' : 'div';
        return `<div class="km-inbox-row">
          <${tag} class="km-inbox-it ${n.read ? '' : 'new'} ${go ? 'go' : ''} tone-${m.tone}" ${go ? `type="button" data-kn="${i}"` : ''}>
            <span class="km-inbox-ic">${svg(m.icon)}</span>
            <span class="km-inbox-c"><b>${esc(pair[0])}</b>${pair[1] ? `<span>${esc(pair[1])}</span>` : ''}<small>${esc(fmtNotifWhen(n.at))}</small></span>
          </${tag}>
          ${n.id ? `<button class="km-inbox-del" type="button" data-kn-del="${esc(n.id)}" title="${t('Убрать уведомление')}" aria-label="${t('Убрать уведомление')}">${svg('x')}</button>` : ''}
        </div>`;
      }).join('')}</div>`
      : `<div class="km-inbox-empty">${t('Новых уведомлений нет')}</div>`);
    const pb = box.querySelector('#kmInboxPermBtn');
    if (pb) pb.onclick = async () => {
      if (!('Notification' in window)) return;
      const r = await Notification.requestPermission();
      if (r === 'granted') {
        setPref('push', true);
        const w = box.querySelector('#kmInboxPerm'); if (w) w.remove();
        toast(t('Уведомления браузера включены'));
      }
    };
    const clearBtn = box.querySelector('#kmInboxClearAll');
    if (clearBtn) clearBtn.onclick = async () => {
      clearBtn.disabled = true;
      try { await clearKmInbox(); toast(t('Уведомления очищены')); }
      catch (e) { clearBtn.disabled = false; toast(e.message, true); }
    };
    box.querySelectorAll('[data-kn]').forEach((b) => (b.onclick = () => {
      const go = notifTarget(list[+b.dataset.kn]);
      close();
      if (go) go();
    }));
    box.querySelectorAll('[data-kn-del]').forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();
      b.disabled = true;
      try { await clearKmInbox(b.dataset.knDel); }
      catch (err) { b.disabled = false; toast(err.message, true); }
    }));
  };
  modal(t('Уведомления'), '', (box, close) => {
    const refresh = () => {
      if (!box.isConnected) { NOTIF.modalRefresh = null; return; }
      renderBody(box, close);
    };
    NOTIF.modalRefresh = refresh;
    refresh();
  });
  if (NOTIF.unread) {
    api('/inbox/read', { method: 'POST', body: {} }).then(() => { handleInboxRead(); }).catch(() => { });
  }
}
async function pollInbox() {
  if (!M.user) return;
  try {
    const d = await api('/inbox');
    const items = sortNotifs(d.items);
    const fresh = NOTIF.seen ? items.filter((x) => !x.read && !NOTIF.seen.has(x.id)) : [];
    NOTIF.items = items;
    NOTIF.unread = typeof d.unread === 'number' ? d.unread : items.filter((x) => !x.read).length;
    NOTIF.seen = new Set(items.map((x) => x.id));
    fresh.reverse().forEach(deliverNotif);
    paintKmBell(fresh.length > 0);
    if (NOTIF.modalRefresh) NOTIF.modalRefresh();
  } catch { }
}

/* ------------------------------ Вход и запуск ------------------------------ */
function safeBack(u) {
  try {
    const x = new URL(u, location.href);
    if (!/^https?:$/.test(x.protocol)) return null;
    return x.origin === location.origin || /\.github\.io$/i.test(x.hostname) || x.hostname === 'localhost' || x.hostname === '127.0.0.1' ? x.href : null;
  } catch { return null; }
}
// старый адрес возврата «#/chats» теперь сразу открывает KU Message снова — возвращаем на главную портала
function backUrl() { try { return (safeBack(localStorage.getItem('kum_back') || '') || PORTAL_URL).replace(/#\/(chats?|exam)$/, '#/'); } catch { return PORTAL_URL; } }
/* Параметры перехода из портала (#code=…&theme=…&mode=…&lang=…&back=…). Адрес вида #/… — раздел KU Message. */
function readLaunchParams() {
  if (!location.hash || location.hash.startsWith('#/')) return null;
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get('mode')) { portalLook = { palette: h.get('theme') || '', mode: h.get('mode') }; try { sessionStorage.setItem('kum_look', JSON.stringify(portalLook)); } catch { } }
  if (h.get('lang')) setLang(h.get('lang'));
  const back = safeBack(h.get('back') || ''); if (back) { try { localStorage.setItem('kum_back', back); } catch { } }
  // портал может открыть сразу конференцию (/conf/<id>), клуб (/c/<id>), личный чат (/d/<канал>) или страницу предмета (/s/<канал>)
  const open = /^\/(c\/[\w-]+(\/chat)?|conf\/[\w-]+|[ds]\/(?:[\w.-]|%[0-9A-Fa-f]{2}){1,200})$/.test(h.get('open') || '') ? '#' + h.get('open') : '';
  history.replaceState(null, '', location.pathname + open); // код одноразовый — убрать из адреса и истории
  return h.get('code');
}
function signOut(expired) {
  if (window.KUConf && typeof window.KUConf.leave === 'function') window.KUConf.leave(true);
  try { localStorage.removeItem('kum_token'); } catch { }
  M.token = null; M.user = null;
  if (NOTIF.timer) clearInterval(NOTIF.timer);
  Object.assign(NOTIF, { items: [], unread: 0, seen: null, timer: null, modalRefresh: null });
  stopTimers();
  viewLogin(expired ? t('Сессия истекла — войдите снова') : '');
}
async function enter(token) {
  M.token = token; localStorage.setItem('kum_token', token);
  M.user = (await api('/me')).user;
  M.srv = await api('/settings');
  M.tab = homeTab();
  applyTheme();
  pollInbox(); NOTIF.timer = setInterval(pollInbox, 20000);
  startApp();
}
async function boot() {
  const code = readLaunchParams();
  applyTheme();
  try {
    if (code) return await enter((await api('/message/redeem', { method: 'POST', body: { code } })).token);
    const token = localStorage.getItem('kum_token') || localStorage.getItem('ku_token'); // ku_token — портал на этом же адресе
    if (!token) return viewLogin();
    await enter(token);
  } catch (e) { viewLogin(e.message); }
}
window.addEventListener('load', boot);
