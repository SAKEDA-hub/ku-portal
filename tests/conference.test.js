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
      remove() {
        if (this._id && elements.get(this._id) === this) elements.delete(this._id);
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        }
      },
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

test('conference client routes screen vs camera tracks strictly by midKinds/streamKinds without swapping, preserves video tiles, and keeps audio in #cfAudioBin', async () => {
  const vm = require('node:vm');

  const elements = new Map();
  let appendCounts = new WeakMap();
  const makeEl = (tag = 'div', id = '') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, this); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl('div', m[1]);
        }
      },
      className: '', textContent: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      children: [], dataset: {}, style: {},
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      setAttribute() {},
      remove() {
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        this.parentNode = null;
      },
      focus() {},
      play: async () => {},
      appendChild(child) {
        if (!child) return child;
        if (child.parentNode && child.parentNode !== this) {
          child.parentNode.children = child.parentNode.children.filter(c => c !== child);
        }
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        this.children.push(child);
        child.parentNode = this;
        appendCounts.set(child, (appendCounts.get(child) || 0) + 1);
        if (child.id) elements.set(child.id, child);
        return child;
      },
      insertBefore(child, ref) {
        if (!child) return child;
        if (child.parentNode && child.parentNode !== this) {
          child.parentNode.children = child.parentNode.children.filter(c => c !== child);
        }
        const cur = this.children.indexOf(child);
        if (cur >= 0) this.children.splice(cur, 1);
        const refIdx = ref ? this.children.indexOf(ref) : -1;
        if (refIdx >= 0) this.children.splice(refIdx, 0, child);
        else this.children.push(child);
        child.parentNode = this;
        appendCounts.set(child, (appendCounts.get(child) || 0) + 1);
        return child;
      },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) return this.children.find(c => c.dataset?.cfTile === tm[1]) || null;
        if (sel.startsWith('audio[data-cf-aud=')) return this.children.find(c => c.tagName === 'AUDIO' && sel.includes(c.dataset?.cfAud || '__none__')) || null;
        if (sel === '.cf-tile-vid') return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-ava') return this._ava || (this._ava = makeEl('div'));
        if (sel === '.cf-tile-foot') return this._foot || (this._foot = makeEl('div'));
        if (sel === '.cf-tile-badges') return this._badges || (this._badges = makeEl('div'));
        if (sel === '.cf-pin-btn') return this._pinBtn || (this._pinBtn = makeEl('button'));
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-cf-tile]') return this.children.filter(c => c.dataset?.cfTile);
        return [];
      }
    };
    if (id) elements.set(id, el);
    return el;
  };

  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = [...tracks]; }
    getTracks() { return [...this._tracks]; }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
    getAudioTracks() { return this._tracks.filter(t => t.kind === 'audio'); }
    addTrack(tr) { if (!this._tracks.includes(tr)) this._tracks.push(tr); }
  }

  let lastPc = null;
  class FakeRTCPeerConnection {
    constructor() {
      this.signalingState = 'stable';
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      this._transceivers = [];
      lastPc = this;
    }
    getTransceivers() { return this._transceivers; }
    getSenders() { return []; }
    async setRemoteDescription() {}
    async createAnswer() { return { type: 'answer', sdp: 'v=0' }; }
    async setLocalDescription() {}
    close() {}
  }

  const bodyEl = makeEl('body', 'body');
  const mainEl = makeEl('div', 'main');
  makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    MediaStream: FakeMediaStream,
    RTCPeerConnection: FakeRTCPeerConnection,
    RTCSessionDescription: function (d) { return d; },
    RTCIceCandidate: function (c) { return c; },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c1' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);

  const root = path.join(__dirname, '..');
  // Подгружаем conference.js с хуком для прямого юнит-теста маршрутизации треков и патча сетки
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfTest = { C, ensurePeer, handleSignal, routePeerRemoteTracks, patchStageAndGrid, mountActiveShell, syncMediaElements };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'u_me', fio: 'Я Студент', role: 'student' };
    window.__cfTest.C.joined = true;
    window.__cfTest.C.activeId = 'c1';
    window.__cfTest.C.viewedId = 'c1';
    window.__cfTest.C.room = {
      id: 'c1', title: 'Тест Демки и Камер', subjectTitle: 'Предмет', hostId: 'u_host',
      mode: 'practice', status: 'live', participantCount: 2,
      participants: [
        { userId: 'u_host', fio: 'Преподаватель', role: 'teacher', isHost: true, micOn: true, camOn: true, screenOn: true },
        { userId: 'u_me', fio: 'Я Студент', role: 'student', isHost: false, micOn: false, camOn: false, screenOn: false }
      ]
    };
    window.__cfTest.mountActiveShell();
  `, sandbox);

  // Преподаватель сначала включил ДЕМОНСТРАЦИЮ (mid "0"), а потом КАМЕРУ (mid "1"), плюс аудио (mid "2")
  const screenTrack = { id: 'tr-scr', kind: 'video', readyState: 'live', muted: false };
  const camTrack = { id: 'tr-cam', kind: 'video', readyState: 'live', muted: false };
  const audioTrack = { id: 'tr-aud', kind: 'audio', readyState: 'live', muted: false };

  const entry = vm.runInContext(`window.__cfTest.ensurePeer('u_host')`, sandbox);
  assert.ok(lastPc);
  lastPc._transceivers = [
    { mid: '0', currentDirection: 'recvonly', receiver: { track: screenTrack } },
    { mid: '1', currentDirection: 'recvonly', receiver: { track: camTrack } },
    { mid: '2', currentDirection: 'recvonly', receiver: { track: audioTrack } }
  ];

  // Получаем offer с midKinds: 0->screen, 1->cam (обратный порядок, который раньше путал камеру и экран!)
  await vm.runInContext(`window.__cfTest.handleSignal({
    from: 'u_host',
    type: 'offer',
    data: { type: 'offer', sdp: 'v=0' },
    meta: { midKinds: { '0': 'screen', '1': 'cam' }, streamKinds: {}, trackKinds: {} }
  })`, sandbox);

  // Симулируем события ontrack (экран приходит первым, затем камера, затем аудио)
  lastPc.ontrack({ track: screenTrack, transceiver: lastPc._transceivers[0], streams: [] });
  lastPc.ontrack({ track: camTrack, transceiver: lastPc._transceivers[1], streams: [] });
  lastPc.ontrack({ track: audioTrack, transceiver: lastPc._transceivers[2], streams: [] });

  const remoteScreen = vm.runInContext(`window.__cfTest.C.remoteScreen.get('u_host')`, sandbox);
  const remoteCam = vm.runInContext(`window.__cfTest.C.remoteCam.get('u_host')`, sandbox);
  const remoteAudio = vm.runInContext(`window.__cfTest.C.remoteAudio.get('u_host')`, sandbox);
  assert.equal(remoteScreen.getVideoTracks()[0].id, 'tr-scr', 'screen track must stay in remoteScreen even when negotiated first');
  assert.equal(remoteCam.getVideoTracks()[0].id, 'tr-cam', 'camera track must stay in remoteCam even when negotiated second');
  assert.equal(remoteAudio.getAudioTracks()[0].id, 'tr-aud', 'audio track must be routed to remoteAudio');

  // Проверяем, что аудио-элемент смонтирован в постоянном #cfAudioBin в body (переживает переход в чаты/PiP)
  const audioBin = elements.get('cfAudioBin');
  assert.ok(audioBin && bodyEl.children.includes(audioBin), '#cfAudioBin must live on document.body');
  assert.equal(audioBin.children.length, 1, 'remote audio element should be mounted inside #cfAudioBin');

  // Проверяем, что на главной сцене показан экран преподавателя, а повторный patchStageAndGrid НЕ перевставляет существующие видеоплитки
  vm.runInContext(`window.__cfTest.patchStageAndGrid(); window.__cfTest.syncMediaElements();`, sandbox);
  const stageVid = elements.get('cfStageVideo');
  assert.equal(stageVid.srcObject, remoteScreen, 'stage video should display screen share stream');

  const gridEl = elements.get('cfGrid');
  assert.equal(gridEl.children.length, 2);
  const hostTile = gridEl.children[0];
  const beforeMoves = appendCounts.get(hostTile);
  vm.runInContext(`window.__cfTest.patchStageAndGrid(); window.__cfTest.syncMediaElements();`, sandbox);
  vm.runInContext(`window.__cfTest.patchStageAndGrid(); window.__cfTest.syncMediaElements();`, sandbox);
  assert.equal(appendCounts.get(hostTile), beforeMoves, 'existing participant tiles must not be re-appended/re-mounted when order is unchanged');

  // Если прикрепить участника без камеры на сцену, отображается заглушка #cfStagePh
  vm.runInContext(`
    window.__cfTest.C.room.participants[0].screenOn = false;
    window.__cfTest.C.pinnedId = 'u_me';
    window.__cfTest.patchStageAndGrid();
    window.__cfTest.syncMediaElements();
  `, sandbox);
  const stagePh = elements.get('cfStagePh');
  assert.equal(stagePh.hidden, false, 'stage placeholder must be visible when pinned participant has camera off');
  assert.equal(stageVid.hidden, true, 'stage video must be hidden when pinned participant has no video stream');
});

test('teacher receives student camera, screen, and audio even when ontrack fires mid-offer on reused sendonly transceivers, and server queues early signals before SSE opens', async (t) => {
  const vm = require('node:vm');

  // Часть 1: серверная буферизация раннего WebRTC-сигнала до открытия SSE-потока собеседником
  const app = installation(t, true);
  await app.start();
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch);
  const baseUrl = baseMatch[1];
  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  const space = tList.value.spaces[0];

  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'video', title: 'Early Signal Queue Test', allowStudentScreen: true }
  });
  const confId = created.value.room.id;
  await app.request('/api/message/conf/join', { token: teacher.token, body: { confId, micOn: true, camOn: true } });
  await app.request('/api/message/conf/join', { token: student.token, body: { confId, micOn: true, camOn: true } });

  // Преподаватель отправляет offer СРАЗУ после /join студента, пока SSE студента ещё не открыт!
  const earlySig = await app.request('/api/message/conf/signal', {
    token: teacher.token,
    body: {
      confId,
      to: student.user.id,
      type: 'offer',
      data: { type: 'offer', sdp: 'v=0\r\nearly-offer-sdp' },
      meta: { midKinds: { '1': 'cam' } }
    }
  });
  assert.equal(earlySig.status, 200);
  assert.equal(earlySig.value.queued, true, 'signal sent before recipient SSE opens must be queued');

  // Студент открывает SSE и сразу получает connected + буферизованный early-offer-sdp!
  const sseAbort = new AbortController();
  const sseRes = await fetch(baseUrl + '/api/message/conf/events?id=' + encodeURIComponent(confId), {
    headers: { Authorization: 'Bearer ' + student.token },
    signal: sseAbort.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  let sseBuf = '';
  for (let i = 0; i < 4 && !sseBuf.includes('early-offer-sdp'); i++) {
    const chunk = await reader.read();
    if (chunk.done) break;
    sseBuf += dec.decode(chunk.value, { stream: true });
  }
  sseAbort.abort();
  assert.match(sseBuf, /event: connected/);
  assert.match(sseBuf, /early-offer-sdp/, 'queued early offer must be flushed immediately when SSE connects');

  // Часть 2: клиент преподавателя (sendonly transceivers -> offer студента -> ontrack во время have-remote-offer!)
  const elements = new Map();
  const makeEl = (tag = 'div', id = '') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, this); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl('div', m[1]);
        }
      },
      className: '', textContent: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      children: [], dataset: {}, style: {},
      classList: { _set: new Set(), add(...cs) { cs.forEach(c => this._set.add(c)); }, remove(...cs) { cs.forEach(c => this._set.delete(c)); }, toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); }, contains(c) { return this._set.has(c); } },
      setAttribute() {}, remove() { if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); } }, focus() {}, play: async () => {},
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch) { if (ch && !this.children.includes(ch)) this.children.push(ch); return ch; },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) return this.children.find(c => c.dataset?.cfTile === tm[1]) || null;
        if (sel.startsWith('audio[data-cf-aud=')) return this.children.find(c => c.tagName === 'AUDIO' && sel.includes(c.dataset?.cfAud || '__none__')) || null;
        if (sel === '.cf-tile-vid') return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-ava') return this._ava || (this._ava = makeEl('div'));
        if (sel === '.cf-pin-btn') return this._pinBtn || (this._pinBtn = makeEl('button'));
        return null;
      },
      querySelectorAll() { return []; }
    };
    if (id) elements.set(id, el);
    return el;
  };

  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = [...tracks]; }
    getTracks() { return [...this._tracks]; }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
    getAudioTracks() { return this._tracks.filter(t => t.kind === 'audio'); }
    addTrack(tr) { if (!this._tracks.includes(tr)) this._tracks.push(tr); }
    removeTrack(tr) { this._tracks = this._tracks.filter(t => t !== tr); }
  }

  const studentAudTr = { id: 'st-aud', kind: 'audio', readyState: 'live', muted: false };
  const studentCamTr = { id: 'st-cam', kind: 'video', readyState: 'live', muted: false };
  const studentScrTr = { id: 'st-scr', kind: 'video', readyState: 'live', muted: false };

  let pcRef = null;
  class ReusedSendonlyPC {
    constructor() {
      this.signalingState = 'stable';
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      // Преподаватель уже отправляет свой звук (mid 0) и камеру (mid 1) как sendonly!
      this._transceivers = [
        { mid: '0', direction: 'sendonly', currentDirection: 'sendonly', sender: { track: { id: 't-aud', kind: 'audio', readyState: 'live' } }, receiver: { track: studentAudTr } },
        { mid: '1', direction: 'sendonly', currentDirection: 'sendonly', sender: { track: { id: 't-cam', kind: 'video', readyState: 'live' } }, receiver: { track: studentCamTr } },
        { mid: '2', direction: 'recvonly', currentDirection: 'sendonly', sender: { track: null }, receiver: { track: studentScrTr } }
      ];
      pcRef = this;
    }
    getTransceivers() { return this._transceivers; }
    getSenders() { return []; }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
      // В реальном браузере ontrack срабатывает ВО ВРЕМЯ setRemoteDescription, когда currentDirection ещё 'sendonly'!
      this.signalingState = 'have-remote-offer';
      this.ontrack({ track: studentAudTr, transceiver: this._transceivers[0], streams: [] });
      this.ontrack({ track: studentCamTr, transceiver: this._transceivers[1], streams: [] });
      this.ontrack({ track: studentScrTr, transceiver: this._transceivers[2], streams: [] });
    }
    async setLocalDescription() {
      // Только ПОСЛЕ setLocalDescription(answer) currentDirection меняется на sendrecv/recvonly
      this._transceivers[0].currentDirection = 'sendrecv';
      this._transceivers[1].currentDirection = 'sendrecv';
      this._transceivers[2].currentDirection = 'recvonly';
      this.localDescription = { type: 'answer', sdp: 'v=0' };
      this.signalingState = 'stable';
    }
    close() {}
  }

  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'main'); makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    MediaStream: FakeMediaStream,
    RTCPeerConnection: ReusedSendonlyPC,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c1' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  const root = path.join(__dirname, '..');
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfTest = { C, ensurePeer, handleSignal, mountActiveShell, patchStageAndGrid, syncMediaElements };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'tch_1', fio: 'Преподаватель', role: 'teacher' };
    window.__cfTest.C.joined = true;
    window.__cfTest.C.activeId = 'c1';
    window.__cfTest.C.viewedId = 'c1';
    window.__cfTest.C.room = {
      id: 'c1', title: 'Урок', subjectTitle: 'Предмет', teacherId: 'tch_1',
      mode: 'video', status: 'live', participantCount: 2,
      participants: [
        { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: true, screenOn: false },
        { userId: 'std_1', fio: 'Ученик', role: 'student', micOn: true, camOn: true, screenOn: true }
      ]
    };
    window.__cfTest.mountActiveShell();
    window.__cfTest.ensurePeer('std_1');
  `, sandbox);

  // Студент присылает offer с камерой (mid 1), экраном (mid 2) и микрофоном (mid 0)
  await vm.runInContext(`window.__cfTest.handleSignal({
    from: 'std_1',
    type: 'offer',
    data: { type: 'offer', sdp: 'v=0' },
    meta: { midKinds: { '1': 'cam', '2': 'screen' }, streamKinds: {}, trackKinds: {} }
  })`, sandbox);

  assert.ok(pcRef);
  const stCam = vm.runInContext(`window.__cfTest.C.remoteCam.get('std_1')`, sandbox);
  const stScr = vm.runInContext(`window.__cfTest.C.remoteScreen.get('std_1')`, sandbox);
  const stAud = vm.runInContext(`window.__cfTest.C.remoteAudio.get('std_1')`, sandbox);
  assert.equal(stCam?.getVideoTracks()[0]?.id, 'st-cam', 'teacher must receive student camera track after sendonly->sendrecv renegotiation');
  assert.equal(stScr?.getVideoTracks()[0]?.id, 'st-scr', 'teacher must receive student screen track after renegotiation');
  assert.equal(stAud?.getAudioTracks()[0]?.id, 'st-aud', 'teacher must receive student audio track after sendonly->sendrecv renegotiation');
});

test('Zoom-style raise-hand queue, lower_all_hands moderation, low-latency WebRTC hints, crisp screen share params, and conference customization work end-to-end', async (t) => {
  const vm = require('node:vm');

  // 1. Серверная часть: handRaisedAt + lower_all_hands + force_lower_hand
  const app = installation(t, true);
  await app.start();
  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  const space = tList.value.spaces[0];

  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'video', title: 'Zoom Features Test', allowStudentScreen: true }
  });
  const confId = created.value.room.id;
  await app.request('/api/message/conf/join', { token: teacher.token, body: { confId, micOn: true, camOn: true } });
  await app.request('/api/message/conf/join', { token: student.token, body: { confId, micOn: false, camOn: false } });

  const raiseRes = await app.request('/api/message/conf/state', {
    token: student.token,
    body: { confId, handRaised: true }
  });
  assert.equal(raiseRes.status, 200);
  assert.equal(raiseRes.value.self.handRaised, true);
  assert.ok(raiseRes.value.self.handRaisedAt > 0, 'handRaisedAt timestamp must be recorded');

  const lowerAll = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'lower_all_hands' }
  });
  assert.equal(lowerAll.status, 200);
  const stuPeer = lowerAll.value.room.participants.find(p => p.userId === student.user.id);
  assert.equal(stuPeer.handRaised, false);
  assert.equal(stuPeer.handRaisedAt, 0);

  // 2. Клиентская часть: Zoom-баннер поднятой руки, low-latency hints, crisp screen params, кастомизация
  const elements = new Map();
  const makeEl = (tag = 'div', id = '') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, el); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl('div', m[1]);
        }
      },
      className: '', textContent: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      children: [], dataset: {},
      style: { _vars: {}, setProperty(k, v) { this._vars[k] = v; }, removeProperty(k) { delete this._vars[k]; } },
      classList: { _set: new Set(), add(...cs) { cs.forEach(c => this._set.add(c)); }, remove(...cs) { cs.forEach(c => this._set.delete(c)); }, toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); }, contains(c) { return this._set.has(c); } },
      setAttribute() {}, remove() { if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); } }, focus() {}, play: async () => {},
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch, ref) {
        if (!ch) return ch;
        const cur = this.children.indexOf(ch);
        if (cur >= 0) this.children.splice(cur, 1);
        const rIdx = ref ? this.children.indexOf(ref) : -1;
        if (rIdx >= 0) this.children.splice(rIdx, 0, ch);
        else this.children.push(ch);
        return ch;
      },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) return this.children.find(c => c.dataset?.cfTile === tm[1]) || null;
        if (sel === '.cf-tile-vid') return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-ava') return this._ava || (this._ava = makeEl('div'));
        if (sel === '.cf-pin-btn') return this._pinBtn || (this._pinBtn = makeEl('button'));
        if (sel === '.cf-hand-pill') return this._handPill || (this._handPill = makeEl('span'));
        if (sel === '.cf-hand-num') return this._handNum || (this._handNum = makeEl('b'));
        return null;
      },
      querySelectorAll() { return []; }
    };
    if (id) elements.set(id, el);
    return el;
  };

  let lastScreenParams = null;
  let lastCamParams = null;
  const fakeScreenSender = {
    track: { id: 'scr-1', kind: 'video', readyState: 'live' },
    getParameters: () => ({ encodings: [{}] }),
    setParameters: async (p) => { lastScreenParams = p; }
  };
  const fakeCamSender = {
    track: { id: 'cam-1', kind: 'video', readyState: 'live' },
    getParameters: () => ({ encodings: [{}] }),
    setParameters: async (p) => { lastCamParams = p; }
  };
  const fakeVideoReceiver = { track: { kind: 'video' }, playoutDelayHint: 0.5, jitterBufferTarget: 250 };
  const fakeAudioReceiver = { track: { kind: 'audio' }, playoutDelayHint: 0.5, jitterBufferTarget: 250 };

  const ls = { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'main'); makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    localStorage: ls,
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c1' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  const root = path.join(__dirname, '..');
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfZoom = { C, mountActiveShell, patchActiveRoom, updatePref, applyScreenSenderParams, applyCamSenderParams, applyLowLatencyReceiver };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'tch_1', fio: 'Преподаватель', role: 'teacher' };
    window.__cfZoom.C.joined = true;
    window.__cfZoom.C.activeId = 'c1';
    window.__cfZoom.C.viewedId = 'c1';
    window.__cfZoom.C.room = {
      id: 'c1', title: 'Zoom Лекция', subjectTitle: 'Предмет', teacherId: 'tch_1',
      mode: 'video', status: 'live', createdAt: Date.now() - 5000, participantCount: 3,
      participants: [
        { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'std_2', fio: 'Второй Студент', role: 'student', group: 'ИСУ-26-2', micOn: false, camOn: false, screenOn: false, handRaised: true, handRaisedAt: 200, joinedAt: 2 },
        { userId: 'std_1', fio: 'Первый Студент', role: 'student', group: 'ИСУ-26-1', micOn: false, camOn: false, screenOn: false, handRaised: true, handRaisedAt: 100, joinedAt: 3 }
      ]
    };
    window.__cfZoom.mountActiveShell();
    window.__cfZoom.patchActiveRoom();
  `, sandbox);

  // Проверяем новую аккуратную систему поднятых рук:
  // 1) всплывающий верхний баннер #cfHandBanner полностью удалён
  assert.equal(elements.has('cfHandBanner'), false, 'intrusive top hand banner #cfHandBanner must be removed');

  // 2) плитки поднятых рук аккуратно поднимаются в самое начало списка камер в порядке очереди (std_1, затем std_2),
  //    значок руки стоит в правом верхнем углу (после .grow) и позволяет преподавателю опустить руку
  const grid = elements.get('cfGrid');
  assert.equal(grid.children[0].dataset.cfTile, 'std_1');
  assert.equal(grid.children[0].classList.contains('hand-raised'), true);
  assert.equal(grid.children[1].dataset.cfTile, 'std_2');
  assert.match(grid.children[0].innerHTML, /<span class="grow"><\/span>\s*<button[^>]*class="cf-hand-pill"/, 'raised hand badge must be in top-right corner of tile');
  const firstHandPill = grid.children[0].querySelector('.cf-hand-pill');
  assert.equal(firstHandPill.hidden, false);
  assert.equal(firstHandPill.classList.contains('can-lower'), true);

  // Проверяем плавную низкую задержку приёмника (не 0 мс, чтобы не было рывков и PLI-штормов!)
  sandbox.__rxVid = { receiver: fakeVideoReceiver };
  sandbox.__rxAud = { receiver: fakeAudioReceiver };
  sandbox.__tx = fakeScreenSender;
  sandbox.__camTx = fakeCamSender;
  vm.runInContext(`
    window.__cfZoom.applyLowLatencyReceiver(window.__rxVid);
    window.__cfZoom.applyLowLatencyReceiver(window.__rxAud);
    window.__cfZoom.applyScreenSenderParams(window.__tx, 1);
    window.__cfZoom.applyCamSenderParams(window.__camTx, 1);
  `, sandbox);
  assert.equal(fakeVideoReceiver.playoutDelayHint, 0.08);
  assert.equal(fakeVideoReceiver.jitterBufferTarget, 80);
  assert.equal(fakeAudioReceiver.playoutDelayHint, 0.05);
  assert.equal(fakeAudioReceiver.jitterBufferTarget, 50);
  assert.equal(lastScreenParams.degradationPreference, 'maintain-resolution', '1-on-1 screen share keeps crisp resolution');
  assert.equal(lastScreenParams.encodings[0].scaleResolutionDownBy, 1.0);
  assert.equal(lastScreenParams.encodings[0].maxBitrate, 4_200_000, 'high screen preset caps per-peer bitrate cleanly');
  assert.equal(lastCamParams.encodings[0].maxBitrate, 1_100_000, '1-on-1 camera uses smooth 1.1 Mbps budget');

  // При 6 собеседниках в P2P-сетке битрейт, fps и деградация автоматически адаптируются под нагрузку
  vm.runInContext(`
    window.__cfZoom.C.screenOn = true;
    window.__cfZoom.applyScreenSenderParams(window.__tx, 6);
    window.__cfZoom.applyCamSenderParams(window.__camTx, 6);
    window.__cfZoom.C.screenOn = false;
  `, sandbox);
  assert.ok(lastScreenParams.encodings[0].maxBitrate <= 1_200_000, 'multi-peer screen share scales per-peer bitrate down');
  assert.ok(lastScreenParams.encodings[0].maxFramerate <= 24, 'multi-peer screen share lowers fps to avoid encoder saturation');
  assert.equal(lastScreenParams.degradationPreference, 'balanced', 'multi-peer screen share avoids 1fps stalls');
  assert.ok(lastCamParams.encodings[0].maxBitrate <= 200_000, 'camera scales down strongly when sharing screen to many peers');
  assert.ok(lastCamParams.encodings[0].scaleResolutionDownBy >= 2.0);

  // Проверяем, что бесполезная кнопка приближения (#cfStageFitBtn) удалена, а Zoom-разделитель (#cfSplitter) присутствует
  assert.equal(elements.has('cfStageFitBtn'), false, 'useless zoom/fit button must be removed');
  assert.ok(elements.has('cfSplitter'), 'Zoom split-screen divider should be mounted');
  assert.equal(elements.get('cfSplitter').hidden, true, 'splitter hidden when stage is inactive');

  // Проверяем глобальную тему KU Message + практичные настройки конференций (макс. качество демки, Speaker View) без лишней кастомизации
  vm.runInContext(`
    setPref('followPortal', false);
    setPref('mode', 'midnight');
    setPref('palette', 'violet');
    window.__cfZoom.updatePref({ screenQuality: 'max', viewMode: 'speaker' }, { reapplyMedia: true });
    window.__cfZoom.applyScreenSenderParams(window.__tx, 1);
    window.__cfZoom.C.drawer = 'devices';
    window.__cfZoom.patchActiveRoom();
  `, sandbox);
  assert.equal(sandbox.document.documentElement.dataset.mode, 'dark');
  assert.equal(sandbox.document.documentElement.dataset.surface, 'midnight');
  assert.equal(sandbox.document.documentElement.dataset.palette, 'violet');
  assert.equal(lastScreenParams.encodings[0].maxBitrate, 6_000_000);
  assert.equal(JSON.parse(ls.getItem('ku_conf_prefs_v1')).screenQuality, 'max');
  // В режиме Speaker View сцена и Zoom-разделитель автоматически активируются
  assert.equal(elements.get('cfStage').hidden, false);
  assert.equal(elements.get('cfSplitter').hidden, false);
  // В шторке настроек нет лишних пунктов кастомизации плиток/тем
  const drawerHTML = elements.get('cfDrawerHost').innerHTML;
  assert.doesNotMatch(drawerHTML, /data-cf-size|data-app-rad|cfPrefMirror|cfPrefHideNoVid|cfPrefNames|cf-theme-grid|cfPrefReset/);
  assert.match(drawerHTML, /cfDevMic/);
  assert.match(drawerHTML, /cfDevCam/);

  // Проверяем Zoom-пагинацию камер на телефоне (по 4 камеры на экран при > 4 участниках в сетке)
  sandbox.matchMedia = (q) => ({ matches: q.includes('max-width: 720px'), addEventListener() {} });
  vm.runInContext(`
    window.__cfZoom.C.drawer = '';
    window.__cfZoom.C.room.participants = [
      { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 1 },
      { userId: 's1', fio: 'Студент 1', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 2 },
      { userId: 's2', fio: 'Студент 2', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 3 },
      { userId: 's3', fio: 'Студент 3', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 4 },
      { userId: 's4', fio: 'Студент 4', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 5 },
      { userId: 's5', fio: 'Студент 5', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 6 }
    ];
    window.__cfZoom.updatePref({ viewMode: 'gallery' });
  `, sandbox);
  const mobileGrid = elements.get('cfGrid');
  const pager = elements.get('cfPager');
  assert.equal(pager.hidden, false, 'mobile gallery pager should appear for >4 participants');
  assert.equal(mobileGrid.children.filter(c => !c.hidden).length, 4, 'page 1 should display 4 camera tiles');
  assert.equal(mobileGrid.children.filter(c => c.hidden).length, 2, 'off-page tiles stay mounted but hidden');
  vm.runInContext(`
    window.__cfZoom.C.mobilePage = 1;
    window.__cfZoom.patchActiveRoom();
  `, sandbox);
  assert.equal(mobileGrid.children.filter(c => !c.hidden).length, 2, 'page 2 should display remaining 2 tiles');
});

test('conference avoids lag regressions: <=2 default STUN servers, ice_batch signaling, single shared AudioContext, and coalesced SDP offers', async (t) => {
  const vm = require('node:vm');

  const app = installation(t, true);
  await app.start();
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch);
  const baseUrl = baseMatch[1];
  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  const space = tList.value.spaces[0];

  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'video', title: 'Lag Fix Verification' }
  });
  const confId = created.value.room.id;
  const stunUrls = (created.value.room.iceServers || []).flatMap(s => Array.isArray(s.urls) ? s.urls : [s.urls]).filter(Boolean);
  assert.ok(stunUrls.length >= 1 && stunUrls.length <= 2, 'default ICE config should use at most 2 STUN servers to avoid slow discovery');

  await app.request('/api/message/conf/join', { token: teacher.token, body: { confId, micOn: true, camOn: true } });
  await app.request('/api/message/conf/join', { token: student.token, body: { confId, micOn: false, camOn: false } });

  // Проверяем пакетную отправку ICE-кандидатов (ice_batch) через сервер
  const badBatch = await app.request('/api/message/conf/signal', {
    token: teacher.token,
    body: { confId, to: student.user.id, type: 'ice_batch', data: { candidates: [] } }
  });
  assert.equal(badBatch.status, 400);

  const sseAbort = new AbortController();
  const sseRes = await fetch(baseUrl + '/api/message/conf/events?id=' + encodeURIComponent(confId), {
    headers: { Authorization: 'Bearer ' + student.token },
    signal: sseAbort.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  await reader.read(); // connected

  const okBatch = await app.request('/api/message/conf/signal', {
    token: teacher.token,
    body: {
      confId,
      to: student.user.id,
      type: 'ice_batch',
      data: { candidates: [{ candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host' }, { candidate: 'candidate:2 1 udp 1 127.0.0.1 5001 typ host' }] }
    }
  });
  assert.equal(okBatch.status, 200);
  const batchChunk = await reader.read();
  sseAbort.abort();
  const batchText = dec.decode(batchChunk.value);
  assert.match(batchText, /"type":"ice_batch"/);
  assert.match(batchText, /candidate:2/);

  // Клиент: единый AudioContext (не пересоздаётся) и схлопывание дублирующихся offer при addTrack + onnegotiationneeded
  let audioCtxCreated = 0;
  let audioCtxClosed = 0;
  let offersSent = 0;
  class FakeAudioContext {
    constructor() { audioCtxCreated += 1; this.state = 'running'; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 256, frequencyBinCount: 128, getByteFrequencyData() {}, disconnect() {} }; }
    close() { audioCtxClosed += 1; this.state = 'closed'; }
  }
  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = [...tracks]; }
    getTracks() { return [...this._tracks]; }
    getVideoTracks() { return this._tracks.filter(x => x.kind === 'video'); }
    getAudioTracks() { return this._tracks.filter(x => x.kind === 'audio'); }
  }
  let createdPc = null;
  class CoalescePC {
    constructor() {
      this.signalingState = 'stable';
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      this._senders = [];
      createdPc = this;
    }
    addTrack(track) {
      const sender = { track, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {} };
      this._senders.push(sender);
      return sender;
    }
    getTransceivers() { return []; }
    createDataChannel() { return {}; }
    async setLocalDescription() {
      this.localDescription = { type: 'offer', sdp: 'v=0' };
      this.signalingState = 'have-local-offer';
    }
    async addIceCandidate() {}
    close() { this.signalingState = 'closed'; }
  }

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    AudioContext: FakeAudioContext,
    MediaStream: FakeMediaStream,
    RTCPeerConnection: CoalescePC,
    fetch: async (u, opts) => {
      if (String(u).includes('/message/conf/signal') && opts && opts.body) {
        const parsed = JSON.parse(opts.body);
        if (parsed.type === 'offer') offersSent += 1;
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c1' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: { appendChild() {}, querySelector: () => null },
      createElement: () => ({ dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} }),
      getElementById: () => null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  const root = path.join(__dirname, '..');
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfPerf = { C, ensurePeer, attachVoiceMonitor, clearAllAnalysers };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'u_z', fio: 'Teacher', role: 'teacher' };
    window.__cfPerf.C.joined = true;
    window.__cfPerf.C.activeId = 'c1';
    window.__cfPerf.C.room = { id: 'c1', participants: [], iceServers: [] };
    window.__cfPerf.C.camOn = true;
    window.__cfPerf.C.camStream = new MediaStream([{ id: 'cam-1', kind: 'video', readyState: 'live' }]);
    const s1 = new MediaStream([{ id: 'aud-1', kind: 'audio', readyState: 'live' }]);
    const s2 = new MediaStream([{ id: 'aud-2', kind: 'audio', readyState: 'live' }]);
    window.__cfPerf.attachVoiceMonitor('p1', s1);
    window.__cfPerf.attachVoiceMonitor('p1', s1);
    window.__cfPerf.attachVoiceMonitor('p2', s2);
    window.__cfPerf.ensurePeer('u_a');
  `, sandbox);

  // Симулируем немедленный onnegotiationneeded после addTrack — должен уйти строго ОДИН offer!
  assert.ok(createdPc);
  createdPc.onnegotiationneeded();
  await new Promise(r => setTimeout(r, 30));

  assert.equal(audioCtxCreated, 1, 'multiple voice monitors and repeated calls must share a single AudioContext');
  assert.equal(audioCtxClosed, 0, 'shared AudioContext must not be destroyed on repeated attachVoiceMonitor calls');
  assert.equal(offersSent, 1, 'addTrack + onnegotiationneeded must coalesce into a single SDP offer');

  vm.runInContext('window.__cfPerf.clearAllAnalysers();', sandbox);
  assert.equal(audioCtxClosed, 1, 'shared AudioContext closes cleanly on leave');
});

test('active speaker switches dynamically to whoever is talking right now, deduplicates stage camera tile, and renders mobile More dock cleanly', async () => {
  const vm = require('node:vm');
  const elements = new Map();
  const makeEl = (tag = 'div', id = '') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, el); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl('div', m[1]);
        }
      },
      className: '', textContent: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      children: [], dataset: {},
      style: { _vars: {}, setProperty(k, v) { this._vars[k] = v; }, removeProperty(k) { delete this._vars[k]; } },
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      setAttribute() {},
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this);
          if (i >= 0) this.parentNode.children.splice(i, 1);
          this.parentNode = null;
        }
      },
      focus() {}, play: async () => {}, pause() {},
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch, ref) {
        if (!ch) return ch;
        const cur = this.children.indexOf(ch);
        if (cur >= 0) this.children.splice(cur, 1);
        const rIdx = ref ? this.children.indexOf(ref) : -1;
        if (rIdx >= 0) this.children.splice(rIdx, 0, ch);
        else this.children.push(ch);
        return ch;
      },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) return this.children.find(c => c.dataset?.cfTile === tm[1]) || null;
        if (sel === '.cf-tile-vid') return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-ava') return this._ava || (this._ava = makeEl('div'));
        if (sel === '.cf-pin-btn') return this._pinBtn || (this._pinBtn = makeEl('button'));
        if (sel === '.cf-mic-ic') return this._micIc || (this._micIc = makeEl('span'));
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-cf-tile]') return (elements.get('cfGrid')?.children || []).filter(c => c.dataset?.cfTile);
        return [];
      }
    };
    if (id) elements.set(id, el);
    return el;
  };

  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'main'); makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');

  const levels = { std_1: 0, std_2: 0 };
  const makePeerEntry = (uid) => ({
    pc: {
      signalingState: 'stable',
      getReceivers: () => [{
        track: { kind: 'audio', readyState: 'live' },
        getSynchronizationSources: () => [{ audioLevel: levels[uid] || 0 }]
      }],
      getTransceivers: () => []
    }
  });

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c1' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: (sel) => sel === '[data-cf-tile]' ? (elements.get('cfGrid')?.children || []).filter(c => c.dataset?.cfTile) : [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  const root = path.join(__dirname, '..');
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfSpk = { C, mountActiveShell, patchActiveRoom, pollActiveSpeakers, updatePref };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  sandbox.__p1 = makePeerEntry('std_1');
  sandbox.__p2 = makePeerEntry('std_2');
  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'tch_1', fio: 'Преподаватель', role: 'teacher' };
    window.__cfSpk.C.joined = true;
    window.__cfSpk.C.activeId = 'c1';
    window.__cfSpk.C.viewedId = 'c1';
    window.__cfSpk.C.prefs.viewMode = 'speaker';
    window.__cfSpk.C.peers.set('std_1', window.__p1);
    window.__cfSpk.C.peers.set('std_2', window.__p2);
    window.__cfSpk.C.room = {
      id: 'c1', title: 'Семинар', subjectTitle: 'Предмет', teacherId: 'tch_1',
      mode: 'video', status: 'live', createdAt: Date.now() - 5000, participantCount: 3,
      participants: [
        { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'std_1', fio: 'Алина', role: 'student', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 2 },
        { userId: 'std_2', fio: 'Данияр', role: 'student', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 3 }
      ]
    };
    window.__cfSpk.mountActiveShell();
    window.__cfSpk.patchActiveRoom();
  `, sandbox);

  // 1. Начинает говорить Алина (std_1) -> мгновенно становится докладчиком на сцене, её дублирующая плитка в ленте скрывается
  levels.std_1 = 0.25; levels.std_2 = 0;
  vm.runInContext('window.__cfSpk.pollActiveSpeakers(1000);', sandbox);
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:std_1', 'speaking participant std_1 must become active stage speaker');
  assert.match(elements.get('cfStageBadge').innerHTML, /Алина/);
  assert.match(elements.get('cfStageBadge').innerHTML, /Говорит/);
  const visibleTiles1 = elements.get('cfGrid').children.filter(c => !c.hidden).map(c => c.dataset.cfTile);
  assert.equal(visibleTiles1.includes('std_1'), false, 'active stage speaker tile must not duplicate in filmstrip');
  assert.equal(visibleTiles1.length, 2, 'other 2 participants remain visible in filmstrip');

  // 2. Алина замолкает, начинает говорить Данияр (std_2) -> сцена быстро переключается на Данияра (без залипания!)
  levels.std_1 = 0; levels.std_2 = 0.30;
  vm.runInContext('window.__cfSpk.pollActiveSpeakers(1300); window.__cfSpk.pollActiveSpeakers(1600);', sandbox);
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:std_2', 'stage must switch cleanly to std_2 once std_1 stops talking');
  assert.match(elements.get('cfStageBadge').innerHTML, /Данияр/);
  const visibleTiles2 = elements.get('cfGrid').children.filter(c => !c.hidden).map(c => c.dataset.cfTile);
  assert.equal(visibleTiles2.includes('std_2'), false, 'new stage speaker std_2 must not duplicate in filmstrip');
  assert.equal(visibleTiles2.includes('std_1'), true, 'previous speaker std_1 reappears in filmstrip');

  // 3. Мобильная кнопка «Ещё» (#cfMoreBtn) открывает и закрывает шторку .cf-dock-more
  const dockEl = elements.get('cfDock');
  assert.match(dockEl.innerHTML, /cfMoreBtn/);
  assert.match(dockEl.innerHTML, /cfDockMore/);
  const moreBtn = elements.get('cfMoreBtn');
  assert.ok(moreBtn && typeof moreBtn.onclick === 'function');
  moreBtn.onclick();
  assert.match(dockEl.innerHTML, /cf-dock-more open/);
  elements.get('cfMoreBtn').onclick();
  assert.doesNotMatch(dockEl.innerHTML, /cf-dock-more open/);

  // 4. Мобильная страница 2 с 3 оставшимися плитками выставляет класс cf-tile-span-last на 3-й видимой плитке (а не по :nth-of-type)
  sandbox.matchMedia = (q) => ({ matches: q.includes('max-width: 720px'), addEventListener() {} });
  vm.runInContext(`
    window.__cfSpk.C.room.participants = [
      { userId: 'tch_1', fio: 'Преп', role: 'teacher', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 1 },
      { userId: 's1', fio: 'S1', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 2 },
      { userId: 's2', fio: 'S2', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 3 },
      { userId: 's3', fio: 'S3', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 4 },
      { userId: 's4', fio: 'S4', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 5 },
      { userId: 's5', fio: 'S5', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 6 },
      { userId: 's6', fio: 'S6', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 7 }
    ];
    window.__cfSpk.C.mobilePage = 1;
    window.__cfSpk.updatePref({ viewMode: 'gallery' });
  `, sandbox);
  const page2Visible = elements.get('cfGrid').children.filter(c => !c.hidden);
  assert.equal(page2Visible.length, 3, 'page 2 should show remaining 3 tiles');
  assert.equal(page2Visible[2].classList.contains('cf-tile-span-last'), true, '3rd visible tile on page 2 must get cf-tile-span-last for centered 2+1 layout');
});

test('teacher gets persistent attendance and analytics report upon ending a conference and can inspect it from history while students cannot access others attendance', async (t) => {
  const vm = require('node:vm');
  const app = installation(t, true);
  await app.start();
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch);
  const baseUrl = baseMatch[1];

  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  const space = tList.value.spaces[0];

  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'video', title: 'Лекция с учётом посещаемости' }
  });
  assert.equal(created.status, 200);
  const confId = created.value.room.id;

  await app.request('/api/message/conf/join', { token: teacher.token, body: { confId, micOn: true, camOn: true } });
  await app.request('/api/message/conf/join', { token: student.token, body: { confId, micOn: false, camOn: false } });
  await app.request('/api/message/conf/state', { token: student.token, body: { confId, micOn: true, camOn: true, handRaised: true } });
  await app.request('/api/message/conf/chat', { token: student.token, body: { confId, text: 'Присутствую на занятии!' } });
  await app.request('/api/message/conf/react', { token: student.token, body: { confId, emoji: '👍' } });

  // Завершаем конференцию и проверяем отчёт сразу в ответе /end
  const ended = await app.request('/api/message/conf/end', { token: teacher.token, body: { confId } });
  assert.equal(ended.status, 200);
  const summary = ended.value.summary;
  assert.equal(summary.id, confId);
  assert.ok(summary.stats, 'summary must include stats');
  assert.ok(summary.stats.attendedCount >= 1);
  assert.equal(summary.stats.chatCount, 1);
  assert.equal(summary.stats.handsTotal, 1);
  assert.equal(summary.stats.reactionsCount, 1);
  assert.ok(Array.isArray(summary.students) && summary.students.length >= 1);
  const stuRow = summary.students.find(s => s.userId === student.user.id);
  assert.ok(stuRow, 'attended student must appear in report roster');
  assert.equal(stuRow.status, 'present');
  assert.equal(stuRow.hadMic, true);
  assert.equal(stuRow.hadCam, true);
  assert.equal(stuRow.handsRaised, 1);
  assert.equal(stuRow.chatCount, 1);
  assert.equal(stuRow.joinCount, 1);
  assert.ok(stuRow.firstJoinedAt > 0);
  assert.equal(summary.messages.length, 1);
  assert.equal(summary.messages[0].text, 'Присутствую на занятии!');

  // Студент видит в /report ТОЛЬКО свою посещаемость и запись (без чужих студентов, статистики и чата),
  // а в /list у него canView: true, hasReport: false и нет students
  const stuRep = await app.request('/api/message/conf/report?id=' + encodeURIComponent(confId), { token: student.token });
  assert.equal(stuRep.status, 200);
  assert.equal(stuRep.value.role, 'student');
  assert.ok(stuRep.value.report && stuRep.value.report.myAttendance);
  assert.equal(stuRep.value.report.myAttendance.status, 'present');
  assert.equal(stuRep.value.report.students, undefined, 'student report must never leak other students');
  assert.equal(stuRep.value.report.stats, undefined, 'student report must never leak aggregate class stats');
  assert.equal(stuRep.value.report.messages, undefined, 'student report must never leak teacher chat export');
  const stuList = await app.request('/api/message/conf/list', { token: student.token });
  const stuHist = stuList.value.history.find(h => h.id === confId);
  assert.ok(stuHist);
  assert.equal(stuHist.hasReport, false);
  assert.equal(stuHist.canView, true);
  assert.equal(stuHist.students, undefined);
  assert.ok(stuHist.myAttendance && stuHist.myAttendance.status === 'present');

  // Преподавателю история отдаёт hasReport: true и полный отчёт через /report
  const tchList = await app.request('/api/message/conf/list', { token: teacher.token });
  const tchHist = tchList.value.history.find(h => h.id === confId);
  assert.ok(tchHist);
  assert.equal(tchHist.hasReport, true);
  assert.ok(tchHist.stats && tchHist.stats.attendedCount >= 1);

  const tchRep = await app.request('/api/message/conf/report?id=' + encodeURIComponent(confId), { token: teacher.token });
  assert.equal(tchRep.status, 200);
  assert.equal(tchRep.value.report.id, confId);

  // Клиент: кликабельная история в списке и открытие отчёта по #/conf/<id>
  const elements = new Map();
  const makeEl = (id = '') => {
    const el = {
      id, _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) if (!elements.has(m[1])) makeEl(m[1]);
      },
      textContent: '', value: '', hidden: false, disabled: false, children: [], dataset: {}, style: {},
      classList: { _set: new Set(), add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); }, toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); }, contains(c) { return this._set.has(c); } },
      setAttribute() {}, remove() {}, focus() {}, appendChild(c) { return c; }, addEventListener() {},
      querySelector(sel) {
        if (sel === '.dlg-b') return el;
        return sel.startsWith('#') ? (elements.get(sel.slice(1)) || null) : null;
      },
      querySelectorAll() { return []; }
    };
    if (id) elements.set(id, el);
    return el;
  };
  const mainEl = makeEl('main');
  makeEl('app'); makeEl('list'); makeEl('km');
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    fetch: (u, opts) => fetch(String(u).startsWith('http') ? u : baseUrl + u, opts),
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: baseUrl, hostname: '127.0.0.1', pathname: '/ku-message/', href: baseUrl + '/ku-message/', hash: '#/conf/' + confId },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: makeEl('body'),
      createElement: () => makeEl(),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  const root = path.join(__dirname, '..');
  for (const rel of ['public/i18n.js', 'ku-message/core.js', 'ku-message/conference.js', 'ku-message/views.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  vm.runInContext(`
    M.token = ${JSON.stringify(teacher.token)};
    M.user = ${JSON.stringify(teacher.user)};
    M.list = ${JSON.stringify(tList.value)};
    M.tab = 'confs';
  `, sandbox);

  await vm.runInContext('window.KUConf.refreshConfs()', sandbox);
  const histListHtml = vm.runInContext('window.KUConf.confsListHTML(() => true)', sandbox);
  assert.match(histListHtml, new RegExp(`#/conf/${confId}`), 'teacher history item must be clickable to open report');
  assert.match(histListHtml, /cf-hcard/, 'history items must use organized cf-hcard layout');
  assert.match(histListHtml, /cf-hist-pill att/, 'teacher history item should display organized attendance pill');

  await vm.runInContext(`window.KUConf.openConference(${JSON.stringify(confId)})`, sandbox);
  assert.match(mainEl.innerHTML, /cfReportPane/, 'opening finished conference as teacher renders attendance report');
  assert.match(mainEl.innerHTML, /Лекция с учётом посещаемости/);
  assert.match(mainEl.innerHTML, /cfRepCopyBtn/);
  assert.match(mainEl.innerHTML, /cfRepCsvBtn/);
  assert.match(mainEl.innerHTML, /Присутствовал/);

  // Проверяем сохранность истории после перезапуска сервера
  await app.stop();
  await app.start();
  const afterRestart = await app.request('/api/message/conf/report?id=' + encodeURIComponent(confId), { token: teacher.token });
  assert.equal(afterRestart.status, 200, 'conference attendance report must persist across server restart');
  assert.equal(afterRestart.value.report.id, confId);
});

test('conference prevents black video boxes, rebinds fresh MediaStreams on track swap, switches speaker via P2P DataChannel, and supports Zoom tap-to-enlarge, 2x stage zoom, and mobile slides', async () => {
  const vm = require('node:vm');
  const elements = new Map();
  const makeEl = (tag = 'div', id = '') => {
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, el); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl(m[1].includes('Video') ? 'video' : 'div', m[1]);
        }
      },
      className: '', textContent: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      videoWidth: tag === 'video' ? 0 : undefined,
      readyState: tag === 'video' ? 0 : undefined,
      children: [], dataset: {},
      style: { _vars: {}, setProperty(k, v) { this._vars[k] = v; }, removeProperty(k) { delete this._vars[k]; } },
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
      setAttribute() {},
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this);
          if (i >= 0) this.parentNode.children.splice(i, 1);
          this.parentNode = null;
        }
      },
      focus() {}, play: async () => { el.paused = false; }, pause() { el.paused = true; },
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch, ref) {
        if (!ch) return ch;
        const cur = this.children.indexOf(ch);
        if (cur >= 0) this.children.splice(cur, 1);
        const rIdx = ref ? this.children.indexOf(ref) : -1;
        if (rIdx >= 0) this.children.splice(rIdx, 0, ch);
        else this.children.push(ch);
        return ch;
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch(ev, payload) {
        for (const fn of listeners.get(ev) || []) fn(payload || {});
      },
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) return this.children.find(c => c.dataset?.cfTile === tm[1]) || null;
        if (sel.startsWith('video[data-cf-vid=')) return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-vid') return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-ava') return this._ava || (this._ava = makeEl('div'));
        if (sel === '.cf-pin-btn') return this._pinBtn || (this._pinBtn = makeEl('button'));
        if (sel === '.cf-hand-pill') return this._handPill || (this._handPill = makeEl('button'));
        if (sel === '.cf-hand-num') return this._handNum || (this._handNum = makeEl('b'));
        if (sel === '.cf-mic-ic') return this._micIc || (this._micIc = makeEl('span'));
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-cf-tile]') return (elements.get('cfGrid')?.children || []).filter(c => c.dataset?.cfTile);
        return [];
      }
    };
    if (id) elements.set(id, el);
    return el;
  };

  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = [...tracks]; }
    getTracks() { return [...this._tracks]; }
    getVideoTracks() { return this._tracks.filter(x => x.kind === 'video'); }
    getAudioTracks() { return this._tracks.filter(x => x.kind === 'audio'); }
  }

  let pcRef = null;
  let replaceTrackCalls = [];
  let removeTrackCalls = 0;
  let sentDcMessages = [];
  class SmartPC {
    constructor() {
      this.signalingState = 'stable';
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      this._transceivers = [];
      pcRef = this;
    }
    addTrack(track) {
      const sender = {
        track,
        replaceTrack: async (next) => { sender.track = next; replaceTrackCalls.push(next); },
        getParameters: () => ({ encodings: [{}] }),
        setParameters: async () => {}
      };
      this._transceivers.push({ mid: String(this._transceivers.length), currentDirection: 'sendrecv', sender, receiver: { track: null } });
      return sender;
    }
    removeTrack() { removeTrackCalls += 1; }
    getTransceivers() { return this._transceivers; }
    getReceivers() { return []; }
    createDataChannel() {
      return { readyState: 'open', send: (m) => sentDcMessages.push(JSON.parse(m)), close() {} };
    }
    async setLocalDescription() { this.localDescription = { type: 'offer', sdp: 'v=0' }; }
    async addIceCandidate() {}
    close() { this.signalingState = 'closed'; }
  }

  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'main'); makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');
  let lowerCalls = [];

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    MediaStream: FakeMediaStream,
    RTCPeerConnection: SmartPC,
    fetch: async (u, opts) => {
      if (String(u).includes('/message/conf/moderate') && opts && opts.body) {
        lowerCalls.push(JSON.parse(opts.body));
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c1' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: (sel) => {
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) {
          return (elements.get('cfGrid')?.children || []).find(c => c.dataset?.cfTile === tm[1]) || null;
        }
        return null;
      },
      querySelectorAll: (sel) => sel === '[data-cf-tile]' ? (elements.get('cfGrid')?.children || []).filter(c => c.dataset?.cfTile) : [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  const root = path.join(__dirname, '..');
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfFix = { C, ensurePeer, syncPeerTracks, routePeerRemoteTracks, mountActiveShell, patchActiveRoom, syncMediaElements, pollActiveSpeakers, toggleStageDoubleZoom, resetStageZoom, stepMobileSlide };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'u_z_tch', fio: 'Преподаватель', role: 'teacher' };
    window.__cfFix.C.joined = true;
    window.__cfFix.C.activeId = 'c1';
    window.__cfFix.C.viewedId = 'c1';
    window.__cfFix.C.prefs.viewMode = 'gallery';
    window.__cfFix.C.camOn = true;
    window.__cfFix.C.camStream = new MediaStream([{ id: 'my-cam', kind: 'video', readyState: 'live', muted: false }]);
    window.__cfFix.C.room = {
      id: 'c1', title: 'Zoom UX Test', subjectTitle: 'Предмет', teacherId: 'u_z_tch',
      mode: 'video', status: 'live', createdAt: Date.now() - 5000, participantCount: 6,
      participants: [
        { userId: 'u_z_tch', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'u_a_std1', fio: 'Алина', role: 'student', micOn: true, camOn: true, screenOn: false, handRaised: true, handRaisedAt: 100, joinedAt: 2 },
        { userId: 'u_b_std2', fio: 'Болат', role: 'student', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 3 },
        { userId: 'u_c_std3', fio: 'Салтанат', role: 'student', micOn: false, camOn: false, screenOn: false, handRaised: false, joinedAt: 4 },
        { userId: 'u_d_std4', fio: 'Данияр', role: 'student', micOn: false, camOn: false, screenOn: false, handRaised: false, joinedAt: 5 },
        { userId: 'u_e_std5', fio: 'Ерлан', role: 'student', micOn: false, camOn: false, screenOn: false, handRaised: false, joinedAt: 6 }
      ]
    };
    window.__cfFix.mountActiveShell();
    window.__cfFix.patchActiveRoom();
  `, sandbox);

  // 1. Чёрные экраны: пока remote-трек muted или videoWidth === 0, аватар остаётся видимым (без чёрного прямоугольника!)
  const entryA = vm.runInContext(`window.__cfFix.ensurePeer('u_a_std1')`, sandbox);
  const trV1 = { id: 'cam-v1', kind: 'video', readyState: 'live', muted: true };
  pcRef.ontrack({ track: trV1, transceiver: { mid: '5', receiver: { track: trV1 } }, streams: [] });
  const tileA = elements.get('cfGrid').children.find(c => c.dataset.cfTile === 'u_a_std1');
  const vidA = tileA.querySelector('.cf-tile-vid');
  const avaA = tileA.querySelector('.cf-tile-ava');
  assert.equal(vidA.classList.contains('is-ready'), false, 'muted video must not mark video ready');
  assert.equal(tileA.classList.contains('has-vid'), false, 'tile must not switch to black video background before frame decodes');
  assert.equal(avaA.hidden, false, 'avatar must stay visible instead of black box while waiting for decoded frame');

  // Когда трек размьютился и реально декодировал кадр (videoWidth > 0, readyState >= 2) -> видео плавно показывается!
  trV1.muted = false;
  vidA.videoWidth = 640;
  vidA.readyState = 4;
  vidA.dispatch('playing');
  assert.equal(vidA.classList.contains('is-ready'), true, 'decoded video must become ready on playing event');
  assert.equal(tileA.classList.contains('has-vid'), true);
  assert.equal(avaA.hidden, true);

  // 2. Смена видео-трека создаёт СВЕЖИЙ MediaStream (а не мутирует старый), гарантируя обновление vid.srcObject
  const stream1 = vm.runInContext(`window.__cfFix.C.remoteCam.get('u_a_std1')`, sandbox);
  const trV2 = { id: 'cam-v2', kind: 'video', readyState: 'live', muted: false };
  pcRef.ontrack({ track: trV2, transceiver: { mid: '5', receiver: { track: trV2 } }, streams: [] });
  const stream2 = vm.runInContext(`window.__cfFix.C.remoteCam.get('u_a_std1')`, sandbox);
  assert.notEqual(stream2, stream1, 'swapping remote video track must construct a fresh MediaStream to prevent Safari/Chrome black frame freeze');
  assert.equal(vidA.srcObject, stream2);

  // 3. Выключение камеры использует replaceTrack(null) вместо removeTrack (без SDP-гонок и чёрных камер)
  vm.runInContext(`window.__cfFix.C.camOn = false; window.__cfFix.syncPeerTracks(window.__cfFix.C.peers.get('u_a_std1'), 'u_a_std1');`, sandbox);
  assert.equal(removeTrackCalls, 0, 'turning camera off must use replaceTrack(null), not removeTrack');
  assert.equal(replaceTrackCalls.includes(null), true, 'replaceTrack(null) should pause camera sender cleanly');

  // 4. Активный докладчик работает через P2P DataChannel даже когда RTP/Analyser возвращают 0!
  vm.runInContext(`window.__cfFix.C.prefs.viewMode = 'speaker'; window.__cfFix.patchActiveRoom();`, sandbox);
  assert.ok(entryA.dc && typeof entryA.dc.onmessage === 'function', 'DataChannel voice handler must be attached');
  entryA.dc.onmessage({ data: JSON.stringify({ t: 'spk', on: true, lvl: 0.42 }) });
  vm.runInContext(`window.__cfFix.pollActiveSpeakers(Date.now());`, sandbox);
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:u_a_std1', 'P2P DataChannel voice packet must switch active speaker immediately');
  assert.match(elements.get('cfStageBadge').innerHTML, /Алина/);
  assert.match(elements.get('cfStageBadge').innerHTML, /Говорит/);

  // 5. Нажатие на значок поднятой руки в правом верхнем углу плитки опускает руку студента для преподавателя
  const handPillA = tileA.querySelector('.cf-hand-pill');
  handPillA.onclick({ stopPropagation() {} });
  assert.equal(lowerCalls.length, 1);
  assert.equal(lowerCalls[0].action, 'lower_hand');
  assert.equal(lowerCalls[0].targetId, 'u_a_std1');

  // 6. Нажатие прямо на плитку камеры увеличивает участника (даже во время демонстрации экрана!) + кнопка «К экрану» возвращает к демке
  vm.runInContext(`
    window.__cfFix.C.room.participants[0].screenOn = true;
    window.__cfFix.C.prefs.viewMode = 'gallery';
    window.__cfFix.patchActiveRoom();
  `, sandbox);
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'screen:u_z_tch');
  const tileB = elements.get('cfGrid').children.find(c => c.dataset.cfTile === 'u_b_std2');
  tileB.onclick({ target: tileB });
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:u_b_std2', 'tapping a camera tile must enlarge that participant onto stage');
  assert.equal(elements.get('cfStageToScreenBtn').hidden, false, 'To Screen button must appear when camera is enlarged over screen share');
  elements.get('cfStageToScreenBtn').onclick();
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'screen:u_z_tch', 'clicking To Screen must return stage to screen share');

  // 7. Двойной тап/клик на сцене включает 2x zoom + кнопка сброса возвращает 1x
  elements.get('cfStageVideo').hidden = false;
  vm.runInContext(`window.__cfFix.toggleStageDoubleZoom(250, 180);`, sandbox);
  assert.equal(elements.get('cfStage').classList.contains('is-zoomed'), true);
  assert.equal(elements.get('cfStageZoomReset').hidden, false);
  assert.match(elements.get('cfStageZoomReset').textContent, /2\.0×/);
  elements.get('cfStageZoomReset').onclick({ stopPropagation() {} });
  assert.equal(elements.get('cfStage').classList.contains('is-zoomed'), false);
  assert.equal(elements.get('cfStageZoomReset').hidden, true);

  // 8. Zoom-слайды на телефоне: свайп влево/вправо переключает Слайд 0 (Экран/Докладчик) <-> Слайд 1 (Сетка 1/2) <-> Слайд 2 (Сетка 2/2)
  sandbox.matchMedia = (q) => ({ matches: q.includes('max-width: 720px'), addEventListener() {} });
  vm.runInContext(`
    window.__cfFix.C.room.participants[0].screenOn = false;
    window.__cfFix.C.pinnedId = '';
    window.__cfFix.C.prefs.viewMode = 'speaker';
    window.__cfFix.patchActiveRoom();
  `, sandbox);
  assert.equal(elements.get('cfStage').hidden, false, 'mobile Slide 0 shows active speaker stage');
  assert.equal(elements.get('cfPager').hidden, false, 'mobile slide dots indicator must be visible on Slide 0');
  vm.runInContext(`window.__cfFix.stepMobileSlide(1);`, sandbox);
  assert.equal(elements.get('cfStage').hidden, true, 'swiping left from Slide 0 enters Gallery Slide 1');
  assert.equal(elements.get('cfGrid').children.filter(c => !c.hidden).length, 4, 'Gallery Slide 1 shows 4 tiles');
  vm.runInContext(`window.__cfFix.stepMobileSlide(1);`, sandbox);
  assert.equal(elements.get('cfGrid').children.filter(c => !c.hidden).length, 2, 'Gallery Slide 2 shows remaining 2 tiles');
  vm.runInContext(`window.__cfFix.stepMobileSlide(-2);`, sandbox);
  assert.equal(elements.get('cfStage').hidden, false, 'swiping right returns cleanly to Speaker Slide 0');

  // 9. Проверка CSS-каскада дока: на ПК .only-cf-m («Ещё») идёт ПОСЛЕ .cf-d-btn и скрыт,
  //    кнопки масштабируются через clamp()/cqi под монитор, иконка руки крупная и понятная (.cf-hp-x),
  //    а на узких контейнерах (< 820px) автоматически включается 5-кнопочная сетка с рабочей шторкой .cf-dock-more.open
  const css = fs.readFileSync(path.join(root, 'ku-message/style.css'), 'utf8');
  const dBtnPos = css.indexOf('.cf-d-btn {');
  const onlyMHidePos = css.indexOf('.only-cf-m, .cf-dock .only-cf-m { display: none; }');
  assert.ok(dBtnPos > 0 && onlyMHidePos > dBtnPos, '.only-cf-m display:none must come after .cf-d-btn so More button never leaks on desktop');
  assert.match(css, /container-name:\s*cfroom;/, 'conference root must define cfroom container for overlap-free responsive dock');
  assert.match(css, /\.cf-d-btn\s*\{[^}]*clamp\([^)]*cqi/, 'desktop dock buttons must scale smoothly with monitor/container width');
  assert.match(css, /@container cfroom \(max-width:\s*819px\)/, 'narrow conference panes must switch cleanly to 5-button grid + working More sheet');
  assert.match(css, /\.cf-hand-pill\s*\{[^}]*min-width:\s*44px;\s*height:\s*38px;/, 'raise-hand pill must have a generous easy-to-hit target');
  assert.match(tileA.innerHTML, /cf-hp-x/, 'raise-hand pill markup must include clear lower-hand cue');
});

test('conference recording: pre-start opt-out blocks recording, valid WebM upload streams with Range 206 for students (only own attendance + recording), and delete removes file', async (t) => {
  const vm = require('node:vm');
  const app = installation(t, true);
  await app.start();
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch);
  const baseUrl = baseMatch[1];

  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  const space = tList.value.spaces[0];

  // 1. Отключение записи ДО начала презентации (allowRecording: false)
  const noRecCreated = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'audio_lecture', title: 'Лекция без записи', allowRecording: false, autoRecord: true }
  });
  assert.equal(noRecCreated.status, 200);
  assert.equal(noRecCreated.value.room.allowRecording, false);
  assert.equal(noRecCreated.value.room.autoRecord, false);
  const noRecId = noRecCreated.value.room.id;

  const modBlocked = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId: noRecId, action: 'set_recording', on: true }
  });
  assert.equal(modBlocked.status, 403, 'starting recording must be blocked when disabled before start');

  const webmPayload = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]),
    Buffer.from('ku-portal-conference-recording-test-payload-0123456789')
  ]);
  const upBlocked = await fetch(`${baseUrl}/api/message/conf/recording?id=${encodeURIComponent(noRecId)}&durationMs=5000&mime=video/webm`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + teacher.token, 'Content-Type': 'video/webm' },
    body: webmPayload
  });
  assert.equal(upBlocked.status, 403, 'uploading recording must be rejected when allowRecording is false');
  await app.request('/api/message/conf/end', { token: teacher.token, body: { confId: noRecId } });

  const stuNoRec = await app.request('/api/message/conf/report?id=' + encodeURIComponent(noRecId), { token: student.token });
  assert.equal(stuNoRec.status, 200);
  assert.equal(stuNoRec.value.report.allowRecording, false);
  assert.equal(stuNoRec.value.report.recording, null);

  // 2. Включённая запись: загрузка валидного WebM, отклонение поддельного файла, Range 206 по подписанному билету
  const recCreated = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'video', title: 'Лекция с записью', allowRecording: true, autoRecord: true }
  });
  assert.equal(recCreated.status, 200);
  assert.equal(recCreated.value.room.allowRecording, true);
  assert.equal(recCreated.value.room.autoRecord, true);
  const recConfId = recCreated.value.room.id;

  await app.request('/api/message/conf/join', { token: teacher.token, body: { confId: recConfId, micOn: true, camOn: true } });
  await app.request('/api/message/conf/join', { token: student.token, body: { confId: recConfId, micOn: false, camOn: false } });

  // Студент не может загружать запись
  const stuUp = await fetch(`${baseUrl}/api/message/conf/recording?id=${encodeURIComponent(recConfId)}&durationMs=5000&mime=video/webm`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + student.token, 'Content-Type': 'video/webm' },
    body: webmPayload
  });
  assert.equal(stuUp.status, 403);

  // Поддельный (не WebM) бинарный файл отклоняется по magic-байтам
  const badMagic = await fetch(`${baseUrl}/api/message/conf/recording?id=${encodeURIComponent(recConfId)}&durationMs=5000&mime=video/webm`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + teacher.token, 'Content-Type': 'video/webm' },
    body: Buffer.from('not-a-valid-webm-file-at-all-123456')
  });
  assert.equal(badMagic.status, 400);

  // Преподаватель завершает конференцию СРАЗУ (recordingPending: true), а запись загружается в фоне уже ПОСЛЕ /end!
  const ended = await app.request('/api/message/conf/end', {
    token: teacher.token,
    body: { confId: recConfId, recordingPending: true }
  });
  assert.equal(ended.status, 200);
  assert.equal(ended.value.summary.recordingPending, true, 'ending with active recording must return immediately with recordingPending');
  assert.equal(ended.value.summary.recording, null);

  // Фоновая загрузка валидной записи ПОСЛЕ завершения конференции прикрепляет файл к истории и сбрасывает recordingPending
  const goodUp = await fetch(`${baseUrl}/api/message/conf/recording?id=${encodeURIComponent(recConfId)}&durationMs=42000&mime=video/webm`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + teacher.token, 'Content-Type': 'video/webm' },
    body: webmPayload
  });
  assert.equal(goodUp.status, 200);
  const upJson = await goodUp.json();
  assert.ok(upJson.recording && upJson.recording.url);

  // Студент видит запись в списке прошедших конференций и открывает её в /report
  const stuList = await app.request('/api/message/conf/list', { token: student.token });
  const histItem = stuList.value.history.find(h => h.id === recConfId);
  assert.ok(histItem);
  assert.equal(histItem.canView, true);
  assert.equal(histItem.hasRecording, true);
  assert.equal(histItem.recordingPending, false);
  assert.equal(histItem.hasReport, false);
  assert.equal(histItem.students, undefined);

  const stuRep = await app.request('/api/message/conf/report?id=' + encodeURIComponent(recConfId), { token: student.token });
  assert.equal(stuRep.status, 200);
  assert.equal(stuRep.value.role, 'student');
  assert.equal(stuRep.value.report.students, undefined);
  assert.equal(stuRep.value.report.stats, undefined);
  assert.equal(stuRep.value.report.messages, undefined);
  assert.equal(stuRep.value.report.myAttendance.status, 'present');
  const signedUrl = stuRep.value.report.recording.url;
  assert.match(signedUrl, /^\/api\/message\/conf\/recording\/[a-f0-9]{24}\?t=/);

  // Без билета и без токена поток записи закрыт (401)
  const bareUrl = signedUrl.split('?')[0];
  const unauthStream = await fetch(baseUrl + bareUrl);
  assert.equal(unauthStream.status, 401);

  // По подписанному билету (?t=...) работает скачивание (?download=1) и HTTP Range 206
  const dlRes = await fetch(baseUrl + signedUrl + '&download=1');
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') || '', /^attachment;/);
  const rangeRes = await fetch(baseUrl + signedUrl, { headers: { Range: 'bytes=0-15' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-15/${webmPayload.length}`);
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.deepEqual(rangeBuf, webmPayload.subarray(0, 16));

  // Клиент: экран прошедшей конференции для студента показывает карточку скачивания (БЕЗ встроенного <video> плеера!) + личное присутствие
  //         + диалог создания преподавателя содержит галочки отключения записи до начала
  const elements = new Map();
  let lastModalHtml = '';
  const makeEl = (id = '') => {
    const el = {
      id, _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        if (this._html.includes('cfAllowRecording')) lastModalHtml = this._html;
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) if (!elements.has(m[1])) makeEl(m[1]);
      },
      textContent: '', value: '', checked: true, hidden: false, disabled: false, children: [], dataset: {}, style: {},
      classList: { _set: new Set(), add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); }, toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); }, contains(c) { return this._set.has(c); } },
      setAttribute() {}, remove() {}, focus() {}, appendChild(c) { return c; }, addEventListener() {},
      querySelector(sel) {
        if (sel === '.dlg-b') return el;
        return sel.startsWith('#') ? (elements.get(sel.slice(1)) || null) : null;
      },
      querySelectorAll() { return []; }
    };
    if (id) elements.set(id, el);
    return el;
  };
  const mainEl = makeEl('main');
  makeEl('app'); makeEl('list'); makeEl('km');
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    fetch: (u, opts) => fetch(String(u).startsWith('http') ? u : baseUrl + u, opts),
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: baseUrl, hostname: '127.0.0.1', pathname: '/ku-message/', href: baseUrl + '/ku-message/', hash: '#/conf/' + recConfId },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: makeEl('body'),
      createElement: () => makeEl(),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  const root = path.join(__dirname, '..');
  for (const rel of ['public/i18n.js', 'ku-message/core.js', 'ku-message/conference.js', 'ku-message/views.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  vm.runInContext(`
    M.token = ${JSON.stringify(student.token)};
    M.user = ${JSON.stringify(student.user)};
    M.list = { spaces: ${JSON.stringify(tList.value.spaces)} };
    M.tab = 'confs';
  `, sandbox);
  await vm.runInContext('window.KUConf.refreshConfs()', sandbox);
  const stuHistHtml = vm.runInContext('window.KUConf.confsListHTML(() => true)', sandbox);
  assert.match(stuHistHtml, new RegExp(`#/conf/${recConfId}`), 'student finished conference must be clickable in history list');
  assert.match(stuHistHtml, /cf-hist-pill rec/, 'history item with recording must show larger organized recording pill');

  await vm.runInContext(`window.KUConf.openConference(${JSON.stringify(recConfId)})`, sandbox);
  assert.match(mainEl.innerHTML, /cfStudentConfPane/, 'student opens dedicated recording download + personal attendance screen');
  assert.match(mainEl.innerHTML, /cfRecDownloadBtn/, 'student view includes prominent download recording button');
  assert.match(mainEl.innerHTML, /download=1/, 'download button triggers attachment download');
  assert.doesNotMatch(mainEl.innerHTML, /<video\b/i, 'finished conference view must NOT embed an inline video player window');
  assert.match(mainEl.innerHTML, /Ваше присутствие/);
  assert.doesNotMatch(mainEl.innerHTML, /cfRepList/, 'student view must never render other students attendance roster');
  assert.doesNotMatch(mainEl.innerHTML, /cfRepDelRecBtn/, 'student view must never render delete recording button');

  // Проверяем оптимизированный размер записи (по умолчанию Стандарт: 1280×720, 15 fps, 800 кбит/с + моно-аудио 48 кбит/с + пресеты Эконом/Высокое) и строгое скачивание (attachment)
  const clientConfSrc = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8');
  assert.match(clientConfSrc, /REC_QUALITY_PRESETS\s*=\s*\{/);
  assert.match(clientConfSrc, /compact:\s*\{[^}]*width:\s*1280,\s*height:\s*720,\s*fps:\s*10,\s*videoBitrate:\s*450_000/);
  assert.match(clientConfSrc, /standard:\s*\{[^}]*width:\s*1280,\s*height:\s*720,\s*fps:\s*15,\s*videoBitrate:\s*800_000/);
  assert.match(clientConfSrc, /mixDest\.channelCount\s*=\s*1;/);
  assert.match(clientConfSrc, /recorder\.start\(5000\)/);
  assert.ok(clientConfSrc.indexOf('video/mp4;codecs=avc1') < clientConfSrc.indexOf('video/webm;codecs=vp8'), 'H.264/MP4 must be preferred before legacy VP8');
  assert.match(rangeRes.headers.get('content-disposition') || '', /^attachment;/, 'recording endpoint must force download attachment by default so teachers download instead of inline playback');

  // Преподавательский отчёт также НЕ встраивает видеоплеер — только кнопка скачивания
  vm.runInContext(`M.token = ${JSON.stringify(teacher.token)}; M.user = ${JSON.stringify(teacher.user)};`, sandbox);
  await vm.runInContext(`window.KUConf.openConference(${JSON.stringify(recConfId)})`, sandbox);
  assert.match(mainEl.innerHTML, /cfReportPane/);
  assert.match(mainEl.innerHTML, /cfRecDownloadBtn/);
  assert.doesNotMatch(mainEl.innerHTML, /<video\b/i, 'teacher attendance report must NOT render inline video playback');

  // Диалог создания преподавателя содержит переключатели записи перед началом
  vm.runInContext(`window.KUConf.openCreateConfDlg();`, sandbox);
  assert.match(lastModalHtml, /id="cfAllowRecording"/, 'create dialog must include toggle to disable recording before start');
  assert.match(lastModalHtml, /id="cfAutoRecord"/, 'create dialog must include auto-record checkbox');

  // 3. Удаление записи преподавателем стирает файл и делает старый билет недействительным
  const delRes = await app.request('/api/message/conf/recording/delete', {
    token: teacher.token,
    body: { confId: recConfId }
  });
  assert.equal(delRes.status, 200);
  const afterDelStream = await fetch(baseUrl + signedUrl);
  assert.equal(afterDelStream.status, 404, 'deleted recording must return 404');
});

test('clubs: empty PostgreSQL clubs array restores all 5 clubs, enrolls every student into at least one club with starter messages, and stays idempotent', async () => {
  const { createClubs } = require('../server/clubs');
  // Симулируем базу PostgreSQL, где portal.clubs была пустой ([]) и clubsSeeded уже был true
  const db = {
    users: [
      { id: 'std_1', role: 'student', fio: 'Жүнісов Әлихан', group: 'ИСУ2026-1' },
      { id: 'std_2', role: 'student', fio: 'Сәрсенова Айдана', group: 'БТ2026-1' },
      { id: 'std_3', role: 'student', fio: 'Омарова Дана', group: 'ИСУ2026-1' },
      { id: 'std_4', role: 'student', fio: 'Қасымов Нұрдәулет', group: 'ИСУ2026-1' },
      { id: 'std_5', role: 'student', fio: 'Әбілов Руслан', group: 'БТ2026-1' },
      { id: 'tch_1', role: 'teacher', fio: 'Мусина Айгүл' },
    ],
    clubs: [],
    clubsSeeded: true,
    clubReads: {},
  };
  let seq = 0;
  let saves = 0;
  const clubsApi = createClubs({
    getDB: () => db,
    saveDB: async () => { saves += 1; },
    nid: (p) => `${p}_${++seq}`,
    ok: () => {},
    bad: () => {},
    permsOf: () => ({ clubs: [] }),
  });

  const first = await clubsApi.ensureStudentClubs();
  assert.equal(first.clubs, 5, 'all 5 university clubs must be restored from empty PostgreSQL clubs array');
  assert.equal(first.changed, true);
  assert.ok(saves >= 1);

  for (const stu of db.users.filter((u) => u.role === 'student')) {
    const joined = db.clubs.filter((c) => c.members.includes(stu.id));
    assert.ok(joined.length >= 1, `student ${stu.id} must belong to at least 1 club`);
  }
  for (const club of db.clubs) {
    assert.ok(club.members.length >= 1, `club ${club.id} should have student members`);
    assert.ok(club.posts.length >= 2, `club ${club.id} should have at least 2 channel announcements`);
    assert.ok(club.chat.length >= 2, `club ${club.id} should have at least 2 student chat messages`);
    assert.ok(club.events.length >= 2, `club ${club.id} should have upcoming and past events`);
  }

  // Идемпотентность: повторный запуск не дублирует сообщения и уважает добровольный выход студента
  const countsBefore = db.clubs.map((c) => ({ id: c.id, posts: c.posts.length, chat: c.chat.length }));
  db.clubs.forEach((c) => { c.members = c.members.filter((id) => id !== 'std_1'); });
  const second = await clubsApi.ensureStudentClubs();
  assert.equal(second.changed, false, 'second run must be a no-op');
  assert.deepEqual(
    db.clubs.map((c) => ({ id: c.id, posts: c.posts.length, chat: c.chat.length })),
    countsBefore,
    'starter posts and chat messages must never duplicate'
  );
  assert.equal(db.clubs.some((c) => c.members.includes('std_1')), false, 'student who voluntarily left a club is not force-rejoined');
});

test('laptop webcam grid uses bounded cfgrid container sizing without overlap and chat photo lightbox supports fullscreen bottom filmstrip navigation and top-left download', async () => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const css = fs.readFileSync(path.join(root, 'ku-message/style.css'), 'utf8');
  assert.match(css, /\.cf-grid-wrap\s*\{[^}]*container-type:\s*size;\s*container-name:\s*cfgrid;/, 'webcam grid wrapper must use container-type: size so rows adapt to laptop height without overlapping');
  assert.match(css, /\.cf-grid\.n4\s*\{[^}]*100cqh/, '2x2 laptop grid must bound row height by 100cqh');
  assert.match(css, /\.cf-grid\.filmstrip\s*\{[^}]*flex-direction:\s*column;/, 'side filmstrip must stack cleanly without CSS grid aspect-ratio overlap');
  assert.match(css, /\.mv-ov\s*\{[^}]*position:\s*fixed;\s*inset:\s*0;/, 'chat media lightbox must render fullscreen');
  assert.match(css, /\.mv-top-l\s*\{[^}]*justify-content:\s*flex-start;/, 'download button must stay aligned to top-left corner');

  // Запускаем core.js в VM и проверяем работу полноэкранного просмотрщика фото в чате
  const elements = new Map();
  const makeEl = (tag = 'div', id = '') => {
    const listeners = new Map();
    let thumbBtns = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, el); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl(m[1].includes('Img') ? 'img' : m[1].includes('Vid') ? 'video' : 'div', m[1]);
        }
        thumbBtns = [];
        for (const m of this._html.matchAll(/data-mv-idx="(\d+)"/g)) {
          const tb = makeEl('button');
          tb.dataset.mvIdx = m[1];
          thumbBtns.push(tb);
        }
      },
      className: '', textContent: '', src: '', alt: '', href: '', download: '',
      hidden: false, disabled: false, isConnected: true, dataset: {}, style: {}, children: [],
      classList: { _set: new Set(), add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); }, toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); }, contains(c) { return this._set.has(c); } },
      setAttribute() {}, focus() {}, pause() {}, click() {},
      remove() { el.isConnected = false; if (el._id) elements.delete(el._id); },
      appendChild(c) { if (c) { this.children.push(c); if (c._id) elements.set(c._id, c); } return c; },
      addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        const m = /^\[data-mv-idx="(\d+)"\]$/.exec(sel);
        if (m) return thumbBtns.find((b) => b.dataset.mvIdx === m[1]) || null;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-mv-idx]') return thumbBtns;
        return [];
      }
    };
    if (id) elements.set(id, el);
    return el;
  };
  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'app');
  let downloaded = [];
  const sandbox = {
    console, setTimeout, clearTimeout,
    URL: { createObjectURL: () => 'blob:test-media-url', revokeObjectURL() {} },
    fetch: async (u) => {
      const m = /\/api\/files\/([^?]+)/.exec(String(u));
      if (!String(u).includes('inline=1') && m) downloaded.push(m[1]);
      return { ok: true, blob: async () => ({ size: 12 }) };
    },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/' },
    document: {
      title: '', documentElement: { dataset: {}, lang: 'ru' }, body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  vm.runInContext(`M.token = 'tok';`, sandbox);

  // Открываем галерею из 3 фото в чате, начиная со 2-го фото
  vm.runInContext(`openMediaLightbox([
    { id: 'f1', name: 'lecture-1.png', kind: 'image' },
    { id: 'f2', name: 'lecture-2.jpg', kind: 'image' },
    { id: 'f3', name: 'clip-3.mp4', kind: 'video' }
  ], 1);`, sandbox);
  await new Promise((r) => setTimeout(r, 20));

  const viewer = elements.get('kmMediaViewer');
  assert.ok(viewer, 'fullscreen media lightbox must mount as #kmMediaViewer');
  assert.match(viewer.innerHTML, /class="mv-top-l"[\s\S]*?id="mvDownloadBtn"/, 'download button must be placed in top-left corner');
  assert.match(viewer.innerHTML, /id="mvThumbs"/, 'bottom thumbnail filmstrip must render when chat has multiple media items');
  assert.equal(elements.get('mvTitle').textContent, 'lecture-2.jpg');
  assert.equal(elements.get('mvCounter').textContent, '2 / 3');

  // Листание вперёд на видео и скачивание из левого верхнего угла
  elements.get('mvNextBtn').onclick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elements.get('mvTitle').textContent, 'clip-3.mp4');
  assert.equal(elements.get('mvCounter').textContent, '3 / 3');
  assert.equal(elements.get('mvVid').hidden, false, 'video item should display in fullscreen video element');
  elements.get('mvDownloadBtn').onclick();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(downloaded, ['f3'], 'clicking top-left download button must download currently viewed photo/video');

  // Листание назад на предыдущее фото
  elements.get('mvPrevBtn').onclick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elements.get('mvTitle').textContent, 'lecture-2.jpg');
  assert.equal(elements.get('mvCounter').textContent, '2 / 3');
});

test('Zoom/Discord conference layout: 3 full-size 16:9 side cameras with neat overflow, equal-sized screen share in Grid mode, and resilient WebRTC camera recovery', async () => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const elements = new Map();
  const makeEl = (tag = 'div', id = '') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, el); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl(m[1].includes('Video') ? 'video' : 'div', m[1]);
        }
      },
      className: '', textContent: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      children: [], dataset: {},
      style: { _vars: {}, setProperty(k, v) { this._vars[k] = v; }, removeProperty(k) { delete this._vars[k]; } },
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      setAttribute() {},
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this);
          if (i >= 0) this.parentNode.children.splice(i, 1);
          this.parentNode = null;
        }
      },
      focus() {}, play: async () => { el.paused = false; }, pause() { el.paused = true; },
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch, ref) {
        if (!ch) return ch;
        const cur = this.children.indexOf(ch);
        if (cur >= 0) this.children.splice(cur, 1);
        const rIdx = ref ? this.children.indexOf(ref) : -1;
        if (rIdx >= 0) this.children.splice(rIdx, 0, ch);
        else this.children.push(ch);
        ch.parentNode = this;
        return ch;
      },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) return this.children.find(c => c.dataset?.cfTile === tm[1]) || null;
        if (sel.startsWith('video[data-cf-scr-vid=')) return this._scrVid || (this._scrVid = makeEl('video'));
        if (sel.startsWith('video[data-cf-vid=')) return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-scr-vid') return this._scrVid || (this._scrVid = makeEl('video'));
        if (sel === '.cf-tile-vid') return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-ava') return this._ava || (this._ava = makeEl('div'));
        if (sel === '.cf-pin-btn') return this._pinBtn || (this._pinBtn = makeEl('button'));
        if (sel === '.cf-scr-focus-btn') return this._scrFocusBtn || (this._scrFocusBtn = makeEl('button'));
        if (sel === '.cf-hand-pill') return this._handPill || (this._handPill = makeEl('button'));
        if (sel === '.cf-hand-num') return this._handNum || (this._handNum = makeEl('b'));
        if (sel === '.cf-mic-ic') return this._micIc || (this._micIc = makeEl('span'));
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-cf-tile]') return (elements.get('cfGrid')?.children || []).filter(c => c.dataset?.cfTile);
        return [];
      }
    };
    if (id) elements.set(id, el);
    return el;
  };

  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = [...tracks]; }
    getTracks() { return [...this._tracks]; }
    getVideoTracks() { return this._tracks.filter(x => x.kind === 'video'); }
    getAudioTracks() { return this._tracks.filter(x => x.kind === 'audio'); }
  }

  let addedIce = [];
  let offersSent = 0;
  let lastPc = null;
  class ResilientPC {
    constructor() {
      this.signalingState = 'stable';
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      this.remoteDescription = { type: 'offer', sdp: 'v=0' };
      this._transceivers = [];
      this._senders = [];
      lastPc = this;
    }
    addTrack(track) {
      const sender = {
        track,
        replaceTrack: async (next) => { sender.track = next; },
        getParameters: () => ({ encodings: [{}] }),
        setParameters: async () => {}
      };
      this._senders.push(sender);
      this._transceivers.push({ mid: String(this._transceivers.length), direction: 'sendrecv', currentDirection: 'sendrecv', sender, receiver: { track: null } });
      return sender;
    }
    getSenders() { return this._senders; }
    getTransceivers() { return this._transceivers; }
    createDataChannel() { return { readyState: 'open', send() {}, close() {} }; }
    async setLocalDescription() { this.localDescription = { type: 'offer', sdp: 'v=0' }; }
    async setRemoteDescription(d) { this.remoteDescription = d; }
    async addIceCandidate(c) {
      if (c && c.bad) throw new Error('stale ufrag');
      addedIce.push(c);
    }
    close() { this.signalingState = 'closed'; }
  }

  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'main'); makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    MediaStream: FakeMediaStream,
    RTCPeerConnection: ResilientPC,
    fetch: async (u, opts) => {
      if (String(u).includes('/message/conf/signal') && opts && opts.body) {
        const p = JSON.parse(opts.body);
        if (p.type === 'offer') offersSent += 1;
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c4' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: (sel) => {
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) {
          return (elements.get('cfGrid')?.children || []).find(c => c.dataset?.cfTile === tm[1]) || null;
        }
        return null;
      },
      querySelectorAll: (sel) => sel === '[data-cf-tile]' ? (elements.get('cfGrid')?.children || []).filter(c => c.dataset?.cfTile) : [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cf4 = { C, ensurePeer, syncPeerTracks, handleSignal, mountActiveShell, patchActiveRoom, syncMediaElements };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'tch_1', fio: 'Мусина Айгүл', role: 'teacher' };
    window.__cf4.C.joined = true;
    window.__cf4.C.activeId = 'c4';
    window.__cf4.C.viewedId = 'c4';
    window.__cf4.C.camOn = true;
    window.__cf4.C.camStream = new MediaStream([{ id: 'cam-tch', kind: 'video', readyState: 'live', muted: false }]);
    window.__cf4.C.screenOn = true;
    window.__cf4.C.screenStream = new MediaStream([{ id: 'scr-tch', kind: 'video', readyState: 'live', muted: false }]);
    window.__cf4.C.room = {
      id: 'c4', title: 'Английский язык', subjectTitle: 'Английский', teacherId: 'tch_1',
      mode: 'video', status: 'live', createdAt: Date.now() - 5000, participantCount: 4,
      participants: [
        { userId: 'tch_1', fio: 'Мусина Айгүл', role: 'teacher', micOn: true, camOn: true, screenOn: true, handRaised: false, joinedAt: 1 },
        { userId: 'stu_1', fio: 'Жүнісов Әлихан', role: 'student', group: 'ИСУ2026-1', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 2 },
        { userId: 'stu_2', fio: 'Омарова Дана', role: 'student', group: 'ИСУ2026-1', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 3 },
        { userId: 'stu_3', fio: 'Қасымов Нұрдәулет', role: 'student', group: 'ИСУ2026-1', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 4 }
      ]
    };
    window.__cf4.mountActiveShell();
    window.__cf4.patchActiveRoom();
  `, sandbox);

  // 1. В режиме демонстрации экрана: слева сцена с демкой, справа РОВНО 3 участника, 4-й аккуратно скрыт в #cfFilmOverflow (+1 ещё)
  const grid = elements.get('cfGrid');
  const overflow = elements.get('cfFilmOverflow');
  assert.equal(elements.get('cfStage').hidden, false);
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'screen:tch_1');
  assert.equal(grid.children.filter(c => !c.hidden).length, 3, 'stage sidebar must display at most 3 full-size cameras');
  assert.equal(grid.children.filter(c => c.hidden).length, 1, '4th participant must be neatly hidden in stage sidebar');
  assert.equal(overflow.hidden, false, 'overflow bar must appear when >3 participants are in stage sidebar');
  assert.match(overflow.innerHTML, /\+1 ещё/);
  assert.match(grid.className, /\bfilmstrip\b.*\bfs-3\b/);

  // Листание боковой колонки показывает 4-го участника
  elements.get('cfFilmNext').onclick();
  assert.equal(grid.children.filter(c => !c.hidden).length, 1, 'page 2 of sidebar shows the 4th participant');
  assert.equal(grid.children.filter(c => !c.hidden)[0].dataset.cfTile, 'stu_3');

  // 2. Переход в «Сетку» во время демки: сцена скрывается, демка становится отдельной плиткой того же размера в сетке (n5 = демка + 4 вебки)
  elements.get('cfFilmToGrid').onclick();
  assert.equal(elements.get('cfStage').hidden, true, 'stage must hide when screen share is opened in Grid mode');
  assert.equal(overflow.hidden, true, 'sidebar overflow must hide in Grid mode');
  const visibleInGrid = grid.children.filter(c => !c.hidden);
  assert.equal(visibleInGrid.length, 5, 'Grid mode with 4 people + screen share renders 5 equal-sized tiles');
  assert.equal(visibleInGrid[0].dataset.cfTile, 'screen:tch_1', 'screen share tile mounts first in Grid mode');
  assert.match(grid.className, /\bn5\b/, '5 tiles (screen + 4 webcams) use balanced n5 grid');
  const scrVid = visibleInGrid[0].querySelector('.cf-tile-scr-vid');
  assert.equal(scrVid.srcObject, vm.runInContext('window.__cf4.C.screenStream', sandbox), 'Grid screen tile receives live screen stream');

  // Клик по плитке демонстрации в сетке возвращает экран на главную сцену
  visibleInGrid[0].onclick({ target: visibleInGrid[0] });
  assert.equal(elements.get('cfStage').hidden, false, 'clicking screen tile in Grid mode focuses it back to Stage');
  assert.equal(grid.children.filter(c => !c.hidden).length, 3);

  // 3. WebRTC: неактивный transceiver (direction='inactive') при повторном включении камеры переводится в sendonly и инициирует пересогласование!
  const entry = vm.runInContext(`window.__cf4.ensurePeer('stu_1')`, sandbox);
  await new Promise(r => setTimeout(r, 20));
  const offersBefore = offersSent;
  const camTx = lastPc._transceivers.find(tx => tx.sender === entry.camSender);
  assert.ok(camTx, 'camera transceiver must exist');
  camTx.direction = 'inactive';
  camTx.currentDirection = 'inactive';
  vm.runInContext(`
    window.__cf4.C.camStream = new MediaStream([{ id: 'cam-tch-2', kind: 'video', readyState: 'live', muted: false }]);
    window.__cf4.syncPeerTracks(window.__cf4.C.peers.get('stu_1'), 'stu_1');
  `, sandbox);
  await new Promise(r => setTimeout(r, 25));
  assert.equal(camTx.direction, 'sendonly', 'inactive camera transceiver must switch back to sendonly when camera turns on');
  assert.ok(offersSent > offersBefore, 're-enabling camera on an inactive transceiver must trigger SDP renegotiation');

  // 4. WebRTC: битый ICE-кандидат в начале ice_batch НЕ должен отбрасывать остальные валидные кандидаты пакета
  await vm.runInContext(`window.__cf4.handleSignal({
    from: 'stu_1',
    type: 'ice_batch',
    data: { candidates: [{ bad: true }, { candidate: 'candidate:ok1' }, { candidate: 'candidate:ok2' }] }
  })`, sandbox);
  assert.equal(addedIce.length, 2, 'valid ICE candidates after a stale one in ice_batch must still be applied');

  // 5. WebRTC: при переподключении собеседника с новым pcId (обновление вкладки / watchdog)
  //    старый RTCPeerConnection синхронно пересоздаётся, исключая ошибку несовпадения m-lines!
  const prevPcInstance = lastPc;
  await vm.runInContext(`window.__cf4.handleSignal({
    from: 'stu_1',
    type: 'offer',
    data: { type: 'offer', sdp: 'v=0\\r\\nfirst' },
    meta: { pcId: 'remote-pc-1', midKinds: { '1': 'cam' } }
  })`, sandbox);
  const afterFirstOfferPc = lastPc;
  await vm.runInContext(`window.__cf4.handleSignal({
    from: 'stu_1',
    type: 'offer',
    data: { type: 'offer', sdp: 'v=0\\r\\nrejoined' },
    meta: { pcId: 'remote-pc-2', midKinds: { '0': 'cam' } }
  })`, sandbox);
  assert.notEqual(lastPc, afterFirstOfferPc, 'incoming offer with a new pcId must recreate RTCPeerConnection cleanly');
  assert.equal(afterFirstOfferPc.signalingState, 'closed', 'stale RTCPeerConnection must be closed on pcId rotation');
});

test('speaker mode robustness: spotlights whoever speaks now (including self), smooth syllable hold, double-talk switching without rolling lock, ordered DataChannel spk + stats cleanup, multi-report getStats, and stage camera recovery', async () => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const elements = new Map();
  let frameCbCalls = 0;
  let canceledFrameIds = [];
  let nextFrameId = 1;

  const makeEl = (tag = 'div', id = '') => {
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, el); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl(m[1].includes('Video') ? 'video' : 'div', m[1]);
        }
      },
      className: '', textContent: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      videoWidth: tag === 'video' ? 1280 : undefined,
      readyState: tag === 'video' ? 4 : undefined,
      children: [], dataset: {},
      style: { _vars: {}, setProperty(k, v) { this._vars[k] = v; }, removeProperty(k) { delete this._vars[k]; } },
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      setAttribute() {},
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this);
          if (i >= 0) this.parentNode.children.splice(i, 1);
          this.parentNode = null;
        }
      },
      focus() {}, play: async () => { el.paused = false; }, pause() { el.paused = true; },
      requestVideoFrameCallback(cb) {
        frameCbCalls += 1;
        el._lastFrameCb = cb;
        return nextFrameId++;
      },
      cancelVideoFrameCallback(fid) { canceledFrameIds.push(fid); },
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch, ref) {
        if (!ch) return ch;
        const cur = this.children.indexOf(ch);
        if (cur >= 0) this.children.splice(cur, 1);
        const rIdx = ref ? this.children.indexOf(ref) : -1;
        if (rIdx >= 0) this.children.splice(rIdx, 0, ch);
        else this.children.push(ch);
        ch.parentNode = this;
        return ch;
      },
      addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) return this.children.find(c => c.dataset?.cfTile === tm[1]) || null;
        if (sel.startsWith('video[data-cf-vid=')) return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-vid') return this._vid || (this._vid = makeEl('video'));
        if (sel === '.cf-tile-ava') return this._ava || (this._ava = makeEl('div'));
        if (sel === '.cf-pin-btn') return this._pinBtn || (this._pinBtn = makeEl('button'));
        if (sel === '.cf-hand-pill') return this._handPill || (this._handPill = makeEl('button'));
        if (sel === '.cf-hand-num') return this._handNum || (this._handNum = makeEl('b'));
        if (sel === '.cf-mic-ic') return this._micIc || (this._micIc = makeEl('span'));
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-cf-tile]') return (elements.get('cfGrid')?.children || []).filter(c => c.dataset?.cfTile);
        return [];
      }
    };
    if (id) elements.set(id, el);
    return el;
  };

  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = [...tracks]; }
    getTracks() { return [...this._tracks]; }
    getVideoTracks() { return this._tracks.filter(x => x.kind === 'video'); }
    getAudioTracks() { return this._tracks.filter(x => x.kind === 'audio'); }
  }

  let localAmp = 0;
  let audioCtxResumes = 0;
  class FakeAudioContext {
    constructor() { this.state = 'interrupted'; }
    resume() { audioCtxResumes += 1; this.state = 'running'; return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createAnalyser() {
      const a = {
        fftSize: 256,
        get frequencyBinCount() { return this.fftSize / 2; },
        getByteTimeDomainData(arr) {
          const delta = Math.round(localAmp * 127);
          for (let i = 0; i < arr.length; i++) arr[i] = 128 + (i % 2 === 0 ? delta : -delta);
        },
        getByteFrequencyData() {},
        disconnect() {}
      };
      return a;
    }
    close() { this.state = 'closed'; }
  }

  const levels = { std_1: 0, std_2: 0 };
  const sentDc = [];
  let statsStep = 0;
  let createdDcOpts = null;
  let spkOffersSent = 0;
  class SpkPC {
    constructor() {
      this.signalingState = 'stable';
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      this.sctp = null;
      this._transceivers = [];
      this._senders = [];
    }
    addTrack(track) {
      const sender = {
        track,
        replaceTrack: async (next) => { sender.track = next; },
        getParameters: () => ({ encodings: [{}] }),
        setParameters: async () => {}
      };
      this._senders.push(sender);
      this._transceivers.push({ mid: String(this._transceivers.length), direction: 'sendrecv', currentDirection: 'sendrecv', sender, receiver: { track: null } });
      return sender;
    }
    getSenders() { return this._senders; }
    getTransceivers() { return this._transceivers; }
    getReceivers() { return []; }
    createDataChannel(label, opts) {
      createdDcOpts = { label, opts };
      return { readyState: 'connecting', send: (m) => sentDc.push(JSON.parse(m)), close() {} };
    }
    async setLocalDescription() { this.localDescription = { type: 'offer', sdp: 'v=0' }; }
    async setRemoteDescription() {}
    async addIceCandidate() {}
    close() { this.signalingState = 'closed'; }
  }

  const makePeerWithStats = (uid) => {
    const dc = { readyState: 'open', send: (m) => sentDc.push({ to: uid, msg: JSON.parse(m) }), close() {} };
    return {
      dc,
      polite: false,
      pc: {
        signalingState: 'stable',
        connectionState: 'connected',
        iceConnectionState: 'connected',
        getReceivers: () => [{
          track: { kind: 'audio', readyState: 'live' },
          getSynchronizationSources: () => [{ audioLevel: levels[uid] || 0 }]
        }],
        getTransceivers: () => [],
        getStats: async () => {
          // Two inbound-rtp audio reports: active SSRC first, stale/inactive SSRC second!
          const list = uid === 'std_2' ? [
            { id: 'in-active', type: 'inbound-rtp', kind: 'audio', totalAudioEnergy: statsStep === 0 ? 0.1 : 0.1 + 0.04, totalSamplesDuration: statsStep === 0 ? 1.0 : 2.0 },
            { id: 'in-stale', type: 'inbound-rtp', kind: 'audio', totalAudioEnergy: 0.0, totalSamplesDuration: 0.5 }
          ] : [];
          return { forEach: (fn) => list.forEach(fn) };
        }
      }
    };
  };

  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'main'); makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    AudioContext: FakeAudioContext,
    MediaStream: FakeMediaStream,
    RTCPeerConnection: SpkPC,
    fetch: async (u, opts) => {
      if (String(u).includes('/message/conf/signal') && opts && opts.body) {
        const p = JSON.parse(opts.body);
        if (p.type === 'offer') spkOffersSent += 1;
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c_spk' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: (sel) => {
        const tm = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tm) return (elements.get('cfGrid')?.children || []).find(c => c.dataset?.cfTile === tm[1]) || null;
        return null;
      },
      querySelectorAll: (sel) => sel === '[data-cf-tile]' ? (elements.get('cfGrid')?.children || []).filter(c => c.dataset?.cfTile) : [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfSpk2 = { C, attachVoiceMonitor, attachDataChannel, ensurePeer, handleSignal, onSseEvent, pollActiveSpeakers, pollPeerAudioStats, checkStalledMedia, mountActiveShell, patchActiveRoom, syncMediaElements };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  sandbox.__p1 = makePeerWithStats('std_1');
  sandbox.__p2 = makePeerWithStats('std_2');
  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'tch_1', fio: 'Преподаватель', role: 'teacher' };
    window.__cfSpk2.C.joined = true;
    window.__cfSpk2.C.activeId = 'c_spk';
    window.__cfSpk2.C.viewedId = 'c_spk';
    window.__cfSpk2.C.prefs.viewMode = 'speaker';
    window.__cfSpk2.C.micOn = true;
    window.__cfSpk2.C.camOn = true;
    window.__cfSpk2.C.camStream = new MediaStream([{ id: 'cam-t1', kind: 'video', readyState: 'live', muted: false }]);
    window.__cfSpk2.C.audioStream = new MediaStream([{ id: 'my-aud', kind: 'audio', readyState: 'live', muted: false }]);
    window.__cfSpk2.C.remoteCam.set('std_1', new MediaStream([{ id: 'cam-s1', kind: 'video', readyState: 'live', muted: false }]));
    window.__cfSpk2.C.remoteCam.set('std_2', new MediaStream([{ id: 'cam-s2', kind: 'video', readyState: 'live', muted: false }]));
    window.__cfSpk2.C.peers.set('std_1', window.__p1);
    window.__cfSpk2.C.peers.set('std_2', window.__p2);
    window.__cfSpk2.attachDataChannel('std_1', window.__p1, window.__p1.dc);
    window.__cfSpk2.attachDataChannel('std_2', window.__p2, window.__p2.dc);
    window.__cfSpk2.C.room = {
      id: 'c_spk', title: 'Семинар', subjectTitle: 'Предмет', teacherId: 'tch_1',
      mode: 'video', status: 'live', createdAt: Date.now() - 5000, participantCount: 3,
      participants: [
        { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'std_1', fio: 'Алина', role: 'student', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 2 },
        { userId: 'std_2', fio: 'Данияр', role: 'student', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 3 }
      ]
    };
    window.__cfSpk2.mountActiveShell();
    window.__cfSpk2.patchActiveRoom();
  `, sandbox);

  // 1. В режиме «Докладчик» до начала речи на сцене по умолчанию преподаватель (teacherId)
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:tch_1', 'default Speaker stage starts on teacher before anyone speaks');

  // 2. Когда говорит сам пользователь (tch_1): interrupted AudioContext возобновляется, DataChannel шлёт seq-пакет spk,
  //    и сам говорящий выводится на главную сцену (кто говорит прямо сейчас — тот на главном экране!)
  localAmp = 0.25;
  vm.runInContext('window.__cfSpk2.pollActiveSpeakers(1000);', sandbox);
  assert.ok(audioCtxResumes >= 1, 'interrupted AudioContext must be resumed automatically');
  assert.equal(vm.runInContext('window.__cfSpk2.C.analysers.get("tch_1").analyser.fftSize', sandbox), 2048, 'voice analyser should use 2048-sample window (~43ms)');
  assert.equal(vm.runInContext('window.__cfSpk2.C.liveTalkerId', sandbox), 'tch_1', 'liveTalkerId tracks active speaker');
  assert.equal(vm.runInContext('window.__cfSpk2.C.activeSpeakerId', sandbox), 'tch_1', 'speaking locally must set activeSpeakerId to self');
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:tch_1', 'whoever speaks right now (including self) must be shown on main stage');
  assert.equal(elements.get('cfStageVideo').srcObject, vm.runInContext('window.__cfSpk2.C.camStream', sandbox), 'stage video srcObject must bind local camera when self speaks');
  assert.ok(sentDc.some(x => x.msg && x.msg.t === 'spk' && x.msg.on === true && x.msg.seq >= 1), 'local speech must broadcast sequenced spk packet over DataChannel');

  // Проверка dc.onopen: новому пиру сразу отправляется текущий статус речи
  let lateDcMsgs = [];
  sandbox.__lateDc = { readyState: 'open', send: (m) => lateDcMsgs.push(JSON.parse(m)), close() {} };
  vm.runInContext(`window.__cfSpk2.attachDataChannel('std_1', window.__p1, window.__lateDc); window.__lateDc.onopen();`, sandbox);
  assert.equal(lateDcMsgs.length, 1);
  assert.equal(lateDcMsgs[0].on, true);

  // Преподаватель замолкает -> плавный спад завершает локальную речь
  localAmp = 0;
  vm.runInContext('window.__cfSpk2.pollActiveSpeakers(1500); window.__cfSpk2.pollActiveSpeakers(2000);', sandbox);
  assert.equal(vm.runInContext('window.__cfSpk2.C.speaking.has("tch_1")', sandbox), false, 'stopped local speaker must exit speaking set after decay');

  // 3. Плавное сглаживание: короткая 100 мс пауза между слогами НЕ сбрасывает speaking у std_1,
  //    а при продолжении речи std_1 сразу выводится на главную сцену!
  levels.std_1 = 0.08; levels.std_2 = 0;
  vm.runInContext('window.__cfSpk2.pollActiveSpeakers(2100);', sandbox);
  assert.equal(vm.runInContext('window.__cfSpk2.C.speaking.has("std_1")', sandbox), true);
  levels.std_1 = 0;
  vm.runInContext('window.__cfSpk2.pollActiveSpeakers(2200);', sandbox);
  assert.equal(vm.runInContext('window.__cfSpk2.C.speaking.has("std_1")', sandbox), true, 'brief 100ms syllable pause must not drop speaking state');
  levels.std_1 = 0.08;
  vm.runInContext('window.__cfSpk2.pollActiveSpeakers(2300);', sandbox);
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:std_1', 'speaking remote participant must take main stage');
  assert.equal(elements.get('cfStageVideo').srcObject, vm.runInContext('window.__cfSpk2.C.remoteCam.get("std_1")', sandbox), 'stage video srcObject must switch to speaking std_1');

  // 4. Двойная речь без бесконечного сдвига speakerHoldUntil: после короткого удержания громкий std_2 перехватывает сцену за 250–300 мс,
  //    при этом переподключается srcObject и перезапускается watchFirstVideoFrame!
  levels.std_1 = 0.08; levels.std_2 = 0;
  vm.runInContext('window.__cfSpk2.pollActiveSpeakers(3500);', sandbox);
  const frameCallsBeforeSwap = frameCbCalls;
  levels.std_1 = 0.08; levels.std_2 = 0.35;
  vm.runInContext('window.__cfSpk2.pollActiveSpeakers(3600); window.__cfSpk2.pollActiveSpeakers(3900);', sandbox);
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:std_2', 'louder challenger must take stage after initial hold without rolling lock');
  assert.equal(elements.get('cfStageVideo').srcObject, vm.runInContext('window.__cfSpk2.C.remoteCam.get("std_2")', sandbox), 'stage video srcObject must switch in lockstep with badge');
  assert.ok(frameCbCalls > frameCallsBeforeSwap, 'switching stage speaker stream must re-arm watchFirstVideoFrame');

  // 5. Порядок DataChannel-пакетов (seq) и сброс устаревшего remoteStatsVoice при spk:false
  vm.runInContext(`
    window.__cfSpk2.C.remoteStatsVoice.set('std_2', { lvl: 0.45, at: Date.now(), byId: new Map() });
    window.__p2.dc.onmessage({ data: JSON.stringify({ t: 'spk', on: false, lvl: 0, seq: 5 }) });
    window.__p2.dc.onmessage({ data: JSON.stringify({ t: 'spk', on: true, lvl: 0.6, seq: 4 }) });
  `, sandbox);
  assert.equal(vm.runInContext('window.__cfSpk2.C.remoteDcVoice.get("std_2").on', sandbox), false, 'out-of-order lower-seq spk:true must be ignored after spk:false');
  assert.equal(vm.runInContext('window.__cfSpk2.C.remoteStatsVoice.get("std_2").lvl', sandbox), 0, 'spk:false must zero stale remoteStatsVoice level immediately');

  // 6. Multi-report pc.getStats(): старый неактивный inbound-rtp после активного НЕ обнуляет RMS дельту
  vm.runInContext(`window.__cfSpk2.C.remoteDcVoice.delete('std_2'); window.__cfSpk2.C.remoteStatsVoice.delete('std_2');`, sandbox);
  statsStep = 0;
  vm.runInContext('window.__cfSpk2.pollPeerAudioStats(Date.now());', sandbox);
  await new Promise(r => setTimeout(r, 15));
  statsStep = 1;
  vm.runInContext('window.__cfSpk2.pollPeerAudioStats(Date.now() + 500);', sandbox);
  await new Promise(r => setTimeout(r, 15));
  const computedLvl = vm.runInContext('window.__cfSpk2.C.remoteStatsVoice.get("std_2").lvl', sandbox);
  assert.ok(computedLvl > 0.2, 'multi-report inbound-rtp getStats must compute RMS from active SSRC without being clobbered by stale report');

  // 7. Watchdog checkStalledMedia обнаруживает и переподключает зависшую (videoWidth === 0) камеру докладчика на #cfStageVideo
  const stVid = elements.get('cfStageVideo');
  stVid.videoWidth = 0;
  let rebindCount = 0;
  const origStream = stVid.srcObject;
  let curSrc = origStream;
  Object.defineProperty(stVid, 'srcObject', {
    get() { return curSrc; },
    set(v) { if (v === null && curSrc === origStream) rebindCount += 1; curSrc = v; },
    configurable: true
  });
  vm.runInContext('window.__cfSpk2.checkStalledMedia(10000); window.__cfSpk2.checkStalledMedia(14000);', sandbox);
  assert.equal(rebindCount, 1, 'checkStalledMedia must detect and rebind stalled active-speaker camera on #cfStageVideo');

  // 7b. Когда std_2 замолкает и снова говорит локальный пользователь (tch_1), главная сцена возвращается на tch_1!
  levels.std_1 = 0; levels.std_2 = 0; localAmp = 0;
  vm.runInContext('window.__cfSpk2.pollActiveSpeakers(15000); window.__cfSpk2.pollActiveSpeakers(15600);', sandbox);
  localAmp = 0.30;
  vm.runInContext('window.__cfSpk2.pollActiveSpeakers(15800); window.__cfSpk2.pollActiveSpeakers(16000);', sandbox);
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:tch_1', 'when local user speaks again after remote speaker stops, main stage must switch back to local user');
  localAmp = 0;

  // 8. Кнопка «Экран» (#cfViewSpeaker) во время демонстрации экрана НЕ затирает сохранённый режим «Сетка» (viewMode === 'gallery')
  vm.runInContext(`
    window.__cfSpk2.C.prefs.viewMode = 'gallery';
    window.__cfSpk2.C.room.participants[0].screenOn = true;
    window.__cfSpk2.C.screenInGrid = true;
    window.__cfSpk2.patchActiveRoom();
  `, sandbox);
  elements.get('cfViewSpeaker').onclick();
  assert.equal(vm.runInContext('window.__cfSpk2.C.screenInGrid', sandbox), false, 'clicking Screen returns screen share to stage');
  assert.equal(vm.runInContext('window.__cfSpk2.C.prefs.viewMode', sandbox), 'gallery', 'clicking Screen during screen share must preserve saved gallery preference');

  // 9. Переподключение SSE (connected) и выход до 1 участника очищают зависшие speaking/activeSpeakerId/pinnedId
  vm.runInContext(`
    window.__cfSpk2.C.pinnedId = 'tch_1';
    window.__cfSpk2.C.speaking.add('std_2');
    window.__cfSpk2.C.activeSpeakerId = 'std_2';
    window.__cfSpk2.onSseEvent('connected', {
      room: {
        id: 'c_spk', title: 'Семинар', subjectTitle: 'Предмет', teacherId: 'tch_1',
        mode: 'video', status: 'live', createdAt: Date.now() - 5000, participantCount: 1,
        participants: [
          { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 1 }
        ]
      }
    });
  `, sandbox);
  assert.equal(vm.runInContext('window.__cfSpk2.C.speaking.has("std_2")', sandbox), false, 'SSE connected must purge departed peers from speaking set');
  assert.equal(vm.runInContext('window.__cfSpk2.C.activeSpeakerId', sandbox), '', 'SSE connected must clear departed activeSpeakerId');
  assert.equal(vm.runInContext('window.__cfSpk2.C.pinnedId', sandbox), '', 'alone in room must clear self pinnedId to prevent duplicate self-view');

  // 10. Упорядоченный DataChannel и сохранение pendingNegotiation при ротации pcId у impolite пира
  vm.runInContext(`
    window.__cfSpk2.C.room.participants.push({ userId: 'a_early', fio: 'Студент', role: 'student', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 2 });
  `, sandbox);
  const dcEntry = vm.runInContext(`window.__cfSpk2.ensurePeer('a_early')`, sandbox);
  assert.equal(createdDcOpts.opts.ordered, true, 'speaker DataChannel must be ordered to prevent spk packet inversion');
  assert.equal(createdDcOpts.opts.maxRetransmits, 2);
  dcEntry.remotePcId = 'pc-old';
  const offersBeforeReset = spkOffersSent;
  await vm.runInContext(`window.__cfSpk2.handleSignal({
    from: 'a_early',
    type: 'offer',
    data: { type: 'offer', sdp: 'v=0\\r\\nnew' },
    meta: { pcId: 'pc-new' }
  })`, sandbox);
  await new Promise(r => setTimeout(r, 20));
  const afterResetEntry = vm.runInContext(`window.__cfSpk2.C.peers.get('a_early')`, sandbox);
  assert.ok(afterResetEntry && afterResetEntry.dc, 'impolite peer recreated after pcId reset must keep DataChannel');
  assert.ok(spkOffersSent > offersBeforeReset, 'impolite peer must trigger renegotiation after pcId reset so DataChannel opens');
});

test('conference moderation supports kicking and suspending students with rejoin lock/unban and removes duplicate teacher controls', async (t) => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const app = installation(t, true);
  await app.start();
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch);
  const baseUrl = baseMatch[1];

  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  const space = tList.value.spaces[0];

  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'video', title: 'Занятие с модерацией' }
  });
  assert.equal(created.status, 200);
  const confId = created.value.room.id;

  await app.request('/api/message/conf/join', { token: teacher.token, body: { confId, micOn: true, camOn: false } });
  await app.request('/api/message/conf/join', { token: student.token, body: { confId, micOn: true, camOn: false } });

  // 1. Авторизация: студент не может кикать/отстранять, преподаватель не может удалить сам себя
  const stuKick = await app.request('/api/message/conf/moderate', {
    token: student.token,
    body: { confId, action: 'kick_user', targetId: teacher.user.id }
  });
  assert.equal(stuKick.status, 403);
  const selfKick = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'kick_user', targetId: teacher.user.id }
  });
  assert.equal(selfKick.status, 400);
  const selfBan = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'ban_user', targetId: teacher.user.id }
  });
  assert.equal(selfBan.status, 400);

  // 2. Кик участника: студент получает SSE force_kicked (banned: false), удаляется из комнаты, но может зайти снова
  const sseAbort1 = new AbortController();
  const sseRes1 = await fetch(`${baseUrl}/api/message/conf/events?id=${encodeURIComponent(confId)}`, {
    headers: { Authorization: 'Bearer ' + student.token },
    signal: sseAbort1.signal
  });
  assert.equal(sseRes1.status, 200);
  const reader1 = sseRes1.body.getReader();
  const dec = new TextDecoder();
  await reader1.read(); // connected

  const kickRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'kick_user', targetId: student.user.id }
  });
  assert.equal(kickRes.status, 200);
  assert.equal(kickRes.value.room.participantCount, 1);

  let kickedText = '';
  for (let i = 0; i < 4; i++) {
    const ch = await reader1.read();
    if (ch.value) kickedText += dec.decode(ch.value, { stream: true });
    if (ch.done || kickedText.includes('force_kicked')) break;
  }
  sseAbort1.abort();
  assert.match(kickedText, /event:\s*force_kicked/);
  assert.match(kickedText, /"banned":false/);

  // После обычного кика студент может подключиться повторно
  const rejoinAfterKick = await app.request('/api/message/conf/join', {
    token: student.token,
    body: { confId, micOn: false, camOn: false }
  });
  assert.equal(rejoinAfterKick.status, 200, 'kicked student must be allowed to rejoin');

  // 3. Отстранение от занятия (ban_user): SSE force_kicked (banned: true), повторный join/events заблокированы 403,
  //    список отстранённых виден только преподавателю, а unban_user возвращает доступ!
  const sseAbort2 = new AbortController();
  const sseRes2 = await fetch(`${baseUrl}/api/message/conf/events?id=${encodeURIComponent(confId)}`, {
    headers: { Authorization: 'Bearer ' + student.token },
    signal: sseAbort2.signal
  });
  const reader2 = sseRes2.body.getReader();
  await reader2.read(); // connected

  const banRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'ban_user', targetId: student.user.id }
  });
  assert.equal(banRes.status, 200);
  assert.equal(banRes.value.room.participantCount, 1);
  assert.equal(banRes.value.room.bannedUsers.length, 1);
  assert.equal(banRes.value.room.bannedUsers[0].userId, student.user.id);

  let bannedText = '';
  for (let i = 0; i < 4; i++) {
    const ch = await reader2.read();
    if (ch.value) bannedText += dec.decode(ch.value, { stream: true });
    if (ch.done || bannedText.includes('force_kicked')) break;
  }
  sseAbort2.abort();
  assert.match(bannedText, /event:\s*force_kicked/);
  assert.match(bannedText, /"banned":true/);

  const blockedJoin = await app.request('/api/message/conf/join', {
    token: student.token,
    body: { confId, micOn: false, camOn: false }
  });
  assert.equal(blockedJoin.status, 403, 'suspended student must be blocked from rejoining');

  const blockedEvents = await fetch(`${baseUrl}/api/message/conf/events?id=${encodeURIComponent(confId)}`, {
    headers: { Authorization: 'Bearer ' + student.token }
  });
  assert.equal(blockedEvents.status, 403, 'suspended student must be blocked from SSE stream');

  const stuConfList = await app.request('/api/message/conf/list', { token: student.token });
  const stuRoom = stuConfList.value.active.find(r => r.id === confId);
  assert.ok(stuRoom);
  assert.equal(stuRoom.isBanned, true, 'suspended student room summary must carry isBanned: true');
  assert.equal(stuRoom.bannedUsers, undefined, 'student must never receive full bannedUsers list');

  // Отстранённому студенту НЕ показываются баннеры/счётчики входа в списках предметов, открытом предмете и обзоре портала
  const stuMsgList = await app.request('/api/message/list', { token: student.token });
  const stuSpace = stuMsgList.value.spaces.find(s => s.id === space.id);
  assert.equal(stuMsgList.value.liveConfCount, 0, 'suspended student must not count banned conference in liveConfCount');
  assert.equal(stuSpace.liveConf, null, 'suspended student must not see live conference banner on space list');
  const stuSpaceOpen = await app.request('/api/message/open?ch=' + encodeURIComponent(space.id), { token: student.token });
  assert.equal(stuSpaceOpen.value.liveConf, null, 'suspended student must not see live conference banner inside subject chat');
  const stuOverview = await app.request('/api/message/overview', { token: student.token });
  assert.equal((stuOverview.value.activeConfs || []).some(c => c.id === confId), false, 'suspended student must not see banned conference in portal overview');

  const tchMsgList = await app.request('/api/message/list', { token: teacher.token });
  assert.equal(tchMsgList.value.spaces.find(s => s.id === space.id).liveConf.id, confId, 'teacher still sees active conference banner');

  // Преподаватель снимает отстранение -> студент снова может войти
  const unbanRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'unban_user', targetId: student.user.id }
  });
  assert.equal(unbanRes.status, 200);
  assert.equal(unbanRes.value.room.bannedUsers.length, 0);

  const rejoinAfterUnban = await app.request('/api/message/conf/join', {
    token: student.token,
    body: { confId, micOn: false, camOn: false }
  });
  assert.equal(rejoinAfterUnban.status, 200, 'student must be able to rejoin once teacher lifts suspension');

  // Снова отстраняем перед завершением, чтобы проверить отметку suspended в отчёте посещаемости
  await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'ban_user', targetId: student.user.id }
  });
  const endRes = await app.request('/api/message/conf/end', { token: teacher.token, body: { confId } });
  assert.equal(endRes.status, 200);
  const stuRepRow = endRes.value.summary.students.find(s => s.userId === student.user.id);
  assert.ok(stuRepRow && stuRepRow.suspended === true, 'attendance report must record suspended flag');

  // 4. Клиентский UI: отсутствие дублирующих кнопок + наличие кика/отстранения/возврата и баннера в лобби
  const elements = new Map();
  const makeEl = (tag = 'div', id = '') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, el); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeEl(m[1].includes('Video') ? 'video' : 'div', m[1]);
        }
      },
      className: '', textContent: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      children: [], dataset: {},
      style: { _vars: {}, setProperty(k, v) { this._vars[k] = v; }, removeProperty(k) { delete this._vars[k]; } },
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      setAttribute() {},
      remove() {
        if (this._id && elements.get(this._id) === this) elements.delete(this._id);
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        }
      },
      focus() {}, play: async () => {}, pause() {},
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch) { return this.appendChild(ch); },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        return null;
      },
      querySelectorAll() { return []; }
    };
    if (id) elements.set(id, el);
    return el;
  };
  const bodyEl = makeEl('body', 'body');
  const mainEl = makeEl('div', 'main');
  makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: baseUrl, hostname: '127.0.0.1', pathname: '/ku-message/', href: baseUrl + '/ku-message/', hash: '#/conf/c_mod' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfMod = { C, mountActiveShell, patchActiveRoom, patchHeaderAndDock, patchDrawer, openTileMenu, closeTileMenu, renderPreJoin, onSseEvent, confsListHTML, activeCount, liveForSpace, showRemovedBanner };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'tch_1', fio: 'Преподаватель', role: 'teacher' };
    window.__cfMod.C.joined = true;
    window.__cfMod.C.activeId = 'c_mod';
    window.__cfMod.C.viewedId = 'c_mod';
    window.__cfMod.C.popover = 'host';
    window.__cfMod.C.drawer = 'people';
    window.__cfMod.C.room = {
      id: 'c_mod', title: 'Модерация', subjectTitle: 'Предмет', teacherId: 'tch_1',
      mode: 'video', status: 'live', allowRecording: true, allowStudentScreen: false,
      screenAllowedIds: [], createdAt: Date.now() - 2000, participantCount: 2,
      participants: [
        { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'stu_1', fio: 'Алина', role: 'student', group: 'ИСУ2026-1', micOn: true, camOn: false, screenOn: false, handRaised: true, handRaisedAt: 50, joinedAt: 2 }
      ],
      bannedUsers: [
        { userId: 'stu_2', fio: 'Болат', group: 'ИСУ2026-1', bannedAt: Date.now() }
      ]
    };
    window.__cfMod.mountActiveShell();
    window.__cfMod.patchActiveRoom();
  `, sandbox);

  const popHtml = elements.get('cfPopoverHost').innerHTML;
  assert.match(popHtml, /cfPopAllowScr/, 'Controls popover keeps global student screen toggle');
  assert.match(popHtml, /cfPopMuteAll/, 'Controls popover keeps global mute-all button');
  assert.match(popHtml, /cfPopLowerAll/, 'Controls popover keeps global lower-all-hands button');
  assert.doesNotMatch(popHtml, /cfPopPeople/, 'Controls popover must not have redundant per-student screen shortcut');
  assert.doesNotMatch(popHtml, /cfPopEndAll/, 'Controls popover must not duplicate End conference button');
  assert.doesNotMatch(popHtml, /cfPopRecToggle/, 'Controls popover must not duplicate Record toggle from dock');

  const drawerHtml = elements.get('cfDrawerHost').innerHTML;
  assert.doesNotMatch(drawerHtml, /cfToggleAllScreen|cfMuteAllBtn|cfLowerAllHandsBtn/, 'People drawer must not duplicate global Controls buttons');
  assert.doesNotMatch(drawerHtml, /data-cf-mute=|data-cf-scr=|data-cf-kick=|data-cf-ban=/, 'Per-student moderation actions must be moved out of People drawer to webcam 3-dots menu');
  assert.match(drawerHtml, /id="cfBannedBox"[\s\S]*?data-cf-unban="stu_2"/, 'People drawer must list suspended students with restore button');
  assert.match(drawerHtml, /cf-drawer-hint/, 'People drawer must guide teacher to ⋮ button on participant camera');
  assert.equal((drawerHtml.match(/data-cf-hand="stu_1"/g) || []).length, 1, 'Lower hand button must appear once (in raised-hands queue), not duplicated in main list');

  const dockHtml = elements.get('cfDock').innerHTML;
  assert.doesNotMatch(dockHtml, /id="cfHandBtn"/, 'Host dock must not render unnecessary Raise Hand button');
  assert.doesNotMatch(dockHtml, /id="cfLeaveBtn"|id="cfMoreLeaveBtn"/, 'Host dock must consolidate End/Leave into a single button');
  assert.match(dockHtml, /id="cfEndAllBtn"/, 'Host dock must render unified End button');

  assert.doesNotMatch(mainEl.innerHTML, /cfStageToGridBtn|cfStageFsBtn/, 'Stage bar must not duplicate Grid or Fullscreen controls from topbar');
  assert.match(mainEl.innerHTML, /id="cfStageMoreBtn"/, 'Stage bar must provide 3-dots moderation button for spotlighted student');

  // 3-точечное меню на вебке студента открывает гибкие действия преподавателя (микрофон, запрет микрофона, экран, удаление, отстранение)
  vm.runInContext(`window.__cfMod.openTileMenu('stu_1');`, sandbox);
  const tileMenuHtml = elements.get('cfTileMenuHost').innerHTML;
  assert.match(tileMenuHtml, /id="cfTileMenu"/, 'Opening 3-dots menu must mount floating #cfTileMenu');
  assert.match(tileMenuHtml, /data-tm-act="mute_user"/, '3-dots menu must include mute action when student mic is on');
  assert.match(tileMenuHtml, /data-tm-act="lock_mic"/, '3-dots menu must include lock mic action');
  assert.match(tileMenuHtml, /data-tm-act="grant_screen"/, '3-dots menu must include personal screen-share permission');
  assert.match(tileMenuHtml, /data-tm-act="kick_user"/, '3-dots menu must include kick action');
  assert.match(tileMenuHtml, /data-tm-act="ban_user"/, '3-dots menu must include suspend action');
  assert.match(tileMenuHtml, /data-tm-act="lower_hand"/, '3-dots menu must include lower hand when hand is raised');
  vm.runInContext(`window.__cfMod.closeTileMenu();`, sandbox);
  assert.equal(elements.get('cfTileMenuHost').innerHTML, '', 'closeTileMenu must clear floating menu');

  // Просмотрщик медиа не содержит дублирующих боковых стрелок рядом с нижними кнопками листания
  const coreSrc = fs.readFileSync(path.join(root, 'ku-message/core.js'), 'utf8');
  assert.doesNotMatch(coreSrc, /mvSidePrev|mvSideNext/, 'Media viewer must not render duplicate side arrows alongside bottom nav buttons');

  // При отстранении студента: мгновенный выброс из эфира + заметная модальная плашка #cfRemovedOv поверх экрана
  vm.runInContext(`
    M.user = { id: 'stu_1', fio: 'Алина', role: 'student' };
    window.__cfMod.C.joined = true;
    window.__cfMod.C.activeId = 'c_mod';
    window.__cfMod.C.viewedId = 'c_mod';
    window.__cfMod.C.room = {
      id: 'c_mod', ch: 's:math', title: 'Модерация', subjectTitle: 'Предмет', teacherId: 'tch_1', teacherFio: 'Преподаватель',
      mode: 'video', status: 'live', participantCount: 2, participants: []
    };
    window.__cfMod.onSseEvent('force_kicked', { confId: 'c_mod', banned: true, title: 'Модерация', by: 'Преподаватель' });
  `, sandbox);
  assert.equal(vm.runInContext('window.__cfMod.C.joined', sandbox), false, 'suspended student must be ejected from conference immediately');
  assert.equal(vm.runInContext('window.__cfMod.C.activeId', sandbox), null, 'activeId must be cleared on suspension');
  const remOv = elements.get('cfRemovedOv');
  assert.ok(remOv, 'suspension must mount prominent #cfRemovedOv modal card');
  assert.match(remOv.innerHTML, /Вы отстранены от занятия/, 'suspension modal must clearly state student is suspended');
  assert.match(remOv.innerHTML, /повторный вход закрыт/, 'suspension modal must inform reentry is blocked');
  elements.get('cfRemovedOk').onclick();
  assert.equal(elements.get('cfRemovedOv'), undefined, 'clicking Got it must close suspension overlay');

  // В списке конференций отстранённая комната некликабельна и исключена из счётчиков и баннера предмета
  vm.runInContext(`
    window.__cfMod.C.list = {
      active: [{
        id: 'c_mod', ch: 's:math', title: 'Модерация', subjectTitle: 'Предмет', teacherFio: 'Преподаватель',
        groups: ['ИСУ2026-1'], mode: 'video', status: 'live', createdAt: Date.now(), participantCount: 2, isBanned: true
      }],
      history: []
    };
  `, sandbox);
  assert.equal(vm.runInContext('window.__cfMod.activeCount()', sandbox), 0, 'banned room must not count in activeCount()');
  assert.equal(vm.runInContext('window.__cfMod.liveForSpace("s:math")', sandbox), null, 'banned room must not appear in liveForSpace()');
  const bannedListHtml = vm.runInContext('window.__cfMod.confsListHTML(() => true)', sandbox);
  assert.match(bannedListHtml, /cf-banned-list-row/, 'suspended room in sidebar must render as disabled row');
  assert.doesNotMatch(bannedListHtml, /href="#\/conf\/c_mod"/, 'suspended room in sidebar must NOT be a clickable conference link');

  // Прямой переход по ссылке на конференцию показывает экран блокировки #cfBannedNotice без превью камеры и кнопки входа
  vm.runInContext(`
    window.__cfMod.C.joined = false;
    M.user = { id: 'stu_2', fio: 'Болат', role: 'student' };
    window.__cfMod.renderPreJoin({
      id: 'c_mod', ch: 's:math', title: 'Модерация', subjectTitle: 'Предмет', teacherFio: 'Преп',
      groups: ['ИСУ2026-1'], mode: 'video', participantCount: 2, participants: [], isBanned: true
    });
  `, sandbox);
  assert.match(mainEl.innerHTML, /cfBannedNotice/, 'suspended student direct route must display blocked screen');
  assert.match(mainEl.innerHTML, /Вы отстранены от занятия/, 'blocked screen must display clear suspension heading');
  assert.doesNotMatch(mainEl.innerHTML, /cfJoinNowBtn/, 'blocked screen must hide Join button');
  assert.doesNotMatch(mainEl.innerHTML, /cfPreVideo/, 'blocked screen must not mount camera/mic pre-join lobby');
});

test('minimized conference PiP window drags freely within viewport with persisted position and toggles mic instantly without races', async () => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const elements = new Map();
  const winListeners = new Map();

  class FakeTrack {
    constructor(id, kind) { this.id = id; this.kind = kind; this.readyState = 'live'; this.enabled = true; this.muted = false; }
    stop() { this.readyState = 'ended'; }
    getSettings() { return { deviceId: 'mic-1' }; }
  }
  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = tracks; }
    getTracks() { return this._tracks; }
    getAudioTracks() { return this._tracks.filter(t => t.kind === 'audio'); }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
  }

  const makeEl = (tag = 'div', id = '') => {
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, el); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/<([a-z0-9]+)[^>]*\bid="([^"]+)"/gi)) {
          if (!elements.has(m[2])) makeEl(m[1], m[2]);
        }
      },
      className: '', textContent: '', title: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      offsetWidth: 280, offsetHeight: 208,
      children: [], dataset: {},
      style: { left: '', top: '', right: '', bottom: '', setProperty() {}, removeProperty() {} },
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      closest(sel) {
        const tags = sel.split(',').map(s => s.trim().toUpperCase());
        return tags.includes(this.tagName) ? this : null;
      },
      getBoundingClientRect() {
        const l = parseFloat(this.style.left);
        const t = parseFloat(this.style.top);
        return {
          left: Number.isFinite(l) ? l : (sandbox.innerWidth - this.offsetWidth - 18),
          top: Number.isFinite(t) ? t : (sandbox.innerHeight - this.offsetHeight - 18),
          width: this.offsetWidth,
          height: this.offsetHeight
        };
      },
      remove() {
        if (this._id && elements.get(this._id) === this) elements.delete(this._id);
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        }
      },
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      play: async () => {}, pause() {},
      addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); },
      removeEventListener(ev, fn) { if (listeners.has(ev)) listeners.get(ev).delete(fn); },
      dispatch(ev, payload) { if (listeners.has(ev)) for (const fn of [...listeners.get(ev)]) fn(payload); },
      querySelector(sel) { return sel.startsWith('#') ? (elements.get(sel.slice(1)) || null) : null; },
      querySelectorAll() { return []; }
    };
    if (id) elements.set(id, el);
    return el;
  };

  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'km'); makeEl('div', 'main');

  const pendingStateReqs = [];
  let micTrack = null;

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    MediaStream: FakeMediaStream,
    innerWidth: 1200,
    innerHeight: 800,
    CSS: { escape: (s) => String(s) },
    fetch: (url, opts) => new Promise((resolve) => {
      if (String(url).includes('/api/message/conf/state')) {
        const body = JSON.parse(opts.body || '{}');
        pendingStateReqs.push({
          body,
          resolve: () => resolve({
            ok: true,
            json: async () => ({
              self: { userId: 'stu_1', fio: 'Алина', role: 'student', micOn: body.micOn, camOn: false, screenOn: false, handRaised: false, joinedAt: 2 }
            })
          })
        });
        return;
      }
      resolve({ ok: true, json: async () => ({ ok: true }) });
    }),
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          micTrack = new FakeTrack('aud-pip-1', 'audio');
          return new FakeMediaStream([micTrack]);
        },
        enumerateDevices: async () => []
      }
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1/ku-message/', hash: '#/' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener(ev, fn) { if (!winListeners.has(ev)) winListeners.set(ev, new Set()); winListeners.get(ev).add(fn); },
    removeEventListener(ev, fn) { if (winListeners.has(ev)) winListeners.get(ev).delete(fn); },
    dispatchWindow(ev, payload) { if (winListeners.has(ev)) for (const fn of [...winListeners.get(ev)]) fn(payload); }
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfPip = { C, updateMiniBar, setMic };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'stu_1', fio: 'Алина', role: 'student' };
    window.__cfPip.C.joined = true;
    window.__cfPip.C.activeId = 'c_pip';
    window.__cfPip.C.viewedId = null;
    window.__cfPip.C.micOn = false;
    window.__cfPip.C.room = {
      id: 'c_pip', ch: 's:math', title: 'Лекция', subjectTitle: 'Математика',
      teacherId: 'tch_1', teacherFio: 'Преподаватель', mode: 'video', status: 'live',
      participantCount: 2,
      participants: [
        { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'stu_1', fio: 'Алина', role: 'student', micOn: false, camOn: false, screenOn: false, handRaised: false, joinedAt: 2 }
      ]
    };
    window.__cfPip.updateMiniBar();
  `, sandbox);

  const pip = elements.get('cfMiniBar');
  assert.ok(pip, 'minimized conference must render #cfMiniBar');
  const micBtn = elements.get('cfMiniMic');
  assert.equal(micBtn.getAttribute('aria-pressed'), 'false', 'mic starts muted');
  assert.match(micBtn.className, /\boff\b/);

  // 1. Свободное перетаскивание квадратика мышью/касанием в любое место экрана
  const mediaEl = elements.get('cfPipOpen');
  pip.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 950, clientY: 600, target: mediaEl });
  sandbox.dispatchWindow('pointermove', { pointerId: 1, clientX: 150, clientY: 120, cancelable: true, preventDefault() {} });
  assert.equal(pip.classList.contains('is-dragging'), true, 'dragging state class must be active while moving');
  sandbox.dispatchWindow('pointerup', { pointerId: 1, clientX: 150, clientY: 120 });
  assert.equal(pip.classList.contains('is-dragging'), false, 'dragging state class must clear on pointerup');
  assert.equal(pip.style.left, '102px', 'PiP x position must move by drag delta');
  assert.equal(pip.style.top, '94px', 'PiP y position must move by drag delta');
  assert.equal(pip.style.right, 'auto');
  assert.equal(pip.style.bottom, 'auto');

  // Сразу после перетаскивания случайный click НЕ разворачивает конференцию
  mediaEl.onclick();
  assert.equal(sandbox.location.hash, '#/', 'releasing drag must not accidentally reopen conference');

  // Позиция сохраняется в localStorage
  const saved = JSON.parse(sandbox.localStorage.getItem('ku_conf_pip_pos'));
  assert.deepEqual(saved, { x: 102, y: 94 });

  // 2. Ограничение внутри границ экрана (clamping) + перерасчёт при resize
  pip.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 120, clientY: 120, target: mediaEl });
  sandbox.dispatchWindow('pointermove', { pointerId: 2, clientX: -500, clientY: -500, cancelable: true, preventDefault() {} });
  sandbox.dispatchWindow('pointerup', { pointerId: 2, clientX: -500, clientY: -500 });
  assert.equal(pip.style.left, '8px', 'PiP must clamp at left viewport edge');
  assert.equal(pip.style.top, '8px', 'PiP must clamp at top viewport edge');

  pip.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 20, clientY: 20, target: mediaEl });
  sandbox.dispatchWindow('pointermove', { pointerId: 3, clientX: 5000, clientY: 5000, cancelable: true, preventDefault() {} });
  sandbox.dispatchWindow('pointerup', { pointerId: 3, clientX: 5000, clientY: 5000 });
  assert.equal(pip.style.left, '912px', 'PiP must clamp at right viewport edge');
  assert.equal(pip.style.top, '584px', 'PiP must clamp at bottom viewport edge');

  sandbox.innerWidth = 500;
  sandbox.innerHeight = 400;
  sandbox.dispatchWindow('resize', {});
  assert.equal(pip.style.left, '212px', 'window resize must re-clamp PiP inside narrower viewport');
  assert.equal(pip.style.top, '184px', 'window resize must re-clamp PiP inside shorter viewport');

  // 3. Позиция восстанавливается при повторном сворачивании конференции
  sandbox.innerWidth = 1200;
  sandbox.innerHeight = 800;
  sandbox.location.hash = '#/conf/c_pip';
  vm.runInContext('window.__cfPip.C.viewedId = "c_pip"; window.__cfPip.updateMiniBar();', sandbox);
  assert.equal(elements.get('cfMiniBar'), undefined, 'returning to conference must remove PiP');

  sandbox.location.hash = '#/';
  vm.runInContext('window.__cfPip.C.viewedId = null; window.__cfPip.updateMiniBar();', sandbox);
  const pip2 = elements.get('cfMiniBar');
  assert.ok(pip2, 'minimizing again must recreate PiP');
  assert.equal(pip2.style.left, '912px', 'recreated PiP must restore saved position');
  assert.equal(pip2.style.top, '584px', 'recreated PiP must restore saved position');

  // 4. Нажатие на кнопку микрофона НЕ запускает перетаскивание и мгновенно переключает микрофон без гонок
  const micBtn2 = elements.get('cfMiniMic');
  pip2.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 950, clientY: 600, target: micBtn2 });
  sandbox.dispatchWindow('pointermove', { pointerId: 4, clientX: 100, clientY: 100, cancelable: true, preventDefault() {} });
  sandbox.dispatchWindow('pointerup', { pointerId: 4, clientX: 100, clientY: 100 });
  assert.equal(pip2.style.left, '912px', 'pressing mic button must never drag PiP');

  // Включаем микрофон прямо из PiP (не дожидаясь ответа сервера)
  micBtn2.onclick({ stopPropagation() {} });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(vm.runInContext('window.__cfPip.C.micOn', sandbox), true, 'mic must turn on immediately');
  assert.equal(micTrack.enabled, true, 'audio track must be enabled');
  assert.equal(micBtn2.getAttribute('aria-pressed'), 'true', 'PiP mic button must immediately reflect unmuted state');
  assert.match(micBtn2.className, /\bon\b/);
  assert.equal(pendingStateReqs.length, 1);

  // Мгновенно выключаем микрофон, пока первый POST ещё в полёте
  micBtn2.onclick({ stopPropagation() {} });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(vm.runInContext('window.__cfPip.C.micOn', sandbox), false, 'mic must mute immediately even while previous sync is in flight');
  assert.equal(micTrack.enabled, false, 'audio track must be disabled immediately');
  assert.equal(micBtn2.getAttribute('aria-pressed'), 'false', 'PiP mic button must immediately reflect muted state');
  assert.match(micBtn2.className, /\boff\b/);
  assert.equal(pendingStateReqs.length, 2);

  // Устаревший первый ответ (micOn: true) НЕ должен перетирать актуальное состояние (micOn: false)
  pendingStateReqs[0].resolve();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(vm.runInContext('window.__cfPip.C.micOn', sandbox), false, 'stale state sync response must not flip mic back on');
  assert.equal(vm.runInContext('window.__cfPip.C.room.participants.find(p => p.userId === "stu_1").micOn', sandbox), false);
  assert.equal(micBtn2.getAttribute('aria-pressed'), 'false');

  pendingStateReqs[1].resolve();
  await new Promise(r => setTimeout(r, 10));

  // Кнопка «Развернуть» возвращает пользователя в конференцию
  elements.get('cfMiniBack').onclick({ stopPropagation() {} });
  assert.equal(sandbox.location.hash, '#/conf/c_pip', 'Expand button must navigate back to active conference');
});

test('conference connectivity & speaker reliability: ephemeral TURN, SSE speaking fallback, zero-gain Float32 analyser, audio watchdog, auto-rejoin, and reconnect UI', async (t) => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');

  // 1. Сервер: /api/message/conf/speaking доставляет peer_speaking по SSE + динамический HMAC TURN через KU_TURN_URLS/KU_TURN_SECRET
  const app = installation(t, true, {
    KU_TURN_URLS: 'turn:turn.example.kz:3478,turns:turn.example.kz:5349',
    KU_TURN_SECRET: 'test-turn-hmac-secret'
  });
  await app.start();
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch);
  const baseUrl = baseMatch[1];

  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const student = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  const space = tList.value.spaces[0];

  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: space.id, mode: 'audio_lecture', title: 'Проверка связи и докладчика' }
  });
  assert.equal(created.status, 200);
  const confId = created.value.room.id;
  const turnEntry = (created.value.room.iceServers || []).find(s => Array.isArray(s.urls) && s.urls.some(u => u.startsWith('turn:')));
  assert.ok(turnEntry, 'server must include TURN server when KU_TURN_URLS and KU_TURN_SECRET are configured');
  assert.match(turnEntry.username, /^\d+:/, 'ephemeral TURN username must include expiry timestamp');
  assert.ok(turnEntry.credential && turnEntry.credential.length > 10, 'ephemeral TURN HMAC credential must be generated');

  await app.request('/api/message/conf/join', { token: teacher.token, body: { confId, micOn: true, camOn: false } });
  await app.request('/api/message/conf/join', { token: student.token, body: { confId, micOn: true, camOn: false } });

  const sseAbort = new AbortController();
  const sseRes = await fetch(`${baseUrl}/api/message/conf/events?id=${encodeURIComponent(confId)}`, {
    headers: { Authorization: 'Bearer ' + student.token },
    signal: sseAbort.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  await reader.read(); // connected

  const spkRes = await app.request('/api/message/conf/speaking', {
    token: teacher.token,
    body: { confId, on: true, lvl: 0.42, seq: 7 }
  });
  assert.equal(spkRes.status, 200);

  let spkChunk = '';
  for (let i = 0; i < 4; i++) {
    const ch = await reader.read();
    if (ch.value) spkChunk += dec.decode(ch.value, { stream: true });
    if (ch.done || spkChunk.includes('peer_speaking')) break;
  }
  sseAbort.abort();
  assert.match(spkChunk, /event:\s*peer_speaking/);
  assert.match(spkChunk, /"on":true/);
  assert.match(spkChunk, /"seq":7/);

  // 2. Клиент: zero-gain Float32 analyser, SSE speaking fallback, audio watchdog, keep-track mute, auto-rejoin и кнопка переподключения
  const elements = new Map();
  const makeEl = (tag = 'div', id = '') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) elements.set(this._id, el); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/<([a-z0-9]+)[^>]*\bid="([^"]+)"/gi)) {
          if (!elements.has(m[2])) makeEl(m[1], m[2]);
        }
      },
      className: '', textContent: '', title: '', value: '', hidden: false, disabled: false,
      muted: false, autoplay: false, playsInline: false, paused: false, srcObject: null,
      children: [], dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, on) { if (on === undefined ? !this._set.has(c) : on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      setAttribute() {},
      remove() {
        if (this._id && elements.get(this._id) === this) elements.delete(this._id);
      },
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch) { return this.appendChild(ch); },
      play: async () => { el.paused = false; },
      pause() { el.paused = true; },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'audio' && this._id === 'cfAudioBin') return this.children.filter(c => c.tagName === 'AUDIO');
        return [];
      }
    };
    if (id) elements.set(id, el);
    return el;
  };
  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'main'); makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');

  let floatAmp = 0;
  let silentGainConnected = false;
  let silentGainValue = 1;
  let localMediaStatsLevel = 0;
  let rtpStaleLevel = 0;
  const fetchCalls = [];
  let pcCreatedCount = 0;

  class FakeAudioContext {
    constructor() { this.state = 'running'; this.destination = { kind: 'destination' }; }
    resume() { return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() {
      const g = {
        gain: { value: 1 },
        connect(dest) { if (dest && dest.kind === 'destination') { silentGainConnected = true; silentGainValue = g.gain.value; } },
        disconnect() {}
      };
      return g;
    }
    createAnalyser() {
      return {
        fftSize: 2048,
        frequencyBinCount: 1024,
        connect() {},
        disconnect() {},
        getFloatTimeDomainData(arr) {
          for (let i = 0; i < arr.length; i++) arr[i] = i % 2 === 0 ? floatAmp : -floatAmp;
        }
      };
    }
  }

  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = tracks; }
    getTracks() { return this._tracks; }
    getAudioTracks() { return this._tracks.filter(t => t.kind === 'audio'); }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
  }

  class FakePC {
    constructor() {
      pcCreatedCount += 1;
      this.signalingState = 'stable';
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      this.localDescription = null;
      this.remoteDescription = null;
      this._senders = [];
      this.sctp = {};
    }
    addTrack(track) {
      const s = { track, replaceTrack: async (next) => { s.track = next; s._replacedWith = next; } };
      this._senders.push(s);
      return s;
    }
    getSenders() { return this._senders; }
    getTransceivers() { return []; }
    getReceivers() {
      return [{
        track: { kind: 'audio', readyState: 'live' },
        getSynchronizationSources: () => [{ audioLevel: rtpStaleLevel, timestamp: Date.now() }]
      }];
    }
    async getStats() {
      const reps = [{ type: 'media-source', kind: 'audio', audioLevel: localMediaStatsLevel }];
      return { forEach: (fn) => reps.forEach(fn) };
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription(d) { this.localDescription = d || { type: 'offer', sdp: 'v=0' }; }
    createDataChannel() { return { readyState: 'connecting', send() {}, close() {} }; }
    close() { this.signalingState = 'closed'; }
  }

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams, Float32Array,
    AudioContext: FakeAudioContext,
    MediaStream: FakeMediaStream,
    RTCPeerConnection: FakePC,
    CSS: { escape: (s) => String(s) },
    fetch: async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      fetchCalls.push({ url: String(url), body });
      if (String(url).includes('/api/message/conf/join')) {
        return {
          ok: true,
          json: async () => ({
            room: {
              id: 'c_net', title: 'Связь', subjectTitle: 'Предмет', teacherId: 'tch_1',
              mode: 'audio_lecture', status: 'live', createdAt: Date.now() - 2000, participantCount: 2,
              participants: [
                { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 1 },
                { userId: 'std_1', fio: 'Алина', role: 'student', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 2 }
              ]
            }
          })
        };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: baseUrl, hostname: '127.0.0.1', pathname: '/ku-message/', href: baseUrl + '/ku-message/', hash: '#/conf/c_net' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfNet = { C, mountActiveShell, patchActiveRoom, ensurePeer, syncPeerTracks, pollActiveSpeakers, pollPeerAudioStats, checkStalledMedia, onSseEvent, getConnectionHealth };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'std_1', fio: 'Алина', role: 'student' };
    window.__cfNet.C.joined = true;
    window.__cfNet.C.activeId = 'c_net';
    window.__cfNet.C.viewedId = 'c_net';
    window.__cfNet.C.sseConnected = true;
    window.__cfNet.C.prefs.viewMode = 'speaker';
    window.__cfNet.C.micOn = true;
    window.__cfNet.C.audioStream = new MediaStream([{ id: 'my-aud', kind: 'audio', readyState: 'live', enabled: true }]);
    window.__cfNet.C.room = {
      id: 'c_net', title: 'Связь', subjectTitle: 'Предмет', teacherId: 'tch_1',
      mode: 'audio_lecture', status: 'live', createdAt: Date.now() - 2000, participantCount: 2,
      participants: [
        { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'std_1', fio: 'Алина', role: 'student', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 2 }
      ]
    };
    window.__cfNet.ensurePeer('tch_1');
    window.__cfNet.mountActiveShell();
    window.__cfNet.patchActiveRoom();
  `, sandbox);

  // 2a. Zero-gain Float32 analyser ловит тихую/обычную речь (rms = 0.01) + отправляет SSE /speaking при незакрытом/неоткрытом DC!
  floatAmp = 0.01;
  vm.runInContext('window.__cfNet.pollActiveSpeakers(1000);', sandbox);
  assert.equal(silentGainConnected, true, 'AnalyserNode must connect through silent GainNode to AudioContext.destination');
  assert.equal(silentGainValue, 0, 'silent sink gain must stay 0 to avoid echo');
  assert.equal(vm.runInContext('window.__cfNet.C.activeSpeakerId', sandbox), 'std_1', 'normal/quiet speech (rms=0.01) must trigger active speaker via Float32 analyser');
  assert.ok(fetchCalls.some(c => c.url.includes('/api/message/conf/speaking') && c.body && c.body.on === true), 'when DataChannel is not open, local speech must fall back to /api/message/conf/speaking');

  // 2b. Когда analyser возвращает 0, но AudioContext running, pollPeerAudioStats всё равно опрашивает media-source!
  floatAmp = 0;
  vm.runInContext('window.__cfNet.pollActiveSpeakers(1600); window.__cfNet.pollActiveSpeakers(2200);', sandbox);
  localMediaStatsLevel = 0.08;
  vm.runInContext('window.__cfNet.pollPeerAudioStats(2300);', sandbox);
  await new Promise(r => setTimeout(r, 15));
  assert.ok(vm.runInContext('window.__cfNet.C.localStatsVoice && window.__cfNet.C.localStatsVoice.lvl > 0.1', sandbox), 'local media-source getStats fallback must run whenever analyser reports 0');

  // 2c. Получение SSE peer_speaking от преподавателя выводит его на сцену, а peer_speaking(on:false) глушит устаревший RTP echo
  localMediaStatsLevel = 0;
  vm.runInContext(`
    window.__cfNet.C.localStatsVoice = null;
    window.__cfNet.onSseEvent('peer_speaking', { userId: 'tch_1', on: true, lvl: 0.35, seq: 1 });
    window.__cfNet.pollActiveSpeakers(3000);
    window.__cfNet.pollActiveSpeakers(3200);
  `, sandbox);
  assert.equal(elements.get('cfStageVideo').dataset.stageTarget, 'cam:tch_1', 'SSE peer_speaking must switch stage to speaking teacher even without DataChannel');

  rtpStaleLevel = 0.25;
  vm.runInContext(`window.__cfNet.onSseEvent('peer_speaking', { userId: 'tch_1', on: false, lvl: 0, seq: 2 });`, sandbox);
  const sampledAfterStop = vm.runInContext(`
    window.__cfNet.C.voiceLevels.set('tch_1', 0);
    window.__cfNet.pollActiveSpeakers(Date.now());
    window.__cfNet.C.speaking.has('tch_1');
  `, sandbox);
  assert.equal(sampledAfterStop, false, 'explicit spk:false must suppress stale RTP audioLevel echo immediately');

  // 2d. Mute оставляет живой аудиотрек на audioSender (enabled=false, без replaceTrack(null))
  vm.runInContext(`
    window.__cfNet.C.micOn = false;
    window.__cfNet.C.audioStream.getAudioTracks()[0].enabled = false;
    window.__cfNet.syncPeerTracks(window.__cfNet.C.peers.get('tch_1'), 'tch_1');
  `, sandbox);
  assert.ok(vm.runInContext('window.__cfNet.C.peers.get("tch_1").audioSender.track !== null', sandbox), 'muting with live mic track must keep audioSender track attached to avoid transceiver downgrade');

  // 2e. Watchdog checkStalledMedia возобновляет приостановленный <audio> в #cfAudioBin и шлёт resync при отсутствии аудио
  const audioBin = makeEl('div', 'cfAudioBin');
  bodyEl.appendChild(audioBin);
  const pausedAud = makeEl('audio');
  pausedAud.srcObject = new FakeMediaStream([{ id: 'r-aud', kind: 'audio', readyState: 'live' }]);
  pausedAud.paused = true;
  audioBin.appendChild(pausedAud);
  const sigCountBefore = fetchCalls.filter(c => c.url.includes('/api/message/conf/signal')).length;
  vm.runInContext('window.__cfNet.checkStalledMedia(10000); window.__cfNet.checkStalledMedia(14000);', sandbox);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(pausedAud.paused, false, 'checkStalledMedia must resume paused remote <audio> elements');
  const sigCountAfter = fetchCalls.filter(c => c.url.includes('/api/message/conf/signal')).length;
  assert.ok(sigCountAfter > sigCountBefore, 'checkStalledMedia must request resync for missing audio in audio-only calls');

  // 2f. Индикатор состояния связи показывает кнопку переподключения при сбое ICE и пересоздаёт пира по клику
  const pcsBeforeReconnect = pcCreatedCount;
  vm.runInContext(`
    const e = window.__cfNet.C.peers.get('tch_1');
    e.pc.connectionState = 'failed';
    e.pc.iceConnectionState = 'failed';
    window.__cfNet.patchActiveRoom();
  `, sandbox);
  const connPill = elements.get('cfConnPill');
  assert.ok(connPill && connPill.tagName === 'BUTTON', 'failed peer connection must show actionable reconnect button in topbar');
  connPill.onclick();
  assert.ok(pcCreatedCount > pcsBeforeReconnect, 'clicking reconnect pill must recreate failed peer connection');

  // 2g. Авто-переподключение при SSE connected без себя в списке участников (после сетевого таймаута >65с)
  const joinsBefore = fetchCalls.filter(c => c.url.includes('/api/message/conf/join')).length;
  vm.runInContext(`
    window.__cfNet.onSseEvent('connected', {
      room: {
        id: 'c_net', title: 'Связь', subjectTitle: 'Предмет', teacherId: 'tch_1',
        mode: 'audio_lecture', status: 'live', createdAt: Date.now() - 2000, participantCount: 1,
        participants: [
          { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 1 }
        ]
      }
    });
  `, sandbox);
  await new Promise(r => setTimeout(r, 20));
  const joinsAfter = fetchCalls.filter(c => c.url.includes('/api/message/conf/join')).length;
  assert.equal(joinsAfter, joinsBefore + 1, 'SSE reconnect missing self from room must trigger silent /join recovery');
});

test('flexible teacher moderation APIs: lock/unlock mic, request_unmute, stop_cam, and per-student revoke_screen override', async (t) => {
  const app = installation(t, true);
  await app.start();
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch);
  const baseUrl = baseMatch[1];

  const creds = demoCredentials(app);
  const teacher = await loginPortal(app, 'teacher@demo.kz', creds['teacher@demo.kz']);
  const stu1 = await loginPortal(app, 'student@demo.kz', creds['student@demo.kz']);
  const stu2 = await loginPortal(app, 'student2@demo.kz', creds['student2@demo.kz']);
  const tList = await app.request('/api/message/list', { token: teacher.token });
  const sharedSpace = tList.value.spaces.find(s => Array.isArray(s.groups) && s.groups.length >= 2) || tList.value.spaces[0];

  const created = await app.request('/api/message/conf/create', {
    token: teacher.token,
    body: { ch: sharedSpace.id, mode: 'video', title: 'Гибкая модерация' }
  });
  assert.equal(created.status, 200);
  const confId = created.value.room.id;

  await app.request('/api/message/conf/join', { token: teacher.token, body: { confId, micOn: true, camOn: true } });
  await app.request('/api/message/conf/join', { token: stu1.token, body: { confId, micOn: true, camOn: true } });
  await app.request('/api/message/conf/join', { token: stu2.token, body: { confId, micOn: true, camOn: false } });

  const sseAbort = new AbortController();
  const sseRes = await fetch(`${baseUrl}/api/message/conf/events?id=${encodeURIComponent(confId)}`, {
    headers: { Authorization: 'Bearer ' + stu1.token },
    signal: sseAbort.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  await reader.read(); // connected

  const readUntil = async (needle) => {
    let buf = '';
    for (let i = 0; i < 8; i++) {
      const ch = await reader.read();
      if (ch.value) buf += dec.decode(ch.value, { stream: true });
      if (ch.done || buf.includes(needle)) break;
    }
    return buf;
  };

  // 1. Запрет микрофона конкретному студенту (lock_mic): выключает микрофон, шлёт force_mute(locked:true), блокирует /state и /join
  const lockRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'lock_mic', targetId: stu1.user.id }
  });
  assert.equal(lockRes.status, 200);
  assert.ok(lockRes.value.room.micBlockedIds.includes(stu1.user.id), 'micBlockedIds must include locked student');
  const stu1Locked = lockRes.value.room.participants.find(p => p.userId === stu1.user.id);
  assert.equal(stu1Locked.micOn, false, 'locking mic must immediately turn student mic off');
  assert.equal(stu1Locked.micLocked, true, 'participant summary must expose micLocked=true');

  const lockEv = await readUntil('force_mute');
  assert.match(lockEv, /event:\s*force_mute/);
  assert.match(lockEv, /"locked":true/);

  const blockedUnmute = await app.request('/api/message/conf/state', {
    token: stu1.token,
    body: { confId, micOn: true }
  });
  assert.equal(blockedUnmute.status, 403, 'locked student must get 403 when trying to unmute');

  // При повторном входе запрет микрофона сохраняется
  await app.request('/api/message/conf/leave', { token: stu1.token, body: { confId } });
  const rejoinRes = await app.request('/api/message/conf/join', { token: stu1.token, body: { confId, micOn: true, camOn: true } });
  assert.equal(rejoinRes.status, 200);
  assert.equal(rejoinRes.value.room.participants.find(p => p.userId === stu1.user.id).micOn, false, 'locked student rejoining with micOn:true must stay muted');

  // Reopen SSE for stu1 after rejoin
  sseAbort.abort();
  const sseAbort2 = new AbortController();
  const sseRes2 = await fetch(`${baseUrl}/api/message/conf/events?id=${encodeURIComponent(confId)}`, {
    headers: { Authorization: 'Bearer ' + stu1.token },
    signal: sseAbort2.signal
  });
  const reader2 = sseRes2.body.getReader();
  await reader2.read();
  const readUntil2 = async (needle) => {
    let buf = '';
    for (let i = 0; i < 8; i++) {
      const ch = await reader2.read();
      if (ch.value) buf += dec.decode(ch.value, { stream: true });
      if (ch.done || buf.includes(needle)) break;
    }
    return buf;
  };

  // 2. Разблокировка микрофона (unlock_mic) + просьба включить микрофон (request_unmute)
  const unlockRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'unlock_mic', targetId: stu1.user.id }
  });
  assert.equal(unlockRes.status, 200);
  assert.equal(unlockRes.value.room.micBlockedIds.includes(stu1.user.id), false);
  const unlockEv = await readUntil2('mic_unlocked');
  assert.match(unlockEv, /event:\s*mic_unlocked/);

  const reqUnmuteRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'request_unmute', targetId: stu1.user.id }
  });
  assert.equal(reqUnmuteRes.status, 200);
  const reqEv = await readUntil2('request_unmute');
  assert.match(reqEv, /event:\s*request_unmute/);

  const allowedUnmute = await app.request('/api/message/conf/state', {
    token: stu1.token,
    body: { confId, micOn: true }
  });
  assert.equal(allowedUnmute.status, 200, 'unlocked student must be able to unmute');

  // 3. Выключение камеры студента преподавателем (stop_cam)
  const stopCamRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'stop_cam', targetId: stu1.user.id }
  });
  assert.equal(stopCamRes.status, 200);
  assert.equal(stopCamRes.value.room.participants.find(p => p.userId === stu1.user.id).camOn, false);
  const camEv = await readUntil2('force_stop_cam');
  assert.match(camEv, /event:\s*force_stop_cam/);

  // 4. Фикс бага revoke_screen: когда глобальный allowStudentScreen=true, отзыв права у stu1
  //    запрещает экран ТОЛЬКО stu1 (screenDeniedIds), останавливает его текущую демку, но stu2 по-прежнему может шарить экран!
  const allowAll = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'allow_student_screen', on: true }
  });
  assert.equal(allowAll.status, 200);
  const stu1ScrOn = await app.request('/api/message/conf/state', {
    token: stu1.token,
    body: { confId, screenOn: true }
  });
  assert.equal(stu1ScrOn.status, 200);

  const revRes = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'revoke_screen', targetId: stu1.user.id }
  });
  assert.equal(revRes.status, 200);
  assert.ok(revRes.value.room.screenDeniedIds.includes(stu1.user.id), 'revoke_screen under global allow must add student to screenDeniedIds');
  assert.equal(revRes.value.room.participants.find(p => p.userId === stu1.user.id).screenOn, false, 'revoke_screen must stop active screen share');
  const stopScrEv = await readUntil2('force_stop_screen');
  assert.match(stopScrEv, /event:\s*force_stop_screen/);

  const stu1ScrRetry = await app.request('/api/message/conf/state', {
    token: stu1.token,
    body: { confId, screenOn: true }
  });
  assert.equal(stu1ScrRetry.status, 403, 'revoked student must stay blocked even when global allowStudentScreen is true');

  const stu2Scr = await app.request('/api/message/conf/state', {
    token: stu2.token,
    body: { confId, screenOn: true }
  });
  assert.equal(stu2Scr.status, 200, 'other students must keep screen permission when only one student was revoked');

  // Персональная выдача grant_screen снимает индивидуальный запрет
  const reGrant = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'grant_screen', targetId: stu1.user.id }
  });
  assert.equal(reGrant.status, 200);
  assert.equal(reGrant.value.room.screenDeniedIds.includes(stu1.user.id), false);

  // Преподаватель не может заблокировать микрофон или камеру самому себе
  const selfLock = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'lock_mic', targetId: teacher.user.id }
  });
  assert.equal(selfLock.status, 400);
  const selfCam = await app.request('/api/message/conf/moderate', {
    token: teacher.token,
    body: { confId, action: 'stop_cam', targetId: teacher.user.id }
  });
  assert.equal(selfCam.status, 400);

  sseAbort2.abort();
});

test('compact FIO pills with disambiguation, focus-mode .cf-in-call space expansion, unified End/Leave dialog, and student unmute/cam events', async () => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const elements = new Map();

  const makeEl = (tag, id) => {
    const cls = new Set();
    const attrs = {};
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      _id: id || '',
      get id() { return this._id; },
      set id(v) { if (this._id) elements.delete(this._id); this._id = v; if (v) elements.set(v, this); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(v) {
        this._html = String(v);
        const re = /<(div|header|footer|section|aside|button|video|span|input|select|em|b|small)\b([^>]*)>/gi;
        let m;
        while ((m = re.exec(this._html))) {
          const idM = /\bid="([^"]+)"/.exec(m[2]);
          if (idM && !elements.has(idM[1])) {
            const sub = makeEl(m[1], idM[1]);
            if (/\bhidden\b/.test(m[2])) sub.hidden = true;
            const dtm = /data-cf-tile-menu="([^"]+)"/.exec(m[2]);
            if (dtm) sub.dataset.cfTileMenu = dtm[1];
            elements.set(idM[1], sub);
          }
        }
      },
      textContent: '',
      value: '',
      title: '',
      hidden: false,
      disabled: false,
      dataset: {},
      style: {},
      children: [],
      classList: {
        add(...xs) { xs.forEach(x => cls.add(x)); },
        remove(...xs) { xs.forEach(x => cls.delete(x)); },
        toggle(x, f) { const on = f === undefined ? !cls.has(x) : Boolean(f); if (on) cls.add(x); else cls.delete(x); return on; },
        contains(x) { return cls.has(x); }
      },
      get className() { return [...cls].join(' '); },
      set className(v) { cls.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => cls.add(x)); },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] || null; },
      remove() {
        if (this._id && elements.get(this._id) === this) elements.delete(this._id);
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        }
      },
      focus() {}, play: async () => {}, pause() {},
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch) { return this.appendChild(ch); },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        if (sel === '.cf-tile-foot') {
          if (!this._foot) this._foot = makeEl('div');
          return this._foot;
        }
        if (sel === '.cf-tile-name') {
          if (!this._nameEl) this._nameEl = makeEl('span');
          return this._nameEl;
        }
        if (sel === '.cf-tile-flags') {
          if (!this._flagsEl) this._flagsEl = makeEl('span');
          return this._flagsEl;
        }
        if (sel === '.cf-tile-more') {
          if (!this._moreEl) this._moreEl = makeEl('button');
          return this._moreEl;
        }
        if (sel === '.cf-mic-ic') {
          if (!this._micEl) this._micEl = makeEl('span');
          return this._micEl;
        }
        const tileM = /^\[data-cf-tile="([^"]+)"\]$/.exec(sel);
        if (tileM) return this.children.find(c => c.dataset && c.dataset.cfTile === tileM[1]) || null;
        return null;
      },
      querySelectorAll() { return []; }
    };
    if (id) elements.set(id, el);
    return el;
  };

  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'main');
  makeEl('div', 'app');
  makeEl('div', 'list');
  const kmEl = makeEl('div', 'km');

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams,
    CSS: { escape: (s) => String(s) },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c_ui' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfUi = { C, shortFio, mountActiveShell, patchActiveRoom, endConferenceForAll, onSseEvent, setMic, updateMiniBar, leaveConference };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  // 1. shortFio: 3-word names shrink cleanly, duplicates disambiguate with patronymic initial
  const fioResults = vm.runInContext(`
    const people = [
      { userId: 't1', fio: 'Мусина Айгүл Қайратқызы' },
      { userId: 's1', fio: 'Жүнісов Әлихан Нұрланұлы' },
      { userId: 's2', fio: 'Омарова Дана Серікқызы' },
      { userId: 's3', fio: 'Омарова Дана Маратқызы' }
    ];
    ({
      teacher: window.__cfUi.shortFio(people[0].fio, people),
      unique: window.__cfUi.shortFio(people[1].fio, people),
      dup1: window.__cfUi.shortFio(people[2].fio, people),
      dup2: window.__cfUi.shortFio(people[3].fio, people)
    });
  `, sandbox);
  assert.equal(fioResults.teacher, 'Мусина Айгүл');
  assert.equal(fioResults.unique, 'Жүнісов Әлихан');
  assert.equal(fioResults.dup1, 'Омарова Дана С.');
  assert.equal(fioResults.dup2, 'Омарова Дана М.');

  // 2. Focus mode .cf-in-call activates while viewing live conference and restores sidebar on navigate-away
  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 't1', fio: 'Мусина Айгүл Қайратқызы', role: 'teacher' };
    window.__cfUi.C.joined = true;
    window.__cfUi.C.activeId = 'c_ui';
    window.__cfUi.C.viewedId = 'c_ui';
    window.__cfUi.C.room = {
      id: 'c_ui', ch: 's:eng', title: 'Английский', subjectTitle: 'Английский', teacherId: 't1',
      mode: 'video', status: 'live', allowRecording: true, allowStudentScreen: false,
      screenAllowedIds: [], screenDeniedIds: [], micBlockedIds: [], createdAt: Date.now() - 3000, participantCount: 2,
      participants: [
        { userId: 't1', fio: 'Мусина Айгүл Қайратқызы', role: 'teacher', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 's1', fio: 'Жүнісов Әлихан Нұрланұлы', role: 'student', group: 'ИСУ2026-1', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 2 }
      ]
    };
    window.__cfUi.mountActiveShell();
    window.__cfUi.patchActiveRoom();
  `, sandbox);
  assert.equal(kmEl.classList.contains('cf-in-call'), true, 'active conference view must enable .cf-in-call focus mode');

  const gridEl = elements.get('cfGrid');
  const stuTile = gridEl.children.find(c => c.dataset.cfTile === 's1');
  assert.ok(stuTile, 'student tile must be mounted');
  assert.equal(stuTile._nameEl.textContent, 'Жүнісов Әлихан', 'tile pill must display compact FIO');
  assert.equal(stuTile._foot.title, 'Жүнісов Әлихан Нұрланұлы · ИСУ2026-1', 'tile pill tooltip must keep full FIO and group');
  assert.equal(stuTile._moreEl.hidden, false, 'teacher must see 3-dots button on student webcam tile');
  const tchTile = gridEl.children.find(c => c.dataset.cfTile === 't1');
  assert.equal(tchTile._moreEl.hidden, true, 'teacher tile itself must NOT show 3-dots moderation button');

  // 3. Единый диалог завершения/выхода преподавателя (без второй красной кнопки в доке)
  vm.runInContext(`window.__cfUi.endConferenceForAll();`, sandbox);
  assert.ok(elements.get('cfConfirmOk'), 'unified End dialog must offer End for all (#cfConfirmOk)');
  assert.ok(elements.get('cfConfirmLeave'), 'unified End dialog must offer Leave without ending (#cfConfirmLeave)');
  elements.get('cfConfirmCancel').onclick();

  // Уход в другой раздел мессенджера выключает .cf-in-call (возвращает сайдбар и показывает PiP)
  sandbox.location.hash = '#/';
  vm.runInContext(`window.__cfUi.updateMiniBar();`, sandbox);
  assert.equal(kmEl.classList.contains('cf-in-call'), false, 'navigating away from active conference must restore sidebar');

  // 4. Клиент студента: блокировка микрофона, запрос на включение микрофона (#cfUnmutePrompt), и принудительное выключение камеры
  sandbox.location.hash = '#/conf/c_ui';
  vm.runInContext(`
    M.user = { id: 's1', fio: 'Жүнісов Әлихан Нұрланұлы', role: 'student' };
    window.__cfUi.C.micOn = true;
    window.__cfUi.C.camOn = true;
    window.__cfUi.mountActiveShell();
    window.__cfUi.patchActiveRoom();
    window.__cfUi.onSseEvent('force_mute', { by: 'Мусина Айгүл Қайратқызы', locked: true });
  `, sandbox);
  assert.equal(vm.runInContext('window.__cfUi.C.micOn', sandbox), false, 'force_mute must mute student locally');
  assert.match(elements.get('cfDock').innerHTML, /locked-mic/, 'dock mic button must reflect locked state');

  vm.runInContext(`
    window.__cfUi.onSseEvent('mic_unlocked', { by: 'Мусина Айгүл Қайратқызы' });
    window.__cfUi.onSseEvent('request_unmute', { by: 'Мусина Айгүл Қайратқызы' });
  `, sandbox);
  assert.match(elements.get('cfUnmuteHost').innerHTML, /id="cfUnmutePrompt"/, 'request_unmute must show floating unmute prompt to student');
  assert.match(elements.get('cfUnmuteHost').innerHTML, /id="cfUnmuteAccept"/, 'unmute prompt must offer one-click Unmute button');

  vm.runInContext(`window.__cfUi.onSseEvent('force_stop_cam', { by: 'Мусина Айгүл Қайратқызы' });`, sandbox);
  assert.equal(vm.runInContext('window.__cfUi.C.camOn', sandbox), false, 'force_stop_cam must turn off student camera');
});

test('WebRTC quality upgrades: Opus FEC/DTX SDP, H.264/VP9 codec preferences, speaker HD boost, adaptive bitrate, frozen-frame recovery, and large speaker stage', async () => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const elements = new Map();
  const winListeners = new Map();
  const sentSignals = [];
  let appliedCamParams = null;
  let codecPrefsCalls = [];
  let iceRestarts = 0;

  const makeEl = (tag, id) => {
    const cls = new Set();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      _id: id || '',
      get id() { return this._id; },
      set id(v) { if (this._id) elements.delete(this._id); this._id = v; if (v) elements.set(v, this); },
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(v) {
        this._html = String(v);
        const re = /<(div|header|footer|section|aside|button|video|span|input|select|em|b|small)\b([^>]*)>/gi;
        let m;
        while ((m = re.exec(this._html))) {
          const idM = /\bid="([^"]+)"/.exec(m[2]);
          if (idM && !elements.has(idM[1])) {
            const sub = makeEl(m[1], idM[1]);
            if (/\bhidden\b/.test(m[2])) sub.hidden = true;
            elements.set(idM[1], sub);
          }
        }
      },
      textContent: '', value: '', title: '', hidden: false, paused: false, videoWidth: 1280, readyState: 4,
      dataset: {}, style: {}, children: [],
      classList: {
        add(...xs) { xs.forEach(x => cls.add(x)); },
        remove(...xs) { xs.forEach(x => cls.delete(x)); },
        toggle(x, f) { const on = f === undefined ? !cls.has(x) : Boolean(f); if (on) cls.add(x); else cls.delete(x); return on; },
        contains(x) { return cls.has(x); }
      },
      get className() { return [...cls].join(' '); },
      set className(v) { cls.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => cls.add(x)); },
      setAttribute() {}, remove() {}, focus() {}, play: async () => {}, pause() {},
      appendChild(ch) { if (ch) { this.children.push(ch); ch.parentNode = this; if (ch.id) elements.set(ch.id, ch); } return ch; },
      insertBefore(ch) { return this.appendChild(ch); },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        return null;
      },
      querySelectorAll() { return []; }
    };
    if (id) elements.set(id, el);
    return el;
  };

  const bodyEl = makeEl('body', 'body');
  makeEl('div', 'main'); makeEl('div', 'app'); makeEl('div', 'list'); makeEl('div', 'km');

  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = tracks; this.id = 'ms-' + Math.random().toString(36).slice(2, 7); }
    getTracks() { return this._tracks; }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
    getAudioTracks() { return this._tracks.filter(t => t.kind === 'audio'); }
  }

  let statsMode = 'good';
  let framesDecodedVal = 120;
  let lostPackets = 0;
  let recvPackets = 1000;

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams, MediaStream: FakeMediaStream,
    CSS: { escape: (s) => String(s) },
    RTCRtpSender: {
      getCapabilities(kind) {
        if (kind !== 'video') return null;
        return {
          codecs: [
            { mimeType: 'video/VP8' }, { mimeType: 'video/rtx' },
            { mimeType: 'video/VP9' }, { mimeType: 'video/rtx' },
            { mimeType: 'video/H264' }, { mimeType: 'video/rtx' },
            { mimeType: 'video/red' }, { mimeType: 'video/ulpfec' }
          ]
        };
      }
    },
    fetch: async (url, opts) => {
      if (String(url).includes('/api/message/conf/signal')) {
        sentSignals.push(JSON.parse(opts.body));
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:3000', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1:3000/ku-message/', hash: '#/conf/c_q' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfQ = { C, enhanceSdpForQuality, applyVideoCodecPreferences, computeCamEncoding, computeScreenEncoding, applyCamSenderParams, pollPeerAudioStats, checkStalledMedia, getConnectionHealth, handleNetworkRecovery, mountActiveShell, patchActiveRoom, updateStageSpeakerBadge, syncMediaElements };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  // 1. Opus SDP enhancement adds FEC, DTX, minptime, maxaveragebitrate without duplicating
  const rawSdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;stereo=0'
  ].join('\r\n');
  const tunedSdp = vm.runInContext(`window.__cfQ.enhanceSdpForQuality(${JSON.stringify(rawSdp)})`, sandbox);
  assert.match(tunedSdp, /a=fmtp:111[^\r\n]*useinbandfec=1/, 'Opus SDP must enable in-band FEC');
  assert.match(tunedSdp, /a=fmtp:111[^\r\n]*usedtx=1/, 'Opus SDP must enable DTX');
  assert.match(tunedSdp, /a=fmtp:111[^\r\n]*maxaveragebitrate=48000/, 'Opus SDP must cap voice bitrate cleanly');
  assert.equal((tunedSdp.match(/minptime=/g) || []).length, 1, 'existing minptime param must not be duplicated');

  // 2. Codec preferences: H.264 first for camera, VP9 first for screen, preserving all codecs & RTX/RED/ULPFEC
  const camSenderObj = { id: 'cam-s' };
  const scrSenderObj = { id: 'scr-s' };
  const fakePcForCodecs = {
    getTransceivers: () => [
      { sender: camSenderObj, setCodecPreferences: (list) => codecPrefsCalls.push({ role: 'cam', mimes: list.map(c => c.mimeType) }) },
      { sender: scrSenderObj, setCodecPreferences: (list) => codecPrefsCalls.push({ role: 'screen', mimes: list.map(c => c.mimeType) }) }
    ]
  };
  sandbox.__fakePcForCodecs = fakePcForCodecs;
  sandbox.__camSenderObj = camSenderObj;
  sandbox.__scrSenderObj = scrSenderObj;
  vm.runInContext(`
    window.__cfQ.applyVideoCodecPreferences(window.__fakePcForCodecs, window.__camSenderObj, 'cam');
    window.__cfQ.applyVideoCodecPreferences(window.__fakePcForCodecs, window.__scrSenderObj, 'screen');
  `, sandbox);
  assert.equal(codecPrefsCalls.length, 2);
  assert.equal(codecPrefsCalls[0].mimes[0], 'video/H264', 'camera must prefer hardware H.264 first');
  assert.equal(codecPrefsCalls[0].mimes[1], 'video/rtx', 'camera must keep RTX paired right after H.264');
  assert.equal(codecPrefsCalls[0].mimes.length, 8, 'camera codec prefs must preserve every codec and FEC entry');
  assert.equal(codecPrefsCalls[1].mimes[0], 'video/VP9', 'screen share must prefer VP9 first for crisp text/slides');
  assert.equal(codecPrefsCalls[1].mimes.length, 8, 'screen codec prefs must preserve every codec');

  // 3. Active speaker HD camera boost vs standard 3-peer / 6-peer camera clarity & poor-network adaptation
  const enc = vm.runInContext(`({
    base3: window.__cfQ.computeCamEncoding(3, false, { prioritySpeaker: false, netTier: 'good' }),
    spk3: window.__cfQ.computeCamEncoding(3, false, { prioritySpeaker: true, netTier: 'good' }),
    spk6: window.__cfQ.computeCamEncoding(6, false, { prioritySpeaker: true, netTier: 'good' }),
    poor3: window.__cfQ.computeCamEncoding(3, false, { prioritySpeaker: false, netTier: 'poor' }),
    scr1: window.__cfQ.computeScreenEncoding(null, 1, { netTier: 'good' }),
    scr3: window.__cfQ.computeScreenEncoding(null, 3, { netTier: 'good' }),
    scrFair: window.__cfQ.computeScreenEncoding(null, 2, { netTier: 'fair' }),
    scrPoor: window.__cfQ.computeScreenEncoding(null, 2, { netTier: 'poor' })
  })`, sandbox);
  assert.equal(enc.base3.scaleResolutionDownBy, 1.0, '3-peer cameras must stay crisp 720p (1.0x)');
  assert.equal(enc.base3.maxFramerate, 30, '3-peer cameras must run smoothly at 30 fps');
  assert.ok(enc.spk3.maxBitrate > enc.base3.maxBitrate, 'active speaker must receive higher camera bitrate');
  assert.equal(enc.spk6.scaleResolutionDownBy, 1.0, 'active speaker in 6-peer call must stay full 720p on main stage');
  assert.ok(enc.poor3.maxBitrate < enc.base3.maxBitrate, 'poor network tier must step down camera bitrate to protect voice');
  assert.equal(enc.scr1.maxFramerate, 60, 'default 1080p screen share must run smoothly at 60 fps 1-on-1');
  assert.ok(enc.scr1.maxBitrate >= 4_000_000, 'default 1080p screen share must provide crisp >=4 Mbps bitrate');
  assert.equal(enc.scr3.maxFramerate, 30, '3-peer screen share must stay smooth at 30 fps');
  assert.ok(enc.scrFair.maxFramerate >= 24, 'fair network tier must stay smooth at >=24 fps');
  assert.ok(enc.scrPoor.maxFramerate <= 10, 'poor network tier must cap screen fps smoothly');

  // 4. Live stats telemetry -> poor tier detection -> adaptive sender params -> degraded pill -> frozen frame recovery -> online ICE restart
  const fakeCamSender = {
    getParameters: () => ({ encodings: [{}] }),
    setParameters: async (p) => { appliedCamParams = p; }
  };
  const fakePeerPc = {
    signalingState: 'stable',
    connectionState: 'connected',
    iceConnectionState: 'connected',
    restartIce() { iceRestarts += 1; },
    setLocalDescription: async () => {},
    getStats: async () => {
      const m = new Map();
      if (statsMode === 'poor') {
        lostPackets += 40;
        recvPackets += 160;
        m.set('cp', { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.58 });
        m.set('inA', { type: 'inbound-rtp', kind: 'audio', packetsLost: lostPackets, packetsReceived: recvPackets });
        m.set('inV', { type: 'inbound-rtp', kind: 'video', framesDecoded: framesDecodedVal, packetsLost: 0, packetsReceived: 50 });
      } else {
        recvPackets += 200;
        m.set('cp', { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.04 });
        m.set('inA', { type: 'inbound-rtp', kind: 'audio', packetsLost: lostPackets, packetsReceived: recvPackets });
        m.set('inV', { type: 'inbound-rtp', kind: 'video', framesDecoded: framesDecodedVal, packetsLost: 0, packetsReceived: 100 });
      }
      return m;
    }
  };
  sandbox.__fakePeerPc = fakePeerPc;
  sandbox.__fakeCamSender = fakeCamSender;
  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'tch_1', fio: 'Мусина Айгүл Қайратқызы', role: 'teacher' };
    window.__cfQ.C.joined = true;
    window.__cfQ.C.sseConnected = true;
    window.__cfQ.C.activeId = 'c_q';
    window.__cfQ.C.viewedId = 'c_q';
    window.__cfQ.C.prefs.viewMode = 'speaker';
    window.__cfQ.C.camOn = true;
    window.__cfQ.C.room = {
      id: 'c_q', title: 'Качество', subjectTitle: 'Предмет', teacherId: 'tch_1',
      mode: 'video', status: 'live', createdAt: Date.now() - 2000, participantCount: 2,
      participants: [
        { userId: 'tch_1', fio: 'Мусина Айгүл Қайратқызы', role: 'teacher', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'stu_1', fio: 'Жүнісов Әлихан Нұрланұлы', role: 'student', group: 'ИСУ2026-1', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 2 }
      ]
    };
    window.__cfQ.C.peers.set('stu_1', {
      pc: window.__fakePeerPc, polite: false, camSender: window.__fakeCamSender,
      remoteTracks: new Map(), remoteTrackKinds: {}, remoteStreamKinds: {}, remoteMidKinds: {},
      netTier: 'good', netStats: { rttMs: 0, lossPct: 0, prevLost: 0, prevRecv: 0, badTicks: 0, goodTicks: 0 },
      videoFrames: { count: 120, at: Date.now() - 6000 }, videoFrozen: false, lastNetStatsAt: 0
    });
    window.__cfQ.C.remoteCam.set('stu_1', new MediaStream([{ id: 'rc-1', kind: 'video', readyState: 'live', muted: false }]));
    window.__cfQ.mountActiveShell();
    window.__cfQ.patchActiveRoom();
  `, sandbox);

  statsMode = 'poor';
  vm.runInContext(`window.__cfQ.pollPeerAudioStats(Date.now());`, sandbox);
  await new Promise(r => setTimeout(r, 15));
  vm.runInContext(`window.__cfQ.pollPeerAudioStats(Date.now() + 2500);`, sandbox);
  await new Promise(r => setTimeout(r, 15));

  assert.equal(vm.runInContext('window.__cfQ.C.peers.get("stu_1").netTier', sandbox), 'poor', '2 consecutive poor getStats samples must trigger poor netTier');
  assert.ok(appliedCamParams && appliedCamParams.encodings[0].maxBitrate < 800_000, 'poor netTier must adapt camera sender bitrate down');
  assert.equal(vm.runInContext('window.__cfQ.getConnectionHealth().state', sandbox), 'degraded', 'poor peer must show degraded connection pill');
  assert.equal(vm.runInContext('window.__cfQ.C.peers.get("stu_1").videoFrozen', sandbox), true, 'unchanged framesDecoded for >4.5s must flag videoFrozen');

  const sigBefore = sentSignals.length;
  vm.runInContext(`
    const now = Date.now();
    window.__cfQ.checkStalledMedia(now);
    window.__cfQ.checkStalledMedia(now + 3000);
  `, sandbox);
  await new Promise(r => setTimeout(r, 20));
  assert.ok(sentSignals.slice(sigBefore).some(s => s.type === 'meta' && s.data && s.data.resync === true), 'checkStalledMedia must send resync when remote video frames freeze');

  // Online event recovery triggers restartIce on disconnected peer
  fakePeerPc.connectionState = 'disconnected';
  fakePeerPc.iceConnectionState = 'disconnected';
  vm.runInContext(`window.__cfQ.handleNetworkRecovery();`, sandbox);
  assert.equal(iceRestarts, 1, 'network recovery must trigger restartIce on disconnected peer');

  // 5. Speaker View visual polish: animated equalizer badge + wide ~72–84% stage CSS
  vm.runInContext(`
    window.__cfQ.C.speaking.add('stu_1');
    window.__cfQ.updateStageSpeakerBadge(window.__cfQ.C.room.participants[1], false);
  `, sandbox);
  assert.match(elements.get('cfStageBadge').innerHTML, /class="cf-eq"/, 'speaking stage participant must display live animated equalizer');

  const cssSrc = fs.readFileSync(path.join(root, 'ku-message/style.css'), 'utf8');
  assert.match(cssSrc, /\.cf-stage-body\.with-stage\s+\.cf-stage\s*\{[^}]*clamp\(72%,\s*calc\(100%\s*-\s*240px\),\s*84%\)/, 'Speaker View stage must occupy the dominant 72–84% portion of the screen');
  vm.runInContext(`window.__cfQ.C.joined = false;`, sandbox);
});

test('conference serializes negotiatePeer with processSignal on sigChain, self-heals InvalidAccessError, avoids empty polite offers, and handles audio-only BWE & device enumeration timeout', async () => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const elements = new Map();
  const makeEl = (tag, id) => {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id: id || '',
      className: '',
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      children: [],
      hidden: false,
      innerHTML: '',
      textContent: '',
      classList: {
        _s: new Set(),
        add(...c) { c.forEach(x => this._s.add(x)); },
        remove(...c) { c.forEach(x => this._s.delete(x)); },
        toggle(x, f) { if (f === undefined) { if (this._s.has(x)) this._s.delete(x); else this._s.add(x); } else if (f) this._s.add(x); else this._s.delete(x); },
        contains(x) { return this._s.has(x); }
      },
      appendChild(c) { this.children.push(c); return c; },
      remove() {},
      querySelector(sel) {
        if (sel === '#cfConnPill') return elements.get('cfConnPill') || null;
        if (sel === '#cfViewGallery' || sel === '#cfViewSpeaker' || sel === '#cfBtnExpand') return makeEl('button');
        return null;
      },
      querySelectorAll() { return []; },
      addEventListener() {},
      removeEventListener() {}
    };
    if (id) elements.set(id, el);
    return el;
  };
  const bodyEl = makeEl('body');
  makeEl('div', 'cfTopbar');
  makeEl('div', 'cfShell');

  const sentSignals = [];
  let pcCreated = 0;
  let inFlightSrd = false;
  let overlapDetected = false;
  let poisonedPc = null;
  let lastPcCfg = null;
  let politeOfferCalls = 0;

  class SerialTestPC {
    constructor(cfg) {
      pcCreated += 1;
      lastPcCfg = cfg;
      this.signalingState = 'stable';
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.localDescription = null;
      this.remoteDescription = null;
      this._senders = [];
      this._dc = null;
    }
    createDataChannel() {
      this._dc = { readyState: 'connecting', send() {}, close() {} };
      return this._dc;
    }
    addTrack(track) {
      const s = { track, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {}, replaceTrack: async (t) => { s.track = t; } };
      this._senders.push(s);
      return s;
    }
    getSenders() { return this._senders; }
    getTransceivers() { return this._senders.map((s, i) => ({ sender: s, mid: String(i), direction: 'sendrecv', currentDirection: 'sendrecv' })); }
    getReceivers() { return []; }
    async setRemoteDescription(desc) {
      inFlightSrd = true;
      await new Promise(r => setTimeout(r, 25));
      this.remoteDescription = desc;
      this.signalingState = desc && desc.type === 'offer' ? 'have-remote-offer' : 'stable';
      inFlightSrd = false;
    }
    async createOffer() {
      if (inFlightSrd) overlapDetected = true;
      if (this._countOffer) politeOfferCalls += 1;
      return { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n' };
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n' };
    }
    async setLocalDescription(desc) {
      if (poisonedPc === this && desc && desc.type === 'offer') {
        const err = new Error('A BUNDLE group contains a codec collision for header extension id=1');
        err.name = 'InvalidAccessError';
        throw err;
      }
      if (desc && desc.type === 'offer' && this.signalingState !== 'stable') {
        const err = new Error('Called in wrong state: ' + this.signalingState);
        err.name = 'InvalidStateError';
        throw err;
      }
      this.localDescription = desc;
      this.signalingState = desc && desc.type === 'offer' ? 'have-local-offer' : 'stable';
    }
    async addIceCandidate() {}
    async getStats() {
      // Simulate Chromium's 300 kbps baseline BWE on an audio-only/no-video call
      const m = new Map();
      m.set('cp', { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.015, availableOutgoingBitrate: 300_000 });
      m.set('inA', { type: 'inbound-rtp', kind: 'audio', packetsLost: 0, packetsReceived: 120 });
      return m;
    }
    close() { this.signalingState = 'closed'; }
  }

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams, Float32Array,
    MediaStream: class { constructor(t) { this._t = t || []; } getTracks() { return this._t; } getAudioTracks() { return this._t.filter(x => x.kind === 'audio'); } getVideoTracks() { return this._t.filter(x => x.kind === 'video'); } },
    RTCPeerConnection: SerialTestPC,
    CSS: { escape: (s) => String(s) },
    fetch: async (url, opts) => {
      if (String(url).includes('/api/message/conf/signal')) {
        sentSignals.push(JSON.parse(opts.body));
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: {
      mediaDevices: {
        // Hung enumerateDevices() that never resolves — refreshDevices must not hang!
        enumerateDevices: () => new Promise(() => {})
      }
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1/ku-message/', hash: '#/conf/c_ser' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl,
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfSer = { C, ensurePeer, handleSignal, scheduleNegotiation, negotiatePeer, checkStalledMedia, pollPeerAudioStats, getConnectionHealth, refreshDevices };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'tch_1', fio: 'Преподаватель', role: 'teacher' };
    window.__cfSer.C.joined = true;
    window.__cfSer.C.activeId = 'c_ser';
    window.__cfSer.C.sseConnected = true;
    window.__cfSer.C.sseEverConnected = true;
    window.__cfSer.C.room = {
      id: 'c_ser', title: 'Тест', subjectTitle: 'Предмет', teacherId: 'tch_1',
      mode: 'audio_lecture', status: 'live', createdAt: Date.now() - 2000, participantCount: 2,
      participants: [
        { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'std_1', fio: 'Студент', role: 'student', micOn: false, camOn: false, screenOn: false, handRaised: false, joinedAt: 2 }
      ]
    };
  `, sandbox);

  // 1. Concurrent incoming offer + scheduleNegotiation MUST serialize on sigChain (zero createOffer during SRD!)
  vm.runInContext(`
    const entry = window.__cfSer.ensurePeer('std_1');
    window.__cfSer.handleSignal({ from: 'std_1', type: 'offer', data: { type: 'offer', sdp: 'v=0\\r\\nremote' }, meta: { pcId: 'p1' } });
    window.__cfSer.scheduleNegotiation('std_1', entry, false);
  `, sandbox);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(overlapDetected, false, 'createOffer must never run concurrently while setRemoteDescription is in flight');
  assert.equal(lastPcCfg && lastPcCfg.iceCandidatePoolSize, 1, 'max-bundle PC should use iceCandidatePoolSize=1 to avoid STUN flood');

  // 2. InvalidAccessError on setLocalDescription self-heals by recreating the PC
  const pcsBeforeHeal = pcCreated;
  poisonedPc = vm.runInContext(`window.__cfSer.C.peers.get('std_1').pc`, sandbox);
  vm.runInContext(`(() => {
    const e = window.__cfSer.C.peers.get('std_1');
    e.pc.signalingState = 'stable';
    e.lastRecreateAt = 0;
    window.__cfSer.negotiatePeer('std_1', e, false);
  })()`, sandbox);
  await new Promise(r => setTimeout(r, 30));
  poisonedPc = null;
  assert.ok(pcCreated > pcsBeforeHeal, 'InvalidAccessError during setLocalDescription must recreate poisoned RTCPeerConnection');

  // 3. Audio-only peer with 300 kbps initial BWE must stay netTier=good (no false "Слабый сигнал")
  vm.runInContext(`(() => {
    const e = window.__cfSer.C.peers.get('std_1');
    e.pc.connectionState = 'connected';
    e.pc.iceConnectionState = 'connected';
    e.lastNetStatsAt = 0;
    window.__cfSer.pollPeerAudioStats(Date.now());
  })()`, sandbox);
  await new Promise(r => setTimeout(r, 20));
  vm.runInContext(`window.__cfSer.pollPeerAudioStats(Date.now() + 2500);`, sandbox);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(vm.runInContext('window.__cfSer.C.peers.get("std_1").netTier', sandbox), 'good', 'audio-only 300kbps BWE must not trigger false poor netTier');

  // 4. Open DataChannel counts as connected; peer stuck unconnected >=10s escalates to actionable problem pill
  const hDcOpen = vm.runInContext(`(() => {
    const e = window.__cfSer.C.peers.get('std_1');
    e.pc.connectionState = 'connecting';
    e.pc.iceConnectionState = 'checking';
    e.dc = { readyState: 'open', send() {}, close() {} };
    return window.__cfSer.getConnectionHealth();
  })()`, sandbox);
  assert.equal(hDcOpen.state, 'ok', 'open P2P DataChannel must count as connected');

  const hStuck = vm.runInContext(`(() => {
    const e = window.__cfSer.C.peers.get('std_1');
    e.dc = { readyState: 'connecting', send() {}, close() {} };
    e.createdAt = Date.now() - 12000;
    return window.__cfSer.getConnectionHealth();
  })()`, sandbox);
  assert.equal(hStuck.state, 'problem', 'peer stuck connecting for >=10s must escalate to problem state');
  assert.equal(hStuck.actionable, true, 'stuck connecting pill must become clickable to reconnect');

  // 5. Polite peer with 0 senders & 0 DC sends meta resync instead of empty 0-m-line offer
  sentSignals.length = 0;
  vm.runInContext(`(() => {
    M.user = { id: 'a_polite', fio: 'Студент', role: 'student' };
    window.__cfSer.C.peers.clear();
    window.__cfSer.C.room.participants = [
      { userId: 'a_polite', fio: 'Студент', role: 'student', micOn: false, camOn: false, screenOn: false, handRaised: false, joinedAt: 1 },
      { userId: 'z_host', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: false, screenOn: false, handRaised: false, joinedAt: 2 }
    ];
    const pe = window.__cfSer.ensurePeer('z_host');
    pe.pc._countOffer = true;
    pe.createdAt = Date.now() - 12000;
    window.__cfSer.checkStalledMedia(Date.now());
  })()`, sandbox);
  await new Promise(r => setTimeout(r, 25));
  assert.equal(politeOfferCalls, 0, 'polite peer with no media/DC must not send empty 0-m-line offer');
  assert.ok(sentSignals.some(s => s.to === 'z_host' && s.type === 'meta' && s.data && s.data.resync === true), 'polite peer with no media/DC must send resync meta to wake impolite initiator');

  // 6. refreshDevices() resolves within timeout even if enumerateDevices() hangs forever
  const t0 = Date.now();
  await vm.runInContext('window.__cfSer.refreshDevices()', sandbox);
  assert.ok(Date.now() - t0 < 2500, 'refreshDevices must time out cleanly when enumerateDevices hangs');

  vm.runInContext(`window.__cfSer.C.joined = false;`, sandbox);
});

test('conference preserves cross-browser SDP compatibility, keeps queued ICE across PC recreate, and prevents recreate death loops', async () => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  const elements = new Map();
  const makeEl = (tag, id) => {
    const cls = new Set();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      _id: id || '',
      get id() { return this._id; },
      set id(v) { if (this._id) elements.delete(this._id); this._id = v; if (v) elements.set(v, this); },
      innerHTML: '', textContent: '', value: '', title: '', hidden: false,
      dataset: {}, style: {}, children: [],
      classList: { add(...xs) { xs.forEach(x => cls.add(x)); }, remove(...xs) { xs.forEach(x => cls.delete(x)); }, toggle() {}, contains(x) { return cls.has(x); } },
      setAttribute() {}, remove() {}, focus() {}, play: async () => {}, pause() {},
      appendChild(ch) { if (ch) this.children.push(ch); return ch; },
      insertBefore(ch) { return this.appendChild(ch); },
      addEventListener() {}, querySelector: () => null, querySelectorAll: () => []
    };
    if (id) elements.set(id, el);
    return el;
  };
  const bodyEl = makeEl('body');
  makeEl('div', 'cfTopbar');
  makeEl('div', 'cfShell');

  const sentSignals = [];
  const createdPcs = [];
  let codecPrefsAutoCalls = 0;
  let rejectSrdWithCodecErr = false;

  class CrossBrowserPC {
    constructor(cfg) {
      this.cfg = cfg;
      this.id = createdPcs.length + 1;
      createdPcs.push(this);
      this.signalingState = 'stable';
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.localDescription = null;
      this.remoteDescription = null;
      this._senders = [];
      this.addedIce = [];
    }
    createDataChannel() { return { readyState: 'connecting', send() {}, close() {} }; }
    addTrack(track) {
      const s = { track, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {}, replaceTrack: async (t) => { s.track = t; } };
      this._senders.push(s);
      return s;
    }
    getSenders() { return this._senders; }
    getTransceivers() {
      return this._senders.map((s, i) => ({
        sender: s,
        mid: String(i),
        direction: 'sendrecv',
        currentDirection: 'sendrecv',
        setCodecPreferences() { codecPrefsAutoCalls += 1; }
      }));
    }
    getReceivers() { return []; }
    async setRemoteDescription(desc) {
      await new Promise(r => setTimeout(r, 15));
      if (rejectSrdWithCodecErr && desc && desc.type === 'offer') {
        const err = new Error("Failed to execute 'setRemoteDescription': Failed to parse codecs correctly.");
        err.name = 'OperationError';
        throw err;
      }
      this.remoteDescription = desc;
      this.signalingState = desc && desc.type === 'offer' ? 'have-remote-offer' : 'stable';
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n' }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n' }; }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      this.signalingState = desc && desc.type === 'offer' ? 'have-local-offer' : 'stable';
    }
    async addIceCandidate(c) { this.addedIce.push(c); }
    async getStats() { return new Map(); }
    close() { this.signalingState = 'closed'; }
  }

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    AbortController, TextDecoder, URL, URLSearchParams, Float32Array,
    MediaStream: class { constructor(t) { this._t = t || []; } getTracks() { return this._t; } getAudioTracks() { return this._t.filter(x => x.kind === 'audio'); } getVideoTracks() { return this._t.filter(x => x.kind === 'video'); } },
    RTCPeerConnection: CrossBrowserPC,
    RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264' }, { mimeType: 'video/VP8' }] }) },
    CSS: { escape: (s) => String(s) },
    fetch: async (url, opts) => {
      if (String(url).includes('/api/message/conf/signal')) sentSignals.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ ok: true }) };
    },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    sessionStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    navigator: { mediaDevices: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1', hostname: '127.0.0.1', pathname: '/ku-message/', href: 'http://127.0.0.1/ku-message/', hash: '#/conf/c_cb' },
    history: { replaceState() {} },
    document: {
      title: '', visibilityState: 'visible', activeElement: null,
      documentElement: { dataset: {}, lang: 'ru' },
      body: bodyEl, createElement: (tag) => makeEl(tag), getElementById: (id) => elements.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}
    },
    addEventListener() {}, removeEventListener() {}
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['public/i18n.js', 'ku-message/core.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }
  const confCode = fs.readFileSync(path.join(root, 'ku-message/conference.js'), 'utf8')
    .replace('window.KUConf = {', 'window.__cfCb = { C, ensurePeer, handleSignal, syncPeerTracks };\n  window.KUConf = {');
  vm.runInContext(confCode, sandbox, { filename: 'ku-message/conference.js' });

  vm.runInContext(`
    M.token = 'tok';
    M.user = { id: 'std_1', fio: 'Студент', role: 'student' };
    window.__cfCb.C.joined = true;
    window.__cfCb.C.activeId = 'c_cb';
    window.__cfCb.C.camOn = true;
    window.__cfCb.C.camStream = new MediaStream([{ id: 'v1', kind: 'video', readyState: 'live' }]);
    window.__cfCb.C.room = {
      id: 'c_cb', title: 'Кросс-браузер', subjectTitle: 'Предмет', teacherId: 'tch_1',
      mode: 'video', status: 'live', createdAt: Date.now() - 1000, participantCount: 2,
      participants: [
        { userId: 'tch_1', fio: 'Преподаватель', role: 'teacher', micOn: true, camOn: true, screenOn: false, handRaised: false, joinedAt: 1 },
        { userId: 'std_1', fio: 'Студент', role: 'student', micOn: false, camOn: true, screenOn: false, handRaised: false, joinedAt: 2 }
      ]
    };
  `, sandbox);

  // 1. ensurePeer uses balanced bundlePolicy and syncPeerTracks never forces setCodecPreferences
  vm.runInContext(`window.__cfCb.ensurePeer('tch_1');`, sandbox);
  assert.equal(createdPcs[0].cfg.bundlePolicy, 'balanced', 'RTCPeerConnection must use standard balanced bundlePolicy');
  assert.equal(codecPrefsAutoCalls, 0, 'syncPeerTracks must not force setCodecPreferences (prevents Firefox/Chromium PT 126 collision)');

  // 2. Queued ICE candidates arriving right after an offer with a new remote pcId must land on the recreated PC (not be dropped!)
  vm.runInContext(`(() => {
    const e = window.__cfCb.C.peers.get('tch_1');
    e.remotePcId = 'old-pc-1';
    window.__cfCb.handleSignal({ from: 'tch_1', type: 'offer', data: { type: 'offer', sdp: 'v=0\\r\\nnew-offer' }, meta: { pcId: 'new-pc-2' } });
    window.__cfCb.handleSignal({ from: 'tch_1', type: 'ice', data: { candidate: 'candidate:1 1 udp 1 192.168.1.2 5000 typ host' } });
  })()`, sandbox);
  await new Promise(r => setTimeout(r, 80));
  const newPc = vm.runInContext(`window.__cfCb.C.peers.get('tch_1').pc`, sandbox);
  assert.equal(createdPcs.length, 2, 'new remote pcId offer must recreate PC once');
  assert.equal(newPc.addedIce.length, 1, 'queued ICE candidate must be delivered to the newly recreated PC, never dropped');
  assert.ok(!sentSignals.some(s => s.type === 'answer' && String(s.data.sdp).includes('useinbandfec=1')), 'answer SDP must not be manually munged');

  // 3. Repeated bad offers must NOT trigger an infinite PC recreation loop (cooldown + connected guard)
  const countBeforeBad = createdPcs.length;
  rejectSrdWithCodecErr = true;
  vm.runInContext(`(() => {
    const e = window.__cfCb.C.peers.get('tch_1');
    e.pc.connectionState = 'connected';
    e.pc.iceConnectionState = 'connected';
    window.__cfCb.handleSignal({ from: 'tch_1', type: 'offer', data: { type: 'offer', sdp: 'v=0\\r\\nbad-offer-1' }, meta: { pcId: 'new-pc-2' } });
    window.__cfCb.handleSignal({ from: 'tch_1', type: 'offer', data: { type: 'offer', sdp: 'v=0\\r\\nbad-offer-2' }, meta: { pcId: 'new-pc-2' } });
  })()`, sandbox);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(createdPcs.length, countBeforeBad, 'rejected renegotiation offer on a connected PC must not tear down or loop-recreate the PC');

  vm.runInContext(`window.__cfCb.C.joined = false;`, sandbox);
});
