/// <reference types="node" />
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore - plain ESM script shipped next to the Dockerfile
import { mergeEnv, parseTemplate, templateKeys, syncEnvFile } from "../env-sync.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = fs.readFileSync(path.join(root, ".env.serverfull"), "utf-8");

/** Template with some chunks (blank-line separated blocks) removed: what an older image's file looks like. */
function without(text: string, dropKeys: string[]): string {
  const drop = new Set(dropKeys);
  return parseTemplate(text)
    .filter((c: { keys: string[] }) => !c.keys.some((k) => drop.has(k)))
    .map((c: { lines: string[] }) => c.lines.join("\n"))
    .join("\n\n") + "\n";
}

const chunks = parseTemplate(TEMPLATE) as { lines: string[]; keys: string[] }[];
const keyed = chunks.filter((c) => c.keys.length);
const K = (i: number) => keyed[i].keys[0];

// ─── 1. Parsing the real template ────────────────────────────────────────────
{
  const keys = templateKeys(TEMPLATE) as string[];
  assert.ok(keys.length > 100, "template has many settings");
  assert.ok(keys.includes("SERVERFULL_HOST") && keys.includes("CERTBOT_DOMAINS") && keys.includes("PRESET_UPSTREAMS"));
  assert.ok(!keys.includes("e"), "prose is not mistaken for a key");
  console.log(`✔ parse: ${keys.length} settings in ${chunks.length} blocks`);
}

// ─── 2. Same file: nothing to do, text returned untouched ────────────────────
{
  const r = mergeEnv(TEMPLATE, TEMPLATE);
  assert.deepStrictEqual(r.added, []);
  assert.strictEqual(r.text, TEMPLATE);
  console.log("✔ merge: up-to-date file is returned byte for byte");
}

// ─── 3. Settings missing at the start, middle, end, in a run and in pairs: they land exactly where the template has them ──
{
  const drop = [
    K(0),                                  // very first setting
    K(10), K(11), K(12),                   // a run of consecutive settings
    K(Math.floor(keyed.length / 2)),       // middle
    "BURST_TCP", "RATE_LIMIT_TCP",         // a two-key setting
    K(keyed.length - 1)                    // very last setting
  ];
  const old = without(TEMPLATE, drop);
  assert.notStrictEqual(old, TEMPLATE);
  const r = mergeEnv(old, TEMPLATE);
  assert.deepStrictEqual([...r.added].sort(), [...new Set(drop)].sort(), "exactly the dropped settings are added");
  assert.strictEqual(r.text, TEMPLATE, "result equals the template: same order, same comments, same blank lines");
  console.log(`✔ merge: ${r.added.length} missing settings are put back in their exact place (first, run, middle, pair, last)`);
}

// ─── 4. User edits survive: edited values, uncommented options, custom keys, own comments, CRLF ──
{
  const base = without(TEMPLATE, [K(20), K(21)]);
  let user = base.replace("SERVERFULL_HTTP_PORT=80", "SERVERFULL_HTTP_PORT=8080");
  user = user.replace("# CERTBOT_DOMAINS=user.bibica.net,dns.bibica.net,doh.bibica.net", "CERTBOT_DOMAINS=a.example.com");
  user += "\n# my own note\nMY_CUSTOM_KEY=hello\n";
  const r = mergeEnv(user, TEMPLATE);
  assert.deepStrictEqual([...r.added].sort(), [K(20), K(21)].sort());
  assert.ok(r.text.includes("SERVERFULL_HTTP_PORT=8080"), "edited value kept");
  assert.ok(r.text.includes("\nCERTBOT_DOMAINS=a.example.com\n") && !r.text.includes("# CERTBOT_DOMAINS="), "uncommented option kept");
  assert.ok(r.text.endsWith("# my own note\nMY_CUSTOM_KEY=hello\n"), "custom keys / comments kept");
  const expected = TEMPLATE.replace("SERVERFULL_HTTP_PORT=80", "SERVERFULL_HTTP_PORT=8080")
    .replace("# CERTBOT_DOMAINS=user.bibica.net,dns.bibica.net,doh.bibica.net", "CERTBOT_DOMAINS=a.example.com") +
    "\n# my own note\nMY_CUSTOM_KEY=hello\n";
  assert.strictEqual(r.text, expected, "only the new settings differ from the user's file");

  const crlf = mergeEnv(user.replace(/\n/g, "\r\n"), TEMPLATE);
  assert.ok(!/[^\r]\n/.test(crlf.text), "CRLF file stays CRLF (no bare LF added)");
  assert.strictEqual(crlf.text.replace(/\r\n/g, "\n"), expected);
  const noNl = mergeEnv(user.replace(/\n$/, ""), TEMPLATE);
  assert.ok(!noNl.text.endsWith("\n"), "missing final newline is preserved");
  console.log("✔ merge: edited values, uncommented options, custom keys/comments, CRLF and final newline are preserved");
}

// ─── 5. New section header travels with its first setting; foreign / empty files ──
{
  const hdrIdx = chunks.findIndex((c, i) => !c.keys.length && i > 0 && chunks[i + 1]?.keys.length && /^# -{10}/.test(c.lines[0]));
  assert.ok(hdrIdx > 0, "template has a section header followed by a setting");
  const first = chunks[hdrIdx + 1].keys[0];
  const user = without(TEMPLATE, [first]).replace(chunks[hdrIdx].lines.join("\n") + "\n\n", "");
  const r = mergeEnv(user, TEMPLATE);
  assert.ok(r.text.includes(chunks[hdrIdx].lines.join("\n") + "\n\n" + chunks[hdrIdx + 1].lines.join("\n")), "header re-inserted above its setting");

  const foreign = mergeEnv("FOO=1\n", TEMPLATE);
  assert.ok(foreign.text.startsWith("FOO=1\n\n") && foreign.added.length === templateKeys(TEMPLATE).length, "unrelated file: everything appended");
  const empty = mergeEnv("", TEMPLATE);
  assert.strictEqual(empty.text.trim(), TEMPLATE.trim());
  console.log("✔ merge: section header comes with its first setting; foreign and empty files are handled");
}

// ─── 6. syncEnvFile: files, backup copy, mode, symlink, idempotence, never throws ──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "envsync-"));
  try {
    const tpl = path.join(tmp, "template");
    fs.writeFileSync(tpl, TEMPLATE);
    const cfgDir = path.join(tmp, "config");
    fs.mkdirSync(cfgDir);
    const cfg = path.join(cfgDir, ".env");
    const logs: string[] = [];
    const run = () => syncEnvFile({ templateFile: tpl, configFile: cfg, log: (m: string) => logs.push(m) });

    assert.strictEqual(run().status, "no-config", "no config yet: the app seeds it");

    const old = without(TEMPLATE, [K(5), K(6)]).replace("SERVERFULL_HTTP_PORT=80", "SERVERFULL_HTTP_PORT=8080");
    fs.writeFileSync(cfg, old, { mode: 0o640 });
    const r1 = run();
    assert.strictEqual(r1.status, "updated");
    assert.deepStrictEqual([...r1.added].sort(), [K(5), K(6)].sort());
    assert.strictEqual(fs.readFileSync(path.join(cfgDir, ".env.bak"), "utf-8"), old, "previous file kept as .env.bak");
    if (process.platform !== "win32") {
      assert.strictEqual((fs.statSync(cfg).mode & 0o777).toString(8), "640", "mode kept");
    }
    assert.ok(fs.readFileSync(cfg, "utf-8").includes("SERVERFULL_HTTP_PORT=8080"));
    assert.deepStrictEqual(fs.readdirSync(cfgDir).sort(), [".env", ".env.bak"], "no temp files left");

    // a newer image: the template gains a setting (and its comment) in the middle
    const newer = TEMPLATE.replace(
      "SERVERFULL_UDP_PORT=53",
      "SERVERFULL_UDP_PORT=53\n\n# A brand new option.\n# Một tuỳ chọn mới.\n# BRAND_NEW_OPTION=on"
    );
    fs.writeFileSync(tpl, newer);
    const r3 = run();
    assert.deepStrictEqual(r3.added, ["BRAND_NEW_OPTION"]);
    const cur = fs.readFileSync(cfg, "utf-8");
    assert.ok(cur.includes("SERVERFULL_UDP_PORT=53\n\n# A brand new option.\n# Một tuỳ chọn mới.\n# BRAND_NEW_OPTION=on\n"), "new setting inserted with its comments right after its template predecessor");
    assert.strictEqual(run().status, "current", "idempotent");

    // config/.env is a symlink (legacy /data/.env): the link stays, the target is updated
    try {
      const real = path.join(tmp, "legacy.env");
      fs.writeFileSync(real, without(newer, ["BRAND_NEW_OPTION"]));
      const cfg2 = path.join(cfgDir, "link.env");
      fs.symlinkSync(real, cfg2);
      const r4 = syncEnvFile({ templateFile: tpl, configFile: cfg2, log: () => {} });
      assert.strictEqual(r4.status, "updated");
      assert.ok(fs.lstatSync(cfg2).isSymbolicLink(), "symlink kept");
      assert.ok(fs.readFileSync(real, "utf-8").includes("BRAND_NEW_OPTION"));
    } catch (err: any) {
      if (err.code === "EPERM" && process.platform === "win32") {
        // Windows requires SeCreateSymbolicLinkPrivilege (Developer Mode / Admin) to create symlinks
      } else {
        throw err;
      }
    }

    // failures never throw
    const bad = syncEnvFile({ templateFile: tpl, configFile: cfgDir, log: () => {} });
    assert.ok(["error", "no-config"].includes(bad.status));
    assert.strictEqual(syncEnvFile({ templateFile: path.join(tmp, "nope"), configFile: cfg, log: () => {} }).status, "no-template");
    console.log("✔ sync: previous file kept as .env.bak, mode, symlink, idempotence, new setting with comments, errors never throw");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log("\nAll env-sync tests passed.");
