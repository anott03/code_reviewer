CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS review_runs (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  installation_id INTEGER NOT NULL,
  repository_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  status TEXT NOT NULL,
  github_run_id TEXT,
  github_run_attempt INTEGER,
  failure_message TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS review_runs_target
ON review_runs(repository_id, pr_number, head_sha);

CREATE INDEX IF NOT EXISTS review_runs_pr
ON review_runs(repository_id, pr_number, created_at);
