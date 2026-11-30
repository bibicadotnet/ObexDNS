/**
 * @file test_dns_transport_fixes.ts
 * @description Regression tests for the DoH / DoT resolution path:
 *   - upstream failure replies are not cached and get TTL 0
 *   - blocked non-address queries get NODATA instead of an IP-shaped record
 *   - best-effort ECH does not touch names with a local redirect rule
 *   - a CNAME redirect does not cache its target under the target's own name
 *   - DoT answers every query, resolves pipelined queries concurrently and stays bounded
 *   - upstream failures reach the console, without domain, client IP or URL path
 */

import assert from "node:assert";
import { EventEmitter } from "node:events";
import { dnsCache } from "../src/pipeline/cache";
import { pipeline } from "../src/pipeline";
import { pipelineFilter } from "../src/pipeline/filter";
import { pipelineResolver } from "../src/pipeline/resolver";
import { handleBlockOrRedirect } from "../src/pipeline/resolver/block";
import { http2SessionPool } from "../src/utils/http2Client";
import { DotDnsServer } from "../src/serverfull/dot";
import { describePath } from "../src/serverfull/http/handler";
import { buildDNSQuery, buildResponse, isFailureReply, parseDNSAnswer } from "../src/utils/dns";
import { createThrottledWarn } from "../src/utils/throttledWarn";

const settings: any = {
  upstream: ["https://upstream.test/secret-token"],
  default_policy: "ALLOW",
  log_retention_days: 0,
  ecs: { enabled: false },
  best_effort_ech: true
};
const env: any = { DB: { prepare() { throw new Error("no database in this test"); } } };
const ctx: any = { waitUntil(p: Promise<unknown>) { p.catch(() => {}); }, passThroughOnException() {} };
const mkContext = (): any => ({ profileId: "p1", startTime: Date.now(), env, ctx, noLog: true });
const mkQuery = (name: string, type = "A"): any => ({ name, type, raw: buildDNSQuery(name, type) });
const mkRequest = () => new Request("http://203.0.113.7/dns-query", { headers: { "CF-Connecting-IP": "203.0.113.7" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ancount = (m: Uint8Array) => (m[6] << 8) | m[7];

/** Upstream stub: `reply` builds the answer from the question name and type code. */
const upstreamCalls: string[] = [];
let reply: (query: Uint8Array) => Uint8Array = (q) => buildResponse(q, "A", "93.184.216.34", 300);
(http2SessionPool as any).request = async (_url: URL, body: Uint8Array) => {
  const labels: string[] = [];
  let i = 12;
  while (body[i]) { labels.push(Buffer.from(body.slice(i + 1, i + 1 + body[i])).toString()); i += body[i] + 1; }
  upstreamCalls.push(`${labels.join(".")}/${(body[i + 1] << 8) | body[i + 2]}`);
  return { status: 200, answer: reply(body) };
};

async function testFailureRepliesNotCached() {
  const q = mkQuery("a.example");
  assert.strictEqual(isFailureReply(buildResponse(q.raw, "A", "", 60, 2)), true, "SERVFAIL");
  assert.strictEqual(isFailureReply(buildResponse(q.raw, "A", "", 60, 5)), true, "REFUSED");
  assert.strictEqual(isFailureReply(buildResponse(q.raw, "A", "", 60, 3)), false, "NXDOMAIN is an answer");
  assert.strictEqual(isFailureReply(buildResponse(q.raw, "A", "1.2.3.4")), false);

  dnsCache.clear();
  reply = (body) => buildResponse(body, "A", "", 60, 2);
  const failed = await pipelineResolver.resolve(mkRequest(), q, mkContext(), settings, "PASS");
  assert.strictEqual(failed.answer[3] & 0x0f, 2, "SERVFAIL is passed on");
  assert.strictEqual(failed.ttl, 0, "clients must not keep it");
  assert.strictEqual(dnsCache.has("p1:a.example:A"), false, "SERVFAIL not cached");

  reply = (body) => buildResponse(body, "A", "", 60, 3);
  await pipelineResolver.resolve(mkRequest(), q, mkContext(), settings, "PASS");
  assert.strictEqual(dnsCache.has("p1:a.example:A"), true, "NXDOMAIN still cached");

  dnsCache.clear();
  reply = () => new Uint8Array([1, 2, 3]);
  const broken = await pipelineResolver.resolve(mkRequest(), q, mkContext(), settings, "PASS");
  assert.strictEqual(broken.action, "FAIL", "a reply shorter than a DNS header is a failure");
  assert.strictEqual(broken.answer.length, 0, "the transport layer turns this into SERVFAIL");
  assert.strictEqual(dnsCache.size, 0);
  console.log("  ok: failure replies are not cached");
}

async function testBlockedRecordTypes() {
  for (const mode of ["NULL_IP", "CUSTOM_IP"]) {
    const s = { ...settings, block_mode: mode, custom_block_ipv4: "10.9.8.7", custom_block_ipv6: "fd00::7" };
    for (const type of ["MX", "TXT", "HTTPS", "CNAME", "SRV"]) {
      const res = await handleBlockOrRedirect(mkRequest(), mkQuery("ads.example", type), mkContext(), s, "BLOCK", "Rule");
      assert.strictEqual(ancount(res.answer), 0, `${mode} ${type}: no record`);
      assert.strictEqual(res.answer[3] & 0x0f, 0, `${mode} ${type}: NOERROR`);
    }
    for (const [type, expected] of [["A", mode === "CUSTOM_IP" ? "10.9.8.7" : "0.0.0.0"], ["AAAA", mode === "CUSTOM_IP" ? "fd00" : ""]]) {
      const res = await handleBlockOrRedirect(mkRequest(), mkQuery("ads.example", type), mkContext(), s, "BLOCK", "Rule");
      assert.strictEqual(ancount(res.answer), 1, `${mode} ${type}: one address`);
      assert.ok(parseDNSAnswer(res.answer)[0].data.startsWith(expected), `${mode} ${type}: ${parseDNSAnswer(res.answer)[0].data}`);
    }
  }
  console.log("  ok: blocked non-address queries get NODATA");
}

async function testEchLeavesRedirectsAlone() {
  dnsCache.clear();
  upstreamCalls.length = 0;
  reply = (body) => buildResponse(body, "HTTPS", "", 60, 0);
  const rules: any = [{ type: "REDIRECT", pattern: "moved.example", v_a: "10.0.0.5" }];
  const context = mkContext();
  const first = await pipelineFilter.match(mkRequest(), mkQuery("moved.example", "HTTPS"), context, settings, rules, () => {});
  assert.strictEqual(first, null, "no HTTPS value in the rule: normal resolution");
  assert.strictEqual(context.hasLocalRedirect, true);
  await pipelineResolver.resolve(mkRequest(), mkQuery("moved.example", "HTTPS"), context, settings, "PASS");
  assert.deepStrictEqual(upstreamCalls, ["moved.example/65"], "no address probe for a redirected name");
  assert.strictEqual(dnsCache.has("p1:moved.example:A"), false, "real address not cached");

  const a = await pipelineFilter.match(mkRequest(), mkQuery("moved.example", "A"), mkContext(), settings, rules, () => {});
  assert.strictEqual(parseDNSAnswer(a!.answer)[0].data, "10.0.0.5");

  const other = mkContext();
  await pipelineFilter.match(mkRequest(), mkQuery("plain.example", "HTTPS"), other, settings, rules, () => {});
  assert.strictEqual(other.hasLocalRedirect, undefined);
  console.log("  ok: ECH rewrite skips redirected names");
}

async function testRedirectTargetNotCached() {
  dnsCache.clear();
  reply = (body) => buildResponse(body, "A", "93.184.216.34", 300);
  const res = await handleBlockOrRedirect(
    mkRequest(), mkQuery("alias.example"), mkContext(), settings, "REDIRECT", "Rule", "target.example", "CNAME", pipelineResolver.resolve
  );
  assert.ok(parseDNSAnswer(res.answer).some((r) => r.data === "93.184.216.34"), "target address in the redirect answer");
  assert.strictEqual(dnsCache.has("p1:alias.example:A"), true, "redirect answer cached under the asked name");
  assert.strictEqual(dnsCache.has("p1:target.example:A"), false, "target's own rules still apply to it");
  console.log("  ok: redirect target is not cached under its own name");
}

class FakeSocket extends EventEmitter {
  remoteAddress = "203.0.113.9";
  servername = "";
  destroyed = false;
  writable = true;
  paused = false;
  replies: Buffer[] = [];
  setNoDelay() {}
  setKeepAlive() {}
  setTimeout() {}
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  write(frame: Buffer) { this.replies.push(Buffer.from(frame.subarray(2))); return true; }
  destroy() { this.destroyed = true; this.emit("close"); }
  end() { this.destroy(); }
}

const frames = (names: string[]) => Buffer.concat(names.map((name, i) => {
  const raw = buildDNSQuery(name, "A");
  raw[0] = i >> 8;
  raw[1] = i & 0xff;
  const len = Buffer.alloc(2);
  len.writeUInt16BE(raw.length);
  return Buffer.concat([len, raw]);
}));

async function testDot() {
  const original = pipeline.process;
  let active = 0;
  let peak = 0;
  (pipeline as any).process = async (_r: Request, query: any) => {
    active++;
    peak = Math.max(peak, active);
    await sleep(query.name.startsWith("slow") ? 150 : 5);
    active--;
    if (query.name.startsWith("empty")) return { answer: new Uint8Array() };
    return { answer: buildResponse(query.raw, "A", "1.2.3.4") };
  };
  try {
    const server = new DotDnsServer({ port: 0, host: "127.0.0.1", dotDomain: "dns.test", env });

    const socket = new FakeSocket();
    (server as any).handleConnection(socket);
    const data = frames(["slow.example", "fast.example", "empty.example"]);
    // Split in the middle of a message: framing must survive it.
    socket.emit("data", data.subarray(0, 7));
    socket.emit("data", data.subarray(7));
    await sleep(60);
    assert.deepStrictEqual(socket.replies.map((r) => r[1]).sort(), [1, 2], "fast queries do not wait for the slow one");
    const empty = socket.replies.find((r) => r[1] === 2)!;
    assert.strictEqual(empty[3] & 0x0f, 2, "no answer -> SERVFAIL");
    await sleep(150);
    assert.strictEqual(socket.replies.length, 3);

    peak = 0;
    const flood = new FakeSocket();
    (server as any).handleConnection(flood);
    flood.emit("data", frames(Array.from({ length: 250 }, (_, i) => `slow${i}.example`)));
    await sleep(20);
    assert.strictEqual(flood.paused, true, "reading pauses at the cap");
    await sleep(700);
    assert.strictEqual(flood.replies.length, 250, "every query answered");
    assert.ok(peak <= 100, `bounded concurrency, peak ${peak}`);
    assert.strictEqual(flood.paused, false);

    (pipeline as any).process = async () => { throw new Error("boom"); };
    const failing = new FakeSocket();
    const failServer = new DotDnsServer({
      port: 0, host: "127.0.0.1", dotDomain: "dns.test", env: { ...env, FAIL_OPEN_UPSTREAM: "https://upstream.test/q" }
    });
    (failServer as any).handleConnection(failing);
    reply = () => { throw new Error("fallback down"); };
    failing.emit("data", frames(["x.example"]));
    await sleep(60);
    assert.strictEqual(failing.replies.length, 1);
    assert.strictEqual(failing.replies[0][3] & 0x0f, 2, "pipeline and fallback both fail -> SERVFAIL");
  } finally {
    (pipeline as any).process = original;
  }
  console.log("  ok: DoT replies, concurrency, bound");
}

async function testLogs() {
  const lines: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    reply = () => { throw new Error("stream refused"); };
    await pipelineResolver.resolve(mkRequest(), mkQuery("private.example"), mkContext(), settings, "PASS");
    const line = lines.find((l) => l.startsWith("[Upstream]"));
    assert.ok(line, "upstream failure printed even for a profile without query logs");
    assert.ok(line.includes("upstream.test") && line.includes("stream refused"), line);
    for (const secret of ["private.example", "203.0.113.7", "secret-token"]) assert.ok(!line.includes(secret), line);

    lines.length = 0;
    const warn = createThrottledWarn("[T]", 2, 30);
    for (let i = 0; i < 5; i++) warn(`m${i}`);
    await sleep(40);
    warn("later");
    assert.deepStrictEqual(lines, ["[T] m0", "[T] m1", "[T] 3 similar warnings suppressed", "[T] later"]);
  } finally {
    console.warn = originalWarn;
  }
  assert.strictEqual(describePath("/abcd1234?dns=AAAA"), "/abc***");
  assert.strictEqual(describePath("/dns-query?dns=AAAA"), "/dns-query");
  assert.strictEqual(describePath("/api/auth/login"), "/api/auth/...");
  assert.strictEqual(describePath(undefined), "/");
  console.log("  ok: console lines are limited and free of private data");
}

async function main() {
  console.log(">>> DoH / DoT transport fixes");
  await testFailureRepliesNotCached();
  await testBlockedRecordTypes();
  await testEchLeavesRedirectsAlone();
  await testRedirectTargetNotCached();
  await testDot();
  await testLogs();
  console.log(">>> [PASS] DoH / DoT transport fixes");
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
