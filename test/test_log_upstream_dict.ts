/**
 * @file test_log_upstream_dict.ts
 * @description logs.upstream stores the id of a log_upstreams row (migration 0076) instead of the full URL:
 *  new rows hold a short id, detail and export show the URL, rows written before the migration (URL in the column)
 *  still show as they are, and a missing dictionary row never refuses the log.
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initServerfullDb } from "../src/serverfull/db";
import { LogModel } from "../src/models/log";
import { SystemSettingsModel } from "../src/models/systemSettings";

SystemSettingsModel.clearMemoryCache();
const dir = path.join(os.tmpdir(), `dnsw-upstream-${Date.now()}-${Math.random().toString(36).slice(2)}`);
fs.mkdirSync(dir, { recursive: true });
const db: any = initServerfullDb(path.join(dir, "test.sqlite"), process.cwd());
const now = Math.floor(Date.now() / 1000);
db.rawDb.prepare("INSERT INTO profiles (id, name, settings, created_at, updated_at) VALUES ('p1','p1','{}',?,?)").run(now, now);

const A = "https://dns.example.net/dns-query/abcdef0123456789";
const B = "tls://dot.example.org:853";
const mk = (i: number, upstream: string | undefined) => ({
  profile_id: "p1", timestamp: now - 10 + i, id: 1000 + i, client_ip: "1.2.3.4", domain: `d${i}.test`,
  record_type: "A", action: "PASS", upstream, latency: 5
}) as any;

(async () => {
  const lm = new LogModel(db);
  const logs = [mk(0, A), mk(1, A), mk(2, B), mk(3, undefined)];
  await db.batch([...lm.createUpstreamStatements(logs), ...logs.map((l) => lm.createInsertStatement(l))]);

  const dict = db.rawDb.prepare("SELECT url FROM log_upstreams ORDER BY id").all().map((r: any) => r.url);
  assert.deepStrictEqual(dict, [A, B], "one dictionary row per distinct URL");
  const raw = db.rawDb.prepare("SELECT id, upstream FROM logs ORDER BY id").all();
  assert.ok(raw.slice(0, 3).every((r: any) => /^[0-9]+$/.test(r.upstream)), "rows hold an id");
  assert.strictEqual(raw[0].upstream, raw[1].upstream, "same URL, same id");
  assert.strictEqual(raw[3].upstream, null, "no upstream stays NULL");
  console.log("  ok: write stores ids");

  assert.strictEqual((await lm.getLog("p1", 1000, now - 10))!.upstream, A);
  assert.strictEqual((await lm.getLog("p1", 1002))!.upstream, B);
  assert.strictEqual((await lm.getLog("p1", 1003))!.upstream, null);
  const exported = await lm.getLogs("p1", { since: now - 100, until: now + 100, export: true } as any);
  assert.deepStrictEqual(exported.map((r: any) => r.upstream).sort(), [A, A, B, null].sort());
  console.log("  ok: detail and export show the URL");

  // A row written before the migration keeps its URL and is left alone.
  db.rawDb.prepare("UPDATE logs SET upstream = ? WHERE id = 1001").run("https://legacy.example/dns-query");
  assert.strictEqual((await lm.getLog("p1", 1001))!.upstream, "https://legacy.example/dns-query");
  console.log("  ok: legacy URL rows unchanged");

  // No dictionary row yet (statement built without createUpstreamStatements): the URL is the fallback.
  await db.batch([lm.createInsertStatement(mk(9, "https://new.example/dq"))]);
  assert.strictEqual((await lm.getLog("p1", 1009))!.upstream, "https://new.example/dq");
  console.log("  ok: missing dictionary row falls back to the URL");

  // insert() registers the URL itself.
  assert.ok(await lm.insert(mk(10, B)));
  assert.strictEqual((await lm.getLog("p1", 1010))!.upstream, B);
  assert.strictEqual(db.rawDb.prepare("SELECT COUNT(*) c FROM log_upstreams").get().c, 2);
  console.log("  ok: insert() path");

  // Size: the column no longer repeats the URL.
  const bytes = db.rawDb.prepare("SELECT SUM(LENGTH(upstream)) s FROM logs WHERE id IN (1000,1002)").get().s;
  assert.ok(bytes <= 4, `ids are short (${bytes})`);
  console.log("PASS test_log_upstream_dict");
})().catch((e) => { console.error(e); process.exit(1); });
