'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('./harness');

function demoCredentials(app) {
  return JSON.parse(fs.readFileSync(path.join(app.data, 'demo', 'demo-credentials.json'), 'utf8'));
}

async function loginPortal(app, email, password) {
  const res = await app.request('/api/auth/login', { body: { email, password } });
  assert.equal(res.status, 200, `Login failed for ${email}: ${JSON.stringify(res.value)}`);
  return res.value;
}

test('KU Message enables camera/microphone/display-capture Permissions-Policy only on /ku-message/ while portal stays locked down', async t => {
  const app = installation(t, true);
  await app.start();

  const portalRes = await app.request('/');
  assert.equal(portalRes.status, 200);
  const portalPP = portalRes.headers.get('permissions-policy') || '';
  assert.match(portalPP, /camera=\(\)/);
  assert.match(portalPP, /microphone=\(\)/);

  const msgRes = await app.request('/ku-message/');
  assert.equal(msgRes.status, 200);
  const msgPP = msgRes.headers.get('permissions-policy') || '';
  assert.match(msgPP, /camera=\(self\)/);
  assert.match(msgPP, /microphone=\(self\)/);
  assert.match(msgPP, /display-capture=\(self\)/);
});

test('KU Message conferences support audio lectures, optional student camera, mic toggles, teacher screen share permissions, signaling, chat, and ending', async t => {
  const app = installation(t, true);
  await app.start();

  // Входим как демо-преподаватель и демо-студент его предмета (из demo-credentials.json)
  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  assert.equal(tList.status, 200);
  const space = tList.value.spaces[0];
  assert.ok(space && space.id && space.groups.length > 0, 'Teacher should have at least one subject space');

  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);

  // 1. Студент НЕ может создавать конференцию (403)
  const stuCreate = await app.request('/api/message/conf/create', {
    token: student.token,
    body: { ch: space.id, mode: 'audio_lecture', title: 'Несанкционированный эфир' }
  });
  assert.equal(stuCreate.status, 403);

  // 2. Преподаватель создаёт аудиолекцию по своему предмету
  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'audio_lecture', title: 'Аудиолекция №1: Основы', allowStudentScreen: false }
  });
  assert.equal(created.status, 200);
  const conf = created.value.room;
  assert.equal(conf.mode, 'audio_lecture');
  assert.equal(conf.status, 'live');
  assert.equal(conf.allowStudentScreen, false);
  assert.equal(conf.isHost, true);
  assert.equal(conf.canShareScreen, true);

  // 3. Студент видит активную конференцию в списке и на странице предмета (/api/message/list)
  const sConfList = await app.request('/api/message/conf/list', { token: student.token });
  assert.equal(sConfList.status, 200);
  assert.equal(sConfList.value.active.some(c => c.id === conf.id), true);

  const sMsgList = await app.request('/api/message/list', { token: student.token });
  assert.equal(sMsgList.status, 200);
  assert.equal(sMsgList.value.liveConfCount >= 1, true);
  const sSpace = sMsgList.value.spaces.find(s => s.id === space.id);
  assert.equal(sSpace?.liveConf?.id, conf.id);

  // 4. Преподаватель и студент подключаются: у студента камера выключена (необязательна), микрофон по умолчанию выкл
  const tJoin = await app.request('/api/message/conf/join', {
    token: teacher.token,
    body: { confId: conf.id, micOn: true, camOn: false }
  });
  assert.equal(tJoin.status, 200);
  assert.equal(tJoin.value.self.micOn, true);
  assert.equal(tJoin.value.self.camOn, false);

  const sJoin = await app.request('/api/message/conf/join', {
    token: student.token,
    body: { confId: conf.id, camOn: false }
  });
  assert.equal(sJoin.status, 200);
  assert.equal(sJoin.value.self.micOn, false); // в аудиолекции по умолчанию микрофон студента выкл
  assert.equal(sJoin.value.self.camOn, false); // камера необязательна
  assert.equal(sJoin.value.room.participantCount, 2);

  // 5. Студент может сам включить/выключить микрофон, камеру и поднять руку
  const sMicCam = await app.request('/api/message/conf/state', {
    token: student.token,
    body: { confId: conf.id, micOn: true, camOn: true, handRaised: true }
  });
  assert.equal(sMicCam.status, 200);
  assert.equal(sMicCam.value.self.micOn, true);
  assert.equal(sMicCam.value.self.camOn, true);
  assert.equal(sMicCam.value.self.handRaised, true);

  // 6. Демонстрация экрана: преподаватель может всегда, студент — только с разрешения преподавателя
  const tScreen = await app.request('/api/message/conf/state', {
    token: teacher.token,
    body: { confId: conf.id, screenOn: true }
  });
  assert.equal(tScreen.status, 200);
  assert.equal(tScreen.value.self.screenOn, true);

  const sScreenDenied = await app.request('/api/message/conf/state', {
    token: student.token,
    body: { confId: conf.id, screenOn: true }
  });
  assert.equal(sScreenDenied.status, 403);

  // Преподаватель выдаёт конкретному студенту право на демонстрацию экрана
  const grantRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId: conf.id, action: 'grant_screen', targetId: student.user.id }
  });
  assert.equal(grantRes.status, 200);
  assert.ok(grantRes.value.room.screenAllowedIds.includes(student.user.id));

  const sScreenOk = await app.request('/api/message/conf/state', {
    token: student.token,
    body: { confId: conf.id, screenOn: true }
  });
  assert.equal(sScreenOk.status, 200);
  assert.equal(sScreenOk.value.self.screenOn, true);

  // Отзыв права на экран у студента останавливает его демонстрацию и снова запрещает (403)
  const revokeRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId: conf.id, action: 'revoke_screen', targetId: student.user.id }
  });
  assert.equal(revokeRes.status, 200);
  const sScreenAgain = await app.request('/api/message/conf/state', {
    token: student.token,
    body: { confId: conf.id, screenOn: true }
  });
  assert.equal(sScreenAgain.status, 403);

  // 7. Модерация «Выключить микрофоны всем» отключает студента, но оставляет микрофон преподавателя включённым
  const muteAllRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId: conf.id, action: 'mute_all' }
  });
  assert.equal(muteAllRes.status, 200);
  const tPeer = muteAllRes.value.room.participants.find(p => p.userId === teacher.user.id);
  const sPeer = muteAllRes.value.room.participants.find(p => p.userId === student.user.id);
  assert.equal(tPeer.micOn, true);
  assert.equal(sPeer.micOn, false);

  // 8. Чат конференции и быстрые реакции
  const chatRes = await app.request('/api/message/conf/chat', {
    token: student.token,
    body: { confId: conf.id, text: 'Здравствуйте! Слышно отлично.' }
  });
  assert.equal(chatRes.status, 200);
  assert.equal(chatRes.value.message.text, 'Здравствуйте! Слышно отлично.');

  const badReact = await app.request('/api/message/conf/react', {
    token: student.token,
    body: { confId: conf.id, emoji: 'not-allowed' }
  });
  assert.equal(badReact.status, 400);

  const okReact = await app.request('/api/message/conf/react', {
    token: student.token,
    body: { confId: conf.id, emoji: '👍' }
  });
  assert.equal(okReact.status, 200);

  // 9. WebRTC-сигналинг (с метаданными одновременных треков cam + screen) через SSE
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch, 'Server base URL should be printed on startup');
  const sseAbort = new AbortController();
  const sseRes = await fetch(baseMatch[1] + '/api/message/conf/events?id=' + encodeURIComponent(conf.id), {
    headers: { Authorization: 'Bearer ' + student.token },
    signal: sseAbort.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();

  // Читаем стартовое событие connected
  const firstChunk = await reader.read();
  assert.match(dec.decode(firstChunk.value), /event: connected/);

  // Преподаватель отправляет WebRTC offer с разметкой обоих видео-треков (cam + screen)
  const sigRes = await app.request('/api/message/conf/signal', {
    token: teacher.token,
    body: {
      confId: conf.id,
      to: student.user.id,
      type: 'offer',
      data: { type: 'offer', sdp: 'v=0\r\ntest-sdp' },
      meta: { trackKinds: { 'cam-tr-1': 'cam', 'scr-tr-2': 'screen' } }
    }
  });
  assert.equal(sigRes.status, 200);

  const sigChunk = await reader.read();
  const sigText = dec.decode(sigChunk.value);
  assert.match(sigText, /event: signal/);
  assert.match(sigText, /test-sdp/);
  assert.match(sigText, /"scr-tr-2":"screen"/);
  sseAbort.abort();

  // 10. Студент не может завершить конференцию (403); преподаватель завершает -> уходит в историю
  const sEnd = await app.request('/api/message/conf/end', {
    token: student.token,
    body: { confId: conf.id }
  });
  assert.equal(sEnd.status, 403);

  const tEnd = await app.request('/api/message/conf/end', {
    token: teacher.token,
    body: { confId: conf.id }
  });
  assert.equal(tEnd.status, 200);
  assert.equal(tEnd.value.summary.status, 'ended');
  assert.equal(tEnd.value.summary.peakParticipants, 2);

  const afterList = await app.request('/api/message/conf/list', { token: teacher.token });
  assert.equal(afterList.value.active.some(c => c.id === conf.id), false);
  assert.equal(afterList.value.history.some(c => c.id === conf.id), true);
});

test('KU Message client scripts (core.js + conference.js + views.js) execute cleanly in browser-like lexical scope and render live conferences', async t => {
  const vm = require('node:vm');

  const app = installation(t, true);
  await app.start();
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch);
  const baseUrl = baseMatch[1];

  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  const space = tList.value.spaces[0];

  // Создаём реальную конференцию на сервере
  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'practice', title: 'Практика Live UI Test' }
  });
  assert.equal(created.status, 200);
  const confId = created.value.room.id;

  const elements = new Map();
  const makeEl = (id = '') => {
    const el = {
      id,
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl(m[1]);
        }
      },
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      checked: false,
      children: [],
      dataset: {},
      style: {},
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      setAttribute() {},
      remove() {},
      focus() {},
      appendChild(child) {
        if (child) {
          if (!this.children.includes(child)) this.children.push(child);
          if (child.id) elements.set(child.id, child);
        }
        return child;
      },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || makeEl(sel.slice(1));
        if (sel.startsWith('[data-cf-tile=')) return this.children.find(c => sel.includes(c.dataset?.cfTile || '__none__')) || null;
        return makeEl();
      },
      querySelectorAll() { return []; }
    };
    if (id) elements.set(id, el);
    return el;
  };
  const appEl = makeEl('app');
  const mainEl = makeEl('main');
  const listEl = makeEl('list');
  const kmEl = makeEl('km');

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    AbortController,
    TextDecoder,
    URL,
    URLSearchParams,
    CSS: { escape: (s) => String(s) },
    fetch: (u, opts) => fetch(String(u).startsWith('http') ? u : baseUrl + u, opts),
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: baseUrl, hostname: '127.0.0.1', pathname: '/ku-message/', href: baseUrl + '/ku-message/', hash: '#/conf/' + confId },
    history: { replaceState() {} },
    document: {
      title: '',
      visibilityState: 'visible',
      activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: makeEl('body'),
      createElement: () => makeEl(),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {}
    },
    addEventListener() {},
    removeEventListener() {}
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);

  const root = path.join(__dirname, '..');
  for (const rel of ['public/i18n.js', 'ku-message/core.js', 'ku-message/conference.js', 'ku-message/views.js']) {
    const code = fs.readFileSync(path.join(root, rel), 'utf8');
    vm.runInContext(code, sandbox, { filename: rel });
  }

  // Инициализируем авторизованное состояние M (как после enter()) и проверяем реальный рендер KUConf!
  vm.runInContext(`
    M.token = ${JSON.stringify(teacher.token)};
    M.user = ${JSON.stringify(teacher.user)};
    M.list = ${JSON.stringify(tList.value)};
    M.tab = 'confs';
  `, sandbox);

  await vm.runInContext('window.KUConf.refreshConfs()', sandbox);
  const count = vm.runInContext('window.KUConf.activeCount()', sandbox);
  assert.equal(count, 1);

  const listHtml = vm.runInContext('window.KUConf.confsListHTML(() => true)', sandbox);
  assert.match(listHtml, /Практика Live UI Test/);
  assert.match(listHtml, /cfCreateSideBtn/);

  // Открываем экран предпросмотра конференции — не должно быть ни одного ReferenceError/TypeError!
  await vm.runInContext(`window.KUConf.openConference(${JSON.stringify(confId)})`, sandbox);
  assert.match(mainEl.innerHTML, /Практика Live UI Test/);
  assert.match(mainEl.innerHTML, /cfPreMicBtn/);
  assert.match(mainEl.innerHTML, /cfPreCamBtn/);
  assert.match(mainEl.innerHTML, /cfJoinNowBtn/);

  // Подключаемся к конференции через кнопку «Присоединиться» и проверяем Teams+Telegram оболочку и док!
  const joinBtn = elements.get('cfJoinNowBtn');
  assert.ok(joinBtn && typeof joinBtn.onclick === 'function', 'Join button onclick should be wired');
  await joinBtn.onclick();
  assert.equal(vm.runInContext('window.KUConf.isJoined()', sandbox), true);
  assert.match(mainEl.innerHTML, /cfShell/);
  const dockEl = elements.get('cfDock');
  assert.ok(dockEl);
  assert.match(dockEl.innerHTML, /cfMicBtn/);
  assert.match(dockEl.innerHTML, /cfCamBtn/);
  assert.match(dockEl.innerHTML, /cfScreenBtn/);
  assert.match(dockEl.innerHTML, /cfReactBtn/);
  assert.match(dockEl.innerHTML, /cfHostScreenPerm/);
  assert.match(dockEl.innerHTML, /cfEndAllBtn/);
  const topbarEl = elements.get('cfTopbar');
  assert.ok(topbarEl);
  assert.match(topbarEl.innerHTML, /cfBtnExpand/);
  assert.doesNotMatch(topbarEl.innerHTML, /cfBtnMin/);
  const expandBtn = elements.get('cfBtnExpand');
  assert.ok(expandBtn && typeof expandBtn.onclick === 'function', 'Fullscreen expand button should be wired');
  expandBtn.onclick();
  assert.equal(elements.get('cfShell').classList.contains('cf-expanded'), true);
  elements.get('cfBtnExpand').onclick();
  assert.equal(elements.get('cfShell').classList.contains('cf-expanded'), false);
  const gridEl = elements.get('cfGrid');
  assert.ok(gridEl && gridEl.children.length === 1, 'Teacher participant tile should be mounted in grid');
  // Проверяем, что в open-ответе предмета есть liveConf
  const spaceOpen = await app.request('/api/message/open?ch=' + encodeURIComponent(space.id), { token: teacher.token });
  assert.equal(spaceOpen.status, 200);
  assert.equal(spaceOpen.value.liveConf?.id, confId);

  // Завершаем конференцию через кнопку «Завершить» прямо из развёрнутого экрана!
  expandBtn.onclick();
  const endAllBtn = elements.get('cfEndAllBtn');
  assert.ok(endAllBtn && typeof endAllBtn.onclick === 'function');
  endAllBtn.onclick();
  const confirmOk = elements.get('cfConfirmOk');
  assert.ok(confirmOk && typeof confirmOk.onclick === 'function', 'In-shell confirmation dialog should mount over fullscreen');
  await confirmOk.onclick();
  assert.equal(vm.runInContext('window.KUConf.isJoined()', sandbox), false);
  assert.equal(vm.runInContext('window.KUConf.activeCount()', sandbox), 0);
});
