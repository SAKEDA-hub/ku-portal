const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  COHORT_TEACHERS,
  COHORT_SUBJECTS,
  COHORT_LESSONS,
  COHORT_GRADED_SUBJECTS,
  COHORT_STUDENTS,
  COHORT_GRADE_WEEKS,
  clampScore,
} = require('./cohort-accounts');

/*
 * Бета-аккаунты портала: 3 преподавателя (языки, IT, биотехнологии), 2 студента (ИСУ — IT, БТ — биотехнологии),
 * менеджер (все клубы и общежитие) и руководитель клубов, их занятия и оценки. seedDemo() идемпотентно создаёт и дополняет их и в уже существующей базе. Включить в отдельном каталоге: DEMO=1.
 */
function createDemo({ getDB, saveDB, nid, setPasswordSync, setPasswordAsync = null, subjectForDiscipline, dataDir }) {
  const DEMO_ON = require('./access').demo;
  const CREDENTIALS_FILE = path.join(dataDir, 'demo-credentials.json');
  function importedDemoAccounts() {
    const source = String(process.env.KU_DEMO_USERS_FILE || '').trim();
    if (!DEMO_ON || !source) return [];
    if (!path.isAbsolute(source)) throw new Error('KU_DEMO_USERS_FILE должен быть абсолютным путём');
    const rows = JSON.parse(fs.readFileSync(source, 'utf8'));
    if (!Array.isArray(rows) || rows.length !== 332) throw new Error('Демо-список должен содержать ровно 332 записи');
    const logins = new Set(), emails = new Set();
    return rows.map((a) => {
      const role = String(a.role || '');
      const login = String(a.login || '').toUpperCase();
      const email = String(a.email || '').toLowerCase();
      const password = String(a.initialPassword || '');
      if (!['student', 'teacher', 'staff'].includes(role) || !/^[A-Z]{2,5}\d{4}$/.test(login) ||
          !email.endsWith('.invalid') || password.length < 20 || logins.has(login) || emails.has(email)) {
        throw new Error('Демо-список содержит недопустимую, повторную или не-демонстрационную учётную запись');
      }
      logins.add(login); emails.add(email);
      const group = String(a.group || '');
      const groups = Array.isArray(a.groups) ? [...new Set(a.groups.map(String).filter(Boolean))] : [];
      const clubIds = ['debate', 'chess', 'volunteer', 'football', 'basketball'];
      const clubs = Array.isArray(a.clubs) ? [...new Set(a.clubs.map(String).filter((c) => clubIds.includes(c)))] : [];
      let displayName = String(a.displayName || '').trim().slice(0, 120);
      if (/^(?:демо\s*)?(?:студент|ученик|преподаватель|teacher|student|user)\s*\d*$/i.test(displayName)) {
        const names = [
          'Ахметова Айгерим Сериковна', 'Иванов Данияр Сергеевич', 'Сейткали Алихан Маратович',
          'Нурланова Аружан Ермековна', 'Ким Алина Викторовна', 'Садыков Тимур Кайратович',
          'Жумабекова Мадина Ерлановна', 'Петров Артем Андреевич', 'Омарова Диана Нурлановна',
          'Бекенов Нурислам Бекович', 'Каримова Камилла Сергеевна', 'Сергеев Михаил Ильич',
        ];
        const hash = crypto.createHash('sha256').update(login).digest();
        displayName = names[hash[0] % names.length];
      }
      if (!displayName || (role === 'student' && !group) || (role === 'teacher' && !groups.length)) {
        throw new Error('Демо-список не содержит имя или привязку к курсу');
      }
      // Give each synthetic account a stable campus-club footprint. This is only used by DEMO=1.
      const hash = crypto.createHash('sha256').update(login).digest();
      const demoClubs = clubs.length ? clubs : [['volunteer', 'debate'], ['football', 'chess'], ['basketball', 'volunteer']][hash[0] % 3];
      return {
        role, login, email, initialPassword: password, group, groups, clubs: demoClubs,
        firstName: displayName, lastName: '', middleName: '', program: 'ku',
        perms: role === 'staff' ? { clubs } : {},
      };
    });
  }
  const importedAccounts = importedDemoAccounts();
  const KEEP_LEGACY_TEST_ACCOUNTS = process.env.NODE_ENV === 'test';
  const DEMO_GROUP = 'ИСУ-26-2-а';
  const BT_GROUP = 'БТ-26-1-а';
  /* Старые тестовые бета-аккаунты: создаются только под NODE_ENV=test ради совместимости с автотестами */
  const LEGACY_DEMO_ACCOUNTS = [
    { role: 'teacher', email: 'teacher@demo.kz', lastName: 'Ахметова', firstName: 'Айгерим', middleName: 'Сериковна', program: 'arizona', dept: 'lang', clubs: ['volunteer'] },
    { role: 'teacher', email: 'teacher2@demo.kz', lastName: 'Сейткали', firstName: 'Ерлан', middleName: 'Маратович', dept: 'it', clubs: ['chess'] },
    { role: 'teacher', email: 'teacher3@demo.kz', lastName: 'Жумабекова', firstName: 'Динара', middleName: 'Ерлановна', dept: 'bio', clubs: ['debate'] },
    { role: 'student', email: 'student@demo.kz', lastName: 'Иванов', firstName: 'Данияр', middleName: '', group: DEMO_GROUP },
    { role: 'student', email: 'student2@demo.kz', lastName: 'Каримов', firstName: 'Алихан', middleName: '', group: BT_GROUP },
    { role: 'staff', email: 'manager@demo.kz', lastName: 'Омарова', firstName: 'Сауле', middleName: 'Кайратовна', clubs: ['volunteer', 'debate'], perms: { clubs: ['*'], dorm: true, results: true } },
    { role: 'staff', email: 'clubs@demo.kz', lastName: 'Нурланов', firstName: 'Арман', middleName: 'Бекович', clubs: ['volunteer', 'football'], perms: { clubs: ['volunteer', 'football'] } },
  ];
  const LEGACY_DEMO_EMAILS = new Set(LEGACY_DEMO_ACCOUNTS.map((a) => a.email));
  /* Актуальные аккаунты портала: 4 преподавателя (TCH2601..TCH2604) и 20 студентов (ISU-26-1, BT-26-1) */
  const COHORT_DEMO_ACCOUNTS = [
    ...COHORT_TEACHERS.map((t) => ({
      role: 'teacher',
      email: `${t.login.toLowerCase()}@demo.kz`,
      login: t.login,
      initialPassword: t.login,
      lastName: t.last,
      firstName: t.first,
      middleName: t.middle,
      dept: t.dept,
      program: t.program || 'ku',
      groups: t.groups,
    })),
    ...COHORT_STUDENTS.map((s) => ({
      role: 'student',
      email: `${s.login.toLowerCase()}@demo.kz`,
      login: s.login,
      initialPassword: s.login,
      lastName: s.last,
      firstName: s.first,
      middleName: s.middle,
      group: s.group,
    })),
  ];
  const DEFAULT_DEMO_ACCOUNTS = KEEP_LEGACY_TEST_ACCOUNTS
    ? [...LEGACY_DEMO_ACCOUNTS, ...COHORT_DEMO_ACCOUNTS]
    : COHORT_DEMO_ACCOUNTS;
  const DEMO_ACCOUNTS = importedAccounts.length ? importedAccounts : DEFAULT_DEMO_ACCOUNTS;
  /* Занятия старых тестовых бета-преподавателей (только NODE_ENV=test) */
  const DEMO_LESSONS = [
    ['teacher@demo.kz', 'english', 'Практ.', DEMO_GROUP, 0, '08:30', '09:50', '301'], ['teacher@demo.kz', 'math', 'Лек.', DEMO_GROUP, 0, '10:00', '11:20', '214'],
    ['teacher@demo.kz', 'politology', 'Лек.', DEMO_GROUP, 2, '11:30', '12:50', '118'], ['teacher@demo.kz', 'english', 'Практ.', DEMO_GROUP, 3, '08:30', '09:50', '301'],
    ['teacher@demo.kz', 'math', 'Практ.', DEMO_GROUP, 4, '10:00', '11:20', '214'],
    ['teacher@demo.kz', 'english', 'Практ.', BT_GROUP, 1, '10:00', '11:20', '305'],
    ['teacher2@demo.kz', 'python', 'Лаб.', DEMO_GROUP, 1, '13:00', '14:20', '410 (комп. класс)'], ['teacher2@demo.kz', 'databases', 'Лек.', DEMO_GROUP, 3, '11:30', '12:50', '214'],
    ['teacher3@demo.kz', 'biochem', 'Лек.', BT_GROUP, 0, '09:00', '10:20', '118'], ['teacher3@demo.kz', 'microbio', 'Лаб.', BT_GROUP, 2, '13:00', '14:20', 'Лаборатория 2'],
  ];
  /* Оценки: [студент, преподаватель, дисциплина, балл] */
  const DEMO_GRADES = [
    ['student@demo.kz', 'teacher@demo.kz', 'english', 88], ['student@demo.kz', 'teacher@demo.kz', 'math', 76], ['student@demo.kz', 'teacher@demo.kz', 'politology', 91],
    ['student@demo.kz', 'teacher2@demo.kz', 'python', 95],
    ['student2@demo.kz', 'teacher@demo.kz', 'english', 94], ['student2@demo.kz', 'teacher3@demo.kz', 'biochem', 82], ['student2@demo.kz', 'teacher3@demo.kz', 'microbio', 89],
  ];
  const fioOf = (a) => [a.lastName, a.firstName, a.middleName].filter(Boolean).join(' ');
  function demoUser(a) {
    const u = {
      id: nid({ teacher: 'tch', staff: 'stf' }[a.role] || 'std'), role: a.role, fio: fioOf(a), firstName: a.firstName, email: a.email,
      group: a.group || '', program: a.program || 'ku', dept: a.dept, createdAt: Date.now(), demo: true,
    };
    if (a.login) u.login = a.login;
    if (Array.isArray(a.clubs)) u.demoClubs = [...a.clubs];
    return u;
  }
  function credentialsRead() {
    try { return JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8')); } catch { return {}; }
  }
  function credentialsWrite(value) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${CREDENTIALS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, CREDENTIALS_FILE);
    try { fs.chmodSync(CREDENTIALS_FILE, 0o600); } catch { }
  }
  /* Бета-аккаунты создаются при старте и дополняются в уже существующей базе (идемпотентно):
     недостающие пользователи, ФИО/группа/программа/кафедра, занятия и оценки. Только в режиме DEMO=1. */
  async function seedDemo() {
    if (!DEMO_ON) return;
    const db = getDB();
    let changed = false;
    const passwordJobs = [];
    const credentials = credentialsRead();
    if (!importedAccounts.length && !KEEP_LEGACY_TEST_ACCOUNTS) {
      const staleIds = db.users.filter((u) => u.demo && LEGACY_DEMO_EMAILS.has(u.email)).map((u) => u.id);
      if (staleIds.length) {
        require('./cleanup').scrubUsers(db, staleIds, { keepTeaching: false });
        changed = true;
      }
      for (const email of LEGACY_DEMO_EMAILS) {
        if (Object.prototype.hasOwnProperty.call(credentials, email)) {
          delete credentials[email];
          changed = true;
        }
      }
    }
    const users = {};
    for (const a of DEMO_ACCOUNTS) {
      let u = db.users.find((x) => x.email === a.email);
      if (!u) { u = demoUser(a); db.users.push(u); changed = true; }
      else if (u.demo) {
        const want = { fio: fioOf(a), firstName: a.firstName, group: a.group || '', program: a.program || 'ku', dept: a.dept };
        if (a.login) want.login = a.login;
        if (Array.isArray(a.clubs)) want.demoClubs = [...a.clubs];
        for (const [k, v] of Object.entries(want)) if (u[k] !== v) { u[k] = v; changed = true; }
      }
      if (!credentials[a.email] || !u.demoPasswordVersion) {
        const password = a.initialPassword || crypto.randomBytes(18).toString('base64url');
        credentials[a.email] = password;
        if (setPasswordAsync) passwordJobs.push(setPasswordAsync(u, password).then(() => { u.demoPasswordVersion = 1; }));
        else { setPasswordSync(u, password); u.demoPasswordVersion = 1; }
        changed = true;
      }
      users[a.email] = u;
      if (u.demo) require('./access').setPerms(u, a.perms || {});
      if (u.role === 'teacher' && Array.isArray(a.groups)) require('./access').setGroups(u, a.groups);
    }
    await Promise.all(passwordJobs);
    credentialsWrite(credentials);
    const subOf = (email, disc) => subjectForDiscipline(users[email], disc);
    for (const [email, disc, type, group, day, start, end, room] of (importedAccounts.length || !KEEP_LEGACY_TEST_ACCOUNTS) ? [] : DEMO_LESSONS) {
      const t = users[email], s = subOf(email, disc);
      if (db.schedule.some((r) => r.subjectId === s.id && r.group === group && r.day === day && r.start === start)) continue;
      db.schedule.push({ id: nid('sc'), subjectId: s.id, teacherId: t.id, type, group, day, start, end, room });
      changed = true;
    }
    const cohortTeacherById = {};
    const cohortSubjectById = {};
    if (!importedAccounts.length) {
      for (const t of COHORT_TEACHERS) {
        const u = users[`${t.login.toLowerCase()}@demo.kz`];
        if (u) cohortTeacherById[t.id] = u;
      }
      for (const cs of COHORT_SUBJECTS) {
        const teacher = cohortTeacherById[cs.teacherId];
        if (!teacher) continue;
        let subject = db.subjects.find((x) => x.demoCohortId === cs.id || (x.teacherId === teacher.id && x.name === cs.name));
        if (!subject) {
          subject = { id: nid('sub'), name: cs.name, teacherId: teacher.id, discipline: cs.discipline, demoCohortId: cs.id };
          db.subjects.push(subject);
          changed = true;
        } else if (!subject.demoCohortId) {
          subject.demoCohortId = cs.id;
          changed = true;
        }
        cohortSubjectById[cs.id] = subject;
      }
      for (const cl of COHORT_LESSONS) {
        const teacher = cohortTeacherById[cl.teacherId];
        const subject = cohortSubjectById[cl.subjectId];
        if (!teacher || !subject) continue;
        if (db.schedule.some((r) => r.subjectId === subject.id && r.group === cl.group && r.day === cl.day && r.start === cl.start)) continue;
        db.schedule.push({
          id: nid('sc'),
          subjectId: subject.id,
          teacherId: teacher.id,
          type: cl.type,
          group: cl.group,
          day: cl.day,
          start: cl.start,
          end: cl.end,
          room: cl.room,
        });
        changed = true;
      }
    }
    if (importedAccounts.length) {
      // Remove placeholder subjects made by older DEMO seeding; keep user-authored chat history untouched.
      const legacyIds = new Set(db.subjects.filter(sub => sub.name?.startsWith('Демо-предмет ') &&
        db.users.some(user => user.id === sub.teacherId && user.demo && user.role === 'teacher')).map(sub => sub.id));
      if (legacyIds.size) {
        db.subjects = db.subjects.filter(sub => !legacyIds.has(sub.id));
        db.schedule = db.schedule.filter(row => !legacyIds.has(row.subjectId));
        db.grades = db.grades.filter(row => !legacyIds.has(row.subjectId));
        if (db.chat) {
          for (const key of ['materials', 'tasks']) if (Array.isArray(db.chat[key])) {
            db.chat[key] = db.chat[key].filter(row => ![...legacyIds].some(id => row.ch === 's:' + id && row.demoKey));
          }
        }
        changed = true;
      }
      const isuCatalog = [
        { name: 'Академический английский', discipline: 'english', type: 'Практика' },
        { name: 'Математика и статистика', discipline: 'math', type: 'Лекция' },
        { name: 'Основы программирования', discipline: 'python', type: 'Лабораторная' },
        { name: 'Базы данных', discipline: 'databases', type: 'Практика' },
        { name: 'История Казахстана', discipline: 'politology', type: 'Лекция' },
      ];
      const btCatalog = [
        { name: 'Академический английский', discipline: 'english', type: 'Практика' },
        { name: 'Биохимия', discipline: 'biochem', type: 'Лекция' },
        { name: 'Микробиология', discipline: 'microbio', type: 'Лабораторная' },
        { name: 'Биология клетки', discipline: 'other', type: 'Практика' },
        { name: 'Генетика', discipline: 'genetics', type: 'Лекция' },
      ];
      const groups = [...new Set(importedAccounts.flatMap(a => a.role === 'student' ? [a.group] : a.role === 'teacher' ? a.groups : []).filter(Boolean))].sort();
      const slots = [['08:30', '09:50'], ['10:00', '11:20'], ['11:30', '12:50'], ['13:00', '14:20']];
      let slot = 0;
      for (const group of groups) {
        const teachers = importedAccounts.filter(a => a.role === 'teacher' && a.groups.includes(group)).map(a => users[a.email]);
        if (!teachers.length) continue;
        const catalog = /^БТ/i.test(group) ? btCatalog : isuCatalog;
        for (let i = 0; i < catalog.length; i++) {
          const course = catalog[i], teacher = teachers[i % teachers.length];
          let subject = db.subjects.find(x => x.teacherId === teacher.id && x.demoCourseKey === `${group}:${course.discipline}`);
          if (!subject) {
            subject = { id: nid('sub'), name: course.name, teacherId: teacher.id, discipline: course.discipline,
              demoCourseKey: `${group}:${course.discipline}` };
            db.subjects.push(subject); changed = true;
          }
          if (!db.schedule.some(x => x.subjectId === subject.id && x.group === group)) {
            const [start, end] = slots[slot % slots.length];
            db.schedule.push({ id: nid('sc'), subjectId: subject.id, teacherId: teacher.id, type: course.type, group,
              day: slot % 5, start, end, room: `Корпус ${slot % 3 + 1}, ауд. ${201 + slot % 24}`,
              demoCourseKey: `${group}:${course.discipline}` });
            changed = true;
          }
          slot++;
        }
      }
      // Give every synthetic student a modest, varied grade history in the courses of their group.
      const courses = db.schedule.filter(x => groups.includes(x.group));
      for (const a of importedAccounts.filter(x => x.role === 'student')) {
        const student = users[a.email];
        for (const lesson of courses.filter(x => x.group === a.group)) {
          const key = `${student.id}:${lesson.subjectId}:demo-midterm`;
          if (db.grades.some(g => g.demoKey === key)) continue;
          const score = 68 + (crypto.createHash('sha256').update(`${a.login}:${lesson.subjectId}`).digest()[0] % 31);
          const date = new Date(Date.now() - (7 + (score % 5) * 7) * 86400000).toISOString().slice(0, 10);
          db.grades.push({ id: nid('gr'), studentId: student.id, subjectId: lesson.subjectId,
            teacherId: lesson.teacherId, score, date, demoKey: key });
          changed = true;
        }
      }
    }
    const today = new Date().toISOString().slice(0, 10);
    for (const [se, te, disc, score] of (importedAccounts.length || !KEEP_LEGACY_TEST_ACCOUNTS) ? [] : DEMO_GRADES) {
      const s = subOf(te, disc);
      if (db.grades.some((g) => g.studentId === users[se].id && g.subjectId === s.id)) continue;
      db.grades.push({ id: nid('gr'), studentId: users[se].id, subjectId: s.id, teacherId: users[te].id, score, date: today });
      changed = true;
    }
    if (!importedAccounts.length) {
      for (const cs of COHORT_STUDENTS) {
        const stu = users[`${cs.login.toLowerCase()}@demo.kz`];
        const subIds = COHORT_GRADED_SUBJECTS[cs.group] || [];
        if (!stu) continue;
        for (let idx = 0; idx < subIds.length; idx++) {
          const subKey = subIds[idx];
          const subject = cohortSubjectById[subKey];
          const base = cs.scores[idx];
          if (!subject || base == null) continue;
          for (const wk of COHORT_GRADE_WEEKS) {
            const demoKey = `cohort:${cs.login}:${subKey}:w${wk.week}`;
            if (db.grades.some((g) => g.demoKey === demoKey)) continue;
            db.grades.push({
              id: nid('gr'),
              studentId: stu.id,
              subjectId: subject.id,
              teacherId: subject.teacherId,
              score: clampScore(base + wk.delta),
              date: wk.date,
              week: wk.week,
              demoKey,
            });
            changed = true;
          }
        }
      }
    }
    if (!importedAccounts.length && KEEP_LEGACY_TEST_ACCOUNTS && users['student2@demo.kz'] && users['teacher@demo.kz']) {
      // математика и политология ведутся только в ИСУ: оценки студента, переведённого в БТ, по ним убираем
      const bt = users['student2@demo.kz'];
      const isuOnly = db.subjects.filter((x) => x.teacherId === users['teacher@demo.kz'].id && ['math', 'politology'].includes(x.discipline)).map((x) => x.id);
      const before = db.grades.length;
      db.grades = db.grades.filter((g) => !(g.studentId === bt.id && isuOnly.includes(g.subjectId)));
      if (db.grades.length !== before) changed = true;
    }
    if (changed) await saveDB();
  }

  return { seedDemo, DEMO_ON, DEMO_ACCOUNTS };
}

module.exports = { createDemo };
