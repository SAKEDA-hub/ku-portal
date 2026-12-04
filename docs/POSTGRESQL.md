# PostgreSQL runtime database

The live application path uses normalized PostgreSQL tables for the main portal, KU Message, clubs, dormitory requests, polls, help requests, exam activity, and results. Business rows are related with primary/foreign keys and updated in transactions. JSON is accepted only as a migration source; MySQL document storage is rejected for the portal. PostgreSQL `jsonb` remains for bounded flexible fields such as user settings, course definitions, and legacy attributes, not as a snapshot database.

## Current data boundaries

- `portal.*`: normalized users and access, subjects, schedule, grades, channels, messages, attachments, clubs, polls, help, and dormitory records.
- `exam_sync.*`: exam users, tests, rooms, attempts, writing, speaking queue, grades, timers, media metadata, and hashed sessions.
- `results.*`: the separate learning-results service.
- `KU_FILE_STORAGE_DIR`: private binary file storage. PostgreSQL stores metadata and storage keys, never file bytes.
- `ku_meta.provision_jobs`: durable operator command queue shared by portal and exam services. Its JSONB payload contains one validated command, never a database snapshot. `audit/` remains an operational event log.
- `db.json`, `exam-sync.json`, `exam-sessions.json`, and `results.json`: legacy import sources only; PostgreSQL runtime does not read or write them.

## Schema decisions captured here

- Separate PostgreSQL schemas: `portal`, `exam_sync`, and `results`.
- One primary portal role plus scoped permissions and teacher-group assignments. Global administrators and administrators scoped to one or more student groups are distinct permissions.
- Keep academic grades separate from online-exam grades and the results service.
- Do not add a uniqueness rule for one grade per assessment: current portal grades have no assessment identifier and can have multiple rows per subject.
- Course terms and offerings are available for future source data. The current JSON has no term field, so importers must not invent terms for existing rows.
- Course tasks remain published notices. The current app has no student submission flow.
- Keep uploaded bytes in private file storage. Do not change business-data retention in this migration.
- Keep variable exam definitions and answer details in JSONB initially; normalize only fields the source and application use as stable query dimensions.

## Staging commands

For a complete local staging stack, copy `.env.example` to `.env`, replace both PostgreSQL passwords with long URL-safe secrets, then run:

```sh
docker compose up --build -d
docker compose ps
```

Open `http://localhost:3000`. The app port is bound to localhost by default and PostgreSQL has no published host port. Compose creates a separate runtime role, applies migrations to `ku_portal_staging`, and bootstraps exactly eight synthetic accounts only if all application tables are empty. It never reads old JSON, MySQL, or production data. The database, private app data, and uploaded files live in named volumes. Use `docker compose down` to stop it while preserving those volumes. `docker compose down -v` deletes the database and uploaded files.

Bootstrap credentials are generated at random and written with mode `0600` to `/var/lib/ku-portal/data/initial-accounts.txt` in the private app-data volume. A fresh bootstrap starts with two students, two teachers, two global administrators, and two group administrators. The production deploy then provisions five students and five teachers, using course-prefixed logins such as `ISU001` and `BT001`, and adds their course offerings, schedules, grades, exam-sync and results records. It preserves the four administrator accounts and their passwords. The final credentials file is exported only through the encrypted one-time workflow path. The accounts are linked to portal, exam, and results records. Staging bootstrap refuses a nonempty database. Production bootstrap is available only to the deployment workflow with `KU_PG_ALLOW_PRODUCTION=1` and a database ending in `_production`.

To use a PostgreSQL instance outside Compose instead, load the private local `.env` into the shell with `set -a; . ./.env; set +a`. A disposable local instance can be started with:

```sh
docker run --rm --name ku-portal-pg-staging \
  -e POSTGRES_PASSWORD=change-this-local-only \
  -e POSTGRES_DB=ku_portal_staging \
  -p 127.0.0.1:55432:5432 -d postgres:18-alpine
```

The migration runner defaults to read-only and reports pending files/checksums:

```sh
npm run db:pg:migrate
npm run db:pg:migrate:apply
npm run db:pg:bootstrap
```

The Compose migration job applies only to a database named with the `_staging` or `_test` suffix; the runtime role has data access, while schema changes use the migration role.

Local Compose and bootstrap commands verify the connected database name ends in `_staging` or `_test`. Production migration/bootstrap has a separate `KU_PG_ALLOW_PRODUCTION=1` gate used by the deployment workflow.

Production-mode drivers default to PostgreSQL. For staging, set `DEMO=0`, all three `KU_*_DRIVER=postgres`, `KU_PG_ALLOW_RUNTIME=1`, and `KU_PG_RUNTIME_URL` to a database whose name ends in `_staging` or `_test`. Production additionally requires a database ending in `_production` and `KU_PG_ALLOW_PRODUCTION=1`. Portal runtime requires migration `006`; exam requires `005`; results requires `001`; online exam collections also require `002`. Each service checks the target database and migration version before serving requests. Keep migration credentials private. `KU_PG_POOL_MAX` controls the connection pool. Set `KU_FILE_STORAGE_DIR` so all portal uploads, results documents, and exam media live under a private file root. Production deployment uses the fresh-database process in [PRODUCTION-DEPLOY.md](PRODUCTION-DEPLOY.md).

## Database and file backup/restore drill

The application must be stopped while taking a coordinated snapshot so that a database transaction cannot refer to a file copied from a different point in time. Keep the backup directory private (`0700`); it contains account data and private user files. The example below expects `KU_PG_RUNTIME_URL`, `KU_DATA_DIR`, and `KU_FILE_STORAGE_DIR` to point to the staging instance and its private directories. Store backups outside both source directories.

```sh
export BACKUP_DIR="$PWD/ku-portal-backup_staging"
install -d -m 700 "$BACKUP_DIR"
pg_dump --format=custom --no-owner --dbname="$KU_PG_RUNTIME_URL" --file="$BACKUP_DIR/database.dump"
tar --create --file="$BACKUP_DIR/data.tar" --directory="$KU_DATA_DIR" .
tar --create --file="$BACKUP_DIR/files.tar" --directory="$KU_FILE_STORAGE_DIR" .
(cd "$BACKUP_DIR" && sha256sum database.dump data.tar files.tar > SHA256SUMS)
```

Restore only into a newly created empty staging database and empty private directories. Do not use `--clean` against a populated database. Verify the archives before extracting, then restore the database and files:

```sh
(cd "$BACKUP_DIR" && sha256sum --check SHA256SUMS)
pg_restore --no-owner --dbname="$KU_PG_RUNTIME_URL" "$BACKUP_DIR/database.dump"
tar --extract --file="$BACKUP_DIR/data.tar" --directory="$KU_DATA_DIR"
tar --extract --file="$BACKUP_DIR/files.tar" --directory="$KU_FILE_STORAGE_DIR"
```

After restore, run the service smoke checks with all three PostgreSQL drivers enabled, then compare key table counts and attachment hashes to the pre-backup report. Production deployment details and the fresh-database policy are in [PRODUCTION-DEPLOY.md](PRODUCTION-DEPLOY.md).
