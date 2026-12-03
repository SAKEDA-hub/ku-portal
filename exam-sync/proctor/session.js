'use strict';
// Вкладка «Сессия» — чистый и интуитивный выбор экзаменационной сессии для студента и преподавателя

(function (global) {
  let statusFilter = 'all';
  let groupFilter = 'all';

  const E = (s) => (typeof global.esc === 'function' ? global.esc(s) : String(s ?? ''));
  const L = (ru, en, kk) => (typeof global.L === 'function' ? global.L(ru, en, kk) : ru);

  function roomStateOf(room, gate) {
    if (room && room.closedEarly) return 'finished';
    if (gate && gate.phase === 'ended') return 'finished';
    if (typeof global.roomWindow === 'function') {
      const w = global.roomWindow(room);
      if (w.state === 'open' || w.state === 'always') return 'active';
      if (w.state === 'soon') return 'scheduled';
      return 'finished';
    }
    return room.open ? 'active' : 'finished';
  }

  function fmtDateRange(room) {
    const start = Number.isFinite(room.startAt) ? new Date(room.startAt) : null;
    const end = Number.isFinite(room.endAt) ? new Date(room.endAt) : null;
    if (start) {
      const d = start.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
      const t1 = start.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      const t2 = end ? end.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
      return { date: d, time: t2 ? `${t1} – ${t2}` : t1 };
    }
    return { date: room.open ? L('Сегодня', 'Today', 'Бүгін') : L('По расписанию', 'Scheduled', 'Кесте бойынша'), time: L('Онлайн', 'Online', 'Онлайн') };
  }

  function vSession() {
    return `<div id="kuSessionRoot"></div>`;
  }

  function mount() {
    const root = document.getElementById('kuSessionRoot');
    if (!root || !global.D || !global.ME) return;

    const isT = global.ME.role === 'teacher';
    const gates = (global.KUProctor && typeof global.KUProctor.getGates === 'function') ? global.KUProctor.getGates() : {};
    // Преподаватель видит строго только свои сессии; у ученика завершённые сессии исчезают автоматически
    const rawRooms = (global.D.rooms || []).filter(r => {
      if (isT) return r.ownerId === global.ME.id;
      return roomStateOf(r, gates[r.id]) !== 'finished';
    });
    const rooms = rawRooms.slice().sort((a, b) => {
      const order = { active: 0, scheduled: 1, finished: 2 };
      const diff = order[roomStateOf(a, gates[a.id])] - order[roomStateOf(b, gates[b.id])];
      return diff !== 0 ? diff : (b.createdAt || 0) - (a.createdAt || 0);
    });
    const allGroups = [...new Set(rooms.flatMap(r => Array.isArray(r.groups) ? r.groups : []))].sort();

    const activeCount = rooms.filter(r => roomStateOf(r, gates[r.id]) === 'active').length;
    const schedCount = rooms.filter(r => roomStateOf(r, gates[r.id]) === 'scheduled').length;
    const finCount = rooms.filter(r => roomStateOf(r, gates[r.id]) === 'finished').length;
    if (!isT && statusFilter === 'finished') statusFilter = 'all';

    const filtered = rooms.filter(r => {
      const st = roomStateOf(r, gates[r.id]);
      if (statusFilter !== 'all' && st !== statusFilter) return false;
      if (groupFilter !== 'all' && !(Array.isArray(r.groups) && r.groups.includes(groupFilter))) return false;
      return true;
    });

    root.innerHTML = `
      <header class="top">
        <div class="top-t">
          <h1>${L('Сессия', 'Exam Session', 'Сессия')}</h1>
          <div class="top-s">${isT
            ? L('Выберите сессию для проверки списка студентов и допуска к экзамену', 'Pick a session to review the student list and open admission', 'Студенттер тізімін тексеру және рұқсат беру үшін сессияны таңдаңыз')
            : L('Выберите ваш экзамен и подключитесь к залу ожидания', 'Choose your exam and join the waiting room', 'Емтиханыңызды таңдап, күту залына қосылыңыз')}</div>
        </div>
        ${isT ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn pr-btn-main" id="sesGoPublish">+ ${L('Создать сессию', 'New session', 'Сессия құру')}</button>
            <button type="button" class="btn sec" id="sesGoBuilder">${L('Редактор', 'Editor', 'Редактор')}</button>
          </div>
        ` : ''}
      </header>

      <div class="ses-filters">
        <div class="ses-pills">
          <button type="button" data-sf="all" class="${statusFilter === 'all' ? 'on' : ''}">${L('Все', 'All', 'Барлығы')} (${rooms.length})</button>
          <button type="button" data-sf="active" class="${statusFilter === 'active' ? 'on' : ''}">${L('Доступные', 'Open', 'Ашық')} (${activeCount})</button>
          <button type="button" data-sf="scheduled" class="${statusFilter === 'scheduled' ? 'on' : ''}">${L('Скоро', 'Upcoming', 'Жақында')} (${schedCount})</button>
          ${isT ? `<button type="button" data-sf="finished" class="${statusFilter === 'finished' ? 'on' : ''}">📁 ${L('История (завершены)', 'History (finished)', 'Тарих (аяқталған)')} (${finCount})</button>` : ''}
        </div>
        ${isT && allGroups.length ? `
          <select class="field" id="sesGroupSel" style="width:auto;min-width:165px;min-height:38px">
            <option value="all" ${groupFilter === 'all' ? 'selected' : ''}>${L('Все группы', 'All groups', 'Барлық топтар')}</option>
            ${allGroups.map(g => `<option value="${E(g)}" ${groupFilter === g ? 'selected' : ''}>${E(g)}</option>`).join('')}
          </select>
        ` : ''}
      </div>

      ${filtered.length ? `
        <div class="ses-grid">
          ${filtered.map(r => {
            const g = gates[r.id] || null;
            const st = roomStateOf(r, g);
            const dt = fmtDateRange(r);
            const closeAtStr = Number.isFinite(r.endAt) && r.endAt > Date.now()
              ? new Date(r.endAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
              : '';
            const entries = g && Array.isArray(g.entries) ? g.entries : [];
            const waitCnt = entries.filter(e => e.status === 'waiting').length;
            const lateCnt = entries.filter(e => e.status === 'waiting' && e.late).length;
            const isSessionRoom = Boolean(r.forSession) || (r.test && Array.isArray(r.test.testIds) && r.test.testIds.some(tid => {
              const t = (global.D.tests || []).find(x => x.id === tid);
              return t && t.examType === 'session';
            }));
            const closedEarly = Boolean(r.closedEarly || (g && g.closedEarly));
            const endedTs = r.endedAt || (g && g.endedAt) || (st === 'finished' && Number.isFinite(r.endAt) ? r.endAt : 0);
            const endedStr = endedTs
              ? new Date(endedTs).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
              : '';
            const annulledList = (global.KUProctor && typeof global.KUProctor.getAnnulled === 'function')
              ? global.KUProctor.getAnnulled().filter(a => a.roomId === r.id)
              : [];
            const stText = st === 'active'
              ? (g && g.phase === 'started' ? L('Идёт сессия', 'In progress', 'Сессия жүріп жатыр') : L('Зал ожидания', 'Waiting room', 'Күту залы'))
              : st === 'scheduled'
                ? L('Скоро', 'Upcoming', 'Жақында')
                : '✓ ' + (closedEarly ? L('Завершена досрочно · в истории', 'Ended early · in history', 'Мерзімінен бұрын аяқталды') : L('Завершена · в истории', 'Finished · in history', 'Аяқталды · тарихта'));
            const stCls = st === 'active' ? (g && g.phase === 'started' ? 'ac' : 'mid') : st === 'finished' ? 'ac' : '';
            const groups = Array.isArray(r.groups) && r.groups.length ? r.groups.join(', ') : L('Все группы', 'All groups', 'Барлық топтар');
            const submittedStudents = new Set([
              ...(global.D.attempts || []).filter(a => a.roomId === r.id).map(a => a.userId),
              ...(global.D.writings || []).filter(w => w.roomId === r.id).map(w => w.userId)
            ]).size;
            const canToggle = isT && r.ownerId === global.ME.id;
            const studentDone = !isT && typeof global.progress === 'function' && global.progress(r, global.ME.id).submitted;

            return `
              <article class="ses-card ${st === 'active' ? 'live' : ''}">
                <div class="ses-card-top">
                  <div class="chips">
                    <span class="chip ${stCls}">${stText}</span>
                    ${isSessionRoom ? `<span class="chip ac">🎓 ${L('Сессия', 'Session', 'Сессия')}</span>` : ''}
                    ${isT && st === 'active' && waitCnt ? `<span class="chip low">${L('Ждут допуска', 'Waiting', 'Күтуде')}: ${waitCnt}</span>` : ''}
                    ${isT && st === 'active' && lateCnt ? `<span class="chip mid">${L('Опоздали', 'Late', 'Кешікті')}: ${lateCnt}</span>` : ''}
                  </div>
                  <span class="ses-time-pill num">${st === 'finished' && endedStr ? '📅 ' + E(endedStr) : `${E(dt.date)} · ${E(dt.time)}`}</span>
                </div>

                <h3 class="ses-card-title">${E(r.title)}</h3>
                <div class="ses-card-meta">
                  ${r.test && r.test.on ? `<span class="chip">${L('Тест', 'Test', 'Тест')}</span>` : ''}
                  ${r.writing && r.writing.on ? `<span class="chip">${L('Письмо', 'Writing', 'Жазу')}</span>` : ''}
                  ${r.speaking && r.speaking.on ? `<span class="chip">${L('Спикинг', 'Speaking', 'Спикинг')}</span>` : ''}
                  ${st !== 'finished' && closeAtStr ? `<span class="chip mid">⏱ ${L('Закроется в', 'Closes at', 'Жабылады')} ${closeAtStr}</span>` : ''}
                  ${isT ? `<span class="chip">${E(groups)}</span><span class="chip ${st === 'finished' ? 'ac' : ''}">${L('Сдано', 'Submitted', 'Тапсырылды')}: ${submittedStudents}</span>` : ''}
                  ${isT && annulledList.length ? `<span class="chip low">${L('Аннулировано', 'Annulled', 'Жойылды')}: ${annulledList.length}</span>` : ''}
                </div>

                <div class="ses-card-foot">
                  ${isT ? (st === 'finished' ? `
                    <button type="button" class="btn pr-btn-main" data-ses-room="${E(r.id)}">
                      📊 ${L('Работы и оценки', 'Works & grades', 'Жұмыстар мен бағалар')} (${submittedStudents})
                    </button>
                    <button type="button" class="btn sec" data-ses-proctor="${E(r.id)}">
                      🎥 ${L('Записи и отчёт', 'Recordings & log', 'Жазбалар мен есеп')}
                    </button>
                  ` : `
                    <button type="button" class="btn pr-btn-main" data-ses-proctor="${E(r.id)}">
                      ${waitCnt ? `👥 ${L('Допуск и список', 'Admit students', 'Рұқсат және тізім')} (${waitCnt})` : `👁 ${L('Допуск и контроль', 'Control & lobby', 'Бақылау')}`}
                    </button>
                    <div style="display:flex;gap:8px;flex-wrap:wrap">
                      <button type="button" class="btn sec" data-ses-room="${E(r.id)}">${L('Работы', 'Room', 'Жұмыстар')}</button>
                      ${canToggle ? (st === 'active'
                        ? `<button type="button" class="btn danger" data-ses-toggle="${E(r.id)}" data-open="0">⏹ ${L('Завершить досрочно', 'End early', 'Мерзімінен бұрын жабу')}</button>`
                        : (st === 'scheduled'
                          ? `<button type="button" class="btn sec" data-ses-toggle="${E(r.id)}" data-open="1">${L('Открыть', 'Open', 'Ашу')}</button>`
                          : ''))
                        : ''
                      }
                    </div>
                  `) : `
                    <button type="button" class="btn pr-btn-main block" data-ses-room="${E(r.id)}" ${st !== 'active' && !studentDone ? 'disabled' : ''}>
                      ${studentDone ? '✓ ' + L('Сдано — открыть результат', 'Submitted — view result', 'Тапсырылды')
                        : st === 'active' ? L('Войти в сессию', 'Enter session', 'Сессияға кіру')
                        : stText}
                    </button>
                  `}
                </div>
              </article>
            `;
          }).join('')}
        </div>
      ` : `<div class="empty"><b>${L('Сессий пока нет', 'No sessions yet', 'Сессиялар әзірге жоқ')}</b></div>`}
    `;

    root.querySelectorAll('[data-sf]').forEach(b => {
      b.addEventListener('click', () => { statusFilter = b.dataset.sf; mount(); });
    });
    root.querySelector('#sesGroupSel')?.addEventListener('change', e => {
      groupFilter = e.target.value; mount();
    });
    root.querySelector('#sesGoPublish')?.addEventListener('click', () => global.go && global.go('publish'));
    root.querySelector('#sesGoBuilder')?.addEventListener('click', () => global.go && global.go('xbList'));
    root.querySelectorAll('[data-ses-proctor]').forEach(b => {
      b.addEventListener('click', () => global.go && global.go('proctor', { room: b.dataset.sesProctor }));
    });
    root.querySelectorAll('[data-ses-room]').forEach(b => {
      b.addEventListener('click', () => global.go && global.go('room', { id: b.dataset.sesRoom }));
    });
    root.querySelectorAll('[data-ses-toggle]').forEach(b => {
      b.addEventListener('click', () => {
        const roomId = b.dataset.sesToggle;
        const openNow = b.dataset.open === '1';
        const room = (global.D.rooms || []).find(x => x.id === roomId);
        if (!room || (room.ownerId && room.ownerId !== global.ME.id)) return;
        if (openNow) {
          room.open = true;
          room.startAt = Date.now() - 60_000;
          if (typeof global.syncPush === 'function') global.syncPush();
          if (typeof global.toast === 'function') global.toast(L('Сессия открыта', 'Session opened', 'Сессия ашылды'));
          mount();
          return;
        }
        const doClose = async () => {
          if (global.KUProctor && typeof global.KUProctor.manageLobby === 'function') {
            await global.KUProctor.manageLobby(room.id, 'end_session');
          } else {
            room.open = false;
            room.endAt = Date.now() - 1000;
            room.closedEarly = true;
            room.endedAt = Date.now();
            if (typeof global.syncPush === 'function') global.syncPush();
            if (typeof global.toast === 'function') global.toast(L('Сессия завершена досрочно', 'Session ended early', 'Сессия аяқталды'));
          }
          mount();
        };
        const title = L('Завершить сессию досрочно?', 'End session early?', 'Сессияны мерзімінен бұрын аяқтау керек пе?');
        const text = L('Сессия сразу исчезнет у студентов и останется у вас в истории как завершённая. Сданные работы сохранятся, а незавершённые части аннулируются.', 'The session will disappear for students and stay in your history as finished. Submitted works are kept; unsubmitted parts will be annulled.', 'Сессия студенттерден бірден жоғалады және тарихыңызда сақталады. Тапсырылған жұмыстар сақталады, аяқталмаған бөлімдер жойылады.');
        if (typeof global.ask === 'function') {
          global.ask(title, text, L('Завершить досрочно', 'End early', 'Аяқтау'), doClose, { danger: true });
        } else if (confirm(title + '\n\n' + text)) {
          doClose();
        }
      });
    });
  }

  global.KUSession = { vSession, mount };
})(window);
