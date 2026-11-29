#!/usr/bin/env node
'use strict';

// Generates fictional seed accounts for the isolated staging copy. Never use real student data.
const fs = require('node:fs');

const groups = [
  'ИСУ-26-1-а', 'ИСУ-26-1-б', 'ИСУ-26-2-а', 'ИСУ-26-2-б',
  'ИСУ-25-1-а', 'ИСУ-25-1-б', 'ИСУ-25-2-а', 'ИСУ-25-2-б',
  'БТ-26-1-а', 'БТ-26-1-б', 'БТ-26-2-а', 'БТ-26-2-б',
];
const surnames = ['Ахметов', 'Серикова', 'Иванов', 'Петрова', 'Нурланов', 'Жумабекова', 'Каримов', 'Омарова', 'Садыков', 'Ким', 'Бекенова', 'Васильев'];
const givenNames = ['Айгерим', 'Данияр', 'Аружан', 'Ерлан', 'Алина', 'Нурислам', 'София', 'Арман', 'Мадина', 'Илья', 'Аяулым', 'Тимур'];
const patronymics = ['Сериковна', 'Маратович', 'Ермековна', 'Викторович', 'Кайратовна', 'Александрович', 'Бековна', 'Русланович'];
const teachers = Array.from({ length: 4 }, (_, index) => ({
  role: 'teacher', login: `TCH${String(index + 1).padStart(4, '0')}`,
  email: `teacher${index + 1}@demo.invalid`, groups,
  displayName: `${surnames[index]} ${givenNames[index]} ${patronymics[index]}`,
}));
const students = Array.from({ length: 320 }, (_, index) => {
  const number = index + 1;
  const login = `STD${String(number).padStart(4, '0')}`;
  return {
    role: 'student', login, email: `student${number}@demo.invalid`, group: groups[index % groups.length],
    displayName: `${surnames[(index + 4) % surnames.length]} ${givenNames[(index + 5) % givenNames.length]} ${patronymics[(index + 2) % patronymics.length]}`,
  };
});
const staff = Array.from({ length: 8 }, (_, index) => ({
  role: 'staff', login: `STF${String(index + 1).padStart(4, '0')}`,
  email: `staff${index + 1}@demo.invalid`,
  displayName: `${surnames[(index + 8) % surnames.length]} ${givenNames[(index + 1) % givenNames.length]} ${patronymics[(index + 4) % patronymics.length]}`,
  clubs: index < 4 ? ['debate'] : ['chess'],
}));
const rows = [...teachers, ...students, ...staff].map(person => ({
  ...person,
  initialPassword: `KuTest-${person.login}-only-2026`,
}));
if (rows.length !== 332) throw new Error(`Expected 332 synthetic accounts, got ${rows.length}`);
process.stdout.write(JSON.stringify(rows, null, 2));
