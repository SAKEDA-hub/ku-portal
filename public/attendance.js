'use strict';
/* KU Portal — экран преподавателя «Посещаемость» (#/t/attendance).
 * Автоматически открывает текущую пару преподавателя (включая лекции сразу для нескольких групп),
 * даёт быструю перекличку карточками в стиле Anki («Нет» / «Есть» + свайп / стрелки + «Отменить»),
 * итоговый список с кнопкой «Здесь» рядом с ФИО (для опоздавших) и выгрузку в Excel (.xlsx).
 */
const ATT = {
  ctx: null,
  session: null,
  matchKind: '',
  students: [],
  marks: {},
  mode: 'cards', // 'cards' | 'list'
  index: 0,
  history: [],
  filter: 'all', // 'all' | 'absent' | 'present'
  groupFilter: '',
  q: '',
  pickerOpen: false,
  pickerGroups: [],
  saving: false,
  saveTimer: null,
  dirty: false,
  exporting: false,
  keyHandler: null,
};

function attLocalDateStr(d) {
  const dt = d || new Date();
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
function attLocalTimeStr(d) {
  const dt = d || new Date();
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}
function attSplitFio(fio) {
  const parts = String(fio || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { last: parts[0] || '—', rest: '' };
  return { last: parts[0], rest: parts.slice(1).join(' ') };
}
function attInitials(fio) {
  const parts = String(fio || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase();
  return (parts[0] || '?').slice(0, 2).toUpperCase();
}
function attCounts() {
  const total = ATT.students.length;
  let present = 0, absent = 0;
  for (const s of ATT.students) {
    const st = ATT.marks[s.id];
    if (st === 'present') present++;
    else if (st === 'absent') absent++;
  }
  return { total, present, absent, unmarked: Math.max(0, total - present - absent) };
}
function attUnbindKeys() {
  if (ATT.keyHandler) {
    document.removeEventListener('keydown', ATT.keyHandler);
    ATT.keyHandler = null;
  }
}

async function viewTAttendance() {
  stopPoll();
  attUnbindKeys();
  app.innerHTML = `${miniHead('Посещаемость')}<div id="pagebody" class="att-page"><div class="load">${t('Загрузка…')}</div></div>${navHTML()}`;
  const pb = document.getElementById('pagebody');
  const now = new Date();
  const day = (now.getDay() + 6) % 7;
  const time = attLocalTimeStr(now);
  const date = attLocalDateStr(now);

  try {
    const ctx = await api(`/teacher/attendance/context?day=${day}&time=${encodeURIComponent(time)}&date=${encodeURIComponent(date)}`);
    if (!pb.isConnected) return;
    ATT.ctx = ctx;
    ATT.pickerOpen = false;
    ATT.filter = 'all';
    ATT.groupFilter = '';
    ATT.q = '';
    ATT.history = [];
    if (!ctx.groups.length) {
      pb.innerHTML = `<div class="card next-empty">${t('За вами пока не закреплены группы. Их назначает администратор портала.')}</div>`;
      return;
    }
    if (!ctx.suggested) {
      ATT.pickerOpen = true;
      ATT.pickerGroups = [ctx.groups[0].group];
      ATT.session = { date, subjectId: ctx.subjects[0] ? ctx.subjects[0].id : '', subject: ctx.subjects[0] ? ctx.subjects[0].name : '', type: '', start: '', end: '', room: '', slotKey: '', groups: [ctx.groups[0].group] };
      ATT.matchKind = 'manual';
      await loadAttSession(ATT.session);
      return;
    }
    ATT.matchKind = ctx.suggested.matchKind || '';
    await loadAttSession({
      date: ctx.date || date,
      subjectId: ctx.suggested.subjectId || '',
      subject: ctx.suggested.subject || '',
      type: ctx.suggested.type || '',
      start: ctx.suggested.start || '',
      end: ctx.suggested.end || '',
      room: ctx.suggested.room || '',
      slotKey: ctx.suggested.slotKey || '',
      groups: ctx.suggested.groups || [],
    });
  } catch (e) {
    if (pb.isConnected) pb.innerHTML = `<div class="load">${esc(e.message)}</div>`;
  }
}

async function loadAttSession(cfg) {
  const pb = document.getElementById('pagebody');
  if (!pb || !pb.isConnected) return;
  const qs = new URLSearchParams({
    date: cfg.date || attLocalDateStr(),
    subjectId: cfg.subjectId || '',
    groups: (cfg.groups || []).join(','),
    slotKey: cfg.slotKey || '',
    type: cfg.type || '',
    start: cfg.start || '',
    end: cfg.end || '',
    room: cfg.room || '',
  });
  pb.innerHTML = `<div class="load">${t('Загрузка…')}</div>`;
  try {
    const res = await api('/teacher/attendance/session?' + qs.toString());
    if (!pb.isConnected) return;
    ATT.session = res.session;
    ATT.students = res.students || [];
    ATT.marks = {};
    for (const s of ATT.students) {
      if (s.status === 'present' || s.status === 'absent') ATT.marks[s.id] = s.status;
    }
    ATT.pickerGroups = [...(ATT.session.groups || [])];
    ATT.history = [];
    ATT.filter = 'all';
    ATT.groupFilter = '';
    ATT.q = '';
    ATT.dirty = false;
    const firstUnmarked = ATT.students.findIndex((s) => !ATT.marks[s.id]);
    if (!ATT.students.length) {
      ATT.mode = 'list';
      ATT.index = 0;
    } else if (firstUnmarked >= 0) {
      ATT.mode = 'cards';
      ATT.index = firstUnmarked;
    } else {
      ATT.mode = 'list';
      ATT.index = 0;
    }
    renderAttendance();
    bindAttKeys();
  } catch (e) {
    if (pb.isConnected) pb.innerHTML = `<div class="card next-empty">${esc(e.message)}</div>`;
  }
}

function bindAttKeys() {
  attUnbindKeys();
  ATT.keyHandler = (e) => {
    const pb = document.getElementById('pagebody');
    if (!pb || !pb.classList.contains('att-page')) { attUnbindKeys(); return; }
    if (ATT.mode !== 'cards' || ATT.pickerOpen) return;
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    if (e.key === 'ArrowRight' || e.key === '1') { e.preventDefault(); markCurrentAnki('present'); }
    else if (e.key === 'ArrowLeft' || e.key === '2') { e.preventDefault(); markCurrentAnki('absent'); }
    else if (e.key === 'Backspace' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z')) {
      if (ATT.history.length) { e.preventDefault(); undoAnkiMark(); }
    }
  };
  document.addEventListener('keydown', ATT.keyHandler);
}

function scheduleAttSave(immediate) {
  ATT.dirty = true;
  if (ATT.saveTimer) { clearTimeout(ATT.saveTimer); ATT.saveTimer = null; }
  const run = async () => {
    if (!ATT.session) return;
    ATT.saving = true;
    updateAttSaveStatus();
    try {
      const res = await api('/teacher/attendance/save', {
        method: 'POST',
        body: {
          date: ATT.session.date,
          subjectId: ATT.session.subjectId,
          type: ATT.session.type,
          start: ATT.session.start,
          end: ATT.session.end,
          room: ATT.session.room,
          slotKey: ATT.session.slotKey,
          groups: ATT.session.groups,
          marks: ATT.marks,
        },
      });
      if (ATT.session && res) {
        ATT.session.id = res.id;
        ATT.session.updatedAt = res.updatedAt;
      }
      ATT.dirty = false;
    } catch (e) {
      toast(e.message, true);
    } finally {
      ATT.saving = false;
      updateAttSaveStatus();
    }
  };
  if (immediate) return run();
  ATT.saveTimer = setTimeout(run, 350);
}

function updateAttSaveStatus() {
  const el = document.getElementById('attSaveSt');
  if (!el) return;
  if (ATT.saving) el.textContent = t('Сохранение…');
  else if (ATT.dirty) el.textContent = t('Не сохранено');
  else if (ATT.session && ATT.session.updatedAt) el.textContent = t('Сохранено');
  else el.textContent = '';
}

async function downloadAttendanceExcel() {
  if (!ATT.session || ATT.exporting) return;
  ATT.exporting = true;
  const btn = document.getElementById('attExportBtn');
  if (btn) btn.disabled = true;
  try {
    if (ATT.dirty || ATT.saveTimer) {
      await scheduleAttSave(true);
    }
    const qs = new URLSearchParams({
      date: ATT.session.date || attLocalDateStr(),
      subjectId: ATT.session.subjectId || '',
      groups: (ATT.session.groups || []).join(','),
      slotKey: ATT.session.slotKey || '',
      type: ATT.session.type || '',
      start: ATT.session.start || '',
      end: ATT.session.end || '',
      room: ATT.session.room || '',
    });
    const r = await fetch(API_BASE + '/api/teacher/attendance/export?' + qs.toString(), {
      headers: S.token ? { Authorization: 'Bearer ' + S.token } : {},
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({ error: 'Ошибка сервера' }));
      throw new Error(t(err.error || 'Ошибка сервера'));
    }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const cleanSubj = String(tv(ATT.session.subject || 'attendance')).replace(/[\\/:*?"<>|]/g, '_');
    a.download = `Посещаемость_${cleanSubj}_${ATT.session.date}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast(t('Таблица Excel скачана'));
  } catch (e) {
    toast(e.message, true);
  } finally {
    ATT.exporting = false;
    const b = document.getElementById('attExportBtn');
    if (b) b.disabled = false;
  }
}

function attMatchBadgeHTML() {
  const s = ATT.session;
  if (!s) return '';
  const timeTxt = s.start && s.end ? `${s.start}–${s.end}` : '';
  if (ATT.matchKind === 'live') {
    return `<span class="badge ok att-live-badge"><i class="att-live-dot"></i>${t('Идёт сейчас')}${timeTxt ? ' · ' + esc(timeTxt) : ''}</span>`;
  }
  if (ATT.matchKind === 'upcoming') {
    return `<span class="badge">${t('Следующая пара')}${timeTxt ? ' · ' + esc(timeTxt) : ''}</span>`;
  }
  return `<span class="badge">${esc(fmtDay(s.date))}${timeTxt ? ' · ' + esc(timeTxt) : ''}</span>`;
}

function attPickerHTML() {
  const ctx = ATT.ctx;
  const s = ATT.session;
  if (!ctx || !s || !ATT.pickerOpen) return '';
  const slotsHTML = ctx.slots && ctx.slots.length
    ? `<div class="att-pk-lbl">${t('Пары из расписания')}</div>
       <div class="att-slots">${ctx.slots.map((sl, i) => {
         const active = sl.slotKey && s.slotKey === sl.slotKey;
         const tag = sl.live ? t('Сейчас') : sl.upcoming ? t('Сегодня') : weekdayName(sl.day);
         return `<button type="button" class="att-slot ${active ? 'on' : ''}" data-slot-idx="${i}">
           <div class="att-slot-top"><b>${esc(tv(sl.subject))}${sl.type ? ` (${esc(tv(sl.type))})` : ''}</b><span>${esc(tag)} · ${esc(sl.start)}–${esc(sl.end)}</span></div>
           <div class="att-slot-grps">${sl.groups.map((g) => `<span class="att-grp-chip">${esc(g)}</span>`).join('')}<small>${esc(t('Студентов: {n}', { n: sl.studentCount }))}</small></div>
         </button>`;
       }).join('')}</div>`
    : '';
  const grpChecks = ctx.groups.map((g) => {
    const on = ATT.pickerGroups.includes(g.group);
    return `<button type="button" class="chip ${on ? 'on' : ''}" data-pk-grp="${esc(g.group)}">${esc(g.group)}<small>${g.students}</small></button>`;
  }).join('');
  const recentHTML = ctx.recent && ctx.recent.length
    ? `<div class="att-pk-lbl">${t('Недавние переклички')}</div>
       <div class="att-recent">${ctx.recent.slice(0, 5).map((r, i) => `
         <button type="button" class="lstrow" data-rec-idx="${i}">
           <div><b>${esc(tv(r.subject))}</b><div class="tx">${esc(fmtDay(r.date))} · ${esc(r.groups.join(', '))}</div></div>
           <div class="r">${t('Есть')}: ${r.present} · ${t('Нет')}: ${r.absent}</div>
         </button>`).join('')}</div>`
    : '';

  return `<div class="card att-picker">
    ${slotsHTML}
    <div class="att-pk-lbl">${t('Или выберите вручную (можно несколько групп для лекции)')}</div>
    <div class="att-pk-grid">
      <div>
        <label class="lbl" for="attSubjSel">${t('Предмет')}</label>
        <select class="inp" id="attSubjSel">${ctx.subjects.map((sub) => `<option value="${esc(sub.id)}"${sub.id === s.subjectId ? ' selected' : ''}>${esc(tv(sub.name))}</option>`).join('')}</select>
      </div>
      <div>
        <label class="lbl" for="attDateInp">${t('Дата')}</label>
        <input class="inp" type="date" id="attDateInp" value="${esc(s.date)}">
      </div>
    </div>
    <label class="lbl">${t('Группы на паре')}</label>
    <div class="tg-groups att-pk-grps">${grpChecks}</div>
    <div class="row2" style="margin-top:12px">
      <button type="button" class="btn ghost" id="attPkCancel">${t('Закрыть')}</button>
      <button type="button" class="btn pri" id="attPkApply">${t('Открыть перекличку')}</button>
    </div>
    ${recentHTML}
  </div>`;
}

function attAnkiHTML() {
  const c = attCounts();
  if (!ATT.students.length) {
    return `<div class="card next-empty">${t('В выбранных группах пока нет студентов.')}</div>`;
  }
  const st = ATT.students[ATT.index];
  if (!st) {
    ATT.mode = 'list';
    return attListHTML();
  }
  const doneCount = c.present + c.absent;
  const pct = c.total ? Math.round((doneCount / c.total) * 100) : 0;
  const nm = attSplitFio(st.fio);
  const curMark = ATT.marks[st.id] || null;
  const remain = ATT.students.length - ATT.index - 1;
  return `
    <div class="att-anki">
      <div class="att-prog-head">
        <span class="att-prog-step">${esc(t('Карточка {i} из {n}', { i: ATT.index + 1, n: c.total }))}</span>
        <div class="att-prog-pills">
          <span class="att-mini ok">${t('Есть')}: <b>${c.present}</b></span>
          <span class="att-mini bad">${t('Нет')}: <b>${c.absent}</b></span>
          ${ATT.history.length ? `<button type="button" class="att-undo" id="attUndoBtn">${svg('undo')}<span>${t('Назад')}</span></button>` : ''}
        </div>
      </div>
      <div class="att-prog-bar"><i style="width:${pct}%"></i></div>

      <div class="att-deck" id="attDeck">
        ${remain >= 2 ? '<div class="att-ghost att-ghost-2" aria-hidden="true"></div>' : ''}
        ${remain >= 1 ? '<div class="att-ghost att-ghost-1" aria-hidden="true"></div>' : ''}
        <div class="card att-card" id="attCard">
          <div class="att-stamp ok" id="attStampOk">${t('Есть')}</div>
          <div class="att-stamp bad" id="attStampBad">${t('Нет')}</div>
          <div class="att-card-top">
            <span class="att-card-grp">${esc(st.group)}</span>
            <span class="att-card-idx">#${ATT.index + 1} / ${c.total}</span>
          </div>
          <div class="att-card-body">
            <div class="att-ava">${esc(attInitials(st.fio))}</div>
            <div class="att-fio-last">${esc(nm.last)}</div>
            ${nm.rest ? `<div class="att-fio-rest">${esc(nm.rest)}</div>` : ''}
            ${curMark ? `<span class="badge ${curMark === 'present' ? 'ok' : 'bad'} att-prev-mark">${curMark === 'present' ? t('Отмечен: Есть') : t('Отмечен: Нет')}</span>` : ''}
          </div>
          <div class="att-card-hint">${t('Свайп или ← Нет · Есть →')}</div>
        </div>
      </div>

      <div class="att-actions">
        <button type="button" class="att-btn bad" id="attBtnNo">${svg('x')}<span>${t('Нет')}</span></button>
        <button type="button" class="att-btn ok" id="attBtnYes">${svg('check')}<span>${t('Есть')}</span></button>
      </div>
    </div>`;
}

function attListHTML() {
  const c = attCounts();
  const pct = c.total ? Math.round((c.present / c.total) * 100) : 0;
  const groups = (ATT.session && ATT.session.groups) || [];
  const rows = ATT.students.filter((s) => {
    const st = ATT.marks[s.id] || null;
    if (ATT.filter === 'present' && st !== 'present') return false;
    if (ATT.filter === 'absent' && st !== 'absent') return false;
    if (ATT.groupFilter && s.group !== ATT.groupFilter) return false;
    if (ATT.q && !s.fio.toLowerCase().includes(ATT.q)) return false;
    return true;
  });

  const grpChips = groups.length > 1
    ? `<div class="att-grp-filter">
        <button type="button" class="chip ${!ATT.groupFilter ? 'on' : ''}" data-gf="">${t('Все группы')}</button>
        ${groups.map((g) => `<button type="button" class="chip ${ATT.groupFilter === g ? 'on' : ''}" data-gf="${esc(g)}">${esc(g)}</button>`).join('')}
      </div>`
    : '';

  return `
    <div class="card att-sum">
      <div class="att-sum-grid">
        <div class="att-stat"><b>${c.total}</b><span>${t('Всего')}</span></div>
        <div class="att-stat ok"><b>${c.present}</b><span>${t('Есть')} (${pct}%)</span></div>
        <div class="att-stat bad"><b>${c.absent}</b><span>${t('Нет')}</span></div>
      </div>
      <div class="att-prog-bar" style="margin:12px 0 14px"><i style="width:${pct}%"></i></div>
      <div class="row2">
        <button type="button" class="btn pri" id="attExportBtn"${ATT.exporting ? ' disabled' : ''}>${svg('download')}${t('Скачать Excel (.xlsx)')}</button>
        <button type="button" class="btn ghost" id="attRestartCards">${svg('clipboard')}${c.unmarked ? t('Продолжить карточки ({n})', { n: c.unmarked }) : t('Пройти карточки')}</button>
      </div>
    </div>

    <div class="att-controls">
      <div class="tabs att-filter-tabs">
        <button type="button" class="${ATT.filter === 'all' ? 'on' : ''}" data-af="all">${t('Все')} (${c.total})</button>
        <button type="button" class="${ATT.filter === 'absent' ? 'on' : ''}" data-af="absent">${t('Нет')} (${c.absent})</button>
        <button type="button" class="${ATT.filter === 'present' ? 'on' : ''}" data-af="present">${t('Есть')} (${c.present})</button>
      </div>
      ${grpChips}
      ${ATT.students.length > 5 ? `<input class="inp att-search" id="attSearch" placeholder="${t('Поиск студента по ФИО')}" autocomplete="off" value="${esc(ATT.q)}">` : ''}
    </div>

    <div class="att-list">
      ${rows.length ? rows.map((s) => {
        const st = ATT.marks[s.id] || null;
        const badgeCls = st === 'present' ? 'ok' : st === 'absent' ? 'bad' : '';
        const badgeTxt = st === 'present' ? t('Есть') : st === 'absent' ? t('Нет') : t('Не отмечен');
        return `<div class="card att-row ${st || 'unmarked'}">
          <div class="att-row-info">
            <div class="att-row-fio">${esc(s.fio)}</div>
            <div class="att-row-meta">
              <span class="att-grp-chip">${esc(s.group)}</span>
              <span class="badge ${badgeCls}">${badgeTxt}</span>
            </div>
          </div>
          <div class="att-row-act">
            ${st === 'present'
              ? `<button type="button" class="att-tog bad" data-toggle-sid="${esc(s.id)}" data-to="absent">${svg('x')}<span>${t('Нет')}</span></button>`
              : `<button type="button" class="att-tog ok" data-toggle-sid="${esc(s.id)}" data-to="present">${svg('check')}<span>${t('Здесь')}</span></button>`}
          </div>
        </div>`;
      }).join('') : `<div class="card next-empty">${t('Никого не найдено.')}</div>`}
    </div>`;
}

function renderAttendance() {
  const pb = document.getElementById('pagebody');
  const s = ATT.session;
  if (!pb || !s) return;
  const c = attCounts();
  const multiGrp = (s.groups || []).length > 1;
  pb.innerHTML = `
    <div class="card att-ctx">
      <div class="att-ctx-top">
        ${attMatchBadgeHTML()}
        <span class="att-save-st" id="attSaveSt">${ATT.saving ? t('Сохранение…') : (s.updatedAt && !ATT.dirty ? t('Сохранено') : '')}</span>
      </div>
      <div class="att-ctx-subj">${esc(tv(s.subject || 'Занятие'))}${s.type ? ` <span class="att-ctx-type">· ${esc(tv(s.type))}</span>` : ''}</div>
      <div class="att-ctx-meta">
        <div class="att-ctx-grps">
          ${(s.groups || []).map((g) => `<span class="att-grp-chip">${esc(g)}</span>`).join('')}
          ${multiGrp ? `<span class="tx">${esc(t('{n} группы', { n: s.groups.length }))}</span>` : ''}
          ${s.room ? `<span class="tx">· ${esc(s.room)}</span>` : ''}
        </div>
        <button type="button" class="btn ghost sm att-ctx-chg" id="attChangeBtn">${ATT.pickerOpen ? t('Свернуть') : t('Сменить пару')}</button>
      </div>
    </div>

    ${attPickerHTML()}

    <div class="att-mode-bar">
      <div class="tabs att-mode-tabs">
        <button type="button" class="${ATT.mode === 'cards' ? 'on' : ''}" data-att-mode="cards">${t('Карточки')}${c.unmarked ? ` (${c.unmarked})` : ''}</button>
        <button type="button" class="${ATT.mode === 'list' ? 'on' : ''}" data-att-mode="list">${t('Список')} (${c.total})</button>
      </div>
      ${ATT.mode === 'cards' && c.total ? `<button type="button" class="btn ghost sm att-top-xls" id="attExportBtn" title="${t('Скачать Excel (.xlsx)')}">${svg('download')}<span>Excel</span></button>` : ''}
    </div>

    <div id="attBody">${ATT.mode === 'cards' ? attAnkiHTML() : attListHTML()}</div>`;

  bindAttendanceEvents(pb);
}

function markCurrentAnki(status, animateDir) {
  const st = ATT.students[ATT.index];
  if (!st) return;
  const prev = ATT.marks[st.id] || null;
  ATT.history.push({ index: ATT.index, id: st.id, prev });
  ATT.marks[st.id] = status;
  scheduleAttSave(false);

  const advance = () => {
    const nextUnmarked = ATT.students.findIndex((x, i) => i > ATT.index && !ATT.marks[x.id]);
    if (nextUnmarked >= 0) {
      ATT.index = nextUnmarked;
    } else if (ATT.index + 1 < ATT.students.length) {
      ATT.index += 1;
    } else {
      const anyLeft = ATT.students.findIndex((x) => !ATT.marks[x.id]);
      if (anyLeft >= 0) {
        ATT.index = anyLeft;
      } else {
        ATT.mode = 'list';
        scheduleAttSave(true);
        toast(t('Перекличка завершена — можно изменить статусы или скачать Excel'));
      }
    }
    renderAttendance();
  };

  const card = document.getElementById('attCard');
  const reduced = document.documentElement.hasAttribute('data-still');
  if (card && !reduced) {
    const dir = animateDir || (status === 'present' ? 'right' : 'left');
    card.classList.add(dir === 'right' ? 'fly-right' : 'fly-left');
    setTimeout(advance, 170);
  } else {
    advance();
  }
}

function undoAnkiMark() {
  const last = ATT.history.pop();
  if (!last) return;
  if (last.prev) ATT.marks[last.id] = last.prev;
  else delete ATT.marks[last.id];
  ATT.index = last.index;
  ATT.mode = 'cards';
  scheduleAttSave(false);
  renderAttendance();
}

function bindCardSwipe() {
  const card = document.getElementById('attCard');
  if (!card) return;
  let startX = 0, startY = 0, dx = 0, dragging = false, locked = false;
  const stOk = document.getElementById('attStampOk');
  const stBad = document.getElementById('attStampBad');

  card.addEventListener('pointerdown', (e) => {
    if (e.button && e.button !== 0) return;
    startX = e.clientX; startY = e.clientY; dx = 0; dragging = true; locked = false;
    card.classList.add('dragging');
    try { card.setPointerCapture(e.pointerId); } catch {}
  });
  card.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const mx = e.clientX - startX;
    const my = e.clientY - startY;
    if (!locked) {
      if (Math.abs(my) > Math.abs(mx) && Math.abs(my) > 10) {
        dragging = false; card.classList.remove('dragging'); return;
      }
      if (Math.abs(mx) > 8) locked = true;
    }
    if (!locked) return;
    dx = mx;
    const rot = Math.max(-14, Math.min(14, dx / 18));
    card.style.transform = `translateX(${dx}px) rotate(${rot}deg)`;
    const ratio = Math.min(1, Math.abs(dx) / 90);
    if (stOk) stOk.style.opacity = dx > 12 ? String(ratio) : '0';
    if (stBad) stBad.style.opacity = dx < -12 ? String(ratio) : '0';
  });
  const finish = () => {
    if (!dragging) return;
    dragging = false;
    card.classList.remove('dragging');
    if (dx > 75) { markCurrentAnki('present', 'right'); return; }
    if (dx < -75) { markCurrentAnki('absent', 'left'); return; }
    card.style.transform = '';
    if (stOk) stOk.style.opacity = '0';
    if (stBad) stBad.style.opacity = '0';
  };
  card.addEventListener('pointerup', finish);
  card.addEventListener('pointercancel', finish);
}

function bindAttendanceEvents(pb) {
  const chg = pb.querySelector('#attChangeBtn');
  if (chg) chg.onclick = () => { ATT.pickerOpen = !ATT.pickerOpen; renderAttendance(); };

  pb.querySelectorAll('[data-att-mode]').forEach((b) => {
    b.onclick = () => {
      const next = b.dataset.attMode;
      if (next === 'cards' && ATT.students.length) {
        const firstUnmarked = ATT.students.findIndex((s) => !ATT.marks[s.id]);
        ATT.index = firstUnmarked >= 0 ? firstUnmarked : 0;
      }
      ATT.mode = next;
      renderAttendance();
    };
  });

  const exp = pb.querySelector('#attExportBtn');
  if (exp) exp.onclick = () => downloadAttendanceExcel();

  const restart = pb.querySelector('#attRestartCards');
  if (restart) {
    restart.onclick = () => {
      const firstUnmarked = ATT.students.findIndex((s) => !ATT.marks[s.id]);
      ATT.index = firstUnmarked >= 0 ? firstUnmarked : 0;
      ATT.mode = 'cards';
      renderAttendance();
    };
  }

  const btnYes = pb.querySelector('#attBtnYes');
  const btnNo = pb.querySelector('#attBtnNo');
  const btnUndo = pb.querySelector('#attUndoBtn');
  if (btnYes) btnYes.onclick = () => { btnYes.blur(); markCurrentAnki('present', 'right'); };
  if (btnNo) btnNo.onclick = () => { btnNo.blur(); markCurrentAnki('absent', 'left'); };
  if (btnUndo) btnUndo.onclick = () => { btnUndo.blur(); undoAnkiMark(); };
  if (ATT.mode === 'cards') bindCardSwipe();

  pb.querySelectorAll('[data-af]').forEach((b) => {
    b.onclick = () => { ATT.filter = b.dataset.af; renderAttendance(); };
  });
  pb.querySelectorAll('[data-gf]').forEach((b) => {
    b.onclick = () => { ATT.groupFilter = b.dataset.gf; renderAttendance(); };
  });
  const srch = pb.querySelector('#attSearch');
  if (srch) {
    srch.oninput = (e) => {
      ATT.q = e.target.value.trim().toLowerCase();
      const body = pb.querySelector('#attBody');
      if (body) {
        body.innerHTML = attListHTML();
        bindAttendanceEvents(pb);
        const again = pb.querySelector('#attSearch');
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      }
    };
  }

  pb.querySelectorAll('[data-toggle-sid]').forEach((b) => {
    b.onclick = () => {
      const sid = b.dataset.toggleSid;
      const to = b.dataset.to;
      ATT.marks[sid] = to;
      scheduleAttSave(true);
      renderAttendance();
    };
  });

  // Смена пары / групп
  pb.querySelectorAll('[data-slot-idx]').forEach((b) => {
    b.onclick = () => {
      const sl = ATT.ctx && ATT.ctx.slots[Number(b.dataset.slotIdx)];
      if (!sl) return;
      ATT.pickerOpen = false;
      ATT.matchKind = sl.live ? 'live' : sl.upcoming ? 'upcoming' : 'scheduled';
      loadAttSession({
        date: (ATT.session && ATT.session.date) || attLocalDateStr(),
        subjectId: sl.subjectId,
        subject: sl.subject,
        type: sl.type,
        start: sl.start,
        end: sl.end,
        room: sl.room,
        slotKey: sl.slotKey,
        groups: sl.groups,
      });
    };
  });
  pb.querySelectorAll('[data-rec-idx]').forEach((b) => {
    b.onclick = () => {
      const r = ATT.ctx && ATT.ctx.recent[Number(b.dataset.recIdx)];
      if (!r) return;
      ATT.pickerOpen = false;
      ATT.matchKind = 'scheduled';
      loadAttSession({
        date: r.date,
        subjectId: r.subjectId,
        subject: r.subject,
        type: r.type,
        start: r.start,
        end: r.end,
        room: r.room,
        slotKey: r.slotKey,
        groups: r.groups,
      });
    };
  });
  pb.querySelectorAll('[data-pk-grp]').forEach((b) => {
    b.onclick = () => {
      const g = b.dataset.pkGrp;
      const i = ATT.pickerGroups.indexOf(g);
      if (i >= 0) ATT.pickerGroups.splice(i, 1);
      else ATT.pickerGroups.push(g);
      b.classList.toggle('on', ATT.pickerGroups.includes(g));
    };
  });
  const pkCancel = pb.querySelector('#attPkCancel');
  if (pkCancel) pkCancel.onclick = () => { ATT.pickerOpen = false; renderAttendance(); };
  const pkApply = pb.querySelector('#attPkApply');
  if (pkApply) {
    pkApply.onclick = () => {
      if (!ATT.pickerGroups.length) { toast(t('Выберите хотя бы одну доступную группу'), true); return; }
      const subjId = (pb.querySelector('#attSubjSel') && pb.querySelector('#attSubjSel').value) || '';
      const dateVal = (pb.querySelector('#attDateInp') && pb.querySelector('#attDateInp').value) || attLocalDateStr();
      ATT.pickerOpen = false;
      ATT.matchKind = 'manual';
      loadAttSession({
        date: dateVal,
        subjectId: subjId,
        type: '',
        start: '',
        end: '',
        room: '',
        slotKey: '',
        groups: [...ATT.pickerGroups],
      });
    };
  }
}
