-- psql variables are escaped as SQL literals, and format() escapes the role identifier.
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'runtime_role', :'runtime_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'runtime_role')
\gexec

SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', :'runtime_role', :'runtime_password')
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'runtime_role')
\gexec
