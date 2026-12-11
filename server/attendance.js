'use strict';
/*
 * Посещаемость занятий (преподаватель):
 *   GET  /api/teacher/attendance/context — расписание преподавателя (с объединением одновременных лекций нескольких групп)
 *                                          и автоопределение текущей / ближайшей пары;
 *   GET  /api/teacher/attendance/session — список студентов выбранных групп + сохранённые отметки за дату/пару;
 *   POST /api/teacher/attendance/save    — сохранение отметок («present» / «absent»);
 *   GET  /api/teacher/attendance/export  — выгрузка ведомости посещаемости в формате Excel (.xlsx, без внешних пакетов).
 */
const zlib = require('node:zlib');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/* ---------- Минимальный генератор настоящего Excel .xlsx (OOXML ZIP, без зависимостей) ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const deflated = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, deflated);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(deflated.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + deflated.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function xmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

function colRef(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildAttendanceXlsx({ subject, type, date, timeRange, room, groups, teacher, students }) {
  const present = students.filter((s) => s.status === 'present').length;
  const absent = students.filter((s) => s.status === 'absent').length;
  const unmarked = students.length - present - absent;
  const pct = students.length ? Math.round((present / students.length) * 100) : 0;

  const metaParts = [
    `Дата: ${date}`,
    timeRange ? `Время: ${timeRange}` : '',
    room ? `Аудитория: ${room}` : '',
    groups.length ? `Группы: ${groups.join(', ')}` : '',
    teacher ? `Преподаватель: ${teacher}` : '',
  ].filter(Boolean);

  const summaryParts = [
    `Всего: ${students.length}`,
    `Присутствуют: ${present} (${pct}%)`,
    `Отсутствуют: ${absent}`,
    unmarked ? `Не отмечены: ${unmarked}` : '',
  ].filter(Boolean);

  // Стили: 0=обычный, 1=заголовок листа, 2=подзаголовок/итог, 3=шапка таблицы, 4=обычная ячейка с рамкой,
  // 5=присутствует (зелёный), 6=отсутствует (красный), 7=не отмечен (серый), 8=центр с рамкой
  const rows = [
    { cells: [{ v: `Посещаемость — ${subject}${type ? ` (${type})` : ''}`, s: 1 }] },
    { cells: [{ v: metaParts.join(' · '), s: 2 }] },
    { cells: [{ v: summaryParts.join(' · '), s: 2 }] },
    { cells: [] },
    {
      cells: [
        { v: '№', s: 3 },
        { v: 'ФИО', s: 3 },
        { v: 'Группа', s: 3 },
        { v: 'Статус', s: 3 },
      ],
    },
    ...students.map((st, idx) => {
      const label = st.status === 'present' ? 'Присутствует'
        : st.status === 'absent' ? 'Отсутствует' : 'Не отмечен';
      const stStyle = st.status === 'present' ? 5 : st.status === 'absent' ? 6 : 7;
      return {
        cells: [
          { v: idx + 1, num: true, s: 8 },
          { v: st.fio || '', s: 4 },
          { v: st.group || '', s: 8 },
          { v: label, s: stStyle },
        ],
      };
    }),
  ];

  const sheetRowsXml = rows.map((row, rIdx) => {
    const rNum = rIdx + 1;
    if (!row.cells.length) return `<row r="${rNum}"/>`;
    const cellsXml = row.cells.map((cell, cIdx) => {
      const ref = `${colRef(cIdx)}${rNum}`;
      const stAttr = cell.s ? ` s="${cell.s}"` : '';
      if (cell.num) return `<c r="${ref}"${stAttr}><v>${Number(cell.v)}</v></c>`;
      return `<c r="${ref}" t="inlineStr"${stAttr}><is><t>${xmlEsc(cell.v)}</t></is></c>`;
    }).join('');
    return `<row r="${rNum}">${cellsXml}</row>`;
  }).join('');

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols>
    <col min="1" max="1" width="6" customWidth="1"/>
    <col min="2" max="2" width="38" customWidth="1"/>
    <col min="3" max="3" width="18" customWidth="1"/>
    <col min="4" max="4" width="18" customWidth="1"/>
  </cols>
  <sheetData>${sheetRowsXml}</sheetData>
  <mergeCells count="3">
    <mergeCell ref="A1:D1"/>
    <mergeCell ref="A2:D2"/>
    <mergeCell ref="A3:D3"/>
  </mergeCells>
</worksheet>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="6">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="14"/><color rgb="FF17202B"/><name val="Calibri"/></font>
    <font><sz val="10"/><color rgb="FF4B5563"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF166534"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF991B1B"/><name val="Calibri"/></font>
  </fonts>
  <fills count="6">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF05A4BA"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEE2E2"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF3F4F6"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFD1D5DB"/></left>
      <right style="thin"><color rgb="FFD1D5DB"/></right>
      <top style="thin"><color rgb="FFD1D5DB"/></top>
      <bottom style="thin"><color rgb="FFD1D5DB"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="9">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Посещаемость" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return buildZip([
    { name: '[Content_Types].xml', content: contentTypesXml },
    { name: '_rels/.rels', content: rootRelsXml },
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: wbRelsXml },
    { name: 'xl/styles.xml', content: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', content: sheetXml },
  ]);
}

function toMinutes(hm) {
  if (!HM_RE.test(String(hm || ''))) return -1;
  const [h, m] = String(hm).split(':').map(Number);
  return h * 60 + m;
}

function canonicalGroups(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((g) => String(g || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru'));
}

function createAttendance(ctx) {
  const { getDB, saveDB, ok, bad, audit, nid, subjName, teacherFio, teacherGroups, WEEKDAYS } = ctx;

  function allowedGroupsFor(db, u) {
    const set = new Set(teacherGroups(u));
    db.schedule.filter((r) => r.teacherId === u.id && r.group).forEach((r) => set.add(r.group));
    return [...set].sort((a, b) => a.localeCompare(b, 'ru'));
  }

  // Объединяем одновременные занятия преподавателя (например, лекция на 3 группы в одно и то же время)
  function buildSlots(db, u, curDay, curMin) {
    const byKey = new Map();
    const rows = db.schedule.filter((r) => r.teacherId === u.id);
    for (const r of rows) {
      const key = `${r.day}|${r.start}|${r.end}|${r.subjectId}|${r.type || ''}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          slotKey: key,
          subjectId: r.subjectId,
          subject: subjName(r.subjectId),
          type: r.type || '',
          day: Number(r.day),
          dayName: WEEKDAYS[Number(r.day)] || '',
          start: r.start || '',
          end: r.end || '',
          room: r.room || '',
          groups: [],
        });
      }
      const slot = byKey.get(key);
      if (r.group && !slot.groups.includes(r.group)) slot.groups.push(r.group);
      if (!slot.room && r.room) slot.room = r.room;
    }
    const slots = [...byKey.values()].map((s) => {
      s.groups = canonicalGroups(s.groups);
      const sMin = toMinutes(s.start);
      const eMin = toMinutes(s.end);
      s.live = curDay === s.day && curMin >= 0 && sMin >= 0 && eMin >= 0 && curMin >= sMin && curMin <= eMin;
      s.upcoming = curDay === s.day && curMin >= 0 && sMin >= 0 && sMin > curMin;
      s.studentCount = db.users.filter((x) => x.role === 'student' && s.groups.includes(x.group)).length;
      return s;
    }).sort((a, b) => a.day - b.day || a.start.localeCompare(b.start) || a.subject.localeCompare(b.subject, 'ru'));
    return slots;
  }

  function findRecord(db, teacherId, date, subjectId, groups, slotKey) {
    const list = Array.isArray(db.attendance) ? db.attendance : [];
    const gKey = canonicalGroups(groups).join('|');
    if (slotKey) {
      const exact = list.find((r) => r.teacherId === teacherId && r.date === date && r.slotKey === slotKey && canonicalGroups(r.groups).join('|') === gKey);
      if (exact) return exact;
    }
    return list.find((r) => r.teacherId === teacherId && r.date === date && r.subjectId === subjectId && canonicalGroups(r.groups).join('|') === gKey) || null;
  }

  function resolveStudents(db, groups) {
    const gSet = new Set(groups);
    return db.users
      .filter((x) => x.role === 'student' && gSet.has(x.group))
      .sort((a, b) => String(a.group || '').localeCompare(String(b.group || ''), 'ru') || String(a.fio || '').localeCompare(String(b.fio || ''), 'ru'));
  }

  return async function handle(p, req, res, u, body, url) {
    if (!p.startsWith('/api/teacher/attendance')) return false;
    if (u.role !== 'teacher') return bad(res, 403, 'Доступно только преподавателю');
    const db = getDB();
    const today = new Date().toISOString().slice(0, 10);

    if (p === '/api/teacher/attendance/context' && req.method === 'GET') {
      const dateParam = String(url.searchParams.get('date') || '').trim();
      const date = DATE_RE.test(dateParam) ? dateParam : today;
      const now = new Date();
      const rawDay = url.searchParams.get('day');
      const curDay = (rawDay !== null && rawDay !== '' && Number.isInteger(Number(rawDay)) && Number(rawDay) >= 0 && Number(rawDay) <= 6)
        ? Number(rawDay)
        : (now.getDay() + 6) % 7;
      const rawTime = String(url.searchParams.get('time') || '').trim();
      const curTime = HM_RE.test(rawTime)
        ? rawTime
        : `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const curMin = toMinutes(curTime);

      const subjects = db.subjects
        .filter((s) => s.teacherId === u.id)
        .map((s) => ({ id: s.id, name: s.name }));
      const allowed = allowedGroupsFor(db, u);
      const groups = allowed.map((g) => ({
        group: g,
        students: db.users.filter((x) => x.role === 'student' && x.group === g).length,
      }));
      const slots = buildSlots(db, u, curDay, curMin);

      let suggested = null;
      const liveSlot = slots.find((s) => s.live);
      const upcomingSlot = slots.find((s) => s.upcoming);
      const todaySlot = slots.find((s) => s.day === curDay);
      if (liveSlot) suggested = Object.assign({ matchKind: 'live' }, liveSlot);
      else if (upcomingSlot) suggested = Object.assign({ matchKind: 'upcoming' }, upcomingSlot);
      else if (todaySlot) suggested = Object.assign({ matchKind: 'today' }, todaySlot);
      else if (slots.length) suggested = Object.assign({ matchKind: 'scheduled' }, slots[0]);
      else if (subjects.length && allowed.length) {
        suggested = {
          matchKind: 'manual',
          slotKey: '',
          subjectId: subjects[0].id,
          subject: subjects[0].name,
          type: '',
          day: curDay,
          dayName: WEEKDAYS[curDay] || '',
          start: '',
          end: '',
          room: '',
          groups: [allowed[0]],
        };
      }

      const recent = (Array.isArray(db.attendance) ? db.attendance : [])
        .filter((r) => r.teacherId === u.id)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, 12)
        .map((r) => {
          const vals = Object.values(r.marks || {});
          return {
            id: r.id,
            date: r.date,
            subjectId: r.subjectId,
            subject: subjName(r.subjectId),
            type: r.type || '',
            start: r.start || '',
            end: r.end || '',
            room: r.room || '',
            slotKey: r.slotKey || '',
            groups: canonicalGroups(r.groups),
            present: vals.filter((v) => v === 'present').length,
            absent: vals.filter((v) => v === 'absent').length,
            updatedAt: r.updatedAt || 0,
          };
        });

      return ok(res, { date, curDay, curTime, subjects, groups, slots, suggested, recent });
    }

    if (p === '/api/teacher/attendance/session' && req.method === 'GET') {
      const dateParam = String(url.searchParams.get('date') || '').trim();
      const date = DATE_RE.test(dateParam) ? dateParam : today;
      const subjectId = String(url.searchParams.get('subjectId') || '').trim();
      const slotKey = String(url.searchParams.get('slotKey') || '').trim();
      const rawGroups = String(url.searchParams.get('groups') || '').split(',').map((g) => g.trim()).filter(Boolean);
      const allowed = new Set(allowedGroupsFor(db, u));
      const groups = canonicalGroups(rawGroups).filter((g) => allowed.has(g));
      if (!groups.length) return bad(res, 400, 'Выберите хотя бы одну доступную группу');
      const sub = subjectId ? db.subjects.find((s) => s.id === subjectId && s.teacherId === u.id) : null;
      if (subjectId && !sub) return bad(res, 400, 'Выберите свой предмет');

      const rec = findRecord(db, u.id, date, subjectId, groups, slotKey);
      const marks = (rec && rec.marks) || {};
      const students = resolveStudents(db, groups).map((x) => ({
        id: x.id,
        fio: x.fio,
        firstName: x.firstName || '',
        group: x.group,
        status: marks[x.id] === 'present' ? 'present' : marks[x.id] === 'absent' ? 'absent' : null,
      }));
      return ok(res, {
        session: {
          id: rec ? rec.id : null,
          date,
          subjectId,
          subject: sub ? sub.name : (subjectId ? subjName(subjectId) : ''),
          type: (rec && rec.type) || String(url.searchParams.get('type') || '').trim(),
          start: (rec && rec.start) || String(url.searchParams.get('start') || '').trim(),
          end: (rec && rec.end) || String(url.searchParams.get('end') || '').trim(),
          room: (rec && rec.room) || String(url.searchParams.get('room') || '').trim(),
          slotKey,
          groups,
          updatedAt: rec ? rec.updatedAt : null,
        },
        students,
      });
    }

    if (p === '/api/teacher/attendance/save' && req.method === 'POST') {
      const dateParam = String(body.date || '').trim();
      const date = DATE_RE.test(dateParam) ? dateParam : today;
      const subjectId = String(body.subjectId || '').trim();
      const slotKey = String(body.slotKey || '').trim().slice(0, 160);
      const allowed = new Set(allowedGroupsFor(db, u));
      const groups = canonicalGroups(body.groups).filter((g) => allowed.has(g));
      if (!groups.length) return bad(res, 400, 'Выберите хотя бы одну доступную группу');
      if (subjectId) {
        const sub = db.subjects.find((s) => s.id === subjectId && s.teacherId === u.id);
        if (!sub) return bad(res, 400, 'Выберите свой предмет');
      }
      const students = resolveStudents(db, groups);
      const validIds = new Set(students.map((s) => s.id));
      const inMarks = body.marks && typeof body.marks === 'object' ? body.marks : {};
      const cleanMarks = {};
      for (const [sid, st] of Object.entries(inMarks)) {
        if (!validIds.has(sid)) continue;
        if (st === 'present' || st === 'absent') cleanMarks[sid] = st;
      }

      if (!Array.isArray(db.attendance)) db.attendance = [];
      let rec = findRecord(db, u.id, date, subjectId, groups, slotKey);
      const now = Date.now();
      if (!rec) {
        rec = {
          id: nid('att'),
          teacherId: u.id,
          date,
          subjectId,
          type: String(body.type || '').trim().slice(0, 80),
          start: HM_RE.test(String(body.start || '')) ? String(body.start) : '',
          end: HM_RE.test(String(body.end || '')) ? String(body.end) : '',
          room: String(body.room || '').trim().slice(0, 100),
          slotKey,
          groups,
          marks: cleanMarks,
          createdAt: now,
          updatedAt: now,
        };
        db.attendance.push(rec);
      } else {
        rec.marks = cleanMarks;
        if (body.type != null) rec.type = String(body.type || '').trim().slice(0, 80);
        if (HM_RE.test(String(body.start || ''))) rec.start = String(body.start);
        if (HM_RE.test(String(body.end || ''))) rec.end = String(body.end);
        if (body.room != null) rec.room = String(body.room || '').trim().slice(0, 100);
        rec.updatedAt = now;
      }
      saveDB();
      audit('portal.attendance', u.id, `${date}:${groups.join(',')}`);
      const present = Object.values(cleanMarks).filter((v) => v === 'present').length;
      const absent = Object.values(cleanMarks).filter((v) => v === 'absent').length;
      return ok(res, {
        ok: true,
        id: rec.id,
        updatedAt: rec.updatedAt,
        counts: { total: students.length, present, absent, unmarked: Math.max(0, students.length - present - absent) },
      });
    }

    if (p === '/api/teacher/attendance/export' && req.method === 'GET') {
      const dateParam = String(url.searchParams.get('date') || '').trim();
      const date = DATE_RE.test(dateParam) ? dateParam : today;
      const subjectId = String(url.searchParams.get('subjectId') || '').trim();
      const slotKey = String(url.searchParams.get('slotKey') || '').trim();
      const rawGroups = String(url.searchParams.get('groups') || '').split(',').map((g) => g.trim()).filter(Boolean);
      const allowed = new Set(allowedGroupsFor(db, u));
      const groups = canonicalGroups(rawGroups).filter((g) => allowed.has(g));
      if (!groups.length) return bad(res, 400, 'Выберите хотя бы одну доступную группу');
      const sub = subjectId ? db.subjects.find((s) => s.id === subjectId && s.teacherId === u.id) : null;
      if (subjectId && !sub) return bad(res, 400, 'Выберите свой предмет');

      const rec = findRecord(db, u.id, date, subjectId, groups, slotKey);
      const marks = (rec && rec.marks) || {};
      const students = resolveStudents(db, groups).map((x) => ({
        id: x.id,
        fio: x.fio,
        group: x.group,
        status: marks[x.id] === 'present' ? 'present' : marks[x.id] === 'absent' ? 'absent' : null,
      }));
      const start = (rec && rec.start) || String(url.searchParams.get('start') || '').trim();
      const end = (rec && rec.end) || String(url.searchParams.get('end') || '').trim();
      const type = (rec && rec.type) || String(url.searchParams.get('type') || '').trim();
      const room = (rec && rec.room) || String(url.searchParams.get('room') || '').trim();
      const subjectName = sub ? sub.name : (subjectId ? subjName(subjectId) : 'Занятие');
      const xlsx = buildAttendanceXlsx({
        subject: subjectName,
        type,
        date,
        timeRange: start && end ? `${start}-${end}` : '',
        room,
        groups,
        teacher: teacherFio(u.id),
        students,
      });
      const safeName = `attendance-${date}.xlsx`;
      const utf8Name = encodeURIComponent(`Посещаемость_${subjectName.replace(/[\\/:*?"<>|]/g, '_')}_${date}.xlsx`);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${safeName}"; filename*=UTF-8''${utf8Name}`,
        'Content-Length': String(xlsx.length),
      });
      res.end(xlsx);
      return true;
    }

    return false;
  };
}

module.exports = { createAttendance, buildAttendanceXlsx };
