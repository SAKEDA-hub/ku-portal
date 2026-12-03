'use strict';
/* Оператор вручную передаёт зашифрованные пакеты в очередь сервера. Запускать только после подготовки новых паролей. */
const path = require('node:path');
const { dataDir } = require('../server/access');
const { stageBundledRotations } = require('../server/admin');

if (process.argv.length !== 3) {
  console.error('Использование: node scripts/stage-rotations.js <каталог-зашифрованных-пакетов>');
  process.exit(2);
}
async function main() {
  const driver=String(process.env.KU_PORTAL_DRIVER||((process.env.NODE_ENV==='test'||process.env.DEMO==='1')?'json':'postgres')).toLowerCase();
  if (driver !== 'postgres' && !(driver === 'json' && (process.env.NODE_ENV === 'test' || process.env.DEMO === '1'))) {
    throw new Error('PostgreSQL обязателен вне изолированных тестов и DEMO-режима');
  }
  const queue = driver === 'postgres' ? require('../server/portal-postgres').createPortalPostgres() : null;
  try {
    const count = await stageBundledRotations({ DATA:dataDir, bundleDir:path.resolve(process.argv[2]),
      enqueueProvisionJob:queue ? (target,task) => queue.enqueueProvisionJob(target,task) : undefined });
    console.log(`Поставлено в очередь пакетов: ${count}. ${queue ? 'Поручения сохранены в PostgreSQL.' : 'Сервер применяет их при следующей проверке поручений.'}`);
  } finally { await queue?.close(); }
}
main().catch(error => { console.error('Пакеты не поставлены в очередь:', error.message); process.exitCode = 1; });
