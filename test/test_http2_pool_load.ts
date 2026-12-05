/**
 * @file test_http2_pool_load.ts
 * @description The HTTP/2 upstream pool under the conditions of a shared deployment (many users, one upstream),
 * with local cleartext HTTP/2 servers (no network, no certificates), so it runs under Node and under Bun:
 *   1. a burst far above the upstream's announced MAX_CONCURRENT_STREAMS: nothing fails, no stream is refused for good
 *   2. the upstream sends GOAWAY every N streams: nothing fails, the session is replaced
 *   3. the upstream refuses some streams (REFUSED_STREAM): the query is sent once more on another session, only once
 *   4. every connection is full: queries wait for a free slot (no bound), none fails, none waits for the timeout
 *   5. a session that goes silent is orphaned (the other copy won, the session delivered nothing since)
 *   6. one slow query on a healthy session: the copy wins, the session is KEPT (it still answers the others)
 *   7. the next session opens at 90% of the announced limit, not before
 *   8. surplus sessions are orphaned when the others can carry the load, and nothing running is cut off
 *   9. a handshake that never completes: the query is rescued by the hedge on a new connection
 *  10. a connection that cannot be opened: the queries fail fast and the pool does not hammer the upstream
 *  11. a cold burst costs one connection
 *  12. the per-minute summary line: written to stdout, no domain / client address in it
 *  13. an upstream that is slow for a moment does not make the pool fail
 *  14. DOH_H2_OPEN_PCT moves the point where the next connection is opened
 *  15. an upstream that announces no stream limit is treated as 100 streams per connection
 *  16. a refused query is sent again on ANOTHER connection (one is opened when there is none)
 *  17. a connection that never delivers its SETTINGS is dropped after 5 s, even when every query is fine
 */
import assert from "node:assert";
import http2 from "node:http2";
import net from "node:net";
import { Http2SessionPool, resetHttp2PoolConfigCache } from "../src/utils/http2Client";

const runtime = typeof (globalThis as any).Bun !== "undefined" ? `Bun ${(globalThis as any).Bun.version}` : `Node ${process.version}`;
const Q = new Uint8Array([0, 1, 2, 3]);

function setEnv(env: Record<string, string | undefined>) {
  for (const k of Object.keys(process.env)) if (k.startsWith("DOH_H2_")) delete process.env[k];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
  resetHttp2PoolConfigCache();
}

interface ServerOpts {
  maxConcurrentStreams?: number;
  delayMs?: (n: number, sessionId: number) => number;
  /** Called for every stream; return true when it handled (or deliberately dropped) the stream itself. */
  intercept?: (stream: http2.ServerHttp2Stream, n: number, sessionId: number, session: http2.ServerHttp2Session) => boolean;
}

async function startServer(opts: ServerOpts = {}) {
  const server = http2.createServer(opts.maxConcurrentStreams ? { settings: { maxConcurrentStreams: opts.maxConcurrentStreams } } : {});
  let sessions = 0;
  let streams = 0;
  let active = 0;
  let maxActive = 0;
  /** Most streams ever open at once on ONE connection: the unit of SETTINGS_MAX_CONCURRENT_STREAMS. */
  let maxPerSession = 0;
  /** Streams received per connection id. */
  const perSession = new Map<number, number>();
  server.on("session", (s) => {
    (s as any)._id = ++sessions;
    s.on("error", () => {});
  });
  server.on("stream", (stream, _h) => {
    const n = ++streams;
    const session = stream.session as http2.ServerHttp2Session;
    perSession.set((session as any)._id, (perSession.get((session as any)._id) || 0) + 1);
    stream.on("error", () => {});
    if (opts.intercept?.(stream, n, (session as any)._id, session)) return;
    active++;
    maxActive = Math.max(maxActive, active);
    (session as any)._active = ((session as any)._active || 0) + 1;
    maxPerSession = Math.max(maxPerSession, (session as any)._active);
    setTimeout(() => {
      active--;
      (session as any)._active--;
      try {
        stream.respond({ ":status": 200, "content-type": "application/dns-message" });
        stream.end(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
      } catch { }
    }, opts.delayMs ? opts.delayMs(n, (session as any)._id) : 5);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: new URL(`http://127.0.0.1:${port}/dns-query`),
    port,
    stats: () => ({ sessions, streams, maxActive, maxPerSession, perSession }),
    close: () => new Promise<void>((r) => { server.close(() => r()); setTimeout(r, 300); })
  };
}

/** Runs `total` queries with `conc` of them in flight at a time. */
async function drive(pool: Http2SessionPool, url: URL, total: number, conc: number, timeoutMs = 5000) {
  let next = 0, ok = 0;
  const errors = new Map<string, number>();
  async function worker() {
    while (next < total) {
      next++;
      try {
        const id = next;
        await pool.request(url, new Uint8Array([0, 1, (id >> 8) & 255, id & 255]), timeoutMs);
        ok++;
      } catch (e) {
        const k = String((e as Error).message).replace(/\[.*$/s, "").slice(0, 100);
        errors.set(k, (errors.get(k) || 0) + 1);
      }
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  return { ok, failed: total - ok, errors };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function main() {
  console.log(`  runtime: ${runtime}`);
  const isNode = runtime.startsWith("Node");

  // 1. burst above the announced stream limit
  {
    // The upstream announces 20 streams per connection (SETTINGS_MAX_CONCURRENT_STREAMS) and enforces it.
    // Bun's own HTTP/2 server ignores that setting, so the upstream-side check is only meaningful under Node.
    setEnv({ DOH_H2_STATS_SEC: "0" });
    const srv = await startServer({ maxConcurrentStreams: 20 });
    const pool = new Http2SessionPool();
    const r = await drive(pool, srv.url, 600, 200);
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.strictEqual(r.failed, 0, `no query may fail: ${JSON.stringify([...r.errors])}`);
    assert.ok(st.sessionsOpened > 1, "the burst needed more than one connection");
    assert.ok(st.queued > 0, "the burst had to queue for a free slot");
    if (isNode) assert.ok(srv.stats().maxPerSession <= 20, `upstream limit of 20 streams per connection respected, saw ${srv.stats().maxPerSession}`);
    console.log(`  ok 1: burst of 600 (200 at once) against an upstream announcing 20 streams: 0 failed, at most ${srv.stats().maxPerSession} streams on one connection, ${st.sessionsOpened} sessions, ${st.queued} queued, ${st.retried} retried${isNode ? "" : " (upstream-side limit not checked under Bun)"}`);
    pool.closeAll();
    await srv.close();
  }

  // 2. GOAWAY every 40 streams
  {
    setEnv({ DOH_H2_STATS_SEC: "0" });
    const srv = await startServer({
      intercept: (stream, _n, _sid, session) => {
        (session as any)._count = ((session as any)._count || 0) + 1;
        if ((session as any)._count === 40) setTimeout(() => { try { session.goaway(0); } catch { } }, 0);
        return false;
      }
    });
    const pool = new Http2SessionPool();
    const r = await drive(pool, srv.url, 400, 40);
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.strictEqual(r.failed, 0, `GOAWAY must not fail any query: ${JSON.stringify([...r.errors])}`);
    assert.ok(st.goaways >= 1, `GOAWAY seen: ${st.goaways}`);
    assert.ok(st.sessionsOpened >= 2, "a new session replaced the one that got GOAWAY");
    console.log(`  ok 2: GOAWAY every 40 streams: 0 failed of 400, ${st.goaways} GOAWAY, ${st.sessionsOpened} sessions, ${st.retried} retried`);
    pool.closeAll();
    await srv.close();
  }

  // 3. REFUSED_STREAM is retried
  {
    setEnv({ DOH_H2_STATS_SEC: "0" });
    // every 5th QUERY is refused on its first attempt (the query carries its number; the second send is accepted)
    const seen = new Set<number>();
    const srv = await startServer({
      intercept: (stream) => {
        stream.once("data", (chunk: Buffer) => {
          const id = (chunk[2] << 8) | chunk[3];
          if (id % 5 === 0 && !seen.has(id)) {
            seen.add(id);
            stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
            return;
          }
          setTimeout(() => {
            try {
              stream.respond({ ":status": 200, "content-type": "application/dns-message" });
              stream.end(Buffer.alloc(12));
            } catch { }
          }, 5);
        });
        return true;
      }
    });
    const pool = new Http2SessionPool();
    const r = await drive(pool, srv.url, 200, 10);
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.strictEqual(r.failed, 0, `refused streams must be sent again: ${JSON.stringify([...r.errors])}`);
    assert.ok(st.retried >= 20, `retries happened: ${st.retried}`);
    console.log(`  ok 3: every 5th query refused once: 0 failed of 200, ${st.retried} retried`);

    pool.closeAll();
    await srv.close();

    // a query refused on BOTH sends fails after exactly one resend (no loop)
    setEnv({ DOH_H2_STATS_SEC: "0" });
    let sends = 0;
    const srv2 = await startServer({
      intercept: (stream) => {
        stream.once("data", (chunk: Buffer) => {
          const id = (chunk[2] << 8) | chunk[3];
          if (id === 7) {
            sends++;
            stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
            return;
          }
          stream.respond({ ":status": 200, "content-type": "application/dns-message" });
          stream.end(Buffer.alloc(12));
        });
        return true;
      }
    });
    const pool2 = new Http2SessionPool();
    await pool2.request(srv2.url, new Uint8Array([0, 1, 0, 1]), 2000);
    await assert.rejects(pool2.request(srv2.url, new Uint8Array([0, 1, 0, 7]), 3000), /REFUSED_STREAM|stream closed|ended without response/i);
    assert.strictEqual(sends, 2, `refused twice: sent once, then once more, then the failure is returned: ${sends} sends`);
    console.log(`  ok 3b: a query refused twice is sent ${sends} times in all, then fails`);
    pool2.closeAll();
    await srv2.close();
  }

  // 4. every connection is full: queries wait for a slot, nothing fails, nothing waits for the timeout
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "5000" });
    const srv = await startServer({ maxConcurrentStreams: 2, delayMs: () => 60 });
    const pool = new Http2SessionPool();
    await pool.request(srv.url, Q, 2000); // a connected session whose SETTINGS are known
    // 12 at once: 2 slots on the open session, the rest has to wait for the next connection to come up
    const t0 = Date.now();
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => pool.request(srv.url, Q, 3000)));
    const okN = results.filter((x) => x.status === "fulfilled").length;
    assert.strictEqual(okN, 12, `every query is answered: ${okN} of 12`);
    assert.ok(Date.now() - t0 < 1500, "no query waited for a timeout");
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.ok(st.queued >= 1, `some of them had to wait: ${st.queued}`);
    console.log(`  ok 4: 12 at once on 2-stream connections: ${okN} answered, ${st.queued} had to wait, ${Date.now() - t0} ms`);
    pool.closeAll();
    await srv.close();
  }

  // 5. a silent session is orphaned
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "50" });
    const srv = await startServer({
      intercept: (stream, _n, sid, session) => {
        (session as any)._count = ((session as any)._count || 0) + 1;
        return sid === 1 && (session as any)._count > 1; // session #1 answers once, then says nothing
      }
    });
    const pool = new Http2SessionPool();
    await pool.request(srv.url, Q, 2000); // answered on session 1
    const t1 = Date.now();
    await pool.request(srv.url, Q, 2000); // lands on the silent session 1, the hedge rescues it
    const slow = Date.now() - t1;
    assert.ok(slow >= 40 && slow < 800, `the second query waited for the hedge only: ${slow} ms`);
    const t2 = Date.now();
    for (let i = 0; i < 5; i++) await pool.request(srv.url, Q, 2000);
    const rest = Date.now() - t2;
    assert.ok(rest < 40 * 5, `the silent session is not used again (5 queries took ${rest} ms)`);
    assert.strictEqual(pool.sessionCount(srv.url.origin), 1, "only the healthy session is left in the pool");
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.strictEqual(st.closedSilent, 1, "the silent session was orphaned as silent");
    console.log(`  ok 5: silent session: the next query took ${slow} ms (hedge), then 5 more took ${rest} ms in total`);
    pool.closeAll();
    await srv.close();
  }

  // 6. ONE slow query on a session that keeps answering: the copy wins, the session stays
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "50" });
    // the 30th stream (long after the pool is warm) is answered after 1.2 s, everything else after 5 ms
    const srv = await startServer({ delayMs: (n) => (n === 30 ? 1200 : 5) });
    const pool = new Http2SessionPool();
    for (let i = 0; i < 29; i++) await pool.request(srv.url, Q, 2000);
    assert.strictEqual(pool.sessionCount(srv.url.origin), 1);
    // the slow one, while fast queries keep going on the same session
    const slowQ = pool.request(srv.url, Q, 3000);
    const t0 = Date.now();
    let fast = 0;
    while (Date.now() - t0 < 400) { await pool.request(srv.url, Q, 2000); fast++; }
    await slowQ;
    await sleep(100);
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.ok(st.hedges >= 1 && st.hedgesWon >= 1, `the slow query was hedged and the copy won: ${JSON.stringify(st)}`);
    assert.strictEqual(st.closedSilent, 0, "the session that was only slow once is not called silent");
    assert.strictEqual(pool.sessionCount(srv.url.origin), 1, "the copy's session is closed again (empty, surplus), the first one stays");
    const perSession = srv.stats().perSession;
    const first = perSession.get(1) || 0;
    const rest = [...perSession.entries()].filter(([k]) => k !== 1).reduce((x, [, v]) => x + v, 0);
    assert.ok(first > 29 && rest <= 3, `session 1 kept the traffic (${first} streams), the copy session only saw ${rest}`);
    console.log(`  ok 6: one slow query among ${fast + 30}: copy won, 0 silent, first session kept (${first} streams), copy session saw ${rest}`);
    pool.closeAll();
    await srv.close();
  }

  // 7. the next session opens at 90% of the announced limit, and not before
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "5000" });
    const srv = await startServer({ maxConcurrentStreams: 20, delayMs: () => 250 });
    const pool = new Http2SessionPool();
    await pool.request(srv.url, Q, 2000); // SETTINGS known
    const hold = (n: number) => Array.from({ length: n }, () => pool.request(srv.url, Q, 3000));
    const first = hold(17); // 17 of 20 = 85%
    await sleep(60);
    assert.strictEqual(pool.statsSnapshot()[srv.url.origin].sessionsOpened, 1, "85% of the limit: no new session yet");
    const more = hold(1); // 18 of 20 = 90%
    await sleep(60);
    assert.strictEqual(pool.statsSnapshot()[srv.url.origin].sessionsOpened, 2, "90% of the limit: the next session is opened");
    const rest = hold(2); // the session already carries them up to 100%
    await Promise.all([...first, ...more, ...rest]);
    assert.strictEqual(pool.statsSnapshot()[srv.url.origin].failed, 0);
    console.log("  ok 7: 17/20 running: 1 session; 18/20: the second one is opened; the first still takes queries up to 20");
    pool.closeAll();
    await srv.close();
  }

  // 8. surplus sessions are orphaned, running queries are never cut
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "5000" });
    const srv = await startServer({ maxConcurrentStreams: 20, delayMs: () => 120 });
    const pool = new Http2SessionPool();
    await pool.request(srv.url, Q, 2000);
    // a peak that needs several sessions...
    const r = await drive(pool, srv.url, 300, 100, 4000);
    assert.strictEqual(r.failed, 0, `no query may fail while sessions are opened: ${JSON.stringify([...r.errors])}`);
    const peak = pool.statsSnapshot()[srv.url.origin].sessionsOpened;
    assert.ok(peak >= 3, `the peak needed several sessions: ${peak}`);
    // ...then little traffic: the surplus goes, one query at a time
    const r2 = await drive(pool, srv.url, 60, 2, 4000);
    await sleep(200);
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.strictEqual(r2.failed, 0, "no query cut by a close");
    assert.strictEqual(st.failed, 0, "nothing failed at all");
    assert.ok(st.closedSurplus >= peak - 1, `the surplus sessions were closed: ${st.closedSurplus} of ${peak}`);
    assert.strictEqual(pool.sessionCount(srv.url.origin), 1, "one session is enough for 2 queries at a time");
    console.log(`  ok 8: peak of ${peak} sessions, then 2 queries at a time: ${st.closedSurplus} closed as surplus, 1 left, 0 failed`);
    pool.closeAll();
    await srv.close();
  }

  // 9. a handshake that never completes: the first connection is swallowed, the hedge opens another
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "100" });
    const srv = await startServer();
    let conns = 0;
    const socks = new Set<net.Socket>();
    const proxy = net.createServer((sock) => {
      socks.add(sock);
      sock.on("error", () => {});
      sock.on("close", () => socks.delete(sock));
      if (++conns === 1) return; // accepted, never answered: no SETTINGS ever
      const up = net.connect(srv.port, "127.0.0.1");
      up.on("error", () => sock.destroy());
      sock.on("error", () => up.destroy());
      sock.pipe(up);
      up.pipe(sock);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    const url = new URL(`http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}/dns-query`);
    const pool = new Http2SessionPool();
    const t0 = Date.now();
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => pool.request(url, Q, 3000)));
    const took = Date.now() - t0;
    const failed = results.filter((x) => x.status === "rejected").length;
    const st = pool.statsSnapshot()[url.origin];
    assert.strictEqual(failed, 0, `a hung handshake must not fail queries: ${results.filter((x) => x.status === "rejected").map((x) => (x as PromiseRejectedResult).reason.message).slice(0, 2).join(" | ")}`);
    assert.ok(took < 1000, `rescued by the hedge, not by the timeout: ${took} ms`);
    assert.strictEqual(conns, 2, `the 20 slow queries share ONE new connection: ${conns} connections`);
    assert.ok(st.openedSlow >= 1, "the new connection was opened for slow queries");
    console.log(`  ok 9: first connection never completes its handshake: 20 queries answered in ${took} ms, ${conns} connections`);
    pool.closeAll();
    for (const s of socks) s.destroy();
    proxy.close();
    await srv.close();
  }

  // 10. a connection that cannot be opened: fast failure, no hammering
  {
    setEnv({ DOH_H2_STATS_SEC: "0" });
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", () => r()));
    const port = (dead.address() as net.AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r())); // nobody listens on it now
    const url = new URL(`http://127.0.0.1:${port}/dns-query`);
    const pool = new Http2SessionPool();
    const t0 = Date.now();
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => pool.request(url, Q, 3000)));
    const took = Date.now() - t0;
    const failed = results.filter((x) => x.status === "rejected");
    const st = pool.statsSnapshot()[url.origin];
    assert.strictEqual(failed.length, 50, "every query fails (nobody listens)");
    assert.ok(took < 2000, `they fail fast, not at the timeout: ${took} ms`);
    assert.ok(st.openFailed <= 10, `the pool did not hammer the dead upstream: ${st.openFailed} connection attempts for 50 queries`);
    assert.ok(/ECONNREFUSED|connect|refused|closed/i.test((failed[0] as PromiseRejectedResult).reason.message), (failed[0] as PromiseRejectedResult).reason.message);
    console.log(`  ok 10: dead upstream: 50 queries failed in ${took} ms with ${st.openFailed} connection attempts (${(failed[0] as PromiseRejectedResult).reason.message.slice(0, 60)})`);
    pool.closeAll();
  }

  // 11. a cold burst costs one connection
  {
    setEnv({ DOH_H2_STATS_SEC: "0" });
    const srv = await startServer({ maxConcurrentStreams: 1000 });
    const pool = new Http2SessionPool();
    const r = await drive(pool, srv.url, 200, 100);
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.strictEqual(r.failed, 0);
    assert.strictEqual(st.sessionsOpened, 1, `one connection for a cold burst of 100: ${st.sessionsOpened}`);
    console.log(`  ok 11: 200 queries (100 at once) on a cold pool: ${st.sessionsOpened} connection, ${st.queued} queued`);
    pool.closeAll();
    await srv.close();
  }

  // 12. summary line
  {
    setEnv({ DOH_H2_STATS_SEC: "0" });
    const srv = await startServer();
    const pool = new Http2SessionPool();
    await drive(pool, srv.url, 50, 5);
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    try { (pool as any).flushStats(); } finally { console.log = orig; }
    assert.strictEqual(lines.length, 1, "one line per upstream");
    const l = lines[0];
    assert.ok(l.startsWith("[Upstream/H2] 127.0.0.1:"), l);
    assert.ok(/50 queries/.test(l) && /ok 50, failed 0/.test(l) && /latency p50\/p95\/p99/.test(l) && /sessions now 1/.test(l) && /for load/.test(l), l);
    assert.ok(!/dns-query|example|private/.test(l), "no path, domain or client address");
    lines.length = 0;
    console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    try { (pool as any).flushStats(); } finally { console.log = orig; }
    assert.strictEqual(lines.length, 0, "a quiet interval writes nothing");
    console.log(`  ok 12: summary line: ${l.slice(0, 150)}...`);
    pool.closeAll();
    await srv.close();
  }

  // 13. the upstream is slow for a moment (a stall that holds more queries than one session may carry)
  {
    setEnv({ DOH_H2_STATS_SEC: "0" });
    const t0 = Date.now();
    const srv = await startServer({
      maxConcurrentStreams: 50,
      delayMs: () => (Date.now() - t0 > 400 && Date.now() - t0 < 1000 ? 400 : 10)
    });
    const pool = new Http2SessionPool();
    let sent = 0, ok = 0, failed = 0;
    const done: Promise<void>[] = [];
    const start = Date.now();
    await new Promise<void>((resolve) => {
      const iv = setInterval(() => {
        const due = Math.min(1500, Math.floor(((Date.now() - start) / 1000) * 500)); // 500 queries per second for 3 s
        while (sent < due) {
          sent++;
          done.push(pool.request(srv.url, Q, 3000).then(() => { ok++; }, () => { failed++; }));
        }
        if (sent >= 1500) { clearInterval(iv); resolve(); }
      }, 5);
    });
    await Promise.all(done);
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.strictEqual(failed, 0, `a slow moment must not fail queries (${failed} of 1500 failed)`);
    console.log(`  ok 13: 500 queries/s with a 600 ms upstream stall: ${ok} ok, ${failed} failed, ${st.sessionsOpened} sessions opened, ${st.closedSurplus} closed, ${st.hedges} hedged`);
    pool.closeAll();
    await srv.close();
  }

  // 14. DOH_H2_OPEN_PCT: the next connection opens at the configured share of the announced limit
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "5000", DOH_H2_OPEN_PCT: "50" });
    const srv = await startServer({ maxConcurrentStreams: 20, delayMs: () => 400 });
    const pool = new Http2SessionPool();
    const hold: Promise<unknown>[] = [pool.request(srv.url, Q, 3000)]; // opens the first session
    await sleep(100);
    for (let i = 0; i < 8; i++) hold.push(pool.request(srv.url, Q, 3000));
    await sleep(100);
    assert.strictEqual(pool.sessionCount(srv.url.origin), 1, "9 of 20 running (45%): below 50%, one session");
    hold.push(pool.request(srv.url, Q, 3000));
    await sleep(100);
    assert.strictEqual(pool.sessionCount(srv.url.origin), 2, "10 of 20 running (50%): the second session is opened");
    await Promise.all(hold);
    console.log("  ok 14: DOH_H2_OPEN_PCT=50 opens the second connection at 10 of 20 running, not at 9");
    pool.closeAll();
    await srv.close();
  }

  // 15. no announced limit: 100 streams per connection
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "5000" });
    const srv = await startServer({ delayMs: () => 150 });
    const pool = new Http2SessionPool();
    const r = await drive(pool, srv.url, 250, 250);
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.strictEqual(r.failed, 0, `nothing fails: ${JSON.stringify([...r.errors])}`);
    assert.ok(srv.stats().maxPerSession <= 100, `at most 100 streams on one connection: ${srv.stats().maxPerSession}`);
    assert.ok(st.sessionsOpened >= 3, `250 at once need several connections: ${st.sessionsOpened}`);
    console.log(`  ok 15: no announced limit: at most ${srv.stats().maxPerSession} streams on one connection, ${st.sessionsOpened} connections for 250 at once`);
    pool.closeAll();
    await srv.close();
  }

  // 16. the resend goes to another connection
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "5000" });
    // connection 1 refuses every stream; connection 2 answers
    const srv = await startServer({
      intercept: (stream, _n, sessionId) => {
        stream.once("data", () => {
          if (sessionId === 1) {
            stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
            return;
          }
          stream.respond({ ":status": 200, "content-type": "application/dns-message" });
          stream.end(Buffer.alloc(12));
        });
        return true;
      }
    });
    const pool = new Http2SessionPool();
    const res = await pool.request(srv.url, Q, 3000);
    assert.strictEqual(res.status, 200, "the resend was answered");
    const st = pool.statsSnapshot()[srv.url.origin];
    assert.strictEqual(st.retried, 1, "sent again once");
    assert.strictEqual(srv.stats().sessions, 2, "on a second connection, not the one that refused");
    console.log("  ok 16: refused query: sent again on another connection (2 connections), answered");
    pool.closeAll();
    await srv.close();
  }

  // 17. a connection without SETTINGS is dropped after 5 s on its own
  {
    setEnv({ DOH_H2_STATS_SEC: "0", DOH_H2_HEDGE_MS: "5000", DOH_H2_OPEN_PCT: "50" });
    const h2 = http2.createServer({ settings: { maxConcurrentStreams: 4 } });
    h2.on("stream", (s) => { s.on("error", () => {}); setTimeout(() => { try { s.respond({ ":status": 200 }); s.end(Buffer.alloc(12)); } catch { } }, 20); });
    let conns = 0;
    const holes: net.Socket[] = [];
    const front = net.createServer((sock) => {
      sock.on("error", () => {});
      if (++conns === 1) h2.emit("connection", sock);
      else holes.push(sock); // later connections accept TCP and say nothing
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", () => r()));
    const url = new URL(`http://127.0.0.1:${(front.address() as net.AddressInfo).port}/dns-query`);
    const pool = new Http2SessionPool();
    const hold = Array.from({ length: 3 }, () => pool.request(url, Q, 3000)); // 3 of 4 running: the second connection opens (the black hole)
    await Promise.all(hold);
    await sleep(100);
    assert.strictEqual(pool.sessionCount(url.origin), 2, "the silent connection is still in the pool before 5 s");
    await sleep(5100);
    assert.strictEqual(pool.sessionCount(url.origin), 1, "dropped after 5 s with no query timing out");
    const st = pool.statsSnapshot()[url.origin];
    assert.strictEqual(st.openFailed, 1, "counted as failed to open");
    console.log("  ok 17: connection without SETTINGS dropped after 5 s, no query had to time out");
    pool.closeAll();
    for (const h of holes) h.destroy();
    front.close();
    h2.close();
  }

  setEnv({});
  console.log(">>> [TEST] http2 pool load OK");
}

main().then(() => process.exit(0)).catch((e) => { console.error(">>> [TEST ERROR]", e); process.exit(1); });
