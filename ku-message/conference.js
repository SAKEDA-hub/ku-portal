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
  const PIP_POS_KEY = 'ku_conf_pip_pos';
  const SCREEN_QUALITY_PRESETS = {
    max: { label: 'Максимум (до 4K, 60 fps)', maxWidth: 3840, maxHeight: 2160, idealWidth: 2560, idealHeight: 1440, idealFps: 60, maxFps: 60, bitrate: 6_000_000, totalBudget: 9_000_000, minPeerBitrate: 900_000 },
    high: { label: 'Высокое (1080p, 60 fps)', maxWidth: 1920, maxHeight: 1080, idealWidth: 1920, idealHeight: 1080, idealFps: 60, maxFps: 60, bitrate: 4_200_000, totalBudget: 7_200_000, minPeerBitrate: 750_000 },
    balanced: { label: 'Эконом (720p, 30 fps)', maxWidth: 1280, maxHeight: 720, idealWidth: 1280, idealHeight: 720, idealFps: 30, maxFps: 30, bitrate: 2_200_000, totalBudget: 3_800_000, minPeerBitrate: 500_000 }
  };
  const REC_QUALITY_PRESETS = {
    compact: { label: 'Эконом (720p, 10 fps · ~3 МБ/мин)', width: 1280, height: 720, fps: 10, videoBitrate: 450_000, fallbackBitrates: [350_000], audioBitrate: 32_000 },
    standard: { label: 'Стандарт (720p, 15 fps · ~6 МБ/мин)', width: 1280, height: 720, fps: 15, videoBitrate: 800_000, fallbackBitrates: [600_000, 450_000], audioBitrate: 48_000 },
    high: { label: 'Высокое (1080p, 15 fps · ~10 МБ/мин)', width: 1920, height: 1080, fps: 15, videoBitrate: 1_350_000, fallbackBitrates: [1_000_000, 800_000], audioBitrate: 64_000 }
  };
  const DEFAULT_PREFS = {
    viewMode: 'gallery',    // 'gallery' | 'speaker'
    screenQuality: 'high',  // 'max' | 'high' | 'balanced'
    recQuality: 'standard', // 'compact' | 'standard' | 'high'
    noiseSuppression: true,
    echoCancellation: true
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
    activeSpeakerId: '',
    lastSpeakerId: '',
    liveTalkerId: '',
    lastSpeakerBoostState: false,
    lastSpeakerRebalanceAt: 0,
    audioStream: null,
    camStream: null,
    screenStream: null,
    selectedMicId: '',
    selectedCamId: '',
    devices: { mics: [], cams: [] },
    // peerId -> { pc, polite, makingOffer, ignoreOffer, iceQueue, audioSender, camSender, screenSender, dc, remoteTrackKinds, remoteTracks }
    peers: new Map(),
    sigChains: new Map(),      // peerId -> Promise chain (переживает пересоздание PC, не теряет ICE!)
    peerRecreateAt: new Map(), // peerId -> timestamp последнего пересоздания PC (защита от цикла)
    remoteAudio: new Map(),  // peerId -> MediaStream
    remoteCam: new Map(),    // peerId -> MediaStream
    remoteScreen: new Map(), // peerId -> MediaStream
    speaking: new Set(),
    voiceLevels: new Map(),
    speakingSince: new Map(),
    remoteDcVoice: new Map(),    // peerId -> { on, lvl, at, seq }
    remoteStatsVoice: new Map(), // peerId -> { lvl, at, byId }
    localStatsVoice: null,       // { lvl, at, byId }
    lastLocalAnaLvl: 0,
    lastDcSpkSent: { on: false, at: 0 },
    lastSseSpkSent: { on: false, at: 0 },
    dcSpkSeq: 0,
    voicePollAt: 0,
    analysers: new Map(),
    audioCtx: null,
    speakerHoldUntil: 0,
    speakTimer: null,
    clockTimer: null,
    watchdogTick: 0,
    sseAbort: null,
    sseTimer: null,
    sseConnected: false,
    sseEverConnected: false,
    sseStartedAt: 0,
    sseBackoffMs: 1000,
    lastConnPillKey: '',
    rejoining: false,
    drawer: '',        // '' | 'people' | 'chat' | 'devices'
    popover: '',       // '' | 'react' | 'host' | 'more'
    tileMenuId: '',    // '' или userId участника, для которого открыто меню «⋮» на вебке
    tileMenuAnchor: null,
    unmuteRequest: null, // { by: string } — запрос преподавателя включить микрофон
    pinnedId: '',      // '' или userId
    expanded: false,
    mobilePage: 0,
    mobileGalleryOnScreen: false,
    screenInGrid: false,
    filmPage: 0,
    stageClean: false,
    stageZoom: { scale: 1, x: 0, y: 0, targetKey: '' },
    splitRatio: 0,     // 0 — авто; иначе процент сцены при разделении экрана (как в Zoom)
    pipPos: null,      // { x, y } — сохранённая позиция плавающего PiP-окна при сворачивании
    stateSyncSeq: 0,
    ending: false,
    busyMic: false,
    busyCam: false,
    busyScreen: false,
    unreadChat: 0,
    shellMounted: false,
    reportCache: new Map(),
    reportFilter: { id: '', status: 'all', group: 'all', q: '', showChat: false },
    recUploads: new Map(),
    rec: {
      active: false,
      uploading: false,
      recorder: null,
      chunks: [],
      mime: '',
      startedAt: 0,
      canvas: null,
      ctx2d: null,
      drawTimer: null,
      mixCtx: null,
      mixDest: null,
      mixSources: new Map(),
      keepAliveOsc: null,
      stream: null
    }
  };

  function applyConfPrefs() {
    // Тема и акцент берутся напрямую из общих CSS-переменных KU Message
  }

  function updatePref(patch, opts) {
    C.prefs = Object.assign({}, C.prefs, patch);
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'viewMode')) {
      C.pinnedId = '';
    }
    savePrefs();
    applyConfPrefs();
    if (opts && opts.reapplyMedia) {
      rebalanceAllPeerEncodings();
      for (const entry of C.peers.values()) {
        if (entry.pc && typeof entry.pc.getTransceivers === 'function') {
          for (const tx of entry.pc.getTransceivers()) applyLowLatencyReceiver(tx);
        }
      }
      applyActiveScreenConstraints();
    }
    if (C.joined && C.room) patchActiveRoom();
  }

  function getSharedAudioContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (C.audioCtx && C.audioCtx.state !== 'closed') return C.audioCtx;
    try {
      C.audioCtx = new AC();
      return C.audioCtx;
    } catch {
      return null;
    }
  }

  function resumeAudioCtx(ctx) {
    if (!ctx || ctx.state === 'running' || ctx.state === 'closed') return;
    if (typeof ctx.resume === 'function') {
      try { ctx.resume().catch(() => {}); } catch {}
    }
  }

  function playHandChime() {
    try {
      const shared = getSharedAudioContext();
      const ctx = shared || (() => {
        const AC = window.AudioContext || window.webkitAudioContext;
        return AC ? new AC() : null;
      })();
      if (!ctx) return;
      resumeAudioCtx(ctx);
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
      if (!shared) setTimeout(() => { try { ctx.close(); } catch {} }, 600);
    } catch {}
  }

  // Плавная низкая задержка приёмника: небольшой джиттер-буфер (50–80 мс) убирает рывки,
  // пропуски ключевых кадров и PLI-штормы, которые возникали при нулевом буфере (0 мс).
  function applyLowLatencyReceiver(tx) {
    const receiver = tx && tx.receiver;
    if (!receiver) return;
    const kind = (receiver.track && receiver.track.kind) || '';
    const delaySec = kind === 'audio' ? 0.05 : 0.08;
    const jitterMs = kind === 'audio' ? 50 : 80;
    try { if ('playoutDelayHint' in receiver && receiver.playoutDelayHint !== delaySec) receiver.playoutDelayHint = delaySec; } catch {}
    try { if ('jitterBufferTarget' in receiver && receiver.jitterBufferTarget !== jitterMs) receiver.jitterBufferTarget = jitterMs; } catch {}
  }

  function activePeerCount() {
    return Math.max(1, C.peers.size);
  }

  function isLocalPrioritySpeaker() {
    const myId = M && M.user ? M.user.id : '';
    if (!myId) return false;
    return Boolean(C.speaking.has(myId) || C.activeSpeakerId === myId);
  }

  // Настройка SDP для лучшего качества голоса в любых сетях: Opus In-Band FEC (восстановление потерянных пакетов),
  // DTX (экономия трафика в тишине в пользу видео) и минимальная задержка пакетизации (10 мс).
  function enhanceSdpForQuality(sdp) {
    if (typeof sdp !== 'string' || !sdp) return sdp;
    const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
    const lines = sdp.split(/\r?\n/);
    let opusPt = '';
    for (const line of lines) {
      const m = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/2)?/i.exec(line);
      if (m) { opusPt = m[1]; break; }
    }
    if (!opusPt) return sdp;
    const desired = [
      ['useinbandfec', '1'],
      ['usedtx', '1'],
      ['minptime', '10'],
      ['maxaveragebitrate', '48000']
    ];
    const fmtpPrefix = `a=fmtp:${opusPt} `;
    let foundFmtp = false;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith(fmtpPrefix)) {
        foundFmtp = true;
        let params = lines[i].slice(fmtpPrefix.length).trim();
        for (const [k, v] of desired) {
          if (!new RegExp(`(?:^|;\\s*)${k}=`, 'i').test(params)) {
            params = params ? `${params};${k}=${v}` : `${k}=${v}`;
          }
        }
        lines[i] = fmtpPrefix + params;
        break;
      }
    }
    if (!foundFmtp) {
      const rtpmapIdx = lines.findIndex(l => l.startsWith(`a=rtpmap:${opusPt} `));
      if (rtpmapIdx >= 0) {
        lines.splice(rtpmapIdx + 1, 0, fmtpPrefix + desired.map(([k, v]) => `${k}=${v}`).join(';'));
      }
    }
    return lines.join(eol);
  }

  // Предпочтение видеокодеков с сохранением ВСЕХ кодеков и RTX/RED/ULPFEC (никогда не ломает кросс-браузерность):
  // - камера: аппаратный H.264 -> VP9 -> VP8 (быстро, чётко, низкая нагрузка на CPU/батарею)
  // - экран: VP9 -> H.264 -> VP8 (кристально чёткий текст, код и презентации при меньшем битрейте)
  function applyVideoCodecPreferences(pc, sender, role) {
    if (!pc || !sender || typeof pc.getTransceivers !== 'function') return false;
    if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender || typeof RTCRtpSender.getCapabilities !== 'function') return false;
    const tx = (pc.getTransceivers() || []).find(t => t && t.sender === sender);
    if (!tx || typeof tx.setCodecPreferences !== 'function') return false;
    try {
      const caps = RTCRtpSender.getCapabilities('video');
      let codecs = caps && Array.isArray(caps.codecs) ? caps.codecs : [];
      if (!codecs.length) return false;
      if (typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver && typeof RTCRtpReceiver.getCapabilities === 'function') {
        try {
          const rxCaps = RTCRtpReceiver.getCapabilities('video');
          const rxList = rxCaps && Array.isArray(rxCaps.codecs) ? rxCaps.codecs : [];
          if (rxList.length) {
            const rxSet = new Set(rxList.map(c => `${String(c.mimeType || '').toLowerCase()}|${c.clockRate || ''}|${c.sdpFmtpLine || ''}`));
            const shared = codecs.filter(c => rxSet.has(`${String(c.mimeType || '').toLowerCase()}|${c.clockRate || ''}|${c.sdpFmtpLine || ''}`));
            if (shared.length) codecs = shared;
          }
        } catch {}
      }
      const order = role === 'screen'
        ? ['video/vp9', 'video/h264', 'video/vp8']
        : ['video/h264', 'video/vp9', 'video/vp8'];
      const picked = [];
      const used = new Set();
      const addWithRtx = (mime) => {
        for (let i = 0; i < codecs.length; i++) {
          if (used.has(i)) continue;
          const c = codecs[i];
          if (!c || String(c.mimeType || '').toLowerCase() !== mime) continue;
          used.add(i);
          picked.push(c);
          // Сохраняем связанный RTX сразу после основного кодека для мгновенной повторной передачи потерянных видеопакетов (NACK)
          if (i + 1 < codecs.length && !used.has(i + 1) && String(codecs[i + 1].mimeType || '').toLowerCase() === 'video/rtx') {
            used.add(i + 1);
            picked.push(codecs[i + 1]);
          }
        }
      };
      for (const m of order) addWithRtx(m);
      for (let i = 0; i < codecs.length; i++) {
        if (!used.has(i)) picked.push(codecs[i]);
      }
      if (picked.length) {
        tx.setCodecPreferences(picked);
        return true;
      }
    } catch {}
    return false;
  }

  function computeCamEncoding(peerCount, screenActive, opts) {
    const n = Math.max(1, Number(peerCount) || 1);
    const scr = Boolean(screenActive);
    const boost = Boolean(opts && opts.prioritySpeaker && !scr);
    const tier = (opts && opts.netTier) || 'good';
    const netMul = tier === 'poor' ? 0.52 : tier === 'fair' ? 0.76 : 1.0;

    if (scr) {
      if (n === 1) {
        return { maxBitrate: Math.round(450_000 * netMul), maxFramerate: tier === 'poor' ? 12 : 18, scaleResolutionDownBy: 1.5, degradationPreference: 'balanced' };
      }
      if (n <= 3) {
        return { maxBitrate: Math.round(300_000 * netMul), maxFramerate: tier === 'poor' ? 10 : 15, scaleResolutionDownBy: 2.0, degradationPreference: 'balanced' };
      }
      if (n <= 6) {
        return { maxBitrate: Math.round(200_000 * netMul), maxFramerate: tier === 'poor' ? 8 : 12, scaleResolutionDownBy: 2.5, degradationPreference: 'balanced' };
      }
      return { maxBitrate: Math.round(140_000 * netMul), maxFramerate: 10, scaleResolutionDownBy: 3.0, degradationPreference: 'balanced' };
    }

    if (n === 1) {
      return {
        maxBitrate: Math.max(220_000, Math.round((boost ? 1_650_000 : 1_100_000) * netMul)),
        maxFramerate: tier === 'poor' ? 20 : 30,
        scaleResolutionDownBy: tier === 'poor' ? 1.5 : 1.0,
        degradationPreference: 'balanced'
      };
    }
    if (n <= 3) {
      return {
        maxBitrate: Math.max(200_000, Math.round((boost ? 1_150_000 : 850_000) * netMul)),
        maxFramerate: tier === 'poor' ? 18 : 30,
        scaleResolutionDownBy: tier === 'poor' ? 1.5 : 1.0,
        degradationPreference: 'balanced'
      };
    }
    if (n <= 6) {
      return {
        maxBitrate: Math.max(180_000, Math.round((boost ? 760_000 : 520_000) * netMul)),
        maxFramerate: tier === 'poor' ? 15 : 24,
        scaleResolutionDownBy: boost ? (tier === 'poor' ? 1.5 : 1.0) : (tier === 'poor' ? 1.75 : 1.25),
        degradationPreference: 'balanced'
      };
    }
    return {
      maxBitrate: Math.max(140_000, Math.round((boost ? 480_000 : 300_000) * netMul)),
      maxFramerate: tier === 'poor' ? 12 : 20,
      scaleResolutionDownBy: boost ? 1.25 : (tier === 'poor' ? 2.0 : 1.5),
      degradationPreference: 'balanced'
    };
  }

  function screenContentHintFor(presetKey) {
    // 'motion' в режимах high/max убирает рывки при прокрутке, движении курсора и видео (а 4.2–6 Мбит/с держат текст чётким);
    // 'detail' оставляем для экономного режима balanced, чтобы беречь трафик на статичных слайдах.
    return presetKey === 'balanced' ? 'detail' : 'motion';
  }

  function computeScreenEncoding(preset, peerCount, opts) {
    const p = preset || SCREEN_QUALITY_PRESETS.high;
    const n = Math.max(1, Number(peerCount) || 1);
    const tier = (opts && opts.netTier) || 'good';
    const netMul = tier === 'poor' ? 0.55 : tier === 'fair' ? 0.80 : 1.0;
    const totalBudget = p.totalBudget || p.bitrate;
    const minPeer = p.minPeerBitrate || 500_000;
    const rawBitrate = Math.max(minPeer, Math.min(p.bitrate, Math.round(totalBudget / n)));
    const maxBitrate = Math.max(360_000, Math.round(rawBitrate * netMul));
    let maxFramerate = n === 1
      ? p.maxFps
      : n === 2
        ? Math.min(p.maxFps, Math.max(p.idealFps, 45))
        : n <= 4
          ? Math.min(p.maxFps, 30)
          : n <= 6
            ? Math.min(p.maxFps, 24)
            : Math.min(p.maxFps, 18);
    if (tier === 'poor') maxFramerate = Math.min(maxFramerate, 10);
    else if (tier === 'fair') maxFramerate = Math.min(maxFramerate, 24);
    const scaleResolutionDownBy = (n >= 7 || (tier === 'poor' && n >= 3)) ? 1.5 : 1.0;
    // При 1–3 собеседниках и хорошей сети держим строгое нативное разрешение (чёткий текст/код);
    // при большей аудитории или просадке сети позволяем balanced-адаптацию без подвисаний.
    const degradationPreference = (n <= 3 && tier !== 'poor') ? 'maintain-resolution' : 'balanced';
    return { maxBitrate, maxFramerate, scaleResolutionDownBy, degradationPreference };
  }

  function setSenderParamsSafe(sender, params, fallbackEnc) {
    if (!sender || typeof sender.setParameters !== 'function') return;
    const p = sender.setParameters(params);
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        if (!fallbackEnc) return;
        try {
          const retry = sender.getParameters();
          if (!retry.encodings || !retry.encodings.length) retry.encodings = [{}];
          Object.assign(retry.encodings[0], fallbackEnc);
          delete retry.degradationPreference;
          delete retry.encodings[0].priority;
          delete retry.encodings[0].networkPriority;
          delete retry.encodings[0].scaleResolutionDownBy;
          sender.setParameters(retry).catch(() => {});
        } catch {}
      });
    }
  }

  function applyAudioSenderParams(sender) {
    if (!sender || typeof sender.getParameters !== 'function') return;
    const maxBitrate = activePeerCount() >= 5 ? 48_000 : 64_000;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      params.encodings[0].maxBitrate = maxBitrate;
      setSenderParamsSafe(sender, params, { maxBitrate });
    } catch {}
  }

  function applyCamSenderParams(sender, peerCountOverride, opts) {
    if (!sender || typeof sender.getParameters !== 'function') return;
    const prioritySpeaker = Boolean(opts && typeof opts.prioritySpeaker === 'boolean' ? opts.prioritySpeaker : isLocalPrioritySpeaker());
    const cfg = computeCamEncoding(peerCountOverride || activePeerCount(), C.screenOn, {
      prioritySpeaker,
      netTier: opts && opts.netTier
    });
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = cfg.maxBitrate;
      params.encodings[0].maxFramerate = cfg.maxFramerate;
      params.encodings[0].scaleResolutionDownBy = cfg.scaleResolutionDownBy;
      const prio = C.screenOn ? 'low' : (prioritySpeaker ? 'high' : 'medium');
      params.encodings[0].priority = prio;
      params.encodings[0].networkPriority = prio;
      params.degradationPreference = cfg.degradationPreference;
      setSenderParamsSafe(sender, params, { maxBitrate: cfg.maxBitrate, maxFramerate: cfg.maxFramerate });
    } catch {}
  }

  function applyScreenSenderParams(sender, peerCountOverride, opts) {
    if (!sender || typeof sender.getParameters !== 'function') return;
    const preset = SCREEN_QUALITY_PRESETS[C.prefs.screenQuality] || SCREEN_QUALITY_PRESETS.high;
    const cfg = computeScreenEncoding(preset, peerCountOverride || activePeerCount(), {
      netTier: opts && opts.netTier
    });
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].scaleResolutionDownBy = cfg.scaleResolutionDownBy;
      params.encodings[0].maxBitrate = cfg.maxBitrate;
      params.encodings[0].maxFramerate = cfg.maxFramerate;
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      params.degradationPreference = cfg.degradationPreference;
      setSenderParamsSafe(sender, params, { maxBitrate: cfg.maxBitrate, maxFramerate: cfg.maxFramerate });
    } catch {}
  }

  function applyEntrySenderParams(entry) {
    if (!entry) return;
    const netOpts = { netTier: entry.netTier || 'good' };
    if (entry.audioSender) applyAudioSenderParams(entry.audioSender);
    if (entry.camSender) applyCamSenderParams(entry.camSender, undefined, netOpts);
    if (entry.screenSender) applyScreenSenderParams(entry.screenSender, undefined, netOpts);
  }

  function rebalanceAllPeerEncodings() {
    for (const entry of C.peers.values()) applyEntrySenderParams(entry);
  }

  // Когда текущий пользователь становится активным докладчиком, мгновенно повышаем чёткость его камеры до HD;
  // когда замолкает — плавно возвращаем стандартный бюджет (без частых скачков).
  function maybeRebalanceSpeakerEncoding(now) {
    if (!C.joined || !C.camOn || C.screenOn || !C.peers.size) return;
    const wantBoost = isLocalPrioritySpeaker();
    if (wantBoost === C.lastSpeakerBoostState) return;
    const tNow = typeof now === 'number' ? now : Date.now();
    if (!wantBoost && tNow - (C.lastSpeakerRebalanceAt || 0) < 2500) return;
    C.lastSpeakerBoostState = wantBoost;
    C.lastSpeakerRebalanceAt = tNow;
    rebalanceAllPeerEncodings();
  }

  function applyActiveScreenConstraints() {
    const scrTr = liveTrack(C.screenStream, 'video');
    if (!scrTr) return;
    const presetKey = C.prefs.screenQuality || 'high';
    const preset = SCREEN_QUALITY_PRESETS[presetKey] || SCREEN_QUALITY_PRESETS.high;
    if ('contentHint' in scrTr) {
      try { scrTr.contentHint = screenContentHintFor(presetKey); } catch {}
    }
    if (typeof scrTr.applyConstraints === 'function') {
      const cfg = computeScreenEncoding(preset, activePeerCount());
      scrTr.applyConstraints({
        width: { ideal: preset.idealWidth, max: preset.maxWidth },
        height: { ideal: preset.idealHeight, max: preset.maxHeight },
        frameRate: { ideal: Math.min(preset.idealFps, cfg.maxFramerate), max: cfg.maxFramerate }
      }).catch(() => {});
    }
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

  function fmtDurHuman(ms) {
    const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (totalSec < 60) return `${totalSec} ${t('сек')}`;
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const sec = totalSec % 60;
    if (h > 0) return m > 0 ? `${h} ${t('ч')} ${m} ${t('мин')}` : `${h} ${t('ч')}`;
    if (m < 5 && sec > 0) return `${m} ${t('мин')} ${sec} ${t('сек')}`;
    return `${m} ${t('мин')}`;
  }

  function isHost() {
    return Boolean(C.room && M && M.user && C.room.teacherId === M.user.id);
  }

  function canUserShareScreen(uid) {
    if (!C.room || !uid) return false;
    if (uid === C.room.teacherId) return true;
    const denied = Array.isArray(C.room.screenDeniedIds) ? C.room.screenDeniedIds : [];
    if (denied.includes(uid)) return false;
    const allowed = Array.isArray(C.room.screenAllowedIds) ? C.room.screenAllowedIds : [];
    return Boolean(C.room.allowStudentScreen || allowed.includes(uid));
  }

  function canShareScreen() {
    if (!C.room || !M || !M.user) return false;
    return canUserShareScreen(M.user.id);
  }

  function isUserMicLocked(uid) {
    if (!C.room || !uid || uid === C.room.teacherId) return false;
    const blocked = Array.isArray(C.room.micBlockedIds) ? C.room.micBlockedIds : [];
    return blocked.includes(uid);
  }

  function isMyMicLocked() {
    if (!C.room || !M || !M.user) return false;
    if (isHost()) return false;
    return Boolean(C.room.micLocked || isUserMicLocked(M.user.id));
  }

  // Компактное отображение ФИО на вебках: «Фамилия Имя» без длинного отчества,
  // с авто-уточнением инициала при совпадении тёзок (полное ФИО и группа — по наведению и в меню ⋮).
  function shortFio(fio, allParticipants) {
    const clean = String(fio || '').trim().replace(/\s+/g, ' ');
    if (!clean) return '';
    const parts = clean.split(' ');
    if (parts.length === 1) return parts[0];
    let base = `${parts[0]} ${parts[1]}`;
    if (parts.length >= 3 && Array.isArray(allParticipants) && allParticipants.length > 1) {
      const baseLow = base.toLowerCase();
      let dup = 0;
      for (const p of allParticipants) {
        const pw = String((p && p.fio) || '').trim().split(/\s+/);
        if (pw.length >= 2 && `${pw[0]} ${pw[1]}`.toLowerCase() === baseLow) dup += 1;
      }
      if (dup > 1 && parts[2][0]) {
        return `${base} ${parts[2][0]}.`;
      }
    }
    if (base.length > 22 && parts[1][0]) {
      return `${parts[0]} ${parts[1][0]}.`;
    }
    return base;
  }

  function syncInCallLayout(inCall) {
    const km = document.getElementById('km');
    if (km && km.classList) km.classList.toggle('cf-in-call', Boolean(inCall));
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
    let timer = null;
    try {
      const list = await Promise.race([
        navigator.mediaDevices.enumerateDevices(),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1500); })
      ]);
      if (Array.isArray(list)) {
        C.devices.mics = list.filter(d => d.kind === 'audioinput');
        C.devices.cams = list.filter(d => d.kind === 'videoinput');
      }
    } catch {} finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* ============================== Захват медиа с надёжным fallback ============================== */
  async function acquireMic(forceDeviceId) {
    if (!forceDeviceId && liveTrack(C.audioStream, 'audio')) {
      if (M && M.user && M.user.id) attachVoiceMonitor(M.user.id, C.audioStream);
      return true;
    }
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
      { video: Object.assign({ width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 }, aspectRatio: { ideal: 16 / 9 }, frameRate: { ideal: 30, max: 30 } }, baseVid), audio: false },
      { video: Object.assign({ width: { ideal: 960, max: 1280 }, height: { ideal: 540, max: 720 }, aspectRatio: { ideal: 16 / 9 }, frameRate: { ideal: 30, max: 30 } }, baseVid), audio: false },
      { video: Object.assign({ width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 } }, devId ? { deviceId: { ideal: devId } } : {}), audio: false },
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
    const cfg = computeScreenEncoding(preset, activePeerCount());
    const targetFps = Math.min(preset.idealFps, cfg.maxFramerate);
    const attempts = [
      {
        video: {
          width: { ideal: preset.idealWidth, max: preset.maxWidth },
          height: { ideal: preset.idealHeight, max: preset.maxHeight },
          frameRate: { ideal: targetFps, max: cfg.maxFramerate },
          cursor: 'always'
        },
        audio: false,
        surfaceSwitching: 'include',
        selfBrowserSurface: 'exclude'
      },
      {
        video: {
          width: { ideal: preset.idealWidth, max: preset.maxWidth },
          height: { ideal: preset.idealHeight, max: preset.maxHeight },
          frameRate: { ideal: targetFps, max: cfg.maxFramerate },
          cursor: 'always'
        },
        audio: false
      },
      {
        video: {
          width: { ideal: preset.idealWidth, max: preset.maxWidth },
          height: { ideal: preset.idealHeight, max: preset.maxHeight },
          frameRate: { ideal: targetFps }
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
        try { if ('contentHint' in tr) tr.contentHint = screenContentHintFor(C.prefs.screenQuality || 'high'); } catch {}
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
    return C.list && Array.isArray(C.list.active) ? C.list.active.filter(r => !r.isBanned).length : 0;
  }

  function liveForSpace(ch) {
    return (C.list.active || []).find(r => r.ch === ch && r.status === 'live' && !r.isBanned) || null;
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
          if (r.isBanned) {
            return `<div class="row cf-banned-list-row" aria-disabled="true" title="${t('Преподаватель отстранил вас от этого занятия')}">
              <span class="sq cf-sq banned">${svg('ban')}</span>
              <span class="row-t">
                <span class="row-1"><b>${esc(r.title)}</b><small>${esc(timeOf(r.createdAt))}</small></span>
                <span class="row-2"><span class="row-s">${esc(tv(r.subjectTitle))}</span><span class="cf-ban-pill">${t('Отстранён')}</span></span>
              </span>
            </div>`;
          }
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
          const durMs = r.durationMs || (r.endedAt && r.createdAt ? Math.max(0, r.endedAt - r.createdAt) : 0);
          const dur = durMs ? fmtDurHuman(durMs) : '';
          const up = C.recUploads.get(r.id);
          const isUp = Boolean((up && up.status === 'uploading') || r.recordingPending);
          const recChip = r.hasRecording
            ? `<span class="cf-hist-pill rec" title="${t('Доступна запись конференции')}">${svg('download')}<span>${t('Запись')}</span></span>`
            : isUp
              ? `<span class="cf-hist-pill saving" title="${t('Запись загружается в фоне')}">${svg('clock')}<span>${up && up.status === 'uploading' ? `${up.pct}%` : t('Сохранение…')}</span></span>`
              : '';
          const sub = `${esc(tv(r.subjectTitle))}${dur ? ' · ' + esc(dur) : ''}`;
          const when = esc(whenShort(r.endedAt || r.createdAt));
          if (r.hasReport || r.canView) {
            const on = C.viewedId === r.id && !(C.joined && C.activeId === r.id);
            let statusChip = '';
            if (r.hasReport) {
              const st = r.stats;
              statusChip = st && st.invitedCount > 0
                ? `<span class="cf-hist-pill att" title="${t('Присутствовали на занятии')}">${svg('users')}<span>${st.attendedCount}/${st.invitedCount}</span></span>`
                : `<span class="cf-hist-pill muted-pill">${svg('users')}<span>${esc(String(r.peakParticipants || 0))}</span></span>`;
            } else {
              const mine = r.myAttendance;
              const mySt = mine ? mine.status : 'absent';
              const myLbl = mySt === 'present' ? t('Был') : mySt === 'partial' ? t('Частично') : t('Не был');
              const myDur = mine && mine.totalMs && mySt !== 'absent' ? ` · ${fmtDurHuman(mine.totalMs)}` : '';
              statusChip = `<span class="cf-hist-pill my ${mySt}" title="${t('Ваше присутствие')}">${svg(mySt === 'absent' ? 'x' : 'check')}<span>${esc(myLbl + myDur)}</span></span>`;
            }
            return `<a class="row cf-hcard ${on ? 'on' : ''}" href="#/conf/${encodeURIComponent(r.id)}" title="${esc(r.title)}">
              <span class="sq cf-sq done" style="--h:${hue(r.ch)}">${svg(mm.icon)}</span>
              <span class="row-t cf-hcard-t">
                <span class="row-1"><b>${esc(r.title)}</b><small>${when}</small></span>
                <span class="cf-hcard-sub">${sub}</span>
                <span class="cf-hist-meta-row">${recChip}${statusChip}</span>
              </span>
            </a>`;
          }
          return `<div class="row cf-hcard cf-hist-row" title="${esc(r.title)}">
            <span class="sq cf-sq done" style="--h:${hue(r.ch)}">${svg(mm.icon)}</span>
            <span class="row-t cf-hcard-t">
              <span class="row-1"><b>${esc(r.title)}</b><small>${when}</small></span>
              <span class="cf-hcard-sub">${sub}</span>
              <span class="cf-hist-meta-row"><span class="cf-hist-pill muted-pill">${svg('users')}<span>${esc(String(r.peakParticipants || 0))} ${t('уч.')}</span></span></span>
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

      <label class="cf-check">
        <input type="checkbox" id="cfAllowRecording" checked>
        <span>
          <b>${t('Запись конференции для студентов')}</b>
          <small>${t('После завершения запись будет доступна студентам в списке прошедших конференций. Снимите галочку, чтобы убрать запись всей презентации.')}</small>
        </span>
      </label>

      <label class="cf-check cf-check-sub" id="cfAutoRecRow">
        <input type="checkbox" id="cfAutoRecord" checked>
        <span>
          <b>${t('Начать запись сразу при входе')}</b>
          <small>${t('Можно остановить, перезапустить или отменить запись прямо во время эфира.')}</small>
        </span>
      </label>

      <div class="cf-rec-q-row" id="cfCreateRecQRow">
        <label class="lbl" for="cfCreateRecQ">${t('Качество записи')}</label>
        <select class="inp sm" id="cfCreateRecQ">
          ${Object.entries(REC_QUALITY_PRESETS).map(([k, v]) => `<option value="${k}" ${(C.prefs.recQuality || 'standard') === k ? 'selected' : ''}>${esc(t(v.label))}</option>`).join('')}
        </select>
      </div>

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
      const allowRecEl = box.querySelector('#cfAllowRecording');
      const autoRecRow = box.querySelector('#cfAutoRecRow');
      const autoRecEl = box.querySelector('#cfAutoRecord');
      const createRecQRow = box.querySelector('#cfCreateRecQRow');
      const createRecQ = box.querySelector('#cfCreateRecQ');
      const syncRecChecks = () => {
        const on = Boolean(allowRecEl && allowRecEl.checked);
        if (autoRecRow) autoRecRow.hidden = !on;
        if (createRecQRow) createRecQRow.hidden = !on;
        if (autoRecEl) {
          autoRecEl.disabled = !on;
          if (!on) autoRecEl.checked = false;
        }
      };
      if (allowRecEl) allowRecEl.onchange = syncRecChecks;
      if (createRecQ) createRecQ.onchange = () => {
        if (REC_QUALITY_PRESETS[createRecQ.value]) {
          C.prefs.recQuality = createRecQ.value;
          savePrefs();
        }
      };
      syncRecChecks();
      box.querySelector('#cfGoCreate').onclick = async () => {
        const goBtn = box.querySelector('#cfGoCreate');
        goBtn.disabled = true;
        try {
          const ch = box.querySelector('#cfSubj').value;
          const title = box.querySelector('#cfTitle').value.trim();
          const allowStudentScreen = box.querySelector('#cfAllowScreen').checked;
          const allowRecording = allowRecEl ? allowRecEl.checked : true;
          const autoRecord = Boolean(allowRecording && autoRecEl && autoRecEl.checked);
          const res = await api('/message/conf/create', {
            method: 'POST',
            body: { ch, mode, title, allowStudentScreen, allowRecording, autoRecord }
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

    syncInCallLayout(false);
    updateMiniBar();

    const main = document.getElementById('main');
    if (main) {
      main.innerHTML = `<div class="pane"><header class="pane-h"><a class="ib only-m" href="#/">${svg('back')}</a><div class="pane-t"><b>${t('Подключение к конференции…')}</b></div></header><div class="pane-b"><div class="skel big"></div></div></div>`;
    }

    await Promise.all([refreshConfs(), refreshDevices()]);
    if (C.viewedId !== confId) return;
    if (C.joined && C.activeId === confId && C.room) {
      C.shellMounted = false;
      mountActiveShell();
      patchActiveRoom();
      updateMiniBar();
      return;
    }
    const found = (C.list.active || []).find(r => r.id === confId);
    if (!found) {
      // Завершённая конференция: преподаватель видит отчёт посещаемости + запись,
      // студент предмета — только запись и своё личное время присутствия
      if (M && M.user && (M.user.role === 'teacher' || M.user.role === 'student')) {
        let cached = C.reportCache.get(confId) || null;
        if (cached && cached.userId && cached.userId !== M.user.id) cached = null;
        if (!cached) {
          try {
            const res = await api('/message/conf/report?id=' + encodeURIComponent(confId));
            if (res && res.report) {
              cached = { userId: M.user.id, role: res.role || M.user.role, report: res.report };
              C.reportCache.set(confId, cached);
            }
          } catch {}
        }
        const report = cached && cached.report ? cached.report : cached;
        const role = (cached && cached.role) || (Array.isArray(report && report.students) ? 'teacher' : M.user.role);
        if (report && C.viewedId === confId) {
          if (role === 'teacher' && Array.isArray(report.students)) {
            renderConfReport(report);
          } else if (report.myAttendance) {
            renderStudentConfView(report);
          } else {
            renderConfReport(report);
          }
          if (M.tab === 'confs' && typeof paintList === 'function') paintList();
          return;
        }
      }
      if (main) {
        main.innerHTML = `<div class="pane">
          <header class="pane-h"><a class="ib only-m" href="#/">${svg('back')}</a><div class="pane-t"><b>${t('Конференция')}</b></div></header>
          <div class="pane-b"><div class="empty">${svg('videoOff')}<b>${t('Конференция завершена или недоступна')}</b><span>${t('Выберите активную конференцию в списке слева.')}</span></div></div>
        </div>`;
      }
      return;
    }

    if (found.isBanned) {
      renderBannedScreen(found);
      return;
    }

    const host = found.teacherId === M.user.id;
    C.preMic = host || found.mode !== 'audio_lecture';
    C.preCam = false;
    renderPreJoin(found);
  }

  /* ============================== Отчёт посещаемости и аналитика завершённой конференции (для преподавателя) ============================== */
  function statusLabel(st) {
    if (st === 'present') return t('Присутствовал');
    if (st === 'partial') return t('Частично');
    return t('Отсутствовал');
  }

  function buildReportPlainText(report) {
    const st = report.stats || {};
    const students = Array.isArray(report.students) ? report.students : [];
    const lines = [
      `${report.title} (${tv(report.subjectTitle)})`,
      `${fmtDay(isoOf(report.createdAt), true)}, ${timeOf(report.createdAt)}–${timeOf(report.endedAt)} (${fmtDurHuman(report.durationMs || 0)})`,
      `${t('Посещаемость')}: ${st.attendedCount || 0} / ${st.invitedCount || 0} (${st.attendancePct || 0}%)`,
      ''
    ];
    students.forEach((s, i) => {
      const timeStr = s.status === 'absent'
        ? t('Отсутствовал')
        : `${statusLabel(s.status)} · ${fmtDurHuman(s.totalMs)} (${s.stayPct}%) · ${timeOf(s.firstJoinedAt)}–${timeOf(s.lastLeftAt)}`;
      lines.push(`${i + 1}. ${s.fio}${s.group ? ' (' + s.group + ')' : ''} — ${timeStr}`);
    });
    return lines.join('\n');
  }

  function buildReportCsv(report) {
    const students = Array.isArray(report.students) ? report.students : [];
    const cell = (v) => {
      let s = String(v == null ? '' : v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const header = [t('ФИО'), t('Группа'), t('Статус'), t('Время на встрече'), '%', t('Вход'), t('Выход'), t('Подключений'), t('Поднятых рук'), t('Сообщений')];
    const rows = students.map(s => [
      s.fio,
      s.group || '',
      statusLabel(s.status),
      s.status === 'absent' ? '0' : fmtDurHuman(s.totalMs),
      s.status === 'absent' ? '0%' : `${s.stayPct}%`,
      s.firstJoinedAt ? timeOf(s.firstJoinedAt) : '—',
      s.lastLeftAt ? timeOf(s.lastLeftAt) : '—',
      s.joinCount || 0,
      s.handsRaised || 0,
      s.chatCount || 0
    ]);
    return '\uFEFF' + [header, ...rows].map(r => r.map(cell).join(';')).join('\r\n');
  }

  function recFormatLabel(mime) {
    const m = String(mime || '').toLowerCase();
    if (m.includes('mp4')) return 'MP4';
    if (m.includes('ogg')) return 'OGG';
    return 'WEBM';
  }

  function triggerLocalBlobDownload(blob, title, mime) {
    if (!blob) return;
    try {
      const ext = recFormatLabel(mime).toLowerCase();
      const safe = String(title || 'conference').trim().slice(0, 80).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') || 'conference';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safe}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch {
      toast(t('Не удалось скачать файл'), true);
    }
  }

  function recordingCardHTML(report, isTeacherView) {
    const up = report && report.id ? C.recUploads.get(report.id) : null;
    if (up && up.status === 'uploading') {
      const pct = Math.max(0, Math.min(100, Math.round(up.pct || 0)));
      const sizeStr = up.total ? fmtSize(up.total) : '';
      return `
        <div class="cf-rep-sec cf-rec-sec" id="cfRecSec" data-rec-conf="${esc(report.id)}">
          <div class="cf-rec-dl-card uploading">
            <span class="cf-rec-file-ic uploading">${svg('video')}</span>
            <div class="cf-rec-file-info">
              <b>${t('Сохраняем запись в фоне…')}</b>
              <small id="cfRecUpText">${pct}%${sizeStr ? ' · ' + esc(sizeStr) : ''} · ${t('Конференция уже завершена, можно продолжать работу')}</small>
              <div class="cf-rec-prog"><i id="cfRecUpBar" style="width:${Math.max(4, pct)}%"></i></div>
            </div>
          </div>
        </div>
      `;
    }
    if (up && up.status === 'error') {
      return `
        <div class="cf-rep-sec cf-rec-sec" id="cfRecSec" data-rec-conf="${esc(report.id)}">
          <div class="cf-rec-dl-card err">
            <span class="cf-rec-file-ic err">${svg('videoOff')}</span>
            <div class="cf-rec-file-info">
              <b>${t('Не удалось загрузить запись на сервер')}</b>
              <small>${esc(up.error || t('Запись сохранена в браузере — попробуйте повторить загрузку или скачайте файл напрямую.'))}</small>
            </div>
            <div class="cf-rec-file-acts">
              <button type="button" class="btn pri sm" id="cfRecRetryBtn">${svg('download')}<span>${t('Повторить загрузку')}</span></button>
              <button type="button" class="btn sm" id="cfRecLocalSaveBtn">${svg('file')}<span>${t('Сохранить на устройство')}</span></button>
            </div>
          </div>
        </div>
      `;
    }
    const rec = report && report.recording;
    if (rec && rec.url) {
      const recSrc = basePath() + rec.url;
      const dlSrc = recSrc + (recSrc.includes('?') ? '&download=1' : '?download=1');
      const durText = rec.durationMs ? fmtDurHuman(rec.durationMs) : (report.durationMs ? fmtDurHuman(report.durationMs) : '');
      const sizeText = rec.size ? fmtSize(rec.size) : '';
      const fmtText = recFormatLabel(rec.mime);
      const metaParts = [durText, sizeText, fmtText].filter(Boolean).join(' · ');
      return `
        <div class="cf-rep-sec cf-rec-sec" id="cfRecSec" data-rec-conf="${esc(report.id)}">
          <div class="cf-rec-dl-card ready">
            <span class="cf-rec-file-ic">${svg('video')}</span>
            <div class="cf-rec-file-info">
              <b>${t('Запись конференции')}</b>
              <small>${esc(metaParts || t('Готово к скачиванию'))}</small>
            </div>
            <div class="cf-rec-file-acts">
              <a class="btn pri sm cf-rec-dl-btn" id="cfRecDownloadBtn" href="${esc(dlSrc)}" download>${svg('download')}<span>${t('Скачать запись')}</span></a>
              ${isTeacherView ? `<button type="button" class="btn sm cf-rec-del-btn" id="cfRepDelRecBtn" title="${t('Удалить запись')}">${svg('trash')}<span>${t('Удалить')}</span></button>` : ''}
            </div>
          </div>
        </div>
      `;
    }
    if (report && report.recordingPending) {
      return `
        <div class="cf-rep-sec cf-rec-sec" id="cfRecSec" data-rec-conf="${esc(report.id)}">
          <div class="cf-rec-dl-card uploading">
            <span class="cf-rec-file-ic uploading">${svg('clock')}</span>
            <div class="cf-rec-file-info">
              <b>${t('Запись обрабатывается')}</b>
              <small>${t('Преподаватель завершает сохранение — файл скоро появится для скачивания.')}</small>
            </div>
          </div>
        </div>
      `;
    }
    const emptyMsg = report && report.allowRecording === false
      ? t('Запись этой конференции была отключена преподавателем перед началом.')
      : t('Запись для этой конференции не сохранялась.');
    return `
      <div class="cf-rep-sec cf-rec-sec" id="cfRecSec" data-rec-conf="${esc(report && report.id || '')}">
        <div class="cf-rec-empty">
          ${svg('videoOff')}
          <span>${esc(emptyMsg)}</span>
        </div>
      </div>
    `;
  }

  function bindRecordingCard(main, report, isTeacherView) {
    if (!main || !report) return;
    const delRecBtn = main.querySelector('#cfRepDelRecBtn');
    if (delRecBtn && isTeacherView) {
      delRecBtn.onclick = () => deleteConfRecording(report.id, () => {
        const updated = Object.assign({}, report, { recording: null, recordingPending: false });
        C.reportCache.set(report.id, { role: 'teacher', report: updated });
        renderConfReport(updated);
      });
    }
    const retryBtn = main.querySelector('#cfRecRetryBtn');
    if (retryBtn) {
      retryBtn.onclick = () => {
        const up = C.recUploads.get(report.id);
        if (up && up.blob) {
          uploadRecordingInBackground(report.id, up.blob, up.durationMs, up.mime, report.title);
        }
      };
    }
    const localBtn = main.querySelector('#cfRecLocalSaveBtn');
    if (localBtn) {
      localBtn.onclick = () => {
        const up = C.recUploads.get(report.id);
        if (up && up.blob) triggerLocalBlobDownload(up.blob, report.title, up.mime);
      };
    }
  }

  function renderConfReport(report) {
    const main = document.getElementById('main');
    if (!main || !report) return;
    if (C.reportFilter.id !== report.id) {
      C.reportFilter = { id: report.id, status: 'all', group: 'all', q: '', showChat: false };
    }
    const f = C.reportFilter;
    const mm = modeMeta(report.mode);
    const durMs = report.durationMs || Math.max(0, (report.endedAt || 0) - (report.createdAt || 0));
    const st = report.stats || {
      durationMs: durMs,
      invitedCount: (report.students || []).length,
      attendedCount: (report.students || []).filter(s => s.status !== 'absent').length,
      presentCount: (report.students || []).filter(s => s.status === 'present').length,
      partialCount: (report.students || []).filter(s => s.status === 'partial').length,
      absentCount: (report.students || []).filter(s => s.status === 'absent').length,
      attendancePct: 0,
      avgStayMs: 0,
      peakParticipants: report.peakParticipants || 0,
      chatCount: (report.messages || []).length,
      reactionsCount: 0,
      handsTotal: 0,
      groupStats: []
    };
    const allStudents = Array.isArray(report.students) ? report.students : [];
    const groupStats = Array.isArray(st.groupStats) ? st.groupStats : [];
    const msgs = Array.isArray(report.messages) ? report.messages : [];
    const qNorm = String(f.q || '').trim().toLowerCase();

    const filtered = allStudents.filter(s => {
      if (f.group !== 'all' && s.group !== f.group) return false;
      if (f.status === 'attended' && s.status === 'absent') return false;
      if (f.status === 'present' && s.status !== 'present') return false;
      if (f.status === 'partial' && s.status !== 'partial') return false;
      if (f.status === 'absent' && s.status !== 'absent') return false;
      if (qNorm && !String(s.fio || '').toLowerCase().includes(qNorm) && !String(s.group || '').toLowerCase().includes(qNorm)) return false;
      return true;
    });

    const dateLabel = report.createdAt ? fmtDay(isoOf(report.createdAt), true) : '';
    const timeRange = report.createdAt && report.endedAt ? `${timeOf(report.createdAt)}–${timeOf(report.endedAt)}` : '';

    main.innerHTML = `<div class="pane cf-pane cf-report-pane" id="cfReportPane">
      <header class="pane-h">
        <a class="ib only-m" href="#/" aria-label="${t('Назад')}">${svg('back')}</a>
        <span class="sq cf-sq done" style="--h:${hue(report.ch)}">${svg(mm.icon)}</span>
        <div class="pane-t">
          <b>${esc(report.title)}</b>
          <small>${esc(tv(report.subjectTitle))} · ${esc(t(mm.short))}${dateLabel ? ' · ' + esc(dateLabel) : ''}${timeRange ? ', ' + esc(timeRange) : ''}</small>
        </div>
        <div class="cf-rep-head-acts">
          <button type="button" class="btn sm" id="cfRepCopyBtn" title="${t('Скопировать список присутствия')}">${svg('checks')}<span>${t('Копировать')}</span></button>
          <button type="button" class="btn sm" id="cfRepCsvBtn" title="${t('Скачать таблицу CSV')}">${svg('file')}<span>CSV</span></button>
        </div>
      </header>

      <div class="pane-b cf-rep-body">
        <div class="cf-rep-col">
          ${recordingCardHTML(report, true)}

          <div class="cf-rep-kpis">
            <div class="cf-kpi">
              <span class="cf-kpi-lbl">${t('Посещаемость')}</span>
              <b class="cf-kpi-val">${st.attendedCount} <small>/ ${st.invitedCount}</small></b>
              <div class="cf-rep-bar"><i style="width:${Math.max(0, Math.min(100, st.attendancePct || 0))}%"></i></div>
              <span class="cf-kpi-sub">${st.attendancePct || 0}% · ${t('не были')}: ${st.absentCount}</span>
            </div>
            <div class="cf-kpi">
              <span class="cf-kpi-lbl">${t('Длительность')}</span>
              <b class="cf-kpi-val">${esc(fmtDurHuman(durMs))}</b>
              <span class="cf-kpi-sub">${esc(timeRange || '—')}</span>
            </div>
            <div class="cf-kpi">
              <span class="cf-kpi-lbl">${t('Среднее время')}</span>
              <b class="cf-kpi-val">${st.attendedCount ? esc(fmtDurHuman(st.avgStayMs)) : '—'}</b>
              <span class="cf-kpi-sub">${t('Пик онлайн')}: ${st.peakParticipants || 0}</span>
            </div>
            <div class="cf-kpi">
              <span class="cf-kpi-lbl">${t('Активность')}</span>
              <b class="cf-kpi-val cf-kpi-act"><span>${svg('chat')} ${st.chatCount || 0}</span><small>✋ ${st.handsTotal || 0}</small></b>
              <span class="cf-kpi-sub">${t('Сообщ. в чате · поднятых рук')}</span>
            </div>
          </div>

          ${groupStats.length > 1 ? `
            <div class="cf-rep-sec">
              <div class="cf-rep-sec-h">${t('По группам')}</div>
              <div class="cf-rep-groups">
                <button type="button" class="cf-rep-chip ${f.group === 'all' ? 'on' : ''}" data-rep-grp="all">
                  <span>${t('Все группы')}</span><em>${st.attendedCount}/${st.invitedCount}</em>
                </button>
                ${groupStats.map(g => `
                  <button type="button" class="cf-rep-chip ${f.group === g.group ? 'on' : ''}" data-rep-grp="${esc(g.group)}">
                    <span>${esc(g.group)}</span><em>${g.attended}/${g.invited} · ${g.pct}%</em>
                  </button>
                `).join('')}
              </div>
            </div>
          ` : ''}

          <div class="cf-rep-sec">
            <div class="cf-rep-sec-top">
              <div class="cf-rep-sec-h">${t('Список присутствия')} (${filtered.length})</div>
              <div class="cf-rep-filters" role="tablist">
                <button type="button" class="cf-rf-btn ${f.status === 'all' ? 'on' : ''}" data-rep-st="all">${t('Все')} (${allStudents.length})</button>
                <button type="button" class="cf-rf-btn ok ${f.status === 'attended' ? 'on' : ''}" data-rep-st="attended">${t('Были')} (${st.attendedCount})</button>
                ${st.partialCount ? `<button type="button" class="cf-rf-btn warn ${f.status === 'partial' ? 'on' : ''}" data-rep-st="partial">${t('Частично')} (${st.partialCount})</button>` : ''}
                <button type="button" class="cf-rf-btn danger ${f.status === 'absent' ? 'on' : ''}" data-rep-st="absent">${t('Не были')} (${st.absentCount})</button>
              </div>
            </div>

            ${allStudents.length > 4 ? `
              <div class="cf-rep-search">
                ${svg('search')}
                <input class="inp sm" id="cfRepSearch" value="${esc(f.q)}" placeholder="${t('Поиск по имени или группе…')}" autocomplete="off">
              </div>
            ` : ''}

            <div class="cf-rep-card" id="cfRepList">
              ${filtered.length ? filtered.map(s => {
                const isAbs = s.status === 'absent';
                const acts = [];
                if (s.hadMic) acts.push(`<span class="cf-act-tag" title="${t('Включал(а) микрофон')}">${svg('mic')}</span>`);
                if (s.hadCam) acts.push(`<span class="cf-act-tag" title="${t('Включал(а) камеру')}">${svg('video')}</span>`);
                if (s.hadScreen) acts.push(`<span class="cf-act-tag" title="${t('Показывал(а) экран')}">${svg('screen')}</span>`);
                if (s.handsRaised > 0) acts.push(`<span class="cf-act-tag hand" title="${t('Поднимал(а) руку')}">✋ ${s.handsRaised}</span>`);
                if (s.chatCount > 0) acts.push(`<span class="cf-act-tag" title="${t('Сообщения в чате')}">${svg('chat')} ${s.chatCount}</span>`);
                if (s.suspended) acts.push(`<span class="cf-act-tag danger" title="${t('Отстранён от занятия')}">${svg('ban')} ${t('Отстранён')}</span>`);
                const stayLine = isAbs
                  ? `<span class="muted">${t('Не подключался к встрече')}</span>`
                  : `<span>${esc(fmtDurHuman(s.totalMs))} (${s.stayPct}%)</span> · <span class="muted">${esc(timeOf(s.firstJoinedAt))}–${esc(timeOf(s.lastLeftAt))}</span>${s.joinCount > 1 ? ` · <span class="muted">${s.joinCount} ${t('подкл.')}</span>` : ''}`;
                return `
                  <div class="cf-rep-row st-${s.status}">
                    <span class="ava sm" style="--h:${hue(s.userId)}">${initials(s.fio)}</span>
                    <div class="cf-rep-u">
                      <div class="cf-rep-u1">
                        <b>${esc(s.fio)}</b>
                        ${s.group ? `<span class="cf-rep-grp">${esc(s.group)}</span>` : ''}
                      </div>
                      <div class="cf-rep-u2">${stayLine}</div>
                      ${!isAbs ? `<div class="cf-rep-u-bar"><i style="width:${Math.max(4, Math.min(100, s.stayPct || 0))}%"></i></div>` : ''}
                    </div>
                    <div class="cf-rep-r">
                      <span class="cf-st-pill ${s.status}">${esc(statusLabel(s.status))}</span>
                      ${acts.length ? `<div class="cf-rep-acts">${acts.join('')}</div>` : ''}
                    </div>
                  </div>
                `;
              }).join('') : `<div class="empty-s">${t(allStudents.length ? 'По выбранному фильтру студентов нет.' : 'В закреплённых группах пока нет студентов.')}</div>`}
            </div>
          </div>

          ${msgs.length ? `
            <div class="cf-rep-sec">
              <button type="button" class="cf-rep-chat-tog" id="cfRepChatTog" aria-expanded="${f.showChat}">
                <span>${svg('chat')} <b>${t('Чат конференции')}</b> (${msgs.length})</span>
                <span class="cf-rep-chev ${f.showChat ? 'open' : ''}">${svg('chev')}</span>
              </button>
              ${f.showChat ? `
                <div class="cf-rep-card cf-rep-chat-box">
                  ${msgs.map(m => `
                    <div class="cf-rep-cmsg">
                      <div class="cf-rep-cmsg-h"><b>${esc(m.fio)}</b><small>${esc(timeOf(m.at))}</small></div>
                      <div class="cf-rep-cmsg-t">${md(m.text)}</div>
                    </div>
                  `).join('')}
                </div>
              ` : ''}
            </div>
          ` : ''}
        </div>
      </div>
    </div>`;

    const copyBtn = main.querySelector('#cfRepCopyBtn');
    if (copyBtn) copyBtn.onclick = async () => {
      const txt = buildReportPlainText(report);
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(txt);
          toast(t('Список присутствия скопирован'));
          return;
        }
      } catch {}
      toast(t('Не удалось скопировать — используйте экспорт CSV'), true);
    };
    const csvBtn = main.querySelector('#cfRepCsvBtn');
    if (csvBtn) csvBtn.onclick = () => {
      try {
        const csv = buildReportCsv(report);
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `attendance-${isoOf(report.createdAt || Date.now())}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      } catch {
        toast(t('Не удалось скачать файл'), true);
      }
    };
    main.querySelectorAll('[data-rep-grp]').forEach(b => {
      b.onclick = () => { C.reportFilter.group = b.dataset.repGrp; renderConfReport(report); };
    });
    main.querySelectorAll('[data-rep-st]').forEach(b => {
      b.onclick = () => { C.reportFilter.status = b.dataset.repSt; renderConfReport(report); };
    });
    const searchEl = main.querySelector('#cfRepSearch');
    if (searchEl) {
      searchEl.oninput = () => {
        const pos = searchEl.selectionStart;
        C.reportFilter.q = searchEl.value;
        renderConfReport(report);
        const nextInp = document.getElementById('cfRepSearch');
        if (nextInp) {
          nextInp.focus();
          try { if (typeof pos === 'number') nextInp.setSelectionRange(pos, pos); } catch {}
        }
      };
    }
    const chatTog = main.querySelector('#cfRepChatTog');
    if (chatTog) chatTog.onclick = () => { C.reportFilter.showChat = !C.reportFilter.showChat; renderConfReport(report); };
    bindRecordingCard(main, report, true);
  }

  /* ============================== Экран прошедшей конференции для студента (ТОЛЬКО запись и личное присутствие) ============================== */
  function renderStudentConfView(report) {
    const main = document.getElementById('main');
    if (!main || !report) return;
    const mm = modeMeta(report.mode);
    const durMs = report.durationMs || Math.max(0, (report.endedAt || 0) - (report.createdAt || 0));
    const mine = report.myAttendance || {
      status: 'absent', firstJoinedAt: 0, lastLeftAt: 0, totalMs: 0, stayPct: 0, joinCount: 0,
      hadMic: false, hadCam: false, hadScreen: false, handsRaised: 0, chatCount: 0
    };
    const isAbs = mine.status === 'absent';
    const dateLabel = report.createdAt ? fmtDay(isoOf(report.createdAt), true) : '';
    const timeRange = report.createdAt && report.endedAt ? `${timeOf(report.createdAt)}–${timeOf(report.endedAt)}` : '';
    const acts = [];
    if (mine.hadMic) acts.push(`<span class="cf-act-tag">${svg('mic')}<span>${t('Микрофон')}</span></span>`);
    if (mine.hadCam) acts.push(`<span class="cf-act-tag">${svg('video')}<span>${t('Камера')}</span></span>`);
    if (mine.hadScreen) acts.push(`<span class="cf-act-tag">${svg('screen')}<span>${t('Экран')}</span></span>`);
    if (mine.handsRaised > 0) acts.push(`<span class="cf-act-tag hand">✋ ${mine.handsRaised}</span>`);
    if (mine.chatCount > 0) acts.push(`<span class="cf-act-tag">${svg('chat')} ${mine.chatCount}</span>`);

    main.innerHTML = `<div class="pane cf-pane cf-report-pane cf-student-conf-pane" id="cfStudentConfPane">
      <header class="pane-h">
        <a class="ib only-m" href="#/" aria-label="${t('Назад')}">${svg('back')}</a>
        <span class="sq cf-sq done" style="--h:${hue(report.ch)}">${svg(mm.icon)}</span>
        <div class="pane-t">
          <b>${esc(report.title)}</b>
          <small>${esc(tv(report.subjectTitle))} · ${esc(t(mm.short))}${dateLabel ? ' · ' + esc(dateLabel) : ''}${timeRange ? ', ' + esc(timeRange) : ''}</small>
        </div>
      </header>

      <div class="pane-b cf-rep-body">
        <div class="cf-rep-col">
          ${recordingCardHTML(report, false)}

          <div class="cf-rep-sec">
            <div class="cf-rep-sec-top">
              <div class="cf-rep-sec-h">${t('Ваше присутствие')}</div>
              <span class="cf-st-pill ${mine.status}">${esc(statusLabel(mine.status))}</span>
            </div>

            <div class="cf-stu-att-card">
              <div class="cf-stu-kpis">
                <div class="cf-kpi">
                  <span class="cf-kpi-lbl">${t('Время на встрече')}</span>
                  <b class="cf-kpi-val">${isAbs ? `0 ${t('сек')}` : esc(fmtDurHuman(mine.totalMs))}</b>
                  <div class="cf-rep-bar"><i style="width:${Math.max(0, Math.min(100, mine.stayPct || 0))}%"></i></div>
                  <span class="cf-kpi-sub">${mine.stayPct || 0}% ${t('от длительности занятия')}</span>
                </div>
                <div class="cf-kpi">
                  <span class="cf-kpi-lbl">${t('Интервал присутствия')}</span>
                  <b class="cf-kpi-val">${mine.firstJoinedAt ? `${esc(timeOf(mine.firstJoinedAt))}–${esc(timeOf(mine.lastLeftAt))}` : '—'}</b>
                  <span class="cf-kpi-sub">${mine.joinCount ? `${t('Подключений')}: ${mine.joinCount}` : t('Вы не подключались к этой встрече')}</span>
                </div>
                <div class="cf-kpi">
                  <span class="cf-kpi-lbl">${t('Занятие')}</span>
                  <b class="cf-kpi-val">${esc(fmtDurHuman(durMs))}</b>
                  <span class="cf-kpi-sub">${esc(report.teacherFio || '')}</span>
                </div>
              </div>
              ${acts.length ? `<div class="cf-stu-acts">${acts.join('')}</div>` : ''}
            </div>
          </div>
        </div>
      </div>
    </div>`;
    bindRecordingCard(main, report, false);
  }

  function showRemovedBanner(opts) {
    if (!document.body) return;
    const old = document.getElementById('cfRemovedOv');
    if (old) old.remove();
    const banned = Boolean(opts && opts.banned);
    const title = String((opts && opts.title) || '').trim();
    const by = String((opts && opts.by) || '').trim();
    const ov = document.createElement('div');
    ov.id = 'cfRemovedOv';
    ov.className = 'cf-removed-ov';
    ov.innerHTML = `<div class="cf-removed-card ${banned ? 'is-banned' : 'is-kicked'}" role="alertdialog" aria-modal="true">
      <div class="cf-removed-ic">${svg(banned ? 'ban' : 'userMinus')}</div>
      <h3>${t(banned ? 'Вы отстранены от занятия' : 'Вас удалили из конференции')}</h3>
      ${title ? `<div class="cf-removed-meta"><b>${esc(title)}</b>${by ? ` · ${esc(by)}` : ''}</div>` : ''}
      <p>${t(banned
        ? 'Преподаватель отстранил вас от этого занятия. Вы отключены от эфира, повторный вход закрыт.'
        : 'Преподаватель отключил вас от текущего эфира. При необходимости вы сможете подключиться снова.')}</p>
      <button type="button" class="btn ${banned ? 'danger' : 'pri'} wide" id="cfRemovedOk">${t('Понятно')}</button>
    </div>`;
    const close = () => ov.remove();
    const okBtn = ov.querySelector('#cfRemovedOk');
    if (okBtn) okBtn.onclick = close;
    ov.onclick = (e) => { if (e.target === ov) close(); };
    document.body.appendChild(ov);
  }

  function renderBannedScreen(room) {
    const main = document.getElementById('main');
    if (!main) return;
    main.innerHTML = `<div class="pane cf-pane">
      <header class="pane-h">
        <a class="ib only-m" href="#/">${svg('back')}</a>
        <span class="sq cf-sq banned">${svg('ban')}</span>
        <div class="pane-t">
          <b>${esc(room.title)}</b>
          <small>${esc(tv(room.subjectTitle))} · ${esc(room.teacherFio)}</small>
        </div>
      </header>
      <div class="pane-b wall cf-banned-screen">
        <div class="cf-removed-card is-banned" id="cfBannedNotice" role="alert">
          <div class="cf-removed-ic">${svg('ban')}</div>
          <h3>${t('Вы отстранены от занятия')}</h3>
          <div class="cf-removed-meta"><b>${esc(room.title)}</b>${room.teacherFio ? ` · ${esc(room.teacherFio)}` : ''}</div>
          <p>${t('Преподаватель отстранил вас от этого занятия. Повторный вход в эту конференцию закрыт.')}</p>
          <a class="btn wide" href="#/">${svg('back')}<span>${t('Вернуться')}</span></a>
        </div>
      </div>
    </div>`;
  }

  function renderPreJoin(room) {
    if (room && room.isBanned) {
      renderBannedScreen(room);
      return;
    }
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
              <div><small>${t('Запись')}</small><b>${room.allowRecording === false ? t('Отключена') : room.recordingActive ? t('Идёт запись') : t('Доступна после завершения')}</b></div>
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
        const basePre = C.selectedCamId ? { deviceId: { ideal: C.selectedCamId } } : {};
        const preAttempts = [
          { video: Object.assign({ width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 }, aspectRatio: { ideal: 16 / 9 }, frameRate: { ideal: 30, max: 30 } }, basePre), audio: false },
          { video: Object.assign({ width: { ideal: 960, max: 1280 }, height: { ideal: 540, max: 720 }, frameRate: { ideal: 24, max: 30 } }, basePre), audio: false },
          { video: true, audio: false }
        ];
        let preStream = null;
        for (const c of preAttempts) {
          try {
            preStream = await navigator.mediaDevices.getUserMedia(c);
            if (liveTrack(preStream, 'video')) break;
            stopStream(preStream);
            preStream = null;
          } catch (e) {
            if (e && (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError')) throw e;
          }
        }
        if (!preStream) throw new Error('no cam');
        C.preCamStream = preStream;
        const preTr = liveTrack(C.preCamStream, 'video');
        if (preTr && 'contentHint' in preTr) { try { preTr.contentHint = 'motion'; } catch {} }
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

    const joinBtn = main.querySelector('#cfJoinNowBtn');
    if (joinBtn) joinBtn.onclick = () => joinConference(room.id);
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
        const sharedCtx = getSharedAudioContext();
        resumeAudioCtx(sharedCtx);
      if (C.preCam && C.preCamStream && liveTrack(C.preCamStream, 'video')) {
        C.camStream = C.preCamStream;
        C.preCamStream = null;
        C.camOn = true;
        const preTr = liveTrack(C.camStream, 'video');
        if (preTr) {
          try { if ('contentHint' in preTr) preTr.contentHint = 'motion'; } catch {}
          preTr.onended = () => {
            if (C.camOn) {
              C.camOn = false;
              C.camStream = null;
              syncAllPeerTracks();
              syncMyState().catch(() => {});
            }
          };
        }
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
      C.tileMenuId = '';
      C.tileMenuAnchor = null;
      C.unmuteRequest = null;
      C.pinnedId = '';
      C.mobilePage = 0;
      C.mobileGalleryOnScreen = false;
      C.screenInGrid = false;
      C.filmPage = 0;
      C.stageClean = false;
      C.stageZoom = { scale: 1, x: 0, y: 0, targetKey: '' };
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
      C.sseEverConnected = false;
      C.sseStartedAt = Date.now();
      C.lastConnPillKey = '';
      if (isMyMicLocked() && C.micOn) {
        stopStream(C.audioStream);
        C.audioStream = null;
        C.micOn = false;
        toast(t('Преподаватель запретил вам включать микрофон'), true);
      }

      connectEvents(confId);
      startTimers();
      mountActiveShell();
      patchActiveRoom();
      updateMiniBar();
      refreshConfs();
      refreshDevices();
      if (isHost() && C.room && C.room.allowRecording !== false && C.room.autoRecord && typeof MediaRecorder === 'function') {
        startConfRecording({ auto: true });
      }
    } catch (e) {
      const errMsg = String((e && e.message) || '');
      const isBan = errMsg === t('Преподаватель отстранил вас от этого занятия') || errMsg.includes('отстранил');
      stopLocalMedia();
      C.joined = false;
      C.activeId = null;
      if (isBan) {
        const listed = (C.list.active || []).find(r => r.id === confId);
        if (listed) listed.isBanned = true;
        refreshConfs();
        if (typeof refreshList === 'function') refreshList();
        if (/^#\/conf\//.test(location.hash)) location.hash = '#/';
        showRemovedBanner({
          banned: true,
          title: listed ? listed.title : '',
          by: listed ? listed.teacherFio : ''
        });
      } else {
        toast(errMsg, true);
      }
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
    if (C.rec.active) {
      if (!skipServerLeave && C.activeId && isHost()) {
        const recConfId = C.activeId;
        const recTitle = C.room ? C.room.title : '';
        try {
          const captured = await finalizeLocalRecording();
          if (captured && captured.blob && captured.blob.size >= 16) {
            uploadRecordingInBackground(recConfId, captured.blob, captured.durationMs, captured.baseMime, recTitle);
          }
        } catch {
          cleanupRecorderResources();
        }
      } else {
        cleanupRecorderResources();
      }
    }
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
    C.tileMenuId = '';
    C.tileMenuAnchor = null;
    C.unmuteRequest = null;
    C.pinnedId = '';
    syncInCallLayout(false);
    C.mobilePage = 0;
    C.mobileGalleryOnScreen = false;
    C.screenInGrid = false;
    C.filmPage = 0;
    C.stageClean = false;
    C.stageZoom = { scale: 1, x: 0, y: 0, targetKey: '' };
    C.splitRatio = 0;
    C.watchdogTick = 0;
    C.sseConnected = false;
    C.sseEverConnected = false;
    C.sseStartedAt = 0;
    C.sseBackoffMs = 1000;
    C.lastConnPillKey = '';
    C.rejoining = false;
    if (C.sseAbort) { try { C.sseAbort.abort(); } catch {} C.sseAbort = null; }
    if (C.sseTimer) { clearTimeout(C.sseTimer); C.sseTimer = null; }
    stopTimers();
    stopLocalMedia();

    for (const [uid] of C.peers) closePeer(uid);
    C.peers.clear();
    C.sigChains.clear();
    C.peerRecreateAt.clear();
    C.remoteAudio.clear();
    C.remoteCam.clear();
    C.remoteScreen.clear();
    clearAudioBin();
    clearAllAnalysers();
    C.speaking.clear();
    C.voiceLevels.clear();
    C.speakingSince.clear();
    C.remoteDcVoice.clear();
    C.remoteStatsVoice.clear();
    C.localStatsVoice = null;
    C.lastLocalAnaLvl = 0;
    C.lastDcSpkSent = { on: false, at: 0 };
    C.lastSseSpkSent = { on: false, at: 0 };
    C.dcSpkSeq = 0;
    C.voicePollAt = 0;
    C.activeSpeakerId = '';
    C.lastSpeakerId = '';
    C.liveTalkerId = '';
    C.lastSpeakerBoostState = false;
    C.lastSpeakerRebalanceAt = 0;
    C.speakerHoldUntil = 0;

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

  function showConfConfirm(title, text, btnLabel, onConfirm, extraOpt) {
    const host = document.getElementById('cfShell');
    if (!host) {
      confirmDlg(title, text, onConfirm, btnLabel);
      return;
    }
    const old = host.querySelector('.cf-confirm-ov');
    if (old) old.remove();
    const ov = document.createElement('div');
    ov.className = 'cf-confirm-ov';
    const hasExtra = Boolean(extraOpt && extraOpt.label && typeof extraOpt.onClick === 'function');
    ov.innerHTML = `<div class="cf-confirm-card ${hasExtra ? 'has-extra' : ''}" role="alertdialog" aria-modal="true">
      <b>${esc(title)}</b>
      <p>${esc(text)}</p>
      <div class="cf-confirm-acts ${hasExtra ? 'stacked' : ''}">
        <button type="button" class="btn danger cf-confirm-go" id="cfConfirmOk">${esc(btnLabel)}</button>
        ${hasExtra ? `<button type="button" class="btn cf-confirm-sub" id="cfConfirmLeave">${esc(extraOpt.label)}</button>` : ''}
        <button type="button" class="btn" id="cfConfirmCancel">${t('Отмена')}</button>
      </div>
    </div>`;
    const close = () => ov.remove();
    ov.onclick = (e) => { if (e.target === ov) close(); };
    ov.querySelector('#cfConfirmCancel').onclick = close;
    ov.querySelector('#cfConfirmOk').onclick = () => { close(); return onConfirm(); };
    if (hasExtra) {
      const subBtn = ov.querySelector('#cfConfirmLeave');
      if (subBtn) subBtn.onclick = () => { close(); return extraOpt.onClick(); };
    }
    host.appendChild(ov);
  }

  async function endConferenceForAll() {
    if (!C.room || !isHost() || C.ending) return;
    const id = C.room.id;
    const confTitle = C.room.title || '';
    const confirmMsg = C.rec.active
      ? t('Конференция завершится сразу, а запись автоматически сохранится в фоне и станет доступна для скачивания.')
      : t('Все участники будут отключены, а конференция перейдёт в список завершённых.');
    showConfConfirm(
      t('Завершить конференцию?'),
      confirmMsg,
      t('Завершить для всех'),
      async () => {
        if (C.ending) return;
        C.ending = true;
        try {
          // Мгновенно завершаем локальный рекордер (~50–150 мс без ожидания сети), чтобы конференция закрылась сразу,
          // а сама загрузка файла прошла в фоне с прогресс-баром!
          let captured = null;
          if (C.rec.active) {
            try { captured = await finalizeLocalRecording(); } catch { cleanupRecorderResources(); }
          }
          const hasPendingBlob = Boolean(captured && captured.blob && captured.blob.size >= 16);
          if (C.sseAbort) { try { C.sseAbort.abort(); } catch {} C.sseAbort = null; }
          const endRes = await api('/message/conf/end', {
            method: 'POST',
            body: { confId: id, recordingPending: hasPendingBlob }
          });
          const summary = endRes && endRes.summary ? endRes.summary : null;
          if (summary) C.reportCache.set(id, { userId: M && M.user ? M.user.id : '', role: 'teacher', report: summary });
          C.list.active = (C.list.active || []).filter(r => r.id !== id);
          if (hasPendingBlob) {
            uploadRecordingInBackground(id, captured.blob, captured.durationMs, captured.baseMime, confTitle);
          }
          toast(t(hasPendingBlob
            ? 'Конференция завершена — запись сохраняется в фоне'
            : summary ? 'Конференция завершена — отчёт о посещаемости готов' : 'Конференция завершена'));
          if (summary) {
            await leaveConference(true, true);
            C.viewedId = id;
            await refreshConfs();
            if (typeof refreshList === 'function') refreshList();
            renderConfReport(summary);
            const km = document.getElementById('km');
            if (km) km.classList.add('open');
          } else {
            await leaveConference(false, true);
          }
        } catch (e) {
          toast(e.message, true);
        } finally {
          C.ending = false;
        }
      },
      {
        label: t('Выйти без завершения'),
        onClick: () => leaveConference(false)
      }
    );
  }

  /* ============================== SSE-поток событий ============================== */
  function connectEvents(confId) {
    if (C.sseAbort) { try { C.sseAbort.abort(); } catch {} }
    if (C.sseTimer) { clearTimeout(C.sseTimer); C.sseTimer = null; }
    const ctrl = new AbortController();
    C.sseAbort = ctrl;
    if (!C.sseStartedAt) C.sseStartedAt = Date.now();

    const url = basePath() + '/api/message/conf/events?id=' + encodeURIComponent(confId);
    fetch(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + M.token, Accept: 'text/event-stream' },
      cache: 'no-store',
      signal: ctrl.signal
    }).then(async (res) => {
      if (res.status === 403 && C.joined && C.activeId === confId) {
        const errBody = await res.json().catch(() => ({}));
        const errMsg = String((errBody && errBody.error) || '');
        const isBan = errMsg === t('Преподаватель отстранил вас от этого занятия') || errMsg.includes('отстранил');
        const info = { banned: isBan, title: C.room ? C.room.title : '', by: C.room ? C.room.teacherFio : '' };
        leaveConference(false, true);
        if (isBan) showRemovedBanner(info);
        return;
      }
      if (res.status === 404 && C.joined && C.activeId === confId) {
        toast(t('Конференция завершена'));
        leaveConference(false, true);
        return;
      }
      if (!res.ok || !res.body) throw new Error('SSE ' + res.status);
      C.sseConnected = true;
      C.sseEverConnected = true;
      C.sseBackoffMs = 1000;
      patchHeaderAndDock();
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
          try { parseSseChunk(chunk); } catch (err) {
            if (typeof console !== 'undefined' && console.warn) console.warn('[KUConf] SSE event error:', err && err.message || err);
          }
        }
      }
      if (C.joined && C.activeId === confId) {
        C.sseConnected = false;
        patchHeaderAndDock();
        scheduleSseReconnect(confId);
      }
    }).catch(() => {
      if (C.joined && C.activeId === confId && !ctrl.signal.aborted) {
        C.sseConnected = false;
        patchHeaderAndDock();
        scheduleSseReconnect(confId);
      }
    });
  }

  function scheduleSseReconnect(confId) {
    if (C.sseTimer) clearTimeout(C.sseTimer);
    const delay = Math.min(5000, Math.max(1000, C.sseBackoffMs || 1000));
    C.sseBackoffMs = Math.min(5000, Math.round(delay * 1.7));
    C.sseTimer = setTimeout(() => {
      if (C.joined && C.activeId === confId) connectEvents(confId);
    }, delay);
  }

  async function rejoinAfterTimeout(confId) {
    if (!C.joined || C.activeId !== confId || C.rejoining) return;
    C.rejoining = true;
    try {
      const res = await api('/message/conf/join', {
        method: 'POST',
        body: { confId, micOn: C.micOn, camOn: C.camOn }
      });
      if (!C.joined || C.activeId !== confId) return;
      if (res && res.room) C.room = res.room;
      for (const p of (C.room && C.room.participants) || []) {
        if (p.userId === M.user.id) continue;
        const entry = ensurePeer(p.userId);
        if (entry) {
          if (p.sessionGen) entry.peerSessionGen = p.sessionGen;
          syncPeerTracks(entry, p.userId);
          routePeerRemoteTracks(p.userId, entry);
        }
      }
      patchActiveRoom();
      updateMiniBar();
    } catch (e) {
      if (!C.joined || C.activeId !== confId) return;
      const errMsg = String((e && e.message) || '');
      const isBan = errMsg === t('Преподаватель отстранил вас от этого занятия') || errMsg.includes('отстранил');
      if (isBan) {
        const info = { banned: true, title: C.room ? C.room.title : '', by: C.room ? C.room.teacherFio : '' };
        leaveConference(false, true);
        showRemovedBanner(info);
      } else if (errMsg.includes('завершена') || errMsg.includes('не найдена')) {
        toast(t('Конференция завершена'));
        leaveConference(false, true);
      }
    } finally {
      C.rejoining = false;
    }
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

  function clearPeerVoiceState(uid, keepSpeakerHistory) {
    if (!uid) return;
    C.speaking.delete(uid);
    C.speakingSince.delete(uid);
    C.remoteDcVoice.delete(uid);
    C.remoteStatsVoice.delete(uid);
    if (keepSpeakerHistory) {
      C.voiceLevels.set(uid, 0);
    } else {
      C.voiceLevels.delete(uid);
      if (C.activeSpeakerId === uid) C.activeSpeakerId = '';
      if (C.lastSpeakerId === uid) C.lastSpeakerId = '';
      if (C.liveTalkerId === uid) C.liveTalkerId = '';
      if (C.pinnedId === uid || C.pinnedId === 'screen:' + uid) C.pinnedId = '';
    }
  }

  function onSseEvent(ev, d) {
    if (!C.joined || !C.room) return;
    if (ev === 'connected' && d.room) {
      C.sseConnected = true;
      C.sseEverConnected = true;
      C.room = d.room;
      const aliveIds = new Set((C.room.participants || []).map(p => p.userId));
      // Если SSE восстановился после временного обрыва >65с и сервер уже убрал нас по таймауту — тихо перерегистрируемся!
      if (M && M.user && M.user.id && !aliveIds.has(M.user.id) && C.activeId === d.room.id) {
        rejoinAfterTimeout(C.activeId);
        return;
      }
      for (const uid of [...C.peers.keys()]) {
        if (!aliveIds.has(uid)) {
          closePeer(uid);
          C.remoteAudio.delete(uid);
          removeRemoteAudioEl(uid);
          C.remoteCam.delete(uid);
          C.remoteScreen.delete(uid);
          removeAnalyser(uid);
          clearPeerVoiceState(uid, false);
        }
      }
      for (const uid of [...C.speaking, ...C.voiceLevels.keys(), ...C.remoteDcVoice.keys(), ...C.remoteStatsVoice.keys()]) {
        if (!aliveIds.has(uid)) clearPeerVoiceState(uid, false);
      }
      if (C.activeSpeakerId && !aliveIds.has(C.activeSpeakerId)) C.activeSpeakerId = '';
      if (C.lastSpeakerId && !aliveIds.has(C.lastSpeakerId)) C.lastSpeakerId = '';
      if (C.liveTalkerId && !aliveIds.has(C.liveTalkerId)) C.liveTalkerId = '';
      if (C.pinnedId) {
        const pinUid = C.pinnedId.startsWith('screen:') ? C.pinnedId.slice(7) : C.pinnedId;
        if (!aliveIds.has(pinUid)) C.pinnedId = '';
      }
      for (const p of C.room.participants || []) {
        if (p.userId === M.user.id) continue;
        const existing = C.peers.get(p.userId);
        const genChanged = Boolean(existing && p.sessionGen && existing.peerSessionGen && p.sessionGen > existing.peerSessionGen);
        if (existing && (genChanged || existing.pc.signalingState === 'closed' || existing.pc.connectionState === 'failed')) {
          closePeer(p.userId);
        }
        const entry = ensurePeer(p.userId);
        if (entry) {
          if (p.sessionGen) entry.peerSessionGen = p.sessionGen;
          syncPeerTracks(entry, p.userId);
          routePeerRemoteTracks(p.userId, entry);
        }
      }
      patchActiveRoom();
      updateMiniBar();
      return;
    }
    if (ev === 'peer_joined' && d.peer) {
      upsertParticipant(d.peer);
      if (d.peer.userId !== M.user.id) {
        const existing = C.peers.get(d.peer.userId);
        const genChanged = Boolean(existing && d.peer.sessionGen && existing.peerSessionGen && d.peer.sessionGen > existing.peerSessionGen);
        if (existing && (genChanged || existing.pc.signalingState === 'closed' || existing.pc.connectionState === 'failed')) {
          closePeer(d.peer.userId);
        }
        const entry = ensurePeer(d.peer.userId);
        if (entry && d.peer.sessionGen) entry.peerSessionGen = d.peer.sessionGen;
      }
      patchActiveRoom();
      updateMiniBar();
      return;
    }
    if (ev === 'peer_speaking' && d.userId && d.userId !== M.user.id) {
      handlePeerVoiceSignal(d.userId, d);
      return;
    }
    if (ev === 'peer_left' && d.userId) {
      closePeer(d.userId);
      C.sigChains.delete(d.userId);
      C.peerRecreateAt.delete(d.userId);
      C.remoteAudio.delete(d.userId);
      removeRemoteAudioEl(d.userId);
      C.remoteCam.delete(d.userId);
      C.remoteScreen.delete(d.userId);
      removeAnalyser(d.userId);
      clearPeerVoiceState(d.userId, false);
      if (C.tileMenuId === d.userId) closeTileMenu();
      C.room.participants = (C.room.participants || []).filter(p => p.userId !== d.userId);
      C.room.participantCount = C.room.participants.length;
      C.room.screenSharerId = C.room.participants.find(p => p.screenOn)?.userId || '';
      syncRecAudioSources();
      patchActiveRoom();
      updateMiniBar();
      return;
    }
    if (ev === 'peer_state' && d.peer) {
      const prev = (C.room.participants || []).find(p => p.userId === d.peer.userId);
      const justRaisedHand = Boolean(d.peer.handRaised && (!prev || !prev.handRaised) && d.peer.userId !== M.user.id);
      const justStartedScreen = Boolean(d.peer.screenOn && (!prev || !prev.screenOn));
      upsertParticipant(d.peer);
      if (justRaisedHand) {
        playHandChime();
      }
      if (justStartedScreen) {
        C.mobileGalleryOnScreen = false;
        C.screenInGrid = false;
        C.filmPage = 0;
        C.pinnedId = '';
      }
      if (d.peer.micOn === false) {
        clearPeerVoiceState(d.peer.userId, true);
      }
      if (d.peer.userId !== M.user.id) {
        const prevEntry = C.peers.get(d.peer.userId);
        if (prevEntry && d.peer.sessionGen && prevEntry.peerSessionGen && d.peer.sessionGen > prevEntry.peerSessionGen) {
          closePeer(d.peer.userId);
        }
        const entry = ensurePeer(d.peer.userId);
        if (entry) {
          if (d.peer.sessionGen) entry.peerSessionGen = d.peer.sessionGen;
          entry.videoStallSince = 0;
          routePeerRemoteTracks(d.peer.userId, entry);
        }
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
      C.room.screenDeniedIds = Array.isArray(d.screenDeniedIds) ? d.screenDeniedIds : [];
      C.room.micBlockedIds = Array.isArray(d.micBlockedIds) ? d.micBlockedIds : [];
      C.room.canShareScreen = canShareScreen();
      C.room.micLocked = isMyMicLocked();
      if (C.room.micLocked) {
        C.unmuteRequest = null;
        if (C.micOn) setMic(false, true);
      }
      if (typeof d.allowRecording === 'boolean') C.room.allowRecording = d.allowRecording;
      if (typeof d.recordingActive === 'boolean') C.room.recordingActive = d.recordingActive;
      if (typeof d.recordingStartedAt === 'number') C.room.recordingStartedAt = d.recordingStartedAt;
      if (typeof d.hasRecording === 'boolean') C.room.hasRecording = d.hasRecording;
      patchActiveRoom();
      return;
    }
    if (ev === 'force_mute') {
      const locked = Boolean(d && d.locked);
      if (locked && M && M.user && M.user.id) {
        const list = Array.isArray(C.room.micBlockedIds) ? C.room.micBlockedIds : (C.room.micBlockedIds = []);
        if (!list.includes(M.user.id)) list.push(M.user.id);
        C.room.micLocked = true;
        C.unmuteRequest = null;
      }
      if (C.micOn) {
        setMic(false, true);
        toast(t(locked ? 'Преподаватель запретил вам включать микрофон' : 'Преподаватель выключил ваш микрофон'));
      } else if (locked) {
        toast(t('Преподаватель запретил вам включать микрофон'));
        patchActiveRoom();
      }
      return;
    }
    if (ev === 'mic_unlocked') {
      if (M && M.user && M.user.id && Array.isArray(C.room.micBlockedIds)) {
        C.room.micBlockedIds = C.room.micBlockedIds.filter(id => id !== M.user.id);
      }
      C.room.micLocked = false;
      toast(t('Преподаватель разрешил вам включать микрофон'));
      patchActiveRoom();
      return;
    }
    if (ev === 'request_unmute') {
      if (M && M.user && M.user.id && Array.isArray(C.room.micBlockedIds)) {
        C.room.micBlockedIds = C.room.micBlockedIds.filter(id => id !== M.user.id);
      }
      C.room.micLocked = false;
      if (!C.micOn) {
        C.unmuteRequest = { by: (d && d.by) || (C.room && C.room.teacherFio) || '' };
        renderUnmutePrompt();
      }
      return;
    }
    if (ev === 'force_stop_cam') {
      if (C.camOn) {
        stopLocalCamFromServer();
        toast(t('Преподаватель выключил вашу камеру'));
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
    if (ev === 'force_kicked') {
      const info = {
        banned: Boolean(d && d.banned),
        title: (d && d.title) || (C.room && C.room.title) || '',
        by: (d && d.by) || (C.room && C.room.teacherFio) || ''
      };
      leaveConference(false, true);
      showRemovedBanner(info);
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
        // Закрепляем mid за ролью даже при временной паузе через replaceTrack(null), чтобы камера и экран никогда не перепутались
        if (entry.camSender && tx.sender === entry.camSender) midKinds[String(tx.mid)] = 'cam';
        else if (entry.screenSender && tx.sender === entry.screenSender) midKinds[String(tx.mid)] = 'screen';
      }
    }
    return {
      trackKinds,
      streamKinds,
      midKinds,
      camOn: Boolean(C.camOn),
      screenOn: Boolean(C.screenOn),
      pcId: entry && entry.pcId ? entry.pcId : ''
    };
  }

  function enqueuePeerTask(peerId, fn) {
    if (!peerId || typeof fn !== 'function') return Promise.resolve();
    const prev = C.sigChains.get(peerId) || Promise.resolve();
    const next = prev.then(() => fn()).catch(() => {});
    C.sigChains.set(peerId, next);
    const cur = C.peers.get(peerId);
    if (cur) cur.sigChain = next;
    return next;
  }

  function sendSignal(to, type, data, meta, sourcePcId) {
    if (!C.joined || !C.activeId) return;
    const body = { confId: C.activeId, to, type, data };
    if (meta) body.meta = meta;
    const pcId = sourcePcId || (meta && typeof meta.pcId === 'string' ? meta.pcId : '');
    const isCritical = type === 'offer' || type === 'answer' || type === 'meta';
    const postOnce = () => {
      if (!C.joined || !C.activeId || body.confId !== C.activeId) return Promise.resolve();
      if (pcId) {
        const curEntry = C.peers.get(to);
        if (curEntry && curEntry.pcId && curEntry.pcId !== pcId) return Promise.resolve();
      }
      const attempt = (retryIdx) => api('/message/conf/signal', { method: 'POST', body }).catch(() => {
        if (!isCritical || retryIdx >= 2 || !C.joined || body.confId !== C.activeId) return;
        if (pcId) {
          const curEntry = C.peers.get(to);
          if (curEntry && curEntry.pcId && curEntry.pcId !== pcId) return;
        }
        const waitMs = retryIdx === 0 ? 350 : 900;
        return new Promise(r => setTimeout(r, waitMs)).then(() => {
          if (!C.joined || body.confId !== C.activeId) return;
          return attempt(retryIdx + 1);
        });
      });
      return attempt(0);
    };
    const entry = C.peers.get(to);
    if (!entry) {
      postOnce();
      return;
    }
    if (isCritical) {
      // Критичные SDP/meta строго упорядочены по очереди, чтобы offer/answer никогда не обгоняли друг друга
      entry.outSigChain = (entry.outSigChain || Promise.resolve()).then(postOnce, postOnce);
    } else {
      // ICE ждёт предыдущий offer/answer, но НЕ блокирует будущие offer/answer в outSigChain при медленной сети
      const dep = entry.outSigChain || Promise.resolve();
      dep.then(postOnce, postOnce);
    }
  }

  function flushIceBatch(peerId, entry) {
    if (!entry) return;
    if (entry.outIceTimer) { clearTimeout(entry.outIceTimer); entry.outIceTimer = null; }
    if (!entry.outIceBatch || !entry.outIceBatch.length) return;
    const batch = entry.outIceBatch.splice(0, entry.outIceBatch.length);
    if (batch.length === 1) sendSignal(peerId, 'ice', batch[0], null, entry.pcId);
    else sendSignal(peerId, 'ice_batch', { candidates: batch }, null, entry.pcId);
  }

  function queueIceCandidate(peerId, entry, cand) {
    if (!entry || !cand) return;
    entry.outIceBatch.push(cand);
    if (entry.outIceBatch.length >= 8) {
      entry.firstIceFlushed = true;
      flushIceBatch(peerId, entry);
      return;
    }
    if (!entry.outIceTimer) {
      const waitMs = entry.firstIceFlushed ? 35 : 15;
      entry.outIceTimer = setTimeout(() => {
        entry.firstIceFlushed = true;
        flushIceBatch(peerId, entry);
      }, waitMs);
    }
  }

  function hasOfferableMedia(entry) {
    const pc = entry && entry.pc;
    if (!pc) return false;
    if (entry.dc || pc.sctp) return true;
    if (entry.audioSender || entry.camSender || entry.screenSender) return true;
    if (typeof pc.getTransceivers !== 'function' && typeof pc.getSenders !== 'function') return true;
    if (typeof pc.getTransceivers === 'function' && (pc.getTransceivers() || []).length > 0) return true;
    if (typeof pc.getSenders === 'function' && (pc.getSenders() || []).length > 0) return true;
    return false;
  }

  function isPeerConnected(entry) {
    const pc = entry && entry.pc;
    if (!pc) return false;
    return pc.connectionState === 'connected'
      || pc.iceConnectionState === 'connected'
      || pc.iceConnectionState === 'completed'
      || Boolean(entry.dc && entry.dc.readyState === 'open');
  }

  function scheduleNegotiation(peerId, entry, forceIceRestart) {
    if (!entry || !entry.pc || entry.pc.signalingState === 'closed') return;
    if (forceIceRestart) entry.pendingIceRestart = true;
    if (entry.negTimer) return;
    // Вежливый пир при самом первом входе даёт 180 мс инициатору (impolite, владельцу DataChannel) отправить
    // первый offer — это полностью убирает стартовый glare и лишний второй раунд SDP.
    const delayMs = (entry.polite && !entry.pendingIceRestart && !entry.pc.remoteDescription && !entry.pc.localDescription) ? 180 : 0;
    entry.negTimer = setTimeout(() => {
      entry.negTimer = null;
      if (!C.joined || C.peers.get(peerId) !== entry) return;
      const restart = Boolean(entry.pendingIceRestart);
      entry.pendingIceRestart = false;
      // Строгая сериализация negotiatePeer и processSignal в единой очереди sigChains по peerId:
      // pc.createOffer() и pc.setRemoteDescription() никогда не выполняются одновременно.
      enqueuePeerTask(peerId, () => {
        if (!C.joined || C.peers.get(peerId) !== entry) return;
        return negotiatePeer(peerId, entry, restart);
      });
    }, delayMs);
  }

  async function negotiatePeer(peerId, entry, forceIceRestart) {
    const pc = entry && entry.pc;
    if (!C.joined || C.peers.get(peerId) !== entry || !pc || pc.signalingState === 'closed') return;
    if (entry.negTimer) { clearTimeout(entry.negTimer); entry.negTimer = null; }
    if (!hasOfferableMedia(entry)) return;
    if (entry.makingOffer || pc.signalingState !== 'stable') {
      entry.pendingNegotiation = true;
      if (forceIceRestart) entry.pendingIceRestart = true;
      return;
    }
    try {
      entry.makingOffer = true;
      entry.pendingNegotiation = false;
      entry.pendingIceRestart = false;
      entry.negotiatedVersion = entry.trackVersion || 0;
      // Чистый стандартный createOffer -> setLocalDescription(offer) без ручной правки SDP:
      // совместим с Chrome, Firefox, Safari/iOS и не ломает кросс-браузерный парсинг SDP.
      if (typeof pc.createOffer === 'function') {
        const offer = await pc.createOffer(forceIceRestart ? { iceRestart: true } : undefined);
        if (!C.joined || C.peers.get(peerId) !== entry || pc.signalingState !== 'stable') {
          entry.pendingNegotiation = true;
          if (forceIceRestart) entry.pendingIceRestart = true;
          return;
        }
        await pc.setLocalDescription(offer);
      } else {
        await pc.setLocalDescription();
      }
      if (!C.joined || C.peers.get(peerId) !== entry) return;
      if (pc.localDescription) {
        entry.lastOfferAt = Date.now();
        sendSignal(peerId, 'offer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type }, buildTrackMeta(entry), entry.pcId);
      }
    } catch (err) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[KUConf] WebRTC negotiate error:', err && err.message || err);
      }
      // Самовосстановление при повреждённом SDP/BUNDLE состоянии RTCPeerConnection (например InvalidAccessError)
      const now = Date.now();
      const lastRec = Math.max(entry.lastRecreateAt || 0, C.peerRecreateAt.get(peerId) || 0);
      if (err && err.name === 'InvalidAccessError' && C.joined && C.peers.get(peerId) === entry && now - lastRec >= 6000) {
        C.peerRecreateAt.set(peerId, now);
        closePeer(peerId);
        const fresh = ensurePeer(peerId);
        if (fresh) fresh.lastRecreateAt = now;
        return;
      }
    } finally {
      entry.makingOffer = false;
      if (C.joined && C.peers.get(peerId) === entry && pc.signalingState === 'stable' && (entry.pendingNegotiation || entry.pendingIceRestart || (entry.trackVersion || 0) !== (entry.negotiatedVersion || 0))) {
        const restart = Boolean(entry.pendingIceRestart);
        entry.pendingNegotiation = false;
        entry.pendingIceRestart = false;
        scheduleNegotiation(peerId, entry, restart);
      }
    }
  }

  function hasUnnegotiatedLocalSender(entry) {
    const pc = entry && entry.pc;
    if (!pc || pc.signalingState !== 'stable') return false;
    if (!entry.polite && entry.dc && entry.dc.readyState === 'connecting' && pc.sctp == null) {
      return true;
    }
    if (typeof pc.getTransceivers !== 'function') return false;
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

  function isSenderStopped(pc, sender) {
    if (!pc || !sender) return false;
    if (typeof pc.getSenders === 'function') {
      const senders = pc.getSenders();
      if (Array.isArray(senders) && senders.length && !senders.includes(sender)) return true;
    }
    if (typeof pc.getTransceivers !== 'function') return false;
    const txs = pc.getTransceivers() || [];
    const tx = txs.find(t => t && t.sender === sender);
    if (!tx && txs.length > 0) return true;
    return Boolean(tx && (tx.direction === 'stopped' || tx.currentDirection === 'stopped'));
  }

  // Проверяем, разрешает ли transceiver реальную отправку RTP (после replaceTrack(null) + renegotiation direction мог стать inactive/recvonly!)
  function ensureSenderTransmitting(pc, sender) {
    if (!pc || !sender || typeof pc.getTransceivers !== 'function') return false;
    const tx = (pc.getTransceivers() || []).find(t => t && t.sender === sender);
    if (!tx) return false;
    let needsNeg = false;
    if (tx.direction === 'inactive') {
      try { tx.direction = 'sendonly'; needsNeg = true; } catch {}
    } else if (tx.direction === 'recvonly') {
      try { tx.direction = 'sendrecv'; needsNeg = true; } catch {}
    }
    if (tx.mid == null) {
      needsNeg = true;
    } else if (pc.signalingState === 'stable' && tx.currentDirection && tx.currentDirection !== 'sendonly' && tx.currentDirection !== 'sendrecv') {
      needsNeg = true;
    }
    return needsNeg;
  }

  function syncPeerTracks(entry, peerId) {
    const pc = entry.pc;
    if (!pc || pc.signalingState === 'closed') return;

    const liveAudio = liveTrack(C.audioStream, 'audio');
    const wantAudio = C.micOn ? liveAudio : null;
    const wantCam = C.camOn ? liveTrack(C.camStream, 'video') : null;
    const wantScreen = C.screenOn ? liveTrack(C.screenStream, 'video') : null;
    let metaChanged = false;
    let structureChanged = false;

    if (entry.audioSender && isSenderStopped(pc, entry.audioSender)) entry.audioSender = null;
    if (entry.camSender && isSenderStopped(pc, entry.camSender)) entry.camSender = null;
    if (entry.screenSender && isSenderStopped(pc, entry.screenSender)) entry.screenSender = null;

    // Аудио: оставляем живой трек прикреплённым (с tr.enabled = false при mute — Opus DTX почти 0 кбит/с),
    // чтобы пересогласования камеры/экрана никогда не переводили аудио-transceiver в inactive/recvonly,
    // а Mute/Unmute срабатывал за 0 мс без SDP! replaceTrack(null) только если аудиотрек действительно исчез.
    if (wantAudio) {
      if (entry.audioSender && typeof entry.audioSender.replaceTrack === 'function') {
        if (entry.audioSender.track !== wantAudio) {
          entry.audioSender.replaceTrack(wantAudio).then(() => applyAudioSenderParams(entry.audioSender)).catch(() => {
            entry.audioSender = null;
            if (C.joined && C.peers.get(peerId) === entry) syncPeerTracks(entry, peerId);
          });
        }
        if (ensureSenderTransmitting(pc, entry.audioSender)) structureChanged = true;
      } else if (!entry.audioSender) {
        entry.audioSender = pc.addTrack(wantAudio, C.audioStream);
        structureChanged = true;
      }
      applyAudioSenderParams(entry.audioSender);
    } else if (entry.audioSender) {
      if (!liveAudio && entry.audioSender.track && typeof entry.audioSender.replaceTrack === 'function') {
        entry.audioSender.replaceTrack(null).catch(() => {});
      }
    }

    // Камера (отдельный стабильный sender: replaceTrack(null) вместо removeTrack убирает SDP glare и чёрные экраны при переключении!)
    if (wantCam) {
      if (entry.camSender && typeof entry.camSender.replaceTrack === 'function') {
        if (entry.camSender.track !== wantCam) {
          const pRep = entry.camSender.replaceTrack(wantCam);
          if (pRep && typeof pRep.then === 'function') {
            pRep.then(() => {
              if (!C.joined || C.peers.get(peerId) !== entry) return;
              applyCamSenderParams(entry.camSender, undefined, { netTier: entry.netTier || 'good' });
              if (peerId && pc.signalingState === 'stable') sendSignal(peerId, 'meta', { ok: true }, buildTrackMeta(entry));
            }).catch(() => {
              entry.camSender = null;
              if (C.joined && C.peers.get(peerId) === entry) syncPeerTracks(entry, peerId);
            });
          } else {
            metaChanged = true;
          }
        } else {
          applyCamSenderParams(entry.camSender, undefined, { netTier: entry.netTier || 'good' });
        }
        if (ensureSenderTransmitting(pc, entry.camSender)) structureChanged = true;
      } else if (!entry.camSender) {
        entry.camSender = pc.addTrack(wantCam, C.camStream);
        applyCamSenderParams(entry.camSender, undefined, { netTier: entry.netTier || 'good' });
        structureChanged = true;
      }
    } else if (entry.camSender) {
      if (typeof entry.camSender.replaceTrack === 'function') {
        if (entry.camSender.track) entry.camSender.replaceTrack(null).catch(() => {});
      } else {
        try { pc.removeTrack(entry.camSender); } catch {}
        entry.camSender = null;
        structureChanged = true;
      }
    }

    // Демонстрация экрана (НЕЗАВИСИМЫЙ стабильный sender — без потери разрешения и без конфликта с mid камеры!)
    if (wantScreen) {
      if (entry.screenSender && typeof entry.screenSender.replaceTrack === 'function') {
        if (entry.screenSender.track !== wantScreen) {
          const pRep = entry.screenSender.replaceTrack(wantScreen);
          if (pRep && typeof pRep.then === 'function') {
            pRep.then(() => {
              if (!C.joined || C.peers.get(peerId) !== entry) return;
              applyScreenSenderParams(entry.screenSender, undefined, { netTier: entry.netTier || 'good' });
              if (peerId && pc.signalingState === 'stable') sendSignal(peerId, 'meta', { ok: true }, buildTrackMeta(entry));
            }).catch(() => {
              entry.screenSender = null;
              if (C.joined && C.peers.get(peerId) === entry) syncPeerTracks(entry, peerId);
            });
          } else {
            metaChanged = true;
          }
        } else {
          applyScreenSenderParams(entry.screenSender, undefined, { netTier: entry.netTier || 'good' });
        }
        if (ensureSenderTransmitting(pc, entry.screenSender)) structureChanged = true;
      } else if (!entry.screenSender) {
        entry.screenSender = pc.addTrack(wantScreen, C.screenStream);
        applyScreenSenderParams(entry.screenSender, undefined, { netTier: entry.netTier || 'good' });
        structureChanged = true;
      }
    } else if (entry.screenSender) {
      if (typeof entry.screenSender.replaceTrack === 'function') {
        if (entry.screenSender.track) entry.screenSender.replaceTrack(null).catch(() => {});
      } else {
        try { pc.removeTrack(entry.screenSender); } catch {}
        entry.screenSender = null;
        structureChanged = true;
      }
    }

    if (metaChanged && peerId && pc.signalingState === 'stable') {
      sendSignal(peerId, 'meta', { ok: true }, buildTrackMeta(entry));
    }
    if (structureChanged) {
      entry.trackVersion = (entry.trackVersion || 0) + 1;
      if (peerId) {
        if (pc.signalingState === 'stable' && !entry.makingOffer) {
          scheduleNegotiation(peerId, entry);
        } else {
          entry.pendingNegotiation = true;
        }
      }
    }
  }

  function syncAllPeerTracks() {
    for (const [peerId, entry] of C.peers.entries()) syncPeerTracks(entry, peerId);
  }

  // Создаём новый MediaStream при смене трека: мутация треков внутри старого MediaStream в Safari/Firefox/Chrome часто даёт чёрный <video>!
  function setSingleTrackStream(map, peerId, track) {
    const prev = map.get(peerId);
    const prevTracks = prev && typeof prev.getTracks === 'function' ? prev.getTracks() : [];
    if (prev && prevTracks.length === 1 && prevTracks[0] === track && prevTracks[0].id === track.id) {
      return prev;
    }
    const fresh = new MediaStream([track]);
    map.set(peerId, fresh);
    return fresh;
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
    if (entry && entry.remoteTracks) {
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
    }

    for (const item of candidates.values()) {
      const tr = item && item.track;
      if (!tr || tr.readyState !== 'live') continue;
      if (tr.kind === 'audio') liveAudioTracks.push(tr);
      else if (tr.kind === 'video') liveVideoItems.push(item);
    }

    // Аудиопоток (всегда свежий MediaStream при смене трека!)
    if (liveAudioTracks.length) {
      const latest = liveAudioTracks.find(t => !t.muted) || liveAudioTracks[liveAudioTracks.length - 1];
      const aStream = setSingleTrackStream(C.remoteAudio, peerId, latest);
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
      setSingleTrackStream(C.remoteCam, peerId, camTrack);
    } else {
      C.remoteCam.delete(peerId);
    }

    if (scrTrack && (!peerInfo || peerInfo.screenOn)) {
      setSingleTrackStream(C.remoteScreen, peerId, scrTrack);
    } else {
      C.remoteScreen.delete(peerId);
    }

    syncMediaElements();
    syncRecAudioSources();
    updateMiniBar();
  }

  function handlePeerResyncRequest(peerId, entry) {
    if (!C.joined || !entry || !entry.pc || entry.pc.signalingState === 'closed') return;
    const now = Date.now();
    if (now - (entry.lastResyncReplyAt || 0) < 6000) return;
    entry.lastResyncReplyAt = now;
    syncPeerTracks(entry, peerId);
    applyEntrySenderParams(entry);
    if (entry.pc.signalingState === 'stable') {
      sendSignal(peerId, 'meta', { ok: true }, buildTrackMeta(entry));
      if (!entry.makingOffer && (hasUnnegotiatedLocalSender(entry) || (!entry.polite && entry.dc) || C.micOn || C.camOn || C.screenOn)) {
        scheduleNegotiation(peerId, entry, false);
      }
    }
  }

  function handlePeerVoiceSignal(peerId, msg) {
    if (!C.joined || !peerId || !msg || typeof msg !== 'object') return;
    const prev = C.remoteDcVoice.get(peerId);
    const seq = Number.isFinite(Number(msg.seq)) ? Number(msg.seq) : null;
    if (seq !== null && prev && typeof prev.seq === 'number' && seq < prev.seq) return;
    const on = Boolean(msg.on);
    const num = Number(msg.lvl);
    const lvl = Number.isFinite(num) ? Math.min(1, Math.max(0, num)) : (on ? 0.08 : 0);
    C.remoteDcVoice.set(peerId, {
      on,
      lvl: on ? Math.max(lvl, 0.03) : 0,
      at: Date.now(),
      seq: seq !== null ? seq : (prev && typeof prev.seq === 'number' ? prev.seq : 0)
    });
    if (!on) {
      const st = C.remoteStatsVoice.get(peerId);
      if (st) st.lvl = 0;
    }
  }

  function handlePeerDataMessage(peerId, entry, raw) {
    if (!C.joined || typeof raw !== 'string' || raw.length > 512) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'spk') {
      handlePeerVoiceSignal(peerId, msg);
      return;
    }
    if (msg.t === 'resync') {
      handlePeerResyncRequest(peerId, entry);
    }
  }

  function attachDataChannel(peerId, entry, dc) {
    if (!entry || !dc) return;
    if (entry.dc && entry.dc !== dc && entry.dc.readyState === 'open' && dc.readyState !== 'open') return;
    entry.dc = dc;
    dc.onmessage = (e) => handlePeerDataMessage(peerId, entry, e && e.data);
    dc.onopen = () => {
      if (!C.joined || entry.dc !== dc || !M || !M.user) return;
      if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = null; }
      entry.disconnectedSince = 0;
      patchHeaderAndDock();
      if (C.micOn && C.speaking.has(M.user.id) && typeof dc.send === 'function') {
        const curLvl = C.voiceLevels.get(M.user.id) || 0.08;
        C.dcSpkSeq = (C.dcSpkSeq || 0) + 1;
        try {
          dc.send(JSON.stringify({
            t: 'spk',
            on: true,
            lvl: Math.round(Math.min(1, Math.max(0.03, curLvl)) * 100) / 100,
            seq: C.dcSpkSeq
          }));
        } catch {}
      }
    };
    dc.onclose = () => { if (entry.dc === dc) entry.dc = null; };
    dc.onerror = () => {};
  }

  function broadcastLocalVoice(talking, lvl, now) {
    const tNow = typeof now === 'number' ? now : Date.now();
    const isTalking = Boolean(talking && C.micOn);
    const prev = C.lastDcSpkSent || { on: false, at: 0 };
    const outLvl = isTalking ? Math.round(Math.min(1, Math.max(0.03, lvl || 0)) * 100) / 100 : 0;
    const shouldSendDc = isTalking !== prev.on || (isTalking && tNow - prev.at >= 250);
    let seq = C.dcSpkSeq || 0;
    if (shouldSendDc) {
      C.lastDcSpkSent = { on: isTalking, at: tNow };
      seq = (C.dcSpkSeq = seq + 1);
      const payload = JSON.stringify({
        t: 'spk',
        on: isTalking,
        lvl: outLvl,
        seq
      });
      for (const entry of C.peers.values()) {
        const dc = entry && entry.dc;
        if (dc && dc.readyState === 'open' && typeof dc.send === 'function') {
          try { dc.send(payload); } catch {}
        }
      }
    }
    // Если в комнате есть участники, у которых P2P DataChannel ещё не открыт, дублируем статус речи через серверный SSE
    const myId = M && M.user ? M.user.id : '';
    const otherPeers = (C.room && Array.isArray(C.room.participants))
      ? C.room.participants.filter(p => p && p.userId && p.userId !== myId)
      : [];
    const missingDc = otherPeers.some(p => {
      const e = C.peers.get(p.userId);
      return !(e && e.dc && e.dc.readyState === 'open');
    });
    if (missingDc && C.joined && C.activeId) {
      const prevSse = C.lastSseSpkSent || { on: false, at: 0 };
      const shouldSendSse = isTalking !== prevSse.on || (isTalking && tNow - prevSse.at >= 600);
      if (shouldSendSse) {
        C.lastSseSpkSent = { on: isTalking, at: tNow };
        if (!shouldSendDc) seq = (C.dcSpkSeq = seq + 1);
        api('/message/conf/speaking', {
          method: 'POST',
          body: { confId: C.activeId, on: isTalking, lvl: outLvl, seq }
        }).catch(() => {});
      }
    }
  }

  function ensurePeer(peerId) {
    if (!C.joined || !peerId || peerId === M.user.id) return null;
    if (C.peers.has(peerId)) return C.peers.get(peerId);
    if (typeof RTCPeerConnection !== 'function') return null;

    const polite = String(M.user.id) < String(peerId);
    const rawIce = (C.room && Array.isArray(C.room.iceServers)) ? C.room.iceServers : [];
    const safeIce = rawIce.filter(s => s && (typeof s.urls === 'string' ? s.urls.trim() : Array.isArray(s.urls) && s.urls.length > 0));
    let pc;
    try {
      pc = new RTCPeerConnection({
        iceServers: safeIce,
        bundlePolicy: 'balanced',
        rtcpMuxPolicy: 'require',
        iceCandidatePoolSize: 1
      });
    } catch {
      pc = new RTCPeerConnection({ iceServers: safeIce });
    }
    const peerObj = C.room && (C.room.participants || []).find(p => p.userId === peerId);
    const entry = {
      pc,
      pcId: Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
      remotePcId: '',
      peerSessionGen: peerObj && peerObj.sessionGen ? peerObj.sessionGen : 1,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      pendingNegotiation: false,
      pendingIceRestart: false,
      negTimer: null,
      trackVersion: 0,
      negotiatedVersion: 0,
      sigChain: C.sigChains.get(peerId) || Promise.resolve(),
      outSigChain: Promise.resolve(),
      createdAt: Date.now(),
      lastOfferAt: 0,
      lastOfferRetryAt: 0,
      stuckOfferCount: 0,
      iceRestartCount: 0,
      lastRecreateAt: 0,
      disconnectTimer: null,
      lastIceRestartAt: 0,
      videoStallSince: 0,
      videoFrozen: false,
      videoFrames: { count: 0, at: 0 },
      netTier: 'good',
      netStats: { rttMs: 0, lossPct: 0, prevLost: 0, prevRecv: 0, badTicks: 0, goodTicks: 0 },
      firstIceFlushed: false,
      lastResyncAt: 0,
      lastResyncReplyAt: 0,
      lastRebindAt: 0,
      dc: null,
      muteTimers: new Map(),
      iceQueue: [],
      outIceBatch: [],
      outIceTimer: null,
      audioSender: null,
      camSender: null,
      screenSender: null,
      remoteTrackKinds: {},
      remoteStreamKinds: {},
      remoteMidKinds: {},
      remoteTracks: new Map()
    };
    C.peers.set(peerId, entry);

    const triggerIceRestart = () => {
      if (!C.joined || C.peers.get(peerId) !== entry || pc.signalingState === 'closed') return;
      const now = Date.now();
      if (now - (entry.lastIceRestartAt || 0) < 6000) return;
      entry.lastIceRestartAt = now;
      try { if (typeof pc.restartIce === 'function') pc.restartIce(); } catch {}
      scheduleNegotiation(peerId, entry, true);
    };

    const scheduleIceRecovery = (delayMs) => {
      if (entry.disconnectTimer) clearTimeout(entry.disconnectTimer);
      entry.disconnectTimer = setTimeout(() => {
        entry.disconnectTimer = null;
        if (!C.joined || C.peers.get(peerId) !== entry) return;
        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
          triggerIceRestart();
        }
      }, delayMs);
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        queueIceCandidate(peerId, entry, e.candidate.toJSON ? e.candidate.toJSON() : e.candidate);
      } else {
        flushIceBatch(peerId, entry);
      }
    };

    pc.ondatachannel = (e) => {
      if (e && e.channel) attachDataChannel(peerId, entry, e.channel);
    };

    pc.onnegotiationneeded = () => {
      if ((entry.makingOffer || entry.negTimer) && (entry.trackVersion || 0) === (entry.negotiatedVersion || 0)) return;
      scheduleNegotiation(peerId, entry);
    };

    pc.onsignalingstatechange = () => {
      if (pc.signalingState === 'stable') {
        applyEntrySenderParams(entry);
        routePeerRemoteTracks(peerId, entry);
        if ((entry.pendingNegotiation || entry.pendingIceRestart || (entry.trackVersion || 0) !== (entry.negotiatedVersion || 0) || hasUnnegotiatedLocalSender(entry)) && !entry.makingOffer) {
          const restart = Boolean(entry.pendingIceRestart);
          entry.pendingNegotiation = false;
          entry.pendingIceRestart = false;
          scheduleNegotiation(peerId, entry, restart);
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
        const mt = entry.muteTimers.get(tr.id);
        if (mt) { clearTimeout(mt); entry.muteTimers.delete(tr.id); }
        if (entry.remoteTracks.get(key)?.track === tr) entry.remoteTracks.delete(key);
        routePeerRemoteTracks(peerId, entry);
      };
      tr.onunmute = () => {
        const mt = entry.muteTimers.get(tr.id);
        if (mt) { clearTimeout(mt); entry.muteTimers.delete(tr.id); }
        entry.videoStallSince = 0;
        routePeerRemoteTracks(peerId, entry);
      };
      tr.onmute = () => {
        const mt = entry.muteTimers.get(tr.id);
        if (mt) clearTimeout(mt);
        // Небольшая задержка 1.2с защищает от мерцания при коротком микропакете, но при реальном замирании убирает чёрный кадр
        entry.muteTimers.set(tr.id, setTimeout(() => {
          entry.muteTimers.delete(tr.id);
          if (C.joined && C.peers.get(peerId) === entry && tr.muted) {
            routePeerRemoteTracks(peerId, entry);
          }
        }, 1200));
      };
      routePeerRemoteTracks(peerId, entry);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = null; }
        entry.disconnectedSince = 0;
        applyEntrySenderParams(entry);
        routePeerRemoteTracks(peerId, entry);
      } else if (pc.connectionState === 'failed') {
        if (!entry.disconnectedSince) entry.disconnectedSince = Date.now();
        if (polite) scheduleIceRecovery(2500);
        else triggerIceRestart();
      } else if (pc.connectionState === 'disconnected') {
        if (!entry.disconnectedSince) entry.disconnectedSince = Date.now();
        scheduleIceRecovery(polite ? 5500 : 3500);
      }
      patchHeaderAndDock();
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') {
        if (!entry.disconnectedSince) entry.disconnectedSince = Date.now();
        if (polite) scheduleIceRecovery(2500);
        else triggerIceRestart();
      } else if (pc.iceConnectionState === 'disconnected') {
        if (!entry.disconnectedSince) entry.disconnectedSince = Date.now();
        scheduleIceRecovery(polite ? 5500 : 3500);
      } else if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        if (entry.disconnectTimer) { clearTimeout(entry.disconnectTimer); entry.disconnectTimer = null; }
        entry.disconnectedSince = 0;
        applyEntrySenderParams(entry);
        routePeerRemoteTracks(peerId, entry);
      }
      patchHeaderAndDock();
    };

    // Инициатор открывает легковесный упорядоченный P2P DataChannel: гарантирует ICE заранее + надёжно передаёт активного докладчика и resync!
    if (!polite && typeof pc.createDataChannel === 'function') {
      try {
        const dc = pc.createDataChannel('conf', { ordered: true, maxRetransmits: 2 });
        attachDataChannel(peerId, entry, dc);
      } catch {
        try {
          const dc = pc.createDataChannel('keepalive');
          attachDataChannel(peerId, entry, dc);
        } catch {}
      }
    }

    syncPeerTracks(entry, peerId);
    // Если impolite-пир зашёл без мик/камеры, гарантируем запуск начального offer с DataChannel (схлопывается с onnegotiationneeded в 1 offer)
    if (!polite && entry.dc && pc.signalingState === 'stable' && !entry.negTimer && !entry.makingOffer) {
      scheduleNegotiation(peerId, entry);
    }
    // Масштабируем битрейт/fps существующих соединений под новое число участников в P2P-сетке
    if (C.peers.size > 1) rebalanceAllPeerEncodings();

    return entry;
  }

  function recreatePeerForIncomingOffer(peerId, incomingPcId) {
    C.peerRecreateAt.set(peerId, Date.now());
    closePeer(peerId);
    const fresh = ensurePeer(peerId);
    if (!fresh) return null;
    if (fresh.negTimer) { clearTimeout(fresh.negTimer); fresh.negTimer = null; }
    fresh.lastRecreateAt = Date.now();
    if (incomingPcId) fresh.remotePcId = incomingPcId;
    return fresh;
  }

  function handleSignal(sig) {
    if (!sig || !sig.from || !sig.type) return Promise.resolve();
    if (!ensurePeer(sig.from)) return Promise.resolve();

    // Последовательно обрабатываем все сигналы по peerId (не по старой ссылке entry):
    // при пересоздании PC queued ICE-кандидаты попадают уже в новый PC, а не теряются!
    return enqueuePeerTask(sig.from, () => {
      if (!C.joined) return;
      const cur = ensurePeer(sig.from);
      if (!cur) return;
      return processSignal(sig, cur);
    });
  }

  async function processSignal(sig, entry) {
    if (!C.joined || C.peers.get(sig.from) !== entry) return;
    // Если собеседник пересоздал свой RTCPeerConnection (перезагрузка вкладки, переподключение, watchdog) —
    // синхронно сбрасываем и наш старый PC до setRemoteDescription, чтобы не ловить ошибку несовпадения m-lines!
    const incomingPcId = sig.meta && typeof sig.meta.pcId === 'string' ? sig.meta.pcId : '';
    if (sig.type === 'offer' && incomingPcId && entry.remotePcId && incomingPcId !== entry.remotePcId && !sig._retriedReset) {
      const fresh = recreatePeerForIncomingOffer(sig.from, incomingPcId);
      if (!fresh) return;
      sig._retriedReset = true;
      return processSignal(sig, fresh);
    }
    if (incomingPcId && !entry.remotePcId) entry.remotePcId = incomingPcId;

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
        // Объединяем midKinds вместо затирания: пустой midKinds из раннего ответа не сбросит уже известные mid камеры/экрана!
        Object.assign(entry.remoteMidKinds, sig.meta.midKinds);
      }
      // Синхронизируем camOn/screenOn из метаданных, если SSE peer_state задержался или потерялся при переподключении
      const peerInfo = C.room && (C.room.participants || []).find(p => p.userId === sig.from);
      if (peerInfo) {
        let stateFixed = false;
        if (typeof sig.meta.camOn === 'boolean' && sig.meta.camOn !== Boolean(peerInfo.camOn)) {
          peerInfo.camOn = sig.meta.camOn;
          stateFixed = true;
        }
        if (typeof sig.meta.screenOn === 'boolean' && sig.meta.screenOn !== Boolean(peerInfo.screenOn)) {
          peerInfo.screenOn = sig.meta.screenOn;
          if (sig.meta.screenOn) C.room.screenSharerId = sig.from;
          else if (C.room.screenSharerId === sig.from) C.room.screenSharerId = '';
          stateFixed = true;
        }
        if (stateFixed) patchStageAndGrid();
      }
    }

    if (sig.type === 'meta') {
      if (sig.data && sig.data.resync) handlePeerResyncRequest(sig.from, entry);
      routePeerRemoteTracks(sig.from, entry);
      return;
    }

    try {
      if (sig.type === 'offer' || sig.type === 'answer') {
        const desc = { type: sig.data.type || sig.type, sdp: sig.data.sdp };
        const offerCollision = desc.type === 'offer' && (entry.makingOffer || pc.signalingState !== 'stable');
        entry.ignoreOffer = !polite && offerCollision;
        if (entry.ignoreOffer) return;

        // Если пришёл входящий offer и мы его принимаем — отменяем ещё не стартовавший локальный negTimer,
        // чтобы после ответа не было glare и лишнего раунда SDP
        if (desc.type === 'offer' && entry.negTimer) {
          clearTimeout(entry.negTimer);
          entry.negTimer = null;
        }

        // Если вежливый пир откатил свой offer (glare) — после ответа обязательно пересогласуем свои треки!
        if (polite && offerCollision) entry.pendingNegotiation = true;

        try {
          await pc.setRemoteDescription(desc);
        } catch (srdErr) {
          const canRecreate = !sig._retriedReset && !isPeerConnected(entry) && (Date.now() - (C.peerRecreateAt.get(sig.from) || 0) >= 8000);
          if (polite && desc.type === 'offer' && pc.signalingState === 'have-local-offer') {
            try {
              await pc.setRemoteDescription({ type: 'rollback' });
              await pc.setRemoteDescription(desc);
            } catch (rbErr) {
              if (canRecreate) {
                const fresh = recreatePeerForIncomingOffer(sig.from, incomingPcId);
                if (fresh) {
                  sig._retriedReset = true;
                  return processSignal(sig, fresh);
                }
              }
              throw rbErr;
            }
          } else if (desc.type === 'offer' && canRecreate) {
            // Защита от несовпадения порядка m-lines при рассинхронизации пиров (с кулдауном от цикла пересозданий)
            const fresh = recreatePeerForIncomingOffer(sig.from, incomingPcId);
            if (fresh) {
              sig._retriedReset = true;
              return processSignal(sig, fresh);
            }
            throw srdErr;
          } else {
            throw srdErr;
          }
        }
        if (desc.type === 'offer') {
          syncPeerTracks(entry, sig.from);
          if (typeof pc.createAnswer === 'function') {
            const ans = await pc.createAnswer();
            if (!C.joined || C.peers.get(sig.from) !== entry || pc.signalingState !== 'have-remote-offer') return;
            await pc.setLocalDescription(ans);
          } else {
            await pc.setLocalDescription();
          }
          if (!C.joined || C.peers.get(sig.from) !== entry) return;
          // Если все локальные треки уже вошли в отправленный answer — не запускаем лишний второй раунд offer!
          if (!offerCollision && !hasUnnegotiatedLocalSender(entry)) {
            entry.negotiatedVersion = entry.trackVersion || 0;
          }
          if (pc.localDescription) {
            sendSignal(sig.from, 'answer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type }, buildTrackMeta(entry), entry.pcId);
          }
        }
        while (entry.iceQueue.length) {
          const cand = entry.iceQueue.shift();
          try { await pc.addIceCandidate(cand); } catch {}
        }
        routePeerRemoteTracks(sig.from, entry);
        if (pc.signalingState === 'stable') applyEntrySenderParams(entry);
        if (pc.signalingState === 'stable' && (entry.pendingNegotiation || entry.pendingIceRestart || (entry.trackVersion || 0) !== (entry.negotiatedVersion || 0) || hasUnnegotiatedLocalSender(entry)) && !entry.makingOffer) {
          const restart = Boolean(entry.pendingIceRestart);
          entry.pendingNegotiation = false;
          entry.pendingIceRestart = false;
          scheduleNegotiation(sig.from, entry, restart);
        }
      } else if (sig.type === 'ice') {
        if (!pc.remoteDescription) {
          entry.iceQueue.push(sig.data);
        } else {
          try { await pc.addIceCandidate(sig.data); } catch {}
        }
      } else if (sig.type === 'ice_batch' && Array.isArray(sig.data && sig.data.candidates)) {
        // Обрабатываем каждый ICE-кандидат независимо: один устаревший ufrag после rollback не должен отбрасывать весь пакет!
        for (const cand of sig.data.candidates) {
          if (!pc.remoteDescription) {
            entry.iceQueue.push(cand);
          } else {
            try { await pc.addIceCandidate(cand); } catch {}
          }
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
    if (entry.negTimer) { clearTimeout(entry.negTimer); entry.negTimer = null; }
    if (entry.outIceTimer) { clearTimeout(entry.outIceTimer); entry.outIceTimer = null; }
    if (entry.muteTimers) {
      for (const tm of entry.muteTimers.values()) clearTimeout(tm);
      entry.muteTimers.clear();
    }
    if (entry.dc) { try { entry.dc.close(); } catch {} entry.dc = null; }
    try { entry.pc.close(); } catch {}
    C.peers.delete(peerId);
    if (C.joined && C.peers.size) rebalanceAllPeerEncodings();
  }

  /* ============================== Управление микрофоном, камерой, экраном, рукой, реакциями ============================== */
  async function syncMyState() {
    if (!C.joined || !C.activeId) return;
    const seq = (C.stateSyncSeq = (C.stateSyncSeq || 0) + 1);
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
    if (seq !== C.stateSyncSeq) return;
    if (res && res.self) upsertParticipant(res.self);
    patchActiveRoom();
    updateMiniBar();
  }

  async function setMic(on, fromServer) {
    if (on && !fromServer && isMyMicLocked()) {
      toast(t('Преподаватель запретил вам включать микрофон'), true);
      return;
    }
    if (on && C.busyMic && !fromServer) return;
    if (on) {
      C.busyMic = true;
      try {
        const sharedCtx = getSharedAudioContext();
        resumeAudioCtx(sharedCtx);
        const okMic = await acquireMic();
        if (!okMic) {
          toast(t('Нет доступа к микрофону. Разрешите микрофон в браузере.'), true);
          return;
        }
        C.audioStream.getAudioTracks().forEach(tr => { tr.enabled = true; });
        C.micOn = true;
        C.unmuteRequest = null;
      } finally {
        C.busyMic = false;
      }
    } else {
      if (C.audioStream) C.audioStream.getAudioTracks().forEach(tr => { tr.enabled = false; });
      C.micOn = false;
      if (M && M.user && M.user.id) {
        C.speaking.delete(M.user.id);
        C.speakingSince.delete(M.user.id);
        C.voiceLevels.set(M.user.id, 0);
        if (C.liveTalkerId === M.user.id) C.liveTalkerId = '';
      }
      C.localStatsVoice = null;
      broadcastLocalVoice(false, 0, Date.now());
    }
    if (C.room && Array.isArray(C.room.participants) && M && M.user && M.user.id) {
      const me = C.room.participants.find(p => p.userId === M.user.id);
      if (me) me.micOn = C.micOn;
    }
    syncAllPeerTracks();
    syncRecAudioSources();
    patchActiveRoom();
    updateMiniBar();
    if (!fromServer) {
      try { await syncMyState(); } catch (e) { if (e && e.message) toast(e.message, true); }
    }
  }

  function stopLocalCamFromServer() {
    stopStream(C.camStream);
    C.camStream = null;
    C.camOn = false;
    if (C.room && Array.isArray(C.room.participants) && M && M.user && M.user.id) {
      const me = C.room.participants.find(p => p.userId === M.user.id);
      if (me) me.camOn = false;
    }
    syncAllPeerTracks();
    patchActiveRoom();
    updateMiniBar();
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
      // Мгновенно показываем свою камеру локально (0 мс ожидания сети) и параллельно отправляем состояние и трек собеседникам
      if (C.room && Array.isArray(C.room.participants) && M && M.user && M.user.id) {
        const me = C.room.participants.find(p => p.userId === M.user.id);
        if (me) me.camOn = C.camOn;
      }
      patchActiveRoom();
      updateMiniBar();
      const statePromise = syncMyState().catch((e) => { if (e && e.message) toast(e.message, true); });
      syncAllPeerTracks();
      await statePromise;
    } finally {
      C.busyCam = false;
    }
  }

  async function switchCameraDevice() {
    if (!C.camOn || C.busyCam) return;
    await refreshDevices();
    const cams = C.devices.cams || [];
    if (cams.length < 2) return;
    const idx = cams.findIndex(d => d.deviceId === C.selectedCamId);
    const next = cams[(idx + 1) % cams.length];
    if (!next || !next.deviceId) return;
    C.busyCam = true;
    try {
      C.selectedCamId = next.deviceId;
      const okCam = await acquireCam(next.deviceId);
      if (okCam) {
        syncAllPeerTracks();
        syncMediaElements();
        toast(t('Камера переключена'));
      }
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
      C.screenInGrid = false;
      C.filmPage = 0;
      C.pinnedId = '';
      vTrack.onended = () => {
        if (C.screenOn) stopScreenShare(false);
      };
      try {
        // Запускаем WebRTC-отправку экрана сразу, не дожидаясь HTTP-ответа /state — экономит ~150–300 мс на старте демки
        const stateSync = syncMyState();
        syncAllPeerTracks();
        rebalanceAllPeerEncodings();
        await stateSync;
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
    rebalanceAllPeerEncodings();
    if (!fromServer) {
      try { await syncMyState(); } catch {}
    } else {
      patchActiveRoom();
      updateMiniBar();
    }
  }

  /* ============================== Запись конференции (оптимизированный размер: 720p/15fps + моно-звук + адаптивный FPS) ============================== */
  function getRecPreset() {
    return REC_QUALITY_PRESETS[C.prefs.recQuality] || REC_QUALITY_PRESETS.standard;
  }

  function pickRecordingMime(presetKey) {
    if (typeof MediaRecorder !== 'function') return '';
    // Для режима «Эконом» максимальное сжатие даёт VP9+Opus; для «Стандарт»/«Высокое» приоритетен универсальный аппаратный H.264/MP4, а затем VP9 (на 35–45% компактнее VP8 при 720p/15fps)
    const list = presetKey === 'compact'
      ? [
          'video/webm;codecs=vp9,opus',
          'video/mp4;codecs=avc1.4d002a,mp4a.40.2',
          'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
          'video/mp4',
          'video/webm;codecs=h264,opus',
          'video/webm;codecs=vp8,opus',
          'video/webm'
        ]
      : [
          'video/mp4;codecs=avc1.4d002a,mp4a.40.2',
          'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
          'video/mp4',
          'video/webm;codecs=vp9,opus',
          'video/webm;codecs=h264,opus',
          'video/webm;codecs=vp8,opus',
          'video/webm'
        ];
    for (const m of list) {
      try {
        if (typeof MediaRecorder.isTypeSupported !== 'function' || MediaRecorder.isTypeSupported(m)) return m;
      } catch {}
    }
    return '';
  }

  function syncRecAudioSources() {
    const rec = C.rec;
    if (!rec || !rec.active || !rec.mixCtx || !rec.mixDest) return;
    if (rec.mixCtx.state === 'suspended') rec.mixCtx.resume().catch(() => {});
    const wanted = new Map();
    const myTr = C.micOn ? liveTrack(C.audioStream, 'audio') : null;
    if (myTr && C.audioStream) wanted.set('local', { stream: C.audioStream, trackId: myTr.id });
    for (const [uid, st] of C.remoteAudio.entries()) {
      const tr = liveTrack(st, 'audio');
      if (tr) wanted.set('remote:' + uid, { stream: st, trackId: tr.id });
    }
    for (const [key, item] of [...rec.mixSources.entries()]) {
      const next = wanted.get(key);
      if (!next || next.trackId !== item.trackId) {
        try { item.src.disconnect(); } catch {}
        rec.mixSources.delete(key);
      }
    }
    for (const [key, next] of wanted.entries()) {
      if (rec.mixSources.has(key)) continue;
      try {
        const src = rec.mixCtx.createMediaStreamSource(next.stream);
        src.connect(rec.mixDest);
        rec.mixSources.set(key, { trackId: next.trackId, src });
      } catch {}
    }
  }

  function cleanupRecorderResources() {
    const rec = C.rec;
    if (!rec) return;
    if (rec.drawTimer) { clearInterval(rec.drawTimer); rec.drawTimer = null; }
    if (rec.stream) { stopStream(rec.stream); rec.stream = null; }
    if (rec.mixSources) {
      for (const item of rec.mixSources.values()) { try { item.src.disconnect(); } catch {} }
      rec.mixSources.clear();
    }
    if (rec.keepAliveOsc) { try { rec.keepAliveOsc.stop(); rec.keepAliveOsc.disconnect(); } catch {} rec.keepAliveOsc = null; }
    if (rec.mixCtx) { try { rec.mixCtx.close(); } catch {} rec.mixCtx = null; }
    rec.mixDest = null;
    rec.canvas = null;
    rec.ctx2d = null;
    rec.recorder = null;
    rec.chunks = [];
    rec.active = false;
    rec.startedAt = 0;
  }

  function drawRecCard(ctx, x, y, w, h, p, vidEl, fitMode) {
    const k = Math.max(0.6, Math.min(1.2, (ctx.canvas ? ctx.canvas.width : 1280) / 1920));
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, w, h, Math.round(16 * k));
    else ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.fillStyle = '#18202a';
    ctx.fillRect(x, y, w, h);

    const hasFrame = Boolean(vidEl && !vidEl.hidden && vidEl.videoWidth > 0 && vidEl.videoHeight > 0);
    if (hasFrame) {
      const vw = vidEl.videoWidth;
      const vh = vidEl.videoHeight;
      const scale = fitMode === 'contain' ? Math.min(w / vw, h / vh) : Math.max(w / vw, h / vh);
      const dw = vw * scale;
      const dh = vh * scale;
      const dx = x + (w - dw) / 2;
      const dy = y + (h - dh) / 2;
      try { ctx.drawImage(vidEl, dx, dy, dw, dh); } catch {}
    } else if (p) {
      const cx = x + w / 2;
      const cy = y + h / 2 - Math.round(14 * k);
      const r = Math.max(24, Math.min(w, h) * 0.16);
      ctx.fillStyle = `hsl(${hue(p.userId)}, 52%, 42%)`;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${Math.round(r * 0.72)}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const words = String(p.fio || '?').trim().split(/\s+/);
      const ini = (((words[1] || '')[0] || '') + ((words[0] || '?')[0])).toUpperCase();
      ctx.fillText(ini, cx, cy + 1);
      ctx.font = `600 ${Math.max(13, Math.round(r * 0.32))}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,.92)';
      const recPeople = (C.room && C.room.participants) || [];
      ctx.fillText(shortFio(p.fio, recPeople).slice(0, 26), cx, cy + r + Math.round(28 * k));
    }

    if (p) {
      const speaking = C.speaking.has(p.userId);
      ctx.strokeStyle = speaking ? '#22c55e' : 'rgba(255,255,255,.12)';
      ctx.lineWidth = speaking ? Math.max(3, Math.round(5 * k)) : 2;
      ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
      if (hasFrame) {
        const recPeople = (C.room && C.room.participants) || [];
        const label = shortFio(p.fio, recPeople).slice(0, 24);
        const fontPx = Math.max(12, Math.round(18 * k));
        const boxH = Math.round(30 * k);
        const padX = Math.round(12 * k);
        ctx.font = `600 ${fontPx}px system-ui, -apple-system, sans-serif`;
        const tw = Math.min(w - padX * 2, ctx.measureText(label).width + Math.round(22 * k));
        ctx.fillStyle = 'rgba(15,20,25,.68)';
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') ctx.roundRect(x + padX, y + h - boxH - padX, tw, boxH, Math.round(8 * k));
        else ctx.rect(x + padX, y + h - boxH - padX, tw, boxH);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x + padX + Math.round(11 * k), y + h - padX - boxH / 2);
      }
    }
    ctx.restore();
  }

  function hasLiveVideoForRec() {
    const stageVid = document.getElementById('cfStageVideo');
    if (stageVid && !stageVid.hidden && stageVid.videoWidth > 0) return true;
    const shell = document.getElementById('cfShell');
    if (shell && typeof shell.querySelectorAll === 'function') {
      for (const v of shell.querySelectorAll('video')) {
        if (v && !v.hidden && v.videoWidth > 0) return true;
      }
    }
    return false;
  }

  function drawRecFrame(force) {
    const rec = C.rec;
    if (!rec || !rec.active || !rec.ctx2d || !rec.canvas || !C.room) return;
    const now = Date.now();
    // Адаптивный FPS: когда нет живых камер и демки (только статика/аватары), рисуем 2 кадра/с вместо 15 —
    // кодек сжимает статику в разы сильнее и снижает нагрузку на ноутбук!
    const liveVid = hasLiveVideoForRec();
    if (!force && !liveVid && rec.lastDrawAt && now - rec.lastDrawAt < 500) return;
    rec.lastDrawAt = now;

    const ctx = rec.ctx2d;
    const W = rec.canvas.width;
    const H = rec.canvas.height;
    const k = W / 1920;
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#0f1419';
    ctx.fillRect(0, 0, W, H);

    const people = sortedParticipants();
    const sharer = people.find(p => p.screenOn) || null;
    const stageVid = document.getElementById('cfStageVideo');
    const stageTarget = stageVid && stageVid.dataset ? (stageVid.dataset.stageTarget || '') : '';
    const stageHasFrame = Boolean(stageVid && !stageVid.hidden && stageVid.videoWidth > 0);
    const gridScrVid = sharer ? document.querySelector(`video[data-cf-scr-vid="${CSS.escape(sharer.userId)}"]`) : null;
    const activeScrVid = (sharer && stageTarget.startsWith('screen:') && stageHasFrame)
      ? stageVid
      : (gridScrVid && !gridScrVid.hidden && gridScrVid.videoWidth > 0 ? gridScrVid : null);

    if (sharer && activeScrVid) {
      drawRecCard(ctx, 0, 0, W, H, null, activeScrVid, 'contain');
      // Аккуратный PiP камеры докладчика/демонстрирующего в правом нижнем углу (пропорционально разрешению записи)
      const recSpkId = (C.liveTalkerId && C.speaking.has(C.liveTalkerId)) ? C.liveTalkerId : C.activeSpeakerId;
      const spk = people.find(p => p.userId === recSpkId && p.camOn) || (sharer.camOn ? sharer : null);
      if (spk) {
        const pipVid = document.querySelector(`video[data-cf-vid="${CSS.escape(spk.userId)}"]`);
        if (pipVid && !pipVid.hidden && pipVid.videoWidth > 0) {
          const pw = Math.round(320 * k);
          const ph = Math.round(180 * k);
          const pm = Math.round(24 * k);
          drawRecCard(ctx, W - pw - pm, H - ph - pm, pw, ph, spk, pipVid, 'cover');
        }
      }
    } else if (stageTarget.startsWith('cam:')) {
      const uid = stageTarget.slice(4);
      const sp = people.find(p => p.userId === uid) || people[0];
      const pad = Math.round(22 * k);
      const topPad = Math.round(70 * k);
      drawRecCard(ctx, pad, topPad, W - pad * 2, H - topPad - pad, sp, stageHasFrame ? stageVid : null, 'cover');
    } else {
      const shown = people.slice(0, 9);
      const n = Math.max(1, shown.length);
      const cols = n === 1 ? 1 : n <= 4 ? 2 : 3;
      const rows = Math.ceil(n / cols);
      const pad = Math.round(22 * k);
      const topPad = Math.round(70 * k);
      const gap = Math.round(14 * k);
      const cellW = (W - pad * 2 - gap * (cols - 1)) / cols;
      const cellH = (H - topPad - pad - gap * (rows - 1)) / rows;
      shown.forEach((p, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const cx = pad + col * (cellW + gap);
        const cy = topPad + row * (cellH + gap);
        const vid = document.querySelector(`video[data-cf-vid="${CSS.escape(p.userId)}"]`);
        drawRecCard(ctx, cx, cy, cellW, cellH, p, vid, 'cover');
      });
    }

    // Статичный заголовок без тикающих секунд: не перерисовывает макроблоки каждую секунду на статичных слайдах,
    // благодаря чему VBR-кодек экономит десятки мегабайт на длинных лекциях!
    const title = String(C.room.title || '').slice(0, 56);
    const barText = `● REC${title ? '  ·  ' + title : ''}`;
    const fontPx = Math.max(14, Math.round(21 * k));
    const bh = Math.round(40 * k);
    const bx = Math.round(22 * k);
    const by = Math.round(16 * k);
    ctx.font = `600 ${fontPx}px system-ui, -apple-system, sans-serif`;
    const bw = Math.min(W - bx * 2, ctx.measureText(barText).width + Math.round(36 * k));
    ctx.fillStyle = 'rgba(15,20,25,.76)';
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(bx, by, bw, bh, Math.round(bh / 2));
    else ctx.rect(bx, by, bw, bh);
    ctx.fill();
    ctx.fillStyle = '#f87171';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('●', bx + Math.round(16 * k), by + bh / 2);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(`REC${title ? '  ·  ' + title : ''}`, bx + Math.round(38 * k), by + bh / 2);
  }

  async function startConfRecording(opts) {
    const auto = Boolean(opts && opts.auto);
    if (!C.joined || !C.room || !isHost() || C.rec.active || C.rec.uploading) return false;
    if (C.room.allowRecording === false) {
      if (!auto) toast(t('Запись для этой конференции отключена'), true);
      return false;
    }
    const presetKey = REC_QUALITY_PRESETS[C.prefs.recQuality] ? C.prefs.recQuality : 'standard';
    const preset = getRecPreset();
    const mime = pickRecordingMime(presetKey);
    const canvas = document.createElement('canvas');
    if (!mime || !canvas || typeof canvas.captureStream !== 'function') {
      if (!auto) toast(t('Запись конференции не поддерживается в этом браузере'), true);
      return false;
    }
    // Оптимизированный размер записи: по умолчанию 1280×720 @ 15 fps (~800 кбит/с + моно-речь 48 кбит/с) —
    // в 6–10× легче прежних 6 Мбит/с при сохранении чёткого текста слайдов и полной 90-минутной лекции в рамках лимита 500 МБ!
    canvas.width = preset.width;
    canvas.height = preset.height;
    const ctx2d = canvas.getContext && canvas.getContext('2d', { alpha: false });
    if (!ctx2d) {
      if (!auto) toast(t('Не удалось запустить запись'), true);
      return false;
    }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      let mixCtx = null;
      let mixDest = null;
      let keepAliveOsc = null;
      if (AC) {
        mixCtx = new AC();
        if (mixCtx.state === 'suspended') mixCtx.resume().catch(() => {});
        mixDest = mixCtx.createMediaStreamDestination();
        // Моно-канал для речи экономит до 60% веса аудио без потери разборчивости голоса
        try {
          mixDest.channelCount = 1;
          mixDest.channelCountMode = 'explicit';
        } catch {}
        // Тихий осциллятор держит аудиотрек живым даже когда все микрофоны выключены
        const osc = mixCtx.createOscillator();
        const gain = mixCtx.createGain();
        gain.gain.value = 0.00001;
        osc.connect(gain);
        gain.connect(mixDest);
        osc.start();
        keepAliveOsc = osc;
      }

      C.rec.canvas = canvas;
      C.rec.ctx2d = ctx2d;
      C.rec.mixCtx = mixCtx;
      C.rec.mixDest = mixDest;
      C.rec.keepAliveOsc = keepAliveOsc;
      C.rec.mixSources = new Map();
      C.rec.chunks = [];
      C.rec.mime = mime;
      C.rec.startedAt = Date.now();
      C.rec.lastDrawAt = 0;
      C.rec.active = true;

      drawRecFrame(true);
      syncRecAudioSources();

      const canvasStream = canvas.captureStream(preset.fps);
      const tracks = [...canvasStream.getVideoTracks()];
      if (mixDest && mixDest.stream) {
        for (const atr of mixDest.stream.getAudioTracks()) tracks.push(atr);
      }
      const combined = new MediaStream(tracks);
      C.rec.stream = combined;

      let recorder;
      const bitrates = [preset.videoBitrate, ...(preset.fallbackBitrates || [])];
      for (const bps of bitrates) {
        try {
          recorder = new MediaRecorder(combined, { mimeType: mime, videoBitsPerSecond: bps, audioBitsPerSecond: preset.audioBitrate });
          break;
        } catch {}
      }
      if (!recorder) {
        try { recorder = new MediaRecorder(combined, { mimeType: mime }); }
        catch { recorder = new MediaRecorder(combined); }
      }
      C.rec.recorder = recorder;
      recorder.ondataavailable = (e) => {
        if (e && e.data && e.data.size > 0) C.rec.chunks.push(e.data);
      };
      // Чанки по 5 сек уменьшают накладные расходы заголовков контейнера WebM/MP4
      recorder.start(5000);
      C.rec.drawTimer = setInterval(() => drawRecFrame(false), Math.max(40, Math.round(1000 / preset.fps)));

      C.room.recordingActive = true;
      C.room.recordingStartedAt = C.rec.startedAt;
      api('/message/conf/moderate', {
        method: 'POST',
        body: { confId: C.activeId, action: 'set_recording', on: true }
      }).catch(() => {});
      patchHeaderAndDock();
      if (!auto) toast(t('Запись конференции начата'));
      return true;
    } catch {
      cleanupRecorderResources();
      if (!auto) toast(t('Не удалось запустить запись'), true);
      return false;
    }
  }

  // Быстрая локальная остановка MediaRecorder (без ожидания загрузки в сеть!)
  async function finalizeLocalRecording() {
    const rec = C.rec;
    if (!rec.active && !rec.recorder) return null;
    const recorder = rec.recorder;
    const durationMs = Math.max(0, Date.now() - (rec.startedAt || Date.now()));
    const rawMime = (recorder && recorder.mimeType) || rec.mime || 'video/webm';
    const baseMime = rawMime.split(';')[0].trim().toLowerCase() || 'video/webm';

    await new Promise((resolve) => {
      if (!recorder || recorder.state === 'inactive') { resolve(); return; }
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      const timer = setTimeout(finish, 3000);
      const prevOnStop = recorder.onstop;
      recorder.onstop = () => {
        clearTimeout(timer);
        if (typeof prevOnStop === 'function') { try { prevOnStop(); } catch {} }
        finish();
      };
      try { recorder.stop(); } catch { clearTimeout(timer); finish(); }
    });

    const blob = rec.chunks.length ? new Blob(rec.chunks, { type: baseMime }) : null;
    cleanupRecorderResources();
    if (C.room) {
      C.room.recordingActive = false;
      C.room.recordingStartedAt = 0;
    }
    return { blob, durationMs, baseMime };
  }

  function hasActiveRecUpload() {
    for (const up of C.recUploads.values()) {
      if (up && up.status === 'uploading') return true;
    }
    return false;
  }

  function updateFloatingUploadBar() {
    if (!document.body) return;
    let activeUp = null;
    for (const [cid, up] of C.recUploads.entries()) {
      if (up && up.status === 'uploading') { activeUp = { cid, up }; break; }
    }
    let bar = document.getElementById('cfRecUploadBar');
    // Если пользователь прямо сейчас смотрит отчёт этой конференции, прогресс уже показан в карточке
    const onSameReport = Boolean(activeUp && !C.joined && C.viewedId === activeUp.cid && document.getElementById('cfRecUpBar'));
    if (!activeUp || onSameReport) {
      if (bar) bar.remove();
      return;
    }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'cfRecUploadBar';
      bar.className = 'cf-up-float';
      document.body.appendChild(bar);
    }
    const pct = Math.max(0, Math.min(100, Math.round(activeUp.up.pct || 0)));
    bar.innerHTML = `
      <span class="cf-up-ic">${svg('download')}</span>
      <div class="cf-up-meta">
        <b>${t('Сохранение записи в фоне')} · ${pct}%</b>
        <div class="cf-rec-prog"><i style="width:${Math.max(4, pct)}%"></i></div>
      </div>
    `;
  }

  function patchRecUploadUI(confId) {
    const up = C.recUploads.get(confId);
    const barEl = document.getElementById('cfRecUpBar');
    const txtEl = document.getElementById('cfRecUpText');
    const secEl = document.getElementById('cfRecSec');
    if (up && up.status === 'uploading' && secEl && secEl.dataset.recConf === confId && barEl) {
      const pct = Math.max(0, Math.min(100, Math.round(up.pct || 0)));
      if (barEl.style) barEl.style.width = Math.max(4, pct) + '%';
      if (txtEl) {
        const sizeStr = up.total ? fmtSize(up.total) : '';
        txtEl.textContent = `${pct}%${sizeStr ? ' · ' + sizeStr : ''} · ${t('Конференция уже завершена, можно продолжать работу')}`;
      }
    }
    updateFloatingUploadBar();
  }

  function rerenderViewedReportIfOpen(confId) {
    if (C.joined || C.viewedId !== confId) return;
    const cached = C.reportCache.get(confId);
    const report = cached && cached.report ? cached.report : cached;
    if (!report) return;
    const role = (cached && cached.role) || (Array.isArray(report.students) ? 'teacher' : (M && M.user ? M.user.role : 'student'));
    if (role === 'teacher' && Array.isArray(report.students)) renderConfReport(report);
    else if (report.myAttendance) renderStudentConfView(report);
  }

  function uploadRecordingInBackground(confId, blob, durationMs, baseMime, title) {
    if (!confId || !blob || blob.size < 16 || !M || !M.token) return Promise.resolve({ ok: false });
    const entry = {
      status: 'uploading',
      pct: 1,
      loaded: 0,
      total: blob.size,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      mime: baseMime || 'video/webm',
      blob,
      title: title || '',
      error: ''
    };
    C.recUploads.set(confId, entry);
    C.rec.uploading = hasActiveRecUpload();
    if (C.joined) patchHeaderAndDock();
    if (M.tab === 'confs' && typeof paintList === 'function') paintList();
    updateFloatingUploadBar();

    const upUrl = basePath() + '/api/message/conf/recording?id=' + encodeURIComponent(confId)
      + '&durationMs=' + encodeURIComponent(String(entry.durationMs))
      + '&mime=' + encodeURIComponent(entry.mime);

    const sendReq = () => new Promise((resolve, reject) => {
      if (typeof XMLHttpRequest === 'function') {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', upUrl, true);
        xhr.setRequestHeader('Authorization', 'Bearer ' + M.token);
        xhr.setRequestHeader('Content-Type', entry.mime);
        if (xhr.upload) {
          xhr.upload.onprogress = (ev) => {
            if (ev && ev.lengthComputable && ev.total > 0) {
              entry.loaded = ev.loaded;
              entry.total = ev.total;
              entry.pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
              patchRecUploadUI(confId);
            }
          };
        }
        xhr.onload = () => {
          let data = {};
          try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
          if (xhr.status >= 200 && xhr.status < 300) resolve(data);
          else reject(new Error(tv(data.error || 'Не удалось сохранить запись')));
        };
        xhr.onerror = () => reject(new Error(t('Не удалось сохранить запись')));
        xhr.onabort = () => reject(new Error(t('Загрузка записи прервана')));
        xhr.send(blob);
      } else {
        fetch(upUrl, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + M.token, 'Content-Type': entry.mime },
          body: blob
        }).then(async (res) => {
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(tv(data.error || 'Не удалось сохранить запись'));
          resolve(data);
        }).catch(reject);
      }
    });

    return sendReq().then((data) => {
      C.recUploads.delete(confId);
      C.rec.uploading = hasActiveRecUpload();
      if (C.room && C.room.id === confId) C.room.hasRecording = true;
      const cached = C.reportCache.get(confId);
      if (cached && cached.report) {
        cached.report = Object.assign({}, cached.report, { recording: data.recording || null, recordingPending: false });
      } else {
        C.reportCache.delete(confId);
      }
      updateFloatingUploadBar();
      if (C.joined) patchHeaderAndDock();
      rerenderViewedReportIfOpen(confId);
      refreshConfs();
      toast(t('Запись конференции сохранена и доступна для скачивания'));
      return { ok: true, recording: data.recording || null };
    }).catch((err) => {
      entry.status = 'error';
      entry.error = (err && err.message) || t('Не удалось сохранить запись');
      C.rec.uploading = hasActiveRecUpload();
      updateFloatingUploadBar();
      if (C.joined) patchHeaderAndDock();
      rerenderViewedReportIfOpen(confId);
      if (M.tab === 'confs' && typeof paintList === 'function') paintList();
      toast(entry.error, true);
      return { ok: false, error: entry.error };
    });
  }

  async function stopConfRecording(opts) {
    const discard = Boolean(opts && opts.discard);
    const silent = Boolean(opts && opts.silent);
    const confId = C.activeId || (C.room && C.room.id) || '';
    const confTitle = C.room ? C.room.title : '';
    const rec = C.rec;
    if (!rec.active && !rec.recorder) {
      if (discard && confId && C.room && C.room.hasRecording) {
        try {
          await api('/message/conf/recording/delete', { method: 'POST', body: { confId } });
          if (C.room) C.room.hasRecording = false;
          if (!silent) toast(t('Запись удалена'));
          patchHeaderAndDock();
        } catch (e) {
          if (!silent) toast(e.message, true);
        }
      }
      return { ok: false };
    }

    const captured = await finalizeLocalRecording();
    if (confId && M && M.token) {
      api('/message/conf/moderate', {
        method: 'POST',
        body: { confId, action: 'set_recording', on: false }
      }).catch(() => {});
    }

    if (discard) {
      if (confId && C.room && C.room.hasRecording) {
        try {
          await api('/message/conf/recording/delete', { method: 'POST', body: { confId } });
          if (C.room) C.room.hasRecording = false;
        } catch {}
      }
      patchHeaderAndDock();
      if (!silent) toast(t('Запись отменена и не будет сохранена'));
      return { ok: true, discarded: true };
    }

    if (!captured || !captured.blob || captured.blob.size < 16 || !confId || !M || !M.token) {
      patchHeaderAndDock();
      return { ok: false };
    }

    if (!silent) toast(t('Запись остановлена — сохраняем в фоне…'));
    uploadRecordingInBackground(confId, captured.blob, captured.durationMs, captured.baseMime, confTitle);
    return { ok: true, background: true };
  }

  async function onRecordingReady(confId) {
    if (!confId) return;
    C.reportCache.delete(confId);
    if (!C.joined && C.viewedId === confId) {
      try {
        const res = await api('/message/conf/report?id=' + encodeURIComponent(confId));
        if (res && res.report && C.viewedId === confId) {
          C.reportCache.set(confId, { userId: M && M.user ? M.user.id : '', role: res.role || (M && M.user ? M.user.role : 'student'), report: res.report });
          rerenderViewedReportIfOpen(confId);
        }
      } catch {}
    }
  }

  function deleteConfRecording(confId, onDone) {
    if (!confId) return;
    showConfConfirm(
      t('Удалить запись конференции?'),
      t('Видеозапись будет удалена без возможности восстановления и станет недоступна студентам.'),
      t('Удалить запись'),
      async () => {
        try {
          await api('/message/conf/recording/delete', { method: 'POST', body: { confId } });
          C.reportCache.delete(confId);
          if (C.room && C.room.id === confId) C.room.hasRecording = false;
          toast(t('Запись удалена'));
          await refreshConfs();
          if (typeof onDone === 'function') onDone();
        } catch (e) {
          toast(e.message, true);
        }
      }
    );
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
        C.room.screenAllowedIds = Array.isArray(res.room.screenAllowedIds) ? res.room.screenAllowedIds : [];
        C.room.screenDeniedIds = Array.isArray(res.room.screenDeniedIds) ? res.room.screenDeniedIds : [];
        C.room.micBlockedIds = Array.isArray(res.room.micBlockedIds) ? res.room.micBlockedIds : [];
        C.room.canShareScreen = canShareScreen();
        if (typeof res.room.allowRecording === 'boolean') C.room.allowRecording = res.room.allowRecording;
        if (typeof res.room.recordingActive === 'boolean') C.room.recordingActive = res.room.recordingActive;
        if (typeof res.room.recordingStartedAt === 'number') C.room.recordingStartedAt = res.room.recordingStartedAt;
        if (typeof res.room.hasRecording === 'boolean') C.room.hasRecording = res.room.hasRecording;
        if (Array.isArray(res.room.bannedUsers)) C.room.bannedUsers = res.room.bannedUsers;
      }
      if ((action === 'kick_user' || action === 'ban_user') && extra && extra.targetId) {
        const tid = extra.targetId;
        if (C.tileMenuId === tid) closeTileMenu();
        closePeer(tid);
        C.remoteAudio.delete(tid);
        removeRemoteAudioEl(tid);
        C.remoteCam.delete(tid);
        C.remoteScreen.delete(tid);
        removeAnalyser(tid);
        clearPeerVoiceState(tid, false);
        C.room.participants = (C.room.participants || []).filter(p => p.userId !== tid);
        C.room.participantCount = C.room.participants.length;
        C.room.screenSharerId = C.room.participants.find(p => p.screenOn)?.userId || '';
        syncRecAudioSources();
      }
      if (action === 'allow_student_screen') toast(t(extra.on ? 'Студентам разрешена демонстрация экрана' : 'Демонстрация экрана для студентов отключена'));
      else if (action === 'grant_screen') toast(t('Студенту разрешена демонстрация экрана'));
      else if (action === 'revoke_screen') toast(t('Доступ к экрану отозван'));
      else if (action === 'mute_all') toast(t('Микрофоны всех студентов выключены'));
      else if (action === 'mute_user') toast(t('Микрофон участника выключен'));
      else if (action === 'lock_mic') toast(t('Микрофон участника заблокирован'));
      else if (action === 'unlock_mic') toast(t('Микрофон участника разблокирован'));
      else if (action === 'request_unmute') toast(t('Запрос на включение микрофона отправлен'));
      else if (action === 'stop_cam') toast(t('Камера участника выключена'));
      else if (action === 'lower_hand') toast(t('Рука участника опущена'));
      else if (action === 'lower_all_hands') toast(t('Все поднятые руки опущены'));
      else if (action === 'kick_user') toast(t('Участник удалён из конференции'));
      else if (action === 'ban_user') toast(t('Участник отстранён от занятия'));
      else if (action === 'unban_user') toast(t('Ограничение снято — студент снова может войти'));
      patchActiveRoom();
    } catch (e) {
      toast(e.message, true);
    }
  }

  /* ============================== Индикация активной речи и живой докладчик ============================== */
  function attachVoiceMonitor(uid, stream) {
    const tr = liveTrack(stream, 'audio');
    if (!tr) { removeAnalyser(uid); return; }
    const existing = C.analysers.get(uid);
    // Не пересоздаём AnalyserNode и AudioContext, если аудиотрек участника не изменился
    if (existing && existing.trackId === tr.id && existing.ctx === C.audioCtx && existing.ctx && existing.ctx.state !== 'closed') return;
    removeAnalyser(uid);
    try {
      const ctx = getSharedAudioContext();
      if (!ctx) return;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      // Окно 2048 сэмплов (~43 мс при 48 кГц) вместо 256 (5 мс) исключает ложные провалы между слогами
      analyser.fftSize = 2048;
      src.connect(analyser);
      // Нулевой GainNode -> destination заставляет Chrome/Safari/iOS реально протягивать аудиокадры через AnalyserNode без эха
      let silentGain = null;
      if (typeof ctx.createGain === 'function' && ctx.destination) {
        try {
          silentGain = ctx.createGain();
          if (silentGain.gain) silentGain.gain.value = 0;
          analyser.connect(silentGain);
          silentGain.connect(ctx.destination);
        } catch {
          silentGain = null;
        }
      }
      C.analysers.set(uid, {
        ctx,
        src,
        analyser,
        silentGain,
        trackId: tr.id,
        data: new Uint8Array(analyser.frequencyBinCount),
        timeData: new Uint8Array(analyser.fftSize),
        floatData: typeof Float32Array === 'function' ? new Float32Array(analyser.fftSize) : null
      });
    } catch {}
  }

  function removeAnalyser(uid) {
    const a = C.analysers.get(uid);
    if (!a) return;
    try { a.src.disconnect(); } catch {}
    try { a.analyser.disconnect(); } catch {}
    try { if (a.silentGain) a.silentGain.disconnect(); } catch {}
    C.analysers.delete(uid);
  }

  function clearAllAnalysers() {
    for (const uid of [...C.analysers.keys()]) removeAnalyser(uid);
    if (C.audioCtx) {
      try { C.audioCtx.close(); } catch {}
      C.audioCtx = null;
    }
  }

  function sampleAnalyserLevel(a) {
    if (!a || !a.analyser) return 0;
    try {
      // 32-bit float PCM без 8-битного порога квантования (ловит спокойную речь с ноутбучных/телефонных микрофонов)
      if (typeof a.analyser.getFloatTimeDomainData === 'function' && a.floatData) {
        a.analyser.getFloatTimeDomainData(a.floatData);
        let sumSq = 0;
        for (let i = 0; i < a.floatData.length; i++) {
          const v = a.floatData[i];
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / a.floatData.length);
        if (rms > 0.002) return Math.min(1, rms * 3.2);
      }
      if (typeof a.analyser.getByteTimeDomainData === 'function' && a.timeData) {
        a.analyser.getByteTimeDomainData(a.timeData);
        let sumSq = 0;
        for (let i = 0; i < a.timeData.length; i++) {
          const v = (a.timeData[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / a.timeData.length);
        if (rms > 0.002) return Math.min(1, rms * 3.2);
      }
      if (typeof a.analyser.getByteFrequencyData === 'function' && a.data) {
        a.analyser.getByteFrequencyData(a.data);
        let sum = 0;
        for (let i = 0; i < a.data.length; i++) sum += a.data[i];
        const avg = (sum / a.data.length) / 255;
        return avg > 0.008 ? Math.min(1, avg * 1.4) : 0;
      }
    } catch {}
    return 0;
  }

  function scaleRtpAudioLevel(raw) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0.002) return 0;
    return Math.min(1, raw * 2.2);
  }

  function sampleRemoteRtpAudioLevel(peerId) {
    const entry = C.peers.get(peerId);
    const pc = entry && entry.pc;
    if (!pc) return 0;
    let receivers = [];
    if (typeof pc.getReceivers === 'function') {
      receivers = pc.getReceivers() || [];
    } else if (typeof pc.getTransceivers === 'function') {
      receivers = (pc.getTransceivers() || []).map(tx => tx && tx.receiver).filter(Boolean);
    }
    let best = 0;
    const now = Date.now();
    const perfNow = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : 0;
    for (const rx of receivers) {
      if (!rx || !rx.track || rx.track.kind !== 'audio' || rx.track.readyState !== 'live') continue;
      if (typeof rx.getSynchronizationSources !== 'function') continue;
      try {
        const srcs = rx.getSynchronizationSources() || [];
        for (const s of srcs) {
          if (!s || typeof s.audioLevel !== 'number') continue;
          // RTP-пакеты голоса идут каждые 20 мс: источник старше 450 мс уже замолчал
          if (typeof s.timestamp === 'number' && s.timestamp > 0) {
            if (s.timestamp > 1e12 && now - s.timestamp > 450) continue;
            if (s.timestamp <= 1e12 && perfNow > 450 && perfNow - s.timestamp > 450) continue;
          }
          if (s.audioLevel > best) best = s.audioLevel;
        }
      } catch {}
    }
    return scaleRtpAudioLevel(best);
  }

  function computeStatsAudioLevel(reports, prevById) {
    const nextById = new Map();
    let bestLvl = 0;
    for (const rep of reports) {
      if (typeof rep.audioLevel === 'number') {
        const scaled = scaleRtpAudioLevel(rep.audioLevel);
        if (scaled > bestLvl) bestLvl = scaled;
      }
      if (typeof rep.totalAudioEnergy === 'number' && typeof rep.totalSamplesDuration === 'number') {
        const key = String(rep.id || rep.ssrc || 'audio');
        nextById.set(key, { energy: rep.totalAudioEnergy, dur: rep.totalSamplesDuration });
        const prev = prevById && prevById.get(key);
        if (prev && rep.totalSamplesDuration > prev.dur) {
          const dE = Math.max(0, rep.totalAudioEnergy - prev.energy);
          const dT = rep.totalSamplesDuration - prev.dur;
          const rms = Math.sqrt(dE / dT);
          const scaledRms = scaleRtpAudioLevel(rms);
          if (scaledRms > bestLvl) bestLvl = scaledRms;
        }
      }
    }
    return { lvl: Math.min(1, Math.max(0, bestLvl)), byId: nextById };
  }

  // Асинхронный замер уровня голоса + телеметрия качества связи (RTT, потери пакетов, framesDecoded)
  // через один и тот же pc.getStats() — адаптивно бережёт звук и предотвращает зависшие видеокадры!
  function pollPeerAudioStats(now) {
    if (!C.joined || !C.peers.size) return;
    const tNow = typeof now === 'number' ? now : Date.now();
    const needLocalStats = Boolean(C.micOn && (!C.audioCtx || C.audioCtx.state !== 'running' || !(C.lastLocalAnaLvl > 0.005)));
    let localStatsPolled = false;
    for (const [peerId, entry] of C.peers.entries()) {
      const pc = entry && entry.pc;
      if (!pc || typeof pc.getStats !== 'function' || pc.signalingState === 'closed') continue;
      const dcVoice = C.remoteDcVoice.get(peerId);
      const skipRemote = Boolean(dcVoice && tNow - dcVoice.at < 1200);
      const captureLocal = Boolean(needLocalStats && !localStatsPolled);
      const needNetStats = tNow - (entry.lastNetStatsAt || 0) >= 2000;
      if (skipRemote && !captureLocal && !needNetStats) continue;
      if (captureLocal) localStatsPolled = true;
      if (needNetStats) entry.lastNetStatsAt = tNow;
      pc.getStats().then((stats) => {
        if (!C.joined || C.peers.get(peerId) !== entry || !stats || typeof stats.forEach !== 'function') return;
        const remoteReps = [];
        const localReps = [];
        let rttMs = 0;
        let availOutBps = 0;
        let totalLost = 0;
        let totalRecv = 0;
        let vidFrames = 0;
        let hasVidIn = false;
        let hasVidOut = false;
        let bwLimited = false;
        stats.forEach((rep) => {
          if (!rep) return;
          const kind = rep.kind || rep.mediaType;
          if (kind === 'audio') {
            if (!skipRemote && (rep.type === 'inbound-rtp' || (rep.type === 'track' && rep.remoteSource === true))) {
              remoteReps.push(rep);
            } else if (captureLocal && rep.type === 'media-source') {
              localReps.push(rep);
            }
          }
          if (needNetStats) {
            if (rep.type === 'candidate-pair' && (rep.nominated || rep.state === 'succeeded')) {
              if (typeof rep.currentRoundTripTime === 'number' && Number.isFinite(rep.currentRoundTripTime) && rep.currentRoundTripTime > 0) {
                rttMs = Math.round(rep.currentRoundTripTime * 1000);
              }
              if (typeof rep.availableOutgoingBitrate === 'number' && Number.isFinite(rep.availableOutgoingBitrate) && rep.availableOutgoingBitrate > 0) {
                availOutBps = rep.availableOutgoingBitrate;
              }
            } else if (rep.type === 'inbound-rtp') {
              if (typeof rep.packetsLost === 'number' && rep.packetsLost > 0) totalLost += rep.packetsLost;
              if (typeof rep.packetsReceived === 'number' && rep.packetsReceived > 0) totalRecv += rep.packetsReceived;
              if (kind === 'video') {
                hasVidIn = true;
                if (typeof rep.framesDecoded === 'number') vidFrames += rep.framesDecoded;
              }
            } else if (rep.type === 'outbound-rtp' && kind === 'video') {
              if ((Number(rep.bytesSent) || 0) > 0 || (Number(rep.framesEncoded) || 0) > 0) hasVidOut = true;
              if (rep.qualityLimitationReason === 'bandwidth') bwLimited = true;
            }
          }
        });
        if (!skipRemote) {
          const prev = C.remoteStatsVoice.get(peerId);
          const res = computeStatsAudioLevel(remoteReps, prev && prev.byId);
          C.remoteStatsVoice.set(peerId, { lvl: res.lvl, at: Date.now(), byId: res.byId });
        }
        if (captureLocal && localReps.length) {
          const prevLoc = C.localStatsVoice;
          const resLoc = computeStatsAudioLevel(localReps, prevLoc && prevLoc.byId);
          C.localStatsVoice = { lvl: resLoc.lvl, at: Date.now(), byId: resLoc.byId };
        }
        if (needNetStats) {
          const nowMs = Date.now();
          const ns = entry.netStats || (entry.netStats = { rttMs: 0, lossPct: 0, prevLost: 0, prevRecv: 0, badTicks: 0, goodTicks: 0 });
          let lossPct = ns.lossPct || 0;
          const dRecv = totalRecv - (ns.prevRecv || 0);
          const dLost = Math.max(0, totalLost - (ns.prevLost || 0));
          if (dRecv + dLost >= 20) {
            lossPct = Math.round((dLost / (dRecv + dLost)) * 1000) / 10;
          } else if (dRecv >= 10 && dLost === 0) {
            lossPct = 0;
          }
          ns.prevLost = totalLost;
          ns.prevRecv = totalRecv;
          if (rttMs > 0) ns.rttMs = rttMs;
          ns.lossPct = lossPct;

          const peerInfo = C.room && (C.room.participants || []).find(p => p.userId === peerId);
          const expectVid = Boolean(peerInfo && (peerInfo.camOn || peerInfo.screenOn));
          if (hasVidIn && expectVid) {
            const vf = entry.videoFrames || (entry.videoFrames = { count: 0, at: nowMs });
            if (vidFrames > vf.count) {
              vf.count = vidFrames;
              vf.at = nowMs;
              entry.videoFrozen = false;
            } else if (vf.count > 0 && nowMs - vf.at >= 4500) {
              entry.videoFrozen = true;
            }
          } else {
            entry.videoFrozen = false;
          }

          // Оцениваем битрейт BWE (availableOutgoingBitrate) ТОЛЬКО когда реально идёт видеопоток:
          // в аудио/DataChannel-звонках Chromium держит стартовый BWE = 300 кбит/с, что не является плохим сигналом!
          const videoActive = Boolean(hasVidOut || (hasVidIn && expectVid) || C.camOn || C.screenOn);
          const constrainedBw = Boolean(bwLimited && (availOutBps === 0 || availOutBps < 1_200_000));
          let sampleTier = 'good';
          if ((rttMs >= 450) || (lossPct >= 8) || (videoActive && availOutBps > 0 && availOutBps < 220_000)) {
            sampleTier = 'poor';
          } else if ((rttMs >= 220) || (lossPct >= 3.5) || (videoActive && (constrainedBw || (availOutBps > 0 && availOutBps < 650_000)))) {
            sampleTier = 'fair';
          }
          const curTier = entry.netTier || 'good';
          if (sampleTier !== curTier) {
            if (sampleTier === 'poor' || (sampleTier === 'fair' && curTier === 'good')) {
              ns.badTicks = (ns.badTicks || 0) + 1;
              ns.goodTicks = 0;
              if (ns.badTicks >= 2) {
                entry.netTier = sampleTier;
                ns.badTicks = 0;
                applyEntrySenderParams(entry);
                patchHeaderAndDock();
              }
            } else {
              ns.goodTicks = (ns.goodTicks || 0) + 1;
              ns.badTicks = 0;
              if (ns.goodTicks >= 2) {
                entry.netTier = sampleTier;
                ns.goodTicks = 0;
                applyEntrySenderParams(entry);
                patchHeaderAndDock();
              }
            }
          } else {
            ns.badTicks = 0;
            ns.goodTicks = 0;
          }
        }
      }).catch(() => {});
    }
  }

  function sampleVoiceLevel(uid, nowOverride) {
    const now = typeof nowOverride === 'number' ? nowOverride : Date.now();
    const myId = M && M.user ? M.user.id : '';
    if (uid === myId) {
      if (!C.micOn) { C.lastLocalAnaLvl = 0; return 0; }
      if (!C.analysers.has(uid) && liveTrack(C.audioStream, 'audio')) {
        attachVoiceMonitor(uid, C.audioStream);
      }
      resumeAudioCtx(C.audioCtx);
      const ana = sampleAnalyserLevel(C.analysers.get(uid));
      C.lastLocalAnaLvl = ana;
      const locSt = C.localStatsVoice;
      const stLvl = (locSt && now - locSt.at <= 1800) ? locSt.lvl : 0;
      return Math.max(ana, stLvl);
    }
    const peerInfo = C.room && (C.room.participants || []).find(p => p.userId === uid);
    if (peerInfo && peerInfo.micOn === false) return 0;
    const dcV = C.remoteDcVoice.get(uid);
    const freshDc = Boolean(dcV && now - dcV.at <= 1500);
    const dcExplicitSilence = Boolean(dcV && !dcV.on && now - dcV.at <= 500);
    const dcLvl = freshDc ? (dcV.on ? dcV.lvl : 0) : 0;
    const stV = C.remoteStatsVoice.get(uid);
    const stLvl = (stV && now - stV.at <= 1800) ? stV.lvl : 0;
    const rtp = dcExplicitSilence ? 0 : sampleRemoteRtpAudioLevel(uid);
    const ana = sampleAnalyserLevel(C.analysers.get(uid));
    return Math.max(dcLvl, stLvl, rtp, ana);
  }

  // Самовосстановление видео и WebRTC-соединений:
  // 1) выводит зависших в new/connecting/have-local-offer пиров из ступора (ICE restart -> пересоздание PC);
  // 2) ловит паузу <video>, баг чёрного декодера Safari/iOS и пропущенное пересогласование камеры/экрана!
  function checkStalledMedia(now) {
    if (!C.joined || !C.room) return;
    const shell = document.getElementById('cfShell');
    if (shell && typeof shell.querySelectorAll === 'function') {
      shell.querySelectorAll('video').forEach(v => {
        if (!v.srcObject || v.hidden) return;
        if (v.paused && typeof v.play === 'function') v.play().catch(() => {});
        syncVideoReadyUI(v);
      });
    }
    const audioBin = document.getElementById('cfAudioBin');
    if (audioBin && typeof audioBin.querySelectorAll === 'function') {
      audioBin.querySelectorAll('audio').forEach(a => {
        if (a.srcObject && a.paused && typeof a.play === 'function') a.play().catch(() => {});
      });
    }
    const myId = M && M.user ? M.user.id : '';
    for (const p of C.room.participants || []) {
      if (!p || p.userId === myId) continue;
      const entry = C.peers.get(p.userId) || ensurePeer(p.userId);
      if (!entry || !entry.pc) continue;
      const pc = entry.pc;
      const connected = isPeerConnected(entry);

      // Восстановление застрявшего соединения (потерянный ранний offer, зависший ICE или glare)
      if (!connected) {
        const ageMs = now - (entry.createdAt || now);
        const checking = pc.iceConnectionState === 'checking' || pc.connectionState === 'connecting';
        const retryThreshold = entry.polite ? (checking ? 14000 : 8000) : (checking ? 10000 : 5000);
        if (ageMs >= retryThreshold && now - (entry.lastIceRestartAt || 0) >= 8500) {
          if (!hasOfferableMedia(entry)) {
            // Вежливый пир без треков и без DataChannel не шлёт пустой offer (0 m-lines) — вместо этого просит resync у инициатора
            entry.lastIceRestartAt = now;
            sendSignal(p.userId, 'meta', { resync: true }, buildTrackMeta(entry));
          } else if (pc.signalingState === 'have-local-offer' && now - (entry.lastOfferAt || entry.createdAt || 0) >= 7000) {
            entry.lastIceRestartAt = now;
            entry.iceRestartCount = (entry.iceRestartCount || 0) + 1;
            if (pc.localDescription && entry.iceRestartCount <= 1) {
              entry.lastOfferAt = now;
              sendSignal(p.userId, 'offer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type }, buildTrackMeta(entry));
            } else {
              enqueuePeerTask(p.userId, async () => {
                if (!C.joined || C.peers.get(p.userId) !== entry || pc.signalingState !== 'have-local-offer') return;
                try {
                  if (typeof pc.setRemoteDescription === 'function') {
                    await pc.setRemoteDescription({ type: 'rollback' });
                    scheduleNegotiation(p.userId, entry, true);
                  }
                } catch {
                  if (now - Math.max(entry.lastRecreateAt || 0, C.peerRecreateAt.get(p.userId) || 0) >= 18000) {
                    C.peerRecreateAt.set(p.userId, now);
                    closePeer(p.userId);
                    const fresh = ensurePeer(p.userId);
                    if (fresh) fresh.lastRecreateAt = now;
                  }
                }
              });
            }
          } else if (pc.signalingState === 'stable') {
            if ((entry.iceRestartCount || 0) >= 2 && ageMs >= 20000 && now - Math.max(entry.lastRecreateAt || 0, C.peerRecreateAt.get(p.userId) || 0) >= 20000) {
              C.peerRecreateAt.set(p.userId, now);
              closePeer(p.userId);
              const fresh = ensurePeer(p.userId);
              if (fresh) fresh.lastRecreateAt = now;
            } else {
              entry.lastIceRestartAt = now;
              entry.iceRestartCount = (entry.iceRestartCount || 0) + 1;
              try { if (typeof pc.restartIce === 'function') pc.restartIce(); } catch {}
              scheduleNegotiation(p.userId, entry, true);
            }
          }
        }
        continue;
      }

      entry.iceRestartCount = 0;

      // Даже на уже установленном соединении пир может зависнуть в have-local-offer (потерянный answer при включении экрана/камеры)
      if (pc.signalingState === 'have-local-offer' && now - (entry.lastOfferAt || entry.createdAt || 0) >= 6000 && now - (entry.lastOfferRetryAt || 0) >= 6000) {
        entry.lastOfferRetryAt = now;
        entry.stuckOfferCount = (entry.stuckOfferCount || 0) + 1;
        if (pc.localDescription && entry.stuckOfferCount <= 1) {
          entry.lastOfferAt = now;
          sendSignal(p.userId, 'offer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type }, buildTrackMeta(entry));
        } else if (typeof pc.setRemoteDescription === 'function') {
          entry.stuckOfferCount = 0;
          enqueuePeerTask(p.userId, async () => {
            if (!C.joined || C.peers.get(p.userId) !== entry || pc.signalingState !== 'have-local-offer') return;
            try {
              await pc.setRemoteDescription({ type: 'rollback' });
              if (C.joined && C.peers.get(p.userId) === entry) scheduleNegotiation(p.userId, entry, false);
            } catch {}
          });
        }
      } else if (pc.signalingState === 'stable') {
        entry.stuckOfferCount = 0;
      }

      const audStream = p.micOn ? C.remoteAudio.get(p.userId) : null;
      const audTr = audStream ? liveTrack(audStream, 'audio') : null;
      const missingAud = Boolean(p.micOn && entry.remoteTracks && (!audTr || audTr.muted));
      if (missingAud) {
        if (!entry.audioStallSince) entry.audioStallSince = now;
        if (now - entry.audioStallSince >= 3500 && now - (entry.lastAudioResyncAt || 0) >= 8000) {
          entry.lastAudioResyncAt = now;
          routePeerRemoteTracks(p.userId, entry);
          if (entry.dc && entry.dc.readyState === 'open' && typeof entry.dc.send === 'function') {
            try { entry.dc.send(JSON.stringify({ t: 'resync' })); } catch {}
          } else {
            sendSignal(p.userId, 'meta', { resync: true }, buildTrackMeta(entry));
          }
        }
      } else {
        entry.audioStallSince = 0;
      }

      if (!p.camOn && !p.screenOn) {
        entry.videoStallSince = 0;
        continue;
      }

      const camStream = p.camOn ? C.remoteCam.get(p.userId) : null;
      const scrStream = p.screenOn ? C.remoteScreen.get(p.userId) : null;
      const camTr = camStream ? liveTrack(camStream, 'video') : null;
      const scrTr = scrStream ? liveTrack(scrStream, 'video') : null;
      const missingCam = Boolean(p.camOn && (!camTr || camTr.muted));
      const missingScr = Boolean(p.screenOn && (!scrTr || scrTr.muted));

      // Проверяем случай Safari/iOS/Chromium, когда трек unmuted, но <video> застрял с videoWidth === 0
      // Учитываем и плитку в сетке, и главную сцену #cfStageVideo (в режиме «Докладчик» плитка скрыта, а камера играет на сцене!)
      let decodeStalledVid = null;
      if (shell && !missingCam && camStream && p.camOn) {
        const stVid = document.getElementById('cfStageVideo');
        if (stVid && !stVid.hidden && stVid.srcObject === camStream && typeof stVid.videoWidth === 'number' && stVid.videoWidth === 0) {
          decodeStalledVid = stVid;
        } else {
          const tile = document.querySelector(`[data-cf-tile="${CSS.escape(p.userId)}"]`);
          const vid = tile && !tile.hidden && tile.querySelector(`video[data-cf-vid="${CSS.escape(p.userId)}"]`);
          if (vid && vid.srcObject === camStream && typeof vid.videoWidth === 'number' && vid.videoWidth === 0) {
            decodeStalledVid = vid;
          }
        }
      }
      if (!decodeStalledVid && shell && !missingScr && scrStream && p.screenOn) {
        const stVid = document.getElementById('cfStageVideo');
        const gScrVid = document.querySelector(`video[data-cf-scr-vid="${CSS.escape(p.userId)}"]`);
        const checkV = (stVid && !stVid.hidden && stVid.srcObject === scrStream) ? stVid : ((gScrVid && !gScrVid.hidden && gScrVid.srcObject === scrStream) ? gScrVid : null);
        if (checkV && typeof checkV.videoWidth === 'number' && checkV.videoWidth === 0) {
          decodeStalledVid = checkV;
        }
      }

      if (missingCam || missingScr || decodeStalledVid || entry.videoFrozen) {
        if (!entry.videoStallSince) entry.videoStallSince = now;
        if (decodeStalledVid && now - entry.videoStallSince >= 1800 && now - (entry.lastRebindAt || 0) >= 5000) {
          entry.lastRebindAt = now;
          const st = decodeStalledVid.srcObject;
          decodeStalledVid.srcObject = null;
          decodeStalledVid.srcObject = st;
          watchFirstVideoFrame(decodeStalledVid, true);
          if (typeof decodeStalledVid.play === 'function') decodeStalledVid.play().catch(() => {});
        }
        if ((missingCam || missingScr || entry.videoFrozen) && now - entry.videoStallSince >= 2500 && now - (entry.lastResyncAt || 0) >= 7000) {
          entry.lastResyncAt = now;
          entry.videoFrozen = false;
          routePeerRemoteTracks(p.userId, entry);
          if (entry.dc && entry.dc.readyState === 'open' && typeof entry.dc.send === 'function') {
            try { entry.dc.send(JSON.stringify({ t: 'resync' })); } catch {}
          } else {
            sendSignal(p.userId, 'meta', { resync: true }, buildTrackMeta(entry));
          }
        }
      } else {
        entry.videoStallSince = 0;
      }
    }
    const hNow = getConnectionHealth();
    const hKey = hNow ? `${hNow.state}:${hNow.actionable ? 1 : 0}` : '';
    if (hKey !== (C.lastConnPillKey || '')) {
      patchHeaderAndDock();
    }
  }

  function updateStageSpeakerBadge(stagePeer, isPinned) {
    const stage = document.getElementById('cfStage');
    const badge = document.getElementById('cfStageBadge');
    const unpinBtn = document.getElementById('cfStageUnpinBtn');
    if (!stagePeer) return;
    const isLiveSpk = C.speaking.has(stagePeer.userId);
    const allPeople = (C.room && C.room.participants) || [];
    const display = shortFio(stagePeer.fio, allPeople);
    const fullTip = [stagePeer.fio, stagePeer.userId === (C.room && C.room.teacherId) ? t('Преподаватель') : stagePeer.group].filter(Boolean).join(' · ');
    if (stage) stage.classList.toggle('is-speaking', isLiveSpk);
    if (unpinBtn) unpinBtn.title = t('Открепить (вернуть авто-докладчик)');
    if (badge) {
      const spkTag = isLiveSpk ? `<span class="cf-eq" aria-hidden="true"><i></i><i></i><i></i></span>` : '';
      const icName = isPinned ? 'pin' : (stagePeer.micOn === false ? 'micOff' : 'mic');
      const statusSuffix = isLiveSpk ? ` · ${t('Говорит')}` : (isPinned ? ` · ${t('Закреплён')}` : '');
      badge.title = fullTip;
      badge.innerHTML = `${spkTag}${svg(icName)} <span class="cf-sb-name"><b>${esc(display)}</b>${statusSuffix}</span>`;
    }
  }

  function pollActiveSpeakers(nowOverride) {
    if (!C.joined || !M || !M.user) return;
    const now = typeof nowOverride === 'number' ? nowOverride : Date.now();
    const prevPollAt = C.voicePollAt || 0;
    const dt = (prevPollAt > 0 && now > prevPollAt) ? Math.max(16, Math.min(1000, now - prevPollAt)) : 300;
    C.voicePollAt = now;
    const myId = M.user.id;
    const participants = (C.room && C.room.participants) || [];
    const activeIds = new Set();
    const uidSet = new Set();
    for (const p of participants) {
      if (p && p.userId) {
        activeIds.add(p.userId);
        uidSet.add(p.userId);
      }
    }
    for (const uid of C.analysers.keys()) uidSet.add(uid);
    for (const uid of C.peers.keys()) uidSet.add(uid);

    if (typeof nowOverride !== 'number') {
      C.watchdogTick = (C.watchdogTick || 0) + 1;
      if (C.watchdogTick % 4 === 0) pollPeerAudioStats(now);
      if (C.watchdogTick % 10 === 0) checkStalledMedia(now);
    }

    // Временное сглаживание: быстрая атака (1 тик) и плавный спад ~450 мс — короткие паузы между слогами не сбрасывают speakingSince,
    // но после реальной остановки речи статус быстро освобождается без залипания
    const decay = Math.pow(0.16, dt / 300);
    let changed = false;
    let bestId = '';
    let bestLvl = 0;
    let localLvl = 0;
    let myTalkingNow = false;

    for (const uid of uidSet) {
      const raw = sampleVoiceLevel(uid, now);
      const prev = C.voiceLevels.get(uid) || 0;
      const lvl = raw > prev ? (prev * 0.2 + raw * 0.8) : (prev * decay + raw * (1 - decay));
      C.voiceLevels.set(uid, lvl);
      const wasTalking = C.speaking.has(uid);
      // Гистерезис на нормализованной шкале [0..1] (откалиброван под обычную речь с ноутбучных/телефонных микрофонов)
      const nowTalking = wasTalking ? lvl >= 0.016 : lvl >= 0.025;
      if (nowTalking && !wasTalking) {
        C.speaking.add(uid);
        C.speakingSince.set(uid, now);
        changed = true;
      } else if (!nowTalking && wasTalking) {
        C.speaking.delete(uid);
        C.speakingSince.delete(uid);
        changed = true;
      }
      if (uid === myId) {
        myTalkingNow = nowTalking;
        if (nowTalking) localLvl = lvl;
      }
      if (nowTalking && activeIds.has(uid) && lvl > bestLvl) {
        bestLvl = lvl;
        bestId = uid;
      }
    }

    // Мгновенно рассылаем свой статус речи всем собеседникам по P2P DataChannel (+ SSE-резерв при закрытом DC)
    broadcastLocalVoice(myTalkingNow, localLvl, now);

    // Кто говорит прямо сейчас (любой участник, включая тебя) — того сразу выводим на главный экран!
    C.liveTalkerId = bestId;
    let speakerChanged = false;
    const curId = (C.activeSpeakerId && activeIds.has(C.activeSpeakerId))
      ? C.activeSpeakerId
      : ((C.lastSpeakerId && activeIds.has(C.lastSpeakerId)) ? C.lastSpeakerId : '');

    if (bestId) {
      const bestSince = C.speakingSince.get(bestId) || now;
      if (!curId) {
        C.activeSpeakerId = bestId;
        C.lastSpeakerId = bestId;
        C.speakerHoldUntil = now + 700;
        speakerChanged = true;
      } else if (curId === bestId) {
        if (C.activeSpeakerId !== bestId) {
          C.activeSpeakerId = bestId;
          C.lastSpeakerId = bestId;
          C.speakerHoldUntil = now + 700;
          speakerChanged = true;
        }
      } else if (!C.speaking.has(curId)) {
        // Предыдущий докладчик замолчал — быстро переключаемся на нового говорящего (порог 100 мс от случайных щелчков)
        if (now - bestSince >= 100) {
          C.activeSpeakerId = bestId;
          C.lastSpeakerId = bestId;
          C.speakerHoldUntil = now + 700;
          speakerChanged = true;
        }
      } else {
        // Говорят двое одновременно — переключаемся после короткого удержания, если новый докладчик говорит стабильно (>= 180 мс) и громче
        const curLvl = C.voiceLevels.get(curId) || 0;
        if (now >= (C.speakerHoldUntil || 0) && now - bestSince >= 180 && bestLvl > curLvl * 1.15) {
          C.activeSpeakerId = bestId;
          C.lastSpeakerId = bestId;
          C.speakerHoldUntil = now + 700;
          speakerChanged = true;
        }
      }
    }

    const stage = document.getElementById('cfStage');
    const stageVid = document.getElementById('cfStageVideo');
    const stageTarget = (stageVid && stageVid.dataset && stageVid.dataset.stageTarget) ? stageVid.dataset.stageTarget : '';
    const hasScreen = participants.some(p => p && p.screenOn);
    const stageNeedsSwitch = Boolean(
      C.prefs.viewMode === 'speaker'
      && participants.length > 1
      && !C.pinnedId
      && !hasScreen
      && C.activeSpeakerId
      && activeIds.has(C.activeSpeakerId)
      && stageTarget !== 'cam:' + C.activeSpeakerId
    );

    if (changed || speakerChanged || stageNeedsSwitch) {
      document.querySelectorAll('[data-cf-tile]').forEach(el => {
        const tid = String(el.dataset.cfTile || '');
        el.classList.toggle('speaking', !tid.startsWith('screen:') && C.speaking.has(tid));
      });
      const stageTargetIsSpk = Boolean(stage && stageTarget.startsWith('cam:'));
      if ((speakerChanged || stageNeedsSwitch) && !C.pinnedId && !hasScreen) {
        if (C.prefs.viewMode === 'speaker') {
          patchStageAndGrid();
          syncMediaElements();
        } else if (isMobileViewport() && participants.length > MOBILE_PAGE_SIZE) {
          patchStageAndGrid();
          syncMediaElements();
        }
      } else if (changed && stageTargetIsSpk) {
        // Живое обновление бейджа «Говорит» и рамки речи на сцене БЕЗ перерисовки сетки и БЕЗ рассинхрона видео!
        const stUid = stageTarget.slice(4);
        const stPeer = participants.find(p => p && p.userId === stUid);
        if (stPeer) updateStageSpeakerBadge(stPeer, Boolean(C.pinnedId && C.pinnedId === stUid));
        else if (stage) stage.classList.toggle('is-speaking', C.speaking.has(stUid));
      }
      if ((changed || speakerChanged) && !(/^#\/conf\//.test(location.hash) && C.viewedId === C.activeId)) {
        updateMiniBar();
      }
      if (changed || speakerChanged) maybeRebalanceSpeakerEncoding(now);
    }
  }

  function startTimers() {
    stopTimers();
    C.speakTimer = setInterval(() => pollActiveSpeakers(), 100);

    C.clockTimer = setInterval(() => {
      const el = document.getElementById('cfClock');
      if (el && C.room && C.room.createdAt) el.textContent = fmtDur(Date.now() - C.room.createdAt);
      const recEl = document.getElementById('cfRecClock');
      if (recEl && (C.rec.active || (C.room && C.room.recordingActive))) {
        const started = C.rec.startedAt || (C.room && C.room.recordingStartedAt) || Date.now();
        recEl.textContent = fmtDur(Date.now() - started);
      }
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
    const liveSpkId = C.activeSpeakerId && C.speaking.has(C.activeSpeakerId) ? C.activeSpeakerId : '';
    return list.sort((a, b) => {
      // Поднятые руки всегда аккуратно поднимаются в самое начало списка камер (в порядке очереди!)
      if (a.handRaised !== b.handRaised) return a.handRaised ? -1 : 1;
      if (a.handRaised && b.handRaised) {
        const diff = (a.handRaisedAt || a.joinedAt || 0) - (b.handRaisedAt || b.joinedAt || 0);
        if (diff !== 0) return diff;
      }
      if (a.screenOn !== b.screenOn) return a.screenOn ? -1 : 1;
      // Тот, кто говорит прямо сейчас, поднимается выше остальных (виден на 1-й странице на телефоне)
      if (liveSpkId) {
        if (a.userId === liveSpkId && b.userId !== liveSpkId) return -1;
        if (b.userId === liveSpkId && a.userId !== liveSpkId) return 1;
      }
      if (a.userId === hostId) return -1;
      if (b.userId === hostId) return 1;
      // Участники с включённой камерой идут перед пустыми аватарками
      if (Boolean(a.camOn) !== Boolean(b.camOn)) return a.camOn ? -1 : 1;
      if (a.userId === meId) return -1;
      if (b.userId === meId) return 1;
      return a.joinedAt - b.joinedAt;
    });
  }

  const MOBILE_PAGE_SIZE = 4;
  const STAGE_SIDE_MAX = 3;
  function isMobileViewport() {
    return typeof matchMedia === 'function' && matchMedia('(max-width: 720px)').matches;
  }
  function isPortraitSplit() {
    const body = document.getElementById('cfStageBody');
    if (body && typeof getComputedStyle === 'function') {
      try {
        const dir = getComputedStyle(body).flexDirection;
        if (dir === 'column' || dir === 'row') return dir === 'column';
      } catch {}
    }
    const area = document.getElementById('cfStageArea');
    if (area && typeof area.clientWidth === 'number' && area.clientWidth > 0 && area.clientWidth <= 780) {
      if (typeof matchMedia !== 'function' || !matchMedia('(max-height: 540px)').matches) return true;
    }
    if (typeof matchMedia !== 'function') return false;
    return matchMedia('(max-width: 960px) and (orientation: portrait)').matches
      || (matchMedia('(max-width: 780px)').matches && !matchMedia('(max-height: 540px)').matches);
  }
  function applySplitStyle() {
    const body = document.getElementById('cfStageBody');
    const stage = document.getElementById('cfStage');
    if (!body || !stage || !body.style) return;
    const rm = (k) => { if (typeof body.style.removeProperty === 'function') body.style.removeProperty(k); };
    const set = (k, v) => { if (typeof body.style.setProperty === 'function') body.style.setProperty(k, v); };
    if (!C.splitRatio || stage.hidden) {
      rm('--cf-split-h');
      rm('--cf-split-v');
      return;
    }
    if (isPortraitSplit()) {
      rm('--cf-split-h');
      set('--cf-split-v', C.splitRatio + '%');
    } else {
      rm('--cf-split-v');
      set('--cf-split-h', C.splitRatio + '%');
    }
  }

  function bindSplitter(splitter, stageBody) {
    if (!splitter || !stageBody) return;
    let dragging = false;
    const onMove = (e) => {
      if (!dragging) return;
      const rect = stageBody.getBoundingClientRect();
      if (!rect || rect.width < 10 || rect.height < 10) return;
      const portrait = isPortraitSplit();
      const raw = portrait
        ? ((e.clientY - rect.top) / rect.height) * 100
        : ((e.clientX - rect.left) / rect.width) * 100;
      const min = portrait ? 48 : 48;
      const max = portrait ? 86 : 86;
      C.splitRatio = Math.round(Math.max(min, Math.min(max, raw)));
      applySplitStyle();
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove('drag');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    splitter.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      dragging = true;
      splitter.classList.add('drag');
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
    splitter.ondblclick = () => { C.splitRatio = 0; applySplitStyle(); };
  }

  /* ============================== Zoom-жесты сцены (pinch-to-zoom, двойной тап 2x, панорамирование, свайп слайдов) ============================== */
  function clampStagePan(stage, scale, x, y) {
    if (!stage || scale <= 1.02 || typeof stage.getBoundingClientRect !== 'function') return { x: 0, y: 0 };
    const rect = stage.getBoundingClientRect();
    const maxX = Math.max(0, ((scale - 1) * (rect.width || 0)) / 2);
    const maxY = Math.max(0, ((scale - 1) * (rect.height || 0)) / 2);
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y))
    };
  }

  function applyStageZoom() {
    const stage = document.getElementById('cfStage');
    const stageVid = document.getElementById('cfStageVideo');
    const resetBtn = document.getElementById('cfStageZoomReset');
    const z = C.stageZoom;
    if (!stage || !stageVid) return;
    const zoomed = z.scale > 1.02;
    if (!zoomed) {
      z.scale = 1;
      z.x = 0;
      z.y = 0;
      stage.classList.remove('is-zoomed');
      if (stageVid.style) stageVid.style.transform = '';
      if (resetBtn) resetBtn.hidden = true;
      return;
    }
    const clamped = clampStagePan(stage, z.scale, z.x, z.y);
    z.x = clamped.x;
    z.y = clamped.y;
    stage.classList.add('is-zoomed');
    const mirror = stageVid.classList && stageVid.classList.contains('mirror');
    if (stageVid.style) {
      stageVid.style.transform = `translate3d(${Math.round(z.x)}px, ${Math.round(z.y)}px, 0) scale(${z.scale.toFixed(3)})${mirror ? ' scaleX(-1)' : ''}`;
    }
    if (resetBtn) {
      resetBtn.hidden = false;
      resetBtn.textContent = `${z.scale.toFixed(1)}× · ${t('Сбросить')}`;
    }
  }

  function resetStageZoom() {
    C.stageZoom.scale = 1;
    C.stageZoom.x = 0;
    C.stageZoom.y = 0;
    applyStageZoom();
  }

  function toggleStageDoubleZoom(clientX, clientY) {
    const stage = document.getElementById('cfStage');
    const stageVid = document.getElementById('cfStageVideo');
    if (!stage || !stageVid || stageVid.hidden) return;
    if (C.stageZoom.scale > 1.15) {
      resetStageZoom();
      return;
    }
    const targetScale = 2.0;
    let x = 0;
    let y = 0;
    if (typeof clientX === 'number' && typeof clientY === 'number' && typeof stage.getBoundingClientRect === 'function') {
      const rect = stage.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        x = (cx - clientX) * (targetScale - 1);
        y = (cy - clientY) * (targetScale - 1);
      }
    }
    C.stageZoom.scale = targetScale;
    C.stageZoom.x = x;
    C.stageZoom.y = y;
    C.stageClean = false;
    stage.classList.remove('clean-ui');
    applyStageZoom();
  }

  function bindStageGestures(stage, stageVid) {
    if (!stage || !stageVid || typeof stage.addEventListener !== 'function') return;
    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let panActive = false;
    let panStartX = 0, panStartY = 0;
    let panBaseX = 0, panBaseY = 0;
    let tapStartX = 0, tapStartY = 0;
    let tapMoved = false;
    let lastTapAt = 0;
    let singleTapTimer = null;

    const isInteractive = (target) => Boolean(target && typeof target.closest === 'function' && target.closest('button, a, input, select'));
    const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    stage.addEventListener('touchstart', (e) => {
      if (!e.touches || isInteractive(e.target)) return;
      if (e.touches.length === 2) {
        pinchStartDist = touchDist(e.touches[0], e.touches[1]) || 1;
        pinchStartScale = C.stageZoom.scale || 1;
        panActive = false;
        tapMoved = true;
        if (singleTapTimer) { clearTimeout(singleTapTimer); singleTapTimer = null; }
      } else if (e.touches.length === 1) {
        const t0 = e.touches[0];
        tapStartX = t0.clientX;
        tapStartY = t0.clientY;
        tapMoved = false;
        if (C.stageZoom.scale > 1.02) {
          panActive = true;
          panStartX = t0.clientX;
          panStartY = t0.clientY;
          panBaseX = C.stageZoom.x;
          panBaseY = C.stageZoom.y;
        }
      }
    }, { passive: true });

    stage.addEventListener('touchmove', (e) => {
      if (!e.touches) return;
      if (e.touches.length === 2 && pinchStartDist > 0) {
        e.preventDefault();
        const dist = touchDist(e.touches[0], e.touches[1]);
        const nextScale = Math.max(1, Math.min(3.5, pinchStartScale * (dist / pinchStartDist)));
        C.stageZoom.scale = nextScale;
        applyStageZoom();
        return;
      }
      if (e.touches.length === 1) {
        const t0 = e.touches[0];
        if (Math.hypot(t0.clientX - tapStartX, t0.clientY - tapStartY) > 12) tapMoved = true;
        if (panActive && C.stageZoom.scale > 1.02) {
          e.preventDefault();
          C.stageZoom.x = panBaseX + (t0.clientX - panStartX);
          C.stageZoom.y = panBaseY + (t0.clientY - panStartY);
          applyStageZoom();
        }
      }
    }, { passive: false });

    stage.addEventListener('touchend', (e) => {
      if (!e.touches || e.touches.length < 2) pinchStartDist = 0;
      if (!e.touches || e.touches.length === 0) panActive = false;
      if (tapMoved || isInteractive(e.target) || !e.changedTouches || !e.changedTouches.length) return;
      const t0 = e.changedTouches[0];
      const now = Date.now();
      if (now - lastTapAt < 280) {
        lastTapAt = 0;
        if (singleTapTimer) { clearTimeout(singleTapTimer); singleTapTimer = null; }
        toggleStageDoubleZoom(t0.clientX, t0.clientY);
      } else {
        lastTapAt = now;
        if (isMobileViewport() && C.stageZoom.scale <= 1.02) {
          singleTapTimer = setTimeout(() => {
            singleTapTimer = null;
            if (!C.joined || C.stageZoom.scale > 1.02) return;
            C.stageClean = !C.stageClean;
            stage.classList.toggle('clean-ui', C.stageClean);
          }, 260);
        }
      }
    }, { passive: true });

    // На компьютере: двойной клик приближает демку/видео 2× + перетаскивание мышью при увеличении
    stage.addEventListener('dblclick', (e) => {
      if (isInteractive(e.target)) return;
      toggleStageDoubleZoom(e.clientX, e.clientY);
    });
    let mousePan = false;
    const onMouseMove = (e) => {
      if (!mousePan) return;
      C.stageZoom.x = panBaseX + (e.clientX - panStartX);
      C.stageZoom.y = panBaseY + (e.clientY - panStartY);
      applyStageZoom();
    };
    const onMouseUp = () => {
      if (!mousePan) return;
      mousePan = false;
      stage.classList.remove('is-panning');
      window.removeEventListener('pointermove', onMouseMove);
      window.removeEventListener('pointerup', onMouseUp);
      window.removeEventListener('pointercancel', onMouseUp);
    };
    stage.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || C.stageZoom.scale <= 1.02 || isInteractive(e.target)) return;
      mousePan = true;
      panStartX = e.clientX;
      panStartY = e.clientY;
      panBaseX = C.stageZoom.x;
      panBaseY = C.stageZoom.y;
      stage.classList.add('is-panning');
      window.addEventListener('pointermove', onMouseMove);
      window.addEventListener('pointerup', onMouseUp);
      window.addEventListener('pointercancel', onMouseUp);
    });
  }

  function getMobileSlideState() {
    const allPeople = sortedParticipants();
    const sharer = allPeople.find(p => p.screenOn) || null;
    const totalGridItems = allPeople.length + (sharer ? 1 : 0);
    const totalPages = Math.max(1, Math.ceil(totalGridItems / MOBILE_PAGE_SIZE));
    const hasSlideDeck = Boolean(sharer || allPeople.length >= 2);
    let curSlide = 0;
    if (sharer) {
      curSlide = (!C.pinnedId && C.mobileGalleryOnScreen) ? (1 + Math.min(totalPages - 1, Math.max(0, C.mobilePage))) : 0;
    } else if (hasSlideDeck) {
      curSlide = (C.pinnedId || C.prefs.viewMode === 'speaker') ? 0 : (1 + Math.min(totalPages - 1, Math.max(0, C.mobilePage)));
    }
    return { allPeople, sharer, totalPages, hasSlideDeck, curSlide, maxSlide: hasSlideDeck ? totalPages : 0 };
  }

  function goToMobileSlide(targetSlide) {
    if (!C.room) return false;
    const st = getMobileSlideState();
    if (!st.hasSlideDeck) return false;
    const next = Math.max(0, Math.min(st.maxSlide, Number(targetSlide) || 0));
    if (next === st.curSlide && !(next === 0 && C.pinnedId)) return false;
    resetStageZoom();
    C.stageClean = false;
    if (next === 0) {
      C.pinnedId = '';
      if (st.sharer) {
        C.mobileGalleryOnScreen = false;
        C.screenInGrid = false;
      } else {
        C.prefs.viewMode = 'speaker';
        savePrefs();
      }
    } else {
      C.pinnedId = '';
      C.mobilePage = next - 1;
      if (st.sharer) {
        C.mobileGalleryOnScreen = true;
        C.screenInGrid = true;
      } else {
        C.prefs.viewMode = 'gallery';
        savePrefs();
      }
    }
    patchHeaderAndDock();
    patchStageAndGrid();
    syncMediaElements();
    return true;
  }

  function stepMobileSlide(delta) {
    const st = getMobileSlideState();
    if (!st.hasSlideDeck) return false;
    return goToMobileSlide(st.curSlide + delta);
  }

  function bindMobileSwipe(area) {
    if (!area || typeof area.addEventListener !== 'function') return;
    let sx = 0, sy = 0, blocked = false;
    area.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1 || !isMobileViewport()) { sx = 0; return; }
      if (C.stageZoom.scale > 1.05) { sx = 0; blocked = true; return; }
      const tgt = e.target;
      // Не перехватываем свайп при прокрутке ленты камер, перетаскивании разделителя или нажатии кнопок
      blocked = Boolean(tgt && typeof tgt.closest === 'function' && tgt.closest('.cf-grid.filmstrip, .cf-splitter, button, a, input, select'));
      if (blocked) { sx = 0; return; }
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
    }, { passive: true });
    area.addEventListener('touchend', (e) => {
      if (blocked || !sx || !e.changedTouches || !e.changedTouches.length || !isMobileViewport()) {
        sx = 0; sy = 0; blocked = false;
        return;
      }
      if (C.stageZoom.scale > 1.05) { sx = 0; sy = 0; return; }
      const dx = e.changedTouches[0].clientX - sx;
      const dy = e.changedTouches[0].clientY - sy;
      sx = 0; sy = 0;
      if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.35) return;
      stepMobileSlide(dx < 0 ? 1 : -1);
    }, { passive: true });
  }

  function mountActiveShell() {
    const main = document.getElementById('main');
    if (!main || !C.room) return;
    if (C.shellMounted && document.getElementById('cfShell')) return;

    main.innerHTML = `<div class="pane cf-room" id="cfShell">
      <header class="cf-topbar" id="cfTopbar"></header>
      <div class="cf-workspace" id="cfWorkspace">
        <div class="cf-stage-area" id="cfStageArea">
          <div class="cf-react-layer" id="cfReactLayer" aria-hidden="true"></div>
          <div class="cf-stage-body" id="cfStageBody">
            <section class="cf-stage" id="cfStage" hidden>
              <div class="cf-stage-bar">
                <span class="cf-stage-badge" id="cfStageBadge"></span>
                <div class="cf-stage-acts">
                  <button type="button" class="cf-stage-hand-btn" id="cfStageHandBtn" title="${t('Поднятая рука')}" hidden>✋</button>
                  <button type="button" class="cf-stage-chip" id="cfStageToScreenBtn" hidden>${svg('screen')}<span>${t('К экрану')}</span></button>
                  <button type="button" class="cf-glass-ib" id="cfStageUnpinBtn" title="${t('Открепить')}" hidden>${svg('x')}</button>
                  <button type="button" class="cf-glass-ib cf-tile-more-stage" id="cfStageMoreBtn" title="${t('Управление участником')}" aria-label="${t('Управление участником')}" aria-haspopup="menu" hidden>${svg('moreV')}</button>
                </div>
              </div>
              <video id="cfStageVideo" class="cf-stage-video" autoplay playsinline muted hidden></video>
              <div class="cf-stage-ph" id="cfStagePh" hidden></div>
              <button type="button" class="cf-zoom-pill" id="cfStageZoomReset" hidden></button>
            </section>
            <div class="cf-splitter" id="cfSplitter" role="separator" tabindex="0" title="${t('Изменить разделение экрана')}" hidden><i></i></div>
            <div class="cf-grid-wrap" id="cfGridWrap">
              <div class="cf-grid" id="cfGrid"></div>
              <div class="cf-film-overflow" id="cfFilmOverflow" hidden></div>
            </div>
          </div>
          <div class="cf-pager" id="cfPager" hidden></div>
        </div>
        <div class="cf-drawer-host" id="cfDrawerHost"></div>
      </div>
      <div class="cf-unmute-host" id="cfUnmuteHost"></div>
      <div class="cf-tile-menu-host" id="cfTileMenuHost"></div>
      <footer class="cf-dock-wrap">
        <div class="cf-popover-host" id="cfPopoverHost"></div>
        <div class="cf-dock" id="cfDock"></div>
      </footer>
    </div>`;

    C.shellMounted = true;
    syncInCallLayout(true);
    applyExpandedState();
    applyConfPrefs();

    const unpinBtn = document.getElementById('cfStageUnpinBtn');
    if (unpinBtn) {
      unpinBtn.onclick = () => { C.pinnedId = ''; resetStageZoom(); patchHeaderAndDock(); patchStageAndGrid(); syncMediaElements(); };
    }
    const toScreenBtn = document.getElementById('cfStageToScreenBtn');
    if (toScreenBtn) {
      toScreenBtn.onclick = () => { C.pinnedId = ''; C.screenInGrid = false; C.mobileGalleryOnScreen = false; C.filmPage = 0; resetStageZoom(); patchHeaderAndDock(); patchStageAndGrid(); syncMediaElements(); };
    }
    const zoomResetBtn = document.getElementById('cfStageZoomReset');
    if (zoomResetBtn) {
      zoomResetBtn.onclick = (e) => { if (e && e.stopPropagation) e.stopPropagation(); resetStageZoom(); };
    }
    bindSplitter(document.getElementById('cfSplitter'), document.getElementById('cfStageBody'));
    bindStageGestures(document.getElementById('cfStage'), document.getElementById('cfStageVideo'));
    bindMobileSwipe(document.getElementById('cfStageArea'));
    const shellEl = document.getElementById('cfShell');
    if (shellEl && typeof shellEl.addEventListener === 'function') {
      shellEl.addEventListener('click', (e) => {
        const tgt = e && e.target;
        const inMenu = Boolean(tgt && typeof tgt.closest === 'function' && tgt.closest('.cf-tile-menu, [data-cf-tile-menu], #cfStageMoreBtn'));
        if (C.tileMenuId && !inMenu) closeTileMenu();
      });
    }
    const stageArea = document.getElementById('cfStageArea');
    if (stageArea && typeof stageArea.addEventListener === 'function') {
      stageArea.addEventListener('click', () => {
        if (C.popover) {
          C.popover = '';
          patchHeaderAndDock();
        }
      });
    }
  }

  function closeTileMenu() {
    C.tileMenuId = '';
    C.tileMenuAnchor = null;
    const hostEl = document.getElementById('cfTileMenuHost');
    if (hostEl) hostEl.innerHTML = '';
    const shell = document.getElementById('cfShell');
    if (shell && typeof shell.querySelectorAll === 'function') {
      shell.querySelectorAll('.cf-tile.menu-open').forEach(el => el.classList.remove('menu-open'));
      shell.querySelectorAll('.cf-tile-more.open, #cfStageMoreBtn.open').forEach(el => el.classList.remove('open'));
    }
  }

  function openTileMenu(uid, anchorEl) {
    if (!isHost() || !C.room || !uid || uid === C.room.teacherId) {
      closeTileMenu();
      return;
    }
    if (C.tileMenuId === uid) {
      closeTileMenu();
      return;
    }
    if (C.popover) {
      C.popover = '';
      patchHeaderAndDock();
    }
    C.tileMenuId = uid;
    C.tileMenuAnchor = anchorEl || null;
    renderTileMenu();
  }

  function renderTileMenu() {
    const hostEl = document.getElementById('cfTileMenuHost');
    const shell = document.getElementById('cfShell');
    if (!hostEl || !shell) return;
    if (!C.tileMenuId || !isHost() || !C.room) {
      hostEl.innerHTML = '';
      return;
    }
    const r = C.room;
    const p = (r.participants || []).find(x => x.userId === C.tileMenuId);
    if (!p || p.userId === r.teacherId) {
      closeTileMenu();
      return;
    }

    if (typeof shell.querySelectorAll === 'function') {
      shell.querySelectorAll('.cf-tile.menu-open').forEach(el => el.classList.remove('menu-open'));
      shell.querySelectorAll('.cf-tile-more.open, #cfStageMoreBtn.open').forEach(el => el.classList.remove('open'));
    }
    let anchor = C.tileMenuAnchor;
    if (!anchor || anchor.hidden || anchor.isConnected === false) {
      const stageBtn = document.getElementById('cfStageMoreBtn');
      if (stageBtn && !stageBtn.hidden && stageBtn.dataset.cfTileMenu === p.userId) {
        anchor = stageBtn;
      } else {
        const tileBtn = shell.querySelector(`.cf-tile-more[data-cf-tile-menu="${CSS.escape(p.userId)}"]`);
        if (tileBtn && !tileBtn.hidden) anchor = tileBtn;
      }
      C.tileMenuAnchor = anchor || null;
    }
    if (anchor && anchor.classList) anchor.classList.add('open');
    const tileEl = shell.querySelector(`.cf-tile[data-cf-tile="${CSS.escape(p.userId)}"]`);
    if (tileEl && tileEl.classList) tileEl.classList.add('menu-open');

    const micLocked = isUserMicLocked(p.userId);
    const hasScr = canUserShareScreen(p.userId);
    const isPinned = C.pinnedId === p.userId;
    const isMob = isMobileViewport();

    hostEl.innerHTML = `
      ${isMob ? '<div class="cf-tm-backdrop" id="cfTmBackdrop"></div>' : ''}
      <div class="cf-tile-menu ${isMob ? 'is-sheet' : ''}" id="cfTileMenu" role="menu" data-uid="${esc(p.userId)}">
        <div class="cf-tm-head">
          <span class="ava sm" style="--h:${hue(p.userId)}">${initials(p.fio)}</span>
          <div class="cf-tm-meta">
            <b>${esc(p.fio)}</b>
            <small>${esc(p.group || t('Студент'))}</small>
          </div>
          ${isMob ? `<button type="button" class="ib sm" id="cfTmClose" aria-label="${t('Закрыть')}">${svg('x')}</button>` : ''}
        </div>
        <div class="cf-tm-status">
          <span class="cf-tm-chip ${micLocked ? 'locked' : p.micOn ? 'on' : ''}">${svg(micLocked ? 'lock' : p.micOn ? 'mic' : 'micOff')}<span>${esc(micLocked ? t('Микрофон запрещён') : p.micOn ? t('Микрофон вкл') : t('Микрофон выкл'))}</span></span>
          ${hasScr ? `<span class="cf-tm-chip on">${svg('screen')}<span>${t('Экран разрешён')}</span></span>` : ''}
        </div>
        <div class="cf-tm-list">
          ${p.micOn ? `
            <button type="button" class="cf-tm-item" role="menuitem" data-tm-act="mute_user">${svg('micOff')}<span>${t('Выключить микрофон')}</span></button>
          ` : (!micLocked ? `
            <button type="button" class="cf-tm-item" role="menuitem" data-tm-act="request_unmute">${svg('mic')}<span>${t('Попросить включить микрофон')}</span></button>
          ` : '')}
          <button type="button" class="cf-tm-item ${micLocked ? 'active' : ''}" role="menuitem" data-tm-act="${micLocked ? 'unlock_mic' : 'lock_mic'}">${svg(micLocked ? 'unlock' : 'lock')}<span>${t(micLocked ? 'Разрешить микрофон' : 'Запретить микрофон')}</span></button>
          ${p.camOn ? `
            <button type="button" class="cf-tm-item" role="menuitem" data-tm-act="stop_cam">${svg('videoOff')}<span>${t('Выключить камеру')}</span></button>
          ` : ''}
          <button type="button" class="cf-tm-item ${hasScr ? 'active' : ''}" role="menuitem" data-tm-act="${hasScr ? 'revoke_screen' : 'grant_screen'}">${svg(hasScr ? 'screenOff' : 'screen')}<span>${t(hasScr ? 'Отозвать демку экрана' : 'Разрешить демку экрана')}</span></button>
          <button type="button" class="cf-tm-item ${isPinned ? 'active' : ''}" role="menuitem" data-tm-act="pin">${svg('pin')}<span>${t(isPinned ? 'Открепить' : 'Закрепить на экране')}</span></button>
          ${p.handRaised ? `
            <button type="button" class="cf-tm-item" role="menuitem" data-tm-act="lower_hand">${svg('hand')}<span>${t('Опустить руку')}</span></button>
          ` : ''}
          <div class="cf-tm-sep"></div>
          <button type="button" class="cf-tm-item warn" role="menuitem" data-tm-act="kick_user">${svg('userMinus')}<span>${t('Удалить из конференции')}</span></button>
          <button type="button" class="cf-tm-item danger" role="menuitem" data-tm-act="ban_user">${svg('ban')}<span>${t('Отстранить от занятия')}</span></button>
        </div>
      </div>
    `;

    const menu = hostEl.querySelector('#cfTileMenu');
    if (menu && !isMob && anchor && typeof anchor.getBoundingClientRect === 'function' && typeof shell.getBoundingClientRect === 'function') {
      const a = anchor.getBoundingClientRect();
      const s = shell.getBoundingClientRect();
      if (s && s.width > 0 && s.height > 0 && a && (a.width > 0 || a.height > 0)) {
        const mw = menu.offsetWidth || 264;
        const mh = menu.offsetHeight || 310;
        let left = a.right - s.left - mw;
        if (left < 8) left = Math.min(a.left - s.left, s.width - mw - 8);
        left = Math.max(8, Math.min(s.width - mw - 8, left));
        let top = a.bottom - s.top + 6;
        const maxBottom = s.height - 72;
        if (top + mh > maxBottom) {
          top = a.top - s.top - mh - 6;
        }
        top = Math.max(52, Math.min(Math.max(52, maxBottom - mh), top));
        menu.style.left = Math.round(left) + 'px';
        menu.style.top = Math.round(top) + 'px';
      }
    }

    const backdrop = hostEl.querySelector('#cfTmBackdrop');
    if (backdrop) backdrop.onclick = () => closeTileMenu();
    const closeBtn = hostEl.querySelector('#cfTmClose');
    if (closeBtn) closeBtn.onclick = () => closeTileMenu();

    hostEl.querySelectorAll('[data-tm-act]').forEach(btn => {
      btn.onclick = (e) => {
        if (e && e.stopPropagation) e.stopPropagation();
        const act = btn.dataset.tmAct;
        closeTileMenu();
        if (act === 'pin') {
          C.pinnedId = C.pinnedId === p.userId ? '' : p.userId;
          C.screenInGrid = false;
          C.mobileGalleryOnScreen = false;
          C.filmPage = 0;
          resetStageZoom();
          patchHeaderAndDock();
          patchStageAndGrid();
          syncMediaElements();
          return;
        }
        if (act === 'kick_user') {
          showConfConfirm(
            t('Удалить участника из конференции?'),
            t('{fio} будет отключён(а) от текущего эфира, но сможет подключиться снова.', { fio: p.fio }),
            t('Удалить из эфира'),
            () => moderate('kick_user', { targetId: p.userId })
          );
          return;
        }
        if (act === 'ban_user') {
          showConfConfirm(
            t('Отстранить от занятия?'),
            t('{fio} будет удалён(а) из конференции и не сможет вернуться на это занятие, пока вы не снимете ограничение.', { fio: p.fio }),
            t('Отстранить'),
            () => moderate('ban_user', { targetId: p.userId })
          );
          return;
        }
        moderate(act, { targetId: p.userId });
      };
    });
  }

  function renderUnmutePrompt() {
    const hostEl = document.getElementById('cfUnmuteHost');
    if (!hostEl) return;
    if (!C.unmuteRequest || C.micOn || isMyMicLocked() || isHost()) {
      hostEl.innerHTML = '';
      return;
    }
    hostEl.innerHTML = `
      <div class="cf-unmute-card" id="cfUnmutePrompt" role="alertdialog" aria-live="polite">
        <span class="cf-unmute-ic">${svg('mic')}</span>
        <div class="cf-unmute-txt">
          <b>${t('Преподаватель просит вас включить микрофон')}</b>
          ${C.unmuteRequest.by ? `<small>${esc(C.unmuteRequest.by)}</small>` : ''}
        </div>
        <div class="cf-unmute-acts">
          <button type="button" class="btn sm pri" id="cfUnmuteAccept">${t('Включить микрофон')}</button>
          <button type="button" class="btn sm" id="cfUnmuteDecline">${t('Позже')}</button>
        </div>
      </div>
    `;
    const acc = hostEl.querySelector('#cfUnmuteAccept');
    if (acc) acc.onclick = () => { C.unmuteRequest = null; renderUnmutePrompt(); setMic(true, false); };
    const dec = hostEl.querySelector('#cfUnmuteDecline');
    if (dec) dec.onclick = () => { C.unmuteRequest = null; renderUnmutePrompt(); };
  }

  function patchActiveRoom() {
    if (!C.joined || !C.room) return;
    if (C.viewedId !== C.activeId || !/^#\/conf\//.test(location.hash)) return;
    if (!document.getElementById('cfShell')) {
      C.shellMounted = false;
      mountActiveShell();
    }
    syncInCallLayout(true);
    patchHeaderAndDock();
    patchStageAndGrid();
    patchDrawer();
    renderUnmutePrompt();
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

  function getConnectionHealth() {
    if (!C.joined || !C.room) return null;
    const now = Date.now();
    if (C.sseAbort && C.sseConnected === false) {
      if (C.sseEverConnected || !C.sseStartedAt || now - C.sseStartedAt >= 2500) {
        return { state: 'offline', label: t('Переподключение…'), actionable: true };
      }
      return { state: 'connecting', label: t('Подключение…'), actionable: false };
    }
    const myId = M && M.user ? M.user.id : '';
    const remotes = (C.room.participants || []).filter(p => p && p.userId && p.userId !== myId);
    if (!remotes.length) return null;
    let connected = 0;
    let failed = 0;
    let poor = 0;
    for (const p of remotes) {
      const e = C.peers.get(p.userId);
      const pc = e && e.pc;
      if (!pc) continue;
      if (isPeerConnected(e)) {
        connected += 1;
        if (e.netTier === 'poor') poor += 1;
      } else if (
        pc.connectionState === 'failed'
        || pc.iceConnectionState === 'failed'
        || ((pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected') && e.disconnectedSince && now - e.disconnectedSince >= 5000)
        || (e.createdAt && now - e.createdAt >= 10000)
      ) {
        failed += 1;
      }
    }
    if (failed > 0) return { state: 'problem', label: t('Переподключить связь'), actionable: true };
    if (connected < remotes.length) return { state: 'connecting', label: t('Подключение…'), actionable: false };
    if (poor > 0) return { state: 'degraded', label: t('Слабый сигнал'), actionable: true };
    return { state: 'ok', label: t('Связь стабильна'), actionable: false };
  }

  function reconnectConferencePeers() {
    if (!C.joined || !C.room || !C.activeId) return;
    if (C.sseConnected === false) connectEvents(C.activeId);
    const myId = M && M.user ? M.user.id : '';
    let resetCount = 0;
    for (const p of C.room.participants || []) {
      if (!p || !p.userId || p.userId === myId) continue;
      const e = C.peers.get(p.userId);
      const pc = e && e.pc;
      const isOk = isPeerConnected(e);
      if (!isOk) {
        closePeer(p.userId);
        ensurePeer(p.userId);
        resetCount += 1;
      } else if (e && e.netTier === 'poor') {
        try { if (typeof pc.restartIce === 'function') pc.restartIce(); } catch {}
        scheduleNegotiation(p.userId, e, true);
        resetCount += 1;
      }
    }
    toast(t(resetCount ? 'Переподключаем связь…' : 'Проверяем подключение…'));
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
    const hasSharer = people.some(p => p.screenOn);
    const isSpeaker = hasSharer
      ? (!C.screenInGrid && !(isMobileViewport() && C.mobileGalleryOnScreen)) || Boolean(C.pinnedId)
      : (C.prefs.viewMode === 'speaker' || Boolean(C.pinnedId));
    const qPreset = SCREEN_QUALITY_PRESETS[C.prefs.screenQuality] || SCREEN_QUALITY_PRESETS.high;

    // Верхняя панель в едином стиле KU Message + понятные кнопки вида и полного экрана
    const isRecLive = Boolean(C.rec.active || r.recordingActive);
    const recStartAt = C.rec.startedAt || r.recordingStartedAt || Date.now();
    const connHealth = getConnectionHealth();
    C.lastConnPillKey = connHealth ? `${connHealth.state}:${connHealth.actionable ? 1 : 0}` : '';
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
          ${connHealth && connHealth.state !== 'ok' ? (
            connHealth.actionable
              ? `<button type="button" class="cf-conn-pill is-${connHealth.state}" id="cfConnPill" title="${t('Нажмите, чтобы переподключить WebRTC-связь')}"><i class="cf-conn-dot"></i><span>${esc(connHealth.label)}</span></button>`
              : `<span class="cf-conn-pill is-${connHealth.state}" id="cfConnPill"><i class="cf-conn-dot"></i><span>${esc(connHealth.label)}</span></span>`
          ) : ''}
        </div>
        <div class="cf-tb-r">
          ${isRecLive ? `
            <span class="cf-rec-badge" id="cfRecBadge" title="${t('Идёт запись конференции')}">
              <i class="cf-rec-dot"></i>
              <span>REC</span>
              <em id="cfRecClock">${fmtDur(Date.now() - recStartAt)}</em>
            </span>
          ` : (C.rec.uploading ? `
            <span class="cf-rec-badge saving" id="cfRecBadge">
              <span>${t('Сохранение…')}</span>
            </span>
          ` : '')}
          ${handsCount ? `
            <button type="button" class="cf-tb-btn cf-tb-hand-alert" id="cfBtnHandsTop" title="${t('Показать очередь поднятых рук')}">
              <span>✋ ${handsCount}</span>
            </button>
          ` : ''}
          <div class="cf-view-sw" role="group" aria-label="${t('Вид конференции')}">
            <button type="button" class="cf-vs-btn ${!isSpeaker ? 'on' : ''}" id="cfViewGallery" title="${t(hasSharer ? 'Показать экран и все камеры сеткой' : 'Все участники сеткой')}">
              ${svg('grid')}<span>${t('Сетка')}</span>
            </button>
            <button type="button" class="cf-vs-btn ${isSpeaker ? 'on' : ''}" id="cfViewSpeaker" title="${t(hasSharer ? 'Развернуть экран' : 'Крупно активный докладчик')}">
              ${svg(hasSharer ? 'screen' : 'user')}<span>${t(hasSharer ? 'Экран' : 'Докладчик')}</span>
            </button>
          </div>
          <button type="button" class="cf-tb-btn ${C.expanded ? 'on' : ''}" id="cfBtnExpand" title="${t(C.expanded ? 'Вернуть обычный размер (F)' : 'Развернуть на весь экран (F)')}">
            ${svg(C.expanded ? 'minimize' : 'expand')}<span>${t(C.expanded ? 'Свернуть' : 'Во весь экран')}</span>
          </button>
        </div>
      `;
      const connPill = topbar.querySelector('#cfConnPill');
      if (connPill && connPill.tagName === 'BUTTON') connPill.onclick = () => reconnectConferencePeers();
      const topHands = topbar.querySelector('#cfBtnHandsTop');
      if (topHands) topHands.onclick = () => { C.drawer = 'people'; patchHeaderAndDock(); patchDrawer(); };
      topbar.querySelector('#cfViewGallery').onclick = () => {
        C.pinnedId = '';
        if (people.some(p => p.screenOn)) {
          C.screenInGrid = true;
          C.mobileGalleryOnScreen = true;
        }
        resetStageZoom();
        updatePref({ viewMode: 'gallery' });
      };
      topbar.querySelector('#cfViewSpeaker').onclick = () => {
        const curSharer = (C.room && C.room.participants || []).some(p => p.screenOn);
        C.pinnedId = '';
        C.screenInGrid = false;
        C.mobileGalleryOnScreen = false;
        C.filmPage = 0;
        resetStageZoom();
        if (curSharer) {
          patchActiveRoom();
        } else {
          updatePref({ viewMode: 'speaker' });
        }
      };
      topbar.querySelector('#cfBtnExpand').onclick = () => toggleFullConference();
    }

    // Нижняя панель управления: на ПК — компактная строка Zoom/Teams без дублирующих кнопок, на телефоне — 5 кнопок + шторка «Ещё»
    const dock = document.getElementById('cfDock');
    if (dock) {
      const moreOpen = C.popover === 'more';
      const canFlipCam = Boolean(C.camOn && C.devices && C.devices.cams && C.devices.cams.length > 1);
      const canRec = Boolean(host && r.allowRecording !== false);
      const micLocked = isMyMicLocked();
      const moreAlert = Boolean(handsCount || (!host && C.handRaised) || C.screenOn || C.rec.active || C.drawer === 'people' || C.drawer === 'devices' || C.popover === 'react' || C.popover === 'host');
      dock.innerHTML = `
        <div class="cf-dock-group cf-dock-left">
          <button type="button" class="cf-d-btn ${micLocked ? 'muted locked-mic' : C.micOn ? 'on' : 'muted'}" id="cfMicBtn" title="${t(micLocked ? 'Микрофон запрещён преподавателем' : C.micOn ? 'Выключить микрофон (M)' : 'Включить микрофон (M)')}">
            <span class="cf-d-ic">
              ${svg(C.micOn ? 'mic' : 'micOff')}
              ${micLocked ? `<em class="cf-d-lock" aria-hidden="true">${svg('lock')}</em>` : ''}
            </span>
            <span class="cf-d-lbl">${t('Микрофон')}</span>
          </button>

          <button type="button" class="cf-d-btn ${C.camOn ? 'on' : 'off-cam'}" id="cfCamBtn" title="${t(C.camOn ? 'Выключить камеру (V)' : 'Включить камеру (V)')}">
            <span class="cf-d-ic">${svg(C.camOn ? 'video' : 'videoOff')}</span>
            <span class="cf-d-lbl">${t('Камера')}</span>
          </button>
        </div>

        <div class="cf-dock-group cf-dock-center">
          <button type="button" class="cf-d-btn ${C.drawer === 'chat' ? 'active-tab' : ''}" id="cfBtnChat" title="${t('Чат конференции')}">
            <span class="cf-d-ic">
              ${svg('chat')}
              ${C.unreadChat ? `<em class="cf-d-badge">${C.unreadChat}</em>` : ''}
            </span>
            <span class="cf-d-lbl">${t('Чат')}</span>
          </button>

          <button type="button" class="cf-d-btn only-cf-m ${moreOpen ? 'active-tab' : ''} ${!host && C.handRaised ? 'hand' : ''}" id="cfMoreBtn" aria-expanded="${moreOpen}" title="${t('Ещё')}">
            <span class="cf-d-ic">
              ${svg('more')}
              ${moreAlert ? `<em class="cf-d-more-dot">${handsCount ? handsCount : ''}</em>` : ''}
            </span>
            <span class="cf-d-lbl">${t('Ещё')}</span>
          </button>

          <div class="cf-dock-more ${moreOpen ? 'open' : ''}" id="cfDockMore">
            <button type="button" class="cf-d-btn ${C.drawer === 'people' ? 'active-tab' : ''}" id="cfBtnPeople" title="${t('Список участников')}">
              <span class="cf-d-ic">
                ${svg('users')}
                <em class="cf-d-cnt">${people.length}</em>
                ${handsCount ? `<em class="cf-d-hand-dot" title="${t('Поднятые руки')}">✋${handsCount}</em>` : ''}
              </span>
              <span class="cf-d-lbl">${t('Участники')}</span>
            </button>

            <button type="button" class="cf-d-btn cf-d-share ${C.screenOn ? 'sharing' : ''} ${!allowScr ? 'locked' : ''}" id="cfScreenBtn" title="${t(C.screenOn ? 'Остановить демонстрацию экрана' : allowScr ? 'Показать свой экран' : 'Преподаватель может выдать право на экран')} (${esc(qPreset.maxWidth === 3840 ? '4K' : qPreset.maxWidth === 1920 ? '1080p' : '720p')})">
              <span class="cf-d-ic">${svg(C.screenOn ? 'screenOff' : 'screen')}</span>
              <span class="cf-d-lbl">${t(C.screenOn ? 'Стоп экран' : 'Экран')}</span>
            </button>

            ${!host ? `
              <button type="button" class="cf-d-btn ${C.handRaised ? 'hand' : ''}" id="cfHandBtn" title="${t(C.handRaised ? 'Опустить руку (H)' : 'Поднять руку (H)')}">
                <span class="cf-d-ic">${svg('hand')}</span>
                <span class="cf-d-lbl">${t(C.handRaised ? 'Опустить' : 'Рука')}</span>
              </button>
            ` : ''}

            ${canRec ? `
              <button type="button" class="cf-d-btn cf-d-rec ${C.rec.active ? 'rec-on' : ''} ${C.rec.uploading ? 'busy' : ''}" id="cfRecBtn" ${C.rec.uploading ? 'disabled' : ''} title="${t(C.rec.uploading ? 'Сохранение записи…' : C.rec.active ? 'Остановить и сохранить запись' : 'Начать запись конференции')}">
                <span class="cf-d-ic">${svg('rec')}</span>
                <span class="cf-d-lbl">${t(C.rec.uploading ? 'Сохраняем' : C.rec.active ? 'Стоп REC' : 'Запись')}</span>
              </button>
            ` : ''}

            <button type="button" class="cf-d-btn ${C.popover === 'react' ? 'active-tab' : ''}" id="cfReactBtn" title="${t('Отправить реакцию')}">
              <span class="cf-d-ic">${svg('smile')}</span>
              <span class="cf-d-lbl">${t('Реакции')}</span>
            </button>

            ${canFlipCam ? `
              <button type="button" class="cf-d-btn only-cf-m" id="cfFlipCamBtn" title="${t('Переключить камеру')}">
                <span class="cf-d-ic">${svg('flipCam')}</span>
                <span class="cf-d-lbl">${t('Камера ↺')}</span>
              </button>
            ` : ''}

            ${host ? `
              <button type="button" class="cf-d-btn ${C.popover === 'host' || r.allowStudentScreen ? 'active-tab' : ''}" id="cfHostScreenPerm" title="${t('Управление конференцией и правами студентов')}">
                <span class="cf-d-ic">${svg('shield')}</span>
                <span class="cf-d-lbl">${t('Управление')}</span>
              </button>
            ` : ''}

            <button type="button" class="cf-d-btn ${C.drawer === 'devices' ? 'active-tab' : ''}" id="cfBtnDevices" title="${t('Настройки микрофона и камеры')}">
              <span class="cf-d-ic">${svg('sliders')}</span>
              <span class="cf-d-lbl">${t('Настройки')}</span>
            </button>
          </div>
        </div>

        <div class="cf-dock-group cf-dock-right">
          ${host ? `
            <button type="button" class="cf-zoom-end" id="cfEndAllBtn" title="${t('Завершить или выйти из конференции')}">
              <span class="cf-end-ic only-cf-m">${svg('phoneOff')}</span>
              <span>${t('Завершить')}</span>
            </button>
          ` : `
            <button type="button" class="cf-zoom-end" id="cfLeaveBtn" title="${t('Выйти из конференции')}">
              <span class="cf-end-ic only-cf-m">${svg('phoneOff')}</span>
              <span>${t('Выйти')}</span>
            </button>
          `}
        </div>
      `;
      dock.querySelector('#cfMicBtn').onclick = () => { if (C.popover === 'more') C.popover = ''; setMic(!C.micOn, false); };
      dock.querySelector('#cfCamBtn').onclick = () => { if (C.popover === 'more') C.popover = ''; toggleCamera(); };
      dock.querySelector('#cfMoreBtn').onclick = () => { C.popover = C.popover === 'more' ? '' : 'more'; patchHeaderAndDock(); };
      dock.querySelector('#cfBtnPeople').onclick = () => { C.popover = ''; C.drawer = C.drawer === 'people' ? '' : 'people'; patchHeaderAndDock(); patchDrawer(); };
      dock.querySelector('#cfBtnChat').onclick = () => { C.popover = ''; C.drawer = C.drawer === 'chat' ? '' : 'chat'; if (C.drawer === 'chat') C.unreadChat = 0; patchHeaderAndDock(); patchDrawer(); };
      dock.querySelector('#cfScreenBtn').onclick = () => { C.popover = ''; patchHeaderAndDock(); toggleScreenShare(); };
      const handBtn = dock.querySelector('#cfHandBtn');
      if (handBtn) handBtn.onclick = () => { C.popover = ''; patchHeaderAndDock(); toggleHand(); };
      const recBtn = dock.querySelector('#cfRecBtn');
      if (recBtn) {
        recBtn.onclick = () => {
          C.popover = '';
          if (C.rec.active) stopConfRecording({ discard: false });
          else startConfRecording();
        };
      }
      dock.querySelector('#cfReactBtn').onclick = () => { C.popover = C.popover === 'react' ? '' : 'react'; patchHeaderAndDock(); };
      dock.querySelector('#cfBtnDevices').onclick = async () => { C.popover = ''; C.drawer = C.drawer === 'devices' ? '' : 'devices'; await refreshDevices(); patchHeaderAndDock(); patchDrawer(); };
      const leaveBtn = dock.querySelector('#cfLeaveBtn');
      if (leaveBtn) leaveBtn.onclick = () => leaveConference(false);
      const flipBtn = dock.querySelector('#cfFlipCamBtn');
      if (flipBtn) flipBtn.onclick = () => { C.popover = ''; patchHeaderAndDock(); switchCameraDevice(); };
      const endBtn = dock.querySelector('#cfEndAllBtn');
      if (endBtn) endBtn.onclick = () => { C.popover = ''; endConferenceForAll(); };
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
          ${r.allowRecording === false ? `
            <div class="cf-pop-note">${svg('videoOff')}<span>${t('Запись отключена перед началом')}</span></div>
          ` : (C.rec.active || r.hasRecording) ? `
            <button type="button" class="cf-pop-act danger" id="cfPopRecDiscard">${svg('trash')}<span>${t('Убрать запись (не сохранять)')}</span></button>
          ` : ''}
        </div>`;
        pop.querySelector('#cfPopAllowScr').onchange = (e) => moderate('allow_student_screen', { on: e.target.checked });
        const popDiscard = pop.querySelector('#cfPopRecDiscard');
        if (popDiscard) popDiscard.onclick = () => {
          C.popover = '';
          patchHeaderAndDock();
          stopConfRecording({ discard: true });
        };
        pop.querySelector('#cfPopMuteAll').onclick = () => { C.popover = ''; patchHeaderAndDock(); moderate('mute_all'); };
        const lowAll = pop.querySelector('#cfPopLowerAll');
        if (lowAll) lowAll.onclick = () => { C.popover = ''; patchHeaderAndDock(); moderate('lower_all_hands'); };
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
    const people = allPeople;
    const isMob = isMobileViewport();

    const sharer = allPeople.find(p => p.screenOn) || null;
    if (allPeople.length <= 1 && !sharer) C.pinnedId = '';
    const pinnedPeer = C.pinnedId ? allPeople.find(p => p.userId === C.pinnedId) : null;
    if (!sharer) {
      C.mobileGalleryOnScreen = false;
      C.screenInGrid = false;
    }
    const gridInsteadOfScreen = Boolean(sharer && !pinnedPeer && (C.screenInGrid || (isMob && C.mobileGalleryOnScreen)));

    // В режиме «Докладчик» на главную сцену всегда выводится тот, кто говорит прямо сейчас (любой участник, включая тебя),
    // либо последний докладчик / поднявший руку / преподаватель
    let speakerPeer = null;
    if (!sharer && !pinnedPeer && C.prefs.viewMode === 'speaker' && allPeople.length > 1) {
      const isPresent = (uid) => Boolean(uid && allPeople.some(p => p.userId === uid));
      const activeSpeakingId = isPresent(C.activeSpeakerId)
        ? C.activeSpeakerId
        : ([...C.speaking].find(uid => isPresent(uid))
          || (isPresent(C.lastSpeakerId) ? C.lastSpeakerId : ''));
      speakerPeer = allPeople.find(p => p.userId === activeSpeakingId)
        || handQueue[0]
        || allPeople.find(p => p.userId === r.teacherId)
        || allPeople.find(p => p.camOn)
        || allPeople.find(p => p.userId !== myId)
        || allPeople[0];
    }

    // Определяем, что на главной сцене:
    // 1) явно увеличенная нажатием камера (pinnedPeer)
    // 2) демонстрация экрана (sharer, если пользователь не переключил экран в общую сетку с вебками)
    // 3) активный докладчик (Speaker View)
    const showScreenOnStage = Boolean(sharer && !pinnedPeer && !gridInsteadOfScreen);
    const showScreenInGrid = Boolean(sharer && !pinnedPeer && gridInsteadOfScreen);
    const stagePeer = showScreenOnStage ? null : (pinnedPeer || speakerPeer);
    const hasStage = Boolean(showScreenOnStage || stagePeer);
    const hideStagePeerTile = Boolean(!showScreenOnStage && stagePeer && allPeople.length > 1);
    area.classList.toggle('with-stage', hasStage);
    const stageBody = document.getElementById('cfStageBody');
    if (stageBody) {
      stageBody.classList.toggle('with-stage', hasStage);
      stageBody.classList.toggle('is-screen', showScreenOnStage);
    }
    stage.hidden = !hasStage;
    stage.classList.toggle('is-speaking', Boolean(!showScreenOnStage && stagePeer && C.speaking.has(stagePeer.userId)));
    const splitter = document.getElementById('cfSplitter');
    if (splitter) splitter.hidden = !hasStage;
    applySplitStyle();

    const badge = document.getElementById('cfStageBadge');
    const unpinBtn = document.getElementById('cfStageUnpinBtn');
    const toScreenBtn = document.getElementById('cfStageToScreenBtn');
    const stageHandBtn = document.getElementById('cfStageHandBtn');
    const stageMoreBtn = document.getElementById('cfStageMoreBtn');
    const stageVid = document.getElementById('cfStageVideo');
    const stagePh = document.getElementById('cfStagePh');

    let nextTargetKey = '';
    if (hasStage) {
      if (showScreenOnStage) {
        nextTargetKey = 'screen:' + sharer.userId;
        const qTag = sharer.userId === myId ? ` · ${C.prefs.screenQuality === 'max' ? '4K' : C.prefs.screenQuality === 'balanced' ? '720p' : '1080p'}` : '';
        if (badge) {
          badge.title = sharer.fio;
          badge.innerHTML = `${svg('screen')} <span class="cf-sb-name"><b>${esc(shortFio(sharer.fio, allPeople))}</b> · ${t('Демонстрация экрана')}${qTag}</span>`;
        }
        if (unpinBtn) unpinBtn.hidden = true;
        if (toScreenBtn) toScreenBtn.hidden = true;
        if (stageHandBtn) stageHandBtn.hidden = true;
        if (stageMoreBtn) { stageMoreBtn.hidden = true; stageMoreBtn.classList.remove('open'); }
        if (stageVid) {
          stageVid.muted = true;
          stageVid.classList.remove('mirror');
          stageVid.style.objectFit = 'contain';
          stageVid.dataset.stageTarget = nextTargetKey;
        }
        if (stagePh) {
          stagePh.innerHTML = `<span class="ava xl" style="--h:${hue(sharer.userId)}">${initials(sharer.fio)}</span><b>${esc(sharer.fio)}</b><small>${t('Подключение демонстрации экрана…')}</small>`;
        }
      } else if (stagePeer) {
        nextTargetKey = 'cam:' + stagePeer.userId;
        const rank = handRank.get(stagePeer.userId);
        updateStageSpeakerBadge(stagePeer, Boolean(pinnedPeer));
        if (unpinBtn) unpinBtn.hidden = !pinnedPeer;
        if (toScreenBtn) toScreenBtn.hidden = !(pinnedPeer && sharer);
        if (stageMoreBtn) {
          const canModStage = Boolean(host && stagePeer.userId !== r.teacherId);
          stageMoreBtn.hidden = !canModStage;
          stageMoreBtn.dataset.cfTileMenu = canModStage ? stagePeer.userId : '';
          stageMoreBtn.classList.toggle('open', canModStage && C.tileMenuId === stagePeer.userId);
          stageMoreBtn.onclick = (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            if (canModStage) openTileMenu(stagePeer.userId, stageMoreBtn);
          };
        }
        if (stageHandBtn) {
          const canLowerStage = stagePeer.userId === myId || host;
          stageHandBtn.hidden = !stagePeer.handRaised;
          stageHandBtn.classList.toggle('can-lower', canLowerStage);
          const stageHandTitle = t(stagePeer.userId === myId ? 'Опустить свою руку' : host ? 'Опустить руку участника' : 'Поднятая рука');
          stageHandBtn.innerHTML = `<span class="cf-hp-ic" aria-hidden="true">✋</span>${handQueue.length > 1 && rank ? `<b class="cf-hand-num">#${rank}</b>` : ''}<span class="cf-hp-x" aria-hidden="true">✕</span>`;
          stageHandBtn.title = stageHandTitle;
          stageHandBtn.setAttribute('aria-label', stageHandTitle);
          stageHandBtn.onclick = (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            if (stagePeer.userId === myId) toggleHand();
            else if (host) moderate('lower_hand', { targetId: stagePeer.userId });
          };
        }
        if (stageVid) {
          stageVid.muted = true;
          stageVid.classList.toggle('mirror', stagePeer.userId === myId);
          stageVid.style.objectFit = 'cover';
          stageVid.dataset.stageTarget = nextTargetKey;
        }
        if (stagePh) {
          stagePh.innerHTML = `<span class="ava xxl" style="--h:${hue(stagePeer.userId)}">${initials(stagePeer.fio)}</span><b>${esc(stagePeer.fio)}</b><small>${t(stagePeer.camOn ? 'Подключение камеры…' : 'Камера выключена')}</small>`;
        }
      }
    } else if (stageVid) {
      stageVid.dataset.stageTarget = '';
      stageVid.hidden = true;
      stageVid.classList.remove('is-ready');
      if (stageVid.srcObject) stageVid.srcObject = null;
      if (stagePh) stagePh.hidden = true;
      if (toScreenBtn) toScreenBtn.hidden = true;
      if (stageHandBtn) stageHandBtn.hidden = true;
      if (stageMoreBtn) { stageMoreBtn.hidden = true; stageMoreBtn.classList.remove('open'); }
    }

    if (C.stageZoom.targetKey !== nextTargetKey) {
      C.stageZoom.targetKey = nextTargetKey;
      resetStageZoom();
    }

    // Режим сцены (справа от демонстрации/докладчика): показываем ровно до 3 полноценных камер,
    // а остальных участников аккуратно прячем в компактную плашку (+N ещё / ‹ › / Сетка).
    // Режим сетки: на ПК показываем ВСЕ камеры (+ демку как равную по размеру плитку!), на телефоне — по 4 на страницу.
    const mobileGal = !hasStage && isMob;
    const screenTileKey = showScreenInGrid && sharer ? ('screen:' + sharer.userId) : '';
    const totalGridItems = people.length + (showScreenInGrid ? 1 : 0);
    const totalPages = isMob ? Math.max(1, Math.ceil(totalGridItems / MOBILE_PAGE_SIZE)) : 1;
    if (C.mobilePage >= totalPages) C.mobilePage = totalPages - 1;
    if (C.mobilePage < 0) C.mobilePage = 0;
    const pageStart = mobileGal && totalPages > 1 ? C.mobilePage * MOBILE_PAGE_SIZE : 0;
    const pageEnd = mobileGal && totalPages > 1 ? pageStart + MOBILE_PAGE_SIZE : totalGridItems;

    let visibleIds = new Set();
    let hiddenSidePeople = [];
    let totalFilmPages = 1;
    let visibleCount = 0;
    let screenTileVisible = false;

    if (hasStage) {
      const sideEligible = people.filter(p => !(hideStagePeerTile && stagePeer && p.userId === stagePeer.userId));
      totalFilmPages = Math.max(1, Math.ceil(sideEligible.length / STAGE_SIDE_MAX));
      if (C.filmPage >= totalFilmPages) C.filmPage = totalFilmPages - 1;
      if (C.filmPage < 0) C.filmPage = 0;
      const filmStart = C.filmPage * STAGE_SIDE_MAX;
      const visibleSide = sideEligible.slice(filmStart, filmStart + STAGE_SIDE_MAX);
      visibleIds = new Set(visibleSide.map(p => p.userId));
      hiddenSidePeople = sideEligible.filter(p => !visibleIds.has(p.userId));
      visibleCount = visibleSide.length;
    } else {
      const offset = showScreenInGrid ? 1 : 0;
      if (showScreenInGrid && 0 >= pageStart && 0 < pageEnd) {
        screenTileVisible = true;
        visibleCount += 1;
      }
      people.forEach((p, idx) => {
        const slot = idx + offset;
        if (slot >= pageStart && slot < pageEnd) {
          visibleIds.add(p.userId);
          visibleCount += 1;
        }
      });
    }

    const visiblePeopleList = people.filter(p => visibleIds.has(p.userId));
    const spanLastUserId = (!hasStage && !showScreenInGrid && visibleCount === 3 && visiblePeopleList[2])
      ? visiblePeopleList[2].userId
      : '';

    const gridWrap = document.getElementById('cfGridWrap');
    if (gridWrap) {
      gridWrap.classList.toggle('filmstrip-wrap', hasStage);
      gridWrap.classList.toggle('has-overflow', hasStage && hiddenSidePeople.length > 0);
    }

    // Обновляем классы сетки под количество видимых плиток (1, 2, 3, 4, 5, 6, 7–9, 10+ / Filmstrip fs-1..fs-3)
    const fsCls = visibleCount <= 1 ? ' filmstrip-single fs-1' : visibleCount === 2 ? ' fs-2' : ' fs-3';
    grid.className = 'cf-grid' +
      (hasStage ? (' filmstrip' + fsCls) : '') +
      (!hasStage && visibleCount === 1 ? ' n1'
        : !hasStage && visibleCount === 2 ? ' n2'
        : !hasStage && visibleCount === 3 ? ' n3'
        : !hasStage && visibleCount === 4 ? ' n4'
        : !hasStage && visibleCount === 5 ? ' n5'
        : !hasStage && visibleCount === 6 ? ' n6'
        : !hasStage && visibleCount <= 9 ? ' n9' : '');

    // Переиспользуем существующие DOM-плитки, чтобы <video> НЕ мигали и НЕ ставились на паузу!
    const wantedIds = new Set(people.map(p => p.userId));
    if (screenTileKey) wantedIds.add(screenTileKey);
    for (const child of [...grid.children]) {
      if (!wantedIds.has(child.dataset.cfTile)) {
        const oldVid = child.querySelector && child.querySelector('video');
        if (oldVid && oldVid.srcObject) {
          try { if (typeof oldVid.pause === 'function') oldVid.pause(); } catch {}
          oldVid.srcObject = null;
        }
        child.remove();
      }
    }

    const canTapEnlarge = people.length >= 2 || Boolean(sharer);
    const togglePinUser = (uid) => {
      if (!C.room) return;
      const curList = C.room.participants || [];
      if (curList.length < 2 && !curList.some(x => x.screenOn)) return;
      C.pinnedId = C.pinnedId === uid ? '' : uid;
      C.screenInGrid = false;
      C.mobileGalleryOnScreen = false;
      C.filmPage = 0;
      resetStageZoom();
      patchHeaderAndDock();
      patchStageAndGrid();
      syncMediaElements();
    };

    const focusScreenStage = () => {
      C.pinnedId = '';
      C.screenInGrid = false;
      C.mobileGalleryOnScreen = false;
      C.filmPage = 0;
      resetStageZoom();
      patchHeaderAndDock();
      patchStageAndGrid();
      syncMediaElements();
    };

    // Если демонстрация открыта в сетке (как в Zoom / Discord) — монтируем её отдельной равной по размеру плиткой на 1-м месте
    const gridOffset = screenTileKey ? 1 : 0;
    if (screenTileKey && sharer) {
      let scrTile = grid.querySelector(`[data-cf-tile="${CSS.escape(screenTileKey)}"]`);
      if (!scrTile) {
        scrTile = document.createElement('div');
        scrTile.className = 'cf-tile cf-tile-screen can-focus';
        scrTile.dataset.cfTile = screenTileKey;
        scrTile.innerHTML = `
          <video class="cf-tile-vid cf-tile-scr-vid" data-cf-scr-vid="${esc(sharer.userId)}" autoplay playsinline muted hidden></video>
          <div class="cf-tile-ava">
            <div class="cf-ava-ring"><span class="ava xl" style="--h:${hue(sharer.userId)}">${svg('screen')}</span></div>
            <small class="cf-scr-wait">${t('Подключение демонстрации…')}</small>
          </div>
          <div class="cf-tile-top">
            <span class="cf-scr-pill">${svg('screen')} ${t('Экран')}</span>
            <span class="grow"></span>
            <button type="button" class="cf-pin-btn on cf-scr-focus-btn" title="${t('Развернуть экран')}">${svg('expand')}</button>
          </div>
          <div class="cf-tile-foot" title="${esc(sharer.fio)} · ${t('Демонстрация экрана')}">
            <span class="cf-tile-name">${esc(shortFio(sharer.fio, people))} · ${t('Экран')}</span>
          </div>
        `;
        const focusBtn = scrTile.querySelector('.cf-scr-focus-btn');
        if (focusBtn) {
          focusBtn.onclick = (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            focusScreenStage();
          };
        }
        scrTile.onclick = (e) => {
          if (e && e.target && typeof e.target.closest === 'function' && e.target.closest('button, a')) return;
          focusScreenStage();
        };
        grid.insertBefore(scrTile, grid.children[0] || null);
      }
      scrTile.hidden = !screenTileVisible;
      scrTile.classList.add('cf-tile-screen', 'can-focus');
      const scrVidEl = scrTile.querySelector('.cf-tile-scr-vid');
      if (grid.children[0] !== scrTile) {
        grid.insertBefore(scrTile, grid.children[0] || null);
        if (scrVidEl && scrVidEl.srcObject && !scrTile.hidden && typeof scrVidEl.play === 'function') {
          scrVidEl.play().catch(() => {});
        }
      }
    }

    people.forEach((p, idx) => {
      const isMe = p.userId === myId;
      const isTeacher = p.userId === r.teacherId;
      const isPinned = C.pinnedId === p.userId;
      const micLocked = isUserMicLocked(p.userId);
      const hasPersonalScr = !isTeacher && host && canUserShareScreen(p.userId) && !r.allowStudentScreen;
      const rank = handRank.get(p.userId) || 0;
      const canLowerHand = isMe || host;
      let tile = grid.querySelector(`[data-cf-tile="${CSS.escape(p.userId)}"]`);
      if (!tile) {
        tile = document.createElement('div');
        tile.className = 'cf-tile';
        tile.dataset.cfTile = p.userId;
        tile.innerHTML = `
          <video class="cf-tile-vid ${isMe ? 'mirror' : ''}" data-cf-vid="${esc(p.userId)}" autoplay playsinline muted hidden></video>
          <div class="cf-tile-ava">
            <div class="cf-ava-ring"><span class="ava xl" style="--h:${hue(p.userId)}">${initials(p.fio)}</span></div>
          </div>
          <div class="cf-tile-top">
            <span class="cf-scr-pill" hidden>${svg('screen')} ${t('Экран')}</span>
            <span class="cf-pin-badge" title="${t('Закреплён')}" hidden>${svg('pin')}</span>
            <span class="grow"></span>
            <button type="button" class="cf-hand-pill" title="${t('Поднятая рука')}" hidden><span class="cf-hp-ic" aria-hidden="true">✋</span><b class="cf-hand-num"></b><span class="cf-hp-x" aria-hidden="true">✕</span></button>
            <button type="button" class="cf-tile-more" data-cf-tile-menu="${esc(p.userId)}" title="${t('Управление участником')}" aria-label="${t('Управление участником')}" aria-haspopup="menu" hidden>${svg('moreV')}</button>
          </div>
          <div class="cf-tile-foot">
            <span class="cf-mic-ic"></span>
            <span class="cf-tile-name"></span>
            <span class="cf-tile-flags"></span>
          </div>
        `;
        const handEl = tile.querySelector('.cf-hand-pill');
        if (handEl) {
          handEl.onclick = (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            if (p.userId === M.user.id) toggleHand();
            else if (isHost()) moderate('lower_hand', { targetId: p.userId });
          };
        }
        const moreEl = tile.querySelector('.cf-tile-more');
        if (moreEl) {
          moreEl.onclick = (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            openTileMenu(p.userId, moreEl);
          };
        }
        // Как в Zoom: нажатие прямо на плитку камеры увеличивает / открепляет участника на главной сцене
        tile.onclick = (e) => {
          if (e && e.target && typeof e.target.closest === 'function' && e.target.closest('button, a, .cf-tile-menu')) return;
          togglePinUser(p.userId);
        };
        grid.appendChild(tile);
      }

      const vidEl = tile.querySelector('.cf-tile-vid');
      if (vidEl && isMe) vidEl.classList.add('mirror');
      tile.hidden = !visibleIds.has(p.userId);
      tile.classList.toggle('can-focus', canTapEnlarge);
      tile.classList.toggle('cf-tile-span-last', p.userId === spanLastUserId);
      tile.classList.toggle('speaking', C.speaking.has(p.userId));
      tile.classList.toggle('pinned', isPinned);
      tile.classList.toggle('hand-raised', Boolean(p.handRaised));
      tile.classList.toggle('mic-locked', micLocked);
      tile.classList.toggle('menu-open', C.tileMenuId === p.userId);
      const scrPill = tile.querySelector('.cf-scr-pill');
      if (scrPill) scrPill.hidden = !p.screenOn;
      const pinBadge = tile.querySelector('.cf-pin-badge');
      if (pinBadge) pinBadge.hidden = !isPinned;
      const moreBtn = tile.querySelector('.cf-tile-more');
      if (moreBtn) {
        moreBtn.hidden = !(host && !isTeacher);
        moreBtn.classList.toggle('open', C.tileMenuId === p.userId);
      }
      const handPill = tile.querySelector('.cf-hand-pill');
      if (handPill) {
        handPill.hidden = !p.handRaised;
        handPill.classList.toggle('can-lower', canLowerHand);
        const handTitle = t(isMe ? 'Опустить свою руку' : host ? 'Опустить руку участника' : 'Поднятая рука');
        handPill.title = handTitle;
        handPill.setAttribute('aria-label', handTitle);
        const numEl = handPill.querySelector('.cf-hand-num');
        if (numEl) numEl.textContent = (handQueue.length > 1 && rank) ? `#${rank}` : '';
      }
      const micIc = tile.querySelector('.cf-mic-ic');
      if (micIc) {
        const micKey = micLocked ? 'L' : p.micOn ? '1' : '0';
        if (micIc.dataset.micOn !== micKey) {
          micIc.dataset.micOn = micKey;
          micIc.className = 'cf-mic-ic ' + (micLocked ? 'locked' : p.micOn ? 'on' : 'off');
          micIc.innerHTML = svg(micLocked ? 'lock' : p.micOn ? 'mic' : 'micOff');
          micIc.title = micLocked ? t('Микрофон запрещён') : p.micOn ? t('Микрофон вкл') : t('Микрофон выкл');
        }
      }
      const foot = tile.querySelector('.cf-tile-foot');
      if (foot) {
        foot.title = [p.fio, isTeacher ? t('Преподаватель') : p.group].filter(Boolean).join(' · ');
      }
      const nameEl = tile.querySelector('.cf-tile-name');
      if (nameEl) {
        const compactName = shortFio(p.fio, people) + (isMe ? ` (${t('Вы')})` : '');
        if (nameEl.textContent !== compactName) nameEl.textContent = compactName;
      }
      const flagsEl = tile.querySelector('.cf-tile-flags');
      if (flagsEl) {
        const flagKey = (isTeacher ? 'T' : '') + (hasPersonalScr ? 'S' : '');
        if (flagsEl.dataset.flags !== flagKey) {
          flagsEl.dataset.flags = flagKey;
          flagsEl.innerHTML = (isTeacher ? `<span class="cf-flag-host" title="${t('Преподаватель')}">${svg('crown')}</span>` : '')
            + (hasPersonalScr ? `<span class="cf-flag-scr" title="${t('Экран разрешён')}">${svg('screen')}</span>` : '');
        }
      }
      // Перемещаем узел ТОЛЬКО если порядок реально изменился; после insertBefore сразу возобновляем <video>, т.к. браузер ставит его на паузу!
      const targetIdx = idx + gridOffset;
      if (grid.children[targetIdx] !== tile) {
        grid.insertBefore(tile, grid.children[targetIdx] || null);
        if (vidEl && vidEl.srcObject && !tile.hidden && typeof vidEl.play === 'function') {
          vidEl.play().catch(() => {});
          Promise.resolve().then(() => {
            if (vidEl.srcObject && !tile.hidden && vidEl.paused) vidEl.play().catch(() => {});
          });
        }
      }
    });

    // Аккуратная плашка скрытых участников под 3 камерами (в стиле Zoom / Discord):
    // показывает мини-аватары + «+N ещё», стрелки перелистывания и кнопку «Сетка»
    const overflowEl = document.getElementById('cfFilmOverflow');
    if (overflowEl) {
      if (hasStage && hiddenSidePeople.length > 0) {
        overflowEl.hidden = false;
        const hiddenAvas = hiddenSidePeople.slice(0, 3)
          .map(hp => `<span class="ava xs" style="--h:${hue(hp.userId)}" title="${esc(hp.fio)}">${initials(hp.fio)}</span>`)
          .join('');
        overflowEl.innerHTML = `
          <div class="cf-fo-main">
            <span class="cf-fo-avas">${hiddenAvas}</span>
            <span class="cf-fo-txt"><b>${esc(t('+{n} ещё', { n: hiddenSidePeople.length }))}</b></span>
          </div>
          <div class="cf-fo-ctrls">
            ${totalFilmPages > 1 ? `
              <button type="button" class="cf-fo-nav" id="cfFilmPrev" ${C.filmPage <= 0 ? 'disabled' : ''} title="${t('Предыдущие участники')}" aria-label="${t('Предыдущие участники')}">${svg('back')}</button>
              <span class="cf-fo-pg">${C.filmPage + 1}/${totalFilmPages}</span>
              <button type="button" class="cf-fo-nav" id="cfFilmNext" ${C.filmPage >= totalFilmPages - 1 ? 'disabled' : ''} title="${t('Следующие участники')}" aria-label="${t('Следующие участники')}">${svg('chev')}</button>
            ` : ''}
            <button type="button" class="cf-fo-grid-btn" id="cfFilmToGrid" title="${t('Открыть сеткой')}">
              ${svg('grid')}<span>${t('Сетка')}</span>
            </button>
          </div>
        `;
        const openGridFromOverflow = () => {
          C.pinnedId = '';
          if (sharer) {
            C.screenInGrid = true;
            C.mobileGalleryOnScreen = true;
          }
          resetStageZoom();
          updatePref({ viewMode: 'gallery' });
        };
        const toGridChip = overflowEl.querySelector('#cfFilmToGrid');
        if (toGridChip) toGridChip.onclick = openGridFromOverflow;
        const prevBtn = overflowEl.querySelector('#cfFilmPrev');
        if (prevBtn) prevBtn.onclick = () => {
          if (C.filmPage > 0) { C.filmPage -= 1; patchStageAndGrid(); syncMediaElements(); }
        };
        const nextBtn = overflowEl.querySelector('#cfFilmNext');
        if (nextBtn) nextBtn.onclick = () => {
          if (C.filmPage < totalFilmPages - 1) { C.filmPage += 1; patchStageAndGrid(); syncMediaElements(); }
        };
      } else {
        overflowEl.hidden = true;
        overflowEl.innerHTML = '';
      }
    }

    // Zoom-индикатор слайдов на телефоне: Слайд 0 (Экран / Докладчик) + Слайды 1..N (Сетка 2×2)
    const pager = document.getElementById('cfPager');
    if (pager) {
      const slideSt = getMobileSlideState();
      if (isMob && slideSt.hasSlideDeck) {
        const cur = slideSt.curSlide;
        const max = slideSt.maxSlide;
        const slideLabel = cur === 0
          ? t(sharer && !pinnedPeer ? 'Экран' : pinnedPeer ? 'Камера' : 'Докладчик')
          : (slideSt.totalPages > 1 ? `${t('Сетка')} ${cur}/${slideSt.totalPages}` : t('Сетка'));
        pager.hidden = false;
        pager.innerHTML = `
          <button type="button" class="cf-pg-btn" id="cfPgPrev" ${cur === 0 ? 'disabled' : ''} aria-label="${t('Назад')}">${svg('back')}</button>
          <div class="cf-pg-dots">
            <button type="button" class="cf-pg-dot cf-pg-stage ${cur === 0 ? 'on' : ''}" data-slide="0" title="${t(sharer ? 'Экран' : 'Докладчик')}" aria-label="${t(sharer ? 'Экран' : 'Докладчик')}"></button>
            ${Array.from({ length: slideSt.totalPages }, (_, i) => `<button type="button" class="cf-pg-dot ${cur === i + 1 ? 'on' : ''}" data-slide="${i + 1}" data-pg="${i}" aria-label="${t('Сетка')} ${i + 1} / ${slideSt.totalPages}"></button>`).join('')}
          </div>
          <span class="cf-pg-lbl">${esc(slideLabel)}</span>
          <button type="button" class="cf-pg-btn" id="cfPgNext" ${cur >= max ? 'disabled' : ''} aria-label="${t('Вперёд')}">${svg('chev')}</button>
        `;
        const prev = pager.querySelector('#cfPgPrev');
        const next = pager.querySelector('#cfPgNext');
        if (prev) prev.onclick = () => stepMobileSlide(-1);
        if (next) next.onclick = () => stepMobileSlide(1);
        pager.querySelectorAll('[data-slide]').forEach(b => {
          b.onclick = () => goToMobileSlide(Number(b.dataset.slide) || 0);
        });
      } else {
        pager.hidden = true;
        pager.innerHTML = '';
      }
    }

    if (C.tileMenuId) renderTileMenu();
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

    if (C.drawer === 'people') {
      const handQueue = raisedHandsQueue();
      const handRank = new Map(handQueue.map((p, i) => [p.userId, i + 1]));
      const bannedList = host && Array.isArray(r.bannedUsers) ? r.bannedUsers : [];
      hostEl.innerHTML = `
        <aside class="cf-drawer">
          <div class="cf-drawer-h">
            <b>${t('Участники')} (${people.length})</b>
            <button type="button" class="ib sm" id="cfCloseDrawer" aria-label="${t('Закрыть')}">${svg('x')}</button>
          </div>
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
                      ${(host || p.userId === myId) ? `<button type="button" class="btn sm cf-p-lower-btn" data-cf-hand="${esc(p.userId)}" title="${t('Опустить руку')}">${svg('check')}<span>${t('Опустить')}</span></button>` : ''}
                    </div>
                  </div>
                `).join('')}
              </div>
            ` : ''}
            ${people.map(p => {
              const isT = p.userId === r.teacherId;
              const micLocked = isUserMicLocked(p.userId);
              const hasPersonalScr = !isT && host && canUserShareScreen(p.userId) && !r.allowStudentScreen;
              const rank = handRank.get(p.userId);
              return `
                <div class="cf-p-row ${rank ? 'is-hand' : ''}">
                  <span class="ava sm" style="--h:${hue(p.userId)}">${initials(p.fio)}</span>
                  <div class="cf-p-info">
                    <b>${esc(p.fio)}${rank ? ` <span class="cf-p-hand-tag">✋ #${rank}</span>` : ''}</b>
                    <small>${isT ? t('Преподаватель') : esc(p.group || t('Студент'))}${p.screenOn ? ' · ' + t('Экран') : ''}</small>
                  </div>
                  <div class="cf-p-status-list">
                    ${(p.screenOn || hasPersonalScr) ? `<span class="cf-p-st scr" title="${t(p.screenOn ? 'Демонстрация экрана' : 'Экран разрешён')}">${svg('screen')}</span>` : ''}
                    <span class="cf-p-st ${micLocked ? 'locked' : p.micOn ? 'on' : ''}" title="${esc(micLocked ? t('Микрофон запрещён') : p.micOn ? t('Микрофон вкл') : t('Микрофон выкл'))}">${svg(micLocked ? 'lock' : p.micOn ? 'mic' : 'micOff')}</span>
                  </div>
                </div>
              `;
            }).join('')}
            ${bannedList.length ? `
              <div class="cf-banned-box" id="cfBannedBox">
                <div class="cf-banned-box-h">${svg('ban')}<span>${t('Отстранены от занятия')} (${bannedList.length})</span></div>
                ${bannedList.map(b => `
                  <div class="cf-p-row cf-p-ban-row">
                    <span class="ava sm" style="--h:${hue(b.userId)}">${initials(b.fio)}</span>
                    <div class="cf-p-info">
                      <b>${esc(b.fio)}</b>
                      <small>${esc(b.group || t('Студент'))}</small>
                    </div>
                    <div class="cf-p-acts">
                      <button type="button" class="btn sm cf-p-unban-btn" data-cf-unban="${esc(b.userId)}" title="${t('Вернуть доступ на занятие')}">${t('Вернуть')}</button>
                    </div>
                  </div>
                `).join('')}
              </div>
            ` : ''}
            ${host ? `<div class="cf-drawer-hint">${svg('moreV')}<span>${t('Управление участником (микрофон, экран, удаление) — через ⋮ на его камере')}</span></div>` : ''}
          </div>
        </aside>
      `;
      hostEl.querySelectorAll('[data-cf-pin]').forEach(b => {
        b.onclick = () => {
          const uid = b.dataset.cfPin;
          C.pinnedId = C.pinnedId === uid ? '' : uid;
          C.screenInGrid = false;
          C.mobileGalleryOnScreen = false;
          C.filmPage = 0;
          resetStageZoom();
          patchHeaderAndDock();
          patchStageAndGrid();
          syncMediaElements();
        };
      });
      hostEl.querySelectorAll('[data-cf-unban]').forEach(b => {
        b.onclick = () => moderate('unban_user', { targetId: b.dataset.cfUnban });
      });
      hostEl.querySelectorAll('[data-cf-hand]').forEach(b => {
        b.onclick = () => {
          if (b.dataset.cfHand === M.user.id) toggleHand();
          else moderate('lower_hand', { targetId: b.dataset.cfHand });
        };
      });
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
      const canCaptureScreen = Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
      hostEl.innerHTML = `
        <aside class="cf-drawer">
          <div class="cf-drawer-h">
            <b>${t('Настройки')}</b>
            <button type="button" class="ib sm" id="cfCloseDrawer" aria-label="${t('Закрыть')}">${svg('x')}</button>
          </div>
          <div class="cf-drawer-b cf-dev-pane">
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

            ${canCaptureScreen ? `
              <div class="cf-set-sec">
                <div class="cf-set-h">${t('Демонстрация экрана')}</div>
                <label class="lbl" for="cfPrefScrQ">${t('Качество показа экрана')}</label>
                <select class="inp" id="cfPrefScrQ">
                  ${Object.entries(SCREEN_QUALITY_PRESETS).map(([k, v]) => `<option value="${k}" ${pr.screenQuality === k ? 'selected' : ''}>${esc(t(v.label))}</option>`).join('')}
                </select>
              </div>
            ` : ''}

            ${host && r.allowRecording !== false ? `
              <div class="cf-set-sec">
                <div class="cf-set-h">${t('Запись конференции')}</div>
                <label class="lbl" for="cfPrefRecQ">${t('Качество записи')}</label>
                <select class="inp" id="cfPrefRecQ">
                  ${Object.entries(REC_QUALITY_PRESETS).map(([k, v]) => `<option value="${k}" ${(pr.recQuality || 'standard') === k ? 'selected' : ''}>${esc(t(v.label))}</option>`).join('')}
                </select>
              </div>
            ` : ''}

            <div class="cf-shortcuts">
              <div class="cf-sc-h">${t('Быстрые клавиши')}</div>
              <div><kbd>M</kbd><span>${t('Включить / выключить микрофон')}</span></div>
              <div><kbd>V</kbd><span>${t('Включить / выключить камеру')}</span></div>
              ${!host ? `<div><kbd>H</kbd><span>${t('Поднять / опустить руку')}</span></div>` : ''}
              <div><kbd>F</kbd><span>${t('На весь экран / обычный вид')}</span></div>
            </div>
          </div>
        </aside>
      `;
      const scrQ = hostEl.querySelector('#cfPrefScrQ');
      if (scrQ) scrQ.onchange = () => {
        updatePref({ screenQuality: scrQ.value }, { reapplyMedia: true });
        toast(t('Качество демонстрации обновлено'));
      };
      const recQ = hostEl.querySelector('#cfPrefRecQ');
      if (recQ) recQ.onchange = () => {
        updatePref({ recQuality: recQ.value });
        toast(t('Качество записи обновлено (применится к следующей записи)'));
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
    }

    const closeBtn = hostEl.querySelector('#cfCloseDrawer');
    if (closeBtn) closeBtn.onclick = () => { C.drawer = ''; patchHeaderAndDock(); patchDrawer(); };
  }

  // Показываем <video> поверх аватара ТОЛЬКО когда реально пришли декодированные кадры (убирает чёрные прямоугольники!).
  // Когда кадры уже декодированы (videoWidth > 0, readyState >= 2), кратковременный flicker tr.muted в Chromium не прячет живую камеру под аватар.
  function isVideoReady(vid, tr) {
    if (!vid || !tr || tr.readyState !== 'live') return false;
    if (typeof vid.videoWidth === 'number' && typeof vid.readyState === 'number') {
      if (vid.videoWidth > 0 && vid.readyState >= 2) return true;
      return false;
    }
    return !tr.muted;
  }

  function syncVideoReadyUI(vid) {
    if (!vid) return;
    const stream = vid.srcObject;
    const tr = stream ? liveTrack(stream, 'video') : null;
    const ready = Boolean(!vid.hidden && isVideoReady(vid, tr));
    if (vid.classList) vid.classList.toggle('is-ready', ready);
    if (vid.id === 'cfStageVideo') {
      const stagePh = document.getElementById('cfStagePh');
      if (stagePh) stagePh.hidden = ready;
      return;
    }
    if (vid.id === 'cfPipVid') {
      const pa = document.getElementById('cfPipAva');
      if (pa) pa.hidden = ready;
      return;
    }
    const tile = vid._cfTile || (typeof vid.closest === 'function' ? vid.closest('.cf-tile') : null);
    if (tile) {
      if (tile.classList) tile.classList.toggle('has-vid', ready);
      const ava = tile.querySelector('.cf-tile-ava');
      if (ava) ava.hidden = ready;
    }
  }

  function bindVideoReadyEvents(vid, tile) {
    if (!vid) return;
    if (tile) vid._cfTile = tile;
    if (vid._kuReadyBound) return;
    vid._kuReadyBound = true;
    if (typeof vid.addEventListener !== 'function') return;
    for (const ev of ['loadedmetadata', 'loadeddata', 'playing', 'canplay', 'canplaythrough', 'resize', 'emptied', 'ended']) {
      vid.addEventListener(ev, () => syncVideoReadyUI(vid));
    }
  }

  function cancelVideoFrameWatch(vid) {
    if (!vid) return;
    if (vid._kuFrameWatchId != null && typeof vid.cancelVideoFrameCallback === 'function') {
      try { vid.cancelVideoFrameCallback(vid._kuFrameWatchId); } catch {}
    }
    vid._kuFrameWatchId = null;
    vid._kuFrameWatch = false;
  }

  function watchFirstVideoFrame(vid, forceRestart) {
    if (!vid || typeof vid.requestVideoFrameCallback !== 'function') return;
    if (forceRestart) cancelVideoFrameWatch(vid);
    if (vid._kuFrameWatch) return;
    vid._kuFrameWatch = true;
    try {
      vid._kuFrameWatchId = vid.requestVideoFrameCallback(() => {
        vid._kuFrameWatchId = null;
        vid._kuFrameWatch = false;
        syncVideoReadyUI(vid);
      });
    } catch {
      vid._kuFrameWatchId = null;
      vid._kuFrameWatch = false;
    }
  }

  function syncMediaElements() {
    if (!C.joined || !C.room) return;
    const myId = M && M.user ? M.user.id : '';
    const people = C.room.participants || [];

    // 1. Главная сцена (экран ИЛИ увеличенная камера / докладчик)
    const stageVid = document.getElementById('cfStageVideo');
    const stagePh = document.getElementById('cfStagePh');
    if (stageVid && stageVid.dataset.stageTarget) {
      bindVideoReadyEvents(stageVid);
      const idx = stageVid.dataset.stageTarget.indexOf(':');
      const kind = stageVid.dataset.stageTarget.slice(0, idx);
      const uid = stageVid.dataset.stageTarget.slice(idx + 1);
      const peer = people.find(p => p.userId === uid);
      const stream = kind === 'screen'
        ? (uid === myId ? C.screenStream : C.remoteScreen.get(uid))
        : (uid === myId ? C.camStream : C.remoteCam.get(uid));
      const allowed = kind === 'screen' ? Boolean(!peer || peer.screenOn) : Boolean(!peer || peer.camOn);
      const tr = allowed && stream ? liveTrack(stream, 'video') : null;
      if (tr) {
        const changed = stageVid.srcObject !== stream;
        if (changed) {
          cancelVideoFrameWatch(stageVid);
          if (stageVid.classList) stageVid.classList.remove('is-ready');
          stageVid.srcObject = stream;
        }
        stageVid.hidden = false;
        if ((changed || stageVid.paused) && typeof stageVid.play === 'function') {
          stageVid.play().then(() => syncVideoReadyUI(stageVid)).catch(() => {});
        }
        syncVideoReadyUI(stageVid);
        if (changed || !isVideoReady(stageVid, tr)) watchFirstVideoFrame(stageVid, changed);
      } else {
        cancelVideoFrameWatch(stageVid);
        if (stageVid.srcObject) stageVid.srcObject = null;
        stageVid.hidden = true;
        if (stageVid.classList) stageVid.classList.remove('is-ready');
        if (stagePh) stagePh.hidden = false;
      }
    }

    // 1b. Плитка демонстрации экрана в режиме сетки (равная по размеру вебкам, как в Zoom / Discord)
    const sharer = people.find(p => p.screenOn) || null;
    if (sharer) {
      const scrTile = document.querySelector(`[data-cf-tile="${CSS.escape('screen:' + sharer.userId)}"]`);
      const scrVid = scrTile && scrTile.querySelector(`video[data-cf-scr-vid="${CSS.escape(sharer.userId)}"]`);
      if (scrVid) {
        bindVideoReadyEvents(scrVid, scrTile);
        scrVid.muted = true;
        const scrStream = sharer.userId === myId ? C.screenStream : C.remoteScreen.get(sharer.userId);
        const tr = !scrTile.hidden && scrStream ? liveTrack(scrStream, 'video') : null;
        if (tr) {
          const changed = scrVid.srcObject !== scrStream;
          if (changed) {
            cancelVideoFrameWatch(scrVid);
            scrVid.srcObject = scrStream;
          }
          scrVid.hidden = false;
          if ((changed || scrVid.paused) && typeof scrVid.play === 'function') {
            scrVid.play().then(() => syncVideoReadyUI(scrVid)).catch(() => {});
          }
          syncVideoReadyUI(scrVid);
          if (changed || !isVideoReady(scrVid, tr)) watchFirstVideoFrame(scrVid, changed);
        } else {
          cancelVideoFrameWatch(scrVid);
          if (scrVid.srcObject) {
            try { if (typeof scrVid.pause === 'function') scrVid.pause(); } catch {}
            scrVid.srcObject = null;
          }
          scrVid.hidden = true;
          if (scrVid.classList) scrVid.classList.remove('is-ready');
          scrTile.classList.remove('has-vid');
          const ava = scrTile.querySelector('.cf-tile-ava');
          if (ava) ava.hidden = false;
        }
      }
    }

    // 2. Плитки участников (камера работает НЕЗАВИСИМО от экрана!) + постоянный аудио-контейнер (работает и в PiP!)
    const audioBin = ensureAudioBin();
    for (const p of people) {
      const isMe = p.userId === myId;
      const tile = document.querySelector(`[data-cf-tile="${CSS.escape(p.userId)}"]`);
      const vid = tile && tile.querySelector(`video[data-cf-vid="${CSS.escape(p.userId)}"]`);
      if (vid) {
        bindVideoReadyEvents(vid, tile);
        vid.muted = true;
        const stream = isMe ? C.camStream : C.remoteCam.get(p.userId);
        // Не декодируем и не рендерим скрытые плитки (за пределами 3 боковых или других страниц мобильной сетки)
        const tileVisible = !tile.hidden;
        const tr = tileVisible && p.camOn && stream ? liveTrack(stream, 'video') : null;
        if (tr) {
          const changed = vid.srcObject !== stream;
          if (changed) {
            cancelVideoFrameWatch(vid);
            vid.srcObject = stream;
          }
          vid.hidden = false;
          if ((changed || vid.paused) && typeof vid.play === 'function') {
            vid.play().then(() => syncVideoReadyUI(vid)).catch(() => {});
          }
          syncVideoReadyUI(vid);
          if (changed || !isVideoReady(vid, tr)) watchFirstVideoFrame(vid, changed);
        } else {
          cancelVideoFrameWatch(vid);
          if (vid.srcObject) {
            try { if (typeof vid.pause === 'function') vid.pause(); } catch {}
            vid.srcObject = null;
          }
          vid.hidden = true;
          if (vid.classList) vid.classList.remove('is-ready');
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
          const aChanged = aud.srcObject !== aStream;
          if (aChanged) aud.srcObject = aStream;
          if ((aChanged || aud.paused) && typeof aud.play === 'function') {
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
  function loadPipPos() {
    if (C.pipPos && typeof C.pipPos.x === 'number' && typeof C.pipPos.y === 'number') return C.pipPos;
    try {
      const raw = JSON.parse(localStorage.getItem(PIP_POS_KEY) || 'null');
      if (raw && typeof raw.x === 'number' && typeof raw.y === 'number' && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
        C.pipPos = { x: raw.x, y: raw.y };
        return C.pipPos;
      }
    } catch {}
    return null;
  }

  function savePipPos(pos) {
    C.pipPos = pos ? { x: Math.round(pos.x), y: Math.round(pos.y) } : null;
    try {
      if (C.pipPos) localStorage.setItem(PIP_POS_KEY, JSON.stringify(C.pipPos));
      else localStorage.removeItem(PIP_POS_KEY);
    } catch {}
  }

  function clampPipPos(pip, x, y) {
    const pad = 8;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const rect = typeof pip.getBoundingClientRect === 'function' ? pip.getBoundingClientRect() : null;
    const w = (rect && rect.width > 0) ? rect.width : (pip.offsetWidth || 280);
    const h = (rect && rect.height > 0) ? rect.height : (pip.offsetHeight || 208);
    const maxX = Math.max(pad, vw - w - pad);
    const maxY = Math.max(pad, vh - h - pad);
    return {
      x: Math.max(pad, Math.min(maxX, x)),
      y: Math.max(pad, Math.min(maxY, y))
    };
  }

  function applyPipPos(pip, pos) {
    if (!pip || !pos) return null;
    const c = clampPipPos(pip, pos.x, pos.y);
    pip.style.left = c.x + 'px';
    pip.style.top = c.y + 'px';
    pip.style.right = 'auto';
    pip.style.bottom = 'auto';
    pip.dataset.pipX = String(Math.round(c.x));
    pip.dataset.pipY = String(Math.round(c.y));
    return c;
  }

  function bindPipDrag(pip) {
    let dragging = false;
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let origX = 0;
    let origY = 0;
    let curPos = null;
    pip._kuSuppressOpenUntil = 0;

    const isInteractive = (target) => Boolean(target && typeof target.closest === 'function' && target.closest('button, a, input, select, textarea'));

    const onMove = (e) => {
      if (pointerId === null) return;
      if (e.pointerId !== undefined && e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!dragging) {
        if (Math.hypot(dx, dy) < 6) return;
        dragging = true;
        if (pip.classList) pip.classList.add('is-dragging');
        if (typeof pip.setPointerCapture === 'function' && e.pointerId !== undefined) {
          try { pip.setPointerCapture(e.pointerId); } catch {}
        }
      }
      if (e.cancelable && typeof e.preventDefault === 'function') e.preventDefault();
      curPos = applyPipPos(pip, { x: origX + dx, y: origY + dy });
    };

    const onUp = (e) => {
      if (pointerId === null) return;
      if (e.pointerId !== undefined && e.pointerId !== pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (dragging && typeof pip.releasePointerCapture === 'function' && e.pointerId !== undefined) {
        try { pip.releasePointerCapture(e.pointerId); } catch {}
      }
      pointerId = null;
      if (pip.classList) pip.classList.remove('is-dragging');
      if (dragging) {
        dragging = false;
        pip._kuSuppressOpenUntil = Date.now() + 250;
        if (curPos) savePipPos(curPos);
      }
    };

    const onDown = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      if (isInteractive(e.target)) return;
      const rect = typeof pip.getBoundingClientRect === 'function' ? pip.getBoundingClientRect() : null;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const fallbackX = C.pipPos ? C.pipPos.x : Math.max(8, vw - (pip.offsetWidth || 280) - 18);
      const fallbackY = C.pipPos ? C.pipPos.y : Math.max(8, vh - (pip.offsetHeight || 208) - 18);
      origX = (rect && (rect.width > 0 || rect.left > 0)) ? rect.left : fallbackX;
      origY = (rect && (rect.height > 0 || rect.top > 0)) ? rect.top : fallbackY;
      pointerId = e.pointerId !== undefined ? e.pointerId : 1;
      startX = e.clientX;
      startY = e.clientY;
      dragging = false;
      curPos = null;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    };

    pip.addEventListener('pointerdown', onDown);
    pip._kuCleanupDrag = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }

  function updateMiniBar() {
    updateFloatingUploadBar();
    let pip = document.getElementById('cfMiniBar');
    const onConfScreen = /^#\/conf\//.test(location.hash) && C.viewedId === C.activeId;
    syncInCallLayout(Boolean(C.joined && C.room && onConfScreen));
    if (!C.joined || !C.room || onConfScreen) {
      if (pip) {
        if (pip._kuCleanupDrag) pip._kuCleanupDrag();
        pip.remove();
      }
      return;
    }
    if (!document.getElementById('km')) return;

    const myId = M.user.id;
    const people = C.room.participants || [];
    const sharer = people.find(p => p.screenOn) || null;
    const camPeer = people.find(p => p.camOn && p.userId === C.activeSpeakerId)
      || people.find(p => p.camOn && p.userId === C.room.teacherId && p.userId !== myId)
      || people.find(p => p.camOn && p.userId !== myId)
      || people.find(p => p.camOn)
      || null;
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
        <div class="cf-pip-media" id="cfPipOpen" title="${t('Перетащите окно или нажмите, чтобы развернуть')}">
          <video id="cfPipVid" autoplay playsinline muted hidden></video>
          <div class="cf-pip-ava" id="cfPipAva">
            <span class="ava" style="--h:${hue(C.room.ch)}">${initials(C.room.teacherFio)}</span>
          </div>
          <span class="cf-pip-live" id="cfPipLive"><i class="cf-dot"></i><span id="cfPipCnt"></span></span>
          <span class="cf-pip-grip" aria-hidden="true"><i></i><i></i><i></i></span>
        </div>
        <div class="cf-pip-foot">
          <div class="cf-pip-meta" id="cfPipMeta" title="${t('Перетащите окно или нажмите, чтобы развернуть')}">
            <b id="cfPipTitle"></b>
            <small id="cfPipSub"></small>
          </div>
          <button type="button" class="cf-pip-ib" id="cfMiniMic"></button>
          <button type="button" class="cf-pip-ib" id="cfMiniBack" title="${t('Развернуть')}">${svg('expand')}</button>
          <button type="button" class="cf-pip-ib danger" id="cfMiniLeave" title="${t('Выйти')}">${svg('phoneOff')}</button>
        </div>
      `;
      document.body.appendChild(pip);
      bindPipDrag(pip);
      const savedPos = loadPipPos();
      if (savedPos) applyPipPos(pip, savedPos);
      const goBack = () => { location.hash = '#/conf/' + encodeURIComponent(C.activeId); };
      const goBackIfNotDragged = () => {
        if (Date.now() < (pip._kuSuppressOpenUntil || 0)) return;
        goBack();
      };
      pip.querySelector('#cfPipOpen').onclick = goBackIfNotDragged;
      pip.querySelector('#cfPipMeta').onclick = goBackIfNotDragged;
      pip.querySelector('#cfMiniBack').onclick = (e) => { if (e && e.stopPropagation) e.stopPropagation(); goBack(); };
      pip.querySelector('#cfMiniMic').onclick = (e) => { if (e && e.stopPropagation) e.stopPropagation(); setMic(!C.micOn, false); };
      pip.querySelector('#cfMiniLeave').onclick = (e) => { if (e && e.stopPropagation) e.stopPropagation(); leaveConference(false); };
    }

    if (pip.classList) pip.classList.toggle('is-speaking', C.speaking.size > 0);
    const pv = pip.querySelector('#cfPipVid');
    const pa = pip.querySelector('#cfPipAva');
    if (pv) {
      bindVideoReadyEvents(pv);
      if (pv.classList) pv.classList.toggle('mirror', Boolean(!sharer && camPeer && camPeer.userId === myId));
      if (pv.style) pv.style.objectFit = sharer ? 'contain' : 'cover';
      if (hasVid) {
        const changed = pv.srcObject !== previewStream;
        if (changed) pv.srcObject = previewStream;
        pv.hidden = false;
        if ((changed || pv.paused) && typeof pv.play === 'function') pv.play().catch(() => {});
        syncVideoReadyUI(pv);
      } else {
        if (pv.srcObject) pv.srcObject = null;
        pv.hidden = true;
        if (pv.classList) pv.classList.remove('is-ready');
        if (pa) pa.hidden = false;
      }
    }
    const cnt = pip.querySelector('#cfPipCnt'); if (cnt) cnt.textContent = String(C.room.participantCount || people.length);
    const ttl = pip.querySelector('#cfPipTitle'); if (ttl) ttl.textContent = C.room.title || '';
    const sub = pip.querySelector('#cfPipSub'); if (sub) sub.textContent = tv(C.room.subjectTitle || '');
    const mic = pip.querySelector('#cfMiniMic');
    if (mic) {
      const micLocked = isMyMicLocked();
      const micLbl = t(micLocked ? 'Микрофон запрещён преподавателем' : C.micOn ? 'Выключить микрофон' : 'Включить микрофон');
      mic.className = 'cf-pip-ib ' + (micLocked ? 'locked' : C.micOn ? 'on' : 'off');
      mic.title = micLbl;
      mic.setAttribute('aria-label', micLbl);
      mic.setAttribute('aria-pressed', String(Boolean(C.micOn)));
      mic.innerHTML = svg(micLocked ? 'lock' : C.micOn ? 'mic' : 'micOff');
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
        if (v.srcObject && !v.hidden) {
          if (v.paused && typeof v.play === 'function') {
            v.play().then(() => syncVideoReadyUI(v)).catch(() => {});
          } else {
            syncVideoReadyUI(v);
          }
        }
      });
    }
    resumeAudioCtx(C.audioCtx);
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
    else if (code === 'KeyH' && !isHost()) { e.preventDefault(); toggleHand(); }
    else if (code === 'KeyF') { e.preventDefault(); toggleFullConference(); }
    else if (code === 'Escape' && C.tileMenuId) { e.preventDefault(); closeTileMenu(); }
    else if (code === 'Escape' && C.unmuteRequest) { e.preventDefault(); C.unmuteRequest = null; renderUnmutePrompt(); }
    else if (code === 'Escape' && C.popover) { e.preventDefault(); C.popover = ''; patchHeaderAndDock(); }
    else if (code === 'Escape' && C.expanded) { e.preventDefault(); toggleFullConference(false); }
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    const pip = document.getElementById('cfMiniBar');
    if (pip && C.pipPos) applyPipPos(pip, C.pipPos);
    if (!C.joined || !C.room) return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (C.joined && C.room) { patchStageAndGrid(); syncMediaElements(); }
    }, 120);
  });

  function handleNetworkRecovery() {
    if (!C.joined || !C.room || !C.activeId) return;
    C.sseBackoffMs = 1000;
    if (C.sseConnected === false) connectEvents(C.activeId);
    const now = Date.now();
    for (const [peerId, entry] of C.peers.entries()) {
      const pc = entry && entry.pc;
      if (!pc || pc.signalingState === 'closed') continue;
      const isOk = isPeerConnected(entry);
      if (!isOk && now - (entry.lastIceRestartAt || 0) >= 3000) {
        entry.lastIceRestartAt = now;
        try { if (typeof pc.restartIce === 'function') pc.restartIce(); } catch {}
        scheduleNegotiation(peerId, entry, true);
      }
    }
    patchHeaderAndDock();
  }
  window.addEventListener('online', handleNetworkRecovery);
  if (typeof navigator !== 'undefined' && navigator.connection && typeof navigator.connection.addEventListener === 'function') {
    try { navigator.connection.addEventListener('change', handleNetworkRecovery); } catch {}
  }

  window.addEventListener('beforeunload', (e) => {
    if (hasActiveRecUpload()) {
      e.preventDefault();
      e.returnValue = '';
    }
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

  async function onConfUpdate(d) {
    const confId = d && d.id ? String(d.id) : '';
    if (d && d.isBanned === true && confId) {
      if (C.joined && C.activeId === confId) {
        const info = {
          banned: true,
          title: d.title || (C.room && C.room.title) || '',
          by: d.by || (C.room && C.room.teacherFio) || ''
        };
        leaveConference(false, true);
        showRemovedBanner(info);
        return;
      }
      await refreshConfs();
      if (typeof refreshList === 'function') refreshList();
      if (C.viewedId === confId && /^#\/conf\//.test(location.hash)) {
        const listed = (C.list.active || []).find(r => r.id === confId);
        if (listed && listed.isBanned) renderBannedScreen(listed);
      }
      return;
    }
    await refreshConfs();
    if (typeof refreshList === 'function') refreshList();
    if (d && d.isBanned === false && confId && C.viewedId === confId && /^#\/conf\//.test(location.hash)) {
      openConference(confId);
    }
  }

  window.KUConf = {
    refreshConfs,
    onConfUpdate,
    activeCount,
    liveForSpace,
    confsListHTML,
    bindConfsList,
    openCreateConfDlg,
    openConference,
    onRecordingReady,
    leave: leaveConference,
    updateMiniBar,
    isJoined: () => C.joined,
    getPrefs: () => Object.assign({}, C.prefs),
    setPref: (k, v) => updatePref({ [k]: v }, { reapplyMedia: k === 'screenQuality' || k === 'screenHint' }),
    syncAppearance: () => { applyConfPrefs(); if (C.joined && C.room && C.drawer === 'devices') patchDrawer(); }
  };
})();
