-- Migration 0073: daily layer on top of hourly_rollups.
-- Long Analytics ranges (7-30 days) sum up to 24 rows per key per day from hourly_rollups. daily_rollups holds
-- one row per key per UTC day for the heavy metrics (domain, client, dest, isp), built from CLOSED days of
-- hourly_rollups by the cron (never on the DNS write path). rollup_daily_state.compacted_until is the exclusive
-- end (UTC midnight) of the days already folded in; readers use daily rows only below it and hourly rows above.
CREATE TABLE IF NOT EXISTS daily_rollups (
  profile_id TEXT NOT NULL,
  metric_type TEXT NOT NULL,
  day_timestamp INTEGER NOT NULL,
  key TEXT NOT NULL,
  sub_key TEXT NOT NULL DEFAULT '',
  access_point_id TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (profile_id, metric_type, day_timestamp, key, sub_key, access_point_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS rollup_daily_state (
  profile_id TEXT PRIMARY KEY,
  compacted_until INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
