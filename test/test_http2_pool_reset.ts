/**
 * @file test_http2_pool_reset.ts
 * @description Upstream DoH pool: a query that loses its connection is not failed for it.
 *   1. a pooled session is reset by the peer (TCP RST) when the next query is sent: the query is sent again
 *   2. a brand-new session is reset on its first query: the query is sent again
 *   3. a query is in flight when the connection is reset: the query is sent again
 *   4. the first connection is reset before TLS finishes: the queries waiting for it wait for the next one, not fail
 *   5. an upstream that refuses every connection still fails fast (a second failed connection in a row ends the wait)
 * Real TCP resets, so it runs under Node and Bun. A certificate for localhost is generated with openssl.
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execFileSync, spawnSync } from "node:child_process";

if (!process.env.DOH_TEST_CERT) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dohreset-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`,
    "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
  const r = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    stdio: "inherit",
    env: { ...process.env, DOH_H2_STATS_SEC: "0", DOH_TEST_CERT: `${dir}/cert.pem`, DOH_TEST_KEY: `${dir}/key.pem`, NODE_EXTRA_CA_CERTS: `${dir}/cert.pem` }
  });
  process.exit(r.status ?? 1);
}

async function main() {
  const { default: http2 } = await import("node:http2");
  const { Http2SessionPool } = await import("../src/utils/http2Client");
  const { buildDNSQuery } = await import("../src/utils/dns");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const q = (n: string) => buildDNSQuery(n, "A");

  type Act = "ok" | "rst" | "hang";
  /** `act(sessionIndex, requestIndexOnSession)`; `rstTcp(i)` resets the i-th TCP connection before any TLS. */
  async function startServer(act: (s: number, n: number) => Act, rstTcp: (i: number) => boolean = () => false) {
    const h2 = http2.createSecureServer({ key: fs.readFileSync(process.env.DOH_TEST_KEY!), cert: fs.readFileSync(process.env.DOH_TEST_CERT!) });
    let si = 0;
    const idx = new WeakMap<object, number>();
    const reqN = new Map<number, number>();
    h2.on("session", (s) => { idx.set(s, si++); });
    h2.on("stream", (stream) => {
      const s = idx.get(stream.session as object)!;
      const n = reqN.get(s) ?? 0;
      reqN.set(s, n + 1);
      const chunks: Buffer[] = [];
      stream.on("data", (d) => chunks.push(d));
      stream.on("error", () => {});
      stream.on("end", () => {
        const a = act(s, n);
        if (a === "hang") return;
        if (a === "rst") { resetAll(); return; }
        const body = Buffer.concat(chunks);
        body[2] |= 0x80;
        stream.respond({ ":status": 200, "content-type": "application/dns-message" });
        stream.end(body);
      });
    });
    h2.on("sessionError", () => {});
    h2.on("error", () => {});
    let ci = 0;
    const raws = new Set<net.Socket>();
    const resetAll = () => { for (const r of raws) { try { r.resetAndDestroy(); } catch { r.destroy(); } } };
    const front = net.createServer((raw) => {
      const i = ci++;
      raws.add(raw);
      raw.on("close", () => raws.delete(raw));
      raw.on("error", () => {});
      if (rstTcp(i)) { try { raw.resetAndDestroy(); } catch { raw.destroy(); } return; }
      (h2 as any).emit("connection", raw);
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", () => r()));
    return {
      resetAll,
      url: new URL(`https://localhost:${(front.address() as any).port}/dns-query`),
      close: () => { front.close(); h2.close(); (front as any).closeAllConnections?.(); }
    };
  }
  const stat = (pool: any) => Object.values(pool.statsSnapshot())[0] as any;
  const ok = (r: { status: number }) => assert.equal(r.status, 200);

  // 1. stale pooled session
  {
    const srv = await startServer((s, n) => (s === 0 && n === 1 ? "rst" : "ok"));
    const pool = new Http2SessionPool();
    ok(await pool.request(srv.url, q("warm.example"), 5000));
    await sleep(100);
    ok(await pool.request(srv.url, q("www.example"), 5000));
    assert.equal(stat(pool).retried, 1, "sent again once");
    pool.closeAll?.(); srv.close();
    console.log("ok  1 pooled session reset by the peer: the query is sent again, not failed");
  }

  // 2. brand-new session reset on its first query
  {
    const srv = await startServer((s, n) => (s === 0 && n === 0 ? "rst" : "ok"));
    const pool = new Http2SessionPool();
    ok(await pool.request(srv.url, q("www.example"), 5000));
    assert.equal(stat(pool).retried, 1);
    pool.closeAll?.(); srv.close();
    console.log("ok  2 new session reset on its first query: sent again");
  }

  // 3. query in flight when the connection is reset
  {
    const srv = await startServer((s) => (s === 0 ? "hang" : "ok"));
    const pool = new Http2SessionPool();
    setTimeout(() => srv.resetAll(), 60);
    ok(await pool.request(srv.url, q("www.example"), 3000));
    assert.equal(stat(pool).retried, 1);
    pool.closeAll?.(); srv.close();
    console.log("ok  3 connection reset while the query is in flight: sent again");
  }

  // 4. first connection reset before TLS: the queries waiting for it do not inherit the failure
  {
    const srv = await startServer(() => "ok", (i) => i === 0);
    const pool = new Http2SessionPool();
    const ps = [0, 0, 50, 150].map(async (d) => { await sleep(d); return pool.request(srv.url, q("api.example"), 5000); });
    const rs = await Promise.all(ps);
    rs.forEach(ok);
    pool.closeAll?.(); srv.close();
    console.log("ok  4 first connection reset before TLS: all 4 queries answered by the next connection");
  }

  // 5. an upstream that refuses every connection still fails fast
  {
    const srv = await startServer(() => "ok", () => true);
    const pool = new Http2SessionPool();
    const t0 = Date.now();
    const rs = await Promise.allSettled([0, 1, 2, 3].map(() => pool.request(srv.url, q("dead.example"), 5000)));
    assert.ok(rs.every((r) => r.status === "rejected"), "all fail");
    assert.ok(Date.now() - t0 < 1500, `fail fast (took ${Date.now() - t0} ms)`);
    assert.ok(stat(pool).sessionsOpened <= 3, `no hammering (${stat(pool).sessionsOpened} connections)`);
    pool.closeAll?.(); srv.close();
    console.log("ok  5 upstream refusing every connection: queries fail fast, no hammering");
  }

  console.log("DoH pool reset tests passed");
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
