/**
 * @file test_upstream_failure_details.ts
 * @description The `[Upstream]` console line says why an upstream request failed, using the real HTTP/2 client against
 * local servers: connection refused (system error code), a server that accepts the stream and never answers (timeout
 * with the state of each session), a TCP peer that never speaks HTTP/2, and a 502 with a text body.
 */
import assert from "node:assert";
import http2 from "node:http2";
import net from "node:net";
import { http2SessionPool } from "../src/utils/http2Client";
import { fetchFromUpstream } from "../src/pipeline/resolver/transport";
import { recordFailure } from "../src/pipeline/resolver/observability";
import { buildDNSQuery } from "../src/utils/dns";

const settings: any = { upstream: ["https://x/y"], default_policy: "ALLOW", log_retention_days: 0, ecs: { enabled: false } };
const env: any = { DB: { prepare() { throw new Error("no database"); } } };
const ctx: any = { waitUntil(p: Promise<unknown>) { p.catch(() => {}); }, passThroughOnException() {} };
const request = new Request("http://203.0.113.7/dns-query");
const query: any = { name: "private.example", type: "A", raw: buildDNSQuery("private.example", "A") };

let nth = 0;
/** Runs recordFailure for an error and returns the [Upstream] console line (the throttle allows 5 lines per 10 s). */
async function lineFor(url: string, err: unknown): Promise<string> {
  const lines: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => lines.push(a.join(" "));
  try {
    nth++;
    recordFailure(request, query, { profileId: "p", startTime: Date.now(), env, ctx, noLog: true } as any, settings, url, err, undefined, url, "H2");
  } finally {
    console.warn = orig;
  }
  const l = lines.find((x) => x.startsWith("[Upstream]"));
  assert.ok(l, "a console line was written");
  return l!;
}

async function main() {
  // 1. connection refused: the system error code is in the line
  const closed = net.createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
  const closedPort = (closed.address() as net.AddressInfo).port;
  await new Promise<void>((r) => closed.close(() => r()));
  const refusedUrl = `http://127.0.0.1:${closedPort}/dns-query`;
  let err: unknown;
  try { await fetchFromUpstream({ effectiveUrl: refusedUrl, diagMethod: "H2", diagTarget: refusedUrl } as any, query.raw); } catch (e) { err = e; }
  assert.ok(err, "refused connection fails");
  const l1 = await lineFor(refusedUrl, err);
  assert.ok(/ECONNREFUSED/.test(l1), l1);
  assert.ok(!l1.includes("private.example") && !l1.includes("203.0.113.7"), "no domain / client ip");
  console.log("  ok: refused connection shows ECONNREFUSED");

  // 2. server accepts the stream and never answers: the timeout says the session was connected, no response headers
  const silent = http2.createServer();
  silent.on("stream", () => { /* never respond */ });
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
  const silentUrl = new URL(`http://127.0.0.1:${(silent.address() as net.AddressInfo).port}/dns-query`);
  try { await http2SessionPool.request(silentUrl, query.raw, 600); assert.fail("must time out"); } catch (e) { err = e; }
  const msg = (err as Error).message;
  assert.ok(msg.startsWith("HTTP/2 Request Timeout (600ms)"), msg);
  assert.ok(/session #1: connected \d+ ms after opening/.test(msg), msg);
  assert.ok(/no response headers/.test(msg), msg);
  assert.ok(/retry session #2/.test(msg), "the hedge copy is reported too: " + msg);
  console.log("  ok: timeout of a silent server:", msg.slice(msg.indexOf("[")));
  http2SessionPool.closeAll();
  await new Promise<void>((r) => { silent.close(() => r()); setTimeout(r, 200); });

  // 3. TCP peer that accepts and says nothing: the handshake never completes
  const mute = net.createServer((s) => { s.on("error", () => {}); });
  await new Promise<void>((r) => mute.listen(0, "127.0.0.1", () => r()));
  const muteUrl = new URL(`http://127.0.0.1:${(mute.address() as net.AddressInfo).port}/dns-query`);
  try { await http2SessionPool.request(muteUrl, query.raw, 600); assert.fail("must time out"); } catch (e) { err = e; }
  const msg3 = (err as Error).message;
  assert.ok(/no HTTP\/2 settings from the server/.test(msg3), msg3);
  assert.ok(!/no HTTP\/2 settings/.test(msg), "a working server does send its settings: " + msg);
  console.log("  ok: timeout without HTTP/2 handshake:", msg3.slice(msg3.indexOf("[")));
  http2SessionPool.closeAll();
  mute.close();

  // 4. a 502 with a text body: the console line carries what the upstream said; without a body it says so
  let body = "upstream connect error or disconnect/reset before headers";
  const bad = http2.createServer();
  bad.on("stream", (stream) => {
    stream.respond({ ":status": 502, "content-type": "text/plain" });
    stream.end(body);
  });
  await new Promise<void>((r) => bad.listen(0, "127.0.0.1", () => r()));
  const badUrl = `http://127.0.0.1:${(bad.address() as net.AddressInfo).port}/dns-query`;
  try { await fetchFromUpstream({ effectiveUrl: badUrl, diagMethod: "H2", diagTarget: badUrl } as any, query.raw); assert.fail("502 must throw"); } catch (e) { err = e; }
  const l4 = await lineFor(badUrl, err);
  assert.ok(l4.includes("Upstream HTTP 502") && l4.includes('upstream said: "upstream connect error or disconnect/reset before headers"'), l4);
  body = "";
  try { await fetchFromUpstream({ effectiveUrl: badUrl, diagMethod: "H2", diagTarget: badUrl } as any, query.raw); assert.fail("502 must throw"); } catch (e) { err = e; }
  const l5 = await lineFor(badUrl, err);
  assert.ok(l5.includes("no text in the upstream response"), l5);
  console.log("  ok: 502 shows the upstream text, or that there is none");
  http2SessionPool.closeAll();
  bad.close();
  console.log(">>> [TEST] upstream failure details OK");
}

main().then(() => process.exit(0)).catch((e) => { console.error(">>> [TEST ERROR]", e); process.exit(1); });
