/**
 * @file test_log_dedupe.ts
 * @description PASS log dedupe: a resolution whose result equals the one logged last (same action, reason, upstream,
 * ECS and the same set of answer records, in any order) writes no row but is counted like a cache hit. Any change
 * writes a row. FAIL is always logged. Marks go away with the rows they stand for.
 */
import assert from "node:assert";
import {
  dnsCache,
  passLogMarks,
  claimPassLog,
  unmarkPassLogOf,
  clearBlockLogMarksFor,
  clearDnsCacheFor,
  clearAllBlockLogMarks
} from "../src/pipeline/cache";
import { flushAllPending } from "../src/pipeline/logBatcher";
import { recordSuccessAndCache, recordFailure } from "../src/pipeline/resolver/observability";
import { buildLogFingerprint, isLogDedupeEnabled } from "../src/pipeline/logDedupe";
import { setLocalGeoProvider } from "../src/utils/geoip";

(globalThis as any).caches = { default: undefined };

setLocalGeoProvider({
  isReady: () => true,
  lookup: (ip: string) => ({ ip, country_code: ip.startsWith("49.") ? "VN" : "SG", country: "X", isp: "ISP", org: "ISP" }) as any
} as any);

interface Row { sql: string; args: any[] }

function makeEnv(extra: Record<string, unknown> = {}) {
  const batches: Row[][] = [];
  const db: any = {
    prepare(sql: string) {
      return { bind: (...args: any[]) => ({ sql, args, first: async () => null, run: async () => ({ success: true, meta: { changes: 1 } }), all: async () => ({ results: [] }) }) };
    },
    async batch(stmts: Row[]) { batches.push(stmts); return stmts.map(() => ({ meta: { changes: 1 } })); }
  };
  return { env: { DB: db, ...extra } as any, batches };
}

const settings: any = { log_retention_days: 7, default_policy: "ALLOW" };
const req = new Request("https://dns.example/dns-query", { headers: { "CF-Connecting-IP": "203.0.113.9", "CF-IPCountry": "VN" } });
const rec = (data: string) => ({ name: "d.test", type: "A", data, ttl: 60 });

const logRows = (batches: Row[][], domain = "d.test") =>
  batches.flat().filter((r) => r.sql.includes("INSERT INTO logs") && r.args.includes(domain));
const hitCount = (batches: Row[][], action: string): number =>
  batches.flat().filter((r) => r.sql.includes("hourly_rollups") && r.args[1] === "hit_action" && r.args[3] === action)
    .reduce((n, r) => n + r.args[6], 0);

async function main() {
  const reset = () => { dnsCache.clear(); clearAllBlockLogMarks(); };

  // The harness: one resolution through the real recordSuccessAndCache, then flush.
  async function resolve(env: any, batches: Row[][], answers: string[], over: { upstream?: string; reason?: string; ecs?: string; ap?: string; type?: string; profile?: string; latencyMs?: number; wire?: Uint8Array } = {}) {
    const waits: Promise<unknown>[] = [];
    const ctx: any = { waitUntil: (p: Promise<unknown>) => waits.push(p) };
    const context: any = { profileId: over.profile ?? "p1", accessPointId: over.ap, startTime: Date.now() - (over.latencyMs ?? 5), env, ctx };
    recordSuccessAndCache(req, { name: "d.test", type: over.type ?? "A", raw: new Uint8Array() } as any, context, settings, "PASS",
      over.reason, answers.map(rec), over.wire ?? new Uint8Array([1, 2]), 60, over.upstream ?? "tls://u1.example", over.ecs);
    await Promise.all(waits);
    await flushAllPending(env);
  }

  // 1. Fingerprint: order of answers and latency do not matter; the rest does.
  {
    const base = { action: "PASS", reason: null, upstream: "u", ecs: null, answers: ["49.213.114.47", "49.213.114.50"] };
    assert.strictEqual(buildLogFingerprint(base), buildLogFingerprint({ ...base, answers: ["49.213.114.50", "49.213.114.47"] }));
    assert.notStrictEqual(buildLogFingerprint(base), buildLogFingerprint({ ...base, answers: ["49.213.114.47"] }));
    assert.notStrictEqual(buildLogFingerprint(base), buildLogFingerprint({ ...base, upstream: "u2" }));
    assert.notStrictEqual(buildLogFingerprint(base), buildLogFingerprint({ ...base, reason: "r" }));
    assert.notStrictEqual(buildLogFingerprint(base), buildLogFingerprint({ ...base, ecs: "1.2.3.0/24" }));
    assert.notStrictEqual(buildLogFingerprint(base), buildLogFingerprint({ ...base, answers: [] }));
    console.log("  ok: fingerprint ignores order, sees every other change");
  }

  // 2. The example of the discussion: same IPs in another order -> one row, repeat counted.
  {
    reset();
    const { env, batches } = makeEnv();
    await resolve(env, batches, ["49.213.114.47", "49.213.114.50"]);
    await resolve(env, batches, ["49.213.114.50", "49.213.114.47"], { latencyMs: 400 });
    assert.strictEqual(logRows(batches).length, 1, "same set, other order and other latency: not logged again");
    assert.strictEqual(hitCount(batches, "PASS"), 1, "the repeat is counted in the rollups");
    console.log("  ok: same IP set in another order is not logged again, but counted");
  }

  // 3. Anything that changes is logged: IP set, upstream, reason, ECS.
  {
    reset();
    const { env, batches } = makeEnv();
    await resolve(env, batches, ["49.213.114.47"]);
    await resolve(env, batches, ["8.8.8.8"]);                                      // other IP (VN -> SG here)
    await resolve(env, batches, ["8.8.8.8"], { upstream: "tls://u2.example" });    // other upstream
    await resolve(env, batches, ["8.8.8.8"], { upstream: "tls://u2.example", reason: "Rewrite" });
    await resolve(env, batches, ["8.8.8.8"], { upstream: "tls://u2.example", reason: "Rewrite", ecs: "14.173.20.0/24" });
    assert.strictEqual(logRows(batches).length, 5, "each change writes a row");
    await resolve(env, batches, ["8.8.8.8"], { upstream: "tls://u2.example", reason: "Rewrite", ecs: "14.173.20.0/24" });
    assert.strictEqual(logRows(batches).length, 5, "and the same again does not");
    // going back to an earlier value is a change too (compared with the LAST logged row)
    await resolve(env, batches, ["49.213.114.47"]);
    assert.strictEqual(logRows(batches).length, 6);
    console.log("  ok: IP set, upstream, reason and ECS changes are logged");
  }

  // 4. Device and record type have their own last row.
  {
    reset();
    const { env, batches } = makeEnv();
    await resolve(env, batches, ["1.1.1.1"], { ap: "a" });
    await resolve(env, batches, ["1.1.1.1"], { ap: "b" });
    await resolve(env, batches, ["1.1.1.1"], { ap: "a" });
    await resolve(env, batches, ["1.1.1.1"], { ap: "b" });
    await resolve(env, batches, ["1.1.1.1"], { ap: "a", type: "AAAA" });
    assert.strictEqual(logRows(batches).length, 3, "device a, device b and the AAAA query: one row each, no ping-pong");
    await resolve(env, batches, ["1.1.1.1"], { profile: "p2" });
    assert.strictEqual(logRows(batches).length, 4, "other profile logs its own");
    console.log("  ok: per device / type / profile");
  }

  // 5. A mark lives as long as its row.
  {
    reset();
    const { env, batches } = makeEnv();
    await resolve(env, batches, ["1.1.1.1"]);
    const ts = [...passLogMarks.values()][0].ts;
    clearBlockLogMarksFor(["p1"], ts);                       // cutoff = row time: the row is still there
    await resolve(env, batches, ["1.1.1.1"]);
    assert.strictEqual(logRows(batches).length, 1, "row not deleted: still deduped");
    clearBlockLogMarksFor(["p1"], ts + 1);                   // retention deleted rows older than ts + 1
    await resolve(env, batches, ["1.1.1.1"]);
    assert.strictEqual(logRows(batches).length, 2, "row deleted: the domain is logged again");
    clearBlockLogMarksFor(["p2"]);                           // another profile does not touch it
    await resolve(env, batches, ["1.1.1.1"]);
    assert.strictEqual(logRows(batches).length, 2);
    clearDnsCacheFor(["p1"]);                                // config change / delete all logs
    await resolve(env, batches, ["1.1.1.1"]);
    assert.strictEqual(logRows(batches).length, 3);
    console.log("  ok: marks are dropped with their rows (retention, config change)");
  }

  // 6. FAIL is never deduped.
  {
    reset();
    const { env, batches } = makeEnv();
    const waits: Promise<unknown>[] = [];
    const ctx: any = { waitUntil: (p: Promise<unknown>) => waits.push(p) };
    const context: any = { profileId: "p1", startTime: Date.now(), env, ctx };
    for (let i = 0; i < 3; i++) recordFailure(req, { name: "d.test", type: "A", raw: new Uint8Array() } as any, context, settings, "tls://u1.example", new Error("timeout"));
    await Promise.all(waits);
    await flushAllPending(env);
    assert.strictEqual(logRows(batches).length, 3, "every failure is logged");
    console.log("  ok: FAIL always logged");
  }

  // 7. Switch off: LOG_DEDUPE=false logs every miss, as before.
  {
    reset();
    assert.strictEqual(isLogDedupeEnabled({}), true);
    assert.strictEqual(isLogDedupeEnabled({ LOG_DEDUPE: "false" }), false);
    assert.strictEqual(isLogDedupeEnabled({ LOG_DEDUPE: "0" }), false);
    assert.strictEqual(isLogDedupeEnabled({ LOG_DEDUPE: "true" }), true);
    const { env, batches } = makeEnv({ LOG_DEDUPE: "false" });
    await resolve(env, batches, ["1.1.1.1"]);
    await resolve(env, batches, ["1.1.1.1"]);
    assert.strictEqual(logRows(batches).length, 2);
    assert.strictEqual(passLogMarks.size, 0, "no marks while off");
    console.log("  ok: LOG_DEDUPE=false restores one row per miss");
  }

  // 8. A row lost before it was written gives its mark back.
  {
    reset();
    const c1 = claimPassLog("p1", "a", "A", "x.test", "fp", 100);
    assert.strictEqual(c1.duplicate, false);
    assert.strictEqual(claimPassLog("p1", "a", "A", "X.test", "fp", 101).duplicate, true, "case-insensitive");
    c1.release();
    assert.strictEqual(claimPassLog("p1", "a", "A", "x.test", "fp", 102).duplicate, false, "released: logged next time");
    // a newer row must not lose its mark to an older lost one
    const old = claimPassLog("p1", "a", "A", "y.test", "fp1", 200);
    claimPassLog("p1", "a", "A", "y.test", "fp2", 201);
    old.release();
    assert.strictEqual(claimPassLog("p1", "a", "A", "y.test", "fp2", 202).duplicate, true);
    unmarkPassLogOf({ profile_id: "p1", access_point_id: "a", record_type: "A", domain: "y.test", timestamp: 201 });
    assert.strictEqual(claimPassLog("p1", "a", "A", "y.test", "fp2", 203).duplicate, false);
    console.log("  ok: lost rows release their marks, newer marks are kept");
  }

  // 9. Upstream failure replies (SERVFAIL...) are never deduped; NXDOMAIN and NODATA are told apart.
  {
    reset();
    const reply = (rcode: number) => { const b = new Uint8Array(12); b[3] = rcode; return b; };
    const { env, batches } = makeEnv();
    for (let i = 0; i < 3; i++) await resolve(env, batches, [], { wire: reply(2) });          // SERVFAIL x3
    assert.strictEqual(logRows(batches).length, 3, "every SERVFAIL reply is logged");
    assert.strictEqual(passLogMarks.size, 0, "no mark for failure replies");
    reset();
    const { env: env2, batches: b2 } = makeEnv();
    await resolve(env2, b2, [], { wire: reply(0) });                                            // NODATA
    await resolve(env2, b2, [], { wire: reply(0) });                                            // again: deduped
    assert.strictEqual(logRows(b2).length, 1);
    await resolve(env2, b2, [], { wire: reply(3) });                                            // NXDOMAIN: a change
    assert.strictEqual(logRows(b2).length, 2);
    console.log("  ok: failure replies always logged, NXDOMAIN differs from NODATA");
  }

  // 10. A mark stays small whatever the answer holds.
  {
    const big = ["x".repeat(4000), "y".repeat(4000)];
    const fp = buildLogFingerprint({ action: "PASS", reason: null, upstream: "u", ecs: null, answers: big });
    assert.ok(fp.length < 30, `fingerprint is compact (${fp.length})`);
    assert.strictEqual(fp, buildLogFingerprint({ action: "PASS", reason: null, upstream: "u", ecs: null, answers: [big[1], big[0]] }));
    assert.notStrictEqual(fp, buildLogFingerprint({ action: "PASS", reason: null, upstream: "u", ecs: null, answers: [big[0], "y".repeat(3999) + "z"] }));
    console.log("  ok: fingerprint is a short hash");
  }

  console.log(">>> [PASS] log dedupe");
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
