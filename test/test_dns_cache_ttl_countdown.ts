/**
 * @file test_dns_cache_ttl_countdown.ts
 * @description Answers served from the DNS cache carry TTLs reduced by the time spent there:
 * every record section is counted down, the EDNS OPT record and rule-defined redirect records are not,
 * and the cached message itself stays untouched.
 */

import assert from "node:assert";
import { dnsCache } from "../src/pipeline/cache";
import { pipeline } from "../src/pipeline";
import { pipelineResolver } from "../src/pipeline/resolver";
import { handleBlockOrRedirect } from "../src/pipeline/resolver/block";
import { http2SessionPool } from "../src/utils/http2Client";
import { ageRecordTtls, buildDNSQuery, buildResponse, buildResponseMulti, parseDNSAnswer } from "../src/utils/dns";

const settings: any = { upstream: ["https://upstream.test/q"], default_policy: "ALLOW", log_retention_days: 0, ecs: { enabled: false } };
const env: any = { DB: { prepare() { throw new Error("no database in this test"); } } };
const ctx: any = { waitUntil(p: Promise<unknown>) { p.catch(() => {}); }, passThroughOnException() {} };
const mkContext = (): any => ({ profileId: "p1", startTime: Date.now(), env, ctx, noLog: true });
const mkQuery = (name: string, type = "A"): any => ({ name, type, raw: buildDNSQuery(name, type) });
const mkRequest = () => new Request("http://203.0.113.7/dns-query", { headers: { "CF-Connecting-IP": "203.0.113.7" } });
const ttls = (m: Uint8Array) => parseDNSAnswer(m).map((r) => r.ttl);

let reply: (query: Uint8Array) => Uint8Array;
(http2SessionPool as any).request = async (_url: URL, body: Uint8Array) => ({ status: 200, answer: reply(body) });

// The clock is moved by hand.
let now = Date.now();
Date.now = () => now;
const wait = (seconds: number) => { now += seconds * 1000; };

/** An OPT record (root name, type 41, UDP size 1232, DO flag in the TTL field). */
const OPT = [0, 0, 41, 0x04, 0xd0, 0, 0, 0x80, 0, 0, 0];

function testWalker() {
  const base = buildResponseMulti(buildDNSQuery("a.example", "A"), [
    { type: "CNAME", value: "b.example", ttl: 300 },
    { name: "b.example", type: "A", value: "192.0.2.1", ttl: 100 }
  ], 0);
  // Append an authority record (NS, TTL 500) and the OPT record.
  const ns = [0xc0, 0x0c, 0, 2, 0, 1, 0, 0, 0x01, 0xf4, 0, 2, 0xc0, 0x0c];
  const message = new Uint8Array([...base, ...ns, ...OPT]);
  message[9] = 1;
  message[11] = 1;
  const nsTtl = (m: Uint8Array) => (m[base.length + 8] << 8) | m[base.length + 9];

  const aged = message.slice();
  assert.strictEqual(ageRecordTtls(aged, 40), 60, "smallest answer TTL");
  assert.deepStrictEqual(ttls(aged), [260, 60]);
  assert.strictEqual(nsTtl(aged), 460, "authority records count down too");
  assert.deepStrictEqual([...aged.slice(-11)], OPT, "OPT record untouched");

  const floor = message.slice();
  assert.strictEqual(ageRecordTtls(floor, 100000), 1);
  assert.deepStrictEqual(ttls(floor), [1, 1]);

  const kept = message.slice();
  assert.strictEqual(ageRecordTtls(kept, 40, 1), 60);
  assert.deepStrictEqual(ttls(kept), [300, 60], "leading record kept");

  const all = message.slice();
  assert.strictEqual(ageRecordTtls(all, 40, Infinity), undefined);
  assert.deepStrictEqual(all, message);

  const zero = buildResponse(buildDNSQuery("z.example", "A"), "A", "192.0.2.1", 0);
  ageRecordTtls(zero, 5);
  assert.deepStrictEqual(ttls(zero), [0]);

  // Broken packets must not throw.
  for (let length = 0; length <= message.length; length++) ageRecordTtls(message.slice(0, length), 7);
  console.log("  ok: TTL walker");
}

async function testCacheHits() {
  dnsCache.clear();
  reply = (q) => buildResponse(q, "A", "192.0.2.10", 300);
  const query = mkQuery("web.example");
  const miss = await pipelineResolver.resolve(mkRequest(), query, mkContext(), settings, "PASS");
  assert.deepStrictEqual(ttls(miss.answer), [300]);
  const stored = dnsCache.get("p1:web.example:A").answer.slice();

  for (const [seconds, expected] of [[0, 300], [60, 240], [60, 180], [179, 1]]) {
    wait(seconds);
    const hit = await pipeline.process(mkRequest(), query, mkContext());
    assert.deepStrictEqual(ttls(hit.answer), [expected]);
    assert.strictEqual(hit.ttl, expected, "DoH max-age matches the record TTL");
  }
  assert.deepStrictEqual(dnsCache.get("p1:web.example:A").answer, stored, "cached message untouched");

  // TTL below the 10 s cache minimum: counts down, never reaches 0.
  dnsCache.clear();
  reply = (q) => buildResponse(q, "A", "192.0.2.10", 3);
  await pipelineResolver.resolve(mkRequest(), query, mkContext(), settings, "PASS");
  wait(5);
  const low = await pipeline.process(mkRequest(), query, mkContext());
  assert.deepStrictEqual(ttls(low.answer), [1]);
  assert.strictEqual(low.ttl, 1);
  console.log("  ok: cache hits count down");
}

async function testRedirects() {
  dnsCache.clear();
  await handleBlockOrRedirect(mkRequest(), mkQuery("fixed.example"), mkContext(), settings, "REDIRECT", "Rule", "10.0.0.5", "A");
  const first = ttls((await pipeline.process(mkRequest(), mkQuery("fixed.example"), mkContext())).answer);
  wait(86400);
  const later = await pipeline.process(mkRequest(), mkQuery("fixed.example"), mkContext());
  assert.deepStrictEqual(ttls(later.answer), first, "static redirect keeps the rule's TTL");
  assert.strictEqual(later.ttl, 3600, "reply TTL of a static redirect as before");

  reply = (q) => buildResponse(q, "A", "192.0.2.20", 300);
  await handleBlockOrRedirect(
    mkRequest(), mkQuery("alias.example"), mkContext(), settings, "REDIRECT", "Rule", "target.example", "CNAME", pipelineResolver.resolve
  );
  wait(100);
  const hit = await pipeline.process(mkRequest(), mkQuery("alias.example"), mkContext());
  assert.deepStrictEqual(ttls(hit.answer), [60, 200], "rule CNAME fixed, target address counts down");
  assert.strictEqual(hit.ttl, 200);
  console.log("  ok: redirect rules");
}

async function main() {
  console.log(">>> DNS cache TTL countdown");
  testWalker();
  await testCacheHits();
  await testRedirects();
  console.log(">>> [PASS] DNS cache TTL countdown");
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
