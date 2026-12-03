-- Migration 0074: Exact per-hour row counts of the logs table (hourly_rollups, metric_type = 'row').
--
-- The counters on top of the Query Logs tab (total / passed / blocked / ...) count the rows of `logs` in the
-- selected window. COUNT(*) walks every row of the window: ~500 ms for 30 days at 2M rows, on every filter change
-- and refresh, and the synchronous SQLite driver blocks the whole event loop (DNS included) while it runs.
-- They now read these per-hour counts (one row per hour, action and device) plus the two partial edge hours.
--
-- 'row' differs from the 'action' metric: 'action' also counts DNS cache hits (which write no log row), 'row'
-- counts exactly the rows that exist in `logs`.
--
-- The log flush adds the counts itself (LogAggregationModel.createRollupUpsertStatements: one upsert per hour,
-- action and device in each batch, in the same transaction as the log rows). A trigger on delete subtracts the rows
-- that leave `logs` (retention, the per-profile row cap, profile delete). There is deliberately no insert trigger:
-- it would run once per log row on the DNS write path.
-- Zero-count rows left behind by deletes are removed with the other hourly rollups once their hour expires.

CREATE TABLE IF NOT EXISTS hourly_rollups (
    profile_id TEXT NOT NULL,
    metric_type TEXT NOT NULL,
    hour_timestamp INTEGER NOT NULL,
    key TEXT NOT NULL,
    sub_key TEXT NOT NULL DEFAULT '',
    access_point_id TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id)
) WITHOUT ROWID;

DROP TRIGGER IF EXISTS trg_logs_row_rollup_ins;
DROP TRIGGER IF EXISTS trg_logs_row_rollup_del;

-- Backfill from the rows that exist right now (idempotent: a re-run overwrites with the real count).
INSERT INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count)
SELECT profile_id, 'row', (timestamp / 3600) * 3600, action, '', COALESCE(access_point_id, ''), COUNT(*)
FROM logs
GROUP BY profile_id, (timestamp / 3600) * 3600, action, COALESCE(access_point_id, '')
ON CONFLICT (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id)
DO UPDATE SET count = excluded.count;

CREATE TRIGGER trg_logs_row_rollup_del AFTER DELETE ON logs
BEGIN
  UPDATE hourly_rollups SET count = count - 1
  WHERE profile_id = OLD.profile_id
    AND metric_type = 'row'
    AND hour_timestamp = (OLD.timestamp / 3600) * 3600
    AND key = OLD.action
    AND sub_key = ''
    AND access_point_id = COALESCE(OLD.access_point_id, '');
END;
