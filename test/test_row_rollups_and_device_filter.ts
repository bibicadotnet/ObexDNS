/**
 * @file test_row_rollups_and_device_filter.ts
 * @description Equivalence of the fast Query Logs read paths with the raw `logs` table:
 *   1. 'row' rollups (counted at flush, decremented by the delete trigger, migration 0074) equal the log rows after inserts, deletes, retention cuts;
 *   2. exact counters (getSummary exact) equal COUNT(*) over the raw rows for device / status / window combinations;
 *   3. the device filter of getLogs (read through the active hours) returns exactly the rows of the plain query,
 *      for rare, missing and common devices, with cursors, statuses and windows that cut hours in the middle;
 *   4. daily compaction never touches the 'row' metric; deleting a profile removes its row rollups;
 *   5. a database without the delete trigger falls back to the plain queries with identical answers.
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initServerfullDb } from "../src/serverfull/db";
import { LogModel } from "../src/models/log";

const D = 86400;
const H = 3600;
const NOW = 400 * D + 5 * H + 1234;
const realNow = Date.now;
Date.now = () => NOW * 1000;

let seed = 99;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obex-rowdev-"));
  const db: any = initServerfullDb(path.join(dir, "t.sqlite"), process.cwd());
  const raw = db.rawDb;
  const lm = new LogModel(db);
  raw.prepare("INSERT INTO profiles (id, name, settings, created_at, updated_at) VALUES ('p','p','{}',?,?)").run(NOW, NOW);
  raw.prepare("INSERT INTO profiles (id, name, settings, created_at, updated_at) VALUES ('q','q','{}',?,?)").run(NOW, NOW);

  // Logs go in the way the DNS flush writes them: rollup upserts (incl. 'row' counts) + log rows, 40 per transaction.
  let id = 1;
  const actions = ["PASS", "PASS", "PASS", "BLOCK", "FAIL"];
  const batch: any[] = [];
  const flush = async () => {
    if (!batch.length) return;
    await db.batch([...lm.aggregation.createRollupUpsertStatements(batch), ...batch.map((l: any) => lm.createInsertStatement(l))]);
    batch.length = 0;
  };
  for (let i = 0; i < 30000; i++) {
    const ts = NOW - Math.floor(rnd() * 20 * D);
    const r = rnd();
    // apRare: a few rows in a few hours; apMid: some hundred hours; apCommon: everywhere; null: no device
    const ap = r < 0.0004 ? "apRare" : r < 0.05 ? "apMid" : r < 0.8 ? "apCommon" : null;
    const action = actions[Math.floor(rnd() * actions.length)];
    batch.push({
      profile_id: i % 11 === 0 ? "q" : "p", timestamp: ts, id: id++, client_ip: `10.0.0.${i % 9}`, domain: `d${i % 50}.com`,
      record_type: "A", action, access_point_id: ap, reason: action === "BLOCK" ? "ads" : null
    });
    if (batch.length === 40) await flush();
  }
  await flush();

  const rows = (sql: string, ...a: any[]) => raw.prepare(sql).all(...a);
  const rowRollups = () =>
    rows("SELECT profile_id p, hour_timestamp h, key k, access_point_id a, count c FROM hourly_rollups WHERE metric_type='row' AND count > 0 ORDER BY 1,2,3,4");
  const logCounts = () =>
    rows("SELECT profile_id p, (timestamp/3600)*3600 h, action k, COALESCE(access_point_id,'') a, COUNT(*) c FROM logs GROUP BY 1,2,3,4 ORDER BY 1,2,3,4");

  // 1. rollups == rows after inserts, deletes, a retention-style cut and a single insert through the model
  assert.deepStrictEqual(rowRollups(), logCounts(), "row rollups equal log rows after bulk insert");
  raw.prepare("DELETE FROM logs WHERE id % 7 = 0").run();
  assert.deepStrictEqual(rowRollups(), logCounts(), "... after deletes");
  await lm.deleteLogsChunked("p", NOW - 10 * D, 500, 0);
  assert.deepStrictEqual(rowRollups(), logCounts(), "... after a chunked retention delete");
  batch.push({ profile_id: "p", timestamp: NOW - 100, id: 999999, client_ip: "1.1.1.1", domain: "x.com", record_type: "A", action: "PASS", access_point_id: "apMid" });
  await flush();
  assert.deepStrictEqual(rowRollups(), logCounts(), "... after one more flush");
  console.log("  PASS: row rollups follow every writer");

  // 2. exact counters == raw COUNT(*)
  const windows: [number, number][] = [
    [NOW - 20 * D, NOW],
    [NOW - 7 * D - 1500, NOW - 2 * D + 777],
    [NOW - 3 * H - 11, NOW - 5],
    [NOW - 10 * D, NOW - 10 * D + H - 3] // inside one hour
  ];
  for (const [since, until] of windows) {
    for (const ap of [undefined, "apRare", "apMid", "apCommon", "apNone"]) {
      for (const status of [undefined, "PASS", "BLOCK", "FAIL"]) {
        const got = await lm.analytics.getSummary("p", since, until, undefined, ap, undefined, undefined, status, true);
        let sql = "SELECT action, COUNT(*) c FROM logs WHERE profile_id='p' AND timestamp >= ? AND timestamp <= ?";
        const args: any[] = [since, until];
        if (ap) { sql += " AND access_point_id = ?"; args.push(ap); }
        if (status) { sql += " AND action = ?"; args.push(status); }
        sql += " GROUP BY action ORDER BY action";
        const want = rows(sql, ...args).map((r: any) => `${r.action}:${r.c}`);
        const have = got.map((r: any) => `${r.action}:${r.count}`).sort();
        assert.deepStrictEqual(have, want, `counters ap=${ap} status=${status} [${since},${until}]`);
      }
    }
  }
  console.log("  PASS: exact counters equal COUNT(*)");

  // 3. device filter == plain query
  const plain = (since: number, until: number, ap: string, status?: string, before?: number, beforeId?: number, limit = 50) => {
    let sql = "SELECT id, timestamp FROM logs WHERE profile_id='p' AND access_point_id = ? AND timestamp >= ? AND timestamp <= ?";
    const args: any[] = [ap, since, until];
    if (status) { sql += " AND action = ?"; args.push(status); }
    if (before) {
      if (beforeId !== undefined) { sql += " AND (timestamp < ? OR (timestamp = ? AND id < ?))"; args.push(before, before, beforeId); }
      else { sql += " AND timestamp < ?"; args.push(before); }
    }
    sql += ` ORDER BY timestamp DESC, id DESC LIMIT ${limit}`;
    return rows(sql, ...args).map((r: any) => `${r.timestamp}:${r.id}`);
  };
  let checked = 0;
  for (const [since, until] of windows) {
    for (const ap of ["apRare", "apMid", "apCommon", "apNone"]) {
      for (const status of [undefined, "PASS", "BLOCK"]) {
        for (const limit of [5, 50, 400]) {
          const got = (await lm.getLogs("p", { since, until, access_point_id: ap, status, limit })).map((r: any) => `${r.timestamp}:${r.id}`);
          assert.deepStrictEqual(got, plain(since, until, ap, status, undefined, undefined, limit), `list ap=${ap} status=${status} limit=${limit}`);
          checked++;
        }
      }
    }
  }
  // cursor pagination through a device, page by page, equals one big query
  for (const ap of ["apMid", "apRare"]) {
    const all = plain(NOW - 20 * D, NOW, ap, undefined, undefined, undefined, 1000);
    const paged: string[] = [];
    let before: number | undefined, beforeId: number | undefined;
    for (;;) {
      const page = await lm.getLogs("p", { since: NOW - 20 * D, until: NOW, access_point_id: ap, limit: 7, before, beforeId });
      if (!page.length) break;
      paged.push(...page.map((r: any) => `${r.timestamp}:${r.id}`));
      before = page[page.length - 1].timestamp; beforeId = page[page.length - 1].id;
    }
    assert.deepStrictEqual(paged, all, `cursor pagination for ${ap}`);
  }
  console.log(`  PASS: device filter equals the plain query (${checked} combinations + cursor pages)`);

  // the rare / missing device must not scan logs at all (answered from rollups)
  const sqls: string[] = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = (q: string) => { sqls.push(q); return origPrepare(q); };
  const none = await lm.getLogs("p", { since: NOW - 20 * D, until: NOW, access_point_id: "apNone", limit: 50 });
  assert.strictEqual(none.length, 0);
  assert.ok(!sqls.some((q) => /FROM logs l/.test(q)), "a device without rows never reads the logs table");
  db.prepare = origPrepare;

  // 4. daily compaction leaves 'row' alone; deleteByProfile clears the profile's row rollups
  await lm.aggregation.compactDailyRollups(NOW, {});
  assert.strictEqual(raw.prepare("SELECT COUNT(*) c FROM daily_rollups WHERE metric_type='row'").get().c, 0, "no daily row metric");
  assert.deepStrictEqual(rowRollups(), logCounts(), "row rollups unchanged by compaction");
  await lm.deleteByProfile("q");
  assert.strictEqual(raw.prepare("SELECT COUNT(*) c FROM hourly_rollups WHERE profile_id='q' AND metric_type='row' AND count > 0").get().c, 0);
  console.log("  PASS: compaction ignores 'row'; profile delete clears it");

  // 5. no triggers -> plain paths, same answers
  const expectCounters = await lm.analytics.getSummary("p", NOW - 20 * D, NOW, undefined, "apMid", undefined, undefined, undefined, true);
  const expectList = (await lm.getLogs("p", { since: NOW - 20 * D, until: NOW, access_point_id: "apMid" })).map((r: any) => r.id);
  const db2: any = initServerfullDb(path.join(dir, "t2.sqlite"), process.cwd());
  db2.rawDb.exec("DROP TRIGGER trg_logs_row_rollup_del;");
  db2.rawDb.prepare("INSERT INTO profiles (id, name, settings, created_at, updated_at) VALUES ('p','p','{}',?,?)").run(NOW, NOW);
  
  db2.rawDb.exec(`ATTACH DATABASE '${path.join(dir, "t.sqlite")}' AS src`);
  db2.rawDb.exec("INSERT INTO logs (profile_id, timestamp, id, client_ip, domain, record_type, action, access_point_id) SELECT profile_id, timestamp, id, client_ip, domain, record_type, action, access_point_id FROM src.logs WHERE profile_id='p'");

  const lm2 = new LogModel(db2);
  const gotCounters = await lm2.analytics.getSummary("p", NOW - 20 * D, NOW, undefined, "apMid", undefined, undefined, undefined, true);
  const gotList = (await lm2.getLogs("p", { since: NOW - 20 * D, until: NOW, access_point_id: "apMid" })).map((r: any) => r.id);
  assert.deepStrictEqual(gotCounters, expectCounters, "fallback counters identical");
  assert.deepStrictEqual(gotList, expectList, "fallback list identical");
  console.log("  PASS: fallback without triggers gives identical answers");
  console.log(">>> [TEST] row rollups and device filter OK");
}

main().then(() => { Date.now = realNow; }).catch((e) => { Date.now = realNow; console.error(">>> [TEST ERROR]", e); process.exit(1); });
