/**
 * @file test_read_pool_priority.ts
 * @description Read pool queue: priority order, aging (low priority is delayed, never starved), dropping queued
 * jobs when the caller aborts, replacing the worker of a long cancelled query, and ref-counted cancellation of
 * a shared analytics computation.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { initServerfullDb } from '../src/serverfull/db';
import { NodeD1ReadPool } from '../src/serverfull/readPool';
import { READ_PRIORITY, withReadContext } from '../src/utils/readContext';
import { memoAnalytics } from '../src/utils/analyticsMemo';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const HEAVY = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < ?) SELECT COUNT(*) AS n FROM c';
const rootDir = path.resolve(__dirname, '..');

async function main() {
  process.env.SQLITE_READ_WORKERS = '1';
  process.env.SQLITE_READ_TIMEOUT_MS = '20000';
  process.env.SQLITE_READ_AGING_MS = '3000';
  process.env.SQLITE_READ_CANCEL_KILL_MS = '150';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readpool-prio-'));
  const dbPath = path.join(dir, 't.sqlite');
  const db = initServerfullDb(dbPath, rootDir);
  const pool = new NodeD1ReadPool(db as any, dbPath);
  assert.strictEqual(pool.start(), true);
  const rdb = pool.asD1();
  const q = (n: number) => rdb.prepare(HEAVY).bind(n).first<number>('n');
  await q(10); // worker ready

  // calibrate: rows per ms
  const c0 = Date.now();
  await q(2_000_000);
  const perMs = 2_000_000 / Math.max(1, Date.now() - c0);
  const rowsFor = (ms: number) => Math.floor(perMs * ms);

  // 1) priority order behind a busy worker
  {
    const order: string[] = [];
    const blocker = q(rowsFor(700));
    await sleep(30);
    const submit = (name: string, prio: number) =>
      withReadContext({ priority: prio }, () => q(10)).then(() => void order.push(name));
    const all = [
      submit('export', READ_PRIORITY.export),
      submit('analyticsLong', READ_PRIORITY.analyticsLong),
      submit('analyticsShort', READ_PRIORITY.analyticsShort),
      submit('logs', READ_PRIORITY.logs),
      submit('live', READ_PRIORITY.live)
    ];
    await Promise.all([blocker, ...all]);
    assert.deepStrictEqual(order, ['live', 'logs', 'analyticsShort', 'analyticsLong', 'export']);
    console.log('  ok: queued jobs run by priority, not arrival order');
  }

  // 2) aging: an old export is not overtaken forever by newer, more urgent jobs
  {
    process.env.SQLITE_READ_AGING_MS = '150';
    const p2 = new NodeD1ReadPool(db as any, dbPath);
    assert.strictEqual(p2.start(), true);
    const r2 = p2.asD1();
    await r2.prepare(HEAVY).bind(10).first();
    const order: string[] = [];
    const blocker = r2.prepare(HEAVY).bind(rowsFor(900)).first();
    await sleep(30);
    const exp = withReadContext({ priority: READ_PRIORITY.export }, () => r2.prepare(HEAVY).bind(10).first()).then(() => void order.push('export'));
    await sleep(700); // export has now waited 700 ms; export score = t0 + 4*150
    const logs = withReadContext({ priority: READ_PRIORITY.logs }, () => r2.prepare(HEAVY).bind(10).first()).then(() => void order.push('logs'));
    await Promise.all([blocker, exp, logs]);
    assert.deepStrictEqual(order, ['export', 'logs'], 'aged export goes before a fresh logs query');
    await p2.stop();
    console.log('  ok: aging prevents starvation');
  }

  // 3) abort while queued: the job never reaches a worker
  {
    const blocker = q(rowsFor(500));
    await sleep(30);
    const ac = new AbortController();
    let ran = false;
    const queued = withReadContext({ signal: ac.signal }, () => q(10)).then(() => void (ran = true));
    await sleep(20);
    ac.abort();
    await assert.rejects(queued, (e: Error) => e.name === 'AbortError');
    await blocker;
    assert.strictEqual(ran, false);
    assert.strictEqual(await q(7), 7, 'pool still healthy');
    // already-aborted signal is rejected without queueing
    await assert.rejects(withReadContext({ signal: AbortSignal.abort() }, () => q(1)), (e: Error) => e.name === 'AbortError');
    console.log('  ok: aborting a queued query drops it');
  }

  // 4) abort a long running query: rejected at once, worker replaced, next query served
  {
    const ac = new AbortController();
    const t0 = Date.now();
    const long = withReadContext({ signal: ac.signal }, () => q(rowsFor(4_000)));
    await sleep(60);
    ac.abort(); // 60 ms in, kill threshold 150 ms -> killed ~90 ms later
    await assert.rejects(long, (e: Error) => e.name === 'AbortError');
    assert.ok(Date.now() - t0 < 2000, 'cancelled long query returns quickly');
    assert.strictEqual(await q(5), 5, 'a fresh worker answers');
    console.log('  ok: aborting a long query replaces its worker');
  }

  // 5) abort of a short running query: let it finish (no respawn), answer discarded
  {
    const ac = new AbortController();
    const short = withReadContext({ signal: ac.signal }, () => q(rowsFor(80)));
    await sleep(20);
    ac.abort();
    await assert.rejects(short, (e: Error) => e.name === 'AbortError');
    assert.strictEqual(await q(3), 3);
    console.log('  ok: aborting a short running query is cheap');
  }

  // 6) shared computation: cancelled only when the last waiter leaves
  {
    const a = new AbortController();
    const b = new AbortController();
    let seen: AbortSignal | null = null;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const compute = async (sig: AbortSignal) => {
      seen = sig;
      await gate;
      return 42;
    };
    const k = 'analytics:p:memo-cancel:1';
    const pa = memoAnalytics(k, 1000, compute, false, a.signal);
    const pb = memoAnalytics(k, 1000, compute, false, b.signal);
    await sleep(10);
    a.abort();
    await assert.rejects(pa, (e: Error) => e.name === 'AbortError');
    assert.strictEqual(seen!.aborted, false, 'one waiter left: computation keeps running');
    release();
    assert.strictEqual((await pb).value, 42);
    assert.strictEqual((await memoAnalytics(k, 1000, compute)).status, 'HIT', 'answer kept for later');

    const c = new AbortController();
    let seen2: AbortSignal | null = null;
    const pc = memoAnalytics('analytics:p:memo-cancel:2', 1000, async (s) => ((seen2 = s), new Promise<number>(() => {})), false, c.signal);
    await sleep(10);
    c.abort();
    await assert.rejects(pc, (e: Error) => e.name === 'AbortError');
    assert.strictEqual(seen2!.aborted, true, 'last waiter gone: computation is cancelled');
    console.log('  ok: shared computation cancelled only when every waiter is gone');
  }

  // 7) a killed query really stops: its process is gone at once, nothing keeps burning CPU, no "busy" state
  {
    await pool.stop();
    const p3 = new NodeD1ReadPool(db as any, dbPath);
    assert.strictEqual(p3.start(), true);
    const r3 = p3.asD1();
    const q3 = (n: number) => r3.prepare(HEAVY).bind(n).first<number>('n');
    const children = () =>
      execSync(`ps -o pid=,args= --ppid ${process.pid}`, { encoding: 'utf8' })
        .split('\n')
        .filter((x) => x.includes('readWorker.mjs'))
        .map((x) => x.trim().split(/\s+/)[0]);
    assert.strictEqual(await q3(5), 5);
    assert.strictEqual(await q3(5), 5);
    const before = children();
    const ac = new AbortController();
    const long = withReadContext({ signal: ac.signal }, () => q3(rowsFor(30_000))); // would run for ~30 s
    await sleep(40);
    ac.abort();
    await assert.rejects(long, (e: Error) => e.name === 'AbortError');
    const t0 = Date.now();
    assert.strictEqual(await q3(9), 9, 'replacement answers at once, never "busy"');
    assert.ok(Date.now() - t0 < 3000, 'replacement is not queued behind the killed query');
    await sleep(300);
    const after = children();
    assert.strictEqual(after.length, before.length, `no leftover processes (before ${before}, after ${after})`);
    assert.ok(before.some((pid) => !after.includes(pid)), 'the process that ran the killed query is gone');
    console.log('  ok: a killed query stops for real and the pool recovers immediately');
    await p3.stop();
    assert.strictEqual(children().length, 0, 'stop() leaves no child process');
  }

  await pool.stop();
  (db as any).stopBackgroundCheckpoint?.();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('test_read_pool_priority: OK');
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
