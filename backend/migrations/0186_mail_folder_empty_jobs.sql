-- Durable background job for emptying a native mail folder.
--
-- Emptying a Graph or Gmail folder is one provider DELETE per message: minutes of
-- work for a large folder. It used to live only in the request's in-memory promise,
-- so a restart lost the job and left the folder half empty with no record of what
-- had been attempted. This row is the job's durable cursor and lease: a restarted
-- server resumes from the last committed page, and only confirmed provider
-- deletions are removed locally.
--
-- Additive only: a new table, no existing row is read or rewritten and no mail is
-- touched by the migration itself.
CREATE TABLE mail_folder_empty_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  account_id UUID NOT NULL,
  folder TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'completed', 'failed')),
  -- messages.id of the last page committed; the resume point of the sweep.
  cursor UUID,
  attempted INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  refused INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  lease_token UUID,
  lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, folder),
  FOREIGN KEY (account_id, user_id) REFERENCES email_accounts(id, user_id) ON DELETE CASCADE
);

-- Startup resume scans only unfinished jobs whose lease expired.
CREATE INDEX mail_folder_empty_jobs_resume
  ON mail_folder_empty_jobs (state, lease_until)
  WHERE state IN ('pending', 'running');
