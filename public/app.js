'use strict';
/* KU Portal — SPA без зависимостей */

const app = document.getElementById('app');
const API_BASE = window.KU_API_BASE || ''; // '' — API на том же адресе; на GitHub Pages — адрес сервера (public/config.js)
const S = { token: localStorage.getItem('ku_token') || null, user: null };

/* ------------------------------ Иконки ------------------------------ */
const I = {
  star: '<path d="M12 3.6l2.5 5.2 5.7.8-4.1 4 1 5.7-5.1-2.7-5.1 2.7 1-5.7-4.1-4 5.7-.8 2.5-5.2z"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M8 3.3v3.4M16 3.3v3.4M3.5 10.2h17"/>',
  book: '<path d="M12 6.6C10.5 5.1 8.6 4.3 6.2 4.3c-1.1 0-2 .2-2.7.5v13.4c.8-.3 1.7-.5 2.7-.5 2.4 0 4.3.9 5.8 2.4 1.5-1.5 3.4-2.4 5.8-2.4 1 0 1.9.2 2.7.5V4.8c-.8-.3-1.7-.5-2.7-.5-2.4 0-4.3.9-5.8 2.4z"/><path d="M12 6.6v13.5"/>',
  clipboard: '<path d="M5.5 4.7h13a1.5 1.5 0 0 1 1.5 1.5v13.3a1.5 1.5 0 0 1-1.5 1.5h-13a1.5 1.5 0 0 1-1.5-1.5V6.2a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M9 3h6v3.4H9z"/><path d="M8.7 13.4l2.2 2.2 4.4-4.6"/>',
  msg: '<path d="M12 3.8a8.2 8.2 0 1 0-4.6 15l5.4 1.6-1.6-5.2A8.2 8.2 0 0 0 12 3.8z"/><path d="M9.9 9.7a2.3 2.3 0 1 1 3.4 2c-.8.5-1.3 1-1.3 1.9"/><path d="M12 16.4v.01"/>',
  clock: '<circle cx="12" cy="12" r="8.4"/><path d="M12 7.6V12l3.1 1.9"/>',
  chart: '<path d="M5 19.5V12M12 19.5V5.5M19 19.5v-8"/>',
  home: '<path d="M4 11.3 12 4.4l8 6.9"/><path d="M6.6 9.9v9.6h10.8V9.9"/>',
  user: '<circle cx="12" cy="8.3" r="3.8"/><path d="M5.6 20a6.4 6.4 0 0 1 12.8 0"/>',
  bell: '<path d="M6.2 10.2a5.8 5.8 0 1 1 11.6 0c0 2.9.7 4.5 1.4 5.3.4.4.1 1.1-.5 1.1H5.3c-.6 0-.9-.7-.5-1.1.7-.8 1.4-2.4 1.4-5.3z"/><path d="M10.4 19.7a1.9 1.9 0 0 0 3.2 0"/>',
  building: '<rect x="6.4" y="3.6" width="11.2" height="16.8" rx="2.2"/><path d="M9.6 7.4h1.3M13.1 7.4h1.3M9.6 10.9h1.3M13.1 10.9h1.3M10.8 20.4v-2.9h2.4v2.9"/>',
  mic: '<rect x="9.4" y="3.6" width="5.2" height="10.8" rx="2.6"/><path d="M6 11.6a6 6 0 0 0 12 0M12 17.6v3"/>',
  send: '<path d="M20.5 3.5 10.3 13.7M20.5 3.5 14 20.5l-3.7-6.8L3.5 10z"/>',
  chev: '<path d="M9.5 5.5 16 12l-6.5 6.5"/>',
  tg: '<path d="M21.5 4.1 18 19.6l-5.6-4.5-2.7 2.7-.5-4.1L18.8 6.9l-11.4 6.3-4.9-1.6z"/>',
  logo: '<path d="M7 19V5h2.6v6.2L15 5h3.1l-5.4 6.6L18.6 19h-3.2l-5.8-6.4V19H7z" fill="currentColor" stroke="none"/>',
  back: '<path d="M14.5 5.5 8 12l6.5 6.5"/>',
  info: '<circle cx="12" cy="12" r="8.6"/><path d="M12 11v5"/><path d="M12 8v.01"/>',
  door: '<path d="M6 20.5V4.8c0-.7.5-1.3 1.2-1.3h9.6c.7 0 1.2.6 1.2 1.3v15.7M4 20.5h16"/><path d="M14.5 12.2v.6"/>',
  users: '<circle cx="9" cy="8.4" r="3.3"/><path d="M3.4 19.5a5.6 5.6 0 0 1 11.2 0"/><path d="M15.6 5.4a3.2 3.2 0 0 1 0 6.1M17.4 14.3a5.5 5.5 0 0 1 3.2 5.2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  undo: '<path d="M9 14 4.5 9.5 9 5"/><path d="M4.5 9.5h9.5a5.5 5.5 0 0 1 0 11H11"/>',
  pause: '<path d="M9 5.5v13M15 5.5v13"/>',
  play: '<path d="M7.5 5.2v13.6L18.5 12z"/>',
  speaker: '<path d="M4 10v4h3.5l5 4.5v-13L7.5 10z"/><path d="M16 9a4.2 4.2 0 0 1 0 6M18.6 6.5a7.8 7.8 0 0 1 0 11"/>',
  gear: '<circle cx="12" cy="12" r="3.1"/><path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.4 7.4 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.4 7.4 0 0 0 2.6-1.5l2.4 1 2-3.4z"/>',
  shield: '<path d="M12 3.2 5 6v5.6c0 4.3 3 7.9 7 9.2 4-1.3 7-4.9 7-9.2V6z"/><path d="m9 12 2.2 2.2L15.3 10"/>',
  globe: '<circle cx="12" cy="12" r="8.6"/><path d="M3.4 12h17.2M12 3.4c2.3 2.4 3.4 5.3 3.4 8.6s-1.1 6.2-3.4 8.6c-2.3-2.4-3.4-5.3-3.4-8.6s1.1-6.2 3.4-8.6z"/>',
  palette: '<path d="M12 3.5a8.5 8.5 0 0 0 0 17c1.2 0 1.8-.8 1.8-1.7 0-1.3-1-1.6-1-2.8 0-1 .8-1.6 1.8-1.6h2c2.2 0 3.9-1.7 3.9-3.9 0-3.9-3.8-7-8.5-7z"/><circle cx="7.6" cy="11.3" r="1.1"/><circle cx="10.4" cy="7.6" r="1.1"/><circle cx="15" cy="7.9" r="1.1"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.2"/><path d="M8.3 10.5V7.8a3.7 3.7 0 0 1 7.4 0v2.7"/>',
  eye: '<path d="M2.8 12S6.2 5.8 12 5.8 21.2 12 21.2 12 17.8 18.2 12 18.2 2.8 12 2.8 12z"/><circle cx="12" cy="12" r="2.8"/>',
  help: '<circle cx="12" cy="12" r="8.6"/><path d="M9.6 9.4a2.5 2.5 0 1 1 3.6 2.3c-.8.4-1.2 1-1.2 1.9M12 16.6v.01"/>',
  sun: '<circle cx="12" cy="12" r="3.8"/><path d="M12 2.8v2M12 19.2v2M2.8 12h2M19.2 12h2M5.5 5.5l1.4 1.4M17.1 17.1l1.4 1.4M5.5 18.5l1.4-1.4M17.1 6.9l1.4-1.4"/>',
  moon: '<path d="M19.5 14.6A7.6 7.6 0 0 1 9.4 4.5a7.6 7.6 0 1 0 10.1 10.1z"/>',
  device: '<rect x="3.5" y="4.5" width="17" height="11.5" rx="2"/><path d="M8.5 20h7M12 16v4"/>',
  type: '<path d="M4.5 6.5v-2h15v2M12 4.5v15M9 19.5h6"/>',
  download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14"/>',
  trash: '<path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.9 12.2c.1.8.7 1.3 1.5 1.3h6.2c.8 0 1.4-.5 1.5-1.3L17.5 7"/>',
  cap: '<path d="M2.5 9.5 12 5l9.5 4.5L12 14z"/><path d="M6.5 11.6v4.2c2.9 2.3 8.1 2.3 11 0v-4.2M21.5 9.5v5"/>',
  clip: '<path d="M20 11.5 12.3 19.2a5 5 0 0 1-7.1-7.1l8.1-8.1a3.4 3.4 0 0 1 4.8 4.8l-8 8a1.7 1.7 0 0 1-2.4-2.4l7.3-7.3"/>',
  pin: '<path d="M9 4h6l-1 6 3.5 3.5h-11L10 10z"/><path d="M12 13.5V20"/>',
  kumsg: '<path d="M3.5 6.2a2.2 2.2 0 0 1 2.2-2.2h8.6a2.2 2.2 0 0 1 2.2 2.2v5.1a2.2 2.2 0 0 1-2.2 2.2H9.2L5.8 16.3v-2.8h-.1a2.2 2.2 0 0 1-2.2-2.2z"/><path d="M19.6 9.4h.2a2 2 0 0 1 2 2v4.6a2 2 0 0 1-2 2h-.3v2.6l-3.1-2.6h-4.3a2 2 0 0 1-1.9-1.4"/><path d="M7.2 8.6h5.6"/>',
  chat: '<path d="M4.5 6.5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H10l-4.5 3.5v-3.5h-1z"/><path d="M8.5 9.5h7M8.5 12.5h4.5"/>',
  ball: '<circle cx="12" cy="12" r="8.5"/><path d="m12 7.6 3.6 2.6-1.4 4.2H9.8l-1.4-4.2z"/><path d="M12 3.5v4.1M15.6 10.2l4.1-1.1M14.2 14.4l2.4 3.5M9.8 14.4l-2.4 3.5M8.4 10.2 4.3 9.1"/>',
  hoop: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5v17"/><path d="M6 6a8.5 8.5 0 0 1 0 12M18 6a8.5 8.5 0 0 0 0 12"/>',
  heart: '<path d="M12 19.5s-7.5-4.4-7.5-10a4.2 4.2 0 0 1 7.5-2.6 4.2 4.2 0 0 1 7.5 2.6c0 5.6-7.5 10-7.5 10z"/>',
  crown: '<path d="m4 8 4 4 4-6.5 4 6.5 4-4-1.6 10H5.6z"/><path d="M5.6 20h12.8"/>',
  cpu: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3"/>',
  video: '<rect x="3" y="6.2" width="13.5" height="11.6" rx="2.2"/><path d="m16.5 10.2 4.5-2.7v9l-4.5-2.7z"/>',
  headphones: '<path d="M4 13v-1a8 8 0 1 1 16 0v1"/><rect x="3.5" y="13" width="3.5" height="6.5" rx="1.5"/><rect x="17" y="13" width="3.5" height="6.5" rx="1.5"/>',
};
function svg(name, cls) {
  return `<svg class="${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${I[name]}</svg>`;
}

/* ------------------------------ Хелперы ------------------------------ */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function stopPoll() {
  if (window.__poll) { clearInterval(window.__poll); window.__poll = null; }
  if (window.__unsub) { const f = window.__unsub; window.__unsub = null; f(); }
}
function toast(text, isErr, onClick) {
  const t = document.createElement('div');
  t.className = 'toast' + (isErr ? ' err' : '') + (onClick ? ' link' : '');
  t.textContent = text;
  if (onClick) { t.setAttribute('role', 'button'); t.tabIndex = 0; t.onclick = () => { t.remove(); onClick(); }; }
  document.body.appendChild(t);
  setTimeout(() => t.remove(), onClick ? 6000 : 3200);
}
async function api(path, o) {
  o = o || {};
  o.headers = Object.assign({ 'Content-Type': 'application/json' }, S.token ? { Authorization: 'Bearer ' + S.token } : {}, o.headers || {});
  if (o.body && typeof o.body !== 'string') o.body = JSON.stringify(o.body);
  const r = await fetch(API_BASE + '/api' + path, o);
  if (r.status === 401 && S.token) { S.token = null; localStorage.removeItem('ku_token'); S.user = null; route(); throw new Error(t('Сессия истекла')); }
  const j = await r.json().catch(() => ({ error: 'Ошибка сервера' }));
  if (!r.ok) {
    if (r.status === 403 && j.mfaRequired && S.user) {
      S.user.mustSetup2fa = true;
      if (!requiredMfaScreenOpen) showRequiredMfaSetup();
    }
    throw new Error(tv(j.error || 'Ошибка сервера')); // ошибки сервера — на русском, переводим по словарю
  }
  return j;
}

/* ------------------------- Программа, цвета и тема ------------------------- */
/* У пользователя есть программа: Kozybayev University или международная программа University of Arizona.
   Цвет сайта по умолчанию («Авто») берётся из программы; в «Настройках» можно выбрать другой цвет
   и режим — светлый / тёмный / как в системе. На <html>: data-palette (палитра) и data-mode="dark".
   Онлайн-экзамен получает цвет программы (inCampus / «Международный кампус») и выбранный режим, см. examLaunchUrl(). */
const PROGRAMS = {
  ku: { id: 'ku', name: 'Kozybayev University', short: 'Kozybayev University', icon: 'logo', palette: 'ku', examTheme: 'incampus' },
  arizona: { id: 'arizona', name: 'University of Arizona', short: 'University of Arizona · международная программа' /* t() при выводе */, icon: 'cap', palette: 'arizona', examTheme: 'intl' },
};
const programOf = (u) => PROGRAMS[(u && u.program) || 'ku'] || PROGRAMS.ku;
/* Роль и служебные права (назначает администратор): руководство клубами ('*' — все), общежитие */
const permsOf = (u) => (u && u.perms) || { clubs: [], dorm: false, results: false, admin: false, groupAdminGroups: [] };
const leadsClubs = (u) => permsOf(u).clubs.length > 0;
function roleLabel(u) {
  if (u.role === 'teacher') return t('Преподаватель');
  if (u.role === 'student') return t('Студент');
  const p = permsOf(u);
  if (p.groupAdminGroups?.length) return t('Администратор группы');
  return t(p.clubs.includes('*') ? 'Менеджер' : p.clubs.length ? 'Руководитель клуба' : p.dorm ? 'Администрация общежития' : 'Сотрудник');
}
/* Служебные плитки на главной: клубы — руководителям, общежитие — администрации (студентам — всегда),
   учебная база результатов — только по праву «учебная база» (администрация; преподавателям она убрана, ревью п.6) */
const seesResults = (u) => !!permsOf(u).results;
function serviceTiles(u) {
  const p = permsOf(u), out = [];
  if (p.admin || p.groupAdminGroups?.length) out.push([p.admin ? 'Администрирование' : 'Администратор группы', 'shield', '#/admin']);
  if (seesResults(u)) out.push(['Учебная база', 'chart', '#/results']);
  if (u.role === 'student' || p.clubs.length) out.push(['Клубы', 'ball', '#/clubs']);
  if (u.role === 'student' || p.dorm) out.push(['Общежитие', 'building', '#/dorm']);
  if (u.role === 'teacher') out.push(['Помощь', 'info', '#/help']); // обращения к администрации (public/services.js, server/help.js)
  out.push(['Голосование', 'mic', '#/voting']); // опросы — всем (server/polls.js); «Сообщения» — в верхнем меню
  return out;
}
const PALETTES = {
  ku: { name: 'Kozybayev', color: '#05a4ba' },
  arizona: { name: 'Arizona', color: '#0C234B' },
  emerald: { name: 'Изумрудный', color: '#1f9d6b' },
  violet: { name: 'Фиолетовый', color: '#6d4bd8' },
  coral: { name: 'Коралловый', color: '#e0603f' },
  graphite: { name: 'Графит', color: '#3f4a56' },
  pink: { name: 'Розовый', color: '#d63384' },
};
const MODES = { light: 'Светлая', dark: 'Тёмная', system: 'Как в системе' }; // названия — через t() при выводе

/* Настройки хранятся в браузере отдельно для каждого пользователя */
const PREF_DEFAULTS = {
  palette: 'auto', mode: 'light', fontSize: 'md', reduceMotion: false, compact: false,
  // уведомления (см. NOTIF); конфиденциальность, 2FA и оповещения о входе хранятся на сервере (/api/settings)
  notifPush: true, notifGrades: true, notifSchedule: true, notifExam: true, notifSound: true,
};
const prefsKey = () => 'ku_prefs:' + (S.user ? S.user.id : 'guest');
function getPrefs() {
  try { return Object.assign({}, PREF_DEFAULTS, JSON.parse(localStorage.getItem(prefsKey()) || '{}')); } catch { return Object.assign({}, PREF_DEFAULTS); }
}
function setPref(key, val) {
  const p = getPrefs(); p[key] = val;
  try { localStorage.setItem(prefsKey(), JSON.stringify(p)); } catch { }
  if (key === 'palette' || key === 'mode' || key === 'fontSize' || key === 'compact' || key === 'reduceMotion') applyTheme();
}
const sysDark = () => !!(window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
const FONT_SIZES = ['sm', 'md', 'lg', 'xl'];
function resolvedTheme() {
  if (!S.user) return { palette: 'ku', dark: false, fs: 'md' };
  const p = getPrefs();
  const palette = p.palette === 'auto' || !PALETTES[p.palette] ? programOf(S.user).palette : p.palette;
  const dark = p.mode === 'dark' || (p.mode === 'system' && sysDark());
  const fs = FONT_SIZES.includes(p.fontSize) ? p.fontSize : 'md';
  return { palette, dark, mode: p.mode, fs, compact: !!p.compact, still: !!p.reduceMotion };
}
function applyTheme() {
  const t = resolvedTheme();
  const root = document.documentElement;
  if (t.palette !== 'ku') root.dataset.palette = t.palette; else delete root.dataset.palette;
  if (t.dark) root.dataset.mode = 'dark'; else delete root.dataset.mode;
  // размер текста (--fs в style.css), компактный режим и «меньше анимации»
  if (t.fs !== 'md') root.dataset.fs = t.fs; else delete root.dataset.fs;
  if (t.compact) root.dataset.compact = ''; else delete root.dataset.compact;
  if (t.still) root.dataset.still = ''; else delete root.dataset.still;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = t.dark ? '#15181c' : PALETTES[t.palette].color;
  // для скрипта в index.html: применить тему до загрузки app.js, без «мигания»
  try { if (S.user) localStorage.setItem('ku_theme', JSON.stringify({ palette: t.palette, mode: t.mode, fs: t.fs, compact: t.compact, still: t.still })); else localStorage.removeItem('ku_theme'); } catch { }
}
if (window.matchMedia) {
  const mq = matchMedia('(prefers-color-scheme: dark)');
  const onSys = () => { if (S.user && getPrefs().mode === 'system') applyTheme(); };
  if (mq.addEventListener) mq.addEventListener('change', onSys); else if (mq.addListener) mq.addListener(onSys);
}

/* ------------------------------ Модальное окно ------------------------------ */
function modal(title, bodyHTML, onMount) {
  const ov = document.createElement('div');
  ov.className = 'mdl-ov';
  ov.innerHTML = `<div class="mdl" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="mdl-h"><b>${esc(title)}</b><button class="mdl-x" data-x aria-label="${t('Закрыть')}">${svg('x')}</button></div>
    <div class="mdl-b">${bodyHTML}</div></div>`;
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  ov.addEventListener('click', (e) => { if (e.target === ov || e.target.closest('[data-x]')) close(); });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(ov);
  const f = ov.querySelector('input'); if (f) setTimeout(() => f.focus(), 30);
  if (onMount) onMount(ov.querySelector('.mdl-b'), close);
  return close;
}
function fmtWhen(ts) {
  if (!ts) return '—';
  const d = new Date(ts), loc = { en: 'en-GB', kk: 'kk-KZ' }[getLang()] || 'ru-RU';
  return d.toLocaleString(loc, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/* ------------------------------ Уведомления ------------------------------
   Источник — сервер (/api/inbox + SSE /api/message/events): новые оценки, изменения расписания, вход с нового устройства,
   сообщения, материалы, задания, клубы, конференции. Плюс открытие экзамена (/api/exams/open).
   Показываются крупной карточкой сверху экрана на любой странице (и при переходе на другую вкладку — со звуком,
   миганием заголовка и системным уведомлением браузера). */
const NOTIF = {
  unread: 0, items: [], seen: null, timer: null, examOpen: null,
  sseAbort: null, sseRetry: null, titleTimer: null, modalRefresh: null,
  titleBase: document.title || 'KU Portal — Kozybayev University',
};
function sortNotifs(list) {
  return (Array.isArray(list) ? list : []).slice().sort((a, b) => (Number(b && b.at) || 0) - (Number(a && a.at) || 0));
}
const CONF = { active: [], dismissed: new Set() };
let currentPage = '';
const notifTypePref = { grade: 'notifGrades', schedule: 'notifSchedule', exam: 'notifExam' };
const DORM_STATUS_TEXT = { new: 'Принята', work: 'В работе', done: 'Выполнена', rejected: 'Отклонена' };
const HELP_STATUS_TEXT = { new: 'Принято', work: 'В работе', done: 'Решено', rejected: 'Отклонено' }; // обращения преподавателя (server/help.js)
const CONF_MODE_META = {
  audio_lecture: { icon: 'headphones', label: 'Аудиолекция' },
  practice: { icon: 'users', label: 'Практика' },
  video: { icon: 'video', label: 'Видеоконференция' },
};
function notifText(n) {
  if (n.type === 'conf') {
    const subj = n.subj ? tv(n.subj) : '';
    const title = n.title || '';
    const body = subj && title && !title.toLowerCase().includes(subj.toLowerCase()) ? `${subj} — ${title}` : (title || subj);
    return { title: t('Конференция началась'), body };
  }
  if (n.type === 'grade') return { title: t('Новая оценка'), body: `${tv(n.subject)} — ${n.score}` };
  if (n.type === 'schedule') return { title: t('Изменение в расписании'), body: `${tv(n.subject)} · ${weekdayName(n.day)} ${n.start}${n.room ? ' · ' + t('ауд.') + ' ' + n.room : ''}` };
  if (n.type === 'login') return { title: t('Новый вход в аккаунт'), body: [n.device, n.ip].filter(Boolean).join(' · ') };
  if (n.type === 'exam') return { title: t('Экзамен открыт'), body: n.title || '' };
  if (n.type === 'msg') return { title: t('Новое сообщение'), body: [n.from, n.text].filter(Boolean).join(': ') };
  if (n.type === 'material') return { title: t('Новый материал'), body: `${tv(n.subject)} — ${n.title}` };
  if (n.type === 'task') return { title: t('Новое задание'), body: `${tv(n.subject)} — ${n.title}${n.due ? ' · ' + t('до {d}', { d: fmtDay(n.due) }) : ''}` };
  if (n.type === 'club') return { title: t(n.accepted ? 'Заявка принята' : 'Заявка отклонена'), body: n.accepted ? t('Вы в клубе «{c}» — канал и чат открыты', { c: tv(n.club) }) : tv(n.club) };
  if (n.type === 'help') return { title: t('Ответ на обращение'), body: [t(HELP_STATUS_TEXT[n.status] || ''), n.reply].filter(Boolean).join(' · ') };
  if (n.type === 'dorm') return { title: t('Обращение в общежитие'), body: [t(DORM_STATUS_TEXT[n.status] || ''), n.category ? tv(n.category) : '', n.reply].filter(Boolean).join(' · ') };
  return { title: t('Уведомление'), body: '' };
}
function notifMeta(n) {
  if (n.type === 'conf') {
    const mm = CONF_MODE_META[n.kind] || CONF_MODE_META.video;
    return { icon: mm.icon, tone: 'live', action: t('Подключиться') };
  }
  if (n.type === 'msg') return { icon: 'kumsg', tone: 'accent', action: t('Открыть') };
  if (n.type === 'grade') return { icon: 'star', tone: 'ok', action: t('Открыть') };
  if (n.type === 'schedule') return { icon: 'calendar', tone: 'warn', action: t('Открыть') };
  if (n.type === 'exam') return { icon: 'clipboard', tone: 'warn', action: t('Перейти к экзамену') };
  if (n.type === 'material') return { icon: 'book', tone: 'accent', action: t('Открыть') };
  if (n.type === 'task') return { icon: 'clipboard', tone: 'warn', action: t('Открыть') };
  if (n.type === 'club') return { icon: 'ball', tone: n.accepted ? 'ok' : 'accent', action: t('Открыть') };
  if (n.type === 'dorm') return { icon: 'building', tone: 'accent', action: t('Открыть') };
  if (n.type === 'help') return { icon: 'info', tone: 'accent', action: t('Открыть') };
  if (n.type === 'login') return { icon: 'shield', tone: 'warn', action: t('Открыть') };
  return { icon: 'bell', tone: 'accent', action: t('Открыть') };
}
/* Куда ведёт уведомление (ревью п.3): сообщение — в этот чат KU Message, материал и задание — на страницу предмета,
   конференция — прямо в комнату конференции KU Message, клуб — в канал клуба, остальное — в свой раздел портала. */
function notifTarget(n) {
  const km = (open) => () => openMessage(false, open);
  if (n.type === 'conf') return km(n.confId ? '/conf/' + encodeURIComponent(n.confId) : (n.ch ? '/s/' + encodeURIComponent(n.ch) : ''));
  if (n.type === 'msg') return km(n.ch ? '/d/' + encodeURIComponent(n.ch) : '');
  if (n.type === 'material' || n.type === 'task') return km(n.ch ? '/s/' + encodeURIComponent(n.ch) : '');
  if (n.type === 'club') return n.accepted && n.clubId ? km('/c/' + n.clubId) : () => { location.hash = '#/clubs'; };
  const hash = { grade: '#/grades', schedule: '#/schedule', dorm: '#/dorm', help: '#/help', login: '#/profile/security', exam: '#/exam' }[n.type];
  return hash ? () => { location.hash = hash; } : null;
}

/* Запоминающийся, чистый и сбалансированный по громкости звуковой сигнал уведомлений.
   Разблокируем AudioContext при первом действии пользователя, чтобы звук стабильно играл даже в фоновой вкладке. */
let audioCtx = null;
function ensureAudioCtx() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === 'suspended') {
    try { audioCtx.resume().catch(() => { }); } catch { }
  }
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
    // Основной тёплый тон (triangle) + мягкий кристальный обертон на октаву выше (sine)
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
    // Запоминающийся мелодичный сигнал: для обычных уведомлений — E5→G#5→B5, для конференции — C5→E5→G5→C6, для экзамена — F5→A5→C6→F6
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

/* Крупные заметные всплывающие уведомления сверху экрана (не теряются и не перекрывают друг друга) */
const NOTIF_LIVE_CARDS = new Set();
function notifStack() {
  let el = document.getElementById('notif-stack');
  if (!el) {
    el = document.createElement('div');
    el.id = 'notif-stack';
    el.className = 'notif-stack';
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  return el;
}
function showNotifCard(opts) {
  const stack = notifStack();
  while (stack.children.length >= 4) stack.firstElementChild.remove();
  const duration = opts.duration || (opts.tone === 'live' ? 14000 : 9000);
  const card = document.createElement('div');
  card.className = `notif-pop tone-${opts.tone || 'accent'}${opts.onClick ? ' clickable' : ''}`;
  card.setAttribute('role', opts.tone === 'live' ? 'alert' : 'status');
  card.innerHTML = `
    <div class="np-ic">${svg(opts.icon || 'bell')}${opts.tone === 'live' ? '<i class="np-live"></i>' : ''}</div>
    <div class="np-body">
      <div class="np-top">
        <b>${esc(opts.title)}</b>
        <button class="np-close" type="button" aria-label="${t('Закрыть')}">${svg('x')}</button>
      </div>
      ${opts.body ? `<div class="np-msg">${esc(opts.body)}</div>` : ''}
      ${opts.onClick ? `<div class="np-foot"><span class="np-act">${esc(opts.action || t('Открыть'))}${svg('chev')}</span></div>` : ''}
    </div>
    <div class="np-bar"><i></i></div>`;
  stack.appendChild(card);

  let remaining = duration;
  let startedAt = 0;
  let timer = null;
  let hovered = false;
  let closed = false;
  const bar = card.querySelector('.np-bar i');

  const remove = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    NOTIF_LIVE_CARDS.delete(ctrl);
    card.classList.add('out');
    setTimeout(() => card.remove(), 220);
  };
  const pause = () => {
    if (closed || !timer) return;
    clearTimeout(timer); timer = null;
    remaining = Math.max(800, remaining - (Date.now() - startedAt));
    if (bar) {
      const pct = Math.max(0, Math.min(100, (remaining / duration) * 100));
      bar.style.transition = 'none';
      bar.style.width = pct + '%';
    }
  };
  const resume = () => {
    if (closed || hovered || document.visibilityState !== 'visible') return;
    clearTimeout(timer);
    startedAt = Date.now();
    timer = setTimeout(remove, remaining);
    if (bar) {
      requestAnimationFrame(() => {
        if (closed || !timer) return;
        bar.style.transition = `width ${remaining}ms linear`;
        bar.style.width = '0%';
      });
    }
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
  requestAnimationFrame(() => {
    card.classList.add('in');
    resume();
  });
  return card;
}

function stopTitleFlash() {
  if (NOTIF.titleTimer) { clearInterval(NOTIF.titleTimer); NOTIF.titleTimer = null; }
  paintTitle();
}
function paintTitle() {
  if (NOTIF.titleTimer && document.visibilityState !== 'visible') return;
  const base = NOTIF.titleBase || 'KU Portal — Kozybayev University';
  document.title = NOTIF.unread ? `(${NOTIF.unread}) ${base}` : base;
}
function flashTitle(label) {
  if (document.visibilityState === 'visible') { paintTitle(); return; }
  if (NOTIF.titleTimer) clearInterval(NOTIF.titleTimer);
  const base = NOTIF.unread ? `(${NOTIF.unread}) ${NOTIF.titleBase}` : NOTIF.titleBase;
  const alertTitle = `🔔 ${label} · KU Portal`;
  let on = true;
  document.title = alertTitle;
  NOTIF.titleTimer = setInterval(() => {
    if (document.visibilityState === 'visible') { stopTitleFlash(); return; }
    on = !on;
    document.title = on ? alertTitle : base;
  }, 1400);
}

function deliver(n) {
  const p = getPrefs();
  if (notifTypePref[n.type] && !p[notifTypePref[n.type]]) return; // этот тип уведомлений выключен
  const { title, body } = notifText(n);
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
  if (p.notifSound) chime(n.type === 'conf' ? 'conf' : (n.type === 'exam' ? 'exam' : 'default'), n.id);
  if (document.visibilityState !== 'visible') {
    flashTitle(title);
    if (p.notifPush && 'Notification' in window && Notification.permission === 'granted') {
      try {
        const x = new Notification(title, {
          body,
          icon: 'icon-192.png',
          badge: 'icon-192.png',
          tag: 'ku-' + (n.id || n.type),
          renotify: true,
          silent: !!p.notifSound,
        });
        x.onclick = () => { window.focus(); x.close(); if (go) go(); };
      } catch { }
    }
  }
}

function bellHTML() {
  const n = NOTIF.unread;
  return `<button class="bell ${n ? 'has-unread' : ''}" id="bell" data-bell type="button" title="${t('Уведомления')}" aria-label="${t('Уведомления')}">${svg('bell')}${n ? `<span class="bell-n">${n > 9 ? '9+' : n}</span>` : ''}</button>`;
}
function paintBell(pulse) {
  document.querySelectorAll('[data-bell]').forEach((b) => {
    b.classList.toggle('has-unread', NOTIF.unread > 0);
    const old = b.querySelector('.bell-n'); if (old) old.remove();
    if (NOTIF.unread) {
      const sp = document.createElement('span');
      sp.className = 'bell-n';
      sp.textContent = NOTIF.unread > 9 ? '9+' : NOTIF.unread;
      b.appendChild(sp);
    }
    if (pulse) {
      b.classList.remove('ring');
      void b.offsetWidth;
      b.classList.add('ring');
      setTimeout(() => b.classList.remove('ring'), 750);
    }
  });
  paintTitle();
}

/* ---------- Предложение подключиться к активной конференции сверху на главной ---------- */
function syncActiveConfs(list) {
  CONF.active = Array.isArray(list) ? list.slice() : [];
  const liveIds = new Set(CONF.active.map((c) => c.id));
  for (const id of [...CONF.dismissed]) {
    if (!liveIds.has(id)) CONF.dismissed.delete(id);
  }
  paintConfBanner();
}
function paintConfBanner() {
  const slot = document.getElementById('confBanner');
  if (!slot) return;
  if (currentPage !== 'home' || !S.user || S.user.role === 'staff') { slot.innerHTML = ''; return; }
  const visible = CONF.active.filter((c) => !CONF.dismissed.has(c.id));
  if (!visible.length) { slot.innerHTML = ''; return; }
  slot.innerHTML = visible.map((c) => {
    const mm = CONF_MODE_META[c.mode] || CONF_MODE_META.video;
    const countText = c.participantCount > 0 ? t('участников: {n}', { n: c.participantCount }) : t('Идёт сейчас');
    return `<div class="conf-top-bar" role="region" aria-label="${esc(t('Активная конференция'))}">
      <div class="ctb-ic">${svg(mm.icon)}<i class="ctb-dot"></i></div>
      <div class="ctb-info">
        <div class="ctb-kicker"><span class="ctb-live">${t('В эфире')}</span><span>${esc(t(mm.label))}</span><span>·</span><span>${esc(countText)}</span></div>
        <b class="ctb-title">${esc(c.title)}</b>
        <div class="ctb-sub">${esc(tv(c.subjectTitle || ''))}${c.teacherFio ? ' · ' + esc(c.teacherFio) : ''}</div>
      </div>
      <div class="ctb-actions">
        <button type="button" class="btn pri ctb-join" data-conf-join="${esc(c.id)}">${svg('video')}<span>${t('Подключиться')}</span></button>
        <button type="button" class="ctb-dismiss" data-conf-dismiss="${esc(c.id)}" title="${t('Скрыть')}" aria-label="${t('Скрыть')}">${svg('x')}</button>
      </div>
    </div>`;
  }).join('');
}

async function pollInbox() {
  if (!S.user) return;
  try {
    const d = await api('/inbox');
    const items = sortNotifs(d.items);
    const fresh = NOTIF.seen ? items.filter((x) => !x.read && !NOTIF.seen.has(x.id)) : [];
    NOTIF.items = items; NOTIF.unread = d.unread;
    NOTIF.seen = new Set(items.map((x) => x.id));
    if (NOTIF.examOpen) {
      items.forEach((x) => { if (x.type === 'exam' && x.examId) NOTIF.examOpen.add(x.examId); });
    }
    fresh.reverse().forEach(deliver); // при первом опросе после входа — только счётчик, без всплывающих
    paintBell(fresh.length > 0);
    if (NOTIF.modalRefresh) NOTIF.modalRefresh();
  } catch { }
}
/* Открытие экзамена: комнаты «Онлайн-экзамена», которые стали открытыми с прошлой проверки */
async function pollExams() {
  if (!S.user || !getPrefs().notifExam) return;
  try {
    const { rooms: open } = await api('/exams/open');
    const key = 'ku_exam_open:' + S.user.id;
    let known = NOTIF.examOpen;
    if (!known) { try { known = new Set(JSON.parse(localStorage.getItem(key) || 'null') || open.map((x) => x.id)); } catch { known = new Set(open.map((x) => x.id)); } }
    open.filter((x) => !known.has(x.id)).forEach((x) => {
      const alreadyInInbox = NOTIF.items.some((it) => it.type === 'exam' && (it.examId === x.id || it.id === 'exam-' + x.id));
      if (!alreadyInInbox) deliver({ type: 'exam', id: 'exam-' + x.id, examId: x.id, title: x.title, at: Date.now() });
    });
    NOTIF.examOpen = new Set(open.map((x) => x.id));
    try { localStorage.setItem(key, JSON.stringify([...NOTIF.examOpen])); } catch { }
  } catch { }
}

/* Мгновенный SSE-поток уведомлений и конференций (/api/message/events):
   работает на любой странице портала и даже когда пользователь перешёл на другую вкладку браузера. */
function onNotifStreamEvent(ev, d) {
  if (!S.user || !d) return;
  if (ev === 'inbox' && d.item) {
    if (!NOTIF.seen) NOTIF.seen = new Set(NOTIF.items.map((x) => x.id));
    const isNew = !NOTIF.seen.has(d.item.id);
    NOTIF.seen.add(d.item.id);
    if (d.item.type === 'exam' && d.item.examId) {
      if (!NOTIF.examOpen) NOTIF.examOpen = new Set();
      NOTIF.examOpen.add(d.item.examId);
    }
    if (!NOTIF.items.some((x) => x.id === d.item.id)) {
      NOTIF.items = sortNotifs([d.item, ...NOTIF.items]).slice(0, 50);
    }
    if (typeof d.unread === 'number') NOTIF.unread = d.unread;
    else if (isNew) NOTIF.unread += 1;
    if (isNew && !d.item.read) deliver(d.item);
    paintBell(isNew);
    if (NOTIF.modalRefresh) NOTIF.modalRefresh();
    return;
  }
  if (ev === 'inbox_read') {
    NOTIF.unread = 0;
    NOTIF.items.forEach((x) => { x.read = true; });
    paintBell(false);
    if (NOTIF.modalRefresh) NOTIF.modalRefresh();
    return;
  }
  if (ev === 'inbox_clear') {
    if (d.all) {
      NOTIF.items = [];
      NOTIF.unread = 0;
    } else if (d.id) {
      NOTIF.items = NOTIF.items.filter((x) => x.id !== d.id);
      NOTIF.unread = typeof d.unread === 'number' ? d.unread : NOTIF.items.filter((x) => !x.read).length;
    }
    paintBell(false);
    if (NOTIF.modalRefresh) NOTIF.modalRefresh();
    return;
  }
  if (ev === 'conf_live' && d.room && d.room.id) {
    CONF.dismissed.delete(d.room.id);
    const idx = CONF.active.findIndex((c) => c.id === d.room.id);
    if (idx >= 0) CONF.active[idx] = d.room;
    else CONF.active.unshift(d.room);
    paintConfBanner();
    return;
  }
  if (ev === 'conf_update' && d.id) {
    const c = CONF.active.find((x) => x.id === d.id);
    if (c && typeof d.participantCount === 'number') {
      c.participantCount = d.participantCount;
      paintConfBanner();
    }
    return;
  }
  if (ev === 'conf_ended' && d.confId) {
    CONF.active = CONF.active.filter((c) => c.id !== d.confId);
    CONF.dismissed.delete(d.confId);
    paintConfBanner();
    return;
  }
  if (ev === 'dm_msg' || ev === 'dm_read') {
    pollChatUnread();
  }
}
function connectNotifStream() {
  if (!S.token || !S.user || S.user.mustChangePassword || S.user.mustSetup2fa || typeof fetch !== 'function' || typeof AbortController !== 'function') return;
  if (NOTIF.sseAbort) { try { NOTIF.sseAbort.abort(); } catch { } NOTIF.sseAbort = null; }
  if (NOTIF.sseRetry) { clearTimeout(NOTIF.sseRetry); NOTIF.sseRetry = null; }
  const ctrl = new AbortController();
  NOTIF.sseAbort = ctrl;
  fetch(API_BASE + '/api/message/events', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + S.token, Accept: 'text/event-stream' },
    cache: 'no-store',
    signal: ctrl.signal,
  }).then(async (res) => {
    if (res.status === 401 || res.status === 403) return;
    if (!res.ok || !res.body || typeof res.body.getReader !== 'function') throw new Error('SSE ' + res.status);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = 'message';
        const lines = [];
        for (const line of chunk.split(/\r?\n/)) {
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:')) lines.push(line.slice(5).trim());
        }
        if (!lines.length) continue;
        try { onNotifStreamEvent(ev, JSON.parse(lines.join('\n'))); } catch { }
      }
    }
    if (S.token && S.user && !ctrl.signal.aborted) NOTIF.sseRetry = setTimeout(connectNotifStream, 3500);
  }).catch(() => {
    if (S.token && S.user && !ctrl.signal.aborted) NOTIF.sseRetry = setTimeout(connectNotifStream, 5000);
  });
}

function startNotif() {
  if (!S.user || S.user.mustSetup2fa) return;
  if (NOTIF.timer) {
    if (!NOTIF.sseAbort && !S.user.mustChangePassword) connectNotifStream();
    return;
  }
  pollInbox(); pollExams(); pollChatUnread();
  connectNotifStream();
  NOTIF.timer = setInterval(() => { pollInbox(); pollExams(); pollChatUnread(); }, 15000);
}
function stopNotif() {
  if (NOTIF.timer) clearInterval(NOTIF.timer);
  if (NOTIF.sseRetry) clearTimeout(NOTIF.sseRetry);
  if (NOTIF.sseAbort) { try { NOTIF.sseAbort.abort(); } catch { } }
  if (NOTIF.titleTimer) clearInterval(NOTIF.titleTimer);
  Object.assign(NOTIF, { unread: 0, items: [], seen: null, timer: null, examOpen: null, sseAbort: null, sseRetry: null, titleTimer: null, modalRefresh: null });
  CONF.active = [];
  CONF.dismissed.clear();
  CHAT.unread = 0;
  CHAT.activeConfs = [];
  paintTitle();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    stopTitleFlash();
    NOTIF_LIVE_CARDS.forEach((c) => c.resume());
    if (S.user) { pollInbox(); pollChatUnread(); }
  } else {
    NOTIF_LIVE_CARDS.forEach((c) => c.pause());
  }
});
async function clearInbox(id) {
  const payload = id ? { id } : {};
  await api('/inbox/clear', { method: 'POST', body: payload });
  if (id) {
    NOTIF.items = NOTIF.items.filter((x) => x.id !== id);
    NOTIF.unread = NOTIF.items.filter((x) => !x.read).length;
  } else {
    NOTIF.items = [];
    NOTIF.unread = 0;
  }
  paintBell(false);
  if (NOTIF.modalRefresh) NOTIF.modalRefresh();
}
function openInbox() {
  const renderInboxBody = (box, close) => {
    const list = sortNotifs(NOTIF.items);
    const needPermBanner = 'Notification' in window && Notification.permission === 'default';
    const permBanner = needPermBanner
      ? `<div class="inbox-perm" id="inboxPerm">
          <div><b>${t('Уведомления на других вкладках')}</b><span>${t('Разрешите уведомления браузера, чтобы не пропустить экзамены, сообщения и конференции')}</span></div>
          <button class="btn sm pri" type="button" id="inboxPermBtn">${t('Включить')}</button>
        </div>` : '';
    const bar = list.length
      ? `<div class="inbox-bar">
          <span class="inbox-hint">${t('Сначала новые')} · ${list.length}</span>
          <button class="btn sm ghost inbox-clear-btn" type="button" id="inboxClearAll">${svg('trash')}<span>${t('Очистить')}</span></button>
        </div>` : '';
    // уведомление с переходом — кнопка: открывает чат, конференцию, экзамен, предмет или раздел (notifTarget)
    box.innerHTML = permBanner + bar + (list.length
      ? `<div class="inbox">${list.map((n, i) => {
        const x = notifText(n), m = notifMeta(n), go = !!notifTarget(n), tag = go ? 'button' : 'div';
        return `<div class="inbox-row">
          <${tag} class="inbox-it ${n.read ? '' : 'new'} ${go ? 'go' : ''} tone-${m.tone}" ${go ? `type="button" data-n="${i}"` : ''}>
            <span class="inbox-ic">${svg(m.icon)}</span>
            <span class="inbox-c"><b>${esc(x.title)}</b>${x.body ? `<span>${esc(x.body)}</span>` : ''}<small>${esc(fmtWhen(n.at))}</small></span>
          </${tag}>
          ${n.id ? `<button class="inbox-del" type="button" data-n-del="${esc(n.id)}" title="${t('Убрать уведомление')}" aria-label="${t('Убрать уведомление')}">${svg('x')}</button>` : ''}
        </div>`;
      }).join('')}</div>`
      : `<div class="next-empty">${t('Новых уведомлений нет')}</div>`);
    const pb = box.querySelector('#inboxPermBtn');
    if (pb) pb.onclick = async () => {
      if (await askNotifPermission()) {
        setPref('notifPush', true);
        const wrap = box.querySelector('#inboxPerm'); if (wrap) wrap.remove();
        toast(t('Уведомления браузера включены'));
      }
    };
    const clearAllBtn = box.querySelector('#inboxClearAll');
    if (clearAllBtn) clearAllBtn.onclick = async () => {
      clearAllBtn.disabled = true;
      try {
        await clearInbox();
        toast(t('Уведомления очищены'));
      } catch (e) {
        clearAllBtn.disabled = false;
        toast(e.message, true);
      }
    };
    box.querySelectorAll('[data-n]').forEach((b) => (b.onclick = () => { const go = notifTarget(list[+b.dataset.n]); close(); if (go) go(); }));
    box.querySelectorAll('[data-n-del]').forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();
      const id = b.dataset.nDel;
      b.disabled = true;
      try { await clearInbox(id); } catch (err) { b.disabled = false; toast(err.message, true); }
    }));
  };
  let closeRef = null;
  closeRef = modal(t('Уведомления'), '', (box, close) => {
    const refresh = () => {
      if (!box.isConnected) { NOTIF.modalRefresh = null; return; }
      renderInboxBody(box, close);
    };
    NOTIF.modalRefresh = refresh;
    refresh();
    const origClose = close;
    closeRef = () => { if (NOTIF.modalRefresh === refresh) NOTIF.modalRefresh = null; origClose(); };
  });
  if (NOTIF.unread) {
    api('/inbox/read', { method: 'POST', body: {} }).then(() => { NOTIF.unread = 0; NOTIF.items.forEach((x) => { x.read = true; }); paintBell(false); if (NOTIF.modalRefresh) NOTIF.modalRefresh(); }).catch(() => { });
  }
  return closeRef;
}
/* Проверка: крупная карточка уведомления + новый звук (если включён) + уведомление браузера (если включено и разрешено) */
function testNotif() {
  const p = getPrefs(), body = t('Так будут выглядеть уведомления KU Portal');
  showNotifCard({ title: t('Уведомление'), body, icon: 'bell', tone: 'accent' });
  if (p.notifSound) chime('default');
  if (p.notifPush && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(t('Уведомление'), { body, icon: 'icon-192.png', tag: 'ku-test', silent: !!p.notifSound }); } catch { }
  }
}
async function askNotifPermission() {
  if (!('Notification' in window)) { toast(t('Браузер не поддерживает уведомления'), true); return false; }
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') { toast(t('Уведомления запрещены в настройках браузера для этого сайта'), true); return false; }
  const r = await Notification.requestPermission();
  if (r !== 'granted') toast(t('Разрешение не выдано'), true);
  return r === 'granted';
}

/* ------------------------------ Общие блоки ------------------------------ */
/* Верхнее меню. «KU Message» и «Экзамен» открывают отдельные сервисы сразу, без промежуточной страницы.
   Значок и надпись «KU Portal» ведут на главную. */
function navHTML(active) {
  const it = (href, key, icon, label) => `<a href="${href}" data-nav="${key}" class="${active === key ? 'on' : ''}"><span class="ic">${svg(icon)}</span>${t(label)}</a>`;
  return `<nav class="bnav">
    <a class="bnav-brand" href="#/" title="${t('Главная')}">${svg(programOf(S.user).icon)}<b>KU Portal</b></a>
    ${it('#/', 'home', 'home', 'Главная')}
    ${it('#/chats', 'message', 'kumsg', 'KU Message')}
    ${S.user.role === 'staff' ? '' : it('#/exam', 'exam', 'clipboard', 'Экзамен')}
    ${it('#/profile', 'profile', 'user', 'Кабинет')}
  </nav>`;
}
function headHTML() {
  const u = S.user;
  return `
  ${u.demo ? `<div class="demo-notice" role="status">${t('Демо-режим: вымышленные данные, отдельно от рабочих аккаунтов.')}</div>` : ''}
  <div class="hrow">
    <div>
      <div class="hi">${t('Привет,')}</div>
      <div class="nm">${esc(u.firstName)}</div>
    </div>
    <div class="nicons">
      ${bellHTML()}
      <button class="avatar" id="goProfile" title="${t('Кабинет')}">${esc(u.firstName.charAt(0).toUpperCase())}</button>
    </div>
  </div>
  <a class="uni" href="#/">
    <div class="mark brand-mark"><img src="bird-idle.png" alt="" /></div>
    <div class="uname">${esc(programOf(u).name)}</div>
  </a>`;
}
function miniHead(title) {
  return `<div class="mini-top"><a class="back" href="#/">${svg('back')} ${t('Назад')}</a>${S.user ? bellHTML() : ''}</div><h1 class="ptitle">${esc(t(title))}</h1>`;
}

/* ============================ Главная (студент) ============================ */
const KU_SITE_URL = 'https://stikech.github.io/ku-frontend/ku.edu.kz/ru/'; // новый сайт Kozybayev University
/* Нижняя панель со ссылкой на сайт университета — на главной у всех ролей */
function siteCardHTML() {
  return `<a class="news" href="${KU_SITE_URL}" target="_blank" rel="noopener">
        <div class="tg">${svg('tg')}</div>
        <div style="flex:1">
          <b>${t('Сайт Kozybayev University')}</b>
          <span>${t('Новости, объявления и задания')}</span>
        </div>
        <div class="chev">${svg('chev')}</div>
      </a>`;
}
async function viewHome() {
  stopPoll();
  if (S.user.role === 'teacher') return viewHomeT();
  if (S.user.role === 'staff') return viewHomeS();
  currentPage = 'home';
  app.innerHTML = `<div id="confBanner" class="conf-top-slot"></div>${headHTML()}<div id="pagebody" class="dash"><div class="load">${t('Загрузка…')}</div></div>${navHTML('home')}`;
  bindHead();
  paintConfBanner();
  paintChatBadge();
  try {
    const d = await api('/student/dashboard');
    const ring = d.score == null
      ? ringSVG(null)
      : ringSVG(d.score);

    const srvs = [
      // «Экзамен» здесь не дублируем — он есть в главном меню
      ['Рейтинг', 'star', '#/rating'], ['Расписание', 'calendar', '#/schedule'], ['Успеваемость', 'book', '#/grades'],
      ...serviceTiles(S.user),
    ];

    document.getElementById('pagebody').innerHTML = `
      <div class="section-label">${t('Виджеты')}</div>
      <div class="card scorecard">
        <div>
          <div class="stud-fio">${esc(S.user.fio)}</div>
          <div class="stud-group">${esc(d.group)}</div>
          <span class="pill">${t('Общий балл за семестр')}</span>
        </div>
        <div class="ring-wrap">${ring}</div>
      </div>
      ${d.next ? `
      <div class="lesson">
        <div class="subj">${esc(tv(d.next.subject))} (${esc(tv(d.next.type))})</div>
        <div class="dt">${esc(d.next.iso ? fmtDay(d.next.iso, true) : d.next.date)}</div>
        <hr class="rule">
        <div class="row">${esc(t('Время: {v}', { v: d.next.time }))}</div>
        <div class="row">${esc(t('Аудитория: {v}', { v: d.next.room }))}</div>
        <div class="row">${esc(t('Преподаватель: {v}', { v: d.next.teacher }))}</div>
        <div class="foot">${svg('info')} ${t('Следующее занятие в расписании')}</div>
      </div>` : `
      <div class="card" style="border-left:8px solid var(--accent)"><div class="next-empty">${t('Ближайших занятий пока нет.')}<br>${esc(t('Преподаватель ещё не добавил расписание для группы {g}.', { g: d.group }))}</div></div>`}
      <div class="section-label">${t('Сервисы')}</div>
      <div class="srv-grid">
        ${srvs.map((s) => `<button class="srv" data-href="${s[2]}">${svg(s[1])}<span>${t(s[0])}</span></button>`).join('')}
      </div>
      ${siteCardHTML()}`;
    document.querySelectorAll('.srv').forEach((b) => (b.onclick = () => { location.hash = b.dataset.href; }));
  } catch (e) {
    document.getElementById('pagebody').innerHTML = `<div class="load">${esc(e.message)}</div>`;
  }
}
function ringSVG(score) {
  const r = 33, c = 2 * Math.PI * r;
  const val = score == null ? 0 : Math.max(0, Math.min(100, score));
  return `<svg width="84" height="84" viewBox="0 0 84 84">
    <circle cx="42" cy="42" r="${r}" fill="none" stroke="var(--ring-track)" stroke-width="8"/>
    <circle cx="42" cy="42" r="${r}" fill="none" stroke="var(--accent)" stroke-width="8" stroke-linecap="round"
      stroke-dasharray="${(c * val) / 100} ${c}" transform="rotate(-90 42 42)"/>
    <text x="42" y="49" text-anchor="middle" class="ring-val ${score == null ? 'ring-val-null' : ''}">${score == null ? '—' : score}</text>
  </svg>`;
}
function bindHead() {
  const p = document.getElementById('goProfile');
  if (p) p.onclick = () => { location.hash = '#/profile'; };
}

/* ============================ Главная (преподаватель) ============================ */
async function viewHomeT() {
  currentPage = 'home';
  app.innerHTML = `<div id="confBanner" class="conf-top-slot"></div>${headHTML()}<div id="pagebody" class="dash"><div class="load">${t('Загрузка…')}</div></div>${navHTML('home')}`;
  bindHead();
  paintConfBanner();
  paintChatBadge();
  try {
    const d = await api('/teacher/subjects');
    const srvs = [
      // «Экзамен» — в главном меню; «Добавить занятие» убрано (ревью п.8): группы преподавателю назначает администратор
      ['Оценки', 'star', '#/t/grades'], ['Посещаемость', 'check', '#/t/attendance'], ['Расписание', 'calendar', '#/schedule'],
      ...serviceTiles(S.user), // клубы и общежитие — только если администратор назначил; «Сообщения» — в верхнем меню
    ];
    document.getElementById('pagebody').innerHTML = `
      <div class="section-label">${t('Виджеты')}</div>
      <div class="card scorecard wide">
        <div>
          <div class="stud-fio">${esc(S.user.fio)}</div>
          <div class="stud-group">${t('Преподаватель')}</div>
          <span class="pill">${t('Кабинет преподавателя')}</span>
        </div>
        <div class="ring-wrap" style="text-align:center">
          <div style="font-size:calc(32px * var(--fs));font-weight:800;color:var(--accent-deep)">${d.items.length}</div>
          <div class="tx">${t('предметов')}</div>
        </div>
      </div>
      <div class="section-label">${t('Сервисы')}</div>
      <div class="srv-grid">
        ${srvs.map((s) => `<button class="srv" data-href="${s[2]}">${svg(s[1])}<span>${t(s[0])}</span></button>`).join('')}
      </div>
      ${siteCardHTML()}`;
    document.querySelectorAll('.srv').forEach((b) => (b.onclick = () => { location.hash = b.dataset.href; }));
  } catch (e) {
    document.getElementById('pagebody').innerHTML = `<div class="load">${esc(e.message)}</div>`;
  }
}

/* ============================ Главная (сотрудник: менеджер, руководитель клуба) ============================ */
function viewHomeS() {
  const tiles = serviceTiles(S.user);
  app.innerHTML = `${headHTML()}<div id="pagebody" class="dash">
      <div class="section-label">${t('Виджеты')}</div>
      <div class="card scorecard wide">
        <div>
          <div class="stud-fio">${esc(S.user.fio)}</div>
          <div class="stud-group">${esc(roleLabel(S.user))}</div>
          <span class="pill">${t('Кабинет сотрудника')}</span>
        </div>
      </div>
      <div class="section-label">${t('Сервисы')}</div>
      ${tiles.length ? `<div class="srv-grid">${tiles.map((s) => `<button class="srv" data-href="${s[2]}">${svg(s[1])}<span>${t(s[0])}</span></button>`).join('')}</div>`
        : `<div class="card next-empty">${t('Администратор портала ещё не назначил вам обязанности. Когда назначит — здесь появятся клубы или общежитие.')}</div>`}
      ${siteCardHTML()}
    </div>${navHTML('home')}`;
  bindHead();
  document.querySelectorAll('.srv').forEach((b) => (b.onclick = () => { location.hash = b.dataset.href; }));
}

/* ============================ Расписание ============================ */
async function viewSchedule() {
  stopPoll();
  app.innerHTML = `${miniHead('Расписание')}<div id="pagebody"><div class="load">${t('Загрузка…')}</div></div>${navHTML()}`;
  try {
    const d = await api('/schedule');
    if (!d.items.length) {
      document.getElementById('pagebody').innerHTML = `<div class="card next-empty">${t('Занятий пока нет.')}</div>`;
      return;
    }
    const byDay = {};
    d.items.forEach((r) => { (byDay[r.day] = byDay[r.day] || []).push(r); });
    document.getElementById('pagebody').innerHTML = Object.keys(byDay).map((day) => `
      <div class="dayhead">${esc(weekdayName(Number(day)))}</div>
      ${byDay[day].map((r) => `
      <div class="card lesson" style="margin-bottom:10px">
        <div class="subj">${esc(tv(r.subject))} (${esc(tv(r.type))})</div>
        <hr class="rule">
        <div class="row">${esc(t('Время: {v}', { v: r.start + ' - ' + r.end }))}</div>
        <div class="row">${esc(t('Аудитория: {v}', { v: r.room || '—' }))}</div>
        <div class="row">${S.user.role === 'student' ? esc(t('Преподаватель: {v}', { v: r.teacher })) : esc(t('Группа: {v}', { v: r.group }))}</div>
      </div>`).join('')}`).join('');
  } catch (e) { document.getElementById('pagebody').innerHTML = `<div class="load">${esc(e.message)}</div>`; }
}

/* ============================ Оценки / Рейтинг ============================ */
async function viewGrades() {
  stopPoll();
  app.innerHTML = `${miniHead('Успеваемость')}<div id="pagebody"><div class="load">${t('Загрузка…')}</div></div>${navHTML()}`;
  try {
    const d = await api('/grades');
    document.getElementById('pagebody').innerHTML = `
      <div class="card scorecard">
        <div>
          <div class="stud-fio">${d.avg == null ? t('Оценок пока нет') : t('Средний балл')}</div>
          <div class="stud-group">${t('Общий балл за семестр')}</div>
        </div>
        <div class="ring-wrap">${ringSVG(d.avg)}</div>
      </div>
      <div class="card">
        ${d.items.length ? d.items.map((g) => `
          <div class="lstrow" style="cursor:default">
            <div>${esc(tv(g.subject))}<div class="tx">${esc(g.teacher)} · ${esc(fmtDay(g.date))}</div></div>
            <div class="r" style="color:var(--accent-deep);font-weight:700">${g.score}</div>
          </div>`).join('') : `<div class="next-empty">${t('Оценки появятся, когда преподаватель выставит их.')}</div>`}
      </div>`;
  } catch (e) { document.getElementById('pagebody').innerHTML = `<div class="load">${esc(e.message)}</div>`; }
}
function shortFio(fio) {
  const parts = String(fio || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]} ${parts[1].charAt(0).toUpperCase()}.`;
  return parts[0] || '';
}
function ratingTone(score) {
  if (score == null) return 'none';
  return score >= 75 ? 'good' : score >= 50 ? 'mid' : 'low';
}
function fmtRatingScore(score) {
  if (score == null) return '—';
  const n = Math.round(Number(score) * 10) / 10;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}
function ratingRingSVG(score) {
  const r = 34, c = 2 * Math.PI * r;
  const val = score == null ? 0 : Math.max(0, Math.min(100, Number(score)));
  const tone = ratingTone(score);
  return `<svg class="rt-ring rt-${tone}" width="88" height="88" viewBox="0 0 88 88" aria-label="${esc(score == null ? '—' : String(val))}">
    <circle cx="44" cy="44" r="${r}" fill="none" class="rt-ring-track" stroke-width="9.5"/>
    ${score == null ? '' : `<circle cx="44" cy="44" r="${r}" fill="none" class="rt-ring-arc" stroke-width="9.5" stroke-linecap="round"
      stroke-dasharray="${(c * val) / 100} ${c}" transform="rotate(-90 44 44)"/>`}
    <text x="44" y="51" text-anchor="middle" class="rt-ring-val ${score == null ? 'rt-ring-null' : ''}">${esc(fmtRatingScore(score))}</text>
  </svg>`;
}
function openRatingSubjectModal(sub) {
  const tone = ratingTone(sub.score);
  const totalPct = sub.score == null ? 0 : Math.max(0, Math.min(100, Number(sub.score)));
  const weeks = Array.isArray(sub.weeks) && sub.weeks.length === 15
    ? sub.weeks
    : Array.from({ length: 15 }, (_, idx) => ({ week: idx + 1, score: null, date: null, count: 0 }));
  const gradedWeeks = weeks.filter((w) => w.score != null).length;
  const weeksHTML = weeks.map((w) => {
    const wt = ratingTone(w.score);
    const pct = w.score == null ? 0 : Math.max(0, Math.min(100, Number(w.score)));
    const tip = w.date ? ` title="${esc(fmtDay(w.date))}"` : '';
    return `<div class="rt-wk${w.score != null ? ' has-score' : ''}"${tip}>
      <div class="rt-wk-row">
        <span class="rt-wk-lbl">${esc(t('Неделя {n}', { n: w.week }))}</span>
        <span class="rt-wk-val rt-${wt}">${w.score == null ? '<span class="rt-wk-dash">-</span>' : esc(fmtRatingScore(w.score))}</span>
      </div>
      <div class="rt-bar rt-wk-bar rt-${wt}"><i style="width:${pct}%"></i></div>
    </div>`;
  }).join('');

  const ov = document.createElement('div');
  ov.className = 'mdl-ov rt-sheet-ov';
  ov.innerHTML = `<div class="mdl rt-sheet" role="dialog" aria-modal="true" aria-label="${esc(tv(sub.name))}">
    <div class="rt-handle" aria-hidden="true"></div>
    <div class="rt-sh-h">
      <b>${esc(tv(sub.name))}</b>
      <button type="button" class="mdl-x rt-sh-x" data-x aria-label="${t('Закрыть')}">${svg('x')}</button>
    </div>
    <div class="rt-sh-b">
      <div class="rt-sh-meta">
        <div class="rt-sh-teach-lbl">${t('Преподаватель:')}</div>
        <div class="rt-sh-teach">${esc(sub.teacher || '—')}</div>
      </div>
      <div class="rt-sh-sec">
        <span>${t('Рейтинги за неделю:')}</span>
        <span class="rt-sh-count">${esc(t('Оценено недель: {n} из 15', { n: gradedWeeks }))}</span>
      </div>
      <div class="rt-weeks">${weeksHTML}</div>
    </div>
    <div class="rt-sh-foot">
      <div class="rt-total-box">
        <div class="rt-total-row">
          <div class="rt-info">
            <div class="rt-total-title">${t('Общая оценка')}</div>
            <div class="rt-total-sub">${sub.score == null ? t('Оценок пока нет') : esc(t('Оценено недель: {n} из 15', { n: gradedWeeks }))}</div>
          </div>
          <div class="rt-score rt-${tone}">
            ${sub.score == null
              ? '<span class="rt-dash">—</span>'
              : `<span class="rt-num">${esc(fmtRatingScore(sub.score))}</span>`}
          </div>
        </div>
        <div class="rt-bar rt-total-bar rt-${tone}"><i style="width:${totalPct}%"></i></div>
      </div>
    </div>
  </div>`;
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  const close = () => {
    ov.remove();
    document.removeEventListener('keydown', onKey);
    document.body.style.overflow = prevOverflow;
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  ov.addEventListener('click', (e) => { if (e.target === ov || e.target.closest('[data-x]')) close(); });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(ov);
}
function openGroupRatingModal(d) {
  const rowsHTML = d.rows && d.rows.length
    ? d.rows.map((r) => `
      <div class="lstrow ${r.id === S.user.id ? 'me' : ''}" style="cursor:default">
        <div>${r.pos}. ${esc(r.fio)}${r.online ? `<span class="online-dot" title="${t('В сети')}"></span>` : ''}</div>
        <div class="r" style="color:var(--accent-deep);font-weight:700">${r.avg == null ? '—' : esc(fmtRatingScore(r.avg))}</div>
      </div>`).join('')
    : `<div class="next-empty">${t('В группе пока нет студентов.')}</div>`;
  modal(t('Рейтинг группы'), `
    <div class="tx" style="margin-bottom:10px">${esc(t('Группа {g}', { g: d.group }))} · ${d.selfPos ? esc(t('Вы на {n}-м месте из {total}', { n: d.selfPos, total: d.total })) : esc(t('Пока нет оценок в группе'))}</div>
    ${d.selfHidden ? `<div class="tx" style="margin-bottom:10px">${t('Вы скрыты из рейтинга: одногруппники вас не видят. Изменить — Кабинет → Конфиденциальность.')}</div>` : ''}
    <div>${rowsHTML}</div>`);
}
async function viewRating() {
  stopPoll();
  app.innerHTML = `
    <div class="rt-head">
      <a class="rt-back" href="#/" aria-label="${t('Назад')}">${svg('back')}</a>
      <h1 class="rt-title">${esc(t('Рейтинг'))}</h1>
      ${S.user ? bellHTML() : ''}
    </div>
    <div id="pagebody" class="rt-page"><div class="load">${t('Загрузка…')}</div></div>
    ${navHTML()}`;
  try {
    const d = await api('/rating');
    const subjects = Array.isArray(d.subjects) ? d.subjects : [];
    const cardsHTML = subjects.length
      ? `<div class="rt-list">${subjects.map((s, idx) => {
        const tone = ratingTone(s.score);
        const pct = s.score == null ? 0 : Math.max(0, Math.min(100, Number(s.score)));
        return `<button type="button" class="card rt-card" data-rt-idx="${idx}">
          <div class="rt-row">
            <div class="rt-info">
              <div class="rt-name">${esc(tv(s.name))}</div>
              ${s.score == null ? `<div class="rt-empty">${t('Оценок пока нет')}</div>` : ''}
            </div>
            <div class="rt-right">
              <div class="rt-score rt-${tone}">
                ${s.score == null
                  ? '<span class="rt-dash">—</span>'
                  : `<span class="rt-num">${esc(fmtRatingScore(s.score))}</span><span class="rt-slash">/</span>`}
              </div>
              <span class="rt-go" aria-hidden="true">${svg('chev')}</span>
            </div>
          </div>
          <div class="rt-bar rt-${tone}"><i style="width:${pct}%"></i></div>
        </button>`;
      }).join('')}</div>`
      : `<div class="card next-empty">${t('Предметов пока нет.')}</div>`;

    const groupSub = d.selfPos
      ? `${t('Группа {g}', { g: d.group })} · ${t('Вы на {n}-м месте из {total}', { n: d.selfPos, total: d.total })}`
      : `${t('Группа {g}', { g: d.group })} · ${t('Пока нет оценок в группе')}`;

    document.getElementById('pagebody').innerHTML = `
      <div class="card rt-hero">
        <div class="rt-hero-info">
          <div class="rt-fio">${esc(shortFio(S.user.fio))}</div>
          <div class="rt-group">${esc(d.group || S.user.group || '')}</div>
          <span class="rt-pill">${t('Общий балл за семестр')}</span>
        </div>
        <div class="ring-wrap">${ratingRingSVG(d.selfAvg)}</div>
      </div>
      ${cardsHTML}
      <button type="button" class="card rt-group-card" id="openGroupRating">
        <div class="rt-info">
          <div class="rt-group-title">${t('Рейтинг группы')}</div>
          <div class="rt-group-sub">${esc(groupSub)}</div>
        </div>
        <span class="rt-go" aria-hidden="true">${svg('chev')}</span>
      </button>`;

    document.querySelectorAll('[data-rt-idx]').forEach((btn) => {
      btn.onclick = () => {
        const sub = subjects[Number(btn.dataset.rtIdx)];
        if (sub) openRatingSubjectModal(sub);
      };
    });
    const grpBtn = document.getElementById('openGroupRating');
    if (grpBtn) grpBtn.onclick = () => openGroupRatingModal(d);
  } catch (e) { document.getElementById('pagebody').innerHTML = `<div class="load">${esc(e.message)}</div>`; }
}

/* ============================ Экзамен → Онлайн-экзамен ============================ */
/*
 * Раздел «Экзамен» — вход в сервис «Онлайн-экзамен» (github.com/StephCurrysvg/exam-sync),
 * встроенный в этот же сервер по адресу /exam-sync/ (exam-sync/handler.js).
 * Сайт экзаменов показывает кнопку «KU Portal» для возврата сюда (параметры from/back).
 */
const EXAM_SYNC_PATH = API_BASE + '/exam-sync/'; // онлайн-экзамен живёт на сервере портала
I.monitor = '<rect x="3.5" y="4.5" width="17" height="11.5" rx="2"/><path d="M8.5 20h7M12 16v4"/><path d="m9.2 10.4 1.9 1.9 3.8-3.9"/>';
const EXAM_COLOR = { ku: 'incampus', arizona: 'intl' }; // палитра портала → цвет онлайн-экзамена
function examLaunchUrl() {
  const u = new URL(EXAM_SYNC_PATH, location.origin);
  u.searchParams.set('from', 'ku-portal');
  u.searchParams.set('back', serviceReturnUrl()); // возвращаем на страницу, откуда открыли сервис
  u.searchParams.set('lang', getLang()); // язык интерфейса — и в онлайн-экзамене
  // Оформление портала целиком: цвет (с учётом «Авто»), режим, размер текста, «меньше анимации».
  // Kozybayev → inCampus, Arizona → «Международный кампус», остальные палитры в экзамене называются так же.
  const th = resolvedTheme();
  u.searchParams.set('theme', EXAM_COLOR[th.palette] || th.palette);
  u.searchParams.set('mode', th.mode || 'light'); // всегда явно: иначе «Авто» в экзамене включит тёмный inCampus при светлом портале
  u.searchParams.set('fs', th.fs || 'md');
  u.searchParams.set('still', th.still ? '1' : '0');
  return u.href;
}
function examTransition(href) {
  appTransition(href, 'exam');
}
let appTransitionOverlay = null;
function showAppTransition(service) {
  if (appTransitionOverlay) return appTransitionOverlay;
  const isExam = service === 'exam';
  const title = isExam ? t('Переходим в сервис экзаменов') : t('Переходим в мессенджер университета');
  const subtitle = isExam ? t('Загрузка…') : t('Открываем KU Message…');
  const icon = isExam ? 'clipboard' : 'kumsg';
  const overlay = document.createElement('div');
  overlay.className = 'oe-ov';
  overlay.setAttribute('role', 'status');
  overlay.setAttribute('aria-live', 'polite');
  overlay.innerHTML = `<div class="oe-ov-in"><div class="oe-bridge"><span class="oe-app ku">${svg('logo')}</span><span class="oe-track"><i></i></span><span class="oe-app ex">${svg(icon)}</span></div><div class="oe-ov-t">${esc(title)}</div><div class="oe-ov-s">${esc(subtitle)}</div></div>`;
  document.body.appendChild(overlay);
  appTransitionOverlay = overlay;
  requestAnimationFrame(() => overlay.classList.add('on'));
  return overlay;
}
function hideAppTransition() {
  if (appTransitionOverlay) appTransitionOverlay.remove();
  appTransitionOverlay = null;
}
/* Переход в отдельный сервис с экраном загрузки на время подготовки входа. */
function appTransition(href, service) {
  showAppTransition(service);
  location.assign(href);
}
/* «Экзамен» в меню — сразу переход в онлайн-экзамен (ревью п.1: без промежуточной страницы).
   Адрес в истории меняется на главную, чтобы «Назад» из экзамена не открывал его снова. */
async function viewExam() {
  stopPoll();
  history.replaceState(null, '', '#/');
  viewHome();
  showAppTransition('exam');
  try {
    const { code } = await api('/exam/handoff', { method: 'POST', body: {} });
    const launch = new URL(examLaunchUrl());
    launch.hash = new URLSearchParams({ portal: code }).toString();
    examTransition(launch.href);
  } catch (e) { hideAppTransition(); toast(e.message, true); }
}

/* ============================ Заглушки ============================ */
function viewStub(name) {
  app.innerHTML = `
    ${miniHead(name)}
    <div class="stub">${svg('building')}<b>${esc(t(name))}</b>${t('Раздел в разработке.')}<br>${t('Скоро здесь появятся сервисы университета.')}</div>
    ${navHTML()}`;
}

/* ============================ Роутер ============================ */
let askedNewPassword = false;
let requiredMfaScreenOpen = false;
function route() {
  stopPoll();
  currentPage = '';
  applyTheme(); // цвета пользователя; до входа и после выхода — KU
  const resetMatch = /^#\/reset\/([0-9a-f]{48})$/.exec(location.hash); // ссылка из письма восстановления (public/auth.js)
  if (resetMatch && !S.user) { stopNotif(); return viewReset(resetMatch[1]); }
  if (!S.user) { requiredMfaScreenOpen = false; stopNotif(); return location.hash === '#/forgot' ? viewForgot() : viewAuth(); }
  const h = location.hash.replace(/^#\/?/, '');
  const parts = h.split('/').filter(Boolean);
  // пароль сброшен администратором — сначала свой пароль вместо временного
  // сервер до смены пароля отвечает только кабинету (MUST_CHANGE_ALLOWED в server.js)
  if (S.user.mustChangePassword) {
    if (!askedNewPassword) {
      askedNewPassword = true;
      setTimeout(() => { toast(t('Пароль выдан администратором — задайте свой')); changePasswordDlg(() => route()); }, 300);
    }
    return viewProfile('security');
  }
  if (S.user.mustSetup2fa) {
    stopNotif();
    if (!requiredMfaScreenOpen) showRequiredMfaSetup();
    return;
  }
  requiredMfaScreenOpen = false;
  startNotif();
  switch (parts[0]) {
    case undefined: return viewHome();
    case 'schedule': return S.user.role === 'staff' ? viewHome() : viewSchedule();
    case 'grades': return S.user.role === 'teacher' ? viewTGrades() : S.user.role === 'student' ? viewGrades() : viewHome();
    case 'rating': return S.user.role === 'student' ? viewRating() : viewHome();
    case 'exam': return S.user.role === 'staff' ? viewHome() : viewExam(); // старые адреса #/exam/... (комнаты очереди) тоже ведут сюда
    case 'chats': case 'chat': return viewMessage(); // KU Message — отдельное приложение (public/message-launch.js, ku-message/)
    case 'help': return S.user.role === 'teacher' ? viewHelp() : viewHome(); // обращения преподавателя (public/services.js)
    case 'clubs': // клубы — студентам и руководителям клубов
      if (S.user.role !== 'student' && !leadsClubs(S.user)) return viewHome();
      return viewClubs(parts[1] ? decodeURIComponent(parts[1]) : '');
    case 't':
      if (S.user.role !== 'teacher') return viewHome();
      if (parts[1] === 'grades') return viewTGrades(); // #/t/schedule («Добавить занятие») убран — ведёт на главную
      if (parts[1] === 'attendance') return viewTAttendance();
      return viewHome(); // #/t/queue, #/t/room/... — бывшая очередь
    case 'profile': return viewProfile(parts[1]);
    case 'settings': return viewProfile(parts[1]); // старые адреса настроек — теперь это личный кабинет
    case 'admin': // админ-панель — отдельная страница (admin/), вход по сеансу портала
      if (!permsOf(S.user).admin && !permsOf(S.user).groupAdminGroups?.length) return viewHome();
      location.href = (window.KU_BASE_PATH || '') + '/admin/'; return;
    case 'results': // учебная база — отдельная страница, вход в неё по сеансу портала
      if (!seesResults(S.user)) return viewHome();
      location.href = (window.KU_BASE_PATH || '') + '/results/'; return;
    case 'dorm': return S.user.role === 'student' || permsOf(S.user).dorm ? viewDorm() : viewHome(); // public/campus.js
    case 'voting': return viewVoting(); // опросы (public/services.js, server/polls.js)
    case 'stub': return viewStub(parts[1] ? decodeURIComponent(parts.slice(1).join('/')) : '');
    default: return viewHome();
  }
}
function serviceReturnUrl() {
  const route = location.hash.replace(/^#\/?/, '').split('/')[0];
  const fallback = ['chats', 'chat', 'exam'].includes(route) ? '#/' : (location.hash || '#/');
  return location.origin + location.pathname + location.search + fallback;
}
// Общие обработчики: колокольчик на любой странице, баннер активной конференции на главной, SSO-переходы в сервисы.
document.addEventListener('click', (event) => {
  const bell = event.target.closest('[data-bell]');
  if (bell && S.user && !S.user.mustSetup2fa) { event.preventDefault(); openInbox(); return; }
  const join = event.target.closest('[data-conf-join]');
  if (join && S.user && !S.user.mustChangePassword && !S.user.mustSetup2fa) {
    event.preventDefault();
    const id = join.dataset.confJoin;
    if (id) openMessage(false, '/conf/' + encodeURIComponent(id));
    return;
  }
  const dismiss = event.target.closest('[data-conf-dismiss]');
  if (dismiss) {
    event.preventDefault();
    const id = dismiss.dataset.confDismiss;
    if (id) { CONF.dismissed.add(id); paintConfBanner(); }
    return;
  }
  const link = event.target.closest('a[data-nav="message"], a[data-nav="exam"]');
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (!S.user || S.user.mustChangePassword) return;
  event.preventDefault();
  if (link.dataset.nav === 'message') viewMessage();
  else viewExam();
});
window.addEventListener('hashchange', route);
(async function init() {
  if (S.token) {
    try { S.user = (await api('/me')).user; }
    catch { S.token = null; localStorage.removeItem('ku_token'); }
  }
  if (!location.hash) location.hash = '#/';
  route();
})();
