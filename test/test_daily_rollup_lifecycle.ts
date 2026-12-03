/**
 * @file test_daily_rollup_lifecycle.ts
 * @description Lifecycle of the daily layer (migration 0073) that test_daily_rollup_layer.ts does not cover:
 *  1. retention deletes daily rows with the same threshold as hourly ones,
 *  2. orphaned profiles lose their daily rows and pointer,
 *  3. an older schema without the daily tables keeps working (reads, compaction, deletes, retention),
 *  4. a batch limit is shared fairly between profiles; without a limit one run folds the whole backlog,
 *  5. changing hourly rows of a compacted day (backfill) rewinds the pointer, and the next fold repairs the day.
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initServerfullDb } from "../src/serverfull/db";
import { LogModel } from "../src/models/log";
import { LogRetentionModel } from "../src/models/log/retention";
import { DAILY_DAYS_PER_PASS, DAILY_METRIC_TYPES } from "../src/models/log/aggregation";
import { SystemSettingsModel } from "../src/models/systemSettings";

const H = 3600;
const D = 86400;
const ROOT = process.cwd();

function newDb(name: string): { db: any; dir: string } {
  SystemSettingsModel.clearMemoryCache();
  const dir = path.join(os.tmpdir(), `dnsw-daily-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  const db = initServerfullDb(path.join(dir, "test.sqlite"), ROOT);
  return { db, dir };
}

function addProfile(db: any, id: string, retentionDays = 7): void {
  const now = Math.floor(Date.now() / 1000);
  db.rawDb
    .prepare("INSERT INTO profiles (id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, id, JSON.stringify({ log_retention_days: retentionDays }), now, now);
}

/** `days` days of hourly rows ending at the current hour: 4 heavy metrics x 3 keys per hour. */
function seedHourly(db: any, profileId: string, days: number, nowSec: number): void {
  const curHour = Math.floor(nowSec / H) * H;
  const ins = db.rawDb.prepare(
    "INSERT OR IGNORE INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count) VALUES (?,?,?,?,?,?,?)"
  );
  db.rawDb.exec("BEGIN");
  for (let i = 0; i < days * 24; i++) {
    const h = curHour - i * H;
    for (let k = 0; k < 3; k++) {
      ins.run(profileId, "domain", h, `d${k}.com`, "PASS", "", 1 + k);
      ins.run(profileId, "client", h, `10.0.0.${k}`, "VN", "", 1 + k);
      ins.run(profileId, "dest", h, k % 2 ? "US" : "DE", k % 2 ? "United States" : "Germany", "", 1 + k);
      ins.run(profileId, "isp", h, `isp${k}`, "US", "", 1 + k);
    }
    ins.run(profileId, "action", h, "PASS", "", "", 10);
  }
  db.rawDb.exec("COMMIT");
}

const one = (db: any, sql: string, ...args: any[]): any => db.rawDb.prepare(sql).get(...args);
const dailyCount = (db: any, pid: string): number =>
  one(db, "SELECT COUNT(*) AS c FROM daily_rollups WHERE profile_id = ?", pid).c;
const pointer = (db: any, pid: string): number =>
  one(db, "SELECT compacted_until AS c FROM rollup_daily_state WHERE profile_id = ?", pid)?.c ?? 0;

async function run() {
  console.log(">>> [TEST] daily rollup lifecycle");
  const dirs: string[] = [];
  const dbs: any[] = [];
  const open = (name: string) => {
    const r = newDb(name);
    dirs.push(r.dir);
    dbs.push(r.db);
    return r.db;
  };
  try {
    // ── 1. Retention ──────────────────────────────────────────────────────────
    {
      const db = open("retention");
      const now = Math.floor(Date.now() / 1000);
      addProfile(db, "p1", 7);
      seedHourly(db, "p1", 20, now);
      const agg = new LogModel(db).aggregation;
      await agg.compactDailyRollups(now);
      const before = dailyCount(db, "p1");
      assert.ok(one(db, "SELECT MIN(day_timestamp) AS t FROM daily_rollups WHERE profile_id = 'p1'").t < now - 15 * D, "setup: old daily rows exist");

      const retention = new LogRetentionModel(db, undefined, { DB: db, SERVERFULL: "true", IS_SERVERFULL: "true" } as any);
      await retention.cleanupGlobal(30, 1000, 20000);

      const minDay = one(db, "SELECT MIN(day_timestamp) AS t FROM daily_rollups WHERE profile_id = 'p1'").t;
      const minHour = one(db, "SELECT MIN(hour_timestamp) AS t FROM hourly_rollups WHERE profile_id = 'p1' AND metric_type = 'domain'").t;
      assert.ok(dailyCount(db, "p1") < before, "retention removed old daily rows");
      assert.ok(minDay >= now - 7 * D - 120, `no daily row older than the 7-day threshold remains (min ${minDay})`);
      assert.ok(minHour >= now - 7 * D - 120, "hourly follows the same threshold");
      const midDay = Math.floor((now - 2 * D) / D) * D;
      assert.ok(one(db, "SELECT COUNT(*) AS c FROM daily_rollups WHERE profile_id = 'p1' AND day_timestamp = ?", midDay).c > 0, "recent daily rows are kept");
      console.log("  PASS: retention deletes daily rows with the hourly threshold");

      // ── 2. Orphans ───────────────────────────────────────────────────────────
      db.rawDb.prepare("INSERT INTO daily_rollups (profile_id, metric_type, day_timestamp, key, sub_key, access_point_id, count) VALUES ('ghost','domain',?,'x.com','PASS','',3)").run(midDay);
      db.rawDb.prepare("INSERT INTO rollup_daily_state (profile_id, compacted_until) VALUES ('ghost', ?)").run(midDay + D);
      await retention.cleanupGlobal(30, 1000, 20000);
      assert.strictEqual(dailyCount(db, "ghost"), 0, "orphan daily rows are removed");
      assert.strictEqual(pointer(db, "ghost"), 0, "orphan pointer is removed");
      assert.ok(dailyCount(db, "p1") > 0, "live profile keeps its daily rows");
      console.log("  PASS: orphaned profile loses daily rows and pointer");
    }

    // ── 3. Older schema without the daily tables ───────────────────────────────
    {
      const db = open("noschema");
      const now = Math.floor(Date.now() / 1000);
      addProfile(db, "p1", 7);
      seedHourly(db, "p1", 12, now);
      db.rawDb.exec("DROP TABLE daily_rollups; DROP TABLE rollup_daily_state;");
      const logModel = new LogModel(db);
      assert.strictEqual(await logModel.aggregation.getDailyCompactedUntil("p1"), 0);
      assert.strictEqual(await logModel.aggregation.compactDailyRollups(now), 0, "compaction is a no-op, no throw");
      const top = await logModel.analytics.getTopAllowed("p1", now - 10 * D, now);
      assert.ok(top.length > 0, "analytics falls back to hourly_rollups");
      const retention = new LogRetentionModel(db, undefined, { DB: db, SERVERFULL: "true", IS_SERVERFULL: "true" } as any);
      await retention.cleanupGlobal(30, 1000, 20000);
      assert.ok(
        one(db, "SELECT MIN(hour_timestamp) AS t FROM hourly_rollups WHERE profile_id = 'p1'").t >= now - 7 * D - 120,
        "hourly retention still runs when the daily statements fail"
      );
      await logModel.deleteByProfile("p1");
      assert.strictEqual(one(db, "SELECT COUNT(*) AS c FROM hourly_rollups WHERE profile_id = 'p1'").c, 0, "deleteByProfile still clears hourly");
      console.log("  PASS: schema without daily tables keeps working");
    }

    // ── 4. Batch limit and unlimited run ───────────────────────────────────────
    {
      const db = open("fair");
      const now = Math.floor(Date.now() / 1000);
      addProfile(db, "pa", 60);
      addProfile(db, "pb", 60);
      seedHourly(db, "pa", 30, now);
      seedHourly(db, "pb", 30, now);
      const agg = new LogModel(db).aggregation;
      assert.strictEqual(await agg.compactDailyRollups(now, { batchLimit: 10 }), 10, "the limit stops the run");
      const a = pointer(db, "pa");
      const b = pointer(db, "pb");
      assert.ok(a > 0 && b > 0, "both profiles progressed in the same run");
      assert.ok(Math.abs(a - b) <= DAILY_DAYS_PER_PASS * D, `profiles are within one pass of each other (${(a - b) / D} days)`);
      // Default (0 = unlimited): one run finishes everything, however slow the pauses are.
      let pauses = 0;
      const rest = await agg.compactDailyRollups(now, { yield: async () => { pauses++; } });
      assert.strictEqual(pauses, rest * DAILY_METRIC_TYPES.length, "one pause after every statement");
      const closedUntil = Math.floor((now - 3 * H) / D) * D;
      assert.strictEqual(pointer(db, "pa"), closedUntil);
      assert.strictEqual(pointer(db, "pb"), closedUntil);
      assert.strictEqual(await agg.compactDailyRollups(now), 0, "nothing left");
      console.log("  PASS: batch limit is shared between profiles, unlimited run finishes the backlog");
    }

    // ── 5. Backfill rewinds the pointer ────────────────────────────────────────
    {
      const db = open("rewind");
      const now = Math.floor(Date.now() / 1000);
      addProfile(db, "p1", 60);
      seedHourly(db, "p1", 10, now);
      const logModel = new LogModel(db);
      const agg = logModel.aggregation;
      await agg.compactDailyRollups(now);
      const full = pointer(db, "p1");
      const day = Math.floor((now - 5 * D) / D) * D;
      const hour = day + 5 * H;
      const dailyOf = (metric: string) =>
        one(db, "SELECT COALESCE(SUM(count),0) AS c FROM daily_rollups WHERE profile_id='p1' AND metric_type=? AND day_timestamp=?", metric, day).c;
      const hourlyOf = (metric: string) =>
        one(db, "SELECT COALESCE(SUM(count),0) AS c FROM hourly_rollups WHERE profile_id='p1' AND metric_type=? AND hour_timestamp>=? AND hour_timestamp<?", metric, day, day + D).c;
      for (const m of DAILY_METRIC_TYPES) assert.strictEqual(dailyOf(m), hourlyOf(m), `${m}: daily equals hourly before the change`);

      // A late log of that hour is bridged into hourly_rollups by the backfill (adds to the existing rows).
      db.rawDb
        .prepare("INSERT INTO logs (profile_id, timestamp, id, client_ip, domain, record_type, action, geo_country) VALUES ('p1', ?, 1, '10.0.0.0', 'd0.com', 'A', 'PASS', 'VN')")
        .run(hour + 10);
      const rows = await agg.aggregateHourlyRollups(hour, hour + H);
      assert.ok(rows > 0, "backfill wrote rollup rows");
      assert.strictEqual(pointer(db, "p1"), day, "pointer rewound to the start of the changed day");
      assert.notStrictEqual(dailyOf("domain"), hourlyOf("domain"), "daily is stale until folded again");
      // While rewound, readers must not use the stale daily rows: the result equals the hourly-only result.
      const since = now - 9 * D;
      const rewound = await logModel.analytics.getTopAllowed("p1", since, now);
      db.rawDb.exec("DELETE FROM rollup_daily_state");
      const hourlyOnly = await logModel.analytics.getTopAllowed("p1", since, now);
      assert.deepStrictEqual(rewound, hourlyOnly, "no stale daily rows are read after the rewind");

      await agg.compactDailyRollups(now);
      assert.strictEqual(pointer(db, "p1"), full, "pointer is back at the last closed day");
      for (const m of DAILY_METRIC_TYPES) assert.strictEqual(dailyOf(m), hourlyOf(m), `${m}: daily repaired after refold`);
      console.log("  PASS: backfill of a compacted day rewinds the pointer and the refold repairs it");
    }

    // ── 6. Tunable options (DAILY_ROLLUP_LAG_HOURS / DAYS_PER_PASS are passed in by the cron) ──────────────
    {
      const db = open("options");
      const now = Math.floor(Date.now() / 1000);
      addProfile(db, "p1", 60);
      seedHourly(db, "p1", 12, now);
      const agg = new LogModel(db).aggregation;
      await agg.compactDailyRollups(now, { lagSec: 3 * D });
      assert.strictEqual(pointer(db, "p1"), Math.floor((now - 3 * D) / D) * D, "a longer lag leaves more recent days unfolded");
      const slow = () => new Promise<void>((r) => setTimeout(r, 2));
      const u = await agg.compactDailyRollups(now, { daysPerPass: 1, yield: slow });
      assert.ok(u > 0, "daysPerPass 1 still completes the backlog");
      assert.strictEqual(pointer(db, "p1"), Math.floor((now - 3 * H) / D) * D, "default lag folds up to the last closed day");
      console.log("  PASS: lag and days-per-pass options are honoured");
    }

    console.log(">>> [TEST] daily rollup lifecycle OK");
  } finally {
    for (const db of dbs) try { db.rawDb?.close?.(); } catch {}
    for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

run().then(() => process.exit(0)).catch((e) => {
  console.error("TEST FAILED:", e);
  process.exit(1);
});
