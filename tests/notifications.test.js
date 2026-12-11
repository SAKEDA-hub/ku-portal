'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { installation, root } = require('./harness');

function demoCredentials(app) {
  return JSON.parse(fs.readFileSync(path.join(app.data, 'demo', 'demo-credentials.json'), 'utf8'));
}

async function loginPortal(app, email, password) {
  const res = await app.request('/api/auth/login', { body: { email, password } });
  assert.equal(res.status, 200, `Login failed for ${email}: ${JSON.stringify(res.value)}`);
  return res.value;
}

async function readSseUntil(url, token, predicate, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const events = [];
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    assert.equal(res.status, 200);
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
        events.push({ event: ev, data: JSON.parse(lines.join('\n')) });
        if (predicate(events)) {
          ctrl.abort();
          return events;
        }
      }
    }
  } catch (e) {
    if (!ctrl.signal.aborted) throw e;
  } finally {
    clearTimeout(timer);
  }
  return events;
}

test('portal overview exposes activeConfs and SSE stream pushes real-time inbox and conference events', async (t) => {
  const app = installation(t, true);
  await app.start();

  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);

  const tList = await app.request('/api/message/list', { token: teacher.token });
  assert.equal(tList.status, 200);
  const space = tList.value.spaces[0];
  assert.ok(space && space.id, 'Teacher needs a subject space');

  // До создания конференции activeConfs пуст
  const ovBefore = await app.request('/api/message/overview', { token: student.token });
  assert.equal(ovBefore.status, 200);
  assert.deepEqual(ovBefore.value.activeConfs, []);

  // Слушаем SSE-поток студента на /api/message/events
  const baseUrl = app.output().match(/KU Portal: (http:\/\/127\.0\.0\.1:\d+)/)[1];
  const ssePromise = readSseUntil(
    baseUrl + '/api/message/events',
    student.token,
    (evs) => evs.some((e) => e.event === 'conf_live') && evs.some((e) => e.event === 'inbox' && e.data.item?.type === 'conf') && evs.some((e) => e.event === 'conf_ended'),
    5000,
  );

  // Даём SSE-клиенту подключиться
  await new Promise((r) => setTimeout(r, 120));

  // Преподаватель создаёт конференцию
  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'video', title: 'Лекция по сетям' },
  });
  assert.equal(created.status, 200);
  const confId = created.value.room.id;

  // Студент видит активную конференцию в /api/message/overview (для верхнего баннера главной)
  const ovLive = await app.request('/api/message/overview', { token: student.token });
  assert.equal(ovLive.status, 200);
  assert.equal(ovLive.value.activeConfs.length, 1);
  assert.equal(ovLive.value.activeConfs[0].id, confId);
  assert.equal(ovLive.value.activeConfs[0].title, 'Лекция по сетям');

  // Преподаватель завершает конференцию
  const ended = await app.request('/api/message/conf/end', {
    token: teacher.token,
    body: { confId },
  });
  assert.equal(ended.status, 200);

  const ovAfter = await app.request('/api/message/overview', { token: student.token });
  assert.equal(ovAfter.status, 200);
  assert.deepEqual(ovAfter.value.activeConfs, []);

  const events = await ssePromise;
  const confLive = events.find((e) => e.event === 'conf_live');
  const inboxConf = events.find((e) => e.event === 'inbox' && e.data.item?.type === 'conf');
  const confEnded = events.find((e) => e.event === 'conf_ended');
  assert.ok(confLive && confLive.data.room.id === confId, 'SSE should push conf_live');
  assert.ok(inboxConf && inboxConf.data.item.confId === confId, 'SSE should push inbox notification for conf');
  assert.ok(confEnded && confEnded.data.confId === confId, 'SSE should push conf_ended');
});

test('KU Portal notifications work across pages and background tabs, play balanced memorable chime, and show top conference banner on Home only', () => {
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  const oscillators = [];
  const gainNodes = [];
  class FakeAudioContext {
    constructor() { this.state = 'running'; this.currentTime = 1; this.destination = {}; }
    resume() { this.state = 'running'; return Promise.resolve(); }
    createBiquadFilter() { return { type: '', frequency: { value: 0 }, Q: { value: 0 }, connect() {} }; }
    createGain() {
      const g = {
        gain: {
          value: 1,
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
      gainNodes.push(g);
      return g;
    }
    createOscillator() {
      const o = {
        type: 'sine',
        frequency: { value: 0, setValueAtTime(v) { this.value = v; } },
        connect() {},
        start(t) { this.startedAt = t; },
        stop(t) { this.stoppedAt = t; },
      };
      oscillators.push(o);
      return o;
    }
  }

  const browserNotifications = [];
  class FakeNotification {
    constructor(title, opts) { this.title = title; this.opts = opts; browserNotifications.push(this); }
    close() {}
  }
  FakeNotification.permission = 'granted';

  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      children: [],
      dataset: {},
      style: {},
      attrs: {},
      _html: '',
      _text: '',
      classList: {
        add(...cs) { el.className = [...new Set([...el.className.split(/\s+/).filter(Boolean), ...cs])].join(' '); },
        remove(...cs) { el.className = el.className.split(/\s+/).filter((x) => x && !cs.includes(x)).join(' '); },
        toggle(c, on) { if (on) this.add(c); else this.remove(c); },
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener() {},
      appendChild(c) { this.children.push(c); return c; },
      remove() { el._removed = true; },
      querySelector(sel) {
        if (sel === '.np-close') return { onclick: null };
        if (sel === '.np-bar i') return { style: {} };
        return null;
      },
      querySelectorAll() { return []; },
      get firstElementChild() { return this.children[0] || null; },
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v); },
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v); },
    };
    return el;
  }

  const appEl = makeEl('div');
  appEl.id = 'app';
  const confSlot = makeEl('div');
  confSlot.id = 'confBanner';
  const pageBody = makeEl('div');
  pageBody.id = 'pagebody';
  const bodyEl = makeEl('body');
  const doc = {
    title: 'KU Portal — Kozybayev University',
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    body: bodyEl,
    getElementById(id) {
      if (id === 'app') return appEl;
      if (id === 'confBanner') return confSlot;
      if (id === 'pagebody') return pageBody;
      if (id === 'notif-stack') return bodyEl.children.find((c) => c.id === 'notif-stack') || null;
      return null;
    },
    createElement: makeEl,
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };

  const openedMessageTargets = [];
  const sandbox = {
    console,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: (fn) => fn(),
    localStorage,
    sessionStorage: localStorage,
    document: doc,
    location: { hash: '#/', origin: 'https://ku.test', pathname: '/', search: '', assign() {}, href: 'https://ku.test/#/' },
    history: { replaceState() {} },
    URL,
    URLSearchParams,
    AudioContext: FakeAudioContext,
    Notification: FakeNotification,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ items: [], unread: 0, rooms: [] }) }),
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    viewAuth() {},
    viewForgot() {},
    viewReset() {},
    viewProfile() {},
    viewClubs() {},
    viewDorm() {},
    viewVoting() {},
    viewHelp() {},
    viewTGrades() {},
    changePasswordDlg() {},
  };
  sandbox.window = sandbox;

  const ctx = vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'public/message-launch.js', 'public/app.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), ctx, { filename: rel });
  }

  // Перехватываем openMessage, чтобы проверить переход на /conf/<id>
  vm.runInContext(`
    openMessage = function(newTab, open) { __opened.push({ newTab, open }); };
  `, Object.assign(ctx, { __opened: openedMessageTargets }));

  // 1. Входим как студент и проверяем баннер конференции на главной
  vm.runInContext(`
    S.user = { id: 'std-1', firstName: 'Алия', fio: 'Алия Серик', role: 'student', group: 'ИСУ2025-1', program: 'ku' };
    S.token = 'tok-1';
    currentPage = 'home';
    syncActiveConfs([{ id: 'conf-abc123', title: 'Лекция по БД', subjectTitle: 'Базы данных', teacherFio: 'Иванов И.И.', mode: 'video', participantCount: 4 }]);
  `, ctx);

  assert.match(confSlot.innerHTML, /conf-top-bar/);
  assert.match(confSlot.innerHTML, /Лекция по БД/);
  assert.match(confSlot.innerHTML, /data-conf-join="conf-abc123"/);
  assert.match(confSlot.innerHTML, /Подключиться/);

  // 2. Переходим на другую страницу (#/schedule) — верхний баннер скрывается, а уведомление всё равно приходит!
  vm.runInContext(`
    currentPage = '';
    paintConfBanner();
  `, ctx);
  assert.equal(confSlot.innerHTML, '');

  // 3. Приходит уведомление о конференции, когда пользователь в фоновой вкладке
  doc.visibilityState = 'hidden';
  vm.runInContext(`
    onNotifStreamEvent('inbox', {
      item: { id: 'n-conf-1', type: 'conf', kind: 'video', title: 'Лекция по БД', subj: 'Базы данных', confId: 'conf-abc123', at: Date.now(), read: false },
      unread: 1
    });
  `, ctx);

  // Видимая карточка уведомления создана
  const stack = bodyEl.children.find((c) => c.id === 'notif-stack');
  assert.ok(stack && stack.children.length === 1, 'Prominent notification card should be mounted');
  assert.match(stack.children[0].className, /notif-pop/);
  assert.match(stack.children[0].className, /tone-live/);
  assert.match(stack.children[0].innerHTML, /Конференция началась/);
  assert.match(stack.children[0].innerHTML, /Подключиться/);

  // Клик по уведомлению конференции ведёт в /conf/conf-abc123
  vm.runInContext(`notifTarget({ type: 'conf', confId: 'conf-abc123' })();`, ctx);
  assert.equal(openedMessageTargets.length, 1);
  assert.equal(openedMessageTargets[0].newTab, false);
  assert.equal(openedMessageTargets[0].open, '/conf/conf-abc123');

  // Сбалансированный запоминающийся звук (4 ноты × 2 осциллятора для конференции, master gain ~0.28)
  assert.equal(oscillators.length, 8);
  const masterGains = gainNodes.map((g) => g.gain.value).filter((v) => v > 0.1 && v < 0.5);
  assert.ok(masterGains.some((v) => v >= 0.2 && v <= 0.35), 'Master volume should be moderate (not too loud, not too quiet)');

  // Фоновая вкладка: системное уведомление браузера + обновление заголовка
  assert.equal(browserNotifications.length, 1);
  assert.equal(browserNotifications[0].title, 'Конференция началась');
  assert.match(doc.title, /Конференция началась/);

  // 4. Все новые ключи переведены в EN и KK без пропусков
  const missingWarnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => missingWarnings.push(args.join(' '));
  try {
    vm.runInContext(`
      for (const lang of ['en', 'kk']) {
        setLang(lang);
        notifText({ type: 'conf', kind: 'video', title: 'Demo', subj: 'Math' });
        notifMeta({ type: 'conf', kind: 'video' });
        t('Конференция началась'); t('Подключиться'); t('Открыть'); t('Аудиолекция');
        t('Видеоконференция'); t('Активная конференция'); t('В эфире'); t('Идёт сейчас');
        t('Скрыть'); t('Уведомления на других вкладках'); t('Уведомления браузера включены');
      }
    `, ctx);
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(missingWarnings, [], 'No missing i18n keys should be logged');
});

test('KU Message readLaunchParams supports deep-linking to /conf/<id>', () => {
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  let replacedUrl = '';
  const sandbox = {
    console,
    localStorage,
    sessionStorage: localStorage,
    location: {
      origin: 'https://ku.test',
      hostname: 'ku.test',
      pathname: '/ku-message/',
      href: 'https://ku.test/ku-message/#code=abc&open=%2Fconf%2Fconf-99ab',
      hash: '#code=abc&open=%2Fconf%2Fconf-99ab',
    },
    history: { replaceState(_s, _t, u) { replacedUrl = u; } },
    document: {
      documentElement: { dataset: {} },
      getElementById: () => null,
      querySelector: () => null,
      addEventListener() {},
    },
    URL,
    URLSearchParams,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'public/i18n.js'), 'utf8'), ctx, { filename: 'public/i18n.js' });
  vm.runInContext(fs.readFileSync(path.join(root, 'ku-message/core.js'), 'utf8'), ctx, { filename: 'ku-message/core.js' });

  const code = vm.runInContext('readLaunchParams()', ctx);
  assert.equal(code, 'abc');
  assert.equal(replacedUrl, '/ku-message/#/conf/conf-99ab');
});

test('inbox returns newest-first, supports single/all clear with SSE sync, and pushes real-time exam start across portals', async (t) => {
  const app = installation(t, true);
  await app.start();

  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);

  const baseUrl = app.output().match(/KU Portal: (http:\/\/127\.0\.0\.1:\d+)/)[1];

  // Получаем список предметов для отправки уведомлений с разным временем
  const tList = await app.request('/api/message/list', { token: teacher.token });
  assert.equal(tList.status, 200);
  const space = tList.value.spaces[0];
  assert.ok(space && space.id);

  // Преподаватель публикует материал, затем с задержкой запускает конференцию
  const mat = await app.request('/api/message/material', {
    token: teacher.token,
    body: { ch: space.id, kind: 'lecture', title: 'Лекция 1', text: 'Конспект' },
  });
  assert.equal(mat.status, 200);
  await new Promise((r) => setTimeout(r, 25));

  const conf = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'video', title: 'Конференция по алгоритмам' },
  });
  assert.equal(conf.status, 200);
  await new Promise((r) => setTimeout(r, 25));

  // Открываем экзамен в exam-sync через SSO-handoff от преподавателя и ждём SSE inbox type=exam у студента
  const sseExamPromise = readSseUntil(
    baseUrl + '/api/message/events',
    student.token,
    (evs) => evs.some((e) => e.event === 'inbox' && e.data.item?.type === 'exam'),
    5000,
  );
  await new Promise((r) => setTimeout(r, 100));

  const handoff = await app.request('/api/exam/handoff', { token: teacher.token, body: {} });
  assert.equal(handoff.status, 200);
  const exRedeem = await app.request('/exam-sync/api/portal/redeem', { body: { code: handoff.value.code } });
  assert.equal(exRedeem.status, 200);
  const exToken = exRedeem.value.token;
  const exState = await app.request('/exam-sync/api/state', { token: exToken });
  assert.equal(exState.status, 200);

  const roomId = 'room-live-notif-1';
  const now = Date.now();
  const syncRes = await app.request('/exam-sync/api/sync', {
    token: exToken,
    body: {
      rev: exState.value.rev,
      changes: {
        rooms: {
          del: [],
          up: [{
            id: roomId,
            title: 'Итоговый экзамен по сетям',
            ownerId: exState.value.user.id,
            groups: [student.user.group],
            open: true,
            startAt: now - 1000,
            endAt: now + 3600_000,
            createdAt: now,
            test: { on: false, testIds: [] },
            writing: { on: false },
            speaking: { on: true, max: 10 },
          }],
        },
      },
    },
  });
  assert.equal(syncRes.status, 200);

  const examEvents = await sseExamPromise;
  const examPush = examEvents.find((e) => e.event === 'inbox' && e.data.item?.type === 'exam');
  assert.ok(examPush, 'Student should receive real-time SSE inbox notification when exam starts');
  assert.equal(examPush.data.item.examId, roomId);
  assert.equal(examPush.data.item.title, 'Итоговый экзамен по сетям');

  // Проверяем сортировку от самых новых к старым в /api/inbox
  const inboxRes = await app.request('/api/inbox', { token: student.token });
  assert.equal(inboxRes.status, 200);
  const items = inboxRes.value.items;
  assert.ok(items.length >= 3, 'Inbox should contain exam, conf, and material notifications');
  for (let i = 1; i < items.length; i++) {
    assert.ok((items[i - 1].at || 0) >= (items[i].at || 0), 'Inbox items must be sorted newest to oldest');
  }
  assert.equal(items[0].type, 'exam', 'Newest notification (exam) must be first');
  assert.equal(items[0].examId, roomId);

  // Проверяем удаление одного уведомления и полную очистку с SSE inbox_clear
  const sseClearPromise = readSseUntil(
    baseUrl + '/api/message/events',
    student.token,
    (evs) => evs.filter((e) => e.event === 'inbox_clear').length >= 2,
    5000,
  );
  await new Promise((r) => setTimeout(r, 100));

  const firstId = items[0].id;
  const clearOne = await app.request('/api/inbox/clear', { token: student.token, body: { id: firstId } });
  assert.equal(clearOne.status, 200);

  const afterOne = await app.request('/api/inbox', { token: student.token });
  assert.equal(afterOne.status, 200);
  assert.ok(!afterOne.value.items.some((x) => x.id === firstId), 'Single cleared notification should be removed');

  const clearAll = await app.request('/api/inbox/clear', { token: student.token, body: {} });
  assert.equal(clearAll.status, 200);
  assert.equal(clearAll.value.unread, 0);

  const afterAll = await app.request('/api/inbox', { token: student.token });
  assert.equal(afterAll.status, 200);
  assert.deepEqual(afterAll.value.items, []);
  assert.equal(afterAll.value.unread, 0);

  const clearEvents = await sseClearPromise;
  assert.ok(clearEvents.some((e) => e.event === 'inbox_clear' && e.data.id === firstId));
  assert.ok(clearEvents.some((e) => e.event === 'inbox_clear' && e.data.all === true && e.data.unread === 0));
});

test('KU Message and cross-portal widget handle exam/conference alerts, newest-first order, clearing, and translations', () => {
  const storage = new Map([['ku_token', 'tok-portal'], ['ku_lang', 'ru']]);
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  // 1. Проверяем KU Message core.js (экзамены, сортировка, очистка, переводы)
  const kmSandbox = {
    console,
    localStorage,
    sessionStorage: localStorage,
    location: { origin: 'https://ku.test', hostname: 'ku.test', pathname: '/ku-message/', href: 'https://ku.test/ku-message/', hash: '' },
    history: { replaceState() {} },
    document: {
      visibilityState: 'visible',
      documentElement: { dataset: {}, lang: 'ru' },
      body: { appendChild() {}, children: [] },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    URL,
    URLSearchParams,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  kmSandbox.window = kmSandbox;
  const kmCtx = vm.createContext(kmSandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'public/i18n.js'), 'utf8'), kmCtx, { filename: 'public/i18n.js' });
  vm.runInContext(fs.readFileSync(path.join(root, 'ku-message/core.js'), 'utf8'), kmCtx, { filename: 'ku-message/core.js' });

  const examPair = vm.runInContext(`notifText({ type: 'exam', title: 'Экзамен по БД' })`, kmCtx);
  assert.deepEqual(Array.from(examPair), ['Экзамен открыт', 'Экзамен по БД']);
  const sortedIds = vm.runInContext(`sortNotifs([{ id: 'old', at: 100 }, { id: 'mid', at: 200 }, { id: 'new', at: 300 }]).map(x => x.id)`, kmCtx);
  assert.deepEqual(Array.from(sortedIds), ['new', 'mid', 'old']);

  // Проверка всех новых ключей i18n в EN и KK
  const missingWarnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => missingWarnings.push(args.join(' '));
  try {
    vm.runInContext(`
      for (const lang of ['en', 'kk']) {
        setLang(lang);
        t('Очистить'); t('Очистить все'); t('Уведомления очищены');
        t('Сначала новые'); t('Убрать уведомление'); t('Экзамен начался');
        t('Перейти к экзамену');
        t('Разрешите уведомления браузера, чтобы не пропустить экзамены, сообщения и конференции');
      }
    `, kmCtx);
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(missingWarnings, [], 'All new notification i18n keys must be translated in EN and KK');

  // 2. Проверяем public/cross-notify.js на странице /exam-sync/ (уведомление о начале конференции + очистка)
  storage.set('ku_lang', 'ru');
  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      children: [],
      dataset: {},
      style: {},
      attrs: {},
      _html: '',
      _text: '',
      isConnected: true,
      parentNode: null,
      classList: {
        add(...cs) { el.className = [...new Set([...el.className.split(/\s+/).filter(Boolean), ...cs])].join(' '); },
        remove(...cs) { el.className = el.className.split(/\s+/).filter((x) => x && !cs.includes(x)).join(' '); },
        toggle(c, on) { if (on) this.add(c); else this.remove(c); },
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener() {},
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      insertBefore(c, ref) { c.parentNode = this; const idx = this.children.indexOf(ref); if (idx >= 0) this.children.splice(idx, 0, c); else this.children.push(c); return c; },
      remove() { this.isConnected = false; if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter((x) => x !== this); this.parentNode = null; } },
      querySelector(sel) {
        if (sel === '.ku-xn-close') return { onclick: null };
        if (sel === '.ku-xn-bar i') return { style: {} };
        if (sel === '.ku-xn-mb') return this._mb || (this._mb = makeEl('div'));
        if (sel === '.ku-xn-badge') return this.children.find((c) => c.className.includes('ku-xn-badge')) || null;
        return null;
      },
      querySelectorAll() { return []; },
      get firstElementChild() { return this.children[0] || null; },
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v); },
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v); },
    };
    return el;
  }

  const bodyEl = makeEl('body');
  const topbarIn = makeEl('div');
  topbarIn.className = 'tb-in';
  const xnDoc = {
    readyState: 'complete',
    title: 'Онлайн-экзамен',
    visibilityState: 'visible',
    documentElement: { dataset: {}, lang: 'ru' },
    body: bodyEl,
    createElement: makeEl,
    getElementById(id) {
      if (id === 'ku-xn-bell') return topbarIn.children.find((c) => c.id === id) || null;
      if (id === 'ku-xn-stack') return bodyEl.children.find((c) => c.id === id) || null;
      return null;
    },
    querySelector(sel) {
      if (sel === '#topbar .tb-in') return topbarIn;
      return null;
    },
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  const xnSandbox = {
    console,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: (fn) => fn(),
    localStorage,
    sessionStorage: localStorage,
    document: xnDoc,
    location: { origin: 'https://ku.test', hostname: 'ku.test', pathname: '/exam-sync/', href: 'https://ku.test/exam-sync/', hash: '' },
    URL,
    URLSearchParams,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ items: [], unread: 0 }) }),
    addEventListener() {},
    removeEventListener() {},
  };
  xnSandbox.window = xnSandbox;
  const xnCtx = vm.createContext(xnSandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'public/cross-notify.js'), 'utf8'), xnCtx, { filename: 'public/cross-notify.js' });

  // Колокольчик смонтирован в шапку exam-sync
  assert.ok(topbarIn.children.some((c) => c.id === 'ku-xn-bell'), 'Cross-portal bell should mount inside exam-sync topbar');

  // Приходит уведомление о конференции из KU Message, пока пользователь в exam-sync
  vm.runInContext(`
    window.KUCrossNotify.onStreamEvent('inbox', {
      item: { id: 'c-old', type: 'msg', from: 'Иванов', text: 'Привет', at: 1000, read: true },
      unread: 0
    });
    window.KUCrossNotify.onStreamEvent('inbox', {
      item: { id: 'c-live', type: 'conf', kind: 'video', title: 'Лекция онлайн', subj: 'Сети', confId: 'conf-42', at: 2000, read: false },
      unread: 1
    });
  `, xnCtx);

  const stack = bodyEl.children.find((c) => c.id === 'ku-xn-stack');
  assert.ok(stack && stack.children.length === 1, 'Conference card should appear while on exam-sync');
  assert.match(stack.children[0].innerHTML, /Конференция началась/);
  assert.match(stack.children[0].innerHTML, /Подключиться/);

  const order = vm.runInContext(`window.KUCrossNotify.state.items.map(x => x.id)`, xnCtx);
  assert.deepEqual(Array.from(order), ['c-live', 'c-old'], 'Cross-portal notification list must be newest-first');

  // SSE inbox_clear очищает список и сбрасывает счётчик
  vm.runInContext(`window.KUCrossNotify.onStreamEvent('inbox_clear', { all: true, unread: 0 });`, xnCtx);
  const afterClear = vm.runInContext(`window.KUCrossNotify.state.items.length`, xnCtx);
  assert.equal(afterClear, 0);
});
