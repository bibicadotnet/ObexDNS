/// <reference types="node" />
/**
 * @file test_query_cleanup.ts
 * @description Covers migration 0071 (E2EE leftovers + redundant indexes + covering indexes) and the
 * query / cache changes that go with it:
 *   - 0071 applied on top of a populated 0070 database (E2EE data, legacy mixed-case rules)
 *   - ProfileModel.findByKey (two lookups) behaves like the old UNION ALL query, without a temp b-tree
 *   - RuleModel.getRuleByPattern* compare normalized patterns and seek idx_rules_profile_pattern
 *   - SessionModel.getSessionsByUser seeks idx_sessions_user_expires without a temp b-tree
 *   - resolveServerIdentity retries soon when the identity is incomplete instead of caching it for 6 hours
 */

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NodeD1Database, runMigrations } from "../src/serverfull/db";
import { ProfileModel } from "../src/models/profile";
import { RuleModel } from "../src/models/rule";
import { SessionModel } from "../src/models/session";
import { resolveServerIdentity } from "../src/utils/serverIdentity";

const MIGRATIONS_DIR = path.join(process.cwd(), "migrations");
const MIGRATION_0071 = fs.readdirSync(MIGRATIONS_DIR).find((f) => f.startsWith("0071_"));

interface IndexInfo {
  name: string;
  unique: boolean;
  partial: boolean;
  cols: string[];
}

function indexesOf(db: DatabaseSync, table: string): IndexInfo[] {
  const list = db.prepare(`PRAGMA index_list(${table})`).all() as any[];
  return list.map((i) => ({
    name: i.name as string,
    unique: i.unique === 1,
    partial: i.partial === 1,
    cols: (db.prepare(`PRAGMA index_info(${i.name})`).all() as any[]).map((c) => c.name as string)
  }));
}

function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name);
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as any[]).map((c) => c.name);
}

function indexNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as any[]).map((r) => r.name);
}

function plan(db: DatabaseSync, sql: string, params: any[]): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as any[]).map((r) => r.detail).join(" | ");
}

/** True when `cols` is the leading prefix of some index (including PK / UNIQUE autoindexes) of the table. */
function hasCoveringPrefix(db: DatabaseSync, table: string, cols: string[], mustBeUnique = false): boolean {
  return indexesOf(db, table).some(
    (i) => !i.partial && (!mustBeUnique || i.unique) && cols.every((c, n) => i.cols[n] === c)
  );
}

async function testMigrationOnPopulatedDb() {
  assert.ok(MIGRATION_0071, "migration 0071 must exist");
  assert.ok(!fs.readdirSync(MIGRATIONS_DIR).some((f) => f.startsWith("0072_")), "0072 was merged into 0071");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obex-mig-"));
  try {
    for (const f of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < "0071")) {
      fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    }
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    runMigrations(db, dir);

    // The state before 0071 must still have what 0071 removes (otherwise this test proves nothing)
    assert.ok(tableNames(db).includes("kem_keys"), "kem_keys exists before 0071");
    assert.ok(columnNames(db, "logs").includes("kem_key_id"), "logs.kem_key_id exists before 0071");
    for (const idx of ["idx_users_username", "idx_access_points_token", "idx_passkeys_credential", "idx_list_blooms_list",
      "idx_lists_profile", "idx_lists_profile_id", "idx_profiles_list_updated_at", "idx_sessions_user", "idx_rules_profile",
      "idx_logs_kem_key_id"]) {
      assert.ok(indexNames(db).includes(idx), `${idx} exists before 0071`);
    }

    // Populate data that 0071 has to cope with
    const now = Math.floor(Date.now() / 1000);
    db.exec(`
      INSERT INTO users (id, username, hashed_password, role, created_at) VALUES ('u1', 'admin', 'x', 'admin', ${now});
      INSERT INTO profiles (id, name, settings, owner_id, profile_key, created_at, updated_at, list_updated_at)
        VALUES ('p1', 'P1', '{}', 'u1', 'k1', ${now}, ${now}, ${now});
      INSERT INTO kem_keys (id, profile_id, kem_ct, created_at, expires_at) VALUES ('kem1', 'p1', 'ct', ${now}, ${now + 100});
      INSERT INTO user_log_keys (profile_id, public_key, created_at, is_active) VALUES ('p1', 'pk', ${now}, 1);
      INSERT INTO logs (profile_id, timestamp, id, domain, record_type, action, encrypted_payload, encrypt_version, kem_key_id)
        VALUES ('p1', ${now}, 1, 'example.com', 'A', 'PASS', 'blob', 1, 'kem1');
      INSERT INTO logs (profile_id, timestamp, id, domain, record_type, action)
        VALUES ('p1', ${now}, 2, 'plain.example', 'A', 'BLOCK');
    `);
    const insRule = db.prepare("INSERT INTO rules (profile_id, type, pattern, created_at, include_subdomains, enabled) VALUES (?, ?, ?, ?, 0, 1)");
    insRule.run("p1", "BLOCK", "  Legacy.Example.COM ", now); // legacy un-normalized domain rule
    insRule.run("p1", "BLOCK", "already.lower", now);
    insRule.run("p1", "BLOCK", "/Ab\\S+Cd/", now); // regex literal keeps its case
    const logsBefore = (db.prepare("SELECT COUNT(*) AS n FROM logs").get() as any).n;

    // Apply 0071 on top of that data
    fs.copyFileSync(path.join(MIGRATIONS_DIR, MIGRATION_0071!), path.join(dir, MIGRATION_0071!));
    runMigrations(db, dir);

    // E2EE leftovers are gone, the rest of logs is intact
    for (const t of ["kem_keys", "user_log_keys", "user_passkey_wrapped_keys", "user_recovery_wrapped_keys"]) {
      assert.ok(!tableNames(db).includes(t), `${t} dropped`);
    }
    const logCols = columnNames(db, "logs");
    for (const c of ["kem_key_id", "encrypt_version", "encrypted_payload"]) assert.ok(!logCols.includes(c), `logs.${c} dropped`);
    assert.strictEqual((db.prepare("SELECT COUNT(*) AS n FROM logs").get() as any).n, logsBefore, "no log rows lost");
    assert.ok(!indexNames(db).includes("idx_logs_kem_key_id"), "idx_logs_kem_key_id dropped");
    assert.ok(indexNames(db).includes("idx_logs_profile_fail_time"), "unrelated logs indexes survive");

    // Redundant indexes are gone, and what made them redundant is still there
    for (const idx of ["idx_users_username", "idx_access_points_token", "idx_passkeys_credential", "idx_list_blooms_list",
      "idx_lists_profile", "idx_lists_profile_id", "idx_profiles_list_updated_at", "idx_sessions_user", "idx_rules_profile"]) {
      assert.ok(!indexNames(db).includes(idx), `${idx} dropped`);
    }
    assert.ok(hasCoveringPrefix(db, "users", ["username"], true), "users.username still unique-indexed");
    assert.ok(hasCoveringPrefix(db, "access_points", ["token"], true), "access_points.token still unique-indexed");
    assert.ok(hasCoveringPrefix(db, "passkeys", ["credential_id"], true), "passkeys.credential_id still unique-indexed");
    assert.ok(hasCoveringPrefix(db, "list_blooms", ["list_id"]), "list_blooms(list_id) still covered by the PK");
    assert.ok(hasCoveringPrefix(db, "lists", ["profile_id"]), "lists(profile_id) still covered by UNIQUE(profile_id, url)");
    assert.ok(hasCoveringPrefix(db, "profiles", ["list_updated_at"]), "profiles(list_updated_at) still indexed");

    // New covering indexes exist with the right columns
    const sessIdx = indexesOf(db, "sessions").find((i) => i.name === "idx_sessions_user_expires");
    assert.deepStrictEqual(sessIdx?.cols, ["user_id", "expires_at"]);
    const ruleIdx = indexesOf(db, "rules").find((i) => i.name === "idx_rules_profile_pattern");
    assert.deepStrictEqual(ruleIdx?.cols, ["profile_id", "pattern"]);

    // No table keeps two identical (non-partial) indexes
    for (const t of tableNames(db).filter((n) => !n.startsWith("sqlite_"))) {
      const seen = new Map<string, string>();
      for (const i of indexesOf(db, t).filter((i) => !i.partial)) {
        const key = i.cols.join(",");
        assert.ok(!seen.has(key), `table ${t}: ${i.name} duplicates ${seen.get(key)} (${key})`);
        seen.set(key, i.name);
      }
    }

    // Legacy domain rules are normalized, regex literals are left alone
    const patterns = (db.prepare("SELECT pattern FROM rules ORDER BY id").all() as any[]).map((r) => r.pattern);
    assert.deepStrictEqual(patterns, ["legacy.example.com", "already.lower", "/Ab\\S+Cd/"]);

    // Re-running the migration runner is a no-op
    runMigrations(db, dir);
    db.close();
    console.log("  PASS: 0071 on a populated 0070 db: E2EE objects gone, indexes cleaned, legacy rules normalized");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function freshModelDb() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  runMigrations(raw, MIGRATIONS_DIR);
  return { raw, db: new NodeD1Database(raw) };
}

async function testFindByKey() {
  const { raw, db } = freshModelDb();
  const now = Math.floor(Date.now() / 1000);
  raw.exec(`
    INSERT INTO users (id, username, hashed_password, role, created_at) VALUES ('u1', 'admin', 'x', 'admin', ${now});
    INSERT INTO profiles (id, name, settings, owner_id, profile_key, created_at, updated_at, list_updated_at) VALUES
      ('pA', 'A', '{}', 'u1', 'keyA', ${now}, ${now}, ${now}),
      ('pB', 'B', '{}', 'u1', 'keyB', ${now}, ${now}, ${now}),
      ('pC', 'C', '{}', 'u1', NULL,   ${now}, ${now}, ${now});
    INSERT INTO access_points (id, profile_id, name, token, created_at, updated_at) VALUES
      ('ap1', 'pA', 'Phone', 'tokA', ${now}, ${now}),
      ('ap2', 'pA', 'Hijack', 'keyB', ${now}, ${now});
  `);

  // The query this replaced, kept here as the reference behaviour
  const oldSql = `
    SELECT * FROM (
      SELECT p.*, ap.id as access_point_id, ap.name as access_point_name, 1 as priority
      FROM access_points ap JOIN profiles p ON ap.profile_id = p.id WHERE ap.token = ?
      UNION ALL
      SELECT p.*, NULL as access_point_id, NULL as access_point_name, 2 as priority
      FROM profiles p WHERE p.profile_key = ? OR p.id = ?
    ) ORDER BY priority ASC LIMIT 1`;
  const oldFind = (key: string) => {
    const row = raw.prepare(oldSql).get(key, key, key) as any;
    if (!row) return null;
    const { priority: _priority, ...rest } = row;
    return JSON.parse(JSON.stringify(rest));
  };

  const model = new ProfileModel(db as any);
  for (const key of ["tokA", "keyA", "pA", "keyB", "pB", "pC", "nope", ""]) {
    const got = await model.findByKey(key);
    assert.deepStrictEqual(got ? JSON.parse(JSON.stringify(got)) : null, oldFind(key), `findByKey(${JSON.stringify(key)}) matches the old query`);
  }
  assert.strictEqual((await model.findByKey("tokA"))?.access_point_id, "ap1");
  assert.strictEqual((await model.findByKey("keyB"))?.id, "pA", "an access point token wins over another profile's key");
  assert.strictEqual((await model.findByKey("keyB"))?.access_point_name, "Hijack");
  assert.strictEqual((await model.findByKey("keyA"))?.access_point_id, null);
  assert.strictEqual(await model.findByKey("nope"), null);

  const p1 = plan(raw, "SELECT p.*, ap.id, ap.name FROM access_points ap JOIN profiles p ON ap.profile_id = p.id WHERE ap.token = ? LIMIT 1", ["tokA"]);
  const p2 = plan(raw, "SELECT p.* FROM profiles p WHERE p.profile_key = ? OR p.id = ? LIMIT 1", ["keyA", "keyA"]);
  assert.ok(!/TEMP B-TREE/i.test(p1), `token lookup has no temp b-tree: ${p1}`);
  assert.ok(!/TEMP B-TREE/i.test(p2), `key/id lookup has no temp b-tree: ${p2}`);
  assert.ok(!/SCAN (access_points|profiles)\b/.test(p1 + " | " + p2), `no full scans: ${p1} | ${p2}`);
  console.log("  PASS: findByKey matches the old UNION ALL query, without a temp b-tree");
  raw.close();
}

async function testRuleLookup() {
  const { raw, db } = freshModelDb();
  const now = Math.floor(Date.now() / 1000);
  raw.exec(`
    INSERT INTO users (id, username, hashed_password, role, created_at) VALUES ('u1', 'admin', 'x', 'admin', ${now});
    INSERT INTO profiles (id, name, settings, owner_id, profile_key, created_at, updated_at, list_updated_at) VALUES
      ('p1', 'P1', '{}', 'u1', 'k1', ${now}, ${now}, ${now}),
      ('p2', 'P2', '{}', 'u1', 'k2', ${now}, ${now}, ${now});
  `);
  const rules = new RuleModel(db as any);
  await rules.addRule("p1", { type: "BLOCK", pattern: "  Ads.Example.COM " });
  await rules.addRule("p1", { type: "BLOCK", pattern: "/Foo\\S+Bar/" });
  await rules.addRule("p2", { type: "ALLOW", pattern: "ads.example.com" });

  const stored = (raw.prepare("SELECT pattern FROM rules WHERE profile_id = 'p1' ORDER BY id").all() as any[]).map((r) => r.pattern);
  assert.deepStrictEqual(stored, ["ads.example.com", "/Foo\\S+Bar/"], "patterns are stored normalized");

  const dup = await rules.getRuleByPattern("p1", "ADS.example.com  ");
  assert.ok(dup, "case / whitespace variants of a domain rule are duplicates");
  assert.strictEqual(dup!.pattern, "ads.example.com");
  assert.strictEqual(await rules.getRuleByPattern("p1", "other.example.com"), null);
  assert.strictEqual((await rules.getRuleByPattern("p2", "Ads.Example.Com"))!.type, "ALLOW", "lookup stays inside the profile");

  assert.ok(await rules.getRuleByPattern("p1", "/Foo\\S+Bar/"), "identical regex is a duplicate");
  assert.strictEqual(await rules.getRuleByPattern("p1", "/foo\\s+bar/"), null, "regex that differs only by escape case is a different rule");

  const id = dup!.id as number;
  assert.strictEqual(await rules.getRuleByPatternExcludeId("p1", "ADS.example.com", id), null, "a rule does not collide with itself");
  assert.ok(await rules.getRuleByPatternExcludeId("p1", "ADS.example.com", id + 999), "collides with another rule id");

  const p1 = plan(raw, "SELECT * FROM rules WHERE profile_id = ? AND pattern = ?", ["p1", "ads.example.com"]);
  const p2 = plan(raw, "SELECT * FROM rules WHERE profile_id = ? AND pattern = ? AND id != ?", ["p1", "ads.example.com", 1]);
  assert.ok(p1.includes("idx_rules_profile_pattern"), `uses idx_rules_profile_pattern: ${p1}`);
  assert.ok(p2.includes("idx_rules_profile_pattern"), `exclude-id variant uses idx_rules_profile_pattern: ${p2}`);
  console.log("  PASS: rule duplicate lookup uses normalizePattern and seeks idx_rules_profile_pattern");
  raw.close();
}

async function testSessions() {
  const { raw, db } = freshModelDb();
  const now = 1_800_000_000;
  raw.exec(`
    INSERT INTO users (id, username, hashed_password, role, created_at) VALUES ('u1', 'admin', 'x', 'admin', ${now}), ('u2', 'other', 'x', 'user', ${now});
  `);
  const sessions = new SessionModel(db as any);
  await sessions.createSession("s-old", "u1", now - 500, now + 1_000);
  await sessions.createSession("s-new", "u1", now - 100, now + 9_000);
  await sessions.createSession("s-mid", "u1", now - 300, now + 5_000);
  await sessions.createSession("s-expired", "u1", now - 9_000, now - 1);
  await sessions.createSession("s-other", "u2", now - 100, now + 7_000);

  const list = await sessions.getSessionsByUser("u1", now);
  assert.deepStrictEqual(list.map((s: any) => s.id), ["s-new", "s-mid", "s-old"], "active sessions, newest expiry first");
  const left = (raw.prepare("SELECT id FROM sessions WHERE user_id = 'u1' ORDER BY id").all() as any[]).map((r) => r.id);
  assert.ok(!left.includes("s-expired"), "expired sessions of the user are purged");
  assert.ok((raw.prepare("SELECT 1 FROM sessions WHERE id = 's-other'").get()), "other users' sessions are untouched");

  const p = plan(raw,
    "SELECT id, ip_address, user_agent, created_at, expires_at, latitude, longitude FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY expires_at DESC",
    ["u1", now]);
  assert.ok(p.includes("idx_sessions_user_expires"), `uses idx_sessions_user_expires: ${p}`);
  assert.ok(!/TEMP B-TREE/i.test(p), `no temp b-tree for ORDER BY: ${p}`);
  console.log("  PASS: getSessionsByUser seeks idx_sessions_user_expires without a temp b-tree");
  raw.close();
}

async function testServerIdentityRetry() {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const T0 = realNow.call(Date);
  let clock = T0;
  let publicIp: string | null = null;
  (Date as any).now = () => clock;
  (globalThis as any).fetch = async (input: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    if (publicIp && url.includes("api.ipify.org")) {
      return { ok: true, json: async () => ({ ip: publicIp }), text: async () => "" };
    }
    throw new Error("network disabled in test");
  };

  try {
    const env: any = { SERVERFULL_LOCATION: "TestCDN, SG" };

    // 1) Nothing resolves: the identity is incomplete, so it is only cached briefly
    const a = await resolveServerIdentity(env);
    assert.ok(a, "identity is returned even when nothing resolved");
    assert.strictEqual(a!.ips.size, 0);
    clock = T0 + 60_000;
    assert.strictEqual(await resolveServerIdentity(env), a, "incomplete identity is still served from cache within the retry window");
    clock = T0 + 6 * 60_000;
    const b = await resolveServerIdentity(env);
    assert.notStrictEqual(b, a, "incomplete identity is recomputed after the retry window (not cached for 6h)");

    // 2) Server IP found: the identity is cached for the full TTL
    publicIp = "8.8.4.4";
    clock = T0 + 20 * 60_000;
    const c = await resolveServerIdentity(env);
    assert.notStrictEqual(c, b);
    assert.ok(c!.ips.has("8.8.4.4"), "egress IP discovered");
    clock += 30 * 60_000;
    assert.strictEqual(await resolveServerIdentity(env), c, "complete identity stays cached");
    clock += 3 * 60 * 60_000;
    assert.strictEqual(await resolveServerIdentity(env), c, "complete identity stays cached for hours");
    clock += 4 * 60 * 60_000;
    assert.notStrictEqual(await resolveServerIdentity(env), c, "complete identity expires after the 6h TTL");

    console.log("  PASS: incomplete server identity retries after 5 minutes, complete one keeps the 6h TTL");
  } finally {
    (Date as any).now = realNow;
    (globalThis as any).fetch = realFetch;
  }
}

async function run() {
  console.log(">>> [TEST] Running migration 0071 / query cleanup tests...");
  await testMigrationOnPopulatedDb();
  await testFindByKey();
  await testRuleLookup();
  await testSessions();
  await testServerIdentityRetry();
  console.log("\n  ALL QUERY CLEANUP TESTS PASSED");
}

run().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
