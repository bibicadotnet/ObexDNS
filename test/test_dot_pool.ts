/**
 * @file test_dot_pool.ts
 * @description Upstream DoT connection pool: reuse, pipelining with ID remapping, bounded connections,
 * recovery when the upstream closes a reused connection.
 * Needs a certificate trusted for 127.0.0.1: run with NODE_EXTRA_CA_CERTS=<cert.pem> DOT_TEST_CERT / DOT_TEST_KEY set
 * (the test generates a throw-away one with openssl when they are missing).
 */
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

if (!process.env.DOT_TEST_CERT) {
  // Re-run self with a generated certificate trusted through NODE_EXTRA_CA_CERTS.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotpool-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`,
    "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const r = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    stdio: "inherit",
    env: { ...process.env, DOT_HEDGE_MS: "", DOT_MAX_INFLIGHT: "", DOT_TEST_CERT: `${dir}/cert.pem`, DOT_TEST_KEY: `${dir}/key.pem`, NODE_EXTRA_CA_CERTS: `${dir}/cert.pem` }
  });
  process.exit(r.status ?? 1);
}

async function main() {
const { default: tls } = await import("node:tls");
const { default: net } = await import("node:net");
const { DotClientPool } = await import("../src/utils/dotClient");
const { buildDNSQuery } = await import("../src/utils/dns");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `behave(connIndex, queryIndexOnConn)` returns the reply delay in ms, or "silent" to never answer. */
type Behave = (conn: number, n: number) => number | "silent";
async function startServer(behave: Behave = () => 0, opts: { closeAfterReplies?: number; wrongQuestionOnFirst?: boolean } = {}) {
  let connections = 0;
  let queries = 0;
  let closed = 0;
  const server = tls.createServer({ key: fs.readFileSync(process.env.DOT_TEST_KEY!), cert: fs.readFileSync(process.env.DOT_TEST_CERT!) }, (s) => {
    const ci = connections++;
    let n = 0;
    let replies = 0;
    let buf = Buffer.alloc(0);
    s.on("error", () => {});
    s.on("close", () => { closed++; });
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const len = buf.readUInt16BE(0);
        const msg = Buffer.from(buf.subarray(2, 2 + len));
        buf = buf.subarray(2 + len);
        queries++;
        const delay = behave(ci, n++);
        if (delay === "silent") continue;
        msg[2] |= 0x80; // QR
        if (opts.wrongQuestionOnFirst && n === 1) msg[13] ^= 0x01; // answer for ANOTHER name, same ID
        setTimeout(() => {
          if (s.destroyed) return;
          const out = Buffer.alloc(2 + msg.length);
          out.writeUInt16BE(msg.length, 0);
          msg.copy(out, 2);
          s.write(out);
          replies++;
          if (opts.closeAfterReplies && replies >= opts.closeAfterReplies) s.destroy();
        }, delay);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port as number;
  return {
    port,
    stats: () => ({ connections, queries, closed }),
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); })
  };
}

const q = (name: string, id: number) => { const raw = buildDNSQuery(name, "A"); raw[0] = id >> 8; raw[1] = id & 255; return raw; };
const sameQ = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a.subarray(12)), Buffer.from(b.subarray(12))) === 0;
const key = (pool: any, port: number) => pool.statsSnapshot()[`127.0.0.1:${port}`];

// 1. sequential queries share one connection
{
  const srv = await startServer();
  const pool = new DotClientPool();
  for (let i = 0; i < 20; i++) {
    const raw = q(`seq${i}.example`, 1000 + i);
    const ans = await pool.query("127.0.0.1", srv.port, raw, 3000);
    assert.equal((ans[0] << 8) | ans[1], 1000 + i, "original ID restored");
    assert.ok(sameQ(ans, raw));
  }
  assert.equal(srv.stats().connections, 1, "20 sequential queries must use ONE TLS connection");
  pool.closeAll(); await srv.close();
  console.log("ok  sequential queries reuse one connection");
}

// 2. concurrent queries with identical IDs and out-of-order replies: every answer matches its own query
{
  const srv = await startServer((_c, n) => (n * 7) % 40);
  const pool = new DotClientPool();
  await Promise.all(Array.from({ length: 200 }, (_, i) => {
    const raw = q(`c${i}.example`, 4242); // every client uses the same ID
    return pool.query("127.0.0.1", srv.port, raw, 5000).then((ans) => {
      assert.equal((ans[0] << 8) | ans[1], 4242);
      assert.ok(sameQ(ans, raw), `answer mixed up for c${i}`);
    });
  }));
  pool.closeAll(); await srv.close();
  console.log("ok  200 concurrent queries, same ID, out-of-order replies, all answers match");
}

// 3. upstream drops the connection after each reply: next query still succeeds
{
  const srv = await startServer(() => 0, { closeAfterReplies: 1 });
  const pool = new DotClientPool();
  for (let i = 0; i < 10; i++) {
    const raw = q(`drop${i}.example`, i + 1);
    const ans = await pool.query("127.0.0.1", srv.port, raw, 3000);
    assert.ok(sameQ(ans, raw));
    await sleep(5);
  }
  pool.closeAll(); await srv.close();
  console.log("ok  upstream closing connections does not fail queries");
}

// 4. a dead connection (accepts, never answers): the hedge answers on a second connection, the dead one is closed
{
  const srv = await startServer((c) => (c === 0 ? "silent" : 0));
  const pool = new DotClientPool();
  const t0 = Date.now();
  const raw = q("hedge.example", 9);
  const ans = await pool.query("127.0.0.1", srv.port, raw, 3000);
  const ms = Date.now() - t0;
  assert.ok(sameQ(ans, raw));
  assert.ok(ms < 1000, `hedge should answer fast (took ${ms} ms)`);
  await sleep(100);
  const st = key(pool, srv.port);
  assert.equal(st.hedgesWon, 1);
  assert.equal(st.closedSilent, 1, "silent connection closed");
  assert.equal(st.connections, 1, "one healthy connection left");
  const t1 = Date.now();
  await pool.query("127.0.0.1", srv.port, q("after.example", 10), 3000);
  assert.ok(Date.now() - t1 < 80, "next query goes straight to the healthy connection, no hedge");
  pool.closeAll(); await srv.close();
  console.log("ok  hedge rescues a silent connection and the silent one is closed");
}

// 4b. DOT_HEDGE_MS is honoured: the second copy goes out after that delay, not before
{
  process.env.DOT_HEDGE_MS = "300";
  const srv = await startServer((c) => (c === 0 ? "silent" : 0));
  const pool = new DotClientPool();
  const t0 = Date.now();
  await pool.query("127.0.0.1", srv.port, q("hedge300.example", 5), 3000);
  const ms = Date.now() - t0;
  assert.ok(ms >= 290 && ms < 1200, `hedge fired after ~300 ms (took ${ms} ms)`);
  pool.closeAll(); await srv.close();
  delete process.env.DOT_HEDGE_MS;
  console.log("ok  DOT_HEDGE_MS sets the hedge delay");
}

// 5. one slow query does not close a connection that keeps answering; the extra connection goes away when it drains
{
  const srv = await startServer((c, n) => (c === 0 && n === 0 ? 400 : 0));
  const pool = new DotClientPool();
  const slow = pool.query("127.0.0.1", srv.port, q("slow.example", 1), 3000);
  await sleep(10);
  // connection 0 keeps answering other queries while the slow one waits
  await pool.query("127.0.0.1", srv.port, q("other1.example", 2), 3000);
  await slow;
  await sleep(100);
  const st = key(pool, srv.port);
  assert.equal(st.closedSilent, 0, "a connection that kept answering is never called silent");
  assert.equal(st.connections, 1, "the extra connection opened for the hedge is closed once drained");
  pool.closeAll(); await srv.close();
  console.log("ok  slow query: no silent kill, surplus connection closed");
}

// 6. timeout: a query nobody answers fails after its own timeout
{
  const srv = await startServer(() => "silent");
  const pool = new DotClientPool();
  const t0 = Date.now();
  await assert.rejects(pool.query("127.0.0.1", srv.port, q("none.example", 1), 400), /Timeout|timed out/i);
  assert.ok(Date.now() - t0 < 900, "fails near its timeout");
  pool.closeAll(); await srv.close();
  console.log("ok  query timeout");
}

// 7. a reply whose question is not the query's (same ID) is never returned as the answer
{
  const srv = await startServer(() => 0, { wrongQuestionOnFirst: true });
  const pool = new DotClientPool();
  await assert.rejects(pool.query("127.0.0.1", srv.port, q("a.example", 1), 400), /Timeout|timed out/i);
  const raw = q("b.example", 2);
  const ans = await pool.query("127.0.0.1", srv.port, raw, 3000);
  assert.ok(sameQ(ans, raw));
  pool.closeAll(); await srv.close();
  console.log("ok  mismatching answers are ignored");
}

// 8a. default cap: 100 queries wait on one connection, the 101st goes to a second one (no hedge involved)
{
  process.env.DOT_HEDGE_MS = "60000";
  const srv = await startServer((c) => (c === 0 ? "silent" : 0));
  const pool = new DotClientPool();
  const stuck: Promise<unknown>[] = [];
  for (let i = 0; i < 100; i++) stuck.push(pool.query("127.0.0.1", srv.port, q("cap.example", i), 20000).catch(() => {}));
  await sleep(300);
  let st = key(pool, srv.port);
  assert.equal(st.connections, 1);
  assert.equal(st.inflight, 100, `100 waiting on the first connection (got ${st.inflight})`);
  const raw = q("cap101.example", 7);
  const ans = await pool.query("127.0.0.1", srv.port, raw, 3000);
  assert.ok(sameQ(ans, raw));
  st = key(pool, srv.port);
  assert.equal(st.connections, 2, "the 101st query opened a second connection");
  assert.equal(st.hedges, 0);
  pool.closeAll(); await srv.close();
  await Promise.all(stuck);
  delete process.env.DOT_HEDGE_MS;
  console.log("ok  default DOT_MAX_INFLIGHT=100 moves the 101st query to a new connection");
}

// 8b. DOT_MAX_INFLIGHT is honoured
{
  process.env.DOT_HEDGE_MS = "60000";
  process.env.DOT_MAX_INFLIGHT = "5";
  const srv = await startServer((c) => (c === 0 ? "silent" : 0));
  const pool = new DotClientPool();
  const stuck: Promise<unknown>[] = [];
  for (let i = 0; i < 5; i++) stuck.push(pool.query("127.0.0.1", srv.port, q("five.example", i), 20000).catch(() => {}));
  await sleep(200);
  assert.equal(key(pool, srv.port).inflight, 5);
  await pool.query("127.0.0.1", srv.port, q("six.example", 9), 3000);
  assert.equal(key(pool, srv.port).connections, 2);
  pool.closeAll(); await srv.close();
  await Promise.all(stuck);
  delete process.env.DOT_HEDGE_MS; delete process.env.DOT_MAX_INFLIGHT;
  console.log("ok  DOT_MAX_INFLIGHT sets the per-connection capacity");
}

// 8. a connection whose 65536 message IDs are all in use takes no more queries: the next one goes to a new connection
{
  process.env.DOT_HEDGE_MS = "60000"; // no hedging: only the ID limit may move the query
  process.env.DOT_MAX_INFLIGHT = "65536"; // raise the cap to the hard limit of DoT
  const srv = await startServer((c) => (c === 0 ? "silent" : 0));
  const pool = new DotClientPool();
  const stuck: Promise<unknown>[] = [];
  for (let i = 0; i < 65536; i++) stuck.push(pool.query("127.0.0.1", srv.port, q("stuck.example", i & 0xffff), 25000).catch(() => {}));
  await sleep(1500);
  let st = key(pool, srv.port);
  assert.equal(st.connections, 1, "one connection carries all 65536");
  assert.equal(st.inflight, 65536, `65536 queries waiting (got ${st.inflight})`);
  const raw = q("overflow.example", 77);
  const ans = await pool.query("127.0.0.1", srv.port, raw, 3000);
  assert.ok(sameQ(ans, raw), "query 65537 answered");
  st = key(pool, srv.port);
  assert.equal(st.connections, 2, "a second connection took the overflow");
  assert.equal(st.hedges, 0, "moved by the ID limit, not by a hedge");
  pool.closeAll(); await srv.close();
  await Promise.all(stuck);
  delete process.env.DOT_HEDGE_MS; delete process.env.DOT_MAX_INFLIGHT;
  console.log("ok  full connection (65536 IDs) hands the next query to another connection");
}

// 9. a burst on a cold pool: every query is answered, the pool opens as many connections as the burst needs
{
  delete process.env.DOT_HEDGE_MS; delete process.env.DOT_MAX_INFLIGHT;
  const srv = await startServer(() => 20);
  for (const n of [101, 300, 650]) {
    const pool = new DotClientPool();
    const res = await Promise.allSettled(Array.from({ length: n }, (_, i) => {
      const raw = q(`burst${i}.example`, i & 0xffff);
      return pool.query("127.0.0.1", srv.port, raw, 5000).then((ans) => assert.ok(sameQ(ans, raw), `answer mixed up for burst${i}`));
    }));
    const failed = res.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    assert.equal(failed.length, 0, `${n} queries at once on a cold pool: ${failed.length} failed (${failed[0]?.reason?.message})`);
    const st = key(pool, srv.port);
    assert.ok(st.opened >= Math.ceil(n / 100), `${n} queries need at least ${Math.ceil(n / 100)} connections (opened ${st.opened})`);
    pool.closeAll();
  }
  await srv.close();
  console.log("ok  burst of 101 / 300 / 650 queries on a cold pool: all answered");
}

// 10. a hedge win makes the connection suspect, never kills the other query waiting on it
{
  delete process.env.DOT_HEDGE_MS; delete process.env.DOT_MAX_INFLIGHT;
  // connection 0 answers after 160 ms (slower than the 100 ms hedge); later connections answer at once. Nobody closes anything.
  const srv = await startServer((c) => (c === 0 ? 160 : 0));
  const pool = new DotClientPool();
  const r1 = q("hedged.example", 1);
  const r2 = q("hedged.example", 2); // a duplicate 40 ms later, still waiting on connection 0 when the first hedge wins
  const p1 = pool.query("127.0.0.1", srv.port, r1, 3000);
  await sleep(40);
  const p2 = pool.query("127.0.0.1", srv.port, r2, 3000);
  const [a1, a2] = await Promise.all([p1, p2]);
  assert.ok(sameQ(a1, r1) && sameQ(a2, r2), "both queries answered");
  await sleep(250);
  const st = key(pool, srv.port);
  assert.equal(st.retried, 0, "the pool never dropped a query it was holding, so nothing had to be resent");
  assert.ok(st.closedSilent >= 1, "the suspect connection is closed once nothing waits on it");
  assert.equal(st.connections, 1, "one healthy connection left");
  pool.closeAll(); await srv.close();
  console.log("ok  hedge win marks the connection suspect: the other waiting query is not dropped");
}

// 11. a dead connection (accepts, never answers) with several staggered queries on it: all answered, dead one gone
{
  delete process.env.DOT_HEDGE_MS; delete process.env.DOT_MAX_INFLIGHT;
  const srv = await startServer((c) => (c === 0 ? "silent" : 0));
  const pool = new DotClientPool();
  const t0 = Date.now();
  const ps: Promise<Uint8Array>[] = [];
  const raws: Uint8Array[] = [];
  for (let i = 0; i < 4; i++) {
    raws.push(q("dead.example", 20 + i));
    ps.push(pool.query("127.0.0.1", srv.port, raws[i], 3000));
    await sleep(40);
  }
  const answers = await Promise.all(ps);
  answers.forEach((a, i) => assert.ok(sameQ(a, raws[i]), `query ${i} answered`));
  assert.ok(Date.now() - t0 < 1000, "all answered through hedges, none waited for its timeout");
  await sleep(250);
  const st = key(pool, srv.port);
  assert.equal(st.retried, 0, "no query was dropped by the pool");
  assert.equal(st.connections, 1, "the dead connection is gone, one healthy left");
  pool.closeAll(); await srv.close();
  console.log("ok  dead connection with staggered queries: all answered, dead connection removed");
}

// 12. A answers after 300 ms while every new handshake hangs: query still finishes in ~300 ms (no 5001 ms stall)
{
  delete process.env.DOT_HEDGE_MS; delete process.env.DOT_MAX_INFLIGHT;
  let conns = 0;
  const hungSockets: any[] = [];
  const tlsInner = tls.createServer({ key: fs.readFileSync(process.env.DOT_TEST_KEY!), cert: fs.readFileSync(process.env.DOT_TEST_CERT!) }, (s) => {
    let buf = Buffer.alloc(0);
    s.on("error", () => {});
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const len = buf.readUInt16BE(0);
        const msg = Buffer.from(buf.subarray(2, 2 + len));
        buf = buf.subarray(2 + len);
        msg[2] |= 0x80;
        setTimeout(() => {
          if (s.destroyed) return;
          const out = Buffer.alloc(2 + msg.length);
          out.writeUInt16BE(msg.length, 0);
          msg.copy(out, 2);
          s.write(out);
        }, 300);
      }
    });
  });
  const tcpSrv = net.createServer((sock) => {
    const idx = conns++;
    sock.on("error", () => {});
    if (idx === 0) {
      tlsInner.emit("connection", sock);
    } else {
      hungSockets.push(sock); // accept TCP and never complete TLS handshake
    }
  });
  await new Promise<void>((r) => tcpSrv.listen(0, "127.0.0.1", () => r()));
  const port = (tcpSrv.address() as any).port as number;
  const pool = new DotClientPool();

  // Warm connection 0 first so A is ready and answers in 300 ms; the hedge at 100 ms opens connection 1 whose handshake hangs.
  const warm = await pool.query("127.0.0.1", port, q("warm.example", 1), 3000);
  assert.ok(sameQ(warm, q("warm.example", 1)));

  const t0 = Date.now();
  const raw = q("slow-a.example", 2);
  const ans = await pool.query("127.0.0.1", port, raw, 3000);
  const elapsed = Date.now() - t0;
  assert.ok(sameQ(ans, raw), "A's answer returned");
  assert.ok(elapsed >= 280 && elapsed < 900, `must finish in ~300 ms without waiting on hung hedge handshake (took ${elapsed} ms)`);
  assert.ok(conns >= 2, "hedge attempted a new handshake");

  pool.closeAll();
  for (const s of hungSockets) s.destroy();
  tlsInner.close();
  await new Promise<void>((r) => { tcpSrv.close(() => r()); (tcpSrv as any).closeAllConnections?.(); });
  console.log(`ok  A answers in ${elapsed} ms even when new handshakes hang`);
}

console.log("DoT pool tests passed");
process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
