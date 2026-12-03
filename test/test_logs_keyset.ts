/**
 * @file test_logs_keyset.ts
 * @description Query Logs pagination uses the (timestamp, id) keyset cursor: many rows sharing one second
 * are neither skipped nor repeated across page boundaries, and the old `before`-only call still works.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { initServerfullDb } from "../src/serverfull/db";
import { LogCoreModel } from "../src/models/log/core";

const ROOT = path.resolve(__dirname, "..");

async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obex-keyset-"));
  const db: any = initServerfullDb(path.join(dir, "t.sqlite"), ROOT);
  try {
    db.rawDb
      .prepare("INSERT INTO profiles (id, name, settings, created_at, updated_at) VALUES ('p','p','{}',1,1)")
      .run();
    const ins = db.rawDb.prepare(
      "INSERT INTO logs (profile_id, timestamp, id, client_ip, domain, record_type, action) VALUES ('p', ?, ?, '1.2.3.4', 'a.com', 'A', 'PASS')"
    );
    // 5 seconds x 7 rows each; ids deliberately not aligned with page size so boundaries land inside a second.
    let id = 1;
    for (let ts = 1000; ts < 1005; ts++) for (let i = 0; i < 7; i++) ins.run(ts, id++);
    const total = id - 1;

    const model = new LogCoreModel(db);
    const walk = async (pageSize: number, withId: boolean): Promise<number[]> => {
      const seen: number[] = [];
      let before: number | undefined;
      let beforeId: number | undefined;
      for (let guard = 0; guard < 100; guard++) {
        const rows = await model.getLogs("p", {
          since: 0,
          until: 2000,
          limit: pageSize,
          before,
          beforeId: withId ? beforeId : undefined
        });
        if (rows.length === 0) break;
        for (const r of rows) seen.push(r.id as number);
        const last = rows[rows.length - 1];
        before = last.timestamp as number;
        beforeId = last.id as number;
        if (rows.length < pageSize) break;
      }
      return seen;
    };

    for (const size of [1, 3, 5, 7, 10]) {
      const ids = await walk(size, true);
      assert.strictEqual(ids.length, total, `page ${size}: every row exactly once`);
      assert.strictEqual(new Set(ids).size, total, `page ${size}: no duplicates`);
      const sorted = [...ids].sort((a, b) => b - a);
      assert.deepStrictEqual(ids, sorted, `page ${size}: newest first by (timestamp, id)`);
    }
    console.log("  ok: keyset walk returns all rows once for several page sizes");

    // The old cursor (timestamp only) is what lost rows; keep it working but prove the bug it had.
    const legacy = await walk(5, false);
    assert.ok(legacy.length < total, "timestamp-only cursor skips rows that share the boundary second");
    console.log("  ok: legacy cursor still accepted (and shown to skip %d rows)", total - legacy.length);
    console.log("PASS test_logs_keyset");
  } finally {
    try { db.rawDb.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
