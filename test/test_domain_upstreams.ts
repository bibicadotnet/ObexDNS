/// <reference types="node" />
import assert from "node:assert";
import {
  DOMAIN_UPSTREAM_LIMITS,
  DomainUpstreamMatcher,
  getDomainUpstreamLimits,
  getDomainUpstreamMatcher,
  parseDomainUpstreamLines,
  selectDomainUpstream,
} from "../src/lib/domainUpstreams";
import { pipelineResolver } from "../src/pipeline/resolver";
import { validateDomainUpstreamSettings } from "../src/api/profiles/core";
import { Context, DNSQuery, ProfileSettings } from "../src/types";

const matcherOf = (...lines: string[]) => {
  const parsed = parseDomainUpstreamLines(lines);
  assert.deepStrictEqual(parsed.errors, [], `unexpected errors: ${JSON.stringify(parsed.errors)}`);
  return new DomainUpstreamMatcher(parsed.entries);
};

const A = "https://1.1.1.1/dns-query";
const B = "https://dns.example/dns-query";
const C = "https://9.9.9.9/dns-query";

// ── Parser ──────────────────────────────────────────────────────────────────
function testParser() {
  const parsed = parseDomainUpstreamLines([
    "# comment",
    "",
    "! also a comment",
    `[/netflix.com/]${A}`,
    `[/a.com/b.com/]${B}`,
    `[/*.example.com/]${C}`,
    "[/www.example.com/]#",
    `[//]${A}`,
    `  [/UPPER.Example.org./]${A}  `,
  ]);
  assert.deepStrictEqual(parsed.errors, []);
  assert.strictEqual(parsed.domainCount, 7);
  assert.deepStrictEqual(parsed.upstreams, [A, B, C], "distinct upstreams in first-seen order, '#' excluded");
  const upper = parsed.entries.find((e) => e.domain === "upper.example.org");
  assert.ok(upper, "domain lower-cased and trailing dot removed");
  assert.strictEqual(parsed.entries.find((e) => e.domain === "www.example.com")!.upstream, null);
  assert.strictEqual(parsed.entries.find((e) => e.line === 4)!.kind, "sub");
  assert.strictEqual(parsed.entries.find((e) => e.kind === "wild")!.domain, "example.com");
  assert.strictEqual(parsed.entries.find((e) => e.kind === "unqualified")!.line, 8);

  const bad = (line: string, fragment: RegExp, others: string[] = []) => {
    const r = parseDomainUpstreamLines([...others, line]);
    assert.strictEqual(r.errors.length, 1, `"${line}" should give exactly one error, got ${JSON.stringify(r.errors)}`);
    assert.strictEqual(r.errors[0].line, others.length + 1, "error carries the 1-based line number");
    assert.match(r.errors[0].message, fragment, `"${line}": ${r.errors[0].message}`);
  };
  bad("example.com", /\[\/domain\/\]upstream/);
  bad(`[/example.com]${A}`, /closing "\/\]"/);
  bad("[/example.com/]", /Missing upstream/);
  bad("[/example.com/]1.1.1.1", /Only DoH/); // bare IP is not DoH
  bad("[/example.com/]8.8.8.8:53", /Only DoH/);
  bad("[/example.com/]http://dns.example/dns-query", /Only DoH/);
  bad("[/example.com/]tcp://1.1.1.1", /Only DoH/);
  bad("[/example.com/]sdns://AAAA", /Only DoH/);
  bad(`[/example.com/]${A} ${B}`, /Only one upstream/);
  bad("[/example.com/]https://", /Invalid upstream URL/);
  bad("[/example.com/]tls://1.1.1.1", /Only DoH/);
  bad("[/example.com/]dot://1.1.1.1", /Only DoH/);
  bad(`[/exa*mple.com/]${A}`, /Wildcard/);
  bad(`[/*.*.example.com/]${A}`, /Wildcard/);
  bad(`[/-bad.com/]${A}`, /Invalid domain/);
  bad(`[/bad..com/]${A}`, /Invalid domain/);
  bad(`[/bad domain.com/]${A}`, /Invalid domain/);
  bad(`[/tên.vn/]${A}`, /punycode/);
  bad(`[/dup.com/]${B}`, /Duplicate rule for dup\.com \(already on line 1\)/, [`[/dup.com/]${A}`]);
  bad(`[/x.com/dup.com/]${B}`, /Duplicate rule for dup\.com/, [`[/dup.com/]${A}`]);
  bad(`[//]${B}`, /Duplicate rule for \[\/\/\]/, [`[//]${A}`]);

  // The same domain as "sub" and as "*." is two different rules, not a duplicate.
  assert.deepStrictEqual(parseDomainUpstreamLines([`[/x.com/]${A}`, `[/*.x.com/]${B}`]).errors, []);

  // A failing line never leaks half of its domains into the result.
  const partial = parseDomainUpstreamLines([`[/ok.com/bad domain/]${A}`, `[/fine.com/]${B}`]);
  assert.strictEqual(partial.errors.length, 1);
  assert.deepStrictEqual(partial.entries.map((e) => e.domain), ["fine.com"]);
  console.log("  ✓ parser: syntax, normalization, errors with line numbers");
}

// ── Matcher (AdGuard Home semantics) ────────────────────────────────────────
function testMatcher() {
  // [/host.com/]X + [/maps.host.com/]#
  let m = matcherOf(`[/host.com/]${A}`, "[/maps.host.com/]#");
  assert.strictEqual(m.match("host.com"), A);
  assert.strictEqual(m.match("www.host.com"), A);
  assert.strictEqual(m.match("a.b.host.com"), A);
  assert.strictEqual(m.match("maps.host.com"), null, "# = default upstream");
  assert.strictEqual(m.match("a.maps.host.com"), null);
  assert.strictEqual(m.match("other.com"), null, "no rule = default");
  assert.strictEqual(m.match("nothost.com"), null, "label boundary: nothost.com is not host.com");
  assert.strictEqual(m.match("host.com.evil.org"), null);

  // [/host.com/]A + [/*.host.com/]B : apex vs subdomains
  m = matcherOf(`[/host.com/]${A}`, `[/*.host.com/]${B}`);
  assert.strictEqual(m.match("host.com"), A);
  assert.strictEqual(m.match("www.host.com"), B);
  assert.strictEqual(m.match("a.b.host.com"), B);

  // [/*.host.com/]B alone: apex is NOT covered
  m = matcherOf(`[/*.host.com/]${B}`);
  assert.strictEqual(m.match("host.com"), null);
  assert.strictEqual(m.match("www.host.com"), B);

  // Most specific wins
  m = matcherOf(`[/host.com/]${A}`, `[/www.host.com/]${B}`);
  assert.strictEqual(m.match("a.www.host.com"), B);
  assert.strictEqual(m.match("www.host.com"), B);
  assert.strictEqual(m.match("mail.host.com"), A);
  m = matcherOf(`[/www.host.com/]${B}`, `[/host.com/]${A}`); // order in the list does not matter
  assert.strictEqual(m.match("www.host.com"), B);

  // Several domains on one line, TLD rule, case and trailing dot
  m = matcherOf(`[/a.com/b.org/vn/]${C}`);
  assert.strictEqual(m.match("x.a.com"), C);
  assert.strictEqual(m.match("B.ORG."), C);
  assert.strictEqual(m.match("nic.vn"), C);
  assert.strictEqual(m.match("vn"), C);
  assert.strictEqual(m.match("a.net"), null);

  // Unqualified names ([//])
  m = matcherOf(`[//]${A}`);
  assert.strictEqual(m.match("myhost"), A);
  assert.strictEqual(m.match("my.host"), null);
  assert.strictEqual(m.match("myhost."), A, "root dot does not make a name qualified");
  m = matcherOf(`[//]${A}`, `[/myhost/]${B}`);
  assert.strictEqual(m.match("myhost"), B, "a specific rule beats [//]");
  assert.strictEqual(m.match("other"), A);

  // DS follows the parent zone (RFC 4035)
  m = matcherOf(`[/host.com/]${A}`, `[/www.host.com/]${B}`);
  assert.strictEqual(m.match("www.host.com", "A"), B);
  assert.strictEqual(m.match("www.host.com", "DS"), A, "DS of www.host.com is served by the host.com zone");
  assert.strictEqual(m.match("host.com", "DS"), null, "DS of host.com is served by com (default)");
  assert.strictEqual(m.match("com", "DS"), null);
  m = matcherOf(`[/*.host.com/]${B}`, `[/host.com/]${A}`);
  assert.strictEqual(m.match("www.host.com", "DS"), A, "parent lookup treats host.com as the name itself, not its subdomain");

  // Empty / degenerate input
  assert.strictEqual(new DomainUpstreamMatcher([]).match("example.com"), null);
  assert.strictEqual(matcherOf(`[/x.com/]${A}`).match(""), null);
  assert.strictEqual(matcherOf(`[/x.com/]${A}`).match("."), null);
  console.log("  ✓ matcher: AdGuard Home examples, specificity, wildcard, [//], DS");
}

// ── Cache helpers ───────────────────────────────────────────────────────────
function testHelpers() {
  const lines = [`[/x.com/]${A}`];
  assert.strictEqual(getDomainUpstreamMatcher(lines), getDomainUpstreamMatcher(lines), "compiled once per array");
  assert.strictEqual(getDomainUpstreamMatcher(undefined), null);
  assert.strictEqual(getDomainUpstreamMatcher([]), null);
  assert.strictEqual(getDomainUpstreamMatcher(["# only a comment"]), null);
  assert.strictEqual(selectDomainUpstream(lines, "a.x.com", "A"), A);
  assert.strictEqual(selectDomainUpstream(undefined, "a.x.com", "A"), null);

  // Invalid lines are skipped, valid ones keep working (a bad stored line must never break resolving).
  const mixed = ["garbage", `[/x.com/]${A}`, "[/y.com/]1.1.1.1"];
  assert.strictEqual(selectDomainUpstream(mixed, "x.com", "A"), A);
  assert.strictEqual(selectDomainUpstream(mixed, "y.com", "A"), null);
  console.log("  ✓ matcher cache and tolerance for invalid stored lines");
}

// ── Resolver hook (no network: unsafe upstreams fail before any socket is opened) ─
async function testResolverHook() {
  const ctx: Context = {
    profileId: "p1",
    startTime: Date.now(),
    env: {} as any,
    ctx: { waitUntil: () => {}, passThroughOnException: () => {} } as any,
  };
  const settings: ProfileSettings = {
    upstream: ["https://localhost/dns-query"],
    domain_upstreams: ["[/routed.example/]https://localhost/dns-query"],
    ecs: { enabled: false, use_client_ip: false },
    default_policy: "ALLOW",
    log_retention_days: 0,
  };
  const req = new Request("http://127.0.0.1/dns-query");
  const run = (name: string, type = "A") =>
    pipelineResolver.resolve(req, { name, type, raw: new Uint8Array() } as DNSQuery, ctx, settings, "PASS");

  const routed = await run("www.routed.example");
  assert.strictEqual(routed.action, "FAIL");
  assert.strictEqual(routed.diagnostics?.upstream_url, "https://localhost/dns-query", "matching domain uses the rule's upstream");

  const other = await run("other.example");
  assert.strictEqual(other.diagnostics?.upstream_url, "https://localhost/dns-query", "other domains keep the default upstream");

  const ds = await run("routed.example", "DS");
  assert.strictEqual(ds.diagnostics?.upstream_url, "https://localhost/dns-query", "DS of the apex is routed by the parent zone");
  console.log("  ✓ resolver picks the rule's upstream, default otherwise");
}

// ── Settings API validation (cases that need no network) ────────────────────
async function testApiValidation() {
  const v = (raw: unknown, prev: any = {}, env?: any) => validateDomainUpstreamSettings(raw, prev, env);

  let r = await v([`[/x.com/]${A}`, "", "# note", "", ""], { domain_upstreams: [`[/x.com/]${A}`] });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual((r as any).lines, [`[/x.com/]${A}`, "", "# note"], "trailing blank lines dropped, others kept");

  r = await v([`[/y.com/]${A}`], { domain_upstreams: [`[/x.com/]${A}`] });
  assert.ok(r.ok, "an upstream already in use is not probed again");
  r = await v([`[/y.com/]${A}`], { upstream: [A] });
  assert.ok(r.ok, "the stored main upstream counts as verified");
  r = await v([]);
  assert.ok(r.ok && (r as any).lines.length === 0, "[] clears the rules");
  r = await v(null);
  assert.ok(r.ok && (r as any).lines.length === 0, "null clears the rules");

  r = await v("not an array");
  assert.ok(!r.ok);
  r = await v([42]);
  assert.ok(!r.ok && /line 1/.test((r as any).error));

  r = await v(["bad line", `[/x.com/]1.1.1.1`, `[/ok.com/]${A}`]);
  assert.ok(!r.ok);
  assert.match((r as any).error, /^Line 1: /m);
  assert.match((r as any).error, /^Line 2: /m);
  assert.doesNotMatch((r as any).error, /Line 3/, "valid lines are not reported");

  const many = Array.from({ length: 12 }, (_, i) => `bad ${i}`);
  r = await v(many);
  assert.ok(!r.ok);
  assert.strictEqual((r as any).error.split("\n").length, 9, "8 errors + a summary row");
  assert.match((r as any).error, /and 4 more/);

  r = await v(["[/x.com/]https://localhost/dns-query"]);
  assert.ok(!r.ok && /Private networks/.test((r as any).error), "SSRF: localhost");
  r = await v(["[/x.com/]https://10.0.0.1/dns-query"]);
  assert.ok(!r.ok && /Private networks/.test((r as any).error), "SSRF: private IP");
  r = await v(["[/x.com/]https://192.168.1.1/dns-query"]);
  assert.ok(!r.ok && /Private networks/.test((r as any).error), "SSRF: private DoH IP");
  r = await v(["[/x.com/]https://metadata.google.internal/dns-query"]);
  assert.ok(!r.ok && /Private networks/.test((r as any).error), "SSRF: metadata host");

  r = await v(Array.from({ length: DOMAIN_UPSTREAM_LIMITS.maxLines + 1 }, () => ""));
  assert.ok(!r.ok && /too many lines/.test((r as any).error));
  r = await v([`[/x.com/]${"a".repeat(DOMAIN_UPSTREAM_LIMITS.maxLineLength)}`]);
  assert.ok(!r.ok && /too long/.test((r as any).error));
  const tooManyUpstreams = Array.from({ length: DOMAIN_UPSTREAM_LIMITS.maxUpstreams + 1 }, (_, i) => `[/d${i}.com/]https://1.1.1.${i + 1}/dns-query`);
  r = await v(tooManyUpstreams);
  assert.ok(!r.ok && /different upstreams/.test((r as any).error));
  // Few lines (under maxLines), many domains per line: 8 x 300 = 2400 > maxDomains (200).
  const tooManyDomains = Array.from({ length: 8 }, (_, line) =>
    `[/${Array.from({ length: 300 }, (_, i) => `d${line}x${i}.com`).join("/")}/]${A}`
  );
  assert.ok(tooManyDomains.every((l) => l.length <= DOMAIN_UPSTREAM_LIMITS.maxLineLength));
  r = await v(tooManyDomains);
  assert.ok(!r.ok && /too many domains/.test((r as any).error));

  // Limits: built-in 100 lines / 200 domains / 5 upstreams, overridable with DOMAIN_UPSTREAMS_MAX_* (strings from the env).
  assert.deepStrictEqual(
    { l: DOMAIN_UPSTREAM_LIMITS.maxLines, d: DOMAIN_UPSTREAM_LIMITS.maxDomains, u: DOMAIN_UPSTREAM_LIMITS.maxUpstreams },
    { l: 100, d: 200, u: 5 }
  );
  assert.deepStrictEqual(getDomainUpstreamLimits({}), getDomainUpstreamLimits(undefined));
  assert.strictEqual(getDomainUpstreamLimits({}).maxLines, 100);
  const custom = getDomainUpstreamLimits({
    DOMAIN_UPSTREAMS_MAX_LINES: "3",
    DOMAIN_UPSTREAMS_MAX_DOMAINS: 7,
    DOMAIN_UPSTREAMS_MAX_UPSTREAMS: "2",
  });
  assert.deepStrictEqual([custom.maxLines, custom.maxDomains, custom.maxUpstreams], [3, 7, 2]);
  for (const bad of ["", "abc", "0", "-5", "NaN"]) {
    assert.strictEqual(getDomainUpstreamLimits({ DOMAIN_UPSTREAMS_MAX_LINES: bad }).maxLines, 100, `invalid "${bad}" falls back`);
  }
  assert.strictEqual(getDomainUpstreamLimits({ DOMAIN_UPSTREAMS_MAX_LINE_LENGTH: "50" }).maxLineLength, 50);
  assert.strictEqual(getDomainUpstreamLimits({}).maxLineLength, DOMAIN_UPSTREAM_LIMITS.maxLineLength);
  r = await v([`[/x.com/]${A}`, `# ${"c".repeat(60)}`], {}, { DOMAIN_UPSTREAMS_MAX_LINE_LENGTH: "50" });
  assert.ok(!r.ok && /line 2 is too long \(max 50 characters\)/.test((r as any).error), "env lowers the line length limit");
  r = await v(["", "", "", ""], {}, { DOMAIN_UPSTREAMS_MAX_LINES: "3" });
  assert.ok(!r.ok && /too many lines \(max 3\)/.test((r as any).error), "env lowers the line limit");
  r = await v([`[/a.com/b.com/c.com/]${A}`], {}, { DOMAIN_UPSTREAMS_MAX_DOMAINS: "2" });
  assert.ok(!r.ok && /too many domains \(max 2\)/.test((r as any).error), "env lowers the domain limit");
  r = await v([`[/a.com/]${A}`, `[/b.com/]${B}`], {}, { DOMAIN_UPSTREAMS_MAX_UPSTREAMS: "1" });
  assert.ok(!r.ok && /different upstreams \(max 1\)/.test((r as any).error), "env lowers the upstream limit");
  console.log("  ✓ settings API validation: syntax, SSRF, limits (env-configurable), normalization");
}

async function main() {
  console.log("Domain Upstreams");
  testParser();
  testMatcher();
  testHelpers();
  await testResolverHook();
  await testApiValidation();
  console.log("All Domain Upstreams tests passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
