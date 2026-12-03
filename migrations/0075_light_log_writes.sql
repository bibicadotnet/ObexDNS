-- Migration 0075: keep the log write path light.
--
-- Earlier drafts of migrations 0073-0074 added write work for every logged query: a partial index on `reason` and a
-- trigger that counted each inserted row. Neither is needed any more:
--   * the Query Logs list answers every filter by scanning short time windows newest first (see getLogs / the logs
--     API), so no index is required for it;
--   * the per-hour row counts ('row' metric) are now added by the log flush itself, one upsert per hour / action /
--     device and batch instead of one trigger run per row (LogAggregationModel.createRollupUpsertStatements).
-- The trigger that subtracts deleted rows stays: it only runs when logs are deleted, never on the DNS write path.
-- Both statements are no-ops on a database that never had the objects.

DROP INDEX IF EXISTS idx_logs_profile_reason_time;
DROP TRIGGER IF EXISTS trg_logs_row_rollup_ins;
