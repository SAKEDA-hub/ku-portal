'use strict';
/*
 * 20 учебных аккаунтов студентов в группах ISU-26-1 (10 чел.) и BT-26-1 (10 чел.).
 * Логин имеет формат ISU6651..ISU6660 / BT3321..BT3330, пароль равен логину.
 * Используется для:
 *  - scripts/postgres-provision-cohort-accounts.js (продакшен PostgreSQL через deploy.yml)
 *  - server/demo.js (локальный DEMO-режим)
 */
const COHORT_GROUPS = {
  isu: { code: 'ISU-26-1', direction: 'ISU', cohortYear: 2026, groupNumber: 1 },
  bt: { code: 'BT-26-1', direction: 'BT', cohortYear: 2026, groupNumber: 1 },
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
  { id: 'std_bt26_01', login: 'BT3321', group: 'BT-26-1', last: 'Жақсылықова', first: 'Айгерім', middle: 'Нұрланқызы', scores: [90, 86] },
  { id: 'std_bt26_02', login: 'BT3322', group: 'BT-26-1', last: 'Бекмұхамбетов', first: 'Санжар', middle: 'Ермекұлы', scores: [78, 82] },
  { id: 'std_bt26_03', login: 'BT3323', group: 'BT-26-1', last: 'Садықова', first: 'Камилла', middle: 'Русланқызы', scores: [93, 95] },
  { id: 'std_bt26_04', login: 'BT3324', group: 'BT-26-1', last: 'Есенғалиев', first: 'Әділет', middle: 'Бауыржанұлы', scores: [71, 75] },
  { id: 'std_bt26_05', login: 'BT3325', group: 'BT-26-1', last: 'Петрова', first: 'Елизавета', middle: 'Андреевна', scores: [87, 91] },
  { id: 'std_bt26_06', login: 'BT3326', group: 'BT-26-1', last: 'Мұқанова', first: 'Томирис', middle: 'Болатқызы', scores: [84, 88] },
  { id: 'std_bt26_07', login: 'BT3327', group: 'BT-26-1', last: 'Құрманғалиев', first: 'Алмас', middle: 'Жеңісұлы', scores: [68, 74] },
  { id: 'std_bt26_08', login: 'BT3328', group: 'BT-26-1', last: 'Тұрсынова', first: 'Амина', middle: 'Саматқызы', scores: [92, 89] },
  { id: 'std_bt26_09', login: 'BT3329', group: 'BT-26-1', last: 'Волков', first: 'Максим', middle: 'Сергеевич', scores: [80, 77] },
  { id: 'std_bt26_10', login: 'BT3330', group: 'BT-26-1', last: 'Серікбай', first: 'Жания', middle: 'Азаматқызы', scores: [89, 93] },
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

module.exports = { COHORT_GROUPS, COHORT_STUDENTS, COHORT_GRADE_WEEKS, clampScore, fullFio };
