-- Grant application access to the current schema and to objects added by future migrations.
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), :'runtime_role')
\gexec

SELECT format('GRANT USAGE ON SCHEMA portal, exam_sync, results, ku_meta TO %I', :'runtime_role')
\gexec

SELECT format('GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I TO %I', schema_name, :'runtime_role')
FROM unnest(ARRAY['portal', 'exam_sync', 'results', 'ku_meta']) AS schemas(schema_name)
\gexec

SELECT format('GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %I TO %I', schema_name, :'runtime_role')
FROM unnest(ARRAY['portal', 'exam_sync', 'results', 'ku_meta']) AS schemas(schema_name)
\gexec

SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT ALL ON TABLES TO %I', :'migration_role', schema_name, :'runtime_role')
FROM unnest(ARRAY['portal', 'exam_sync', 'results', 'ku_meta']) AS schemas(schema_name)
\gexec

SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT ALL ON SEQUENCES TO %I', :'migration_role', schema_name, :'runtime_role')
FROM unnest(ARRAY['portal', 'exam_sync', 'results', 'ku_meta']) AS schemas(schema_name)
\gexec
