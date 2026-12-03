-- Durable operator work queue shared by the portal and exam services.
-- Payload contains one bounded command, never a serialized application database.
CREATE TABLE IF NOT EXISTS ku_meta.provision_jobs (
  id uuid PRIMARY KEY,
  target text NOT NULL CHECK (target IN ('portal', 'exam')),
  job_type text NOT NULL CHECK (length(job_type) BETWEEN 1 AND 80),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  completed_at timestamptz,
  result jsonb,
  error text
);
CREATE INDEX IF NOT EXISTS provision_jobs_pending_idx ON ku_meta.provision_jobs(target, created_at, id)
  WHERE status IN ('pending', 'processing');
