# Production deployment on Alwaysdata

The `Deploy` workflow publishes the Node.js portal and uses an Alwaysdata managed PostgreSQL database. Docker Compose remains the local/staging setup; it is not used by the shared Alwaysdata site.

## What the workflow does

On a push to `main` or a manual `workflow_dispatch`, the workflow:

1. Runs JavaScript syntax checks and the backend test suite.
2. Creates the dedicated PostgreSQL database `<account>_ku_portal_production` if it does not exist and provisions `<account>_ku_portal_app` with TLS and access to that database.
3. Applies versioned migrations. It does not import JSON, MySQL, SQLite, old uploads, or any other legacy data.
4. On an empty database only, creates eight random-password starter accounts: two students, two teachers, two global administrators, and two administrators scoped to student groups. It also creates a small linked academic example for portal, exam, and results. Later deployments keep all current database rows and do not reseed.
5. Uploads the application, installs production dependencies, stores the initial credentials at `~/ku-portal-production/data/initial-accounts.txt` with mode `0600`, configures the Alwaysdata Node site, and restarts it.
6. Checks `/api/version` until the live process reports the deployed commit.

The legacy application directory and legacy data files are left in place. The app uses the new PostgreSQL database and the private paths `~/ku-portal-production/data` and `~/ku-portal-production/files`.

## GitHub Actions configuration

The repository must have these Actions settings:

- Secrets: `ALWAYSDATA_ACCOUNT`, `ALWAYSDATA_SSH_PASSWORD`, `ALWAYSDATA_SITE_ID`, and `ALWAYDATA_API_TOKEN`.
- Variable: `ALWAYSDATA_KNOWN_HOSTS`, containing the verified SSH host keys.

The database name is derived from the account. No database password is committed to Git; the workflow creates one, requires TLS, and stores the resulting connection string in the Alwaysdata site's private environment configuration.

## Initial account credentials

After the first successful deployment, connect over SSH and read the credentials once:

```sh
ssh <account>@ssh-<account>.alwaysdata.net
cat ~/ku-portal-production/data/initial-accounts.txt
```

Give each password to its account owner through a private channel, then remove the file:

```sh
rm ~/ku-portal-production/data/initial-accounts.txt
```

The workflow never prints those passwords or uploads them to GitHub artifacts. If the file has been removed, use the portal's normal password reset process rather than recreating accounts.

## Database safety

Production migrations and runtime are accepted only for a database ending in `_production` when `KU_PG_ALLOW_PRODUCTION=1` is present. Import and file-copy tools remain restricted to staging/test. The deployment does not drop databases or delete old files. On subsequent pushes the initial bootstrap marker prevents creating the starter accounts again.
