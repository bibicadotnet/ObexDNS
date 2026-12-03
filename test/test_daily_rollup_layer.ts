/**
 * @file test_daily_rollup_layer.ts
 * @description The daily layer (migration 0073) must be invisible to results: every long-range analytics query
 * returns exactly what it returns from hourly_rollups alone, compaction is idempotent and never touches the
 * open days, and deletes (profile clear) remove the daily rows.
 */
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NodeD1Database } from "../src/serverfull/db";
import { LogModel } from "../src/models/log";

const rawDb = new DatabaseSync(":memory:");
const db = new NodeD1Database(rawDb);
const logModel = new LogModel(db);
const agg = logModel.aggregation;
const H = 3600;
const D = 86400;

async function run() {
  console.log(">>> [TEST] daily rollup layer");
  rawDb.exec(`
    CREATE TABLE logs (
      profile_id TEXT NOT NULL, timestamp INTEGER NOT NULL, id INTEGER NOT NULL DEFAULT 1,
      client_ip TEXT, geo_country TEXT, domain TEXT NOT NULL, record_type TEXT NOT NULL,
      action TEXT NOT NULL, reason TEXT, answer TEXT, dest_geoip TEXT, dest_country_code TEXT,
      dest_country TEXT, ecs TEXT, upstream TEXT, latency INTEGER, access_point_id TEXT,
      PRIMARY KEY (profile_id, timestamp, id)
    ) WITHOUT ROWID;
  `);
  rawDb.exec("CREATE TABLE profiles (id TEXT PRIMARY KEY); INSERT INTO profiles (id) VALUES ('p1');");
  await agg.ensureRollupTables();
  rawDb.exec(fs.readFileSync(path.join(process.cwd(), "migrations/0073_daily_rollups.sql"), "utf8"));

  const now = Math.floor(Date.now() / 1000);
  const curHour = Math.floor(now / H) * H;
  const P = "p1";
  const ins = rawDb.prepare(
    "INSERT INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count) VALUES (?,?,?,?,?,?,?)"
  );
  // Deterministic pseudo-random data over 20 days.
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
  const aps = ["pc", "phone", ""];
  rawDb.exec("BEGIN");
  for (let i = 0; i < 20 * 24; i++) {
    const h = curHour - i * H;
    for (let k = 0; k < 40; k++) {
      const ap = aps[rnd(3)];
      const act = rnd(5) === 0 ? "BLOCK" : "PASS";
      const dom = `d${rnd(60)}.com`;
      try { ins.run(P, "domain", h, dom, act, ap, 1 + rnd(9)); } catch {}
      try { ins.run(P, "client", h, `10.0.0.${rnd(30)}`, rnd(2) ? "VN" : "", ap, 1 + rnd(9)); } catch {}
      try { ins.run(P, "dest", h, rnd(2) ? "US" : "DE", rnd(2) ? "United States" : "Germany", ap, 1 + rnd(9)); } catch {}
      try { ins.run(P, "isp", h, `isp${rnd(15)}`, rnd(2) ? "US" : "DE", ap, 1 + rnd(9)); } catch {}
    }
    try { ins.run(P, "action", h, "PASS", "", "pc", 50); } catch {}
  }
  rawDb.exec("COMMIT");

  const windows: [string, number, number][] = [
    ["7d live", now - 7 * D, now],
    ["14d live", now - 14 * D, now],
    ["19d live", now - 19 * D, now],
    ["custom past 12d..4d", now - 12 * D, now - 4 * D],
    ["custom past 15d..6d+17m", now - 15 * D + 13 * 60, now - 6 * D + 17 * 60]
  ];
  const queries = async (since: number, until: number, ap?: string) => ({
    allowed: await logModel.analytics.getTopAllowed(P, since, until, ap),
    blocked: await logModel.analytics.getTopBlocked(P, since, until, ap),
    clients: await logModel.analytics.getClients(P, since, until, ap),
    dests: await logModel.analytics.getDestinations(P, since, until, ap),
    isps: await logModel.analytics.getISPByCountry(P, undefined, since, until, ap),
    ispsUS: await logModel.analytics.getISPByCountry(P, "US", since, until, ap)
  });

  // Capture SQL to prove the daily path is really used after compaction.
  const sqls: string[] = [];
  const origPrepare = db.prepare.bind(db);
  (db as any).prepare = (sql: string) => { sqls.push(sql); return origPrepare(sql); };

  // 1. Baseline (no daily rows yet).
  const before: Record<string, any> = {};
  for (const [name, s, u] of windows) for (const ap of [undefined, "pc"]) before[`${name}|${ap}`] = await queries(s, u, ap);
  assert.ok(!sqls.some((q) => q.includes("FROM daily_rollups")), "no daily read before compaction");
  assert.strictEqual(await agg.getDailyCompactedUntil(P), 0);

  // 2. Compact. Open days (last 3h lag) must stay out.
  const units = await agg.compactDailyRollups(now);
  const until = await agg.getDailyCompactedUntil(P);
  assert.ok(units >= 19, `compacted ${units} days`);
  assert.ok(until <= Math.floor((now - 3 * H) / D) * D, "pointer never passes the lagged midnight");
  assert.ok(until > now - 2 * D, "pointer reaches the newest closed day");

  // 3. Same results through the daily path.
  sqls.length = 0;
  for (const [name, s, u] of windows) for (const ap of [undefined, "pc"]) {
    const after = await queries(s, u, ap);
    assert.deepStrictEqual(after, before[`${name}|${ap}`], `results differ for ${name} ap=${ap}`);
  }
  assert.ok(sqls.some((q) => q.includes("FROM daily_rollups")), "daily path used after compaction");
  console.log("  PASS: all analytics results identical with and without daily rows");

  // 4. Idempotent: rerun changes nothing, even after resetting the pointer.
  const snap = () => JSON.stringify(rawDb.prepare("SELECT * FROM daily_rollups ORDER BY 1,2,3,4,5,6").all());
  const s1 = snap();
  rawDb.prepare("UPDATE rollup_daily_state SET compacted_until = 0 WHERE profile_id = ?").run(P);
  await agg.compactDailyRollups(now);
  assert.strictEqual(snap(), s1, "recompaction yields the same rows");
  assert.strictEqual(await agg.getDailyCompactedUntil(P), until);
  assert.strictEqual(await agg.compactDailyRollups(now), 0, "nothing left to do");
  console.log("  PASS: compaction is idempotent");

  // 5. Clearing a profile removes daily rows and the pointer.
  await logModel.deleteByProfile(P);
  assert.strictEqual(rawDb.prepare("SELECT COUNT(*) c FROM daily_rollups").get()!.c, 0);
  assert.strictEqual(await agg.getDailyCompactedUntil(P), 0);
  console.log("  PASS: deleteByProfile clears the daily layer");
  console.log(">>> [TEST] daily rollup layer OK");
}
run().catch((e) => { console.error(e); process.exit(1); });
