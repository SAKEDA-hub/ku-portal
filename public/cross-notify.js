(function () {
  'use strict';

  /* Единый кросс-портальный центр уведомлений для /exam-sync/, /results/ и /admin/.
   * Работает поверх сессии KU Portal (localStorage ku_token / kum_token):
   * принимает SSE /api/message/events и опрашивает /api/inbox, чтобы уведомления о начале
   * конференции, открытии экзамена, сообщениях и оценках приходили мгновенно на любом портале. */

  const BASE = (window.KU_BASE_PATH || '').replace(/\/+$/, '');
  const API_ROOT = (window.KU_API_BASE || window.API_BASE || BASE || '').replace(/\/+$/, '');
  const APP_ROOT = location.origin + BASE;

  const DICT = {
    'Уведомления': ['Notifications', 'Хабарландырулар'],
    'Уведомление': ['Notification', 'Хабарландыру'],
    'Конференция началась': ['Conference started', 'Конференция басталды'],
    'Экзамен открыт': ['Exam is open', 'Емтихан ашылды'],
    'Новое сообщение': ['New message', 'Жаңа хабарлама'],
    'Новый материал': ['New material', 'Жаңа материал'],
    'Новое задание': ['New assignment', 'Жаңа тапсырма'],
    'Срок задания изменён': ['Assignment due date changed', 'Тапсырма мерзімі өзгертілді'],
    'Новая оценка': ['New grade', 'Жаңа баға'],
    'Изменение в расписании': ['Schedule change', 'Кесте өзгерісі'],
    'Новый вход в аккаунт': ['New account sign-in', 'Аккаунтқа жаңа кіру'],
    'Заявка принята': ['Application accepted', 'Өтінім қабылданды'],
    'Заявка отклонена': ['Application declined', 'Өтінім қабылданбады'],
    'Ответ на обращение': ['Reply to request', 'Өтінішке жауап'],
    'Обращение в общежитие': ['Dormitory request', 'Жатақханаға өтініш'],
    'Подключиться': ['Join', 'Қосылу'],
    'Перейти к экзамену': ['Go to exam', 'Емтиханға өту'],
    'Открыть': ['Open', 'Ашу'],
    'Закрыть': ['Close', 'Жабу'],
    'Очистить': ['Clear', 'Тазалау'],
    'Сначала новые': ['Newest first', 'Алдымен жаңалары'],
    'Новых уведомлений нет': ['No notifications yet', 'Жаңа хабарландырулар жоқ'],
    'Убрать уведомление': ['Remove notification', 'Хабарландыруды өшіру'],
    'Уведомления на других вкладках': ['Notifications in other tabs', 'Басқа қойындылардағы хабарландырулар'],
    'Разрешите уведомления браузера, чтобы не пропустить экзамены, сообщения и конференции': [
      'Allow browser notifications so you never miss exams, messages, or conferences',
      'Емтихандарды, хабарламаларды және конференцияларды өткізіп алмау үшін браузер хабарландыруларына рұқсат беріңіз',
    ],
    'Включить': ['Enable', 'Қосу'],
    'Принята': ['Accepted', 'Қабылданды'],
    'Принято': ['Accepted', 'Қабылданды'],
    'В работе': ['In progress', 'Өңделуде'],
    'Выполнена': ['Completed', 'Орындалды'],
    'Решено': ['Resolved', 'Шешілді'],
    'Отклонена': ['Declined', 'Қабылданбады'],
    'Отклонено': ['Declined', 'Қабылданбады'],
  };

  function getLang() {
    try {
      const l = sessionStorage.getItem('edu-lang-ku')
        || localStorage.getItem('edu-lang')
        || localStorage.getItem('ku_lang')
        || document.documentElement.lang
        || 'ru';
      return l === 'en' || l === 'kk' ? l : 'ru';
    } catch { return 'ru'; }
  }
  function tr(ru) {
    const l = getLang();
    if (l === 'ru') return ru;
    const row = DICT[ru];
    return row ? row[l === 'en' ? 0 : 1] : ru;
  }

  const ICONS = {
    bell: '<path d="M6.2 10.2a5.8 5.8 0 1 1 11.6 0c0 2.9.7 4.5 1.4 5.3.4.4.1 1.1-.5 1.1H5.3c-.6 0-.9-.7-.5-1.1.7-.8 1.4-2.4 1.4-5.3z"/><path d="M10.4 19.7a1.9 1.9 0 0 0 3.2 0"/>',
    video: '<rect x="3.5" y="6.5" width="12.5" height="11" rx="2.4"/><path d="M16 10l4.5-2.6v9.2L16 14"/>',
    headphones: '<path d="M4.5 14v-2a7.5 7.5 0 0 1 15 0v2"/><rect x="3.5" y="13.5" width="3.5" height="6" rx="1.5"/><rect x="17" y="13.5" width="3.5" height="6" rx="1.5"/>',
    users: '<circle cx="9" cy="8.5" r="3"/><path d="M3.8 19a5.2 5.2 0 0 1 10.4 0"/><circle cx="16.5" cy="9.5" r="2.3"/><path d="M15.8 18.8h4.5a3.7 3.7 0 0 0-3.8-3.8"/>',
    clipboard: '<path d="M5.5 4.7h13a1.5 1.5 0 0 1 1.5 1.5v13.3a1.5 1.5 0 0 1-1.5 1.5h-13a1.5 1.5 0 0 1-1.5-1.5V6.2a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M9 3h6v3.4H9z"/><path d="M8.7 13.4l2.2 2.2 4.4-4.6"/>',
    chat: '<path d="M4.5 6.5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H10l-4.5 3.5v-3.5h-1z"/>',
    book: '<path d="M12 6.6C10.5 5.1 8.6 4.3 6.2 4.3c-1.1 0-2 .2-2.7.5v13.4c.8-.3 1.7-.5 2.7-.5 2.4 0 4.3.9 5.8 2.4 1.5-1.5 3.4-2.4 5.8-2.4 1 0 1.9.2 2.7.5V4.8c-.8-.3-1.7-.5-2.7-.5-2.4 0-4.3.9-5.8 2.4z"/><path d="M12 6.6v13.5"/>',
    star: '<path d="M12 3.5l2.6 5.4 6 .8-4.3 4.2 1 6-5.3-2.8-5.3 2.8 1-6-4.3-4.2 6-.8z"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M8 3.3v3.4M16 3.3v3.4M3.5 10.2h17"/>',
    flag: '<path d="M5.5 20V4.5m0 0h11l-2.3 4.2 2.3 4.3h-11"/>',
    building: '<path d="M5 20.5V5a1.5 1.5 0 0 1 1.5-1.5h11A1.5 1.5 0 0 1 19 5v15.5M3.5 20.5h17M9 8h1.5M13.5 8H15M9 12h1.5M13.5 12H15M10.5 20.5v-4h3v4"/>',
    info: '<circle cx="12" cy="12" r="8.6"/><path d="M12 11v5"/><path d="M12 8v.01"/>',
    shield: '<path d="M12 3.5 5 6.3v5.2c0 4.3 3 7.6 7 9 4-1.4 7-4.7 7-9V6.3z"/>',
    trash: '<path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.9 12.2c.1.8.7 1.3 1.5 1.3h6.2c.8 0 1.4-.5 1.5-1.3L17.5 7"/>',
    x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    chev: '<path d="M9.5 6.5l5.5 5.5-5.5 5.5"/>',
  };
  const svg = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.bell}</svg>`;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const STATUS_TEXT = { new: 'Принята', work: 'В работе', done: 'Выполнена', rejected: 'Отклонена' };
  const HELP_STATUS = { new: 'Принято', work: 'В работе', done: 'Решено', rejected: 'Отклонено' };

  const state = {
    token: '',
    items: [],
    unread: 0,
    seen: null,
    pollTimer: null,
    sseAbort: null,
    sseRetry: null,
    titleTimer: null,
    titleBase: document.title || 'KU Portal',
    modalOv: null,
    modalBody: null,
    liveCards: new Set(),
    observer: null,
    started: false,
  };

  function getPortalToken() {
    try { return localStorage.getItem('ku_token') || localStorage.getItem('kum_token') || ''; }
    catch { return ''; }
  }
  function sortNotifs(list) {
    return (Array.isArray(list) ? list : []).slice().sort((a, b) => (Number(b && b.at) || 0) - (Number(a && a.at) || 0));
  }
  function fmtWhen(ts) {
    if (!ts) return '—';
    const loc = { en: 'en-GB', kk: 'kk-KZ' }[getLang()] || 'ru-RU';
    try { return new Date(ts).toLocaleString(loc, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); }
    catch { return ''; }
  }
  function isInsideActiveExam() {
    if (!location.pathname.includes('/exam-sync')) return false;
    return !!document.querySelector('.run-bar, .qcard, .tm-bar, [data-run-submit]');
  }

  function notifText(n) {
    if (n.type === 'conf') {
      const subj = n.subj || '';
      const title = n.title || '';
      const body = subj && title && !title.toLowerCase().includes(subj.toLowerCase()) ? `${subj} — ${title}` : (title || subj);
      return { title: tr('Конференция началась'), body };
    }
    if (n.type === 'exam') return { title: tr('Экзамен открыт'), body: n.title || '' };
    if (n.type === 'msg') return { title: tr('Новое сообщение'), body: [n.from, n.text].filter(Boolean).join(': ') };
    if (n.type === 'material') return { title: tr('Новый материал'), body: [n.subject, n.title].filter(Boolean).join(' — ') };
    if (n.type === 'task') return { title: tr(n.moved ? 'Срок задания изменён' : 'Новое задание'), body: [n.subject, n.title].filter(Boolean).join(' — ') };
    if (n.type === 'grade') return { title: tr('Новая оценка'), body: [n.subject, n.score].filter((v) => v != null && v !== '').join(' — ') };
    if (n.type === 'schedule') return { title: tr('Изменение в расписании'), body: [n.subject, n.start, n.room].filter(Boolean).join(' · ') };
    if (n.type === 'club') return { title: tr(n.accepted ? 'Заявка принята' : 'Заявка отклонена'), body: n.club || '' };
    if (n.type === 'help') return { title: tr('Ответ на обращение'), body: [tr(HELP_STATUS[n.status] || ''), n.reply].filter(Boolean).join(' · ') };
    if (n.type === 'dorm') return { title: tr('Обращение в общежитие'), body: [tr(STATUS_TEXT[n.status] || ''), n.category || '', n.reply].filter(Boolean).join(' · ') };
    if (n.type === 'login') return { title: tr('Новый вход в аккаунт'), body: [n.device, n.ip].filter(Boolean).join(' · ') };
    return { title: tr('Уведомление'), body: n.title || '' };
  }
  function notifMeta(n) {
    if (n.type === 'conf') return { icon: n.kind === 'audio_lecture' ? 'headphones' : n.kind === 'practice' ? 'users' : 'video', tone: 'live', action: tr('Подключиться') };
    if (n.type === 'exam') return { icon: 'clipboard', tone: 'warn', action: tr('Перейти к экзамену') };
    if (n.type === 'msg') return { icon: 'chat', tone: 'accent', action: tr('Открыть') };
    if (n.type === 'material') return { icon: 'book', tone: 'accent', action: tr('Открыть') };
    if (n.type === 'task') return { icon: 'clipboard', tone: 'warn', action: tr('Открыть') };
    if (n.type === 'grade') return { icon: 'star', tone: 'ok', action: tr('Открыть') };
    if (n.type === 'schedule') return { icon: 'calendar', tone: 'warn', action: tr('Открыть') };
    if (n.type === 'club') return { icon: 'flag', tone: n.accepted ? 'ok' : 'accent', action: tr('Открыть') };
    if (n.type === 'dorm') return { icon: 'building', tone: 'accent', action: tr('Открыть') };
    if (n.type === 'help') return { icon: 'info', tone: 'accent', action: tr('Открыть') };
    if (n.type === 'login') return { icon: 'shield', tone: 'warn', action: tr('Открыть') };
    return { icon: 'bell', tone: 'accent', action: tr('Открыть') };
  }

  async function portalApi(path, opts = {}) {
    const tok = state.token || getPortalToken();
    if (!tok) throw new Error('no-token');
    const headers = Object.assign({ Authorization: 'Bearer ' + tok }, opts.headers || {});
    const init = { method: opts.method || 'GET', headers, cache: 'no-store' };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetch(API_ROOT + '/api' + path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function openKuMessageTarget(openPath) {
    const newTab = isInsideActiveExam();
    const win = newTab ? window.open('about:blank', '_blank') : null;
    const baseMsg = APP_ROOT + '/ku-message/';
    const params = new URLSearchParams();
    params.set('lang', getLang());
    params.set('back', APP_ROOT + '/#/');
    if (openPath) params.set('open', openPath);
    try {
      const r = await portalApi('/message/handoff', { method: 'POST', body: {} });
      if (r && r.code) params.set('code', r.code);
    } catch { }
    const url = baseMsg + '#' + params.toString();
    if (win) { try { win.location.href = url; } catch { location.href = url; } }
    else location.href = url;
  }

  function openPortalHash(hash) {
    const url = APP_ROOT + '/' + (hash || '#/');
    if (isInsideActiveExam()) window.open(url, '_blank', 'noopener');
    else location.href = url;
  }

  function notifTarget(n) {
    if (n.type === 'conf') {
      const p = n.confId ? '/conf/' + encodeURIComponent(n.confId) : (n.ch ? '/s/' + encodeURIComponent(n.ch) : '');
      return () => openKuMessageTarget(p);
    }
    if (n.type === 'msg') return () => openKuMessageTarget(n.ch ? '/d/' + encodeURIComponent(n.ch) : '');
    if (n.type === 'material' || n.type === 'task') return () => openKuMessageTarget(n.ch ? '/s/' + encodeURIComponent(n.ch) : '');
    if (n.type === 'club') return n.accepted && n.clubId ? () => openKuMessageTarget('/c/' + encodeURIComponent(n.clubId)) : () => openPortalHash('#/clubs');
    if (n.type === 'exam') {
      if (location.pathname.includes('/exam-sync')) {
        return () => {
          if (n.examId && typeof window.go === 'function') {
            try { window.go('room', { id: n.examId }); return; } catch { }
          }
          location.reload();
        };
      }
      return () => openPortalHash('#/exam');
    }
    const map = { grade: '#/grades', schedule: '#/schedule', dorm: '#/dorm', help: '#/help', login: '#/profile/security' };
    return map[n.type] ? () => openPortalHash(map[n.type]) : null;
  }

  /* Звук с дедупликацией между вкладками (общий ключ ku_last_chime) */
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
      const peak = isConf || isExam ? 0.28 : 0.25;
      const run = () => {
        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = 3400;
        filter.Q.value = 0.7;
        const master = ctx.createGain();
        master.gain.value = peak;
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
      };
      if (ctx.state === 'suspended') ctx.resume().then(run).catch(() => { });
      else run();
    } catch { }
  }

  /* Всплывающие карточки уведомлений */
  function getStack() {
    let el = document.getElementById('ku-xn-stack');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ku-xn-stack';
      el.className = 'ku-xn-stack';
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    return el;
  }
  function showCard(opts) {
    const stack = getStack();
    while (stack.children.length >= 4) stack.firstElementChild.remove();
    const duration = opts.duration || (opts.tone === 'live' ? 14000 : 9500);
    const card = document.createElement('div');
    card.className = `ku-xn-pop tone-${opts.tone || 'accent'}${opts.onClick ? ' clickable' : ''}`;
    card.setAttribute('role', opts.tone === 'live' ? 'alert' : 'status');
    card.innerHTML = `
      <div class="ku-xn-ic">${svg(opts.icon || 'bell')}${opts.tone === 'live' ? '<i class="ku-xn-live-dot"></i>' : ''}</div>
      <div class="ku-xn-body">
        <div class="ku-xn-top">
          <b>${esc(opts.title)}</b>
          <button class="ku-xn-close" type="button" aria-label="${esc(tr('Закрыть'))}">${svg('x')}</button>
        </div>
        ${opts.body ? `<div class="ku-xn-msg">${esc(opts.body)}</div>` : ''}
        ${opts.onClick ? `<div class="ku-xn-foot"><span class="ku-xn-act">${esc(opts.action || tr('Открыть'))}${svg('chev')}</span></div>` : ''}
      </div>
      <div class="ku-xn-bar"><i></i></div>`;
    stack.appendChild(card);

    let remaining = duration, startedAt = 0, timer = null, hovered = false, closed = false;
    const bar = card.querySelector('.ku-xn-bar i');
    const remove = () => {
      if (closed) return;
      closed = true; clearTimeout(timer); state.liveCards.delete(ctrl);
      card.classList.add('out');
      setTimeout(() => card.remove(), 220);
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
    state.liveCards.add(ctrl);
    card.addEventListener('mouseenter', () => { hovered = true; pause(); });
    card.addEventListener('mouseleave', () => { hovered = false; resume(); });
    card.querySelector('.ku-xn-close').onclick = (e) => { e.stopPropagation(); remove(); };
    if (opts.onClick) {
      card.tabIndex = 0;
      card.onclick = (e) => { if (e.target.closest('.ku-xn-close')) return; remove(); opts.onClick(); };
      card.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); remove(); opts.onClick(); } };
    }
    requestAnimationFrame(() => { card.classList.add('in'); resume(); });
    return card;
  }

  function stopTitleFlash() {
    if (state.titleTimer) { clearInterval(state.titleTimer); state.titleTimer = null; }
    if (state.titleBase) document.title = state.unread ? `(${state.unread}) ${state.titleBase}` : state.titleBase;
  }
  function flashTitle(label) {
    if (document.visibilityState === 'visible') return;
    if (state.titleTimer) clearInterval(state.titleTimer);
    const base = state.titleBase || document.title;
    const alertTitle = `🔔 ${label}`;
    let on = true;
    document.title = alertTitle;
    state.titleTimer = setInterval(() => {
      if (document.visibilityState === 'visible') { stopTitleFlash(); return; }
      on = !on;
      document.title = on ? alertTitle : base;
    }, 1400);
  }

  function deliver(n) {
    if (!n) return;
    const { title, body } = notifText(n);
    const meta = notifMeta(n);
    const go = notifTarget(n) || undefined;
    showCard({
      title,
      body,
      icon: meta.icon,
      tone: meta.tone,
      action: meta.action,
      duration: n.type === 'exam' ? 12000 : undefined,
      onClick: go,
    });
    chime(n.type === 'conf' ? 'conf' : (n.type === 'exam' ? 'exam' : 'default'), n.id);
    if (document.visibilityState !== 'visible') {
      flashTitle(title);
      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          const x = new Notification(title, {
            body,
            icon: APP_ROOT + '/icon-192.png',
            tag: 'ku-' + (n.id || n.type),
            renotify: true,
            silent: true,
          });
          x.onclick = () => { window.focus(); x.close(); if (go) go(); };
        } catch { }
      }
    }
  }

  /* Колокольчик в шапке (/exam-sync/, /results/, /admin/) */
  function createBellEl() {
    const btn = document.createElement('button');
    btn.id = 'ku-xn-bell';
    btn.className = 'ku-xn-bell';
    btn.type = 'button';
    btn.title = tr('Уведомления');
    btn.setAttribute('aria-label', tr('Уведомления'));
    btn.innerHTML = svg('bell');
    btn.onclick = (e) => { e.stopPropagation(); openModal(); };
    return btn;
  }
  function mountBell() {
    if (!state.token) return;
    let bell = document.getElementById('ku-xn-bell');
    const examBar = document.querySelector('#topbar .tb-in');
    if (examBar) {
      if (!bell) bell = createBellEl();
      if (bell.parentNode !== examBar) {
        const lang = examBar.querySelector('.langsw');
        if (lang) examBar.insertBefore(bell, lang);
        else examBar.appendChild(bell);
      }
      paintBell(false);
      return;
    }
    const shellHeader = document.querySelector('.shell > header');
    if (shellHeader) {
      if (!bell) bell = createBellEl();
      let right = shellHeader.querySelector('.ku-xn-head-right');
      if (!right) {
        right = document.createElement('div');
        right.className = 'ku-xn-head-right';
        const brand = shellHeader.querySelector('.brand');
        if (brand) right.appendChild(brand);
        shellHeader.appendChild(right);
      }
      if (bell.parentNode !== right) right.appendChild(bell);
      paintBell(false);
    }
  }
  function paintBell(pulse) {
    const b = document.getElementById('ku-xn-bell');
    if (!b) return;
    b.title = tr('Уведомления');
    b.setAttribute('aria-label', tr('Уведомления'));
    b.classList.toggle('has-unread', state.unread > 0);
    const old = b.querySelector('.ku-xn-badge');
    if (old) old.remove();
    if (state.unread > 0) {
      const sp = document.createElement('span');
      sp.className = 'ku-xn-badge';
      sp.textContent = state.unread > 9 ? '9+' : String(state.unread);
      b.appendChild(sp);
    }
    if (pulse) {
      b.classList.remove('ring');
      void b.offsetWidth;
      b.classList.add('ring');
      setTimeout(() => b.classList.remove('ring'), 750);
    }
  }

  /* Модальное окно списка уведомлений (новые сверху + очистка) */
  function closeModal() {
    if (state.modalOv) {
      state.modalOv.remove();
      state.modalOv = null;
      state.modalBody = null;
    }
  }
  async function clearInbox(id) {
    await portalApi('/inbox/clear', { method: 'POST', body: id ? { id } : {} });
    if (id) {
      state.items = state.items.filter((x) => x.id !== id);
      state.unread = state.items.filter((x) => !x.read).length;
    } else {
      state.items = [];
      state.unread = 0;
    }
    paintBell(false);
    renderModalBody();
  }
  function renderModalBody() {
    const box = state.modalBody;
    if (!box || !box.isConnected) return;
    const list = sortNotifs(state.items);
    const needPerm = 'Notification' in window && Notification.permission === 'default';
    const perm = needPerm
      ? `<div class="ku-xn-perm" id="kuXnPerm">
          <div><b>${esc(tr('Уведомления на других вкладках'))}</b><span>${esc(tr('Разрешите уведомления браузера, чтобы не пропустить экзамены, сообщения и конференции'))}</span></div>
          <button class="ku-xn-perm-btn" type="button" id="kuXnPermBtn">${esc(tr('Включить'))}</button>
        </div>` : '';
    const bar = list.length
      ? `<div class="ku-xn-toolbar">
          <span class="ku-xn-hint">${esc(tr('Сначала новые'))} · ${list.length}</span>
          <button class="ku-xn-clear" type="button" id="kuXnClearAll">${svg('trash')}<span>${esc(tr('Очистить'))}</span></button>
        </div>` : '';
    box.innerHTML = perm + bar + (list.length
      ? `<div class="ku-xn-list">${list.map((n, i) => {
        const x = notifText(n), m = notifMeta(n), go = !!notifTarget(n), tag = go ? 'button' : 'div';
        return `<div class="ku-xn-row">
          <${tag} class="ku-xn-it ${n.read ? '' : 'new'} tone-${m.tone}" ${go ? `type="button" data-xn="${i}"` : ''}>
            <span class="ku-xn-ic">${svg(m.icon)}</span>
            <span class="ku-xn-c"><b>${esc(x.title)}</b>${x.body ? `<span>${esc(x.body)}</span>` : ''}<small>${esc(fmtWhen(n.at))}</small></span>
          </${tag}>
          ${n.id ? `<button class="ku-xn-del" type="button" data-xn-del="${esc(n.id)}" title="${esc(tr('Убрать уведомление'))}" aria-label="${esc(tr('Убрать уведомление'))}">${svg('x')}</button>` : ''}
        </div>`;
      }).join('')}</div>`
      : `<div class="ku-xn-empty">${esc(tr('Новых уведомлений нет'))}</div>`);

    const pb = box.querySelector('#kuXnPermBtn');
    if (pb) pb.onclick = async () => {
      if (!('Notification' in window)) return;
      const r = await Notification.requestPermission();
      if (r === 'granted') {
        const w = box.querySelector('#kuXnPerm'); if (w) w.remove();
      }
    };
    const clearAll = box.querySelector('#kuXnClearAll');
    if (clearAll) clearAll.onclick = async () => {
      clearAll.disabled = true;
      try { await clearInbox(); } catch { clearAll.disabled = false; }
    };
    box.querySelectorAll('[data-xn]').forEach((b) => (b.onclick = () => {
      const go = notifTarget(list[+b.dataset.xn]);
      closeModal();
      if (go) go();
    }));
    box.querySelectorAll('[data-xn-del]').forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();
      b.disabled = true;
      try { await clearInbox(b.dataset.xnDel); } catch { b.disabled = false; }
    }));
  }
  function openModal() {
    closeModal();
    const ov = document.createElement('div');
    ov.className = 'ku-xn-ov';
    ov.innerHTML = `<div class="ku-xn-mdl" role="dialog" aria-modal="true" aria-label="${esc(tr('Уведомления'))}">
      <div class="ku-xn-mh">
        <b>${esc(tr('Уведомления'))}</b>
        <button class="ku-xn-close" type="button" data-xn-close aria-label="${esc(tr('Закрыть'))}">${svg('x')}</button>
      </div>
      <div class="ku-xn-mb"></div>
    </div>`;
    const onKey = (e) => { if (e.key === 'Escape') { closeModal(); document.removeEventListener('keydown', onKey); } };
    ov.addEventListener('click', (e) => {
      if (e.target === ov || e.target.closest('[data-xn-close]')) {
        closeModal();
        document.removeEventListener('keydown', onKey);
      }
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(ov);
    state.modalOv = ov;
    state.modalBody = ov.querySelector('.ku-xn-mb');
    renderModalBody();
    if (state.unread > 0) {
      portalApi('/inbox/read', { method: 'POST', body: {} }).then(() => {
        state.unread = 0;
        state.items.forEach((x) => { x.read = true; });
        paintBell(false);
        renderModalBody();
      }).catch(() => { });
    }
  }

  /* SSE и опрос /api/inbox */
  function onStreamEvent(ev, d) {
    if (!d) return;
    if (ev === 'inbox' && d.item) {
      if (!state.seen) state.seen = new Set(state.items.map((x) => x.id));
      const isNew = !state.seen.has(d.item.id);
      state.seen.add(d.item.id);
      if (!state.items.some((x) => x.id === d.item.id)) {
        state.items = sortNotifs([d.item, ...state.items]).slice(0, 50);
      }
      if (typeof d.unread === 'number') state.unread = d.unread;
      else if (isNew && !d.item.read) state.unread += 1;
      if (isNew && !d.item.read) deliver(d.item);
      paintBell(isNew);
      renderModalBody();
      return;
    }
    if (ev === 'inbox_read') {
      state.unread = 0;
      state.items.forEach((x) => { x.read = true; });
      paintBell(false);
      renderModalBody();
      return;
    }
    if (ev === 'inbox_clear') {
      if (d.all) {
        state.items = [];
        state.unread = 0;
      } else if (d.id) {
        state.items = state.items.filter((x) => x.id !== d.id);
        state.unread = typeof d.unread === 'number' ? d.unread : state.items.filter((x) => !x.read).length;
      }
      paintBell(false);
      renderModalBody();
    }
  }

  function connectStream() {
    if (!state.token || typeof fetch !== 'function' || typeof AbortController !== 'function') return;
    if (state.sseAbort) { try { state.sseAbort.abort(); } catch { } state.sseAbort = null; }
    if (state.sseRetry) { clearTimeout(state.sseRetry); state.sseRetry = null; }
    const ctrl = new AbortController();
    state.sseAbort = ctrl;
    fetch(API_ROOT + '/api/message/events', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + state.token, Accept: 'text/event-stream' },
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
          try { onStreamEvent(ev, JSON.parse(lines.join('\n'))); } catch { }
        }
      }
      if (state.token && !ctrl.signal.aborted) state.sseRetry = setTimeout(connectStream, 4000);
    }).catch(() => {
      if (state.token && !ctrl.signal.aborted) state.sseRetry = setTimeout(connectStream, 5000);
    });
  }

  async function pollInbox() {
    if (!state.token) return;
    try {
      const d = await portalApi('/inbox');
      const items = sortNotifs(d.items);
      const fresh = state.seen ? items.filter((x) => !x.read && !state.seen.has(x.id)) : [];
      state.items = items;
      state.unread = typeof d.unread === 'number' ? d.unread : items.filter((x) => !x.read).length;
      state.seen = new Set(items.map((x) => x.id));
      fresh.reverse().forEach(deliver);
      mountBell();
      paintBell(fresh.length > 0);
      renderModalBody();
    } catch (e) {
      if (e && (e.status === 401 || e.status === 403)) stop();
    }
  }

  function stop() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.sseRetry) { clearTimeout(state.sseRetry); state.sseRetry = null; }
    if (state.sseAbort) { try { state.sseAbort.abort(); } catch { } state.sseAbort = null; }
    stopTitleFlash();
    state.token = '';
    state.items = [];
    state.unread = 0;
    state.seen = null;
    state.started = false;
    const bell = document.getElementById('ku-xn-bell');
    if (bell) bell.remove();
  }

  function start() {
    const tok = getPortalToken();
    if (!tok) return;
    if (state.started && state.token === tok) { mountBell(); return; }
    stop();
    state.token = tok;
    state.started = true;
    state.titleBase = document.title || 'KU Portal';
    mountBell();
    pollInbox();
    connectStream();
    state.pollTimer = setInterval(pollInbox, 20000);
    if (!state.observer && typeof MutationObserver === 'function' && document.body) {
      state.observer = new MutationObserver(() => {
        if (state.token && !document.getElementById('ku-xn-bell')) mountBell();
      });
      state.observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      stopTitleFlash();
      state.liveCards.forEach((c) => c.resume());
      if (state.token) pollInbox();
    } else {
      state.liveCards.forEach((c) => c.pause());
    }
  });
  window.addEventListener('storage', (e) => {
    if (e.key === 'ku_token' || e.key === 'kum_token') {
      const tok = getPortalToken();
      if (tok) start();
      else stop();
    }
  });

  window.KUCrossNotify = {
    start,
    stop,
    openModal,
    clearInbox,
    onStreamEvent,
    sortNotifs,
    state,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
