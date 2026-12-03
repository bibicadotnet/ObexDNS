/**
 * @file test_windowed_scan.ts
 * @description 1. Walking a filtered Query Logs list window by window (growing windows, cursor + id, page limit)
 *   returns exactly the rows of the plain query, in the same order, and ends with the complete flag.
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initServerfullDb } from "../src/serverfull/db";
import { LogModel } from "../src/models/log";

const D = 86400;
const NOW = 400 * D + 5 * 3600 + 1234;
const realNow = Date.now;
Date.now = () => NOW * 1000;
let seed = 7;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obex-win-"));
  const db: any = initServerfullDb(path.join(dir, "t.sqlite"), process.cwd());
  const raw = db.rawDb;
  const lm: any = new LogModel(db);
  raw.prepare("INSERT INTO profiles (id, name, settings, created_at, updated_at) VALUES ('p','p','{}',?,?)").run(NOW, NOW);
  let id = 1;
  const batch: any[] = [];
  const flush = async () => {
    if (!batch.length) return;
    await db.batch([...lm.aggregation.createRollupUpsertStatements(batch), ...batch.map((l: any) => lm.createInsertStatement(l))]);
    batch.length = 0;
  };
  const T0 = NOW - 6 * D;
  for (let i = 0; i < 12000; i++) {
    // clustered timestamps (duplicates on purpose) with gaps of several hours
    const ts = T0 + Math.floor(rnd() * 3 * D) + (rnd() < 0.5 ? 0 : 3 * D - 3600);
    const r = rnd();
    batch.push({
      profile_id: "p", timestamp: ts, id: id++, client_ip: `10.0.${i % 300}.1`, domain: i % 977 === 0 ? "rare.example" : `d${i % 400}.com`,
      record_type: "A", action: r < 0.01 ? "FAIL" : r < 0.3 ? "BLOCK" : "PASS", access_point_id: i % 5 === 0 ? "apX" : null
    });
    if (batch.length === 40) await flush();
  }
  await flush();

  const WINDOWS = [300, 600, 900, 1800, 3600];
  const since = NOW - 7 * D, until = NOW;
  const cases: any[] = [{ status: "BLOCK" }, { status: "FAIL" }, { search: "rare.example" }, { status: "PASS", access_point_id: "apX" }, { search: "nomatch-zzz" }];
  for (const f of cases) {
    const plain: string[] = [];
    for (let b: number | undefined, bi: number | undefined; ; ) {
      const page = await lm.getLogs("p", { since, until, limit: 1000, before: b, beforeId: bi, ...f });
      plain.push(...page.map((r: any) => `${r.timestamp}:${r.id}`));
      if (page.length < 1000) break;
      b = page[page.length - 1].timestamp; bi = page[page.length - 1].id;
    }
    for (const pageSize of [50, 7]) {
      const got: string[] = [];
      let before: number | undefined, beforeId: number | undefined, step = 0, complete = false, requests = 0;
      while (!complete) {
        let collected = 0;
        while (collected < pageSize && !complete) {
          const win = WINDOWS[Math.min(step++, WINDOWS.length - 1)];
          const limit = pageSize - collected;
          const upper = before ?? until + 1;
          const lower = Math.max(since, upper - win);
          const rows = await lm.getLogs("p", { since: lower, until, before: upper, beforeId, limit, ...f }, true);
          requests++;
          const full = rows.length >= limit;
          const last = rows[rows.length - 1];
          before = full && last ? last.timestamp : lower;
          beforeId = full && last ? last.id : undefined;
          complete = !full && lower <= since;
          got.push(...rows.map((r: any) => `${r.timestamp}:${r.id}`));
          collected += rows.length;
          assert.ok(requests < 100000, "scan must terminate");
        }
      }
      assert.deepStrictEqual(got, plain, `windowed == plain for ${JSON.stringify(f)} page=${pageSize}`);
    }
  }
  console.log("  PASS: windowed scan equals the plain query (duplicates, gaps, cursors, page sizes)");

  console.log(">>> [TEST] windowed scan OK");
}
main().then(() => { Date.now = realNow; }).catch((e) => { Date.now = realNow; console.error(">>> [TEST ERROR]", e); process.exit(1); });
