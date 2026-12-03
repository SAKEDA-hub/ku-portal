'use strict';
// Панель преподавателя «Контроль»:
// - приватный зал ожидания: список студентов до старта, PIN-код, отдельный допуск опоздавших
// - живые камеры, весь экран и ответы без мерцания и задержек
// - умные группируемые уведомления с крупными кнопками
// - помощник проверки работ на экране vGrade (навигация по студентам, запись камеры, быстрые %)

(function (global) {
  const SAFE_IMG_RE = /^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/=]+$/;

  let es = null;
  let connectedToken = '';
  let liveStudents = [];
  let violations = [];
  let recordings = [];
  let annulled = [];
  let gates = {}; // roomId -> Gate
  let activeAlerts = [];
  let unreadCount = 0;
  let watchingId = null;
  let roomFilter = '';
  let renderTimer = null;

  const E = (s) => (typeof global.esc === 'function' ? global.esc(s) : String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const L = (ru, en, kk) => (typeof global.L === 'function' ? global.L(ru, en, kk) : ru);
  const T = (ts) => ts ? new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
  const DT = (ts) => ts ? new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
  const safeImg = (s) => (typeof s === 'string' && SAFE_IMG_RE.test(s) ? s : '');
  const cssEsc = (s) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&'));
  const fmtBytes = (b) => {
    const n = Number(b) || 0;
    if (n < 1024) return n + ' Б';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' КБ';
    return (n / (1024 * 1024)).toFixed(2) + ' МБ';
  };
  const fmtDur = (start, end) => {
    const ms = Math.max(0, (end || Date.now()) - (start || Date.now()));
    const sec = Math.floor(ms / 1000);
    return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  };

  function upsertStudent(rec) {
    if (!rec || !rec.studentId) return;
    const idx = liveStudents.findIndex(x => x.studentId === rec.studentId);
    if (idx >= 0) {
      // Сохраняем уже полученные кадры, если пришёл лёгкий heartbeat без base64
      const prev = liveStudents[idx];
      liveStudents[idx] = {
        ...prev,
        ...rec,
        screenFrame: rec.screenFrame !== undefined ? rec.screenFrame : prev.screenFrame,
        cameraFrame: rec.cameraFrame !== undefined ? rec.cameraFrame : prev.cameraFrame
      };
    } else {
      liveStudents.unshift(rec);
    }
  }

  function upsertRecording(rec) {
    if (!rec || !rec.id) return;
    const idx = recordings.findIndex(x => x.id === rec.id);
    if (idx >= 0) recordings[idx] = { ...recordings[idx], ...rec };
    else recordings.unshift(rec);
    if (recordings.length > 60) recordings.length = 60;
  }

  function scheduleRefresh() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      refreshIfVisible();
    }, 180);
  }

  function pushAlert(item) {
    // Группируем повторные одинаковые уведомления от одного студента, чтобы не спамить экран
    const existing = activeAlerts.find(a => a.kind === item.kind && a.studentId === item.studentId && a.type === item.type && a.roomId === item.roomId);
    if (existing) {
      existing.count = (existing.count || 1) + 1;
      existing.timestamp = item.timestamp;
      existing.details = item.details || existing.details;
      activeAlerts = [existing, ...activeAlerts.filter(a => a !== existing)];
    } else {
      activeAlerts.unshift({ ...item, count: 1 });
      if (activeAlerts.length > 4) activeAlerts.length = 4;
    }
    renderAlertDock();
  }

  function ensureAlertDock() {
    let dock = document.getElementById('proctorAlertDock');
    if (!dock) {
      dock = document.createElement('div');
      dock.id = 'proctorAlertDock';
      dock.setAttribute('aria-live', 'assertive');
      document.body.appendChild(dock);
    }
    return dock;
  }

  function renderAlertDock() {
    const dock = ensureAlertDock();
    if (!global.ME || global.ME.role !== 'teacher' || !activeAlerts.length) {
      dock.innerHTML = '';
      return;
    }
    dock.innerHTML = `
      ${activeAlerts.length > 1 ? `
        <div class="pr-alert-top">
          <span>${L('Уведомления', 'Alerts', 'Хабарламалар')}: ${activeAlerts.length}</span>
          <button type="button" class="btn sec sm" id="prDismissAllAlerts">${L('Скрыть все', 'Dismiss all', 'Барлығын жасыру')}</button>
        </div>
      ` : ''}
      ${activeAlerts.map(a => {
        const isLate = a.kind === 'late';
        const cls = isLate ? 'late' : (a.severity === 'warning' ? 'warn' : '');
        return `
          <div class="pr-alert ${cls}">
            <div class="pr-alert-h">
              <span>${isLate
                ? '🕒 ' + L('Опоздавший просит допуск', 'Late student requesting access', 'Кешіккен студент рұқсат сұрайды')
                : a.severity === 'critical'
                  ? '🚨 ' + L('Нарушение на экзамене', 'Exam violation', 'Емтихан бұзушылығы')
                  : '⚠️ ' + L('Предупреждение', 'Warning', 'Ескерту')
              }${a.count > 1 ? ` <span class="pr-alert-cnt">×${a.count}</span>` : ''}</span>
              <span class="num" style="color:var(--tx3);font-weight:600">${T(a.timestamp)}</span>
            </div>
            <div class="pr-alert-who">${E(a.studentName)}${a.group ? ' · ' + E(a.group) : ''}</div>
            <div class="pr-alert-desc"><b>${E(a.label)}</b>${a.details ? ' — ' + E(a.details) : ''}</div>
            <div class="pr-alert-acts">
              ${isLate ? `
                <button type="button" class="btn pr-btn-alert" data-pr-late-approve="${E(a.roomId)}" data-sid="${E(a.studentId)}" data-aid="${E(a.id)}">${L('Допустить', 'Admit', 'Рұқсат беру')}</button>
                <button type="button" class="btn sec pr-btn-alert" data-pr-open-room-lobby="${E(a.roomId)}">${L('К списку', 'Open list', 'Тізімге')}</button>
              ` : `
                <button type="button" class="btn pr-btn-alert" data-pr-watch="${E(a.studentId)}">${L('Открыть студента', 'Inspect student', 'Студентті ашу')}</button>
              `}
              <button type="button" class="btn sec pr-btn-alert" data-pr-dismiss="${E(a.id)}">${L('Скрыть', 'Hide', 'Жасыру')}</button>
            </div>
          </div>
        `;
      }).join('')}
    `;

    dock.querySelector('#prDismissAllAlerts')?.addEventListener('click', () => {
      activeAlerts = [];
      renderAlertDock();
    });
    dock.querySelectorAll('[data-pr-dismiss]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeAlerts = activeAlerts.filter(x => x.id !== btn.dataset.prDismiss);
        renderAlertDock();
      });
    });
    dock.querySelectorAll('[data-pr-watch]').forEach(btn => {
      btn.addEventListener('click', () => {
        const sid = btn.dataset.prWatch;
        if (global.S && global.S.view !== 'proctor' && typeof global.go === 'function') global.go('proctor');
        openMonitorModal(sid);
      });
    });
    dock.querySelectorAll('[data-pr-late-approve]').forEach(btn => {
      btn.addEventListener('click', async () => {
        await manageLobby(btn.dataset.prLateApprove, 'approve', { studentId: btn.dataset.sid });
        activeAlerts = activeAlerts.filter(x => x.id !== btn.dataset.aid);
        renderAlertDock();
      });
    });
    dock.querySelectorAll('[data-pr-open-room-lobby]').forEach(btn => {
      btn.addEventListener('click', () => {
        roomFilter = btn.dataset.prOpenRoomLobby;
        if (typeof global.go === 'function') global.go('proctor', { room: roomFilter });
      });
    });
  }

  function totalWaitingCount() {
    let n = 0;
    for (const g of Object.values(gates)) {
      if (Array.isArray(g.entries)) n += g.entries.filter(e => e.status === 'waiting').length;
    }
    return n;
  }

  function updateNavBadge() {
    const btn = document.querySelector('#nav button[data-v="proctor"]');
    if (!btn) return;
    let badge = btn.querySelector('.pr-nav-badge');
    const activeCount = liveStudents.filter(s => s.status === 'active' || s.status === 'locked').length;
    const waitCount = totalWaitingCount();
    const count = unreadCount > 0 ? unreadCount : (waitCount + activeCount);
    if (!count) {
      if (badge) badge.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'pr-nav-badge';
      btn.appendChild(badge);
    }
    badge.textContent = String(count);
    badge.classList.toggle('danger', unreadCount > 0);
  }

  function resetState() {
    if (es) { es.close(); es = null; }
    connectedToken = '';
    liveStudents = [];
    violations = [];
    recordings = [];
    annulled = [];
    gates = {};
    activeAlerts = [];
    unreadCount = 0;
    roomFilter = '';
    clearTimeout(renderTimer);
    renderTimer = null;
    closeMonitorModal();
    closeVideoModal();
    renderAlertDock();
    updateNavBadge();
  }

  function connectStream() {
    if (!global.ME || !global.SYNC || !global.SYNC.token) {
      if (connectedToken || liveStudents.length || violations.length) resetState();
      return;
    }
    if (es && connectedToken === global.SYNC.token) return;
    if (es) es.close();
    if (connectedToken && connectedToken !== global.SYNC.token) {
      liveStudents = [];
      violations = [];
      recordings = [];
      annulled = [];
      gates = {};
      activeAlerts = [];
      unreadCount = 0;
      closeMonitorModal();
      closeVideoModal();
    }
    connectedToken = global.SYNC.token;
    es = new EventSource('api/proctor/events?token=' + encodeURIComponent(connectedToken));

    es.addEventListener('connected', ev => {
      try {
        const data = JSON.parse(ev.data);
        if (Array.isArray(data.liveStudents)) liveStudents = data.liveStudents;
        if (Array.isArray(data.violations)) violations = data.violations;
        if (Array.isArray(data.recordings)) recordings = data.recordings;
        if (Array.isArray(data.annulled)) annulled = data.annulled;
        if (data.gates && typeof data.gates === 'object') gates = data.gates;
        updateNavBadge();
        refreshIfVisible();
      } catch {}
    });

    es.addEventListener('session_expired', ev => {
      try {
        const d = JSON.parse(ev.data);
        if (d && d.roomId) {
          gates[d.roomId] = {
            ...(gates[d.roomId] || { roomId: d.roomId }),
            phase: 'ended',
            endedAt: d.endedAt || Date.now(),
            closedEarly: Boolean(d.closedEarly || d.reason === 'teacher_ended'),
            reason: d.reason || 'session_expired'
          };
          markLocalRoomEnded(d.roomId, d.endedAt, Boolean(d.closedEarly || d.reason === 'teacher_ended'));
          if (global.KUProctorGuard) global.KUProctorGuard.onLobbyUpdate(gates[d.roomId]);
          if (global.ME && global.ME.role === 'student' && typeof global.annulCurrentSession === 'function') {
            global.annulCurrentSession(d.roomId, d.message);
          } else if (global.S && ['proctor', 'session', 'exam', 'room'].includes(global.S.view)) {
            if (typeof global.render === 'function') global.render();
          }
          scheduleRefresh();
        }
      } catch {}
    });

    es.addEventListener('work_annulled', ev => {
      try {
        const entry = JSON.parse(ev.data);
        if (entry && entry.id && !annulled.some(x => x.id === entry.id)) {
          annulled.unshift(entry);
          if (annulled.length > 200) annulled.length = 200;
          scheduleRefresh();
        }
      } catch {}
    });

    es.addEventListener('lobby_update', ev => {
      try {
        const g = JSON.parse(ev.data);
        if (g && g.roomId) gates[g.roomId] = g;
        if (global.KUProctorGuard) global.KUProctorGuard.onLobbyUpdate(g);
        updateNavBadge();
        scheduleRefresh();
      } catch {}
    });

    es.addEventListener('late_arrival', ev => {
      try {
        const d = JSON.parse(ev.data);
        if (global.ME && global.ME.role === 'teacher') {
          if (!global.S || global.S.view !== 'proctor') unreadCount += 1;
          if (global.KUProctorSound) global.KUProctorSound.playWarning();
          pushAlert({
            id: d.id,
            kind: 'late',
            type: 'late_arrival',
            roomId: d.roomId,
            studentId: d.studentId,
            studentName: d.studentName,
            group: d.group,
            label: d.roomTitle || L('Сессия', 'Session', 'Сессия'),
            details: L('Подключился после начала — требуется отдельное разрешение', 'Joined after start — individual approval required', 'Басталғаннан кейін қосылды — жеке рұқсат қажет'),
            timestamp: d.timestamp
          });
          updateNavBadge();
          scheduleRefresh();
        }
      } catch {}
    });

    es.addEventListener('student_update', ev => {
      try {
        const rec = JSON.parse(ev.data);
        const prev = liveStudents.find(x => x.studentId === rec.studentId);
        upsertStudent(rec);
        updateNavBadge();
        const structural = !prev ||
          prev.status !== rec.status ||
          prev.online !== rec.online ||
          prev.cameraActive !== rec.cameraActive ||
          prev.recordingActive !== rec.recordingActive ||
          prev.screenShareActive !== rec.screenShareActive ||
          prev.fullscreenActive !== rec.fullscreenActive ||
          prev.violationsCount !== rec.violationsCount ||
          prev.answeredCount !== rec.answeredCount;
        if (structural) scheduleRefresh();
      } catch {}
    });

    es.addEventListener('screen_frame', ev => {
      try {
        const data = JSON.parse(ev.data);
        const src = safeImg(data.screenFrame);
        if (!src) return;
        upsertStudent({ ...data, screenFrame: src });
        const sel = cssEsc(data.studentId);
        const imgs = document.querySelectorAll(`img[data-pr-screen="${sel}"]`);
        if (imgs.length) {
          imgs.forEach(img => { img.src = src; });
          document.querySelectorAll(`[data-pr-ts="${sel}"]`).forEach(el => { el.textContent = T(data.screenUpdatedAt); });
        } else {
          scheduleRefresh();
        }
      } catch {}
    });

    es.addEventListener('camera_frame', ev => {
      try {
        const data = JSON.parse(ev.data);
        const src = safeImg(data.cameraFrame);
        if (!src) return;
        upsertStudent({ ...data, cameraFrame: src });
        const sel = cssEsc(data.studentId);
        const imgs = document.querySelectorAll(`img[data-pr-cam="${sel}"]`);
        if (imgs.length) {
          imgs.forEach(img => { img.src = src; });
          document.querySelectorAll(`[data-pr-cam-ts="${sel}"]`).forEach(el => { el.textContent = T(data.cameraUpdatedAt); });
        } else {
          scheduleRefresh();
        }
      } catch {}
    });

    es.addEventListener('recording_update', ev => {
      try {
        const rec = JSON.parse(ev.data);
        upsertRecording(rec);
        const st = liveStudents.find(x => x.recordingId === rec.id);
        if (st) { st.recordingBytes = rec.bytes; st.recordingChunks = rec.chunks; }
        const sizeEl = document.querySelector(`[data-pr-rec-size="${cssEsc(rec.id)}"]`);
        if (sizeEl) sizeEl.textContent = fmtBytes(rec.bytes);
        else scheduleRefresh();
      } catch {}
    });

    es.addEventListener('answers_update', ev => {
      try {
        const data = JSON.parse(ev.data);
        upsertStudent(data);
        if (watchingId === data.studentId) renderMonitorModalBody(watchingId);
        if (global.S && global.S.view === 'proctor') scheduleRefresh();
      } catch {}
    });

    es.addEventListener('violation', ev => {
      try {
        const { violation, student } = JSON.parse(ev.data);
        if (violation) {
          violations.unshift(violation);
          if (violations.length > 300) violations.length = 300;
        }
        if (student) upsertStudent(student);
        if (global.ME && global.ME.role === 'teacher' && violation) {
          if (!global.S || global.S.view !== 'proctor') unreadCount += 1;
          if (global.KUProctorSound) global.KUProctorSound.playFor(violation.severity);
          pushAlert({ ...violation, kind: 'violation' });
          updateNavBadge();
          scheduleRefresh();
        }
      } catch {}
    });

    es.addEventListener('violations_cleared', ev => {
      try {
        const data = JSON.parse(ev.data);
        if (data.studentId) {
          violations = violations.filter(v => v.studentId !== data.studentId);
          activeAlerts = activeAlerts.filter(a => a.studentId !== data.studentId);
        } else {
          violations = [];
          activeAlerts = [];
        }
        renderAlertDock();
        scheduleRefresh();
      } catch {}
    });

    es.addEventListener('teacher_command', ev => {
      try {
        const cmd = JSON.parse(ev.data);
        if (global.KUProctorGuard) global.KUProctorGuard.handleCommand(cmd);
      } catch {}
    });
  }

  function refreshIfVisible() {
    if (global.S && global.S.view === 'proctor') mountProctorView();
    if (global.S && global.S.view === 'session' && global.KUSession) global.KUSession.mount();
    if (global.S && global.S.view === 'grade') mountGradeHelper();
    if (watchingId) renderMonitorModalBody(watchingId);
  }

  async function proctorPost(route, body) {
    const res = await fetch('api/proctor/' + route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (global.SYNC ? global.SYNC.token : '')
      },
      cache: 'no-store',
      body: JSON.stringify(body || {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || L('Ошибка сервера', 'Server error', 'Сервер қатесі'));
    return data;
  }

  function markLocalRoomEnded(roomId, endedAt, closedEarly) {
    if (!roomId || !global.D || !Array.isArray(global.D.rooms)) return;
    const r = global.D.rooms.find(x => x.id === roomId);
    if (!r) return;
    const now = Date.now();
    r.open = false;
    r.endAt = Math.min(Number.isFinite(r.endAt) ? r.endAt : now - 1000, now - 1000);
    r.endedAt = endedAt || r.endedAt || now;
    if (closedEarly) r.closedEarly = true;
  }

  function confirmDanger(title, text, okLabel, onYes) {
    if (typeof global.ask === 'function') {
      global.ask(title, text, okLabel, onYes, { danger: true });
    } else if (confirm(title + '\n\n' + text)) {
      onYes();
    }
  }

  async function manageLobby(roomId, action, extra = {}) {
    try {
      const res = await proctorPost('lobby/manage', { roomId, action, ...extra });
      if (res && res.gate) gates[roomId] = res.gate;
      if (action === 'end_session') {
        markLocalRoomEnded(roomId, res && res.endedAt, true);
      }
      if (typeof global.toast === 'function') {
        if (action === 'start_session') global.toast(L('Сессия открыта — допущенные студенты могут работать', 'Session opened for admitted students', 'Сессия ашылды'));
        else if (action === 'approve') global.toast(L('Студент допущен к экзамену', 'Student admitted', 'Студентке рұқсат берілді'));
        else if (action === 'reject') global.toast(L('Допуск отклонён', 'Access denied', 'Рұқсат қабылданбады'));
        else if (action === 'lock_lobby') global.toast(L('Сессия переведена в зал ожидания', 'Session moved to waiting room', 'Күту залы қосылды'));
        else if (action === 'reset_lobby') global.toast(L('Список допуска очищен', 'Admission list cleared', 'Тізім тазаланды'));
        else if (action === 'end_session') global.toast(L('Сессия завершена досрочно — скрыта у студентов и сохранена в истории', 'Session ended early — hidden for students and archived in history', 'Сессия мерзімінен бұрын аяқталды — тарихта сақталды'));
      }
      updateNavBadge();
      if (action === 'end_session' && global.S && ['room', 'exam', 'session'].includes(global.S.view) && typeof global.render === 'function') {
        global.render();
      } else {
        refreshIfVisible();
      }
      return res;
    } catch (e) {
      if (typeof global.toast === 'function') global.toast(e.message);
      return null;
    }
  }

  async function sendCommand(studentId, command) {
    let message = '';
    if (command === 'warn') {
      message = prompt(L('Текст предупреждения студенту:', 'Warning message to student:', 'Студентке ескерту:'),
        L('Пожалуйста, вернитесь к экзамену и не переключайте окна.', 'Please return to the exam and stay in this window.', 'Емтиханға оралыңыз.'));
      if (message === null) return;
    } else if (command === 'terminate') {
      if (!confirm(L('Принудительно завершить экзамен этого студента?', 'Force-finish this student’s exam?', 'Емтиханды аяқтау керек пе?'))) return;
    }
    try {
      await proctorPost('command', { studentId, command, message });
      if (typeof global.toast === 'function') global.toast(L('Команда отправлена студенту', 'Command sent', 'Пәрмен жіберілді'));
    } catch (e) {
      if (typeof global.toast === 'function') global.toast(e.message);
    }
  }

  function recordingUrl(recId, track = 'camera') {
    return 'api/proctor/recordings/' + encodeURIComponent(recId) + '?track=' + encodeURIComponent(track) + '&token=' + encodeURIComponent(global.SYNC ? global.SYNC.token : '');
  }

  function snapshotUrl(violId, track = 'cam') {
    return 'api/proctor/snapshots/' + encodeURIComponent(violId) + '?track=' + encodeURIComponent(track) + '&token=' + encodeURIComponent(global.SYNC ? global.SYNC.token : '');
  }

  function fmtFullDateTime(ts) {
    if (!ts) return '—';
    return new Date(ts).toLocaleString('ru-RU', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
  }

  function fmtOffset(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    return `+${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function closeVideoModal() {
    const bg = document.getElementById('prVideoModalBg');
    if (bg) {
      bg.querySelectorAll('video').forEach(vid => {
        try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch {}
      });
      bg.remove();
    }
  }

  function openViolationEvidence(violId) {
    const viol = violations.find(v => v.id === violId);
    if (!viol) return;
    if (viol.recordingId && recordings.some(r => r.id === viol.recordingId)) {
      openVideoModal(viol.recordingId, violId);
      return;
    }
    closeVideoModal();
    const bg = document.createElement('div');
    bg.id = 'prVideoModalBg';
    bg.className = 'pr-modal-bg';
    bg.innerHTML = `
      <div class="pr-modal pr-video-modal" role="dialog" aria-modal="true">
        <div class="pr-modal-h">
          <div>
            <h2>${E(viol.label)}</h2>
            <div class="pr-consent-sub">${E(viol.studentName)}${viol.group ? ' (' + E(viol.group) + ')' : ''} · ${L('Снято', 'Captured', 'Түсірілген уақыты')}: <b>${fmtFullDateTime(viol.timestamp)}</b></div>
          </div>
          <button type="button" class="btn sec" id="prVidClose">${L('Закрыть', 'Close', 'Жабу')}</button>
        </div>
        ${viol.details ? `<div class="note" style="margin-bottom:12px">${E(viol.details)}</div>` : ''}
        <div class="pr-dual-videos">
          <div class="pr-vid-pane">
            <div class="pr-vid-head"><span>🎥 ${L('Камера в момент нарушения', 'Camera at violation', 'Бұзушылық сәтіндегі камера')}</span><span class="num">${T(viol.timestamp)}</span></div>
            ${viol.hasCamSnap
              ? `<img class="pr-ev-img" src="${E(snapshotUrl(viol.id, 'cam'))}" alt="Камера">`
              : `<div class="pr-ev-empty">${L('Снимок камеры отсутствует', 'No camera snapshot', 'Камера суреті жоқ')}</div>`}
          </div>
          <div class="pr-vid-pane">
            <div class="pr-vid-head"><span>🖥️ ${L('Демонстрация экрана', 'Screen share', 'Экран көрсетілімі')}</span><span class="num">${T(viol.timestamp)}</span></div>
            ${viol.hasScreenSnap
              ? `<img class="pr-ev-img" src="${E(snapshotUrl(viol.id, 'screen'))}" alt="Экран">`
              : `<div class="pr-ev-empty">${L('Снимок экрана отсутствует', 'No screen snapshot', 'Экран суреті жоқ')}</div>`}
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(bg);
    bg.querySelector('#prVidClose')?.addEventListener('click', closeVideoModal);
    bg.addEventListener('click', e => { if (e.target === bg) closeVideoModal(); });
  }

  function openVideoModal(recId, focusViolId = '') {
    closeVideoModal();
    const rec = recordings.find(r => r.id === recId);
    if (!rec) {
      if (typeof global.toast === 'function') global.toast(L('Запись не найдена', 'Recording not found', 'Жазба табылмады'));
      return;
    }
    const camUrl = recordingUrl(rec.id, 'camera');
    const scrUrl = recordingUrl(rec.id, 'screen');
    const hasCamVideo = (rec.bytes || 0) > 0;
    const hasScrVideo = (rec.screenBytes || 0) > 0;
    const recViols = violations
      .filter(v => v.recordingId === rec.id || (v.studentId === rec.studentId && v.roomId === rec.roomId && v.timestamp >= (rec.startedAt - 2000) && (!rec.endedAt || v.timestamp <= rec.endedAt + 5000)))
      .slice()
      .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const focusViol = focusViolId ? recViols.find(v => v.id === focusViolId) : null;
    const fallbackScrSnap = focusViol && focusViol.hasScreenSnap
      ? snapshotUrl(focusViol.id, 'screen')
      : (recViols.find(v => v.hasScreenSnap) ? snapshotUrl(recViols.find(v => v.hasScreenSnap).id, 'screen') : '');

    const bg = document.createElement('div');
    bg.id = 'prVideoModalBg';
    bg.className = 'pr-modal-bg';
    bg.innerHTML = `
      <div class="pr-modal pr-video-modal" role="dialog" aria-modal="true">
        <div class="pr-modal-h">
          <div>
            <h2>${E(rec.studentName)}${rec.group ? ' (' + E(rec.group) + ')' : ''}</h2>
            <div class="pr-consent-sub">${E(rec.examTitle || 'Онлайн-экзамен')} · ${L('Снято', 'Recorded', 'Түсірілген')}: <b>${fmtFullDateTime(rec.startedAt)}</b>${rec.endedAt ? ' — ' + T(rec.endedAt) : ''}</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            ${hasCamVideo ? `<a class="btn sec" href="${E(camUrl)}" download="${E(rec.id)}-camera.webm">⬇ ${L('Камера', 'Camera', 'Камера')}</a>` : ''}
            ${hasScrVideo ? `<a class="btn sec" href="${E(scrUrl)}" download="${E(rec.id)}-screen.webm">⬇ ${L('Экран', 'Screen', 'Экран')}</a>` : ''}
            <button type="button" class="btn sec" id="prVidClose">${L('Закрыть', 'Close', 'Жабу')}</button>
          </div>
        </div>

        <div class="chips" style="margin-bottom:12px">
          <span class="chip ac">📅 ${L('Дата съёмки', 'Date', 'Күні')}: ${fmtFullDateTime(rec.startedAt)}</span>
          <span class="chip">⏱ ${L('Длительность', 'Duration', 'Ұзақтығы')}: ${fmtDur(rec.startedAt, rec.endedAt || rec.updatedAt)}</span>
          <span class="chip ac">✓ ${L('Согласие', 'Consent', 'Келісім')}: ${T(rec.consentAt)}</span>
          <span class="chip ${recViols.length ? 'low' : 'ac'}">🛡️ ${L('Нарушений', 'Violations', 'Бұзушылық')}: ${recViols.length}</span>
        </div>

        <div class="pr-dual-videos">
          <div class="pr-vid-pane">
            <div class="pr-vid-head">
              <span>🎥 ${L('Запись с камеры', 'Camera recording', 'Камера жазбасы')}</span>
              <span class="num">${fmtBytes(rec.bytes)}</span>
            </div>
            ${hasCamVideo
              ? `<video id="prCamPlayer" class="pr-rec-player" controls playsinline src="${E(camUrl)}"></video>`
              : `<div class="pr-ev-empty">${L('Видеозапись камеры ещё загружается…', 'Camera video is loading…', 'Камера жазбасы жүктелуде…')}</div>`}
          </div>

          <div class="pr-vid-pane">
            <div class="pr-vid-head">
              <span>🖥️ ${L('Демонстрация экрана', 'Screen recording', 'Экран жазбасы')}</span>
              <span class="num">${hasScrVideo ? fmtBytes(rec.screenBytes) : (fallbackScrSnap ? L('Снимок нарушения', 'Violation snapshot', 'Бұзушылық суреті') : '—')}</span>
            </div>
            ${hasScrVideo
              ? `<video id="prScrPlayer" class="pr-rec-player" controls muted playsinline src="${E(scrUrl)}"></video>`
              : fallbackScrSnap
                ? `<img id="prScrSnapPreview" class="pr-ev-img" src="${E(fallbackScrSnap)}" alt="Экран">`
                : `<div class="pr-ev-empty">${L('Видео экрана ещё поступает или устройство без захвата экрана', 'Screen video arriving or mobile session', 'Экран жазбасы жоқ')}</div>`}
          </div>
        </div>

        ${hasCamVideo && hasScrVideo ? `
          <div class="pr-sync-bar">
            <button type="button" class="btn pr-btn-main" id="prSyncPlayBtn">▶ ${L('Воспроизвести синхронно', 'Play both in sync', 'Екеуін бірге қосу')}</button>
            <button type="button" class="btn sec" id="prSyncPauseBtn">⏸ ${L('Пауза', 'Pause', 'Кідірту')}</button>
            <span style="font-size:12.5px;color:var(--tx3)">${L('Перемотка камеры автоматически синхронизирует демку экрана', 'Seeking camera syncs the screen recording automatically', 'Камераны жылжыту экранды автоматты сәйкестендіреді')}</span>
          </div>
        ` : ''}

        <div class="pr-viol-timeline">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <b style="font-size:14.5px">${L('Нарушения и моменты на записи', 'Violations & timeline markers', 'Бұзушылықтар және жазба сәттері')} (${recViols.length})</b>
          </div>
          ${recViols.length ? recViols.map(v => {
            const off = Number.isFinite(v.offsetSec) ? v.offsetSec : Math.max(0, Math.floor(((v.timestamp || rec.startedAt) - rec.startedAt) / 1000));
            const isFocus = focusViolId && v.id === focusViolId;
            return `
              <div class="pr-vt-card ${v.severity === 'critical' ? 'critical' : ''} ${isFocus ? 'focus' : ''}" data-vt-id="${E(v.id)}">
                <div class="pr-vt-top">
                  <div>
                    <b>${E(v.label)}</b>
                    <div class="pr-vt-meta">📅 ${fmtFullDateTime(v.timestamp)} · <span class="chip num">${fmtOffset(off)}</span>${v.details ? ' · ' + E(v.details) : ''}</div>
                  </div>
                  ${hasCamVideo ? `<button type="button" class="btn sec" data-pr-seek="${off}" data-vid="${E(v.id)}">▶ ${L('К моменту', 'Jump to', 'Сәтке өту')} (${fmtOffset(off)})</button>` : ''}
                </div>
                ${(v.hasCamSnap || v.hasScreenSnap) ? `
                  <div class="pr-vt-snaps">
                    ${v.hasCamSnap ? `<figure><img src="${E(snapshotUrl(v.id, 'cam'))}" alt="Камера"><figcaption>🎥 ${L('Камера', 'Camera', 'Камера')} · ${T(v.timestamp)}</figcaption></figure>` : ''}
                    ${v.hasScreenSnap ? `<figure><img src="${E(snapshotUrl(v.id, 'screen'))}" alt="Экран"><figcaption>🖥️ ${L('Экран', 'Screen', 'Экран')} · ${T(v.timestamp)}</figcaption></figure>` : ''}
                  </div>
                ` : ''}
              </div>
            `;
          }).join('') : `<div style="font-size:13px;color:var(--tx3)">${L('Нарушений во время этой записи не зафиксировано.', 'No violations recorded during this session.', 'Бұл жазба кезінде бұзушылықтар тіркелмеді.')}</div>`}
        </div>
      </div>
    `;
    document.body.appendChild(bg);
    bg.querySelector('#prVidClose')?.addEventListener('click', closeVideoModal);
    bg.addEventListener('click', e => { if (e.target === bg) closeVideoModal(); });

    const camVid = bg.querySelector('#prCamPlayer');
    const scrVid = bg.querySelector('#prScrPlayer');
    let syncing = false;
    const syncBothTo = (sec, autoplay = true) => {
      const target = Math.max(0, Number(sec) || 0);
      syncing = true;
      if (camVid) {
        try { camVid.currentTime = target; if (autoplay) camVid.play().catch(() => {}); } catch {}
      }
      if (scrVid) {
        try { scrVid.currentTime = target; if (autoplay) scrVid.play().catch(() => {}); } catch {}
      }
      setTimeout(() => { syncing = false; }, 250);
    };

    if (camVid && scrVid) {
      camVid.addEventListener('play', () => { if (!syncing) scrVid.play().catch(() => {}); });
      camVid.addEventListener('pause', () => { if (!syncing) scrVid.pause(); });
      camVid.addEventListener('seeked', () => {
        if (!syncing && Math.abs((scrVid.currentTime || 0) - camVid.currentTime) > 0.6) {
          syncing = true;
          try { scrVid.currentTime = camVid.currentTime; } catch {}
          setTimeout(() => { syncing = false; }, 200);
        }
      });
      bg.querySelector('#prSyncPlayBtn')?.addEventListener('click', () => {
        camVid.play().catch(() => {});
        scrVid.play().catch(() => {});
      });
      bg.querySelector('#prSyncPauseBtn')?.addEventListener('click', () => {
        camVid.pause();
        scrVid.pause();
      });
    }

    bg.querySelectorAll('[data-pr-seek]').forEach(btn => {
      btn.addEventListener('click', () => {
        const sec = Math.max(0, Number(btn.dataset.prSeek) - 3);
        syncBothTo(sec, true);
        const snapImg = bg.querySelector('#prScrSnapPreview');
        const vObj = recViols.find(x => x.id === btn.dataset.vid);
        if (snapImg && vObj && vObj.hasScreenSnap) snapImg.src = snapshotUrl(vObj.id, 'screen');
      });
    });

    if (focusViol && hasCamVideo) {
      const targetSec = Math.max(0, (Number(focusViol.offsetSec) || 0) - 3);
      camVid?.addEventListener('loadedmetadata', () => syncBothTo(targetSec, false), { once: true });
      bg.querySelector(`[data-vt-id="${cssEsc(focusViol.id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function vProctor() {
    unreadCount = 0;
    if (global.S && global.S.params && global.S.params.room) {
      roomFilter = String(global.S.params.room);
    }
    return `<div id="prProctorRoot"></div>`;
  }

  function renderLobbySection(rooms) {
    if (!rooms.length) return '';
    const selectedRoom = rooms.find(r => r.id === roomFilter) || rooms[0];
    const gate = gates[selectedRoom.id] || { roomId: selectedRoom.id, phase: 'lobby', entries: [] };
    const isEnded = gate.phase === 'ended' || Boolean(selectedRoom.closedEarly) || (Number.isFinite(selectedRoom.endAt) && selectedRoom.endAt <= Date.now());
    const closedEarly = Boolean(selectedRoom.closedEarly || gate.closedEarly);
    const endedTs = selectedRoom.endedAt || gate.endedAt || (Number.isFinite(selectedRoom.endAt) && selectedRoom.endAt <= Date.now() ? selectedRoom.endAt : 0);
    const entries = Array.isArray(gate.entries) ? gate.entries : [];
    const waitingRegular = entries.filter(e => e.status === 'waiting' && !e.late);
    const waitingLate = entries.filter(e => e.status === 'waiting' && e.late);
    const approved = entries.filter(e => e.status === 'approved');
    const submittedCount = (global.D && Array.isArray(global.D.attempts))
      ? new Set(global.D.attempts.filter(a => a.roomId === selectedRoom.id).map(a => a.userId)).size
      : 0;

    return `
      <section class="widget pr-lobby-widget">
        <div class="w-h" style="flex-wrap:wrap;gap:10px">
          <div>
            <h2>${isEnded ? '📁 ' + L('Завершённая сессия (история)', 'Finished session (history)', 'Аяқталған сессия (тарих)') : '🔒 ' + L('Допуск к сессии и зал ожидания', 'Session admission & waiting room', 'Сессияға рұқсат және күту залы')}</h2>
            <div style="font-size:12.5px;color:var(--tx3);margin-top:2px">${isEnded
              ? L('Сессия закрыта и скрыта у студентов. Все сданные работы, оценки, записи и нарушения сохранены в истории.', 'Session is closed and hidden from students. All submitted works, grades, recordings and logs are archived.', 'Сессия жабық және студенттерден жасырылған. Тапсырылған жұмыстар мен жазбалар тарихта сақталған.')
              : L('Студенты попадают в список ожидания и не начнут тест, пока вы не разрешите работу.', 'Students wait in the lobby and cannot start until you admit them.', 'Студенттер күту тізіміне түседі және сіз рұқсат бергенше тестті бастай алмайды.')}</div>
          </div>
          <span class="chip ${isEnded ? 'ac' : gate.phase === 'started' ? 'ac' : 'mid'}">${isEnded
            ? '✓ ' + (closedEarly ? L('Завершена досрочно · в истории', 'Ended early · in history', 'Мерзімінен бұрын аяқталды · тарихта') : L('Завершена · в истории', 'Finished · in history', 'Аяқталды · тарихта'))
            : gate.phase === 'started'
              ? L('Сессия открыта (опоздавшие — по разрешению)', 'Session live (latecomers need approval)', 'Сессия ашық (кешіккендер — рұқсатпен)')
              : L('Зал ожидания (экзамен закрыт до старта)', 'Waiting room (locked until start)', 'Күту залы (басталғанша жабық)')}</span>
        </div>

        ${rooms.length > 1 ? `
          <div class="ses-pills" style="margin-bottom:14px">
            ${rooms.map(r => {
              const rg = gates[r.id];
              const rEnded = Boolean((rg && rg.phase === 'ended') || r.closedEarly || (Number.isFinite(r.endAt) && r.endAt <= Date.now()));
              const wCnt = !rEnded && rg && Array.isArray(rg.entries) ? rg.entries.filter(e => e.status === 'waiting').length : 0;
              return `<button type="button" data-pr-lobby-room="${E(r.id)}" class="${r.id === selectedRoom.id ? 'on' : ''}">${rEnded ? '✓ ' : ''}${E(r.title)}${wCnt ? ` (${wCnt})` : ''}</button>`;
            }).join('')}
          </div>
        ` : ''}

        <div class="pr-lobby-actions-main">
          ${isEnded ? `
            <button type="button" class="btn pr-btn-main" id="prOpenHistoryRoom" data-room="${E(selectedRoom.id)}">📊 ${L('Открыть сданные работы и оценки', 'Open submitted works & grades', 'Тапсырылған жұмыстарды ашу')} (${submittedCount})</button>
          ` : `
            <button type="button" class="btn pr-btn-main" id="prStartSessionBtn" data-room="${E(selectedRoom.id)}">
              ▶ ${gate.phase === 'started'
                ? L(`Допустить всех ожидающих (${waitingRegular.length + waitingLate.length})`, `Admit all waiting (${waitingRegular.length + waitingLate.length})`, `Барлығына рұқсат беру (${waitingRegular.length + waitingLate.length})`)
                : L(`Разрешить работу и открыть сессию (${waitingRegular.length})`, `Allow work & open session (${waitingRegular.length})`, `Жұмысқа рұқсат беріп, сессияны ашу (${waitingRegular.length})`)}
            </button>
            ${gate.phase === 'started'
              ? `<button type="button" class="btn sec pr-btn-main" id="prLockLobbyBtn" data-room="${E(selectedRoom.id)}">${L('Вернуть в зал ожидания', 'Lock back to lobby', 'Күту залына қайтару')}</button>`
              : ''
            }
            <button type="button" class="btn danger pr-btn-main" id="prEndSessionBtn" data-room="${E(selectedRoom.id)}">⏹ ${L('Завершить сессию досрочно', 'End session early', 'Сессияны мерзімінен бұрын аяқтау')}</button>
            ${entries.length ? `<button type="button" class="btn ghost" id="prResetLobbyBtn" data-room="${E(selectedRoom.id)}">${L('Очистить список', 'Reset list', 'Тізімді тазалау')}</button>` : ''}
          `}
        </div>

        <div class="pr-deadline-bar">
          <div class="pr-deadline-info">
            ${isEnded ? `
              <span>✓ ${closedEarly ? L('Закрыта досрочно:', 'Closed early:', 'Мерзімінен бұрын жабылды:') : L('Сессия завершена:', 'Session ended:', 'Сессия аяқталды:')}</span>
              <b class="num">${endedTs ? fmtFullDateTime(endedTs) : L('В истории', 'Archived', 'Тарихта')}</b>
              <small style="color:var(--tx3)">${L(`(скрыта у студентов · сдано работ: ${submittedCount})`, `(hidden for students · submitted: ${submittedCount})`, `(студенттерден жасырылған · тапсырылған: ${submittedCount})`)}</small>
            ` : `
              <span>⏱ ${L('Автозакрытие сессии:', 'Auto-close time:', 'Автоматты жабылу:')}</span>
              <b class="num">${Number.isFinite(selectedRoom.endAt) && selectedRoom.endAt > Date.now()
                ? fmtFullDateTime(selectedRoom.endAt)
                : L('Задаётся при публикации', 'Set at publication', 'Жариялау кезінде қойылады')}</b>
              <small style="color:var(--tx3)">${L('(по истечении указанного времени сессия исчезнет у учеников, а несданные части аннулируются)', '(once reached, session disappears for students and unsubmitted work is annulled)', '(уақыт біткенде сессия жоғалады, тапсырылмаған бөлім жойылады)')}</small>
            `}
          </div>
        </div>

        ${waitingLate.length ? `
          <div class="pr-late-box">
            <div class="pr-late-h">🕒 ${L('Опоздавшие — ждут отдельного разрешения', 'Latecomers — awaiting individual approval', 'Кешіккендер — жеке рұқсатты күтуде')} (${waitingLate.length})</div>
            <div class="pr-lobby-list">
              ${waitingLate.map(e => `
                <div class="pr-lobby-row late">
                  <div>
                    <b>${E(e.studentName)}</b> ${e.group ? `<span class="chip">${E(e.group)}</span>` : ''}
                    <small>${L('Пришёл в', 'Arrived at', 'Келді')} ${T(e.joinedAt)} · ${e.cameraReady ? '🎥 Камера ✓' : '🎥 Нет'} · ${e.screenReady ? '🖥️ Весь экран ✓' : '🖥️ Нет'}</small>
                  </div>
                  <div style="display:flex;gap:8px;flex-wrap:wrap">
                    <button type="button" class="btn pr-btn-main" data-lobby-approve="${E(selectedRoom.id)}" data-sid="${E(e.studentId)}">${L('Допустить опоздавшего', 'Admit late student', 'Кешіккенді кіргізу')}</button>
                    <button type="button" class="btn danger" data-lobby-reject="${E(selectedRoom.id)}" data-sid="${E(e.studentId)}">${L('Отклонить', 'Deny', 'Бас тарту')}</button>
                  </div>
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}

        <div class="pr-lobby-subh">
          <span>${L('Список ожидания', 'Waiting list', 'Күту тізімі')} (${waitingRegular.length})</span>
          <span style="color:var(--ok);font-weight:700">${L('Допущены', 'Admitted', 'Рұқсат берілді')}: ${approved.length}</span>
        </div>

        ${waitingRegular.length ? `
          <div class="pr-lobby-list">
            ${waitingRegular.map(e => `
              <div class="pr-lobby-row">
                <div>
                  <b>${E(e.studentName)}</b> ${e.group ? `<span class="chip">${E(e.group)}</span>` : ''}
                  <small>${L('В зале с', 'Waiting since', 'Күтуде')} ${T(e.joinedAt)} · ${e.cameraReady ? '🎥 Камера ✓' : '🎥 Нет'} · ${e.screenReady ? '🖥️ Весь экран ✓' : '🖥️ Нет'}</small>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                  <button type="button" class="btn" data-lobby-approve="${E(selectedRoom.id)}" data-sid="${E(e.studentId)}">${L('Допустить', 'Admit', 'Рұқсат беру')}</button>
                  <button type="button" class="btn danger" data-lobby-reject="${E(selectedRoom.id)}" data-sid="${E(e.studentId)}">${L('Отклонить', 'Deny', 'Бас тарту')}</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : `<div style="font-size:13px;color:var(--tx3);padding:8px 0">${approved.length
          ? L('Все подключившиеся студенты уже допущены к работе.', 'All connected students have been admitted.', 'Барлық қосылған студенттерге рұқсат берілді.')
          : L('Пока никто не зашёл в зал ожидания этой комнаты.', 'No students in this waiting room yet.', 'Бұл бөлменің күту залында әзірге ешкім жоқ.')}</div>`}
      </section>
    `;
  }

  function mountProctorView() {
    const root = document.getElementById('prProctorRoot');
    if (!root) return;

    const prevLogScroll = root.querySelector('.pr-log')?.scrollTop || 0;
    const teacherRooms = (global.D && Array.isArray(global.D.rooms) ? global.D.rooms : [])
      .filter(r => global.ME && r.ownerId === global.ME.id);
    if (!roomFilter && teacherRooms.length) {
      const openOne = teacherRooms.find(r => typeof global.roomWindow === 'function' ? ['open', 'always'].includes(global.roomWindow(r).state) : r.open);
      if (openOne) roomFilter = openOne.id;
    }

    const allActive = liveStudents.filter(s => s.status === 'active' || s.status === 'locked');
    const active = roomFilter ? allActive.filter(s => !s.roomId || s.roomId === roomFilter) : allActive;
    const cameras = active.filter(s => s.cameraActive && s.online !== false).length;
    const screens = active.filter(s => s.screenShareActive && safeImg(s.screenFrame)).length;
    const soundOn = global.KUProctorSound ? global.KUProctorSound.isEnabled() : true;
    const filteredViolations = roomFilter ? violations.filter(v => !v.roomId || v.roomId === roomFilter) : violations;
    const filteredRecs = roomFilter ? recordings.filter(r => !r.roomId || r.roomId === roomFilter) : recordings;
    const filteredAnnulled = roomFilter ? annulled.filter(a => !a.roomId || a.roomId === roomFilter) : annulled;

    root.innerHTML = `
      <header class="top">
        <div class="top-t">
          <h1>${L('Панель контроля экзамена', 'Exam Control Center', 'Емтиханды бақылау панелі')}</h1>
          <div class="top-s">${L('Допуск студентов, живые камеры, весь экран и видеозаписи', 'Student admission, live cameras, full screens, and recordings', 'Студенттерді кіргізу, тікелей камералар, экрандар және жазбалар')}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn sec" id="prSoundToggle">${soundOn ? '🔊 ' + L('Звук: ВКЛ', 'Sound: ON', 'Дыбыс: ҚОС.') : '🔇 ' + L('Звук: ВЫКЛ', 'Sound: OFF', 'Дыбыс: ӨШ.')}</button>
          <button type="button" class="btn sec" id="prSoundTest">${L('Тест звука', 'Test sound', 'Дыбыс сынағы')}</button>
          ${violations.length ? `<button type="button" class="btn sec" id="prClearViol">${L('Очистить журнал', 'Clear log', 'Журналды тазалау')}</button>` : ''}
        </div>
      </header>

      <div class="pr-kpis">
        <div class="pr-kpi ac"><small>${L('Ждут допуска', 'Waiting admission', 'Рұқсат күтуде')}</small><b class="num">${totalWaitingCount()}</b></div>
        <div class="pr-kpi ok"><small>${L('Сейчас сдают', 'Active now', 'Қазір тапсыруда')}</small><b class="num">${active.length}</b></div>
        <div class="pr-kpi ok"><small>${L('Камеры / Экраны', 'Cameras / Screens', 'Камера / Экран')}</small><b class="num">${cameras} / ${screens}</b></div>
        <div class="pr-kpi ${filteredViolations.length ? 'low' : ''}"><small>${L('Нарушений', 'Violations', 'Бұзушылықтар')}</small><b class="num">${filteredViolations.length}</b></div>
      </div>

      ${renderLobbySection(teacherRooms)}

      <section class="widget">
        <div class="w-h">
          <h2>${L('Активные студенты (Камера + Весь экран)', 'Active students (Camera + Entire screen)', 'Белсенді студенттер (Камера + Бүкіл экран)')}</h2>
          <span style="font-size:12.5px;color:var(--tx3)">${L('Нажмите на карточку для крупного просмотра и ответов', 'Click a card for full view & live answers', 'Толық көру үшін карточканы басыңыз')}</span>
        </div>
        ${active.length ? `
          <div class="pr-grid">
            ${active.map(st => {
              const pct = st.totalQuestions > 0 ? Math.round((st.answeredCount / st.totalQuestions) * 100) : 0;
              const hasV = (st.violationsCount || 0) > 0;
              const scr = safeImg(st.screenFrame);
              const cam = safeImg(st.cameraFrame);
              const primaryImg = scr || cam;
              const primaryAttr = scr ? `data-pr-screen="${E(st.studentId)}"` : `data-pr-cam="${E(st.studentId)}"`;
              const pipCam = scr && cam;
              return `
                <article class="pr-card ${hasV || !st.cameraActive || st.online === false ? 'alerted' : ''}">
                  <div class="pr-screen" data-pr-watch="${E(st.studentId)}">
                    ${primaryImg
                      ? `<img src="${primaryImg}" alt="Трансляция" ${primaryAttr}>`
                      : `<div class="pr-screen-ph"><div style="font-size:26px">🎥</div><div>${st.cameraActive ? L('Подключение видео…', 'Connecting video…', 'Бейне қосылуда…') : L('Камера выкл.', 'Camera off', 'Камера өшірулі')}</div></div>`
                    }
                    ${pipCam ? `<img class="pr-card-pip" src="${cam}" alt="Камера" data-pr-cam="${E(st.studentId)}">` : ''}
                    <div class="pr-pill">
                      <span class="pr-dot ${st.status === 'locked' || !st.cameraActive || st.online === false ? 'err' : ''}"></span>
                      <span>${st.online === false ? L('НЕТ СВЯЗИ', 'OFFLINE', 'БАЙЛАНЫС ЖОҚ') : st.status === 'locked' ? L('БЛОК', 'LOCKED', 'БҰҒАТ') : (st.cameraActive ? '● LIVE' : L('НЕТ КАМЕРЫ', 'NO CAM', 'КАМЕРА ЖОҚ'))}</span>
                      ${st.screenUpdatedAt || st.cameraUpdatedAt ? `<span class="num" data-pr-ts="${E(st.studentId)}">${T(st.screenUpdatedAt || st.cameraUpdatedAt)}</span>` : ''}
                    </div>
                    ${hasV ? `<div class="pr-vbadge">${L('Нарушений', 'Violations', 'Бұзушылық')}: ${st.violationsCount}</div>` : ''}
                  </div>
                  <div class="pr-body">
                    <div>
                      <b style="font-size:15.5px">${E(st.studentName)}</b>
                      <div style="font-size:12.5px;color:var(--tx3)">${E(st.group || '—')} · ${E(st.examTitle || L('Экзамен', 'Exam', 'Емтихан'))}</div>
                    </div>
                    <div>
                      <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px">
                        <span>${L('Отвечено', 'Answered', 'Жауап берілді')}: <b>${st.answeredCount || 0} / ${st.totalQuestions || 0}</b></span>
                        <span style="color:var(--tx3)">${L('Вопрос №', 'Q #', 'Сұрақ №')}${(st.currentQuestionIndex || 0) + 1}</span>
                      </div>
                      <div class="pr-bar-track"><div class="pr-bar-fill" style="width:${pct}%"></div></div>
                    </div>
                    <div class="chips">
                      <span class="chip ${st.cameraActive ? 'ac' : 'low'}">🎥 ${st.cameraActive ? 'REC' : L('Выкл', 'Off', 'Өш')}</span>
                      <span class="chip ${st.screenShareActive ? 'ac' : 'low'}">🖥️ ${st.screenShareActive ? L('Весь экран', 'Full screen', 'Бүкіл экран') : L('Нет экрана', 'No screen', 'Экран жоқ')}</span>
                    </div>
                    ${st.lastViolation ? `<div class="pr-lastv">${E(st.lastViolation.label)} (${T(st.lastViolation.timestamp)})</div>` : ''}
                    <div class="pr-card-acts">
                      <button type="button" class="btn pr-btn-main" data-pr-watch="${E(st.studentId)}">${L('Камера, экран и ответы', 'Camera, screen & answers', 'Камера, экран және жауаптар')}</button>
                      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                        <button type="button" class="btn sec" data-pr-cmd="warn" data-sid="${E(st.studentId)}">${L('Предупредить', 'Warn', 'Ескерту')}</button>
                        ${st.status === 'locked'
                          ? `<button type="button" class="btn sec" data-pr-cmd="unlock" data-sid="${E(st.studentId)}">${L('Разблок.', 'Unlock', 'Ашу')}</button>`
                          : `<button type="button" class="btn danger" data-pr-cmd="lock" data-sid="${E(st.studentId)}">${L('Заблокировать', 'Lock', 'Бұғаттау')}</button>`
                        }
                      </div>
                    </div>
                  </div>
                </article>
              `;
            }).join('')}
          </div>
        ` : `<div class="empty"><b>${L('Сейчас никто не сдаёт экзамен', 'No active exam sessions', 'Қазір ешкім тапсырып жатқан жоқ')}</b></div>`}
      </section>

      <section class="widget">
        <div class="w-h"><h2>${L('Записи камер и экранов', 'Camera & screen recordings', 'Камера және экран жазбалары')} (${filteredRecs.length})</h2></div>
        ${filteredRecs.length ? `
          <div class="pr-log">
            ${filteredRecs.map(r => `
              <div class="pr-log-row ${r.violationsCount ? 'critical' : ''}">
                <div>
                  <b>${E(r.studentName)} ${r.group ? '(' + E(r.group) + ')' : ''} — ${E(r.examTitle || 'Экзамен')}</b>
                  <small>📅 ${fmtFullDateTime(r.startedAt)} · ⏱ ${fmtDur(r.startedAt, r.endedAt || r.updatedAt)} · 🎥 <span data-pr-rec-size="${E(r.id)}">${fmtBytes(r.bytes)}</span>${r.screenBytes ? ` · 🖥️ ${fmtBytes(r.screenBytes)}` : ''}</small>
                </div>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                  ${r.violationsCount ? `<span class="chip low">${L('Нарушений', 'Violations', 'Бұзушылық')}: ${r.violationsCount}</span>` : ''}
                  <button type="button" class="btn pr-btn-main" data-pr-play="${E(r.id)}" ${r.bytes > 0 || r.screenBytes > 0 ? '' : 'disabled'}>▶ ${L('Камера + Экран', 'Camera + Screen', 'Камера + Экран')}</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : `<div class="empty"><b>${L('Записей пока нет', 'No recordings yet', 'Жазбалар әлі жоқ')}</b></div>`}
      </section>

      <section class="widget">
        <div class="w-h"><h2>${L('Журнал нарушений', 'Violation log', 'Бұзушылықтар журналы')} (${filteredViolations.length})</h2></div>
        ${filteredViolations.length ? `
          <div class="pr-log">
            ${filteredViolations.map(v => `
              <div class="pr-log-row ${v.severity === 'critical' ? 'critical' : ''}">
                <div>
                  <b>${E(v.studentName)} ${v.group ? '(' + E(v.group) + ')' : ''} — ${E(v.label)}</b>
                  <small>📅 ${fmtFullDateTime(v.timestamp)}${v.examTitle ? ' · ' + E(v.examTitle) : ''}${v.details ? ' · ' + E(v.details) : ''}</small>
                </div>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                  ${(v.hasCamSnap || v.hasScreenSnap || v.recordingId)
                    ? `<button type="button" class="btn" data-pr-viol-ev="${E(v.id)}">🎥 ${L('Камера + Экран', 'Evidence', 'Камера + Экран')}</button>`
                    : ''}
                  <button type="button" class="btn sec" data-pr-watch="${E(v.studentId)}">${L('Live', 'Live', 'Live')}</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : `<div class="empty"><b>${L('Нарушений пока нет', 'No violations yet', 'Бұзушылықтар жоқ')}</b></div>`}
      </section>

      ${filteredAnnulled.length ? `
        <section class="widget">
          <div class="w-h"><h2>⛔ ${L('Аннулированные части (не успели сдать вовремя)', 'Annulled parts (missed deadline)', 'Жойылған бөлімдер (уақытында тапсырмағандар)')} (${filteredAnnulled.length})</h2></div>
          <div class="pr-log">
            ${filteredAnnulled.map(a => `
              <div class="pr-log-row critical">
                <div>
                  <b>${E(a.studentName)} ${a.group ? '(' + E(a.group) + ')' : ''} — ${E(a.examTitle || 'Сессия')}</b>
                  <small>📅 ${fmtFullDateTime(a.annulledAt)} · ${L('Часть', 'Part', 'Бөлім')}: ${E(a.part === 'writing' ? L('Письменная работа', 'Writing', 'Жазбаша') : L('Тест / экзамен', 'Test / exam', 'Тест'))} · ${L('Аннулировано по истечении времени сессии', 'Annulled after session closed', 'Сессия уақыты бітуіне байланысты жойылды')}</small>
                </div>
                <span class="chip low">${L('Аннулировано', 'Annulled', 'Жойылды')}</span>
              </div>
            `).join('')}
          </div>
        </section>
      ` : ''}
    `;

    const newLog = root.querySelector('.pr-log');
    if (newLog && prevLogScroll > 0) newLog.scrollTop = prevLogScroll;

    // Обработчики зала ожидания
    root.querySelectorAll('[data-pr-lobby-room]').forEach(b => {
      b.addEventListener('click', () => { roomFilter = b.dataset.prLobbyRoom; mountProctorView(); });
    });
    root.querySelector('#prOpenHistoryRoom')?.addEventListener('click', (e) => {
      const rid = e.currentTarget.dataset.room;
      if (rid && typeof global.go === 'function') global.go('room', { id: rid });
    });
    root.querySelector('#prStartSessionBtn')?.addEventListener('click', (e) => manageLobby(e.currentTarget.dataset.room, 'start_session'));
    root.querySelector('#prLockLobbyBtn')?.addEventListener('click', (e) => manageLobby(e.currentTarget.dataset.room, 'lock_lobby'));
    root.querySelector('#prEndSessionBtn')?.addEventListener('click', (e) => {
      const rid = e.currentTarget.dataset.room;
      confirmDanger(
        L('Завершить сессию досрочно?', 'End session early?', 'Сессияны мерзімінен бұрын аяқтау керек пе?'),
        L('Сессия сразу исчезнет у студентов и перейдёт в вашу историю как завершённая. Уже сданные работы сохранятся, а незавершённые части аннулируются.', 'The session will disappear for students and move to your history as finished. Submitted works are kept; unsubmitted active work will be annulled.', 'Сессия студенттерден бірден жоғалады және сіздің тарихыңызда аяқталған ретінде сақталады. Тапсырылған жұмыстар сақталады, аяқталмаған бөлімдер жойылады.'),
        L('Завершить досрочно', 'End early', 'Аяқтау'),
        () => manageLobby(rid, 'end_session')
      );
    });
    root.querySelector('#prResetLobbyBtn')?.addEventListener('click', (e) => {
      const rid = e.currentTarget.dataset.room;
      confirmDanger(
        L('Очистить список зала ожидания?', 'Clear waiting room list?', 'Күту залы тізімін тазалау керек пе?'),
        L('Список ожидающих студентов для этой комнаты будет очищен.', 'The waiting student list for this room will be cleared.', 'Осы бөлмедегі күту тізімі тазаланады.'),
        L('Очистить', 'Clear', 'Тазалау'),
        () => manageLobby(rid, 'reset_lobby')
      );
    });
    root.querySelectorAll('[data-lobby-approve]').forEach(b => {
      b.addEventListener('click', () => manageLobby(b.dataset.lobbyApprove, 'approve', { studentId: b.dataset.sid }));
    });
    root.querySelectorAll('[data-lobby-reject]').forEach(b => {
      b.addEventListener('click', () => manageLobby(b.dataset.lobbyReject, 'reject', { studentId: b.dataset.sid }));
    });
    root.querySelectorAll('[data-pr-viol-ev]').forEach(b => {
      b.addEventListener('click', () => openViolationEvidence(b.dataset.prViolEv));
    });

    // Обработчики панели
    root.querySelector('#prSoundToggle')?.addEventListener('click', () => {
      if (!global.KUProctorSound) return;
      const next = !global.KUProctorSound.isEnabled();
      global.KUProctorSound.setEnabled(next);
      if (next) global.KUProctorSound.playWarning();
      mountProctorView();
    });
    root.querySelector('#prSoundTest')?.addEventListener('click', () => {
      if (!global.KUProctorSound) return;
      global.KUProctorSound.setEnabled(true);
      global.KUProctorSound.playCritical();
      if (typeof global.toast === 'function') global.toast(L('Тестовый звуковой сигнал', 'Test alarm sound', 'Сынақ дабылы'));
      mountProctorView();
    });
    root.querySelector('#prClearViol')?.addEventListener('click', async () => {
      await proctorPost('violations/clear', {});
      violations = [];
      activeAlerts = [];
      renderAlertDock();
      mountProctorView();
    });
    root.querySelectorAll('[data-pr-watch]').forEach(el => {
      el.addEventListener('click', () => openMonitorModal(el.dataset.prWatch));
    });
    root.querySelectorAll('[data-pr-play]').forEach(el => {
      el.addEventListener('click', () => openVideoModal(el.dataset.prPlay));
    });
    root.querySelectorAll('[data-pr-cmd]').forEach(btn => {
      btn.addEventListener('click', () => sendCommand(btn.dataset.sid, btn.dataset.prCmd));
    });
  }

  function closeMonitorModal() {
    watchingId = null;
    document.getElementById('prMonitorModalBg')?.remove();
  }

  function openMonitorModal(studentId) {
    closeMonitorModal();
    watchingId = studentId;
    const bg = document.createElement('div');
    bg.id = 'prMonitorModalBg';
    bg.className = 'pr-modal-bg';
    bg.innerHTML = `
      <div class="pr-modal" role="dialog" aria-modal="true">
        <div class="pr-modal-h">
          <h2 id="prModalTitle">${L('Наблюдение за студентом', 'Student Monitor', 'Студентті бақылау')}</h2>
          <button type="button" class="btn sec" id="prModalClose">${L('Закрыть', 'Close', 'Жабу')}</button>
        </div>
        <div id="prModalInner"></div>
      </div>
    `;
    document.body.appendChild(bg);
    bg.querySelector('#prModalClose')?.addEventListener('click', closeMonitorModal);
    bg.addEventListener('click', e => { if (e.target === bg) closeMonitorModal(); });
    renderMonitorModalBody(studentId);
  }

  function formatAnswer(q, raw) {
    if (raw === undefined || raw === null || (Array.isArray(raw) && !raw.length) || (typeof raw === 'string' && raw.trim() === '')) {
      return '<span style="color:var(--tx3)">' + L('Нет ответа', 'No answer', 'Жауап жоқ') + '</span>';
    }
    if ((q.type === 'single' || q.type === 'mc') && Array.isArray(q.options)) {
      const idx = Number(raw);
      return E(q.options[idx] !== undefined ? q.options[idx] : String(raw));
    }
    if (q.type === 'multi' && Array.isArray(q.options) && Array.isArray(raw)) {
      return raw.map(i => E(q.options[Number(i)] ?? String(i))).join(', ');
    }
    if (q.type === 'tf') {
      if (raw === true || raw === 0) return L('Верно', 'True', 'Дұрыс');
      if (raw === false || raw === 1) return L('Неверно', 'False', 'Дұрыс емес');
      return E(String(raw));
    }
    if (q.type === 'order' && Array.isArray(raw)) {
      if (Array.isArray(q.items)) {
        return E(raw.map(p => {
          const idx = Array.isArray(q.pool) ? q.pool[p] : p;
          return q.items[idx] ?? String(p);
        }).join(' '));
      }
      return E(raw.join(' '));
    }
    if (q.type === 'match') {
      if (raw && raw.map && Array.isArray(q.pairs)) {
        const entries = Object.entries(raw.map);
        if (!entries.length) return '<span style="color:var(--tx3)">' + L('Нет ответа', 'No answer', 'Жауап жоқ') + '</span>';
        return E(entries.map(([l, r]) => {
          const lp = q.pairs[Number(l)], rp = q.pairs[Number(r)];
          return `${lp ? (lp.label || '#' + (Number(l) + 1)) : l} → ${rp ? rp.right : r}`;
        }).join('; '));
      }
      if (Array.isArray(raw) && Array.isArray(q.left) && Array.isArray(q.right)) {
        return E(raw.map((rIdx, lIdx) => `${q.left[lIdx] || (lIdx + 1)} → ${rIdx != null ? (q.right[rIdx] || rIdx) : '?'}`).join('; '));
      }
    }
    if ((q.type === 'gaps' || q.type === 'gap') && Array.isArray(raw)) {
      return E(raw.map(v => v || '…').join(' | '));
    }
    if (typeof raw === 'object') return E(JSON.stringify(raw));
    return E(String(raw));
  }

  function renderMonitorModalBody(studentId) {
    const inner = document.getElementById('prModalInner');
    if (!inner) return;
    const prevAnsScroll = inner.querySelector('.pr-ans-list')?.scrollTop || 0;
    const st = liveStudents.find(x => x.studentId === studentId);
    const titleEl = document.getElementById('prModalTitle');
    if (!st) {
      inner.innerHTML = `<div class="empty"><b>${L('Студент сейчас не проходит экзамен', 'Student is not taking an exam right now', 'Студент қазір емтихан тапсырып жатқан жоқ')}</b></div>`;
      return;
    }
    if (titleEl) titleEl.textContent = `${st.studentName}${st.group ? ' (' + st.group + ')' : ''}`;
    const qs = Array.isArray(st.questionMeta) ? st.questionMeta : [];
    const stViols = violations.filter(v => v.studentId === studentId).slice(0, 8);
    const scr = safeImg(st.screenFrame);
    const cam = safeImg(st.cameraFrame);
    const rec = st.recordingId ? recordings.find(r => r.id === st.recordingId) : null;

    inner.innerHTML = `
      <div class="pr-split">
        <div>
          <div class="pr-media-pair">
            <div class="pr-big-screen">
              ${cam
                ? `<img src="${cam}" alt="Камера студента" data-pr-cam="${E(st.studentId)}">`
                : `<div class="pr-screen-ph">${st.cameraActive ? L('Подключение камеры…', 'Connecting camera…', 'Камера қосылуда…') : L('Камера не активна', 'Camera off', 'Камера өшірулі')}</div>`
              }
              <div class="pr-pill">
                <span class="pr-dot ${st.cameraActive ? '' : 'err'}"></span>
                <span>${st.cameraActive ? '● REC ' + L('КАМЕРА', 'CAMERA', 'КАМЕРА') : L('НЕТ КАМЕРЫ', 'NO CAM', 'КАМЕРА ЖОҚ')}</span>
                ${st.cameraUpdatedAt ? `<span class="num" data-pr-cam-ts="${E(st.studentId)}">${T(st.cameraUpdatedAt)}</span>` : ''}
              </div>
            </div>

            <div class="pr-big-screen">
              ${scr
                ? `<img src="${scr}" alt="Весь экран студента" data-pr-screen="${E(st.studentId)}">`
                : `<div class="pr-screen-ph">${L('Ожидание экрана…', 'Waiting for screen…', 'Экран күтілуде…')}</div>`
              }
              <div class="pr-pill">
                <span class="pr-dot ${st.screenShareActive ? '' : 'err'}"></span>
                <span>${st.screenShareActive ? L('ВЕСЬ ЭКРАН', 'ENTIRE SCREEN', 'БҮКІЛ ЭКРАН') : L('НЕТ ЭКРАНА', 'NO SCREEN', 'ЭКРАН ЖОҚ')}</span>
                ${st.screenUpdatedAt ? `<span class="num" data-pr-ts="${E(st.studentId)}">${T(st.screenUpdatedAt)}</span>` : ''}
              </div>
            </div>
          </div>

          <div class="chips" style="margin:12px 0">
            <span class="chip ${st.status === 'locked' ? 'low' : 'ac'}">${L('Статус', 'Status', 'Күйі')}: ${E(st.status)}</span>
            ${st.consentAccepted ? `<span class="chip ac">${L('Согласие ✓', 'Consent ✓', 'Келісім ✓')} (${T(st.consentAt)})</span>` : ''}
            <span class="chip ${st.violationsCount ? 'low' : 'ac'}">${L('Нарушений', 'Violations', 'Бұзушылық')}: ${st.violationsCount || 0}</span>
          </div>

          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
            <button type="button" class="btn pr-btn-main" data-mcmd="warn">${L('Предупредить', 'Warn', 'Ескерту')}</button>
            ${st.status === 'locked'
              ? `<button type="button" class="btn sec pr-btn-main" data-mcmd="unlock">${L('Разблокировать', 'Unlock', 'Ашу')}</button>`
              : `<button type="button" class="btn danger pr-btn-main" data-mcmd="lock">${L('Заблокировать', 'Lock', 'Бұғаттау')}</button>`
            }
            ${rec && rec.bytes > 0 ? `<button type="button" class="btn sec" id="prModalPlayRec">▶ ${L('Смотреть запись', 'Watch recording', 'Жазбаны көру')}</button>` : ''}
            <button type="button" class="btn sec" data-mcmd="reset_violations">${L('Сбросить нарушения', 'Reset violations', 'Тазалау')}</button>
            <button type="button" class="btn danger" data-mcmd="terminate">${L('Завершить экзамен', 'Terminate', 'Аяқтау')}</button>
          </div>

          <b style="display:block;font-size:13.5px;margin-bottom:6px">${L('Нарушения студента', 'Student violations', 'Бұзушылықтар')}</b>
          ${stViols.length ? `
            <div class="pr-log" style="max-height:150px">
              ${stViols.map(v => `
                <div class="pr-log-row ${v.severity === 'critical' ? 'critical' : ''}" style="padding:7px 10px">
                  <div><b>${E(v.label)}</b><small>${fmtFullDateTime(v.timestamp)}${v.details ? ' · ' + E(v.details) : ''}</small></div>
                  <button type="button" class="btn sec sm" data-mviol="${E(v.id)}">🎥 ${L('Камера + Экран', 'Evidence', 'Камера + Экран')}</button>
                </div>
              `).join('')}
            </div>
          ` : `<div style="font-size:13px;color:var(--tx3)">${L('Нарушений нет', 'No violations', 'Бұзушылық жоқ')}</div>`}
        </div>

        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <b style="font-size:14.5px">${L('Ответы в реальном времени', 'Live answers', 'Тікелей жауаптар')}</b>
            <span class="chip ac">${st.answeredCount || 0} / ${st.totalQuestions || qs.length}</span>
          </div>
          <div class="pr-ans-list">
            ${qs.length ? qs.map((q, idx) => `
              <div class="pr-ans-item ${idx === st.currentQuestionIndex ? 'cur' : ''}">
                <div class="pr-ans-q">${idx + 1}. ${E(q.text)} ${idx === st.currentQuestionIndex ? '<span class="chip ac">' + L('Сейчас здесь', 'Current', 'Қазір осында') + '</span>' : ''}</div>
                <div class="pr-ans-v">${formatAnswer(q, st.answers ? st.answers[q.id] : undefined)}</div>
              </div>
            `).join('') : `<div class="empty"><b>${L('Ответы появятся по мере прохождения', 'Answers will appear shortly', 'Жауаптар өту барысында пайда болады')}</b></div>`}
          </div>
        </div>
      </div>
    `;

    const ansList = inner.querySelector('.pr-ans-list');
    if (ansList && prevAnsScroll > 0) ansList.scrollTop = prevAnsScroll;

    inner.querySelector('#prModalPlayRec')?.addEventListener('click', () => { if (rec) openVideoModal(rec.id); });
    inner.querySelectorAll('[data-mviol]').forEach(btn => {
      btn.addEventListener('click', () => openViolationEvidence(btn.dataset.mviol));
    });
    inner.querySelectorAll('[data-mcmd]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const cmd = btn.dataset.mcmd;
        await sendCommand(studentId, cmd);
        if (cmd === 'terminate') closeMonitorModal();
      });
    });
  }

  // --- Улучшение экрана проверки и выставления оценок (vGrade) без ломки исходного интерфейса ---
  function mountGradeHelper() {
    if (!global.ME || global.ME.role !== 'teacher' || !global.S || global.S.view !== 'grade') return;
    const appEl = document.getElementById('app');
    if (!appEl || !global.D) return;
    const roomId = global.S.params && global.S.params.room;
    const userId = global.S.params && global.S.params.user;
    const room = (global.D.rooms || []).find(r => r.id === roomId);
    if (!room || !userId) return;

    // 1. Панель быстрого переключения студентов + сводка прокторинга прямо на экране проверки
    document.getElementById('prGradeBar')?.remove();
    const students = typeof global.roomStudents === 'function' ? global.roomStudents(room) : [];
    const curIdx = students.findIndex(s => s.id === userId);
    const prevSt = curIdx > 0 ? students[curIdx - 1] : null;
    const nextSt = curIdx >= 0 && curIdx < students.length - 1 ? students[curIdx + 1] : null;
    const nextPending = typeof global.progress === 'function'
      ? students.find(s => s.id !== userId && global.progress(room, s.id).toGrade > 0)
      : null;

    const stViols = violations.filter(v => v.studentId === userId && (!v.roomId || v.roomId === roomId));
    const stRec = recordings.find(r => r.studentId === userId && (!r.roomId || r.roomId === roomId));
    const stAnnul = annulled.filter(a => a.studentId === userId && a.roomId === roomId);

    const bar = document.createElement('div');
    bar.id = 'prGradeBar';
    bar.className = 'pr-grade-bar';
    bar.innerHTML = `
      <div class="pr-grade-nav">
        <button type="button" class="btn sec" id="prGrPrev" ${prevSt ? '' : 'disabled'}>← ${prevSt ? E(prevSt.name.split(' ')[0]) : L('Предыдущий', 'Previous', 'Алдыңғы')}</button>
        <span class="chip">${curIdx >= 0 ? `${curIdx + 1} / ${students.length}` : ''}</span>
        <button type="button" class="btn sec" id="prGrNext" ${nextSt ? '' : 'disabled'}>${nextSt ? E(nextSt.name.split(' ')[0]) : L('Следующий', 'Next', 'Келесі')} →</button>
        ${nextPending ? `<button type="button" class="btn" id="prGrNextPend">${L('К следующему на проверку', 'Next ungraded', 'Тексерілмегенге өту')} →</button>` : ''}
      </div>
      <div class="pr-grade-proc">
        ${stAnnul.length ? `<span class="chip low">⛔ ${L('Не успел сдать — аннулировано', 'Missed deadline — annulled', 'Үлгермеді — жойылды')}</span>` : ''}
        <span class="chip ${stViols.length ? 'low' : 'ac'}">🛡️ ${L('Нарушения', 'Violations', 'Бұзушылық')}: ${stViols.length}</span>
        ${stRec
          ? `<button type="button" class="btn" id="prGrPlayRec" ${stRec.bytes > 0 || stRec.screenBytes > 0 ? '' : 'disabled'}>🎥 ${L('Камера + Экран', 'Camera + Screen', 'Камера + Экран')}</button>`
          : stViols.length
            ? `<button type="button" class="btn sec" id="prGrShowViol">🎥 ${L('Снимки нарушения', 'Violation snapshots', 'Бұзушылық суреттері')}</button>`
            : `<span class="chip">${L('Записи нет', 'No recording', 'Жазба жоқ')}</span>`}
      </div>
    `;
    const headerEl = appEl.querySelector('.top');
    if (headerEl && headerEl.parentElement === appEl) headerEl.after(bar);
    else appEl.prepend(bar);

    bar.querySelector('#prGrPrev')?.addEventListener('click', () => prevSt && global.go('grade', { room: roomId, user: prevSt.id, tab: global.S.params.tab || 'room' }));
    bar.querySelector('#prGrNext')?.addEventListener('click', () => nextSt && global.go('grade', { room: roomId, user: nextSt.id, tab: global.S.params.tab || 'room' }));
    bar.querySelector('#prGrNextPend')?.addEventListener('click', () => nextPending && global.go('grade', { room: roomId, user: nextPending.id, tab: global.S.params.tab || 'room' }));
    bar.querySelector('#prGrPlayRec')?.addEventListener('click', () => stRec && openVideoModal(stRec.id));
    bar.querySelector('#prGrShowViol')?.addEventListener('click', () => stViols[0] && openViolationEvidence(stViols[0].id));

    // 2. Быстрые кнопки процентов и живой расчёт % в каждой форме оценки (gradeForm)
    appEl.querySelectorAll('.gform').forEach(form => {
      if (form.dataset.prEnhanced) return;
      form.dataset.prEnhanced = '1';
      const inp = form.querySelector('input[id^="sc-"]');
      if (!inp) return;
      const part = inp.id.slice(3);
      const max = room[part] ? Number(room[part].max) : 0;
      if (!(max > 0)) return;

      const pctBadge = document.createElement('span');
      pctBadge.className = 'chip num pr-grade-pct';
      const updatePct = () => {
        const raw = String(inp.value).replace(',', '.').trim();
        const num = /^\d+(\.\d+)?$/.test(raw) ? parseFloat(raw) : NaN;
        if (!Number.isFinite(num) || num < 0 || num > max) {
          pctBadge.textContent = '—';
          pctBadge.className = 'chip num pr-grade-pct';
          return;
        }
        const pct = Math.round((num / max) * 100);
        pctBadge.textContent = pct + '%';
        pctBadge.className = 'chip num pr-grade-pct ' + (pct >= 75 ? 'ac' : pct >= 50 ? 'mid' : 'low');
      };
      inp.addEventListener('input', updatePct);
      inp.closest('.scin')?.after(pctBadge);
      updatePct();

      const quick = document.createElement('div');
      quick.className = 'pr-grade-quick';
      const presets = [100, 85, 70, 50, 0];
      quick.innerHTML = `<span style="font-size:12px;color:var(--tx3)">${L('Быстро:', 'Quick:', 'Жылдам:')}</span>` +
        presets.map(p => {
          const val = typeof global.floorHalf === 'function' ? global.floorHalf((max * p) / 100) : Math.round((max * p) / 10) / 10;
          return `<button type="button" class="btn ghost sm" data-qval="${val}">${p}% (${val})</button>`;
        }).join('');
      form.querySelector('.gf-row')?.after(quick);
      quick.querySelectorAll('[data-qval]').forEach(btn => {
        btn.addEventListener('click', () => {
          inp.value = btn.dataset.qval;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.focus();
        });
      });
    });
  }

  function onRender() {
    connectStream();
    updateNavBadge();
    renderAlertDock();

    if (global.S && global.S.view === 'proctor') {
      unreadCount = 0;
      updateNavBadge();
      mountProctorView();
    }
    if (global.S && global.S.view === 'session' && global.KUSession) {
      global.KUSession.mount();
    }
    if (global.S && global.S.view === 'grade') {
      mountGradeHelper();
    }
    if (global.ME && global.ME.role === 'student' && global.S && global.S.view === 'run' && global.S.run) {
      if (global.KUProctorGuard) {
        if (!global.KUProctorGuard.isActive()) global.KUProctorGuard.start();
        else global.KUProctorGuard.mountStudentBar();
        global.KUProctorGuard.syncAnswers();
      }
    } else if (global.KUProctorGuard && global.KUProctorGuard.isActive()) {
      global.KUProctorGuard.stop('finished');
    }
  }

  function onRunAnswer() {
    if (global.KUProctorGuard && global.KUProctorGuard.isActive()) global.KUProctorGuard.syncAnswers();
  }

  function onRunEnd() {
    if (global.KUProctorGuard && global.KUProctorGuard.isActive()) global.KUProctorGuard.stop('finished');
  }

  function onLogout() {
    if (global.KUProctorGuard) global.KUProctorGuard.resetOnLogout();
    resetState();
  }

  global.KUProctor = {
    vProctor,
    onRender,
    onRunAnswer,
    onRunEnd,
    onLogout,
    openMonitorModal,
    openVideoModal,
    manageLobby,
    getGates: () => gates,
    getAnnulled: () => annulled
  };
})(window);
