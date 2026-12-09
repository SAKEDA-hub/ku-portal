'use strict';
// Клиентский модуль контроля на стороне студента:
// - краткое соглашение -> одновременный доступ к камере и ВСЕГО ЭКРАНА устройства (displaySurface === 'monitor')
// - приватный зал ожидания (PIN + допуск преподавателя / отдельный допуск опоздавших)
// - быстрая передача WebP/JPEG без накопления очереди и лагов, запись MediaRecorder
// - жёсткая блокировка при отключении камеры или экрана и защита от обхода через DevTools

(function (global) {
  const CONSENT_VERSION = '2.1';
  const CATALOG = {
    tab_leave: { label: 'Переключение вкладки или сворачивание окна', severity: 'critical' },
    split_screen: { label: 'Разделение экрана или уменьшение окна', severity: 'critical' },
    mobile_shade: { label: 'Открыта шторка уведомлений (телефон)', severity: 'critical' },
    network_toggle: { label: 'Переключение интернета / Wi-Fi', severity: 'critical' },
    incoming_notification: { label: 'Потеря фокуса окна', severity: 'warning' },
    fullscreen_exit: { label: 'Выход из полноэкранного режима', severity: 'warning' },
    clipboard_attempt: { label: 'Попытка копирования / вставки', severity: 'warning' },
    devtools_shortcut: { label: 'Попытка открыть DevTools или скриншот', severity: 'critical' },
    screen_share_stopped: { label: 'Остановлена демонстрация всего экрана', severity: 'critical' },
    camera_stopped: { label: 'Камера отключена или доступ отозван', severity: 'critical' },
    camera_covered: { label: 'Камера закрыта или полностью тёмный кадр', severity: 'warning' },
    proctor_tamper: { label: 'Попытка убрать блокировку через DevTools', severity: 'critical' }
  };

  const L = (ru, en, kk) => (typeof global.L === 'function' ? global.L(ru, en, kk) : ru);
  const E = (s) => (typeof global.esc === 'function' ? global.esc(s) : String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  // Автоопределение поддержки WebP в canvas (на ~40% легче JPEG -> меньше задержка)
  const FRAME_MIME = (() => {
    try {
      const c = document.createElement('canvas');
      c.width = 2; c.height = 2;
      if (c.toDataURL('image/webp', 0.5).startsWith('data:image/webp')) return 'image/webp';
    } catch {}
    return 'image/jpeg';
  })();

  const isTouch = (() => {
    try {
      const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
      const fine = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: fine)').matches;
      const mobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
      return Boolean((coarse && !fine) || mobileUa);
    } catch {
      return Boolean(('ontouchstart' in window) && !(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia));
    }
  })();
  const supportsScreenShare = () => Boolean(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia && !isTouch);

  function mountOffscreenVideo(video) {
    if (!video || !document.body) return;
    let host = document.getElementById('prHiddenMediaHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'prHiddenMediaHost';
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0.01;pointer-events:none;overflow:hidden;';
      document.body.appendChild(host);
    }
    if (video.parentElement !== host) host.appendChild(video);
  }

  let active = false;
  let consentAccepted = false;

  // Камера и запись
  let camStream = null;
  let camVideoEl = null;
  let camCanvasEl = null;
  let camLumaCanvas = null;
  let camFrameTimer = null;
  let camWatchTimer = null;
  let camInFlight = false;
  let mediaRecorder = null;
  let recordingMime = '';
  let recordingId = '';
  let recordingActive = false;
  let chunkQueue = Promise.resolve();
  let darkFramesStreak = 0;
  let cameraBlocked = false;
  let cameraErrorMsg = '';

  // Демонстрация всего экрана (monitor-only на ПК) + запись экрана
  let screenStream = null;
  let screenVideoEl = null;
  let screenCanvasEl = null;
  let screenFrameTimer = null;
  let screenInFlight = false;
  let screenRecorder = null;
  let screenShareActive = false;
  let screenSurface = '';
  let screenBlocked = false;
  let screenErrorMsg = '';
  let screenPickerOpen = false;
  let screenPickerTimer = null;

  // Зал ожидания и допуск
  let currentLobbyRoomId = '';
  let lobbyListener = null;

  // Общее состояние
  let fullscreenActive = false;
  let hbTimer = null;
  let ansDebounce = null;
  let violationsCount = 0;
  let locked = false;
  let lockReason = '';
  let teacherWarning = '';
  let lastEventAt = new Map();
  let lastTopTouchAt = 0;
  let baseline = { w: window.innerWidth, h: window.innerHeight };
  let bound = {};
  let tamperObserver = null;
  let readinessPromise = null;

  function proctorFetch(route, body) {
    if (!global.SYNC || !global.SYNC.token) return Promise.resolve({ ok: false, status: 401, data: null });
    const opts = {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Authorization': 'Bearer ' + global.SYNC.token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      cache: 'no-store',
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    };
    return fetch('api/proctor/' + route, opts)
      .then(async r => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => null) }))
      .catch(() => ({ ok: false, status: 0, data: null }));
  }

  function proctorPost(route, body) {
    return proctorFetch(route, body).then(r => (r.ok ? r.data : null));
  }

  function pickRecorderMime() {
    if (typeof global.MediaRecorder !== 'function') return '';
    const candidates = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm', 'video/mp4'];
    for (const mime of candidates) {
      try {
        if (typeof global.MediaRecorder.isTypeSupported !== 'function' || global.MediaRecorder.isTypeSupported(mime)) return mime;
      } catch {}
    }
    return '';
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : '');
      };
      reader.onerror = () => reject(new Error('read_failed'));
      reader.readAsDataURL(blob);
    });
  }

  function isCameraHealthy() {
    if (!camStream || !camVideoEl) return false;
    const track = camStream.getVideoTracks()[0];
    if (!track || track.readyState !== 'live' || !track.enabled) return false;
    if (camVideoEl.readyState < 2 || !camVideoEl.videoWidth || !camVideoEl.videoHeight) return false;
    return true;
  }

  function isScreenHealthy() {
    if (!supportsScreenShare()) return true; // мобильный браузер не имеет getDisplayMedia
    if (!screenStream || !screenVideoEl || !screenShareActive) return false;
    const track = screenStream.getVideoTracks()[0];
    if (!track || track.readyState !== 'live' || !track.enabled) return false;
    const surface = track.getSettings ? track.getSettings().displaySurface : '';
    if (surface && surface !== 'monitor') return false;
    return true;
  }

  function waitForVideoFrame(video, timeoutMs = 4500) {
    return new Promise((resolve, reject) => {
      if (video.readyState >= 2 && video.videoWidth > 0) return resolve();
      const started = Date.now();
      const check = () => {
        if (video.readyState >= 2 && video.videoWidth > 0) return resolve();
        if (Date.now() - started > timeoutMs) return reject(new Error('video_frame_timeout'));
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
  }

  function describeCameraError(err) {
    const name = err && err.name ? err.name : '';
    if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      return L('Камера работает только по HTTPS или на localhost.', 'Camera requires HTTPS or localhost.', 'Камера тек HTTPS немесе localhost арқылы жұмыс істейді.');
    }
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return L('Доступ к камере запрещён. Разрешите камеру в адресной строке браузера.', 'Camera access denied. Allow it in the browser address bar.', 'Камераға рұқсат жоқ. Браузер жолағынан рұқсат беріңіз.');
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return L('Камера не найдена. Подключите веб-камеру.', 'No webcam found. Connect a camera.', 'Камера табылмады. Веб-камераны қосыңыз.');
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return L('Камера занята другой программой. Закройте её и повторите.', 'Camera is busy in another app. Close it and retry.', 'Камераны басқа бағдарлама қолданып жатыр.');
    }
    return L('Не удалось включить камеру. Проверьте доступ в браузере.', 'Could not start camera. Check browser permissions.', 'Камераны қосу мүмкін болмады.');
  }

  async function enableCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      cameraErrorMsg = describeCameraError({ name: 'SecurityError' });
      return false;
    }
    try {
      stopCameraStreamsOnly();
      const constraints = {
        video: {
          width: { ideal: 640, max: 640 },
          height: { ideal: 480, max: 480 },
          frameRate: { ideal: 15, max: 20 },
          facingMode: 'user'
        },
        audio: false
      };
      try {
        camStream = await navigator.mediaDevices.getUserMedia(constraints);
      } catch (e) {
        if (e && (e.name === 'OverconstrainedError' || e.name === 'ConstraintNotSatisfiedError')) {
          camStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        } else {
          throw e;
        }
      }

      const track = camStream.getVideoTracks()[0];
      if (!track || track.readyState !== 'live') throw new Error('no_live_track');

      camVideoEl = document.createElement('video');
      camVideoEl.muted = true;
      camVideoEl.playsInline = true;
      camVideoEl.autoplay = true;
      camVideoEl.srcObject = camStream;
      mountOffscreenVideo(camVideoEl);
      await camVideoEl.play();
      await waitForVideoFrame(camVideoEl);

      camCanvasEl = document.createElement('canvas');
      camLumaCanvas = document.createElement('canvas');
      camLumaCanvas.width = 32;
      camLumaCanvas.height = 24;
      darkFramesStreak = 0;
      cameraErrorMsg = '';
      cameraBlocked = false;

      track.onended = () => handleCameraLost('Камера была отключена во время экзамена');
      track.onmute = () => {
        setTimeout(() => {
          if (active && (!isCameraHealthy() || track.muted)) handleCameraLost('Сигнал с камеры прерван');
        }, 1500);
      };

      if (active) {
        startMediaRecording();
        updateExamBlockState();
        attachPreviewToHud();
        captureCameraFrame();
        sendHeartbeat();
        mountStudentBar();
      }
      return true;
    } catch (err) {
      stopCameraStreamsOnly();
      cameraErrorMsg = describeCameraError(err);
      return false;
    }
  }

  async function requestScreenShare(options = {}) {
    if (!supportsScreenShare()) {
      screenShareActive = false;
      screenSurface = 'mobile';
      return true;
    }

    screenPickerOpen = true;
    clearTimeout(screenPickerTimer);
    screenPickerTimer = setTimeout(() => { screenPickerOpen = false; }, 25_000);
    try {
      stopScreenShare();
      // Требуем строго ВЕСЬ ЭКРАН устройства (monitor), скрываем вкладки и переключение источника
      const displayOpts = {
        video: {
          displaySurface: 'monitor',
          frameRate: { ideal: 4, max: 6 },
          width: { max: 1280 }
        },
        audio: false,
        preferCurrentTab: false,
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'exclude',
        monitorTypeSurfaces: 'include'
      };
      try {
        screenStream = await navigator.mediaDevices.getDisplayMedia(displayOpts);
      } catch (e) {
        if (e && (e.name === 'OverconstrainedError' || e.name === 'TypeError')) {
          screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        } else {
          throw e;
        }
      }
      const track = screenStream.getVideoTracks()[0];
      if (!track || track.readyState !== 'live') {
        stopScreenShare();
        screenErrorMsg = L('Не удалось получить видеопоток экрана.', 'Failed to capture screen.', 'Экран ағынын алу мүмкін болмады.');
        return false;
      }

      // Жёсткая проверка: разрешён ТОЛЬКО весь экран (monitor), окно или вкладка отклоняются!
      const settings = track.getSettings ? track.getSettings() : {};
      const surface = settings.displaySurface || '';
      if (surface && surface !== 'monitor') {
        stopScreenShare();
        screenErrorMsg = L(
          'Нужно выбрать «Весь экран» (весь монитор), а не вкладку или окно. Повторите выбор.',
          'You must select “Entire Screen”, not a tab or window. Please try again.',
          'Қойынды немесе терезе емес, тек «Бүкіл экранды» таңдаңыз. Қайталаңыз.'
        );
        return false;
      }

      screenSurface = surface || 'monitor';
      screenShareActive = true;
      screenBlocked = false;
      screenErrorMsg = '';

      track.onended = () => {
        if (active) {
          handleScreenLost('Студент остановил демонстрацию всего экрана');
        } else {
          stopScreenShare();
        }
      };

      screenVideoEl = document.createElement('video');
      screenVideoEl.muted = true;
      screenVideoEl.playsInline = true;
      screenVideoEl.autoplay = true;
      screenVideoEl.srcObject = screenStream;
      mountOffscreenVideo(screenVideoEl);
      await screenVideoEl.play();
      await waitForVideoFrame(screenVideoEl);
      screenCanvasEl = document.createElement('canvas');

      if (active) {
        updateExamBlockState();
        captureScreenFrame();
        clearInterval(screenFrameTimer);
        screenFrameTimer = setInterval(captureScreenFrame, 900);
        sendHeartbeat();
        mountStudentBar();
      }
      return true;
    } catch (err) {
      stopScreenShare();
      const name = err && err.name ? err.name : '';
      screenErrorMsg = name === 'InvalidStateError'
        ? L('Нажмите кнопку «Выбрать весь экран» ниже и выберите весь монитор.', 'Click “Select entire screen” below and choose your entire monitor.', 'Төмендегі «Бүкіл экранды таңдау» батырмасын басыңыз.')
        : L(
          'Доступ ко всему экрану не предоставлен. Выберите «Весь экран» и нажмите «Поделиться».',
          'Entire screen access was not granted. Select “Entire Screen” and click Share.',
          'Бүкіл экранға рұқсат берілмеді. «Бүкіл экранды» таңдап растаңыз.'
        );
      return false;
    } finally {
      clearTimeout(screenPickerTimer);
      setTimeout(() => { screenPickerOpen = false; }, 400);
    }
  }

  function startMediaRecording() {
    stopMediaRecorderOnly();
    if (!camStream || !recordingId || typeof global.MediaRecorder !== 'function') {
      recordingActive = isCameraHealthy();
      return;
    }
    const mime = pickRecorderMime();
    recordingMime = mime ? mime.split(';')[0] : 'video/webm';
    try {
      const opts = { videoBitsPerSecond: 200_000 };
      if (mime) opts.mimeType = mime;
      mediaRecorder = new global.MediaRecorder(camStream, opts);
    } catch {
      try { mediaRecorder = new global.MediaRecorder(camStream); }
      catch { mediaRecorder = null; recordingActive = isCameraHealthy(); return; }
    }

    const activeRecId = recordingId;
    const activeMime = mediaRecorder.mimeType ? mediaRecorder.mimeType.split(';')[0] : recordingMime;
    mediaRecorder.ondataavailable = (ev) => {
      if (!ev.data || ev.data.size === 0 || !activeRecId) return;
      const blob = ev.data;
      chunkQueue = chunkQueue.then(async () => {
        try {
          const data = await blobToBase64(blob);
          if (!data) return;
          await proctorPost('recording/chunk', {
            recordingId: activeRecId,
            mimeType: activeMime || 'video/webm',
            data
          });
        } catch {}
      });
    };
    mediaRecorder.onerror = () => { recordingActive = false; };
    mediaRecorder.onstop = () => { recordingActive = false; };

    try {
      mediaRecorder.start(10_000);
      recordingActive = true;
    } catch {
      recordingActive = false;
    }
    startScreenRecording();
  }

  function startScreenRecording() {
    stopScreenRecorderOnly();
    if (!screenStream || !recordingId || typeof global.MediaRecorder !== 'function') return;
    const mime = pickRecorderMime();
    const fallbackMime = mime ? mime.split(';')[0] : 'video/webm';
    try {
      const opts = { videoBitsPerSecond: 240_000 };
      if (mime) opts.mimeType = mime;
      screenRecorder = new global.MediaRecorder(screenStream, opts);
    } catch {
      try { screenRecorder = new global.MediaRecorder(screenStream); }
      catch { screenRecorder = null; return; }
    }
    const activeRecId = recordingId;
    const activeMime = screenRecorder.mimeType ? screenRecorder.mimeType.split(';')[0] : fallbackMime;
    screenRecorder.ondataavailable = (ev) => {
      if (!ev.data || ev.data.size === 0 || !activeRecId) return;
      const blob = ev.data;
      chunkQueue = chunkQueue.then(async () => {
        try {
          const data = await blobToBase64(blob);
          if (!data) return;
          await proctorPost('recording/chunk', {
            recordingId: activeRecId,
            track: 'screen',
            mimeType: activeMime || 'video/webm',
            data
          });
        } catch {}
      });
    };
    try { screenRecorder.start(10_000); } catch { screenRecorder = null; }
  }

  function stopScreenRecorderOnly() {
    if (screenRecorder) {
      try {
        if (screenRecorder.state !== 'inactive') {
          screenRecorder.requestData?.();
          screenRecorder.stop();
        }
      } catch {}
      screenRecorder = null;
    }
  }

  function stopMediaRecorderOnly() {
    stopScreenRecorderOnly();
    if (mediaRecorder) {
      try {
        if (mediaRecorder.state !== 'inactive') {
          mediaRecorder.requestData?.();
          mediaRecorder.stop();
        }
      } catch {}
      mediaRecorder = null;
    }
    recordingActive = false;
  }

  function stopCameraStreamsOnly() {
    stopMediaRecorderOnly();
    clearInterval(camFrameTimer);
    camFrameTimer = null;
    camInFlight = false;
    if (camStream) {
      camStream.getTracks().forEach(t => { t.onended = null; t.onmute = null; t.stop(); });
      camStream = null;
    }
    if (camVideoEl) { camVideoEl.srcObject = null; try { camVideoEl.remove(); } catch {} camVideoEl = null; }
    camCanvasEl = null;
    camLumaCanvas = null;
  }

  function stopScreenShare() {
    stopScreenRecorderOnly();
    clearInterval(screenFrameTimer);
    screenFrameTimer = null;
    screenInFlight = false;
    if (screenStream) {
      screenStream.getTracks().forEach(t => { t.onended = null; t.stop(); });
      screenStream = null;
    }
    if (screenVideoEl) { screenVideoEl.srcObject = null; try { screenVideoEl.remove(); } catch {} screenVideoEl = null; }
    screenCanvasEl = null;
    screenShareActive = false;
    screenSurface = '';
  }

  function handleCameraLost(reason) {
    if (!active) return;
    const wasBlocked = cameraBlocked;
    cameraBlocked = true;
    stopMediaRecorderOnly();
    updateExamBlockState();
    sendHeartbeat();
    mountStudentBar();
    if (!wasBlocked) report('camera_stopped', reason || 'Камера отключена во время экзамена');
  }

  function handleScreenLost(reason) {
    if (!active) return;
    const wasBlocked = screenBlocked;
    stopScreenShare();
    screenBlocked = supportsScreenShare();
    updateExamBlockState();
    sendHeartbeat();
    mountStudentBar();
    if (!wasBlocked) report('screen_share_stopped', reason || 'Остановлена демонстрация всего экрана');
  }

  function checkMediaHealthTick() {
    if (!active) return;
    if (!isCameraHealthy()) {
      handleCameraLost('Поток с веб-камеры отсутствует');
      return;
    }
    if (supportsScreenShare() && !isScreenHealthy()) {
      handleScreenLost('Демонстрация всего экрана отключена');
      return;
    }
    if (recordingId && typeof global.MediaRecorder === 'function' && (!mediaRecorder || mediaRecorder.state !== 'recording')) {
      startMediaRecording();
    }
    if (camLumaCanvas && camVideoEl && camVideoEl.readyState >= 2) {
      try {
        const ctx = camLumaCanvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(camVideoEl, 0, 0, 32, 24);
        const px = ctx.getImageData(0, 0, 32, 24).data;
        let sum = 0, min = 255, max = 0;
        for (let i = 0; i < px.length; i += 4) {
          const y = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
          sum += y;
          if (y < min) min = y;
          if (y > max) max = y;
        }
        const avg = sum / (32 * 24);
        if (avg < 5 && (max - min) < 4) {
          darkFramesStreak += 1;
          if (darkFramesStreak === 4) report('camera_covered', 'Объектив камеры закрыт');
        } else {
          darkFramesStreak = 0;
        }
      } catch {}
    }
    if (cameraBlocked || screenBlocked) {
      cameraBlocked = false;
      screenBlocked = false;
      updateExamBlockState();
      mountStudentBar();
    }
  }

  function encodeCanvasAsync(canvas, mime, quality) {
    return new Promise((resolve) => {
      if (typeof canvas.toBlob === 'function') {
        try {
          canvas.toBlob((blob) => {
            if (!blob) return resolve('');
            const reader = new FileReader();
            reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '');
            reader.onerror = () => resolve('');
            reader.readAsDataURL(blob);
          }, mime, quality);
          return;
        } catch {}
      }
      try { resolve(canvas.toDataURL(mime, quality)); } catch { resolve(''); }
    });
  }

  function captureCameraFrame() {
    if (!active || camInFlight || !isCameraHealthy() || !camCanvasEl) return;
    camInFlight = true;
    try {
      const vw = camVideoEl.videoWidth || 320;
      const vh = camVideoEl.videoHeight || 240;
      const scale = Math.min(1, 320 / vw);
      const cw = Math.max(160, Math.round(vw * scale));
      const ch = Math.max(120, Math.round(vh * scale));
      if (camCanvasEl.width !== cw) camCanvasEl.width = cw;
      if (camCanvasEl.height !== ch) camCanvasEl.height = ch;
      const ctx = camCanvasEl.getContext('2d');
      ctx.drawImage(camVideoEl, 0, 0, cw, ch);
      encodeCanvasAsync(camCanvasEl, FRAME_MIME, 0.52)
        .then((frame) => {
          if (!active || !frame) return;
          return proctorPost('camera', { frame, recordingActive: Boolean(recordingActive || isCameraHealthy()) });
        })
        .catch(() => {})
        .finally(() => { camInFlight = false; });
    } catch {
      camInFlight = false;
    }
  }

  function captureScreenFrame() {
    if (!active || screenInFlight || !screenVideoEl || !screenCanvasEl || screenVideoEl.readyState < 2) return;
    screenInFlight = true;
    try {
      const vw = screenVideoEl.videoWidth || 960;
      const vh = screenVideoEl.videoHeight || 540;
      const scale = Math.min(1, 960 / vw);
      const sw = Math.round(vw * scale);
      const sh = Math.round(vh * scale);
      if (screenCanvasEl.width !== sw) screenCanvasEl.width = sw;
      if (screenCanvasEl.height !== sh) screenCanvasEl.height = sh;
      const ctx = screenCanvasEl.getContext('2d');
      ctx.drawImage(screenVideoEl, 0, 0, sw, sh);
      encodeCanvasAsync(screenCanvasEl, FRAME_MIME, 0.56)
        .then((frame) => {
          if (!active || !frame) return;
          return proctorPost('screen', { frame, screenSurface: screenSurface || 'monitor' });
        })
        .catch(() => {})
        .finally(() => { screenInFlight = false; });
    } catch {
      screenInFlight = false;
    }
  }

  async function requestFullscreen() {
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
        fullscreenActive = true;
        if (active) { sendHeartbeat(); mountStudentBar(); }
      }
    } catch {}
  }

  function isQuestionAnsweredLocal(q, a) {
    if (typeof global.isAnswered === 'function') return global.isAnswered(q, a);
    if (a == null) return false;
    if (q.type === 'multi' || q.type === 'order') return Array.isArray(a) && a.length > 0;
    if (q.type === 'input') return String(a).trim() !== '';
    if (q.type === 'gaps') return Array.isArray(a) && a.some(v => String(v || '').trim() !== '');
    if (q.type === 'match') return Object.keys(a.map || {}).length > 0;
    return true;
  }

  function isExamTaskAnsweredLocal(t, a) {
    if (t.type === 'essay') return String(a || '').trim().length > 0;
    if (typeof global.xAnswered === 'function') return global.xAnswered(a);
    if (a == null) return false;
    if (Array.isArray(a)) return a.some(v => v != null && String(v).trim() !== '');
    if (typeof a === 'object') return Object.keys(a).length > 0;
    return String(a).trim() !== '';
  }

  function extractRunSnapshot() {
    const r = global.S && global.S.run;
    if (!r) return null;
    const room = (global.D && global.D.rooms || []).find(x => x.id === r.roomId);
    let questionMeta = [];
    let answers = {};
    let answeredCount = 0;
    let totalQuestions = 0;
    let currentQuestionIndex = 0;

    const examObj = (r.test && r.test.exam) || r.exam || null;
    if (r.kind === 'exam' && examObj) {
      const skills = Array.isArray(r.secs) && r.secs.length ? r.secs : Object.keys(examObj.sections || {});
      const curSkill = skills[Number(r.sec) || 0] || '';
      let idx = 0, firstCurIdx = -1;
      for (const sk of skills) {
        if (sk === 'speaking') continue;
        const tasks = (examObj.sections && examObj.sections[sk] && examObj.sections[sk].tasks) || [];
        for (const t of tasks) {
          if (t.type === 'info') continue;
          if (sk === curSkill && firstCurIdx < 0) firstCurIdx = idx;
          const ans = r.answers ? r.answers[t.id] : undefined;
          questionMeta.push({
            id: String(t.id),
            text: String(t.question || t.prompt || t.title || ('Задание ' + (idx + 1))).replace(/<[^>]+>/g, '').slice(0, 180),
            type: t.type || 'task',
            section: sk,
            options: Array.isArray(t.options) ? t.options : undefined,
            left: Array.isArray(t.left) ? t.left : undefined,
            right: Array.isArray(t.right) ? t.right : undefined
          });
          if (isExamTaskAnsweredLocal(t, ans)) {
            answers[String(t.id)] = ans;
            answeredCount += 1;
          }
          idx += 1;
        }
      }
      totalQuestions = questionMeta.length;
      currentQuestionIndex = firstCurIdx >= 0 ? firstCurIdx : 0;
    } else if (r.test && Array.isArray(r.test.questions)) {
      const qs = r.test.questions;
      const order = Array.isArray(r.order) && r.order.length === qs.length ? r.order : qs.map((_, i) => i);
      totalQuestions = order.length;
      currentQuestionIndex = Number(r.pos) || 0;
      order.forEach((origIdx, dispIdx) => {
        const q = qs[origIdx];
        if (!q) return;
        const key = String(dispIdx);
        const raw = r.answers ? r.answers[origIdx] : undefined;
        const aux = r.aux ? r.aux[origIdx] : null;
        questionMeta.push({
          id: key,
          text: String(q.text || q.body || ('Вопрос ' + (dispIdx + 1))).slice(0, 180),
          type: q.type || 'single',
          options: Array.isArray(q.options) ? q.options : undefined,
          pairs: Array.isArray(q.pairs) ? q.pairs.map(p => ({ label: p.label || '', right: p.right || '' })) : undefined,
          items: Array.isArray(q.items) ? q.items : undefined,
          pool: aux && Array.isArray(aux.pool) ? aux.pool : undefined
        });
        if (isQuestionAnsweredLocal(q, raw)) {
          answers[key] = raw;
          answeredCount += 1;
        }
      });
    }

    return {
      roomId: r.roomId || '',
      roomTitle: room ? room.title : '',
      testId: r.test ? r.test.id : '',
      examTitle: (r.test && r.test.title) || (room && room.title) || 'Онлайн-экзамен',
      kind: r.kind === 'exam' ? 'exam' : 'test',
      questionMeta,
      answers,
      answeredCount,
      totalQuestions,
      currentQuestionIndex
    };
  }

  function snapCurrentCamera() {
    if (!isCameraHealthy() || !camCanvasEl) return '';
    try {
      const vw = camVideoEl.videoWidth || 320, vh = camVideoEl.videoHeight || 240;
      const scale = Math.min(1, 320 / vw);
      camCanvasEl.width = Math.max(160, Math.round(vw * scale));
      camCanvasEl.height = Math.max(120, Math.round(vh * scale));
      camCanvasEl.getContext('2d').drawImage(camVideoEl, 0, 0, camCanvasEl.width, camCanvasEl.height);
      return camCanvasEl.toDataURL(FRAME_MIME, 0.55);
    } catch { return ''; }
  }

  function snapCurrentScreen() {
    if (!screenVideoEl || !screenCanvasEl || screenVideoEl.readyState < 2) return '';
    try {
      const vw = screenVideoEl.videoWidth || 960, vh = screenVideoEl.videoHeight || 540;
      const scale = Math.min(1, 960 / vw);
      screenCanvasEl.width = Math.round(vw * scale);
      screenCanvasEl.height = Math.round(vh * scale);
      screenCanvasEl.getContext('2d').drawImage(screenVideoEl, 0, 0, screenCanvasEl.width, screenCanvasEl.height);
      return screenCanvasEl.toDataURL(FRAME_MIME, 0.58);
    } catch { return ''; }
  }

  function report(type, details, simulated) {
    if (!active) return;
    const now = Date.now();
    if (!simulated) {
      const prev = lastEventAt.get(type) || 0;
      if (now - prev < 2500) return;
      lastEventAt.set(type, now);
    }
    const meta = CATALOG[type] || { label: 'Подозрительная активность', severity: 'warning' };
    violationsCount += 1;
    if (typeof global.toast === 'function') global.toast(meta.label);
    const snap = extractRunSnapshot() || {};
    proctorPost('violation', {
      roomId: snap.roomId || '',
      examTitle: snap.examTitle || '',
      type,
      label: meta.label,
      severity: meta.severity,
      details: details || '',
      simulated: Boolean(simulated),
      cameraSnap: snapCurrentCamera(),
      screenSnap: snapCurrentScreen()
    });
    mountStudentBar();
  }

  function sendHeartbeat() {
    if (!active) return;
    const snap = extractRunSnapshot();
    proctorPost('heartbeat', {
      cameraActive: isCameraHealthy(),
      recordingActive: Boolean(recordingActive && isCameraHealthy()),
      screenShareActive: isScreenHealthy() && supportsScreenShare(),
      screenSurface: screenSurface || '',
      fullscreenActive: Boolean(document.fullscreenElement),
      online: navigator.onLine,
      deviceType: isTouch ? 'mobile' : 'desktop',
      viewport: { w: window.innerWidth, h: window.innerHeight },
      screenSize: { w: window.screen.availWidth, h: window.screen.availHeight },
      currentQuestionIndex: snap ? snap.currentQuestionIndex : 0
    });
  }

  function syncAnswers() {
    if (!active) return;
    clearTimeout(ansDebounce);
    ansDebounce = setTimeout(() => {
      const snap = extractRunSnapshot();
      if (!snap) return;
      proctorPost('answers', {
        answers: snap.answers,
        questionMeta: snap.questionMeta,
        answeredCount: snap.answeredCount,
        totalQuestions: snap.totalQuestions,
        currentQuestionIndex: snap.currentQuestionIndex
      });
    }, 180);
  }

  function attach() {
    bound.vis = () => {
      if (active && !screenPickerOpen && document.hidden) {
        report('tab_leave', 'Скрытие страницы экзамена');
      }
    };
    document.addEventListener('visibilitychange', bound.vis);

    bound.blur = () => {
      if (!active || screenPickerOpen) return;
      setTimeout(() => {
        if (!active || screenPickerOpen || document.hidden) return;
        const sinceTop = Date.now() - lastTopTouchAt;
        if (sinceTop < 2000 || isTouch) report('mobile_shade', 'Шторка уведомлений на телефоне');
        else report('incoming_notification', 'Потеря фокуса окна экзамена');
      }, 180);
    };
    window.addEventListener('blur', bound.blur);

    bound.ts = (e) => {
      const t = e.touches && e.touches[0];
      if (t && t.clientY <= 38) lastTopTouchAt = Date.now();
    };
    bound.tc = () => {
      if (!active || screenPickerOpen) return;
      if (Date.now() - lastTopTouchAt < 1800) report('mobile_shade', 'Жест открытия шторки');
      else report('incoming_notification', 'Прерывание касания системой');
    };
    window.addEventListener('touchstart', bound.ts, { passive: true });
    window.addEventListener('touchcancel', bound.tc, { passive: true });

    bound.resize = () => {
      if (!active || screenPickerOpen) return;
      const focused = document.activeElement;
      const isKeyboardResize = isTouch && focused && /^(INPUT|TEXTAREA)$/.test(focused.tagName) &&
        Math.abs(window.innerWidth - baseline.w) <= 24;
      if (isKeyboardResize) return;
      const wRatio = window.innerWidth / Math.max(1, window.screen.availWidth);
      const hRatio = window.innerHeight / Math.max(1, window.screen.availHeight);
      const shrunkW = baseline.w > 0 && window.innerWidth < baseline.w * 0.78;
      const shrunkH = baseline.h > 0 && window.innerHeight < baseline.h * 0.78;
      if (wRatio < 0.72 || hRatio < 0.65 || shrunkW || shrunkH) {
        report('split_screen', `Окно ${window.innerWidth}×${window.innerHeight}`);
      }
    };
    window.addEventListener('resize', bound.resize);

    bound.fs = () => {
      const inFs = Boolean(document.fullscreenElement);
      const wasFs = fullscreenActive;
      fullscreenActive = inFs;
      if (active && wasFs && !inFs && !screenPickerOpen) report('fullscreen_exit', 'Выход из полного экрана');
      mountStudentBar();
    };
    document.addEventListener('fullscreenchange', bound.fs);

    bound.off = () => active && report('network_toggle', 'Разрыв интернета');
    bound.on = () => active && report('network_toggle', 'Интернет восстановлен');
    window.addEventListener('offline', bound.off);
    window.addEventListener('online', bound.on);

    bound.clip = (e) => {
      if (!active) return;
      e.preventDefault();
      report('clipboard_attempt', e.type);
    };
    document.addEventListener('copy', bound.clip);
    document.addEventListener('paste', bound.clip);
    document.addEventListener('cut', bound.clip);
    document.addEventListener('contextmenu', bound.clip);

    bound.key = (e) => {
      if (!active) return;
      const bad = e.key === 'F12' ||
        (e.ctrlKey && e.shiftKey && ['I', 'J', 'C'].includes(e.key.toUpperCase())) ||
        (e.ctrlKey && e.key.toUpperCase() === 'U') ||
        e.key === 'PrintScreen';
      if (bad) {
        e.preventDefault();
        report('devtools_shortcut', e.key);
      }
    };
    document.addEventListener('keydown', bound.key);

    if (typeof MutationObserver === 'function' && !tamperObserver) {
      tamperObserver = new MutationObserver(() => {
        if (!active) return;
        const needBlock = isBlocked();
        if (!needBlock) return;
        const hasOverlay = Boolean(document.getElementById('prLockOverlay') || document.getElementById('prCameraGateOverlay'));
        const hasBlur = document.body.classList.contains('pr-exam-blocked');
        if (!hasOverlay || !hasBlur) {
          updateExamBlockState();
          report('proctor_tamper', 'Попытка удалить окно блокировки');
        }
      });
      tamperObserver.observe(document.body, { childList: true, attributes: true, attributeFilter: ['class'] });
    }
  }

  function detach() {
    document.removeEventListener('visibilitychange', bound.vis);
    window.removeEventListener('blur', bound.blur);
    window.removeEventListener('touchstart', bound.ts);
    window.removeEventListener('touchcancel', bound.tc);
    window.removeEventListener('resize', bound.resize);
    document.removeEventListener('fullscreenchange', bound.fs);
    window.removeEventListener('offline', bound.off);
    window.removeEventListener('online', bound.on);
    document.removeEventListener('copy', bound.clip);
    document.removeEventListener('paste', bound.clip);
    document.removeEventListener('cut', bound.clip);
    document.removeEventListener('contextmenu', bound.clip);
    document.removeEventListener('keydown', bound.key);
    if (tamperObserver) { tamperObserver.disconnect(); tamperObserver = null; }
  }

  function isBlocked() {
    return Boolean(active && (locked || cameraBlocked || screenBlocked || !isCameraHealthy() || !isScreenHealthy()));
  }

  function updateExamBlockState() {
    const blocked = isBlocked();
    document.body.classList.toggle('pr-exam-blocked', blocked);
    const appEl = document.getElementById('app');
    if (appEl) {
      if (blocked) appEl.setAttribute('inert', '');
      else appEl.removeAttribute('inert');
    }
    if (locked) {
      document.getElementById('prCameraGateOverlay')?.remove();
      renderLockOverlay();
    } else if (active && (!isCameraHealthy() || !isScreenHealthy() || cameraBlocked || screenBlocked)) {
      document.getElementById('prLockOverlay')?.remove();
      renderMediaGateOverlay();
    } else {
      removeOverlays();
    }
  }

  function removeOverlays() {
    document.getElementById('prLockOverlay')?.remove();
    document.getElementById('prCameraGateOverlay')?.remove();
    document.body.classList.remove('pr-exam-blocked');
    document.getElementById('app')?.removeAttribute('inert');
  }

  function removeLiveHud() {
    document.getElementById('prLiveHud')?.remove();
  }

  function attachPreviewToHud() {
    if (!active || !global.S || global.S.view !== 'run') {
      removeLiveHud();
      return;
    }
    let hud = document.getElementById('prLiveHud');
    if (!hud) {
      hud = document.createElement('div');
      hud.id = 'prLiveHud';
      hud.className = 'pr-cam-hud';
      hud.innerHTML = `
        <div class="pr-cam-hud-head">
          <span class="pr-rec-dot" id="prHudDot"></span>
          <span id="prHudLbl">REC</span>
        </div>
        <div class="pr-cam-hud-box" id="prHudVideoSlot"></div>
      `;
      document.body.appendChild(hud);
    }
    const slot = hud.querySelector('#prHudVideoSlot');
    const healthy = isCameraHealthy();
    const dot = hud.querySelector('#prHudDot');
    const lbl = hud.querySelector('#prHudLbl');
    if (dot) dot.classList.toggle('off', !healthy);
    if (lbl) lbl.textContent = healthy ? 'REC · Камера' : 'Камера выкл.';

    if (slot && camVideoEl && healthy) {
      if (camVideoEl.parentElement !== slot) {
        slot.innerHTML = '';
        camVideoEl.className = 'pr-cam-hud-video';
        slot.appendChild(camVideoEl);
        camVideoEl.play().catch(() => {});
      }
    } else if (slot && !healthy) {
      slot.innerHTML = `<div class="pr-cam-hud-off">${L('Нет сигнала', 'No signal', 'Сигнал жоқ')}</div>`;
    }
  }

  // --- Единый короткий вход на сессию: Соглашение -> сразу Камера + Весь экран -> Зал ожидания преподавателя ---
  async function showEntryModal(opts = {}) {
    if (readinessPromise) return readinessPromise;

    const roomId = String(opts.roomId || '');
    const examName = opts.examTitle || L('Онлайн-экзамен', 'Online Exam', 'Онлайн емтихан');
    const needScreen = supportsScreenShare();

    // Узнаём текущее состояние допуска комнаты
    let gateInfo = { roomId, phase: 'lobby', myStatus: 'none', late: false };
    if (roomId) {
      const lobbyRes = await proctorFetch('lobby');
      if (lobbyRes.ok && lobbyRes.data && lobbyRes.data.gates && lobbyRes.data.gates[roomId]) {
        gateInfo = lobbyRes.data.gates[roomId];
      }
    }

    readinessPromise = new Promise((resolve) => {
      document.getElementById('prConsentBg')?.remove();
      const bg = document.createElement('div');
      bg.id = 'prConsentBg';
      bg.className = 'pr-modal-bg pr-consent-bg';

      let step = (consentAccepted && isCameraHealthy() && isScreenHealthy()) ? 'lobby' : 'consent';
      let checked = consentAccepted;
      let joinError = '';
      let busy = false;
      let finished = false;
      let pollTimer = null;

      const finishModal = (ok) => {
        if (finished) return;
        finished = true;
        clearInterval(pollTimer);
        lobbyListener = null;
        currentLobbyRoomId = '';
        if (ok && camVideoEl) mountOffscreenVideo(camVideoEl);
        bg.remove();
        readinessPromise = null;
        if (!ok && !active) {
          stopCameraStreamsOnly();
          stopScreenShare();
        }
        resolve(ok);
      };

      const joinLobbyNow = async () => {
        if (!roomId) { finishModal(true); return; }
        busy = true;
        joinError = '';
        renderModal();
        const res = await proctorFetch('lobby/join', {
          roomId,
          cameraReady: isCameraHealthy(),
          screenReady: isScreenHealthy(),
          screenSurface: screenSurface || (needScreen ? 'monitor' : 'mobile')
        });
        busy = false;
        if (!res.ok) {
          joinError = (res.data && res.data.error) || L('Не удалось войти в сессию', 'Could not join session', 'Сессияға кіру мүмкін болмады');
          renderModal();
          return;
        }
        gateInfo = res.data.gate || gateInfo;
        if (gateInfo.myStatus === 'approved') {
          finishModal(true);
          return;
        }
        step = 'lobby';
        currentLobbyRoomId = roomId;
        renderModal();
        startLobbyWatch();
      };

      const startLobbyWatch = () => {
        lobbyListener = (g) => {
          if (!g || g.roomId !== roomId) return;
          gateInfo = g;
          if (g.phase === 'ended') {
            if (typeof global.toast === 'function') global.toast(L('Сессия завершена и закрыта преподавателем', 'Session was ended and closed by teacher', 'Сессия аяқталды және жабылды'));
            finishModal(false);
          } else if (g.myStatus === 'approved') {
            finishModal(true);
          } else if (g.myStatus === 'rejected') {
            if (typeof global.toast === 'function') global.toast(L('Преподаватель отклонил допуск', 'Teacher denied access', 'Оқытушы рұқсат бермеді'));
            finishModal(false);
          } else {
            renderModal();
          }
        };
        clearInterval(pollTimer);
        pollTimer = setInterval(async () => {
          if (finished || step !== 'lobby') return;
          // Если студент выключил камеру или экран в зале ожидания — сразу возвращаем на шаг проверки
          if (!isCameraHealthy() || !isScreenHealthy()) {
            step = 'media';
            renderModal();
            return;
          }
          const r = await proctorFetch('lobby');
          const g = r.ok && r.data && r.data.gates ? r.data.gates[roomId] : null;
          if (g && lobbyListener) lobbyListener(g);
        }, 1500);
      };

      // Шаг 1: включаем камеру сразу по клику согласия (не вызывая getDisplayMedia после сетевого await,
      // чтобы браузер не отклонил демонстрацию экрана из-за истекшего user gesture).
      const startCameraStep = async () => {
        busy = true;
        cameraErrorMsg = '';
        screenErrorMsg = '';
        renderModal();

        let camOk = isCameraHealthy();
        if (!camOk) camOk = await enableCamera();

        busy = false;
        if (camOk && isScreenHealthy()) {
          await joinLobbyNow();
        } else {
          step = 'media';
          renderModal();
        }
      };

      const renderModal = () => {
        const camOk = isCameraHealthy();
        const scrOk = isScreenHealthy();

        bg.innerHTML = `
          <div class="pr-modal pr-consent-modal" role="dialog" aria-modal="true" aria-labelledby="prConsentTitle">
            <div class="pr-modal-h">
              <div>
                <h2 id="prConsentTitle">${E(
                  step === 'consent' ? L('Вход в экзаменационную сессию', 'Join exam session', 'Емтихан сессиясына кіру')
                  : step === 'media' ? L('Камера и весь экран', 'Camera & entire screen', 'Камера және бүкіл экран')
                  : L('Зал ожидания преподавателя', 'Teacher waiting room', 'Оқытушының күту залы')
                )}</h2>
                <div class="pr-consent-sub">${E(examName)}</div>
              </div>
              <span class="chip ${step === 'lobby' ? 'ac' : ''}">${
                step === 'consent' ? '1 / 2'
                : step === 'media' ? '2 / 2'
                : (gateInfo.late ? L('Опоздание', 'Late entry', 'Кешігу') : L('Ожидание', 'Waiting', 'Күту'))
              }</span>
            </div>

            ${step === 'consent' ? `
              <div class="pr-consent-rules">
                <div class="pr-rule-item"><span class="pr-rule-ico">🎥</span><div><b>${L('Камера (обязательно)', 'Camera (required)', 'Камера (міндетті)')}</b><p>${L('Видеозапись идёт до конца экзамена.', 'Recorded until the exam ends.', 'Емтихан аяқталғанша жазылады.')}</p></div></div>
                <div class="pr-rule-item"><span class="pr-rule-ico">🖥️</span><div><b>${L('Весь экран устройства (обязательно)', 'Entire screen (required)', 'Бүкіл экран (міндетті)')}</b><p>${L('Нужно выбрать именно «Весь экран», вкладки и отдельные окна не допускаются.', 'Select “Entire Screen” only; tabs and single windows are rejected.', 'Тек «Бүкіл экранды» таңдау керек, қойындылар қабылданбайды.')}</p></div></div>
                <div class="pr-rule-item"><span class="pr-rule-ico">🔒</span><div><b>${L('Допуск преподавателя', 'Teacher admission', 'Оқытушы рұқсаты')}</b><p>${L('Экзамен откроется после проверки списка преподавателем.', 'Exam opens once the teacher admits you.', 'Оқытушы тізімді тексеріп рұқсат бергеннен кейін басталады.')}</p></div></div>
              </div>

              ${joinError ? `<div class="pr-err-box" style="margin-bottom:10px">${E(joinError)}</div>` : ''}

              <label class="pr-consent-check">
                <input type="checkbox" id="prConsentCb" ${checked ? 'checked' : ''}>
                <span>${L('Согласен(на) на запись камеры, демонстрацию всего экрана и контроль активности.', 'I consent to camera recording, entire-screen sharing, and proctoring.', 'Камера жазбасына, бүкіл экранды көрсетуге және бақылауға келісемін.')}</span>
              </label>

              <div class="pr-consent-acts">
                <button type="button" class="btn sec" id="prCancelBtn">${L('Отмена', 'Cancel', 'Бас тарту')}</button>
                <button type="button" class="btn pr-btn-main" id="prAgreeBtn" ${checked && !busy ? '' : 'disabled'}>${busy
                  ? L('Подключаем камеру…', 'Connecting camera…', 'Камера қосылуда…')
                  : (needScreen
                    ? L('Согласен — подключить камеру', 'Agree — enable camera', 'Келісемін — камераны қосу')
                    : L('Согласен — включить камеру', 'Agree — enable camera', 'Келісемін — камераны қосу'))}</button>
              </div>
            ` : step === 'media' ? `
              ${joinError ? `<div class="pr-err-box" style="margin-bottom:10px">${E(joinError)}</div>` : ''}
              <div class="pr-setup-grid">
                <div class="pr-setup-card ${camOk ? 'ok' : 'req'}">
                  <div class="pr-setup-h">
                    <b>🎥 ${L('Камера', 'Camera', 'Камера')}</b>
                    <span class="chip ${camOk ? 'ac' : 'low'}">${camOk ? L('Готово ✓', 'Ready ✓', 'Дайын ✓') : L('Нужен доступ', 'Required', 'Қажет')}</span>
                  </div>
                  <div class="pr-cam-preview" id="prConsentCamSlot">${camOk ? '' : `<div class="pr-cam-ph">${L('Включите камеру', 'Enable camera', 'Камераны қосыңыз')}</div>`}</div>
                  ${cameraErrorMsg ? `<div class="pr-err-box">${E(cameraErrorMsg)}</div>` : ''}
                  ${!camOk ? `<button type="button" class="btn pr-btn-main" id="prRetryCam" ${busy ? 'disabled' : ''}>${L('Включить камеру', 'Enable camera', 'Камераны қосу')}</button>` : ''}
                </div>

                <div class="pr-setup-card ${scrOk ? 'ok' : 'req'}">
                  <div class="pr-setup-h">
                    <b>🖥️ ${L('Весь экран', 'Entire screen', 'Бүкіл экран')}</b>
                    <span class="chip ${scrOk ? 'ac' : 'low'}">${scrOk ? L('Весь экран ✓', 'Entire screen ✓', 'Бүкіл экран ✓') : L('Обязательно', 'Required', 'Міндетті')}</span>
                  </div>
                  <p class="pr-setup-desc">${needScreen
                    ? L('В окне браузера выберите вкладку «Весь экран» (весь монитор). Окна и вкладки не принимаются.', 'In the browser picker select “Entire Screen”. Single tabs/windows are blocked.', 'Браузер терезесінде «Бүкіл экран» бөлімін таңдаңыз.')
                    : L('Мобильное устройство: достаточно камеры.', 'Mobile device: camera is sufficient.', 'Мобильді құрылғы: камера жеткілікті.')}</p>
                  ${screenErrorMsg ? `<div class="pr-err-box">${E(screenErrorMsg)}</div>` : ''}
                  ${needScreen && !scrOk ? `<button type="button" class="btn pr-btn-main" id="prRetryScreen" ${busy ? 'disabled' : ''}>${L('Выбрать весь экран', 'Select entire screen', 'Бүкіл экранды таңдау')}</button>` : ''}
                </div>
              </div>

              <div class="pr-consent-acts">
                <button type="button" class="btn sec" id="prCancelBtn">${L('Отмена', 'Cancel', 'Бас тарту')}</button>
                <button type="button" class="btn pr-btn-main" id="prProceedLobby" ${camOk && scrOk && !busy ? '' : 'disabled'}>${L('Войти в зал ожидания', 'Enter waiting room', 'Күту залына кіру')}</button>
              </div>
            ` : `
              <div class="pr-lobby-wait">
                <div class="pr-lobby-cam" id="prLobbyCamSlot"></div>
                <div class="pr-lobby-info">
                  <div class="chips" style="margin-bottom:10px">
                    <span class="chip ac">🎥 ${L('Камера готова', 'Camera ready', 'Камера дайын')}</span>
                    ${needScreen ? `<span class="chip ac">🖥️ ${L('Весь экран готов', 'Entire screen ready', 'Бүкіл экран дайын')}</span>` : ''}
                  </div>
                  ${gateInfo.late ? `
                    <h3 style="margin:0 0 6px;color:var(--mid)">${L('Сессия уже началась', 'Session already started', 'Сессия басталып кетті')}</h3>
                    <p style="margin:0;color:var(--tx2);font-size:13.5px">${L('Вы отмечены как опоздавший. Ожидайте отдельного разрешения преподавателя — экзамен откроется автоматически.', 'You are marked as late. Wait for individual approval from the teacher — the exam will open automatically.', 'Сіз кешіккен ретінде тіркелдіңіз. Оқытушының жеке рұқсатын күтіңіз — емтихан автоматты ашылады.')}</p>
                  ` : `
                    <h3 style="margin:0 0 6px">${L('Вы в списке ожидания', 'You are in the waiting list', 'Сіз күту тізіміндесіз')}</h3>
                    <p style="margin:0;color:var(--tx2);font-size:13.5px">${L('Преподаватель видит вас в списке. Не закрывайте страницу — экзамен начнётся сразу после его разрешения.', 'The teacher sees you in the list. Keep this page open — the exam starts automatically once approved.', 'Оқытушы сізді тізімде көріп тұр. Бетті жаппаңыз — рұқсат берілгенде емтихан автоматты басталады.')}</p>
                  `}
                </div>
              </div>
              <div class="pr-consent-acts">
                <button type="button" class="btn sec" id="prCancelBtn">${L('Выйти из ожидания', 'Leave waiting room', 'Күтуден шығу')}</button>
              </div>
            `}
          </div>
        `;

        // Вставляем живое видео камеры в нужный слот
        const camSlot = bg.querySelector(step === 'lobby' ? '#prLobbyCamSlot' : '#prConsentCamSlot');
        if (camSlot && camOk && camVideoEl) {
          camSlot.innerHTML = '';
          camVideoEl.className = 'pr-cam-preview-video';
          camSlot.appendChild(camVideoEl);
          camVideoEl.play().catch(() => {});
        }

        bg.querySelector('#prCancelBtn')?.addEventListener('click', () => finishModal(false));
        bg.querySelector('#prConsentCb')?.addEventListener('change', (e) => {
          checked = Boolean(e.target.checked);
          const btn = bg.querySelector('#prAgreeBtn');
          if (btn) btn.disabled = !checked || busy;
        });

        bg.querySelector('#prAgreeBtn')?.addEventListener('click', async () => {
          if (!checked || busy) return;
          consentAccepted = true;
          // Запускаем камеру синхронно в рамках клика, согласие отправляем параллельно
          const consentReq = proctorPost('consent', {
            accepted: true,
            version: CONSENT_VERSION,
            screenConsent: needScreen,
            roomId,
            testId: opts.testId || ''
          });
          await Promise.all([consentReq, startCameraStep()]);
        });

        bg.querySelector('#prRetryCam')?.addEventListener('click', async () => {
          busy = true; renderModal();
          await enableCamera();
          busy = false;
          if (isCameraHealthy() && isScreenHealthy()) await joinLobbyNow();
          else renderModal();
        });

        bg.querySelector('#prRetryScreen')?.addEventListener('click', async () => {
          busy = true; renderModal();
          await requestScreenShare({ fromConsentModal: true });
          busy = false;
          if (isCameraHealthy() && isScreenHealthy()) await joinLobbyNow();
          else renderModal();
        });

        bg.querySelector('#prProceedLobby')?.addEventListener('click', () => joinLobbyNow());
      };

      document.body.appendChild(bg);
      renderModal();
      if (step === 'lobby') joinLobbyNow();
    });

    return readinessPromise;
  }

  async function ensureReady(opts = {}) {
    if (!global.ME || global.ME.role !== 'student') return true;
    const roomId = String(opts.roomId || '');
    // Проверяем: даже если камера и экран уже включены, студент должен быть допущен преподавателем в эту комнату
    if (consentAccepted && isCameraHealthy() && isScreenHealthy() && roomId) {
      const r = await proctorFetch('lobby');
      const g = r.ok && r.data && r.data.gates ? r.data.gates[roomId] : null;
      if (g && g.myStatus === 'approved') return true;
    }
    return showEntryModal(opts);
  }

  function onLobbyUpdate(gate) {
    if (lobbyListener && gate && gate.roomId === currentLobbyRoomId) {
      lobbyListener(gate);
    }
  }

  async function start() {
    if (active) return;
    const snap = extractRunSnapshot();
    if (!snap) return;

    active = true;
    violationsCount = 0;
    locked = false;
    lockReason = '';
    teacherWarning = '';
    darkFramesStreak = 0;
    baseline = { w: window.innerWidth, h: window.innerHeight };
    fullscreenActive = Boolean(document.fullscreenElement);

    cameraBlocked = !(consentAccepted && isCameraHealthy());
    screenBlocked = supportsScreenShare() && !isScreenHealthy();
    attach();
    updateExamBlockState();
    attachPreviewToHud();

    if (!cameraBlocked && !screenBlocked) {
      await initServerSession(snap);
    }

    clearInterval(hbTimer);
    hbTimer = setInterval(sendHeartbeat, 4000);
    clearInterval(camWatchTimer);
    camWatchTimer = setInterval(checkMediaHealthTick, 1500);
    mountStudentBar();
  }

  async function initServerSession(snap) {
    const mime = pickRecorderMime();
    const res = await proctorPost('start', {
      ...snap,
      consentAccepted: true,
      consentVersion: CONSENT_VERSION,
      cameraActive: isCameraHealthy(),
      recordingActive: typeof global.MediaRecorder === 'function',
      recordingMimeType: mime ? mime.split(';')[0] : 'video/webm',
      screenShareActive: isScreenHealthy() && supportsScreenShare(),
      screenSurface: screenSurface || (supportsScreenShare() ? 'monitor' : 'mobile'),
      fullscreenActive,
      deviceType: isTouch ? 'mobile' : 'desktop',
      viewport: { w: window.innerWidth, h: window.innerHeight },
      screenSize: { w: window.screen.availWidth, h: window.screen.availHeight }
    });
    if (res && res.recordingId) {
      recordingId = res.recordingId;
      startMediaRecording();
    }
    clearInterval(camFrameTimer);
    captureCameraFrame();
    camFrameTimer = setInterval(captureCameraFrame, 650);

    if (supportsScreenShare() && screenVideoEl) {
      clearInterval(screenFrameTimer);
      captureScreenFrame();
      screenFrameTimer = setInterval(captureScreenFrame, 900);
    }
    attachPreviewToHud();
    mountStudentBar();
  }

  function stop(status) {
    const wasActive = active;
    active = false;
    detach();
    clearInterval(hbTimer); hbTimer = null;
    clearInterval(camWatchTimer); camWatchTimer = null;
    clearTimeout(ansDebounce);
    clearTimeout(screenPickerTimer);
    screenPickerOpen = false;

    stopMediaRecorderOnly();
    const pendingChunks = chunkQueue;
    stopCameraStreamsOnly();
    stopScreenShare();
    recordingId = '';
    locked = false;
    cameraBlocked = false;
    screenBlocked = false;
    lockReason = '';
    teacherWarning = '';
    removeOverlays();
    removeLiveHud();

    if (wasActive) {
      pendingChunks.finally(() => {
        proctorPost('finish', { status: status || 'finished' });
      });
    }
  }

  function resetOnLogout() {
    stop('aborted');
    consentAccepted = false;
    cameraErrorMsg = '';
    screenErrorMsg = '';
    lobbyListener = null;
    currentLobbyRoomId = '';
    document.getElementById('prConsentBg')?.remove();
  }

  function handleCommand(cmd) {
    if (!active) return;
    if (cmd.command === 'warn') {
      teacherWarning = cmd.message || L('Соблюдайте правила экзамена!', 'Please follow the exam rules!', 'Емтихан ережелерін сақтаңыз!');
      if (typeof global.toast === 'function') global.toast(L('Преподаватель: ', 'Teacher: ', 'Оқытушы: ') + teacherWarning);
      mountStudentBar();
    } else if (cmd.command === 'lock') {
      locked = true;
      lockReason = cmd.message || L('Экзамен заблокирован преподавателем.', 'Exam locked by teacher.', 'Емтиханды оқытушы бұғаттады.');
      updateExamBlockState();
    } else if (cmd.command === 'unlock') {
      locked = false;
      lockReason = '';
      updateExamBlockState();
      if (typeof global.toast === 'function') global.toast(L('Экзамен разблокирован', 'Exam unlocked', 'Емтихан ашылды'));
    } else if (cmd.command === 'reset_violations') {
      violationsCount = 0;
      locked = false;
      lockReason = '';
      updateExamBlockState();
      mountStudentBar();
    } else if (cmd.command === 'terminate') {
      if (typeof global.toast === 'function') global.toast(L('Экзамен завершён преподавателем', 'Exam terminated by teacher', 'Емтихан аяқталды'));
      stop('terminated');
      if (typeof global.finish === 'function') global.finish(true);
    }
  }

  function renderMediaGateOverlay() {
    if (!active || locked) return;
    const camOk = isCameraHealthy();
    const scrOk = isScreenHealthy();
    if (camOk && scrOk) { removeOverlays(); return; }

    let div = document.getElementById('prCameraGateOverlay');
    if (!div) {
      div = document.createElement('div');
      div.id = 'prCameraGateOverlay';
      div.className = 'pr-lock-overlay';
      document.body.appendChild(div);
    }
    const needConsent = !consentAccepted;
    const errText = (!camOk && cameraErrorMsg) || (!scrOk && screenErrorMsg) || '';
    div.innerHTML = `
      <div class="pr-lock-card">
        <div class="pr-gate-ico">${!camOk ? '🎥' : '🖥️'}</div>
        <h2 style="margin:0 0 8px;color:var(--low)">${!camOk
          ? L('Включите камеру', 'Enable your camera', 'Камераны қосыңыз')
          : L('Включите весь экран', 'Share entire screen', 'Бүкіл экранды қосыңыз')}</h2>
        <p style="color:var(--tx2);margin:0 0 12px;font-size:13.5px">${L(
          'Без активной камеры и демонстрации всего экрана продолжать экзамен нельзя. Таймер идёт.',
          'You cannot continue without camera and entire-screen sharing. Timer keeps running.',
          'Камера мен бүкіл экрансыз емтиханды жалғастыруға болмайды. Таймер жүріп жатыр.'
        )}</p>
        ${errText ? `<div class="pr-err-box" style="text-align:left;margin-bottom:12px">${E(errText)}</div>` : ''}
        ${needConsent ? `
          <label class="pr-consent-check" style="text-align:left;margin-bottom:12px">
            <input type="checkbox" id="prGateConsentCb">
            <span>${L('Согласен на запись камеры и всего экрана.', 'I consent to camera & screen recording.', 'Камера мен экран жазбасына келісемін.')}</span>
          </label>
        ` : ''}
        <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
          ${!camOk ? `<button type="button" class="btn pr-btn-main" id="prGateCamBtn" ${needConsent ? 'disabled' : ''}>🎥 ${L('Включить камеру', 'Enable camera', 'Камераны қосу')}</button>` : ''}
          ${!scrOk && supportsScreenShare() ? `<button type="button" class="btn pr-btn-main" id="prGateScrBtn" ${needConsent ? 'disabled' : ''}>🖥️ ${L('Выбрать весь экран', 'Select entire screen', 'Бүкіл экранды таңдау')}</button>` : ''}
          <button type="button" class="btn danger" id="prGateFinishBtn">${L('Завершить', 'Finish', 'Аяқтау')}</button>
        </div>
      </div>
    `;

    const cb = div.querySelector('#prGateConsentCb');
    const camBtn = div.querySelector('#prGateCamBtn');
    const scrBtn = div.querySelector('#prGateScrBtn');
    cb?.addEventListener('change', () => {
      if (camBtn) camBtn.disabled = !cb.checked;
      if (scrBtn) scrBtn.disabled = !cb.checked;
    });

    const finalizeRestore = async () => {
      if (isCameraHealthy() && isScreenHealthy()) {
        cameraBlocked = false;
        screenBlocked = false;
        const snap = extractRunSnapshot();
        if (!recordingId && snap) {
          await initServerSession(snap);
        } else {
          startMediaRecording();
          captureCameraFrame();
          captureScreenFrame();
          sendHeartbeat();
        }
        updateExamBlockState();
        attachPreviewToHud();
        mountStudentBar();
      } else {
        renderMediaGateOverlay();
      }
    };

    const ensureConsentIfNeeded = () => {
      if (!needConsent) return true;
      if (!cb || !cb.checked) return false;
      consentAccepted = true;
      const snap = extractRunSnapshot() || {};
      proctorPost('consent', { accepted: true, version: CONSENT_VERSION, screenConsent: supportsScreenShare(), roomId: snap.roomId || '', testId: snap.testId || '' });
      return true;
    };

    camBtn?.addEventListener('click', async () => {
      if (!ensureConsentIfNeeded()) return;
      camBtn.disabled = true;
      await enableCamera();
      await finalizeRestore();
    });

    scrBtn?.addEventListener('click', async () => {
      if (!ensureConsentIfNeeded()) return;
      scrBtn.disabled = true;
      await requestScreenShare({ fromConsentModal: true });
      await finalizeRestore();
    });
    div.querySelector('#prGateFinishBtn')?.addEventListener('click', () => {
      stop('finished');
      if (typeof global.finish === 'function') global.finish(true);
    });
  }

  function renderLockOverlay() {
    if (!locked) return;
    let div = document.getElementById('prLockOverlay');
    if (!div) {
      div = document.createElement('div');
      div.id = 'prLockOverlay';
      div.className = 'pr-lock-overlay';
      document.body.appendChild(div);
    }
    div.innerHTML = `
      <div class="pr-lock-card">
        <h2 style="margin:0 0 8px;color:var(--low)">${L('Экзамен заблокирован', 'Exam locked', 'Емтихан бұғатталды')}</h2>
        <p style="color:var(--tx2);margin:0 0 14px">${E(lockReason)}</p>
        <button type="button" class="btn danger" id="prForceFinishBtn">${L('Завершить попытку', 'Finish attempt', 'Аяқтау')}</button>
      </div>
    `;
    div.querySelector('#prForceFinishBtn')?.addEventListener('click', () => {
      stop('finished');
      if (typeof global.finish === 'function') global.finish(true);
    });
  }

  function mountStudentBar() {
    if (!active || !global.S || global.S.view !== 'run') return;
    const appEl = document.getElementById('app');
    if (!appEl) return;

    const camOk = isCameraHealthy();
    const scrOk = isScreenHealthy();
    let strip = document.getElementById('prStudentStrip');
    if (!strip) {
      strip = document.createElement('div');
      strip.id = 'prStudentStrip';
      appEl.prepend(strip);
    }

    // Минималистичная полоса для студента: только самое важное
    strip.innerHTML = `
      <div class="pr-student-strip">
        <div class="chips">
          <span class="chip ${camOk ? 'ac' : 'low'}">● ${camOk ? L('Камера', 'Camera', 'Камера') : L('Камера выкл.', 'Camera off', 'Камера өш.')}</span>
          ${supportsScreenShare() ? `<span class="chip ${scrOk ? 'ac' : 'low'}">● ${scrOk ? L('Весь экран', 'Entire screen', 'Бүкіл экран') : L('Экран выкл.', 'Screen off', 'Экран өш.')}</span>` : ''}
          ${violationsCount > 0 ? `<span class="chip low">${L('Нарушения', 'Violations', 'Бұзушылық')}: ${violationsCount}</span>` : ''}
        </div>
        ${!fullscreenActive ? `<button type="button" class="btn sec sm" id="prFsBtn">${L('На весь экран', 'Fullscreen', 'Толық экран')}</button>` : ''}
      </div>
      ${teacherWarning ? `
        <div class="note" style="border-color:var(--mid);background:var(--mid-d);margin-bottom:12px;display:flex;align-items:center;justify-content:space-between;gap:10px">
          <span><b>${L('Преподаватель:', 'Teacher:', 'Оқытушы:')}</b> ${E(teacherWarning)}</span>
          <button type="button" class="btn sec sm" id="prDismissWarn">${L('Ок', 'OK', 'Жарайды')}</button>
        </div>
      ` : ''}
    `;

    strip.querySelector('#prFsBtn')?.addEventListener('click', () => requestFullscreen());
    strip.querySelector('#prDismissWarn')?.addEventListener('click', () => {
      teacherWarning = '';
      mountStudentBar();
    });

    // Скрытый режим отладки датчиков только по явному ?proctor_debug=1
    if (String(location.search || '').includes('proctor_debug=1') && !document.getElementById('prSimBox')) {
      const sim = document.createElement('details');
      sim.id = 'prSimBox';
      sim.className = 'pr-sim-box';
      sim.innerHTML = `
        <summary>Отладка датчиков</summary>
        <div class="pr-sim-btns">
          <button type="button" class="btn sec sm" data-prsim="tab_leave">Уход</button>
          <button type="button" class="btn sec sm" data-prsim="split_screen">Split-Screen</button>
        </div>
      `;
      appEl.appendChild(sim);
      sim.querySelectorAll('[data-prsim]').forEach(btn => {
        btn.addEventListener('click', () => report(btn.dataset.prsim, 'Отладочный сигнал', true));
      });
    }

    attachPreviewToHud();
    updateExamBlockState();
  }

  global.KUProctorGuard = {
    ensureReady,
    onLobbyUpdate,
    start,
    stop,
    resetOnLogout,
    syncAnswers,
    handleCommand,
    mountStudentBar,
    requestScreenShare,
    isActive: () => active,
    isBlocked,
    isCameraHealthy,
    isScreenHealthy
  };
})(window);
