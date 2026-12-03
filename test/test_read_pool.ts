import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { initServerfullDb } from '../src/serverfull/db';
import { NodeD1ReadPool, isReadOnlySql } from '../src/serverfull/readPool';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const rootDir = path.resolve(__dirname, '..');
const HEAVY = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < ?) SELECT COUNT(*) AS n FROM c';

async function main() {
  process.env.SQLITE_READ_WORKERS = '2';
  process.env.SQLITE_READ_TIMEOUT_MS = '2500';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readpool-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const db = initServerfullDb(dbPath, rootDir, { autoVacuum: 'INCREMENTAL' });
  db.startBackgroundCheckpoint(200);
  db.rawDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, b BLOB)');

  // routing helper
  assert.ok(isReadOnlySql('  SELECT 1'));
  assert.ok(isReadOnlySql('/* c */ WITH x AS (SELECT 1) SELECT * FROM x'));
  assert.ok(!isReadOnlySql('INSERT INTO t VALUES (1)'));
  assert.ok(!isReadOnlySql('PRAGMA wal_checkpoint'));

  const pool = new NodeD1ReadPool(db as any, dbPath);
  assert.strictEqual(pool.start(), true);
  const rdb = pool.asD1();

  // 1) reads see committed writes; writes through the facade land on the main connection
  await rdb.prepare('INSERT INTO t (v, b) VALUES (?, ?)').bind('hello', new Uint8Array([1, 2, 3])).run();
  await rdb.batch([rdb.prepare('INSERT INTO t (v) VALUES (?)').bind('a'), rdb.prepare('INSERT INTO t (v) VALUES (?)').bind('b')]);
  const { results } = await rdb.prepare('SELECT id, v, b FROM t ORDER BY id').all<any>();
  assert.strictEqual(results.length, 3);
  assert.strictEqual(results[0].v, 'hello');
  assert.ok(results[0].b instanceof ArrayBuffer && new Uint8Array(results[0].b).join() === '1,2,3', 'BLOB must come back as ArrayBuffer like D1');
  assert.strictEqual(await rdb.prepare('SELECT COUNT(*) AS n FROM t').first<number>('n'), 3);
  assert.strictEqual(await rdb.prepare('SELECT v FROM t WHERE id = ?').bind(999).first(), null);
  const raw = await rdb.prepare('SELECT id, v FROM t ORDER BY id LIMIT 1').raw<any>({ columnNames: true });
  assert.deepStrictEqual(raw[0], ['id', 'v']);

  // 2) the worker connection cannot write, whatever the routing says
  await assert.rejects(pool.run('INSERT INTO t (v) VALUES (?)', ['x'], 'all'), /readonly|read-only|query_only|attempt to write/i);

  // 3) a heavy query does not stall the event loop; the same query on the main connection does
  let maxGap = 0;
  let last = Date.now();
  const tick = setInterval(() => {
    const now = Date.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
  }, 10);
  const t0 = Date.now();
  const [r1, r2] = await Promise.all([
    rdb.prepare(HEAVY).bind(3_000_000).first<number>('n'),
    rdb.prepare(HEAVY).bind(3_000_000).first<number>('n')
  ]);
  const workerMs = Date.now() - t0;
  assert.strictEqual(r1, 3_000_000);
  assert.strictEqual(r2, 3_000_000);
  const gapWorker = maxGap;
  assert.ok(workerMs > 100, `query should be heavy enough to matter (took ${workerMs} ms)`);
  assert.ok(gapWorker < Math.max(120, workerMs / 3), `event loop stalled ${gapWorker} ms while workers ran a ${workerMs} ms query`);

  maxGap = 0;
  last = Date.now();
  await sleep(15);
  db.rawDb.prepare(HEAVY).get(3_000_000);
  await sleep(30);
  assert.ok(maxGap > gapWorker, `main-thread control should stall longer (${maxGap} vs ${gapWorker})`);
  clearInterval(tick);

  // 4) timeout: the slow query is cancelled, the pool keeps working after the worker is replaced
  // The slow query is sized to run ~2x the timeout from this machine's own speed. On timeout its process is killed.
  const cal0 = Date.now();
  await rdb.prepare(HEAVY).bind(2_000_000).first();
  const rowsPerMs = 2_000_000 / Math.max(1, Date.now() - cal0);
  await assert.rejects(rdb.prepare(HEAVY).bind(Math.floor(rowsPerMs * 5000)).first(), /exceeded|cancelled/i);
  await sleep(300);
  assert.strictEqual(await rdb.prepare('SELECT COUNT(*) AS n FROM t').first<number>('n'), 3);

  // 5) a second worker keeps answering while the first is busy
  const slow = rdb.prepare(HEAVY).bind(3_000_000).first<number>('n');
  const quickStart = Date.now();
  assert.strictEqual(await rdb.prepare('SELECT 1 AS n').first<number>('n'), 1);
  assert.ok(Date.now() - quickStart < 1000, 'a short query must not wait behind a long one');
  await slow;

  // 6) clean stop, then everything falls back to the main connection
  await pool.stop();
  assert.strictEqual(await rdb.prepare('SELECT COUNT(*) AS n FROM t').first<number>('n'), 3);
  await db.stopBackgroundCheckpoint();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('test_read_pool: OK');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
