-- Mission 03: one active verified rollout at a time. Safe to rerun.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_rollout ON jobs(kind) WHERE kind='rollout' AND stage IN ('queued','running');
