'use strict';

function isAllowedPostgresDatabase(name) {
  const database = String(name || '');
  if (/(?:_staging|_test)$/i.test(database)) return true;
  return process.env.KU_PG_ALLOW_PRODUCTION === '1' && /_production$/i.test(database);
}

function postgresTargetDescription() {
  return process.env.KU_PG_ALLOW_PRODUCTION === '1'
    ? 'a *_staging, *_test, or explicitly enabled *_production database'
    : 'a *_staging or *_test database';
}

module.exports = { isAllowedPostgresDatabase, postgresTargetDescription };
