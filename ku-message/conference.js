'use strict';
/* KU Message — современные видео- и аудиоконференции в стиле Microsoft Teams + Telegram.
 * Архитектура WebRTC:
 * - Независимые треки audio + camera + screen (можно показывать экран И камеру ОДНОВРЕМЕННО!).
 * - Явная маркировка треков (meta.trackKinds в offer/answer) + fallback-ограничения getUserMedia/getDisplayMedia
 *   для стабильной совместимости в Chrome, Edge, Firefox, Safari, Linux/Windows/macOS.
 * - Бесшовное обновление DOM без пересоздания <video>/<audio> — видео и экран не мигают при чате/реакциях.
 * - Cinema Dark Stage в эфире, Teams-превью перед входом, выбор микрофона/камеры, закрепление участника,
 *   быстрые реакции (👍 👏 ❤️ 🔥 ❓), горячие клавиши (M/V/H) и плавающее PiP-окно при сворачивании.
 */
(function () {
  const CONF_MODES = {
    audio_lecture: { label: 'Аудиолекция', short: 'Аудиолекция', icon: 'headphones', desc: 'Микрофоны студентов выключены при входе; акцент на голосе и экране преподавателя.' },
    practice: { label: 'Практика / семинар', short: 'Практика', icon: 'users', desc: 'Свободное обсуждение голосом; камера и экран по желанию.' },
    video: { label: 'Видеоконференция', short: 'Видео', icon: 'video', desc: 'Видео и аудио; студенты сами решают, включать камеру или нет.' }
  };
  const REACTION_LIST = ['👍', '👏', '❤️', '🔥', '❓'];
  const PREFS_KEY = 'ku_conf_prefs_v1';
  const SCREEN_QUALITY_PRESETS = {
    max: { label: 'Максимум (до 4K, 60 fps)', maxWidth: 3840, maxHeight: 2160, idealWidth: 2560, idealHeight: 1440, idealFps: 30, maxFps: 60, bitrate: 6_500_000 },
    high: { label: 'Высокое (1080p, 30 fps)', maxWidth: 1920, maxHeight: 1080, idealWidth: 1920, idealHeight: 1080, idealFps: 30, maxFps: 30, bitrate: 4_500_000 },
    balanced: { label: 'Эконом (720p, 24 fps)', maxWidth: 1280, maxHeight: 720, idealWidth: 1280, idealHeight: 720, idealFps: 24, maxFps: 24, bitrate: 2_200_000 }
  };
  const DEFAULT_PREFS = {
    viewMode: 'gallery',    // 'gallery' | 'speaker'
    tileSize: 'normal',     // 'compact' | 'normal' | 'large'
    mirrorSelf: true,
    hideNoVideo: false,
    alwaysShowNames: true,
    screenQuality: 'high',  // 'max' | 'high' | 'balanced'
    screenHint: 'detail',   // 'detail' | 'motion'
    noiseSuppression: true,
    echoCancellation: true,
    handSound: true
  };

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return Object.assign({}, DEFAULT_PREFS);
      const p = JSON.parse(raw);
      return Object.assign({}, DEFAULT_PREFS, p && typeof p === 'object' ? p : {});
    } catch {
      return Object.assign({}, DEFAULT_PREFS);
    }
  }
  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(C.prefs)); } catch {}
  }

  const C = {
    prefs: loadPrefs(),
    list: { active: [], history: [] },
    viewedId: null,
    activeId: null,
    room: null,
    joined: false,
    joining: false,
    preMic: false,
    preCam: false,
    preCamStream: null,
    micOn: false,
    camOn: false,
    screenOn: false,
    handRaised: false,
    lastSpeakerId: '',
    audioStream: null,
    camStream: null,
    screenStream: null,
    selectedMicId: '',
    selectedCamId: '',
    devices: { mics: [], cams: [] },
    // peerId -> { pc, polite, makingOffer, ignoreOffer, iceQueue, audioSender, camSender, screenSender, remoteTrackKinds, remoteTracks }
    peers: new Map(),
    remoteAudio: new Map(),  // peerId -> MediaStream
    remoteCam: new Map(),    // peerId -> MediaStream
    remoteScreen: new Map(), // peerId -> MediaStream
    speaking: new Set(),
    analysers: new Map(),
    speakTimer: null,
    clockTimer: null,
    sseAbort: null,
    sseTimer: null,
    drawer: '',        // '' | 'people' | 'chat' | 'devices'
    popover: '',       // '' | 'react' | 'host'
    pinnedId: '',      // '' или userId (или 'screen:<uid>')
    stageFit: 'contain',
    expanded: false,
    ending: false,
    busyMic: false,
    busyCam: false,
    busyScreen: false,
    unreadChat: 0,
    shellMounted: false
  };

  function applyConfPrefs() {
    const shell = document.getElementById('cfShell');
    if (!shell) return;
    const pr = C.prefs || DEFAULT_PREFS;
    const appPrefs = typeof getPrefs === 'function' ? getPrefs() : null;
    shell.dataset.cfTileSize = pr.tileSize || 'normal';
    shell.dataset.cfRadius = (appPrefs && appPrefs.uiRadius) || 'rounded';
    shell.dataset.cfNames = pr.alwaysShowNames ? 'always' : 'hover';
  }

  function updatePref(patch, opts) {
    C.prefs = Object.assign({}, C.prefs, patch);
    savePrefs();
    applyConfPrefs();
    if (opts && opts.reapplyMedia) {
      for (const entry of C.peers.values()) {
        if (entry.screenSender) applyScreenSenderParams(entry.screenSender);
        if (entry.camSender) applyCamSenderParams(entry.camSender);
        if (entry.audioSender) applyAudioSenderParams(entry.audioSender);
        if (entry.pc && typeof entry.pc.getTransceivers === 'function') {
          for (const tx of entry.pc.getTransceivers()) applyLowLatencyReceiver(tx);
        }
      }
      const scrTr = liveTrack(C.screenStream, 'video');
      if (scrTr && 'contentHint' in scrTr) {
        try { scrTr.contentHint = C.prefs.screenHint || 'detail'; } catch {}
      }
    }
    if (C.joined && C.room) patchActiveRoom();
  }

  function playHandChime() {
    if (!C.prefs.handSound) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const now = ctx.currentTime;
      const playTone = (freq, start, dur) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.08, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + dur + 0.02);
      };
      playTone(659.25, now, 0.14);
      playTone(880, now + 0.12, 0.22);
      setTimeout(() => { try { ctx.close(); } catch {} }, 600);
    } catch {}
  }

  // Минимальная задержка стрима всегда включена автоматически (без лишних переключателей в UI)
  function applyLowLatencyReceiver(tx) {
    const receiver = tx && tx.receiver;
    if (!receiver) return;
    try { if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0; } catch {}
    try { if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0; } catch {}
  }

  function applyAudioSenderParams(sender) {
    if (!sender || typeof sender.getParameters !== 'function') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      params.encodings[0].maxBitrate = 96_000;
      sender.setParameters(params).catch(() => {});
    } catch {}
  }

  function applyCamSenderParams(sender) {
    if (!sender || typeof sender.getParameters !== 'function') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = 2_000_000;
      params.encodings[0].maxFramerate = 30;
      params.encodings[0].priority = 'medium';
      params.encodings[0].networkPriority = 'medium';
      params.degradationPreference = 'balanced';
      sender.setParameters(params).catch(() => {});
    } catch {}
  }

  function applyScreenSenderParams(sender) {
    if (!sender || typeof sender.getParameters !== 'function') return;
    const preset = SCREEN_QUALITY_PRESETS[C.prefs.screenQuality] || SCREEN_QUALITY_PRESETS.high;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      // НЕ снижаем разрешение при демонстрации экрана (чёткий текст/код без мыла!)
      params.encodings[0].scaleResolutionDownBy = 1.0;
      params.encodings[0].maxBitrate = preset.bitrate;
      params.encodings[0].maxFramerate = preset.maxFps;
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      params.degradationPreference = 'maintain-resolution';
      sender.setParameters(params).catch(() => {});
    } catch {}
  }

  function ensureAudioBin() {
    let bin = document.getElementById('cfAudioBin');
    if (!bin && document.body) {
      bin = document.createElement('div');
      bin.id = 'cfAudioBin';
      bin.hidden = true;
      document.body.appendChild(bin);
    }
    return bin;
  }
  function removeRemoteAudioEl(uid) {
    const bin = document.getElementById('cfAudioBin');
    if (!bin) return;
    const el = bin.querySelector(`audio[data-cf-aud="${CSS.escape(uid)}"]`);
    if (el) { try { el.srcObject = null; } catch {} el.remove(); }
  }
  function clearAudioBin() {
    const bin = document.getElementById('cfAudioBin');
    if (!bin) return;
    bin.querySelectorAll('audio').forEach(a => { try { a.srcObject = null; } catch {} });
    bin.remove();
  }

  const modeMeta = (m) => CONF_MODES[m] || CONF_MODES.audio_lecture;
  const basePath = () => window.KU_BASE_PATH || '';

  function fmtDur(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  }

  function isHost() {
    return Boolean(C.room && M && M.user && C.room.teacherId === M.user.id);
  }

  function canShareScreen() {
    if (!C.room || !M || !M.user) return false;
    if (isHost()) return true;
    const allowed = Array.isArray(C.room.screenAllowedIds) ? C.room.screenAllowedIds : [];
    return Boolean(C.room.allowStudentScreen || allowed.includes(M.user.id));
  }

  function liveTrack(stream, kind) {
    if (!stream) return null;
    const list = kind === 'audio' ? stream.getAudioTracks() : stream.getVideoTracks();
    return list.find(tr => tr.readyState === 'live') || null;
  }

  function stopStream(stream) {
    if (!stream) return;
    try { stream.getTracks().forEach(tr => tr.stop()); } catch {}
  }

  async function refreshDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      C.devices.mics = list.filter(d => d.kind === 'audioinput');
      C.devices.cams = list.filter(d => d.kind === 'videoinput');
    } catch {}
  }

  /* ============================== Захват медиа с надёжным fallback ============================== */
  async function acquireMic(forceDeviceId) {
    if (!forceDeviceId && liveTrack(C.audioStream, 'audio')) return true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
    const devId = forceDeviceId !== undefined ? forceDeviceId : C.selectedMicId;
    const audioBase = {
      echoCancellation: Boolean(C.prefs.echoCancellation),
      noiseSuppression: Boolean(C.prefs.noiseSuppression),
      autoGainControl: true,
      latency: 0.01
    };
    const attempts = [
      { audio: devId ? Object.assign({ deviceId: { exact: devId } }, audioBase) : audioBase, video: false },
      devId ? { audio: { deviceId: { ideal: devId }, echoCancellation: audioBase.echoCancellation, noiseSuppression: audioBase.noiseSuppression }, video: false } : { audio: true, video: false },
      { audio: true, video: false }
    ];
    for (const c of attempts) {
      try {
        const s = await navigator.mediaDevices.getUserMedia(c);
        const tr = liveTrack(s, 'audio');
        if (!tr) { stopStream(s); continue; }
        stopStream(C.audioStream);
        C.audioStream = s;
        C.selectedMicId = tr.getSettings?.().deviceId || C.selectedMicId;
        attachVoiceMonitor(M.user.id, s);
        refreshDevices();
        return true;
      } catch (e) {
        if (e && (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError')) return false;
      }
    }
    return false;
  }

  async function acquireCam(forceDeviceId) {
    if (!forceDeviceId && liveTrack(C.camStream, 'video')) return true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
    const devId = forceDeviceId !== undefined ? forceDeviceId : C.selectedCamId;
    const baseVid = devId ? { deviceId: { exact: devId } } : {};
    const attempts = [
      { video: Object.assign({ width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } }, baseVid), audio: false },
      { video: Object.assign({ width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 } }, devId ? { deviceId: { ideal: devId } } : {}), audio: false },
      { video: true, audio: false }
    ];
    for (const c of attempts) {
      try {
        const s = await navigator.mediaDevices.getUserMedia(c);
        const tr = liveTrack(s, 'video');
        if (!tr) { stopStream(s); continue; }
        try { if ('contentHint' in tr) tr.contentHint = 'motion'; } catch {}
        stopStream(C.camStream);
        C.camStream = s;
        C.selectedCamId = tr.getSettings?.().deviceId || C.selectedCamId;
        tr.onended = () => {
          if (C.camOn) {
            C.camOn = false;
            C.camStream = null;
            syncAllPeerTracks();
            syncMyState().catch(() => {});
          }
        };
        refreshDevices();
        return true;
      } catch (e) {
        if (e && (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError')) return false;
      }
    }
    return false;
  }

  async function acquireScreen() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return null;
    const preset = SCREEN_QUALITY_PRESETS[C.prefs.screenQuality] || SCREEN_QUALITY_PRESETS.high;
    const attempts = [
      {
        video: {
          width: { ideal: preset.idealWidth, max: preset.maxWidth },
          height: { ideal: preset.idealHeight, max: preset.maxHeight },
          frameRate: { ideal: preset.idealFps, max: preset.maxFps },
          cursor: 'always',
          resizeMode: 'none'
        },
        audio: false
      },
      {
        video: {
          width: { ideal: preset.idealWidth },
          height: { ideal: preset.idealHeight },
          frameRate: { ideal: preset.idealFps }
        },
        audio: false
      },
      { video: true, audio: false }
    ];
    for (const c of attempts) {
      try {
        const s = await navigator.mediaDevices.getDisplayMedia(c);
        const tr = liveTrack(s, 'video');
        if (!tr) { stopStream(s); continue; }
        try { if ('contentHint' in tr) tr.contentHint = C.prefs.screenHint || 'detail'; } catch {}
        return s;
      } catch (e) {
        if (e && (e.name === 'NotAllowedError' || e.name === 'AbortError' || e.name === 'PermissionDeniedError')) return null;
      }
    }
    return null;
  }

  /* ============================== Список конференций ============================== */
  async function refreshConfs() {
    if (!M || !M.token || (M.user && M.user.role === 'staff')) return;
    try {
      const d = await api('/message/conf/list');
      C.list = { active: d.active || [], history: d.history || [] };
      if (typeof paintRail === 'function') paintRail();
      if (M.tab === 'confs' && typeof paintList === 'function') paintList();
      updateMiniBar();
    } catch {}
  }

  function activeCount() {
    return C.list && Array.isArray(C.list.active) ? C.list.active.length : 0;
  }

  function liveForSpace(ch) {
    return (C.list.active || []).find(r => r.ch === ch && r.status === 'live') || null;
  }

  /* ============================== Левый список вкладки «Конференции» ============================== */
  function confsListHTML(q) {
    const active = (C.list.active || []).filter(r => q(r.title) || q(tv(r.subjectTitle)) || q(r.teacherFio));
    const hist = (C.list.history || []).filter(r => q(r.title) || q(tv(r.subjectTitle)) || q(r.teacherFio));
    const isTeacher = Boolean(M && M.user && M.user.role === 'teacher');
    const createBtn = isTeacher
      ? `<div class="cf-side-act"><button type="button" class="btn pri wide cf-create-btn" id="cfCreateSideBtn">${svg('video')}<span>${t('Новая конференция')}</span></button></div>`
      : '';

    const activeHTML = active.length
      ? `<div class="sep">${t('Идут сейчас')}</div>` + active.map(r => {
          const mm = modeMeta(r.mode);
          const on = C.viewedId === r.id || (C.joined && C.activeId === r.id);
          const sub = `<span class="cf-live-sub"><i class="cf-dot"></i>${esc(t(mm.short))} · ${esc(tv(r.subjectTitle))}</span>`;
          const badge = `<span class="cf-cnt-chip">${r.participantCount}</span>`;
          return rowHTML(`#/conf/${encodeURIComponent(r.id)}`, `<span class="sq cf-sq" style="--h:${hue(r.ch)}">${svg(mm.icon)}</span>`, r.title, sub, esc(timeOf(r.createdAt)), badge, on, r.participantCount > 0 && C.activeId !== r.id);
        }).join('')
      : `<div class="empty-s">${t(isTeacher
          ? 'Активных конференций нет. Создайте аудиолекцию, практику или видеовстречу.'
          : 'Сейчас нет активных конференций. Когда преподаватель начнёт лекцию или практику, она появится здесь.')}</div>`;

    const histHTML = hist.length
      ? `<div class="sep">${t('Завершённые')}</div>` + hist.map(r => {
          const mm = modeMeta(r.mode);
          const dur = r.endedAt && r.createdAt ? fmtDur(r.endedAt - r.createdAt) : '';
          return `<div class="row cf-hist-row" title="${esc(r.title)}">
            <span class="sq cf-sq done" style="--h:${hue(r.ch)}">${svg(mm.icon)}</span>
            <span class="row-t">
              <span class="row-1"><b>${esc(r.title)}</b><small>${esc(whenShort(r.endedAt || r.createdAt))}</small></span>
              <span class="row-2"><span class="row-s">${esc(tv(r.subjectTitle))}${dur ? ' · ' + esc(dur) : ''}</span><small class="muted">${esc(String(r.peakParticipants || 0))} ${t('уч.')}</small></span>
            </span>
          </div>`;
        }).join('')
      : '';

    return createBtn + activeHTML + histHTML;
  }

  function bindConfsList(box) {
    const btn = box.querySelector('#cfCreateSideBtn');
    if (btn) btn.onclick = () => openCreateConfDlg();
  }

  /* ============================== Диалог создания конференции (преподаватель) ============================== */
  function openCreateConfDlg(defaultCh) {
    const spaces = (M && M.list && M.list.spaces) || [];
    if (!spaces.length) {
      toast(t('Сначала за вами должен быть закреплён предмет и группа'), true);
      return;
    }
    const selCh = defaultCh && spaces.some(s => s.id === defaultCh) ? defaultCh : spaces[0].id;
    let mode = 'audio_lecture';

    modal(t('Новая конференция'), `
      <label class="lbl" for="cfSubj">${t('Предмет и группы')}</label>
      <select class="inp" id="cfSubj">
        ${spaces.map(s => `<option value="${esc(s.id)}" ${s.id === selCh ? 'selected' : ''}>${esc(tv(s.title))} (${esc(s.groups.join(', '))})</option>`).join('')}
      </select>

      <span class="lbl">${t('Формат занятия')}</span>
      <div class="cf-mode-grid" id="cfModeGrid" role="radiogroup">
        ${Object.entries(CONF_MODES).map(([k, m]) => `
          <button type="button" class="cf-mode-card ${k === mode ? 'on' : ''}" data-mode="${k}" role="radio" aria-checked="${k === mode}">
            <span class="cf-mode-ic">${svg(m.icon)}</span>
            <b>${esc(t(m.label))}</b>
            <small>${esc(t(m.desc))}</small>
          </button>
        `).join('')}
      </div>

      <label class="lbl" for="cfTitle">${t('Название (необязательно)')}</label>
      <input class="inp" id="cfTitle" maxlength="140" placeholder="${t('Например: Лекция 5 — Алгоритмы и структуры данных')}">

      <label class="cf-check">
        <input type="checkbox" id="cfAllowScreen">
        <span>
          <b>${t('Разрешить студентам демонстрацию экрана')}</b>
          <small>${t('Можно изменить или выдать экран конкретному студенту прямо во время занятия.')}</small>
        </span>
      </label>

      <div class="cf-note-box">
        ${svg('info')}
        <span>${t('Камеры студентов необязательны — каждый сам решает, включать ли камеру и микрофон. Студенты предмета сразу получат уведомление.')}</span>
      </div>

      <button type="button" class="btn pri wide" id="cfGoCreate">${svg('video')}<span>${t('Создать и войти')}</span></button>
    `, (box, close) => {
      box.querySelectorAll('[data-mode]').forEach(btn => {
        btn.onclick = () => {
          mode = btn.dataset.mode;
          box.querySelectorAll('[data-mode]').forEach(b => {
            const on = b.dataset.mode === mode;
            b.classList.toggle('on', on);
            b.setAttribute('aria-checked', String(on));
          });
        };
      });
      box.querySelector('#cfGoCreate').onclick = async () => {
        const goBtn = box.querySelector('#cfGoCreate');
        goBtn.disabled = true;
        try {
          const ch = box.querySelector('#cfSubj').value;
          const title = box.querySelector('#cfTitle').value.trim();
          const allowStudentScreen = box.querySelector('#cfAllowScreen').checked;
          const res = await api('/message/conf/create', {
            method: 'POST',
            body: { ch, mode, title, allowStudentScreen }
          });
          close();
          await refreshConfs();
          C.preMic = true;
          C.preCam = mode === 'video';
          await joinConference(res.room.id);
          location.hash = '#/conf/' + encodeURIComponent(res.room.id);
        } catch (e) {
          toast(e.message, true);
          goBtn.disabled = false;
        }
      };
    });
  }

  /* ============================== Экран предпросмотра (Teams-лобби) ============================== */
  async function openConference(confId) {
    if (C.joining && C.viewedId === confId) return;
    C.viewedId = confId;
    stopStream(C.preCamStream);
    C.preCamStream = null;

    if (C.joined && C.activeId === confId && C.room) {
      C.shellMounted = false;
      mountActiveShell();
      patchActiveRoom();
      updateMiniBar();
      return;
    }

    const main = document.getElementById('main');
    if (main) {
      main.innerHTML = `<div class="pane"><header class="pane-h"><a class="ib only-m" href="#/">${svg('back')}</a><div class="pane-t"><b>${t('Подключение к конференции…')}</b></div></header><div class="pane-b"><div class="skel big"></div></div></div>`;
    }

    await Promise.all([refreshConfs(), refreshDevices()]);
    const found = (C.list.active || []).find(r => r.id === confId);
    if (!found) {
      if (main) {
        main.innerHTML = `<div class="pane">
          <header class="pane-h"><a class="ib only-m" href="#/">${svg('back')}</a><div class="pane-t"><b>${t('Конференция')}</b></div></header>
          <div class="pane-b"><div class="empty">${svg('videoOff')}<b>${t('Конференция завершена или недоступна')}</b><span>${t('Выберите активную конференцию в списке слева.')}</span></div></div>
        </div>`;
      }
      return;
    }

    const host = found.teacherId === M.user.id;
    C.preMic = host || found.mode !== 'audio_lecture';
    C.preCam = false;
    renderPreJoin(found);
  }

  function renderPreJoin(room) {
    const main = document.getElementById('main');
    if (!main) return;
    const mm = modeMeta(room.mode);
    const u = M.user;
    const people = room.participants || [];

    main.innerHTML = `<div class="pane cf-pane">
      <header class="pane-h">
        <a class="ib only-m" href="#/">${svg('back')}</a>
        <span class="sq cf-sq" style="--h:${hue(room.ch)}">${svg(mm.icon)}</span>
        <div class="pane-t">
          <b>${esc(room.title)}</b>
          <small>${esc(tv(room.subjectTitle))} · ${esc(room.teacherFio)}</small>
        </div>
        <span class="cf-live-pill"><i class="cf-dot"></i>${t('В эфире')} · ${room.participantCount}</span>
      </header>

      <div class="pane-b wall cf-lobby-wrap">
        <div class="cf-lobby-card">
          <div class="cf-lobby-stage">
            <div class="cf-pre-preview" id="cfPrePreview">
              <video id="cfPreVideo" autoplay playsinline muted hidden></video>
              <div class="cf-pre-ava" id="cfPreAva">
                <span class="ava xxl" style="--h:${hue(u.id)}">${initials(u.fio)}</span>
                <b>${esc(u.fio)}</b>
                <small id="cfPreCamNote">${t('Камера выключена — можно войти без неё')}</small>
              </div>
              <div class="cf-pre-overlay-bar">
                <button type="button" class="cf-round-ctl ${C.preMic ? 'on' : 'off'}" id="cfPreMicBtn" title="${t('Микрофон')}">
                  ${svg(C.preMic ? 'mic' : 'micOff')}
                  <span>${t(C.preMic ? 'Микрофон вкл' : 'Без звука')}</span>
                </button>
                <button type="button" class="cf-round-ctl ${C.preCam ? 'on' : ''}" id="cfPreCamBtn" title="${t('Камера (необязательно)')}">
                  ${svg(C.preCam ? 'video' : 'videoOff')}
                  <span>${t(C.preCam ? 'Камера вкл' : 'Камера выкл')}</span>
                </button>
              </div>
            </div>
          </div>

          <div class="cf-lobby-side">
            <span class="cf-mode-badge">${svg(mm.icon)} ${esc(t(mm.label))}</span>
            <h2>${esc(room.title)}</h2>
            <div class="cf-lobby-meta">
              <div><small>${t('Предмет')}</small><b>${esc(tv(room.subjectTitle))}</b></div>
              <div><small>${t('Преподаватель')}</small><b>${esc(room.teacherFio)}</b></div>
              <div><small>${t('Группы')}</small><b>${esc(room.groups.join(', ') || '—')}</b></div>
            </div>

            ${people.length ? `
              <div class="cf-lobby-who">
                <div class="cf-ava-stack">
                  ${people.slice(0, 5).map(p => `<span class="ava sm" style="--h:${hue(p.userId)}" title="${esc(p.fio)}">${initials(p.fio)}</span>`).join('')}
                </div>
                <span>${t('Уже в эфире:')} <b>${people.length}</b></span>
              </div>
            ` : `<div class="cf-lobby-who muted sm">${t('Вы будете первым участником в этой комнате.')}</div>`}

            ${(C.devices.mics.length > 1 || C.devices.cams.length > 1) ? `
              <div class="cf-lobby-devs">
                ${C.devices.mics.length > 1 ? `
                  <label class="lbl" for="cfPreMicSel">${t('Микрофон')}</label>
                  <select class="inp sm" id="cfPreMicSel">
                    ${C.devices.mics.map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === C.selectedMicId ? 'selected' : ''}>${esc(d.label || (t('Микрофон') + ' ' + (i + 1)))}</option>`).join('')}
                  </select>
                ` : ''}
                ${C.devices.cams.length > 1 ? `
                  <label class="lbl" for="cfPreCamSel">${t('Камера')}</label>
                  <select class="inp sm" id="cfPreCamSel">
                    ${C.devices.cams.map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === C.selectedCamId ? 'selected' : ''}>${esc(d.label || (t('Камера') + ' ' + (i + 1)))}</option>`).join('')}
                  </select>
                ` : ''}
              </div>
            ` : ''}

            <button type="button" class="btn pri wide cf-join-btn" id="cfJoinNowBtn">
              ${svg('video')}<span>${t('Присоединиться')}</span>
            </button>
            <p class="cf-pre-hint">${t('Камера и микрофон не обязательны — их можно включить или выключить прямо во время эфира (M / V).')}</p>
          </div>
        </div>
      </div>
    </div>`;

    const micBtn = main.querySelector('#cfPreMicBtn');
    const camBtn = main.querySelector('#cfPreCamBtn');
    const preVid = main.querySelector('#cfPreVideo');
    const preAva = main.querySelector('#cfPreAva');
    const micSel = main.querySelector('#cfPreMicSel');
    const camSel = main.querySelector('#cfPreCamSel');

    if (micSel) micSel.onchange = () => { C.selectedMicId = micSel.value; };
    if (camSel) camSel.onchange = async () => {
      C.selectedCamId = camSel.value;
      if (C.preCam) await startPreviewCam();
    };

    const syncPreButtons = () => {
      micBtn.className = 'cf-round-ctl ' + (C.preMic ? 'on' : 'off');
      micBtn.innerHTML = `${svg(C.preMic ? 'mic' : 'micOff')}<span>${t(C.preMic ? 'Микрофон вкл' : 'Без звука')}</span>`;
      camBtn.className = 'cf-round-ctl ' + (C.preCam ? 'on' : '');
      camBtn.innerHTML = `${svg(C.preCam ? 'video' : 'videoOff')}<span>${t(C.preCam ? 'Камера вкл' : 'Камера выкл')}</span>`;
    };

    async function startPreviewCam() {
      stopStream(C.preCamStream);
      C.preCamStream = null;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        toast(t('Камера недоступна в этом браузере (требуется HTTPS)'), true);
        C.preCam = false;
        return;
      }
      try {
        const c = C.selectedCamId
          ? { video: { deviceId: { ideal: C.selectedCamId }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }
          : { video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false };
        C.preCamStream = await navigator.mediaDevices.getUserMedia(c).catch(() => navigator.mediaDevices.getUserMedia({ video: true, audio: false }));
        C.preCam = true;
        preVid.srcObject = C.preCamStream;
        preVid.hidden = false;
        preAva.hidden = true;
        preVid.play().catch(() => {});
      } catch {
        toast(t('Не удалось включить камеру — можно войти без неё'), true);
        C.preCam = false;
        preVid.hidden = true;
        preAva.hidden = false;
      }
      syncPreButtons();
    }

    micBtn.onclick = () => { C.preMic = !C.preMic; syncPreButtons(); };
    camBtn.onclick = async () => {
      if (!C.preCam) {
        await startPreviewCam();
      } else {
        stopStream(C.preCamStream);
        C.preCamStream = null;
        C.preCam = false;
        preVid.srcObject = null;
        preVid.hidden = true;
        preAva.hidden = false;
        syncPreButtons();
      }
    };

    main.querySelector('#cfJoinNowBtn').onclick = () => joinConference(room.id);
  }

  /* ============================== Подключение к эфиру ============================== */
  async function joinConference(confId) {
    if (C.joining) return;
    if (C.joined && C.activeId && C.activeId !== confId) {
      await leaveConference(true);
    }
    C.joining = true;
    C.viewedId = confId;
    try {
      if (C.preCam && C.preCamStream && liveTrack(C.preCamStream, 'video')) {
        C.camStream = C.preCamStream;
        C.preCamStream = null;
        C.camOn = true;
      } else if (C.preCam) {
        C.camOn = await acquireCam();
        if (!C.camOn) toast(t('Камера не найдена — вы вошли без видео'));
      } else {
        stopStream(C.preCamStream);
        C.preCamStream = null;
        C.camOn = false;
      }

      if (C.preMic) {
        const okMic = await acquireMic();
        C.micOn = okMic;
        if (!okMic) toast(t('Микрофон недоступен — режим прослушивания'));
      } else {
        C.micOn = false;
      }

      C.screenOn = false;
      C.handRaised = false;
      C.drawer = '';
      C.popover = '';
      C.pinnedId = '';
      C.unreadChat = 0;

      const res = await api('/message/conf/join', {
        method: 'POST',
        body: { confId, micOn: C.micOn, camOn: C.camOn }
      });
      C.room = res.room;
      C.activeId = confId;
      C.viewedId = confId;
      C.joined = true;
      C.shellMounted = false;

      connectEvents(confId);
      startTimers();
      mountActiveShell();
      patchActiveRoom();
      updateMiniBar();
      refreshConfs();
      refreshDevices();
    } catch (e) {
      toast(e.message, true);
      stopLocalMedia();
      C.joined = false;
      C.activeId = null;
    } finally {
      C.joining = false;
    }
  }

  function stopLocalMedia() {
    stopStream(C.preCamStream); C.preCamStream = null;
    stopStream(C.audioStream); C.audioStream = null;
    stopStream(C.camStream); C.camStream = null;
    stopStream(C.screenStream); C.screenStream = null;
    C.micOn = false;
    C.camOn = false;
    C.screenOn = false;
  }

  async function leaveConference(silent, skipServerLeave) {
    const prevId = C.activeId;
    C.joined = false;
    C.activeId = null;
    C.viewedId = null;
    C.room = null;
    C.shellMounted = false;
    C.expanded = false;
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    C.handRaised = false;
    C.popover = '';
    C.pinnedId = '';
    if (C.sseAbort) { try { C.sseAbort.abort(); } catch {} C.sseAbort = null; }
    if (C.sseTimer) { clearTimeout(C.sseTimer); C.sseTimer = null; }
    stopTimers();
    stopLocalMedia();

    for (const [uid] of C.peers) closePeer(uid);
    C.peers.clear();
    C.remoteAudio.clear();
    C.remoteCam.clear();
    C.remoteScreen.clear();
    clearAudioBin();
    clearAllAnalysers();
    C.speaking.clear();

    if (!skipServerLeave && prevId && M && M.token) {
      try {
        await fetch(basePath() + '/api/message/conf/leave', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + M.token },
          body: JSON.stringify({ confId: prevId }),
          keepalive: true
        });
      } catch {}
    }

    updateMiniBar();
    if (!silent) {
      await refreshConfs();
      if (typeof refreshList === 'function') refreshList();
      if (/^#\/conf\//.test(location.hash)) {
        location.hash = '#/';
      } else if (typeof paintWelcome === 'function' && M.tab === 'confs') {
        paintWelcome();
      }
    }
  }

  function showConfConfirm(title, text, btnLabel, onConfirm) {
    const host = document.getElementById('cfShell');
    if (!host) {
      confirmDlg(title, text, onConfirm, btnLabel);
      return;
    }
    const old = host.querySelector('.cf-confirm-ov');
    if (old) old.remove();
    const ov = document.createElement('div');
    ov.className = 'cf-confirm-ov';
    ov.innerHTML = `<div class="cf-confirm-card" role="alertdialog" aria-modal="true">
      <b>${esc(title)}</b>
      <p>${esc(text)}</p>
      <div class="cf-confirm-acts">
        <button type="button" class="btn" id="cfConfirmCancel">${t('Отмена')}</button>
        <button type="button" class="btn danger cf-confirm-go" id="cfConfirmOk">${esc(btnLabel)}</button>
      </div>
    </div>`;
    const close = () => ov.remove();
    ov.onclick = (e) => { if (e.target === ov) close(); };
    ov.querySelector('#cfConfirmCancel').onclick = close;
    ov.querySelector('#cfConfirmOk').onclick = () => { close(); return onConfirm(); };
    host.appendChild(ov);
  }

  async function endConferenceForAll() {
    if (!C.room || !isHost() || C.ending) return;
    const id = C.room.id;
    showConfConfirm(
      t('Завершить конференцию для всех?'),
      t('Все участники будут отключены, а конференция перейдёт в список завершённых.'),
      t('Завершить для всех'),
      async () => {
        if (C.ending) return;
        C.ending = true;
        try {
          if (C.sseAbort) { try { C.sseAbort.abort(); } catch {} C.sseAbort = null; }
          await api('/message/conf/end', { method: 'POST', body: { confId: id } });
          C.list.active = (C.list.active || []).filter(r => r.id !== id);
          toast(t('Конференция завершена'));
          await leaveConference(false, true);
        } catch (e) {
          toast(e.message, true);
        } finally {
          C.ending = false;
        }
      }
    );
  }

  /* ============================== SSE-поток событий ============================== */
  function connectEvents(confId) {
    if (C.sseAbort) { try { C.sseAbort.abort(); } catch {} }
    if (C.sseTimer) { clearTimeout(C.sseTimer); C.sseTimer = null; }
    const ctrl = new AbortController();
    C.sseAbort = ctrl;

    const url = basePath() + '/api/message/conf/events?id=' + encodeURIComponent(confId);
    fetch(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + M.token, Accept: 'text/event-stream' },
      cache: 'no-store',
      signal: ctrl.signal
    }).then(async (res) => {
      if (!res.ok || !res.body) throw new Error('SSE ' + res.status);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          parseSseChunk(chunk);
        }
      }
      if (C.joined && C.activeId === confId) scheduleSseReconnect(confId);
    }).catch(() => {
      if (C.joined && C.activeId === confId && !ctrl.signal.aborted) scheduleSseReconnect(confId);
    });
  }

  function scheduleSseReconnect(confId) {
    if (C.sseTimer) clearTimeout(C.sseTimer);
    C.sseTimer = setTimeout(() => {
      if (C.joined && C.activeId === confId) connectEvents(confId);
    }, 2500);
  }

  function parseSseChunk(chunk) {
    let evName = 'message';
    const dataLines = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) evName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let data;
    try { data = JSON.parse(dataLines.join('\n')); } catch { return; }
    onSseEvent(evName, data);
  }

  function upsertParticipant(peer) {
    if (!C.room || !peer || !peer.userId) return;
    const list = C.room.participants || (C.room.participants = []);
    const i = list.findIndex(x => x.userId === peer.userId);
    if (i >= 0) list[i] = peer;
    else list.push(peer);
    C.room.participantCount = list.length;
    C.room.screenSharerId = list.find(p => p.screenOn)?.userId || '';
  }

  function onSseEvent(ev, d) {
    if (!C.joined || !C.room) return;
    if (ev === 'connected' && d.room) {
      C.room = d.room;
      for (const p of C.room.participants || []) {
        if (p.userId === M.user.id) continue;
        const existing = C.peers.get(p.userId);
        if (existing && (existing.pc.signalingState === 'closed' || existing.pc.connectionState === 'failed')) {
          closePeer(p.userId);
        }
        const entry = ensurePeer(p.userId);
        if (entry) routePeerRemoteTracks(p.userId, entry);
      }
      patchActiveRoom();
      updateMiniBar();
      return;
    }
    if (ev === 'peer_joined' && d.peer) {
      upsertParticipant(d.peer);
      if (d.peer.userId !== M.user.id) ensurePeer(d.peer.userId);
      patchActiveRoom();
      updateMiniBar();
      return;
    }
    if (ev === 'peer_left' && d.userId) {
      closePeer(d.userId);
      C.remoteAudio.delete(d.userId);
      removeRemoteAudioEl(d.userId);
      C.remoteCam.delete(d.userId);
      C.remoteScreen.delete(d.userId);
      removeAnalyser(d.userId);
      C.speaking.delete(d.userId);
      if (C.pinnedId === d.userId || C.pinnedId === 'screen:' + d.userId) C.pinnedId = '';
      C.room.participants = (C.room.participants || []).filter(p => p.userId !== d.userId);
      C.room.participantCount = C.room.participants.length;
      C.room.screenSharerId = C.room.participants.find(p => p.screenOn)?.userId || '';
      patchActiveRoom();
      updateMiniBar();
      return;
    }
    if (ev === 'peer_state' && d.peer) {
      const prev = (C.room.participants || []).find(p => p.userId === d.peer.userId);
      const justRaisedHand = Boolean(d.peer.handRaised && (!prev || !prev.handRaised) && d.peer.userId !== M.user.id);
      upsertParticipant(d.peer);
      if (justRaisedHand) {
        playHandChime();
        if (isHost()) {
          const grp = d.peer.group ? ` (${d.peer.group})` : '';
          toast(`✋ ${d.peer.fio}${grp} — ${t('поднял(а) руку')}`);
        }
      }
      if (d.peer.userId !== M.user.id) {
        const entry = ensurePeer(d.peer.userId);
        if (entry) routePeerRemoteTracks(d.peer.userId, entry);
      }
      patchActiveRoom();
      updateMiniBar();
      return;
    }
    if (ev === 'force_lower_hand') {
      if (C.handRaised) {
        C.handRaised = false;
        const me = (C.room.participants || []).find(p => p.userId === M.user.id);
        if (me) { me.handRaised = false; me.handRaisedAt = 0; }
        toast(t('Преподаватель опустил вашу руку'));
        patchActiveRoom();
      }
      return;
    }
    if (ev === 'conf_update') {
      C.room.allowStudentScreen = Boolean(d.allowStudentScreen);
      C.room.screenAllowedIds = Array.isArray(d.screenAllowedIds) ? d.screenAllowedIds : [];
      C.room.canShareScreen = canShareScreen();
      patchActiveRoom();
      return;
    }
    if (ev === 'force_mute') {
      if (C.micOn) {
        setMic(false, true);
        toast(t('Преподаватель выключил ваш микрофон'));
      }
      return;
    }
    if (ev === 'force_stop_screen') {
      if (C.screenOn) {
        stopScreenShare(true);
        toast(t('Демонстрация экрана остановлена'));
      }
      return;
    }
    if (ev === 'conf_chat' && d.message) {
      C.room.messages = C.room.messages || [];
      if (!C.room.messages.some(m => m.id === d.message.id)) {
        C.room.messages.push(d.message);
        if (C.drawer !== 'chat' && d.message.from !== M.user.id) C.unreadChat += 1;
      }
      patchHeaderAndDock();
      if (C.drawer === 'chat') patchDrawer();
      return;
    }
    if (ev === 'conf_reaction' && d.emoji) {
      spawnReaction(d.emoji, d.fio || '');
      return;
    }
    if (ev === 'conf_ended') {
      toast(t('Преподаватель завершил конференцию'));
      leaveConference(false);
      return;
    }
    if (ev === 'signal') {
      handleSignal(d);
    }
  }

  /* ============================== WebRTC Multi-Track (одновременная камера + экран!) ============================== */
  function buildTrackMeta(entry) {
    const trackKinds = {};
    const streamKinds = {};
    const midKinds = {};
    const camTr = C.camOn ? liveTrack(C.camStream, 'video') : null;
    const scrTr = C.screenOn ? liveTrack(C.screenStream, 'video') : null;
    if (camTr) trackKinds[camTr.id] = 'cam';
    if (scrTr) trackKinds[scrTr.id] = 'screen';
    if (C.camOn && C.camStream && C.camStream.id) streamKinds[C.camStream.id] = 'cam';
    if (C.screenOn && C.screenStream && C.screenStream.id) streamKinds[C.screenStream.id] = 'screen';
    if (entry && entry.pc && typeof entry.pc.getTransceivers === 'function') {
      for (const tx of entry.pc.getTransceivers()) {
        if (!tx || tx.mid == null || !tx.sender) continue;
        if (entry.camSender && tx.sender === entry.camSender && camTr) midKinds[String(tx.mid)] = 'cam';
        else if (entry.screenSender && tx.sender === entry.screenSender && scrTr) midKinds[String(tx.mid)] = 'screen';
      }
    }
    return { trackKinds, streamKinds, midKinds };
  }

  function sendSignal(to, type, data, meta) {
    if (!C.joined || !C.activeId) return;
    const body = { confId: C.activeId, to, type, data };
    if (meta) body.meta = meta;
    api('/message/conf/signal', { method: 'POST', body }).catch(() => {});
  }

  async function negotiatePeer(peerId, entry, forceIceRestart) {
    const pc = entry && entry.pc;
    if (!pc || pc.signalingState === 'closed') return;
    if (entry.makingOffer || pc.signalingState !== 'stable') {
      entry.pendingNegotiation = true;
      return;
    }
    try {
      entry.makingOffer = true;
      entry.pendingNegotiation = false;
      entry.negotiatedVersion = entry.trackVersion || 0;
      if (forceIceRestart && typeof pc.createOffer === 'function') {
        const offer = await pc.createOffer({ iceRestart: true });
        await pc.setLocalDescription(offer);
      } else {
        try {
          await pc.setLocalDescription();
        } catch {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
        }
      }
      if (pc.localDescription) {
        sendSignal(peerId, 'offer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type }, buildTrackMeta(entry));
      }
    } catch (err) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[KUConf] WebRTC negotiate error:', err && err.message || err);
      }
    } finally {
      entry.makingOffer = false;
      if (pc.signalingState === 'stable' && (entry.pendingNegotiation || (entry.trackVersion || 0) !== (entry.negotiatedVersion || 0))) {
        entry.pendingNegotiation = false;
        negotiatePeer(peerId, entry);
      }
    }
  }

  function hasUnnegotiatedLocalSender(entry) {
    const pc = entry && entry.pc;
    if (!pc || pc.signalingState !== 'stable' || typeof pc.getTransceivers !== 'function') return false;
    const senders = [entry.audioSender, entry.camSender, entry.screenSender].filter(s => s && s.track && s.track.readyState === 'live');
    if (!senders.length) return false;
    const txs = pc.getTransceivers();
    for (const s of senders) {
      const tx = txs.find(t => t && t.sender === s);
      if (!tx) continue;
      if (tx.mid == null) return true;
      if (tx.currentDirection !== 'sendonly' && tx.currentDirection !== 'sendrecv') return true;
    }
    return false;
  }

  function syncPeerTracks(entry, peerId) {
    const pc = entry.pc;
    if (!pc || pc.signalingState === 'closed') return;

    const wantAudio = C.micOn ? liveTrack(C.audioStream, 'audio') : null;
    const wantCam = C.camOn ? liveTrack(C.camStream, 'video') : null;
    const wantScreen = C.screenOn ? liveTrack(C.screenStream, 'video') : null;
    let metaChanged = false;
    let structureChanged = false;

    // Аудио: используем replaceTrack(null) при выключении, чтобы не пересогласовывать SDP на каждый Mute/Unmute
    if (wantAudio) {
      if (entry.audioSender) {
        if (entry.audioSender.track !== wantAudio) entry.audioSender.replaceTrack(wantAudio).catch(() => {});
      } else {
        entry.audioSender = pc.addTrack(wantAudio, C.audioStream);
        structureChanged = true;
      }
      applyAudioSenderParams(entry.audioSender);
    } else if (entry.audioSender) {
      if (entry.audioSender.track) entry.audioSender.replaceTrack(null).catch(() => {});
    }

    // Камера (отдельный поток и отдельный sender!)
    if (wantCam) {
      if (entry.camSender) {
        if (entry.camSender.track !== wantCam) {
          entry.camSender.replaceTrack(wantCam).catch(() => {});
          metaChanged = true;
        }
      } else {
        entry.camSender = pc.addTrack(wantCam, C.camStream);
        structureChanged = true;
      }
      applyCamSenderParams(entry.camSender);
    } else if (entry.camSender) {
      try { pc.removeTrack(entry.camSender); } catch {}
      entry.camSender = null;
      structureChanged = true;
    }

    // Демонстрация экрана (НЕЗАВИСИМЫЙ sender — без потери разрешения и с высоким битрейтом!)
    if (wantScreen) {
      if (entry.screenSender) {
        if (entry.screenSender.track !== wantScreen) {
          entry.screenSender.replaceTrack(wantScreen).catch(() => {});
          metaChanged = true;
        }
      } else {
        entry.screenSender = pc.addTrack(wantScreen, C.screenStream);
        structureChanged = true;
      }
      applyScreenSenderParams(entry.screenSender);
    } else if (entry.screenSender) {
      try { pc.removeTrack(entry.screenSender); } catch {}
      entry.screenSender = null;
      structureChanged = true;
    }

    if (metaChanged && peerId && pc.signalingState === 'stable') {
      sendSignal(peerId, 'meta', { ok: true }, buildTrackMeta(entry));
    }
    if (structureChanged) {
      entry.trackVersion = (entry.trackVersion || 0) + 1;
      if (peerId) {
        if (pc.signalingState === 'stable' && !entry.makingOffer) {
          negotiatePeer(peerId, entry);
        } else {
          entry.pendingNegotiation = true;
        }
      }
    }
  }

  function syncAllPeerTracks() {
    for (const [peerId, entry] of C.peers.entries()) syncPeerTracks(entry, peerId);
  }

  function routePeerRemoteTracks(peerId, entry) {
    const peerInfo = C.room && (C.room.participants || []).find(p => p.userId === peerId);
    const pc = entry && entry.pc;
    const isStable = !pc || pc.signalingState === 'stable';
    const liveAudioTracks = [];
    const liveVideoItems = [];
    const inactiveMids = new Set();
    const candidates = new Map();

    // 1. Собираем актуальные входящие треки из pc.getTransceivers() (единый источник истины).
    // ВАЖНО: проверяем currentDirection ТОЛЬКО в состоянии 'stable'!
    // Во время pc.ontrack (внутри setRemoteDescription(offer), ДО setLocalDescription(answer))
    // currentDirection старого transceiver'а ещё равен 'sendonly' — отсекать его нельзя!
    if (pc && typeof pc.getTransceivers === 'function') {
      for (const tx of pc.getTransceivers()) {
        if (!tx) continue;
        applyLowLatencyReceiver(tx);
        if (tx.mid == null) continue;
        const mid = String(tx.mid);
        if (isStable && (tx.currentDirection === 'inactive' || tx.currentDirection === 'sendonly')) {
          inactiveMids.add(mid);
          continue;
        }
        const tr = tx.receiver && tx.receiver.track;
        if (tr && tr.readyState === 'live') {
          const saved = entry.remoteTracks.get('mid:' + mid) || entry.remoteTracks.get(tr.id);
          candidates.set('mid:' + mid, { track: tr, mid, streamId: saved ? saved.streamId : '' });
        }
      }
    }

    // 2. Дополняем треками из ontrack (никогда не удаляем из entry.remoteTracks по временному currentDirection)
    for (const [k, item] of [...entry.remoteTracks.entries()]) {
      const tr = item && item.track;
      if (!tr || tr.readyState !== 'live') {
        entry.remoteTracks.delete(k);
        continue;
      }
      if (item.mid && inactiveMids.has(String(item.mid))) continue;
      const key = item.mid ? 'mid:' + String(item.mid) : tr.id;
      if (!candidates.has(key)) candidates.set(key, item);
    }

    for (const item of candidates.values()) {
      const tr = item && item.track;
      if (!tr || tr.readyState !== 'live') continue;
      if (tr.kind === 'audio') liveAudioTracks.push(tr);
      else if (tr.kind === 'video') liveVideoItems.push(item);
    }

    // Аудиопоток
    if (liveAudioTracks.length) {
      let aStream = C.remoteAudio.get(peerId);
      if (!aStream) { aStream = new MediaStream(); C.remoteAudio.set(peerId, aStream); }
      const latest = liveAudioTracks.find(t => !t.muted) || liveAudioTracks[liveAudioTracks.length - 1];
      aStream.getTracks().filter(t => t.id !== latest.id).forEach(t => aStream.removeTrack(t));
      if (!aStream.getTracks().some(t => t.id === latest.id)) aStream.addTrack(latest);
      attachVoiceMonitor(peerId, aStream);
    } else {
      C.remoteAudio.delete(peerId);
      removeRemoteAudioEl(peerId);
      removeAnalyser(peerId);
    }

    // Разделяем видео-треки на «Камера» и «Экран» строго по mid -> streamId -> trackId -> fallback
    // Активные (не muted) треки всегда имеют приоритет над затухшими.
    liveVideoItems.sort((a, b) => Number(Boolean(a.track.muted)) - Number(Boolean(b.track.muted)));
    let camTrack = null;
    let scrTrack = null;
    const unknown = [];
    for (const item of liveVideoItems) {
      const tr = item.track;
      const role = (item.mid && entry.remoteMidKinds[String(item.mid)])
        || (item.streamId && entry.remoteStreamKinds[item.streamId])
        || entry.remoteTrackKinds[tr.id];
      if (role === 'screen') { if (!scrTrack || (scrTrack.muted && !tr.muted)) scrTrack = tr; }
      else if (role === 'cam') { if (!camTrack || (camTrack.muted && !tr.muted)) camTrack = tr; }
      else unknown.push(tr);
    }
    for (const tr of unknown) {
      if (peerInfo && peerInfo.screenOn && !scrTrack && !peerInfo.camOn) scrTrack = tr;
      else if (peerInfo && peerInfo.camOn && !camTrack) camTrack = tr;
      else if (peerInfo && peerInfo.screenOn && !scrTrack) scrTrack = tr;
      else if (!camTrack) camTrack = tr;
      else if (!scrTrack) scrTrack = tr;
    }

    if (camTrack && (!peerInfo || peerInfo.camOn)) {
      let cStream = C.remoteCam.get(peerId);
      if (!cStream) { cStream = new MediaStream(); C.remoteCam.set(peerId, cStream); }
      cStream.getTracks().filter(t => t.id !== camTrack.id).forEach(t => cStream.removeTrack(t));
      if (!cStream.getTracks().some(t => t.id === camTrack.id)) cStream.addTrack(camTrack);
    } else {
      C.remoteCam.delete(peerId);
    }

    if (scrTrack && (!peerInfo || peerInfo.screenOn)) {
      let sStream = C.remoteScreen.get(peerId);
      if (!sStream) { sStream = new MediaStream(); C.remoteScreen.set(peerId, sStream); }
      sStream.getTracks().filter(t => t.id !== scrTrack.id).forEach(t => sStream.removeTrack(t));
      if (!sStream.getTracks().some(t => t.id === scrTrack.id)) sStream.addTrack(scrTrack);
    } else {
      C.remoteScreen.delete(peerId);
    }

    syncMediaElements();
    updateMiniBar();
  }

  function ensurePeer(peerId) {
    if (!C.joined || !peerId || peerId === M.user.id) return null;
    if (C.peers.has(peerId)) return C.peers.get(peerId);
    if (typeof RTCPeerConnection !== 'function') return null;

    const polite = String(M.user.id) < String(peerId);
    const pc = new RTCPeerConnection({
      iceServers: (C.room && C.room.iceServers) || [],
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
      iceCandidatePoolSize: 4
    });
    const entry = {
      pc,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      pendingNegotiation: false,
      trackVersion: 0,
      negotiatedVersion: 0,
      sigChain: Promise.resolve(),
      disconnectTimer: null,
      iceQueue: [],
      audioSender: null,
      camSender: null,
      screenSender: null,
      remoteTrackKinds: {},
      remoteStreamKinds: {},
      remoteMidKinds: {},
      remoteTracks: new Map()
    };
    C.peers.set(peerId, entry);

    // Если нет локальных треков, инициатор добавляет dataChannel — гарантирует ICE-связь заранее!
    if (!polite) {
      try { pc.createDataChannel('keepalive'); } catch {}
    }

    syncPeerTracks(entry, peerId);

    pc.onicecandidate = (e) => {
      if (e.candidate) sendSignal(peerId, 'ice', e.candidate.toJSON ? e.candidate.toJSON() : e.candidate);
    };

    pc.onnegotiationneeded = () => {
      if (entry.makingOffer && (entry.trackVersion || 0) === (entry.negotiatedVersion || 0)) return;
      negotiatePeer(peerId, entry);
    };

    pc.onsignalingstatechange = () => {
      if (pc.signalingState === 'stable') {
        routePeerRemoteTracks(peerId, entry);
        if ((entry.pendingNegotiation || (entry.trackVersion || 0) !== (entry.negotiatedVersion || 0) || hasUnnegotiatedLocalSender(entry)) && !entry.makingOffer) {
          entry.pendingNegotiation = false;
          negotiatePeer(peerId, entry);
        }
      }
    };

    pc.ontrack = (e) => {
      if (e.transceiver) applyLowLatencyReceiver(e.transceiver);
      const tr = e.track;
      const mid = e.transceiver && e.transceiver.mid != null ? String(e.transceiver.mid) : '';
      const streamId = (e.streams && e.streams[0] && e.streams[0].id) || '';
      const key = mid ? 'mid:' + mid : tr.id;
      entry.remoteTracks.set(key, { track: tr, mid, streamId });
      tr.onended = () => {
        if (entry.remoteTracks.get(key)?.track === tr) entry.remoteTracks.delete(key);
        routePeerRemoteTracks(peerId, entry);
      };
      tr.onunmute = () => routePeerRemoteTracks(peerId, entry);
      tr.onmute = () => routePeerRemoteTracks(peerId, entry);
      routePeerRemoteTracks(peerId, entry);
    };

    const scheduleIceRecovery = () => {
      if (entry.disconnectTimer) clearTimeout(entry.disconnectTimer);
      entry.disconnectTimer = setTimeout(() => {
        if (!C.joined || C.peers.get(peerId) !== entry) return;
        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
          try { if (typeof pc.restartIce === 'function') pc.restartIce(); } catch {}
          negotiatePeer(peerId, entry);
        }
      }, 4500);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = null; }
        routePeerRemoteTracks(peerId, entry);
      } else if (pc.connectionState === 'failed') {
        try { if (typeof pc.restartIce === 'function') pc.restartIce(); } catch {}
        negotiatePeer(peerId, entry);
      } else if (pc.connectionState === 'disconnected') {
        scheduleIceRecovery();
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') {
        try { if (typeof pc.restartIce === 'function') pc.restartIce(); } catch {}
        negotiatePeer(peerId, entry);
      } else if (pc.iceConnectionState === 'disconnected') {
        scheduleIceRecovery();
      } else if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = null; }
        routePeerRemoteTracks(peerId, entry);
      }
    };

    return entry;
  }

  function handleSignal(sig) {
    if (!sig || !sig.from || !sig.type) return Promise.resolve();
    const entry = ensurePeer(sig.from);
    if (!entry) return Promise.resolve();

    // Последовательно обрабатываем все сигналы каждого пира, чтобы offer/answer/ice никогда не конфликтовали!
    entry.sigChain = entry.sigChain.then(() => processSignal(sig, entry)).catch(() => {});
    return entry.sigChain;
  }

  async function processSignal(sig, entry) {
    if (!C.joined || C.peers.get(sig.from) !== entry) return;
    const { pc, polite } = entry;
    if (!pc || pc.signalingState === 'closed') return;

    if (sig.meta && typeof sig.meta === 'object') {
      if (sig.meta.trackKinds && typeof sig.meta.trackKinds === 'object') {
        Object.assign(entry.remoteTrackKinds, sig.meta.trackKinds);
      }
      if (sig.meta.streamKinds && typeof sig.meta.streamKinds === 'object') {
        Object.assign(entry.remoteStreamKinds, sig.meta.streamKinds);
      }
      if (sig.meta.midKinds && typeof sig.meta.midKinds === 'object') {
        entry.remoteMidKinds = Object.assign({}, sig.meta.midKinds);
      }
    }

    if (sig.type === 'meta') {
      routePeerRemoteTracks(sig.from, entry);
      return;
    }

    try {
      if (sig.type === 'offer' || sig.type === 'answer') {
        const desc = { type: sig.data.type || sig.type, sdp: sig.data.sdp };
        const offerCollision = desc.type === 'offer' && (entry.makingOffer || pc.signalingState !== 'stable');
        entry.ignoreOffer = !polite && offerCollision;
        if (entry.ignoreOffer) return;

        // Если вежливый пир откатил свой offer (glare) — после ответа обязательно пересогласуем свои треки!
        if (polite && offerCollision) entry.pendingNegotiation = true;

        await pc.setRemoteDescription(desc);
        if (desc.type === 'offer') {
          syncPeerTracks(entry);
          try {
            await pc.setLocalDescription();
          } catch {
            const ans = await pc.createAnswer();
            await pc.setLocalDescription(ans);
          }
          if (pc.localDescription) {
            sendSignal(sig.from, 'answer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type }, buildTrackMeta(entry));
          }
        }
        while (entry.iceQueue.length) {
          const cand = entry.iceQueue.shift();
          try { await pc.addIceCandidate(cand); } catch {}
        }
        routePeerRemoteTracks(sig.from, entry);
        if (pc.signalingState === 'stable' && (entry.pendingNegotiation || (entry.trackVersion || 0) !== (entry.negotiatedVersion || 0) || hasUnnegotiatedLocalSender(entry)) && !entry.makingOffer) {
          entry.pendingNegotiation = false;
          negotiatePeer(sig.from, entry);
        }
      } else if (sig.type === 'ice') {
        if (!pc.remoteDescription) {
          entry.iceQueue.push(sig.data);
        } else {
          try { await pc.addIceCandidate(sig.data); } catch (e) { if (!entry.ignoreOffer) throw e; }
        }
      }
    } catch (err) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[KUConf] WebRTC signal error:', sig.type, err && err.message || err);
      }
    }
  }

  function closePeer(peerId) {
    const entry = C.peers.get(peerId);
    if (!entry) return;
    if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = null; }
    try { entry.pc.close(); } catch {}
    C.peers.delete(peerId);
  }

  /* ============================== Управление микрофоном, камерой, экраном, рукой, реакциями ============================== */
  async function syncMyState() {
    if (!C.joined || !C.activeId) return;
    const res = await api('/message/conf/state', {
      method: 'POST',
      body: {
        confId: C.activeId,
        micOn: C.micOn,
        camOn: C.camOn,
        screenOn: C.screenOn,
        handRaised: C.handRaised
      }
    });
    if (res && res.self) upsertParticipant(res.self);
    patchActiveRoom();
    updateMiniBar();
  }

  async function setMic(on, fromServer) {
    if (C.busyMic && !fromServer) return;
    C.busyMic = true;
    try {
      if (on) {
        const okMic = await acquireMic();
        if (!okMic) {
          toast(t('Нет доступа к микрофону. Разрешите микрофон в браузере.'), true);
          return;
        }
        C.audioStream.getAudioTracks().forEach(tr => { tr.enabled = true; });
        C.micOn = true;
      } else {
        if (C.audioStream) C.audioStream.getAudioTracks().forEach(tr => { tr.enabled = false; });
        C.micOn = false;
        C.speaking.delete(M.user.id);
      }
      if (!fromServer) {
        try { await syncMyState(); } catch (e) { toast(e.message, true); }
      } else {
        patchActiveRoom();
        updateMiniBar();
      }
      syncAllPeerTracks();
    } finally {
      C.busyMic = false;
    }
  }

  async function toggleCamera() {
    if (C.busyCam) return;
    C.busyCam = true;
    try {
      if (!C.camOn) {
        const okCam = await acquireCam();
        if (!okCam) {
          toast(t('Не удалось включить камеру. Можно продолжать без видео.'), true);
          return;
        }
        C.camOn = true;
      } else {
        stopStream(C.camStream);
        C.camStream = null;
        C.camOn = false;
      }
      // Сначала сообщаем серверу новое состояние camOn, чтобы собеседник уже знал о включённой камере при приходе WebRTC offer
      try { await syncMyState(); } catch (e) { toast(e.message, true); }
      syncAllPeerTracks();
    } finally {
      C.busyCam = false;
    }
  }

  async function toggleScreenShare() {
    if (C.busyScreen) return;
    if (C.screenOn) {
      await stopScreenShare(false);
      return;
    }
    if (!canShareScreen()) {
      toast(t('Преподаватель пока не разрешил демонстрацию экрана для студентов'), true);
      return;
    }
    C.busyScreen = true;
    try {
      const stream = await acquireScreen();
      if (!stream) {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
          toast(t('Демонстрация экрана не поддерживается в этом браузере (требуется HTTPS)'), true);
        }
        return;
      }
      const vTrack = liveTrack(stream, 'video');
      if (!vTrack) { stopStream(stream); return; }
      C.screenStream = stream;
      C.screenOn = true;
      vTrack.onended = () => {
        if (C.screenOn) stopScreenShare(false);
      };
      try {
        await syncMyState();
        syncAllPeerTracks();
        toast(t('Демонстрация экрана запущена (камера продолжает работать отдельно)'));
      } catch (e) {
        toast(e.message, true);
        await stopScreenShare(true);
      }
    } finally {
      C.busyScreen = false;
    }
  }

  async function stopScreenShare(fromServer) {
    stopStream(C.screenStream);
    C.screenStream = null;
    C.screenOn = false;
    syncAllPeerTracks();
    if (!fromServer) {
      try { await syncMyState(); } catch {}
    } else {
      patchActiveRoom();
      updateMiniBar();
    }
  }

  async function toggleHand() {
    C.handRaised = !C.handRaised;
    try { await syncMyState(); } catch (e) { toast(e.message, true); }
  }

  async function sendReaction(emoji) {
    C.popover = '';
    patchHeaderAndDock();
    if (!C.joined || !C.activeId) return;
    try {
      await api('/message/conf/react', { method: 'POST', body: { confId: C.activeId, emoji } });
    } catch {}
  }

  function spawnReaction(emoji, fio) {
    const layer = document.getElementById('cfReactLayer');
    if (!layer) return;
    const item = document.createElement('div');
    item.className = 'cf-float-react';
    item.style.left = (18 + Math.random() * 64) + '%';
    item.innerHTML = `<span class="cf-fr-e">${esc(emoji)}</span>${fio ? `<span class="cf-fr-n">${esc(fio.split(/\s+/)[0])}</span>` : ''}`;
    layer.appendChild(item);
    setTimeout(() => item.remove(), 2600);
  }

  async function moderate(action, extra) {
    if (!C.joined || !C.activeId || !isHost()) return;
    try {
      const res = await api('/message/conf/moderate', {
        method: 'POST',
        body: Object.assign({ confId: C.activeId, action }, extra || {})
      });
      if (res && res.room) {
        C.room.allowStudentScreen = res.room.allowStudentScreen;
        C.room.screenAllowedIds = res.room.screenAllowedIds;
        C.room.canShareScreen = canShareScreen();
      }
      if (action === 'allow_student_screen') toast(t(extra.on ? 'Студентам разрешена демонстрация экрана' : 'Демонстрация экрана для студентов отключена'));
      else if (action === 'grant_screen') toast(t('Студенту разрешена демонстрация экрана'));
      else if (action === 'revoke_screen') toast(t('Доступ к экрану отозван'));
      else if (action === 'mute_all') toast(t('Микрофоны всех студентов выключены'));
      else if (action === 'mute_user') toast(t('Микрофон участника выключен'));
      else if (action === 'lower_hand') toast(t('Рука участника опущена'));
      else if (action === 'lower_all_hands') toast(t('Все поднятые руки опущены'));
      patchActiveRoom();
    } catch (e) {
      toast(e.message, true);
    }
  }

  /* ============================== Индикация активной речи ============================== */
  function attachVoiceMonitor(uid, stream) {
    removeAnalyser(uid);
    if (!stream || !stream.getAudioTracks().length) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      C.analysers.set(uid, { ctx, src, analyser, data: new Uint8Array(analyser.frequencyBinCount) });
    } catch {}
  }

  function removeAnalyser(uid) {
    const a = C.analysers.get(uid);
    if (!a) return;
    try { a.src.disconnect(); } catch {}
    try { a.ctx.close(); } catch {}
    C.analysers.delete(uid);
  }

  function clearAllAnalysers() {
    for (const uid of [...C.analysers.keys()]) removeAnalyser(uid);
  }

  function startTimers() {
    stopTimers();
    C.speakTimer = setInterval(() => {
      if (!C.joined || !M || !M.user) return;
      let changed = false;
      for (const [uid, a] of C.analysers) {
        if (uid === M.user.id && !C.micOn) {
          if (C.speaking.delete(uid)) changed = true;
          continue;
        }
        try {
          a.analyser.getByteFrequencyData(a.data);
          let sum = 0;
          for (let i = 0; i < a.data.length; i++) sum += a.data[i];
          const nowTalking = (sum / a.data.length) > 15;
          if (nowTalking && !C.speaking.has(uid)) {
            C.speaking.add(uid);
            if (uid !== M.user.id) C.lastSpeakerId = uid;
            changed = true;
          } else if (!nowTalking && C.speaking.has(uid)) {
            C.speaking.delete(uid);
            changed = true;
          }
        } catch {}
      }
      if (changed) {
        document.querySelectorAll('[data-cf-tile]').forEach(el => {
          el.classList.toggle('speaking', C.speaking.has(el.dataset.cfTile));
        });
        if (C.prefs.viewMode === 'speaker' && !C.pinnedId && !(C.room && C.room.participants.some(p => p.screenOn))) {
          patchStageAndGrid();
          syncMediaElements();
        }
      }
    }, 220);

    C.clockTimer = setInterval(() => {
      const el = document.getElementById('cfClock');
      if (el && C.room && C.room.createdAt) el.textContent = fmtDur(Date.now() - C.room.createdAt);
    }, 1000);
  }

  function stopTimers() {
    if (C.speakTimer) { clearInterval(C.speakTimer); C.speakTimer = null; }
    if (C.clockTimer) { clearInterval(C.clockTimer); C.clockTimer = null; }
  }

  /* ============================== Очередь поднятых рук (как в Zoom) ============================== */
  function raisedHandsQueue() {
    const list = (C.room && C.room.participants) ? C.room.participants : [];
    return list
      .filter(p => p.handRaised)
      .slice()
      .sort((a, b) => (a.handRaisedAt || a.joinedAt || 0) - (b.handRaisedAt || b.joinedAt || 0));
  }

  /* ============================== Бесшовная отрисовка активного эфира (Zoom-style) ============================== */
  function sortedParticipants() {
    const list = (C.room && C.room.participants) ? C.room.participants.slice() : [];
    const hostId = C.room ? C.room.teacherId : '';
    const meId = M && M.user ? M.user.id : '';
    return list.sort((a, b) => {
      if (a.screenOn !== b.screenOn) return a.screenOn ? -1 : 1;
      // Поднятые руки всегда выходят в самое начало (в точном порядке очереди, как в Zoom!)
      if (a.handRaised !== b.handRaised) return a.handRaised ? -1 : 1;
      if (a.handRaised && b.handRaised) {
        const diff = (a.handRaisedAt || a.joinedAt || 0) - (b.handRaisedAt || b.joinedAt || 0);
        if (diff !== 0) return diff;
      }
      if (a.userId === hostId) return -1;
      if (b.userId === hostId) return 1;
      if (a.userId === meId) return -1;
      if (b.userId === meId) return 1;
      return a.joinedAt - b.joinedAt;
    });
  }

  function mountActiveShell() {
    const main = document.getElementById('main');
    if (!main || !C.room) return;
    if (C.shellMounted && document.getElementById('cfShell')) return;

    main.innerHTML = `<div class="pane cf-room" id="cfShell">
      <header class="cf-topbar" id="cfTopbar"></header>
      <div class="cf-workspace" id="cfWorkspace">
        <div class="cf-stage-area" id="cfStageArea">
          <div class="cf-hand-banner" id="cfHandBanner" hidden></div>
          <div class="cf-react-layer" id="cfReactLayer" aria-hidden="true"></div>
          <div class="cf-stage-body" id="cfStageBody">
            <section class="cf-stage" id="cfStage" hidden>
              <div class="cf-stage-bar">
                <span class="cf-stage-badge" id="cfStageBadge"></span>
                <div class="cf-stage-acts">
                  <button type="button" class="cf-glass-ib" id="cfStageFitBtn" title="${t('Масштаб экрана')}">${svg('grid')}</button>
                  <button type="button" class="cf-glass-ib" id="cfStageUnpinBtn" title="${t('Открепить')}" hidden>${svg('x')}</button>
                  <button type="button" class="cf-glass-ib" id="cfStageFsBtn" title="${t('На весь экран')}">${svg('expand')}</button>
                </div>
              </div>
              <video id="cfStageVideo" class="cf-stage-video" autoplay playsinline muted hidden></video>
              <div class="cf-stage-ph" id="cfStagePh" hidden></div>
            </section>
            <div class="cf-grid" id="cfGrid"></div>
          </div>
        </div>
        <div class="cf-drawer-host" id="cfDrawerHost"></div>
      </div>
      <footer class="cf-dock-wrap">
        <div class="cf-popover-host" id="cfPopoverHost"></div>
        <div class="cf-dock" id="cfDock"></div>
      </footer>
    </div>`;

    C.shellMounted = true;
    applyExpandedState();
    applyConfPrefs();

    const fsBtn = document.getElementById('cfStageFsBtn');
    if (fsBtn) {
      fsBtn.onclick = () => {
        const st = document.getElementById('cfStage');
        if (!st) return;
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        else if (st.requestFullscreen) st.requestFullscreen().catch(() => {});
      };
    }
    const fitBtn = document.getElementById('cfStageFitBtn');
    if (fitBtn) {
      fitBtn.onclick = () => {
        C.stageFit = C.stageFit === 'contain' ? 'cover' : 'contain';
        const v = document.getElementById('cfStageVideo');
        if (v) v.style.objectFit = C.stageFit;
      };
    }
    const unpinBtn = document.getElementById('cfStageUnpinBtn');
    if (unpinBtn) {
      unpinBtn.onclick = () => { C.pinnedId = ''; patchStageAndGrid(); syncMediaElements(); };
    }
  }

  function patchActiveRoom() {
    if (!C.joined || !C.room) return;
    if (C.viewedId !== C.activeId || !/^#\/conf\//.test(location.hash)) return;
    if (!document.getElementById('cfShell')) {
      C.shellMounted = false;
      mountActiveShell();
    }
    patchHeaderAndDock();
    patchStageAndGrid();
    patchDrawer();
    syncMediaElements();
  }

  function applyExpandedState() {
    const shell = document.getElementById('cfShell');
    if (shell) shell.classList.toggle('cf-expanded', Boolean(C.expanded));
  }

  function toggleFullConference(forceOn) {
    const next = typeof forceOn === 'boolean' ? forceOn : !C.expanded;
    C.expanded = next;
    applyExpandedState();
    const shell = document.getElementById('cfShell');
    if (next) {
      if (shell && shell.requestFullscreen && !document.fullscreenElement) {
        shell.requestFullscreen().catch(() => {});
      }
    } else if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    patchHeaderAndDock();
  }

  function patchHeaderAndDock() {
    const r = C.room;
    if (!r) return;
    applyConfPrefs();
    const mm = modeMeta(r.mode);
    const host = isHost();
    const allowScr = canShareScreen();
    const people = r.participants || [];
    const handsCount = people.filter(p => p.handRaised).length;
    const isSpeaker = C.prefs.viewMode === 'speaker';
    const qPreset = SCREEN_QUALITY_PRESETS[C.prefs.screenQuality] || SCREEN_QUALITY_PRESETS.high;

    // Верхняя панель в едином стиле KU Message + понятные кнопки вида и полного экрана
    const topbar = document.getElementById('cfTopbar');
    if (topbar) {
      topbar.innerHTML = `
        <div class="cf-tb-l">
          <a class="cf-tb-back only-m" href="#/" title="${t('Назад')}">${svg('back')}</a>
          <span class="cf-live-dot-wrap" title="${t('Идёт эфир')}"><i class="cf-dot"></i></span>
          <div class="cf-tb-title">
            <b>${esc(r.title)}</b>
            <small>${esc(tv(r.subjectTitle))} · ${esc(t(mm.short))} · <span id="cfClock">${fmtDur(Date.now() - r.createdAt)}</span></small>
          </div>
        </div>
        <div class="cf-tb-r">
          ${handsCount ? `
            <button type="button" class="cf-tb-btn cf-tb-hand-alert" id="cfBtnHandsTop" title="${t('Показать очередь поднятых рук')}">
              <span>✋ ${handsCount}</span>
            </button>
          ` : ''}
          <div class="cf-view-sw" role="group" aria-label="${t('Вид конференции')}">
            <button type="button" class="cf-vs-btn ${!isSpeaker ? 'on' : ''}" id="cfViewGallery" title="${t('Все участники сеткой')}">
              ${svg('grid')}<span>${t('Сетка')}</span>
            </button>
            <button type="button" class="cf-vs-btn ${isSpeaker ? 'on' : ''}" id="cfViewSpeaker" title="${t('Крупно активный докладчик')}">
              ${svg('user')}<span>${t('Докладчик')}</span>
            </button>
          </div>
          <button type="button" class="cf-tb-btn ${C.expanded ? 'on' : ''}" id="cfBtnExpand" title="${t(C.expanded ? 'Вернуть обычный размер (F)' : 'Развернуть на весь экран (F)')}">
            ${svg(C.expanded ? 'minimize' : 'expand')}<span>${t(C.expanded ? 'Свернуть' : 'Во весь экран')}</span>
          </button>
        </div>
      `;
      const topHands = topbar.querySelector('#cfBtnHandsTop');
      if (topHands) topHands.onclick = () => { C.drawer = 'people'; patchHeaderAndDock(); patchDrawer(); };
      topbar.querySelector('#cfViewGallery').onclick = () => updatePref({ viewMode: 'gallery' });
      topbar.querySelector('#cfViewSpeaker').onclick = () => updatePref({ viewMode: 'speaker' });
      topbar.querySelector('#cfBtnExpand').onclick = () => toggleFullConference();
    }

    // Нижняя панель управления в стиле Zoom (понятные названия и цвета в едином стиле KU Message)
    const dock = document.getElementById('cfDock');
    if (dock) {
      dock.innerHTML = `
        <div class="cf-dock-group cf-dock-left">
          <button type="button" class="cf-d-btn ${C.micOn ? 'on' : 'muted'}" id="cfMicBtn" title="${t(C.micOn ? 'Выключить микрофон (M)' : 'Включить микрофон (M)')}">
            <span class="cf-d-ic">${svg(C.micOn ? 'mic' : 'micOff')}</span>
            <span class="cf-d-lbl">${t('Микрофон')}</span>
          </button>

          <button type="button" class="cf-d-btn ${C.camOn ? 'on' : 'off-cam'}" id="cfCamBtn" title="${t(C.camOn ? 'Выключить камеру (V)' : 'Включить камеру (V)')}">
            <span class="cf-d-ic">${svg(C.camOn ? 'video' : 'videoOff')}</span>
            <span class="cf-d-lbl">${t('Камера')}</span>
          </button>
        </div>

        <div class="cf-dock-group cf-dock-center">
          <button type="button" class="cf-d-btn ${C.drawer === 'people' ? 'active-tab' : ''}" id="cfBtnPeople" title="${t('Список участников')}">
            <span class="cf-d-ic">
              ${svg('users')}
              <em class="cf-d-cnt">${people.length}</em>
              ${handsCount ? `<em class="cf-d-hand-dot" title="${t('Поднятые руки')}">✋${handsCount}</em>` : ''}
            </span>
            <span class="cf-d-lbl">${t('Участники')}</span>
          </button>

          <button type="button" class="cf-d-btn ${C.drawer === 'chat' ? 'active-tab' : ''}" id="cfBtnChat" title="${t('Чат конференции')}">
            <span class="cf-d-ic">
              ${svg('chat')}
              ${C.unreadChat ? `<em class="cf-d-badge">${C.unreadChat}</em>` : ''}
            </span>
            <span class="cf-d-lbl">${t('Чат')}</span>
          </button>

          <button type="button" class="cf-d-btn cf-d-share ${C.screenOn ? 'sharing' : ''} ${!allowScr ? 'locked' : ''}" id="cfScreenBtn" title="${t(C.screenOn ? 'Остановить демонстрацию экрана' : allowScr ? 'Показать свой экран' : 'Преподаватель может выдать право на экран')} (${esc(qPreset.maxWidth === 3840 ? '4K' : qPreset.maxWidth === 1920 ? '1080p' : '720p')})">
            <span class="cf-d-ic">${svg(C.screenOn ? 'screenOff' : 'screen')}</span>
            <span class="cf-d-lbl">${t(C.screenOn ? 'Стоп экран' : 'Экран')}</span>
          </button>

          <button type="button" class="cf-d-btn ${C.handRaised ? 'hand' : ''}" id="cfHandBtn" title="${t(C.handRaised ? 'Опустить руку (H)' : 'Поднять руку (H)')}">
            <span class="cf-d-ic">${svg('hand')}</span>
            <span class="cf-d-lbl">${t(C.handRaised ? 'Опустить' : 'Рука')}</span>
          </button>

          <button type="button" class="cf-d-btn ${C.popover === 'react' ? 'active-tab' : ''}" id="cfReactBtn" title="${t('Отправить реакцию')}">
            <span class="cf-d-ic">${svg('smile')}</span>
            <span class="cf-d-lbl">${t('Реакции')}</span>
          </button>

          ${host ? `
            <button type="button" class="cf-d-btn ${C.popover === 'host' || r.allowStudentScreen ? 'active-tab' : ''}" id="cfHostScreenPerm" title="${t('Управление конференцией и правами студентов')}">
              <span class="cf-d-ic">${svg('shield')}</span>
              <span class="cf-d-lbl">${t('Управление')}</span>
            </button>
          ` : ''}

          <button type="button" class="cf-d-btn ${C.drawer === 'devices' ? 'active-tab' : ''}" id="cfBtnDevices" title="${t('Настройки устройств, экрана и оформления')}">
            <span class="cf-d-ic">${svg('sliders')}</span>
            <span class="cf-d-lbl">${t('Настройки')}</span>
          </button>
        </div>

        <div class="cf-dock-group cf-dock-right">
          ${host ? `
            <button type="button" class="cf-zoom-end" id="cfEndAllBtn" title="${t('Завершить конференцию для всех')}">
              ${t('Завершить')}
            </button>
            <button type="button" class="cf-zoom-leave-sub" id="cfLeaveBtn" title="${t('Выйти из конференции, не завершая её')}">
              ${svg('phoneOff')}
            </button>
          ` : `
            <button type="button" class="cf-zoom-end" id="cfLeaveBtn" title="${t('Выйти из конференции')}">
              ${t('Выйти')}
            </button>
          `}
        </div>
      `;
      dock.querySelector('#cfMicBtn').onclick = () => setMic(!C.micOn, false);
      dock.querySelector('#cfCamBtn').onclick = () => toggleCamera();
      dock.querySelector('#cfBtnPeople').onclick = () => { C.drawer = C.drawer === 'people' ? '' : 'people'; patchHeaderAndDock(); patchDrawer(); };
      dock.querySelector('#cfBtnChat').onclick = () => { C.drawer = C.drawer === 'chat' ? '' : 'chat'; if (C.drawer === 'chat') C.unreadChat = 0; patchHeaderAndDock(); patchDrawer(); };
      dock.querySelector('#cfScreenBtn').onclick = () => toggleScreenShare();
      dock.querySelector('#cfHandBtn').onclick = () => toggleHand();
      dock.querySelector('#cfReactBtn').onclick = () => { C.popover = C.popover === 'react' ? '' : 'react'; patchHeaderAndDock(); };
      dock.querySelector('#cfBtnDevices').onclick = async () => { C.drawer = C.drawer === 'devices' ? '' : 'devices'; await refreshDevices(); patchHeaderAndDock(); patchDrawer(); };
      dock.querySelector('#cfLeaveBtn').onclick = () => leaveConference(false);
      const endBtn = dock.querySelector('#cfEndAllBtn');
      if (endBtn) endBtn.onclick = () => endConferenceForAll();
      const hostBtn = dock.querySelector('#cfHostScreenPerm');
      if (hostBtn) hostBtn.onclick = () => { C.popover = C.popover === 'host' ? '' : 'host'; patchHeaderAndDock(); };
    }

    const pop = document.getElementById('cfPopoverHost');
    if (pop) {
      if (C.popover === 'react') {
        pop.innerHTML = `<div class="cf-pop cf-pop-react">
          ${REACTION_LIST.map(e => `<button type="button" class="cf-r-btn" data-emoji="${e}">${e}</button>`).join('')}
        </div>`;
        pop.querySelectorAll('[data-emoji]').forEach(b => { b.onclick = () => sendReaction(b.dataset.emoji); });
      } else if (C.popover === 'host' && host) {
        pop.innerHTML = `<div class="cf-pop cf-pop-host">
          <div class="cf-pop-h">${t('Управление эфиром')}</div>
          <label class="cf-pop-sw">
            <input type="checkbox" id="cfPopAllowScr" ${r.allowStudentScreen ? 'checked' : ''}>
            <span><b>${t('Экран для студентов')}</b><small>${t('Разрешить всем студентам показывать экран')}</small></span>
          </label>
          <button type="button" class="cf-pop-act" id="cfPopMuteAll">${svg('micOff')}<span>${t('Выключить микрофоны всем')}</span></button>
          ${handsCount ? `<button type="button" class="cf-pop-act" id="cfPopLowerAll">${svg('hand')}<span>${t('Опустить все руки')} (${handsCount})</span></button>` : ''}
          <button type="button" class="cf-pop-act" id="cfPopPeople">${svg('users')}<span>${t('Выдать экран конкретному студенту…')}</span></button>
          <button type="button" class="cf-pop-act danger" id="cfPopEndAll">${svg('phoneOff')}<span>${t('Завершить конференцию для всех')}</span></button>
        </div>`;
        pop.querySelector('#cfPopAllowScr').onchange = (e) => moderate('allow_student_screen', { on: e.target.checked });
        pop.querySelector('#cfPopMuteAll').onclick = () => { C.popover = ''; patchHeaderAndDock(); moderate('mute_all'); };
        const lowAll = pop.querySelector('#cfPopLowerAll');
        if (lowAll) lowAll.onclick = () => { C.popover = ''; patchHeaderAndDock(); moderate('lower_all_hands'); };
        pop.querySelector('#cfPopPeople').onclick = () => { C.popover = ''; C.drawer = 'people'; patchHeaderAndDock(); patchDrawer(); };
        pop.querySelector('#cfPopEndAll').onclick = () => { C.popover = ''; patchHeaderAndDock(); endConferenceForAll(); };
      } else {
        pop.innerHTML = '';
      }
    }
  }

  function patchStageAndGrid() {
    const r = C.room;
    const area = document.getElementById('cfStageArea');
    const stage = document.getElementById('cfStage');
    const grid = document.getElementById('cfGrid');
    if (!r || !area || !stage || !grid) return;

    const myId = M.user.id;
    const host = isHost();
    const allPeople = sortedParticipants();
    const handQueue = raisedHandsQueue();
    const handRank = new Map(handQueue.map((p, i) => [p.userId, i + 1]));

    // Фильтр «Скрывать без видео» из настроек (всегда оставляем себя, преподавателя, говорящих, с поднятой рукой и с экраном)
    const people = C.prefs.hideNoVideo && allPeople.length > 1
      ? allPeople.filter(p => p.camOn || p.screenOn || p.handRaised || p.userId === myId || p.userId === r.teacherId || C.speaking.has(p.userId))
      : allPeople;

    // Плавающий баннер поднятых рук (как в Zoom) — преподаватель мгновенно видит, кто и из какой группы поднял руку!
    const handBanner = document.getElementById('cfHandBanner');
    if (handBanner) {
      if (handQueue.length) {
        const first = handQueue[0];
        const grp = first.group ? ` (${first.group})` : '';
        const extra = handQueue.length > 1 ? ` +${handQueue.length - 1}` : '';
        handBanner.hidden = false;
        handBanner.innerHTML = `
          <span class="cf-hb-ic">✋</span>
          <div class="cf-hb-txt">
            <b>#${1} ${esc(first.fio)}${esc(grp)}</b>
            <span>${t('поднял(а) руку')}${extra ? ` · <em class="cf-hb-more">${t('Ещё в очереди')}: ${handQueue.length - 1}</em>` : ''}</span>
          </div>
          <div class="cf-hb-acts">
            <button type="button" class="cf-hb-btn pri" id="cfHbFocusBtn">${t('Показать')}</button>
            ${host ? `<button type="button" class="cf-hb-btn" id="cfHbLowerBtn">${t('Опустить')}</button>` : ''}
            ${host && handQueue.length > 1 ? `<button type="button" class="cf-hb-btn" id="cfHbLowerAllBtn">${t('Опустить все')}</button>` : ''}
            ${handQueue.length > 1 ? `<button type="button" class="cf-hb-btn" id="cfHbListBtn">${t('Очередь')} (${handQueue.length})</button>` : ''}
          </div>
        `;
        const foc = handBanner.querySelector('#cfHbFocusBtn');
        if (foc) foc.onclick = () => { C.pinnedId = first.userId; patchStageAndGrid(); syncMediaElements(); };
        const low = handBanner.querySelector('#cfHbLowerBtn');
        if (low) low.onclick = () => moderate('lower_hand', { targetId: first.userId });
        const lowAll = handBanner.querySelector('#cfHbLowerAllBtn');
        if (lowAll) lowAll.onclick = () => moderate('lower_all_hands');
        const listBtn = handBanner.querySelector('#cfHbListBtn');
        if (listBtn) listBtn.onclick = () => { C.drawer = 'people'; patchHeaderAndDock(); patchDrawer(); };
      } else {
        handBanner.hidden = true;
        handBanner.innerHTML = '';
      }
    }

    const sharer = allPeople.find(p => p.screenOn) || null;
    const pinnedPeer = C.pinnedId ? allPeople.find(p => p.userId === C.pinnedId) : null;
    // В режиме «Докладчик» (как в Zoom Speaker View) на сцене автоматически активный говорящий / поднявший руку / преподаватель
    let speakerPeer = null;
    if (!sharer && !pinnedPeer && C.prefs.viewMode === 'speaker' && allPeople.length > 1) {
      const activeSpeakingId = [...C.speaking].find(uid => uid !== myId) || C.lastSpeakerId;
      speakerPeer = allPeople.find(p => p.userId === activeSpeakingId)
        || handQueue[0]
        || allPeople.find(p => p.userId === r.teacherId)
        || allPeople.find(p => p.userId !== myId)
        || allPeople[0];
    }

    // Определяем, что на главной сцене: демонстрация экрана (приоритет!) -> закреплённый -> докладчик (Speaker View)
    const stagePeer = pinnedPeer || speakerPeer;
    const hasStage = Boolean(sharer || stagePeer);
    area.classList.toggle('with-stage', hasStage);
    const stageBody = document.getElementById('cfStageBody');
    if (stageBody) stageBody.classList.toggle('with-stage', hasStage);
    stage.hidden = !hasStage;

    const badge = document.getElementById('cfStageBadge');
    const unpinBtn = document.getElementById('cfStageUnpinBtn');
    const stageVid = document.getElementById('cfStageVideo');
    const stagePh = document.getElementById('cfStagePh');

    if (hasStage) {
      if (sharer) {
        const qTag = sharer.userId === myId ? ` · ${C.prefs.screenQuality === 'max' ? '4K' : C.prefs.screenQuality === 'balanced' ? '720p' : '1080p'}` : '';
        if (badge) badge.innerHTML = `${svg('screen')} <b>${esc(sharer.fio)}</b> · ${t('Демонстрация экрана')}${qTag}`;
        if (unpinBtn) unpinBtn.hidden = true;
        if (stageVid) {
          stageVid.muted = true;
          stageVid.classList.remove('mirror');
          stageVid.style.objectFit = C.stageFit;
          stageVid.dataset.stageTarget = 'screen:' + sharer.userId;
        }
        if (stagePh) {
          stagePh.innerHTML = `<span class="ava xl" style="--h:${hue(sharer.userId)}">${initials(sharer.fio)}</span><b>${esc(sharer.fio)}</b><small>${t('Подключение демонстрации экрана…')}</small>`;
        }
      } else if (stagePeer) {
        const rank = handRank.get(stagePeer.userId);
        const handTag = rank ? ` · ✋ #${rank}` : '';
        if (badge) badge.innerHTML = `${svg(pinnedPeer ? 'pin' : 'mic')} <b>${esc(stagePeer.fio)}</b>${stagePeer.group ? ` (${esc(stagePeer.group)})` : ''}${handTag}`;
        if (unpinBtn) unpinBtn.hidden = !pinnedPeer;
        if (stageVid) {
          stageVid.muted = true;
          stageVid.classList.toggle('mirror', stagePeer.userId === myId && Boolean(C.prefs.mirrorSelf));
          stageVid.style.objectFit = C.stageFit;
          stageVid.dataset.stageTarget = 'cam:' + stagePeer.userId;
        }
        if (stagePh) {
          stagePh.innerHTML = `<span class="ava xxl" style="--h:${hue(stagePeer.userId)}">${initials(stagePeer.fio)}</span><b>${esc(stagePeer.fio)}${handTag}</b><small>${t(stagePeer.camOn ? 'Подключение камеры…' : 'Камера выключена')}</small>`;
        }
      }
    } else if (stageVid) {
      stageVid.dataset.stageTarget = '';
      stageVid.hidden = true;
      if (stageVid.srcObject) stageVid.srcObject = null;
      if (stagePh) stagePh.hidden = true;
    }

    // Обновляем классы сетки под количество участников (как в Zoom Gallery / Filmstrip)
    grid.className = 'cf-grid' +
      (hasStage ? ' filmstrip' : '') +
      (!hasStage && people.length === 1 ? ' n1' : !hasStage && people.length === 2 ? ' n2' : !hasStage && people.length <= 4 ? ' n4' : '');

    // Переиспользуем существующие DOM-плитки, чтобы <video> НЕ мигали и НЕ ставились на паузу!
    const wantedIds = new Set(people.map(p => p.userId));
    for (const child of [...grid.children]) {
      if (!wantedIds.has(child.dataset.cfTile)) child.remove();
    }

    people.forEach((p, idx) => {
      const isMe = p.userId === myId;
      const isTeacher = p.userId === r.teacherId;
      const isPinned = C.pinnedId === p.userId;
      const rank = handRank.get(p.userId) || 0;
      let tile = grid.querySelector(`[data-cf-tile="${CSS.escape(p.userId)}"]`);
      if (!tile) {
        tile = document.createElement('div');
        tile.className = 'cf-tile';
        tile.dataset.cfTile = p.userId;
        tile.innerHTML = `
          <video class="cf-tile-vid ${isMe && C.prefs.mirrorSelf ? 'mirror' : ''}" data-cf-vid="${esc(p.userId)}" autoplay playsinline muted hidden></video>
          <div class="cf-tile-ava">
            <div class="cf-ava-ring"><span class="ava xl" style="--h:${hue(p.userId)}">${initials(p.fio)}</span></div>
          </div>
          <div class="cf-tile-top">
            <span class="cf-hand-pill" title="${t('Поднятая рука')}" hidden>✋ <b class="cf-hand-num"></b></span>
            <span class="cf-scr-pill" hidden>${svg('screen')} ${t('Экран')}</span>
            <span class="grow"></span>
            <button type="button" class="cf-pin-btn" title="${t('Закрепить на экране')}">${svg('pin')}</button>
          </div>
          <div class="cf-tile-foot">
            <span class="cf-mic-ic"></span>
            <span class="cf-tile-name">${esc(p.fio)}${isMe ? ` (${t('Вы')})` : ''}</span>
            ${isTeacher ? `<span class="cf-role-tag">${t('Преподаватель')}</span>` : (p.group ? `<span class="cf-grp-tag">${esc(p.group)}</span>` : '')}
          </div>
        `;
        tile.querySelector('.cf-pin-btn').onclick = () => {
          C.pinnedId = C.pinnedId === p.userId ? '' : p.userId;
          patchStageAndGrid();
          syncMediaElements();
        };
        grid.appendChild(tile);
      }

      const vidEl = tile.querySelector('.cf-tile-vid');
      if (vidEl && isMe) vidEl.classList.toggle('mirror', Boolean(C.prefs.mirrorSelf));
      tile.classList.toggle('speaking', C.speaking.has(p.userId));
      tile.classList.toggle('pinned', isPinned);
      tile.classList.toggle('hand-raised', Boolean(p.handRaised));
      const scrPill = tile.querySelector('.cf-scr-pill');
      if (scrPill) scrPill.hidden = !p.screenOn;
      const handPill = tile.querySelector('.cf-hand-pill');
      if (handPill) {
        handPill.hidden = !p.handRaised;
        const numEl = handPill.querySelector('.cf-hand-num');
        if (numEl) numEl.textContent = rank ? `#${rank}` : '';
      }
      const pinBtn = tile.querySelector('.cf-pin-btn');
      if (pinBtn) pinBtn.classList.toggle('on', isPinned);
      const micIc = tile.querySelector('.cf-mic-ic');
      if (micIc) {
        micIc.className = 'cf-mic-ic ' + (p.micOn ? 'on' : 'off');
        micIc.innerHTML = svg(p.micOn ? 'mic' : 'micOff');
      }
      // Перемещаем узел ТОЛЬКО если порядок реально изменился (безусловный appendChild ставит <video> на паузу!)
      if (grid.children[idx] !== tile) {
        grid.insertBefore(tile, grid.children[idx] || null);
      }
    });
  }

  function patchDrawer() {
    const hostEl = document.getElementById('cfDrawerHost');
    const r = C.room;
    if (!hostEl || !r) return;
    if (!C.drawer) {
      hostEl.innerHTML = '';
      hostEl.classList.remove('open');
      return;
    }
    hostEl.classList.add('open');

    const host = isHost();
    const myId = M.user.id;
    const people = sortedParticipants();
    const allowedSet = new Set(r.screenAllowedIds || []);

    if (C.drawer === 'people') {
      const handQueue = raisedHandsQueue();
      const handRank = new Map(handQueue.map((p, i) => [p.userId, i + 1]));
      hostEl.innerHTML = `
        <aside class="cf-drawer">
          <div class="cf-drawer-h">
            <b>${t('Участники')} (${people.length})</b>
            <button type="button" class="ib sm" id="cfCloseDrawer" aria-label="${t('Закрыть')}">${svg('x')}</button>
          </div>
          ${host ? `
            <div class="cf-mod-box">
              <label class="cf-mod-sw">
                <input type="checkbox" id="cfToggleAllScreen" ${r.allowStudentScreen ? 'checked' : ''}>
                <span>${t('Разрешить экран всем студентам')}</span>
              </label>
              <div class="cf-mod-btns">
                <button type="button" class="btn sm wide" id="cfMuteAllBtn">${svg('micOff')}<span>${t('Выкл. звук всем')}</span></button>
                ${handQueue.length ? `<button type="button" class="btn sm wide" id="cfLowerAllHandsBtn">✋ <span>${t('Опустить все руки')} (${handQueue.length})</span></button>` : ''}
              </div>
            </div>
          ` : ''}
          <div class="cf-drawer-b">
            ${handQueue.length ? `
              <div class="cf-hands-box">
                <div class="cf-hands-box-h">✋ ${t('Подняли руку')} (${handQueue.length})</div>
                ${handQueue.map((p, idx) => `
                  <div class="cf-p-row cf-p-hand-row">
                    <span class="cf-hand-rank">#${idx + 1}</span>
                    <span class="ava sm" style="--h:${hue(p.userId)}">${initials(p.fio)}</span>
                    <div class="cf-p-info">
                      <b>${esc(p.fio)}</b>
                      <small>${esc(p.group || t('Студент'))}</small>
                    </div>
                    <div class="cf-p-acts">
                      <button type="button" class="ib sm" data-cf-pin="${esc(p.userId)}" title="${t('Закрепить на экране')}">${svg('pin')}</button>
                      ${host ? `<button type="button" class="ib sm" data-cf-hand="${esc(p.userId)}" title="${t('Опустить руку')}">${svg('check')}</button>` : ''}
                    </div>
                  </div>
                `).join('')}
              </div>
            ` : ''}
            ${people.map(p => {
              const isT = p.userId === r.teacherId;
              const hasScr = isT || r.allowStudentScreen || allowedSet.has(p.userId);
              const rank = handRank.get(p.userId);
              return `
                <div class="cf-p-row ${rank ? 'is-hand' : ''}">
                  <span class="ava sm" style="--h:${hue(p.userId)}">${initials(p.fio)}</span>
                  <div class="cf-p-info">
                    <b>${esc(p.fio)}${rank ? ` <span class="cf-p-hand-tag">✋ #${rank}</span>` : ''}</b>
                    <small>${isT ? t('Преподаватель') : esc(p.group || t('Студент'))}${p.screenOn ? ' · ' + t('Экран') : ''}</small>
                  </div>
                  <span class="cf-p-st ${p.micOn ? 'on' : ''}">${svg(p.micOn ? 'mic' : 'micOff')}</span>
                  ${host && !isT ? `
                    <div class="cf-p-acts">
                      ${p.micOn ? `<button type="button" class="ib sm" data-cf-mute="${esc(p.userId)}" title="${t('Выключить микрофон')}">${svg('micOff')}</button>` : ''}
                      <button type="button" class="ib sm ${hasScr ? 'on' : ''}" data-cf-scr="${esc(p.userId)}" data-has="${hasScr ? '1' : '0'}" title="${t(hasScr ? 'Отозвать право на экран' : 'Разрешить демонстрацию экрана')}">${svg('screen')}</button>
                      ${p.handRaised ? `<button type="button" class="ib sm" data-cf-hand="${esc(p.userId)}" title="${t('Опустить руку')}">${svg('check')}</button>` : ''}
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        </aside>
      `;
      const togAll = hostEl.querySelector('#cfToggleAllScreen');
      if (togAll) togAll.onchange = () => moderate('allow_student_screen', { on: togAll.checked });
      const muteAll = hostEl.querySelector('#cfMuteAllBtn');
      if (muteAll) muteAll.onclick = () => moderate('mute_all');
      const lowAllBtn = hostEl.querySelector('#cfLowerAllHandsBtn');
      if (lowAllBtn) lowAllBtn.onclick = () => moderate('lower_all_hands');
      hostEl.querySelectorAll('[data-cf-pin]').forEach(b => { b.onclick = () => { C.pinnedId = b.dataset.cfPin; patchStageAndGrid(); syncMediaElements(); }; });
      hostEl.querySelectorAll('[data-cf-mute]').forEach(b => { b.onclick = () => moderate('mute_user', { targetId: b.dataset.cfMute }); });
      hostEl.querySelectorAll('[data-cf-scr]').forEach(b => { b.onclick = () => moderate(b.dataset.has === '1' ? 'revoke_screen' : 'grant_screen', { targetId: b.dataset.cfScr }); });
      hostEl.querySelectorAll('[data-cf-hand]').forEach(b => { b.onclick = () => moderate('lower_hand', { targetId: b.dataset.cfHand }); });
    } else if (C.drawer === 'chat') {
      const prevInp = document.getElementById('cfChatInp');
      const draftChat = prevInp ? prevInp.value : '';
      const wasFocused = prevInp && document.activeElement === prevInp;
      const msgs = r.messages || [];
      hostEl.innerHTML = `
        <aside class="cf-drawer">
          <div class="cf-drawer-h">
            <b>${t('Чат конференции')}</b>
            <button type="button" class="ib sm" id="cfCloseDrawer" aria-label="${t('Закрыть')}">${svg('x')}</button>
          </div>
          <div class="cf-drawer-b cf-chat-list" id="cfChatList">
            ${msgs.length ? msgs.map(m => `
              <div class="cf-cmsg ${m.from === myId ? 'me' : ''}">
                <div class="cf-cmsg-h"><b>${esc(m.fio)}</b><small>${esc(timeOf(m.at))}</small></div>
                <div class="cf-cmsg-t">${md(m.text)}</div>
              </div>
            `).join('') : `<div class="empty-s">${t('Сообщений пока нет. Можно задать вопрос преподавателю текстом.')}</div>`}
          </div>
          <form class="cf-chat-form" id="cfChatForm">
            <input class="inp" id="cfChatInp" maxlength="800" placeholder="${t('Написать в чат…')}" autocomplete="off">
            <button type="submit" class="ib send" aria-label="${t('Отправить')}">${svg('send')}</button>
          </form>
        </aside>
      `;
      const cl = hostEl.querySelector('#cfChatList');
      if (cl) cl.scrollTop = cl.scrollHeight;
      const inp = hostEl.querySelector('#cfChatInp');
      if (inp && draftChat) inp.value = draftChat;
      if (inp && wasFocused) inp.focus();
      hostEl.querySelector('#cfChatForm').onsubmit = async (e) => {
        e.preventDefault();
        const text = inp.value.trim();
        if (!text) return;
        inp.value = '';
        try { await api('/message/conf/chat', { method: 'POST', body: { confId: C.activeId, text } }); }
        catch (err) {
          if (!inp.value) inp.value = text;
          toast(err.message, true);
        }
      };
    } else if (C.drawer === 'devices') {
      const pr = C.prefs;
      const appPrefs = typeof getPrefs === 'function' ? getPrefs() : { mode: 'light', palette: 'auto', uiRadius: 'rounded' };
      const palMap = typeof PALETTES === 'object' && PALETTES ? PALETTES : { ku: '#05a4ba', blue: '#2563eb', emerald: '#1f9d6b', violet: '#6d4bd8', amber: '#d97706', pink: '#d63384' };
      const curMode = appPrefs.mode || 'light';
      const curPal = appPrefs.palette || 'auto';
      const themeOpts = [
        ['light', 'Светлая'],
        ['dark', 'Тёмная'],
        ['midnight', 'Полуночная'],
        ['amoled', 'AMOLED']
      ];
      hostEl.innerHTML = `
        <aside class="cf-drawer">
          <div class="cf-drawer-h">
            <b>${t('Настройки')}</b>
            <button type="button" class="ib sm" id="cfCloseDrawer" aria-label="${t('Закрыть')}">${svg('x')}</button>
          </div>
          <div class="cf-drawer-b cf-dev-pane">
            <div class="cf-set-sec">
              <div class="cf-set-h">${t('Оформление KU Message')}</div>
              <div class="cf-theme-grid">
                ${themeOpts.map(([id, lbl]) => `
                  <button type="button" class="cf-theme-card ${curMode === id ? 'on' : ''}" data-app-mode="${id}">
                    <span class="cf-theme-prev cf-tp-${id}"></span>
                    <span>${esc(t(lbl))}</span>
                  </button>
                `).join('')}
              </div>

              <label class="lbl">${t('Акцентный цвет')}</label>
              <div class="cf-accent-row">
                ${Object.entries(palMap).map(([k, hex]) => `
                  <button type="button" class="cf-acc-dot ${curPal === k ? 'on' : ''}" data-app-pal="${k}" style="background:${hex}" title="${esc(k)}"></button>
                `).join('')}
              </div>

              <label class="lbl">${t('Вид и плитки')}</label>
              <div class="cf-seg-row">
                <button type="button" class="cf-seg ${pr.viewMode === 'gallery' ? 'on' : ''}" data-cf-view="gallery">${t('Сетка')}</button>
                <button type="button" class="cf-seg ${pr.viewMode === 'speaker' ? 'on' : ''}" data-cf-view="speaker">${t('Докладчик')}</button>
              </div>
              <div class="cf-seg-row">
                <button type="button" class="cf-seg ${pr.tileSize === 'compact' ? 'on' : ''}" data-cf-size="compact">${t('Компакт')}</button>
                <button type="button" class="cf-seg ${pr.tileSize === 'normal' ? 'on' : ''}" data-cf-size="normal">${t('Стандарт')}</button>
                <button type="button" class="cf-seg ${pr.tileSize === 'large' ? 'on' : ''}" data-cf-size="large">${t('Крупные')}</button>
              </div>
              <div class="cf-seg-row">
                <button type="button" class="cf-seg ${appPrefs.uiRadius !== 'sharp' ? 'on' : ''}" data-app-rad="rounded">${t('Скруглённые')}</button>
                <button type="button" class="cf-seg ${appPrefs.uiRadius === 'sharp' ? 'on' : ''}" data-app-rad="sharp">${t('Строгие')}</button>
              </div>

              <label class="cf-mod-sw"><input type="checkbox" id="cfPrefMirror" ${pr.mirrorSelf ? 'checked' : ''}><span>${t('Зеркалить свою камеру')}</span></label>
              <label class="cf-mod-sw"><input type="checkbox" id="cfPrefHideNoVid" ${pr.hideNoVideo ? 'checked' : ''}><span>${t('Скрывать участников без видео')}</span></label>
              <label class="cf-mod-sw"><input type="checkbox" id="cfPrefNames" ${pr.alwaysShowNames ? 'checked' : ''}><span>${t('Всегда показывать имена')}</span></label>
            </div>

            <div class="cf-set-sec">
              <div class="cf-set-h">${t('Демонстрация экрана')}</div>
              <label class="lbl" for="cfPrefScrQ">${t('Качество показа экрана')}</label>
              <select class="inp" id="cfPrefScrQ">
                ${Object.entries(SCREEN_QUALITY_PRESETS).map(([k, v]) => `<option value="${k}" ${pr.screenQuality === k ? 'selected' : ''}>${esc(t(v.label))}</option>`).join('')}
              </select>

              <label class="lbl">${t('Приоритет картинки экрана')}</label>
              <div class="cf-seg-row">
                <button type="button" class="cf-seg ${pr.screenHint === 'detail' ? 'on' : ''}" data-cf-hint="detail">${t('Чёткий текст')}</button>
                <button type="button" class="cf-seg ${pr.screenHint === 'motion' ? 'on' : ''}" data-cf-hint="motion">${t('Плавное видео')}</button>
              </div>

              <label class="cf-mod-sw"><input type="checkbox" id="cfPrefHandSound" ${pr.handSound ? 'checked' : ''}><span>${t('Звук при поднятии руки')}</span></label>
            </div>

            <div class="cf-set-sec">
              <div class="cf-set-h">${t('Микрофон и камера')}</div>
              <label class="lbl" for="cfDevMic">${t('Микрофон')}</label>
              <select class="inp" id="cfDevMic">
                ${C.devices.mics.length
                  ? C.devices.mics.map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === C.selectedMicId ? 'selected' : ''}>${esc(d.label || (t('Микрофон') + ' ' + (i + 1)))}</option>`).join('')
                  : `<option value="">${t('Устройства не найдены')}</option>`}
              </select>
              <label class="cf-mod-sw"><input type="checkbox" id="cfPrefNoise" ${pr.noiseSuppression ? 'checked' : ''}><span>${t('Шумоподавление')}</span></label>
              <label class="cf-mod-sw"><input type="checkbox" id="cfPrefEcho" ${pr.echoCancellation ? 'checked' : ''}><span>${t('Эхоподавление')}</span></label>

              <label class="lbl" for="cfDevCam">${t('Камера')}</label>
              <select class="inp" id="cfDevCam">
                ${C.devices.cams.length
                  ? C.devices.cams.map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === C.selectedCamId ? 'selected' : ''}>${esc(d.label || (t('Камера') + ' ' + (i + 1)))}</option>`).join('')
                  : `<option value="">${t('Камеры не найдены')}</option>`}
              </select>
            </div>

            <div class="cf-shortcuts">
              <div class="cf-sc-h">${t('Быстрые клавиши')}</div>
              <div><kbd>M</kbd><span>${t('Включить / выключить микрофон')}</span></div>
              <div><kbd>V</kbd><span>${t('Включить / выключить камеру')}</span></div>
              <div><kbd>H</kbd><span>${t('Поднять / опустить руку')}</span></div>
              <div><kbd>F</kbd><span>${t('На весь экран / обычный вид')}</span></div>
            </div>

            <a class="btn sm wide" href="#/settings/look">${svg('palette')}<span>${t('Все настройки KU Message')}</span></a>
            <button type="button" class="btn sm wide" id="cfPrefReset">${t('Сбросить настройки по умолчанию')}</button>
          </div>
        </aside>
      `;
      const setAppLook = (k, v) => {
        if (typeof setPref === 'function') {
          if (typeof getPrefs === 'function' && getPrefs().followPortal) setPref('followPortal', false);
          setPref(k, v);
        }
        applyConfPrefs();
        patchDrawer();
      };
      hostEl.querySelectorAll('[data-app-mode]').forEach(b => { b.onclick = () => setAppLook('mode', b.dataset.appMode); });
      hostEl.querySelectorAll('[data-app-pal]').forEach(b => { b.onclick = () => setAppLook('palette', b.dataset.appPal); });
      hostEl.querySelectorAll('[data-app-rad]').forEach(b => { b.onclick = () => setAppLook('uiRadius', b.dataset.appRad); });
      hostEl.querySelectorAll('[data-cf-view]').forEach(b => { b.onclick = () => updatePref({ viewMode: b.dataset.cfView }); });
      hostEl.querySelectorAll('[data-cf-size]').forEach(b => { b.onclick = () => updatePref({ tileSize: b.dataset.cfSize }); });
      hostEl.querySelectorAll('[data-cf-hint]').forEach(b => { b.onclick = () => updatePref({ screenHint: b.dataset.cfHint }, { reapplyMedia: true }); });
      const bindCb = (id, key, opts) => {
        const el = hostEl.querySelector(id);
        if (el) el.onchange = () => updatePref({ [key]: el.checked }, opts);
      };
      bindCb('#cfPrefMirror', 'mirrorSelf');
      bindCb('#cfPrefHideNoVid', 'hideNoVideo');
      bindCb('#cfPrefNames', 'alwaysShowNames');
      bindCb('#cfPrefHandSound', 'handSound');
      const scrQ = hostEl.querySelector('#cfPrefScrQ');
      if (scrQ) scrQ.onchange = () => {
        updatePref({ screenQuality: scrQ.value }, { reapplyMedia: true });
        toast(t('Качество демонстрации обновлено'));
      };
      const reMic = async () => {
        if (C.micOn) { await acquireMic(C.selectedMicId); syncAllPeerTracks(); }
      };
      const nCb = hostEl.querySelector('#cfPrefNoise');
      if (nCb) nCb.onchange = async () => { updatePref({ noiseSuppression: nCb.checked }); await reMic(); };
      const eCb = hostEl.querySelector('#cfPrefEcho');
      if (eCb) eCb.onchange = async () => { updatePref({ echoCancellation: eCb.checked }); await reMic(); };
      const dMic = hostEl.querySelector('#cfDevMic');
      if (dMic) dMic.onchange = async () => {
        C.selectedMicId = dMic.value;
        if (C.micOn) { await acquireMic(C.selectedMicId); syncAllPeerTracks(); toast(t('Микрофон переключён')); }
      };
      const dCam = hostEl.querySelector('#cfDevCam');
      if (dCam) dCam.onchange = async () => {
        C.selectedCamId = dCam.value;
        if (C.camOn) { await acquireCam(C.selectedCamId); syncAllPeerTracks(); syncMediaElements(); toast(t('Камера переключена')); }
      };
      const rst = hostEl.querySelector('#cfPrefReset');
      if (rst) rst.onclick = () => {
        updatePref(Object.assign({}, DEFAULT_PREFS), { reapplyMedia: true });
        toast(t('Настройки конференции сброшены'));
      };
    }

    const closeBtn = hostEl.querySelector('#cfCloseDrawer');
    if (closeBtn) closeBtn.onclick = () => { C.drawer = ''; patchHeaderAndDock(); patchDrawer(); };
  }

  function syncMediaElements() {
    if (!C.joined || !C.room) return;
    const myId = M && M.user ? M.user.id : '';
    const people = C.room.participants || [];

    // 1. Главная сцена (экран ИЛИ закреплённая камера)
    const stageVid = document.getElementById('cfStageVideo');
    const stagePh = document.getElementById('cfStagePh');
    if (stageVid && stageVid.dataset.stageTarget) {
      const idx = stageVid.dataset.stageTarget.indexOf(':');
      const kind = stageVid.dataset.stageTarget.slice(0, idx);
      const uid = stageVid.dataset.stageTarget.slice(idx + 1);
      const peer = people.find(p => p.userId === uid);
      const stream = kind === 'screen'
        ? (uid === myId ? C.screenStream : C.remoteScreen.get(uid))
        : (uid === myId ? C.camStream : C.remoteCam.get(uid));
      const allowed = kind === 'screen' ? Boolean(!peer || peer.screenOn) : Boolean(!peer || peer.camOn);
      if (allowed && stream && liveTrack(stream, 'video')) {
        if (stageVid.srcObject !== stream) stageVid.srcObject = stream;
        stageVid.hidden = false;
        if (stagePh) stagePh.hidden = true;
        if (stageVid.paused) stageVid.play().catch(() => {});
      } else {
        if (stageVid.srcObject) stageVid.srcObject = null;
        stageVid.hidden = true;
        if (stagePh) stagePh.hidden = false;
      }
    }

    // 2. Плитки участников (камера работает НЕЗАВИСИМО от экрана!) + постоянный аудио-контейнер (работает и в PiP!)
    const audioBin = ensureAudioBin();
    for (const p of people) {
      const isMe = p.userId === myId;
      const tile = document.querySelector(`[data-cf-tile="${CSS.escape(p.userId)}"]`);
      const vid = tile && tile.querySelector(`video[data-cf-vid="${CSS.escape(p.userId)}"]`);
      if (vid) {
        vid.muted = true;
        const stream = isMe ? C.camStream : C.remoteCam.get(p.userId);
        const hasLiveCam = Boolean(p.camOn && stream && liveTrack(stream, 'video'));
        if (hasLiveCam) {
          if (vid.srcObject !== stream) vid.srcObject = stream;
          vid.hidden = false;
          tile.classList.add('has-vid');
          const ava = tile.querySelector('.cf-tile-ava');
          if (ava) ava.hidden = true;
          if (vid.paused) vid.play().catch(() => {});
        } else {
          if (vid.srcObject) vid.srcObject = null;
          vid.hidden = true;
          tile.classList.remove('has-vid');
          const ava = tile.querySelector('.cf-tile-ava');
          if (ava) ava.hidden = false;
        }
      }
      if (!isMe && audioBin) {
        const aStream = C.remoteAudio.get(p.userId);
        let aud = audioBin.querySelector(`audio[data-cf-aud="${CSS.escape(p.userId)}"]`);
        if (aStream && liveTrack(aStream, 'audio')) {
          if (!aud) {
            aud = document.createElement('audio');
            aud.className = 'cf-tile-aud';
            aud.dataset.cfAud = p.userId;
            aud.autoplay = true;
            aud.playsInline = true;
            audioBin.appendChild(aud);
          }
          if (aud.srcObject !== aStream) aud.srcObject = aStream;
          if (aud.paused) {
            aud.play().catch((err) => {
              if (err && err.name === 'NotAllowedError' && !C.audioUnlockToastShown) {
                C.audioUnlockToastShown = true;
                toast(t('Нажмите в любом месте экрана, чтобы включить звук конференции'));
              }
            });
          }
        } else if (aud) {
          try { aud.srcObject = null; } catch {}
          aud.remove();
        }
      }
    }
  }

  /* ============================== Telegram-style плавающее PiP-окно при сворачивании ============================== */
  function updateMiniBar() {
    let pip = document.getElementById('cfMiniBar');
    const onConfScreen = /^#\/conf\//.test(location.hash) && C.viewedId === C.activeId;
    if (!C.joined || !C.room || onConfScreen) {
      if (pip) pip.remove();
      return;
    }
    if (!document.getElementById('km')) return;

    const myId = M.user.id;
    const people = C.room.participants || [];
    const sharer = people.find(p => p.screenOn) || null;
    const camPeer = people.find(p => p.camOn && p.userId === C.room.teacherId) || people.find(p => p.camOn) || null;
    const previewStream = sharer
      ? (sharer.userId === myId ? C.screenStream : C.remoteScreen.get(sharer.userId))
      : camPeer
        ? (camPeer.userId === myId ? C.camStream : C.remoteCam.get(camPeer.userId))
        : null;
    const hasVid = Boolean(previewStream && liveTrack(previewStream, 'video'));

    if (!pip) {
      pip = document.createElement('div');
      pip.id = 'cfMiniBar';
      pip.className = 'cf-pip';
      pip.innerHTML = `
        <div class="cf-pip-media" id="cfPipOpen">
          <video id="cfPipVid" autoplay playsinline muted hidden></video>
          <div class="cf-pip-ava" id="cfPipAva">
            <span class="ava" style="--h:${hue(C.room.ch)}">${initials(C.room.teacherFio)}</span>
          </div>
          <span class="cf-pip-live" id="cfPipLive"><i class="cf-dot"></i><span id="cfPipCnt"></span></span>
        </div>
        <div class="cf-pip-foot">
          <div class="cf-pip-meta" id="cfPipMeta">
            <b id="cfPipTitle"></b>
            <small id="cfPipSub"></small>
          </div>
          <button type="button" class="cf-pip-ib" id="cfMiniMic"></button>
          <button type="button" class="cf-pip-ib" id="cfMiniBack" title="${t('Развернуть')}">${svg('expand')}</button>
          <button type="button" class="cf-pip-ib danger" id="cfMiniLeave" title="${t('Выйти')}">${svg('phoneOff')}</button>
        </div>
      `;
      document.body.appendChild(pip);
      const goBack = () => { location.hash = '#/conf/' + encodeURIComponent(C.activeId); };
      pip.querySelector('#cfPipOpen').onclick = goBack;
      pip.querySelector('#cfPipMeta').onclick = goBack;
      pip.querySelector('#cfMiniBack').onclick = goBack;
      pip.querySelector('#cfMiniMic').onclick = () => setMic(!C.micOn, false);
      pip.querySelector('#cfMiniLeave').onclick = () => leaveConference(false);
    }

    const pv = pip.querySelector('#cfPipVid');
    const pa = pip.querySelector('#cfPipAva');
    if (pv) {
      if (hasVid) {
        if (pv.srcObject !== previewStream) pv.srcObject = previewStream;
        pv.hidden = false;
        if (pa) pa.hidden = true;
        if (pv.paused) pv.play().catch(() => {});
      } else {
        if (pv.srcObject) pv.srcObject = null;
        pv.hidden = true;
        if (pa) pa.hidden = false;
      }
    }
    const cnt = pip.querySelector('#cfPipCnt'); if (cnt) cnt.textContent = String(C.room.participantCount || people.length);
    const ttl = pip.querySelector('#cfPipTitle'); if (ttl) ttl.textContent = C.room.title || '';
    const sub = pip.querySelector('#cfPipSub'); if (sub) sub.textContent = tv(C.room.subjectTitle || '');
    const mic = pip.querySelector('#cfMiniMic');
    if (mic) {
      mic.className = 'cf-pip-ib ' + (C.micOn ? 'on' : 'off');
      mic.title = t(C.micOn ? 'Выключить микрофон' : 'Включить микрофон');
      mic.innerHTML = svg(C.micOn ? 'mic' : 'micOff');
    }
  }

  function unlockConfMedia() {
    if (!C.joined) return;
    const bin = document.getElementById('cfAudioBin');
    if (bin) {
      bin.querySelectorAll('audio').forEach(a => {
        if (a.srcObject && a.paused) a.play().catch(() => {});
      });
    }
    const shell = document.getElementById('cfShell');
    if (shell) {
      shell.querySelectorAll('video').forEach(v => {
        if (v.srcObject && !v.hidden && v.paused) v.play().catch(() => {});
      });
    }
    for (const a of C.analysers.values()) {
      if (a && a.ctx && a.ctx.state === 'suspended') a.ctx.resume().catch(() => {});
    }
    C.audioUnlockToastShown = false;
  }
  document.addEventListener('pointerdown', unlockConfMedia, { passive: true });

  /* ============================== Горячие клавиши (M / V / H / F / Esc) и полноэкранный режим ============================== */
  document.addEventListener('fullscreenchange', () => {
    const shell = document.getElementById('cfShell');
    if (!shell) return;
    if (!document.fullscreenElement && C.expanded) {
      C.expanded = false;
      applyExpandedState();
      patchHeaderAndDock();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!C.joined || C.viewedId !== C.activeId || !/^#\/conf\//.test(location.hash)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
    const code = e.code;
    if (code === 'KeyM') { e.preventDefault(); setMic(!C.micOn, false); }
    else if (code === 'KeyV') { e.preventDefault(); toggleCamera(); }
    else if (code === 'KeyH') { e.preventDefault(); toggleHand(); }
    else if (code === 'KeyF') { e.preventDefault(); toggleFullConference(); }
    else if (code === 'Escape' && C.expanded) { e.preventDefault(); toggleFullConference(false); }
  });

  window.addEventListener('pagehide', () => {
    if (C.joined && C.activeId && M && M.token) {
      try {
        fetch(basePath() + '/api/message/conf/leave', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + M.token },
          body: JSON.stringify({ confId: C.activeId }),
          keepalive: true
        });
      } catch {}
    }
  });

  window.KUConf = {
    refreshConfs,
    activeCount,
    liveForSpace,
    confsListHTML,
    bindConfsList,
    openCreateConfDlg,
    openConference,
    leave: leaveConference,
    updateMiniBar,
    isJoined: () => C.joined,
    getPrefs: () => Object.assign({}, C.prefs),
    setPref: (k, v) => updatePref({ [k]: v }, { reapplyMedia: k === 'screenQuality' || k === 'screenHint' }),
    syncAppearance: () => { applyConfPrefs(); if (C.joined && C.room && C.drawer === 'devices') patchDrawer(); }
  };
})();
