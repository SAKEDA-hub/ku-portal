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
