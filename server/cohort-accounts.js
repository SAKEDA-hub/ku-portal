'use strict';
/*
 * 4 преподавателя (TCH2601..TCH2604) и 20 студентов:
 *   - 10 студентов в группе ISU-26-1 (ISU6651..ISU6660)
 *   - 10 студентов в группе BT-26-1 (BT3321..BT3330)
 * У всех пароль равен логину.
 * Используется в scripts/postgres-provision-cohort-accounts.js (продакшен) и server/demo.js (локально).
 */
const COHORT_GROUPS = {
  isu: { code: 'ISU-26-1', direction: 'ISU', cohortYear: 2026, groupNumber: 1 },
  bt: { code: 'BT-26-1', direction: 'BT', cohortYear: 2026, groupNumber: 1 },
};

const OLD_SAMPLE_USER_IDS = [
  'std_1', 'std_2', 'std_3', 'std_4', 'std_5',
  'tch_1', 'tch_2', 'tch_3', 'tch_4', 'tch_5',
];

const OLD_SAMPLE_SUBJECT_IDS = [
  'seed-english', 'seed-databases', 'sample-algorithms', 'sample-genetics', 'sample-is-design',
];

const COHORT_TEACHERS = [
  { id: 'tch_isu26_01', login: 'TCH2601', groups: ['ISU-26-1', 'BT-26-1'], dept: 'lang', program: 'arizona', last: 'Ахметова', first: 'Айгүл', middle: 'Қайратқызы' },
  { id: 'tch_isu26_02', login: 'TCH2602', groups: ['ISU-26-1'], dept: 'it', program: 'ku', last: 'Сейтқали', first: 'Ерлан', middle: 'Маратұлы' },
  { id: 'tch_bt26_01', login: 'TCH2603', groups: ['BT-26-1'], dept: 'it', program: 'ku', last: 'Исабаева', first: 'Гүлнар', middle: 'Талғатқызы' },
  { id: 'tch_bt26_02', login: 'TCH2604', groups: ['BT-26-1'], dept: 'bio', program: 'ku', last: 'Қуанышбаева', first: 'Мадина', middle: 'Ерланқызы' },
];

const COHORT_SUBJECTS = [
  { id: 'cohort-english', teacherId: 'tch_isu26_01', name: 'Английский язык', discipline: 'english', groups: ['ISU-26-1', 'BT-26-1'] },
  { id: 'cohort-math', teacherId: 'tch_isu26_01', name: 'Высшая математика', discipline: 'math', groups: ['ISU-26-1'] },
  { id: 'cohort-algorithms', teacherId: 'tch_isu26_02', name: 'Алгоритмы и структуры данных', discipline: 'programming', groups: ['ISU-26-1'] },
  { id: 'cohort-is-design', teacherId: 'tch_isu26_02', name: 'Проектирование информационных систем', discipline: 'information-systems', groups: ['ISU-26-1'] },
  { id: 'cohort-databases', teacherId: 'tch_bt26_01', name: 'Базы данных', discipline: 'databases', groups: ['BT-26-1'] },
  { id: 'cohort-biochem', teacherId: 'tch_bt26_01', name: 'Биохимия', discipline: 'biochem', groups: ['BT-26-1'] },
  { id: 'cohort-genetics', teacherId: 'tch_bt26_02', name: 'Генетика', discipline: 'biology', groups: ['BT-26-1'] },
  { id: 'cohort-microbio', teacherId: 'tch_bt26_02', name: 'Микробиология', discipline: 'microbio', groups: ['BT-26-1'] },
];

const COHORT_LESSONS = [
  // Общая лекция по английскому сразу на обе группы (Пн 09:00–10:30)
  { id: 'cohort-sc-eng-isu', subjectId: 'cohort-english', teacherId: 'tch_isu26_01', group: 'ISU-26-1', day: 0, start: '09:00', end: '10:30', type: 'Лек.', room: 'Аудитория 101' },
  { id: 'cohort-sc-eng-bt', subjectId: 'cohort-english', teacherId: 'tch_isu26_01', group: 'BT-26-1', day: 0, start: '09:00', end: '10:30', type: 'Лек.', room: 'Аудитория 101' },
  { id: 'cohort-sc-math-isu', subjectId: 'cohort-math', teacherId: 'tch_isu26_01', group: 'ISU-26-1', day: 2, start: '10:00', end: '11:30', type: 'Практ.', room: 'Аудитория 214' },
  { id: 'cohort-sc-alg-isu', subjectId: 'cohort-algorithms', teacherId: 'tch_isu26_02', group: 'ISU-26-1', day: 1, start: '11:00', end: '12:30', type: 'Практ.', room: 'Аудитория 103' },
  { id: 'cohort-sc-isd-isu', subjectId: 'cohort-is-design', teacherId: 'tch_isu26_02', group: 'ISU-26-1', day: 4, start: '10:00', end: '11:30', type: 'Лек.', room: 'Аудитория 105' },
  { id: 'cohort-sc-db-bt', subjectId: 'cohort-databases', teacherId: 'tch_bt26_01', group: 'BT-26-1', day: 1, start: '09:00', end: '10:30', type: 'Практ.', room: 'Аудитория 202' },
  { id: 'cohort-sc-bio-bt', subjectId: 'cohort-biochem', teacherId: 'tch_bt26_01', group: 'BT-26-1', day: 3, start: '11:00', end: '12:30', type: 'Лек.', room: 'Аудитория 118' },
  { id: 'cohort-sc-gen-bt', subjectId: 'cohort-genetics', teacherId: 'tch_bt26_02', group: 'BT-26-1', day: 3, start: '14:00', end: '15:30', type: 'Лек.', room: 'Лаборатория 204' },
  { id: 'cohort-sc-mic-bt', subjectId: 'cohort-microbio', teacherId: 'tch_bt26_02', group: 'BT-26-1', day: 4, start: '13:00', end: '14:30', type: 'Лаб.', room: 'Лаборатория 2' },
];

// Оцениваемые предметы по группам (порядок соответствует массиву scores у студента)
const COHORT_GRADED_SUBJECTS = {
  'ISU-26-1': ['cohort-english', 'cohort-algorithms', 'cohort-is-design'],
  'BT-26-1': ['cohort-databases', 'cohort-genetics', 'cohort-english'],
};

const COHORT_STUDENTS = [
  // Группа ISU-26-1 (10 студентов)
  { id: 'std_isu26_01', login: 'ISU6651', group: 'ISU-26-1', last: 'Ахметов', first: 'Ернар', middle: 'Бекзатұлы', scores: [88, 91, 84] },
  { id: 'std_isu26_02', login: 'ISU6652', group: 'ISU-26-1', last: 'Сейітова', first: 'Аружан', middle: 'Ерланқызы', scores: [94, 89, 92] },
  { id: 'std_isu26_03', login: 'ISU6653', group: 'ISU-26-1', last: 'Нұрланұлы', first: 'Мирас', middle: 'Қайратұлы', scores: [76, 72, 81] },
  { id: 'std_isu26_04', login: 'ISU6654', group: 'ISU-26-1', last: 'Қалиева', first: 'Мадина', middle: 'Серікқызы', scores: [85, 88, 90] },
  { id: 'std_isu26_05', login: 'ISU6655', group: 'ISU-26-1', last: 'Төлегенов', first: 'Артем', middle: 'Владимирович', scores: [69, 78, 74] },
  { id: 'std_isu26_06', login: 'ISU6656', group: 'ISU-26-1', last: 'Мұсин', first: 'Дамир', middle: 'Асқарұлы', scores: [82, 86, 89] },
  { id: 'std_isu26_07', login: 'ISU6657', group: 'ISU-26-1', last: 'Байжанова', first: 'Диана', middle: 'Талғатқызы', scores: [91, 95, 88] },
  { id: 'std_isu26_08', login: 'ISU6658', group: 'ISU-26-1', last: 'Смағұлов', first: 'Темірлан', middle: 'Маратұлы', scores: [73, 80, 77] },
  { id: 'std_isu26_09', login: 'ISU6659', group: 'ISU-26-1', last: 'Ким', first: 'Алина', middle: 'Викторовна', scores: [96, 92, 94] },
  { id: 'std_isu26_10', login: 'ISU6660', group: 'ISU-26-1', last: 'Оразбаев', first: 'Нұрсұлтан', middle: 'Дарханұлы', scores: [79, 83, 85] },

  // Группа BT-26-1 (10 студентов)
  { id: 'std_bt26_01', login: 'BT3321', group: 'BT-26-1', last: 'Жақсылықова', first: 'Айгерім', middle: 'Нұрланқызы', scores: [90, 86, 88] },
  { id: 'std_bt26_02', login: 'BT3322', group: 'BT-26-1', last: 'Бекмұхамбетов', first: 'Санжар', middle: 'Ермекұлы', scores: [78, 82, 74] },
  { id: 'std_bt26_03', login: 'BT3323', group: 'BT-26-1', last: 'Садықова', first: 'Камилла', middle: 'Русланқызы', scores: [93, 95, 91] },
  { id: 'std_bt26_04', login: 'BT3324', group: 'BT-26-1', last: 'Есенғалиев', first: 'Әділет', middle: 'Бауыржанұлы', scores: [71, 75, 79] },
  { id: 'std_bt26_05', login: 'BT3325', group: 'BT-26-1', last: 'Петрова', first: 'Елизавета', middle: 'Андреевна', scores: [87, 91, 89] },
  { id: 'std_bt26_06', login: 'BT3326', group: 'BT-26-1', last: 'Мұқанова', first: 'Томирис', middle: 'Болатқызы', scores: [84, 88, 85] },
  { id: 'std_bt26_07', login: 'BT3327', group: 'BT-26-1', last: 'Құрманғалиев', first: 'Алмас', middle: 'Жеңісұлы', scores: [68, 74, 72] },
  { id: 'std_bt26_08', login: 'BT3328', group: 'BT-26-1', last: 'Тұрсынова', first: 'Амина', middle: 'Саматқызы', scores: [92, 89, 94] },
  { id: 'std_bt26_09', login: 'BT3329', group: 'BT-26-1', last: 'Волков', first: 'Максим', middle: 'Сергеевич', scores: [80, 77, 83] },
  { id: 'std_bt26_10', login: 'BT3330', group: 'BT-26-1', last: 'Серікбай', first: 'Жания', middle: 'Азаматқызы', scores: [89, 93, 90] },
];

// Расписание недель для оценок (чтобы в рейтинге были заполнены разные недели 1–15)
const COHORT_GRADE_WEEKS = [
  { week: 5, date: '2026-10-02', delta: -4 },
  { week: 10, date: '2026-11-06', delta: 0 },
  { week: 14, date: '2026-12-04', delta: 3 },
];

function clampScore(v) {
  return Math.max(50, Math.min(100, Math.round(v)));
}

function fullFio(a) {
  return [a.last, a.first, a.middle].filter(Boolean).join(' ');
}

module.exports = {
  COHORT_GROUPS,
  OLD_SAMPLE_USER_IDS,
  OLD_SAMPLE_SUBJECT_IDS,
  COHORT_TEACHERS,
  COHORT_SUBJECTS,
  COHORT_LESSONS,
  COHORT_GRADED_SUBJECTS,
  COHORT_STUDENTS,
  COHORT_GRADE_WEEKS,
  clampScore,
  fullFio,
};
