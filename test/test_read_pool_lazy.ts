import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { NodeD1ReadPool } from '../src/serverfull/readPool';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const children = () => {
  try {
    const out = execSync(`ps -o args= --ppid ${process.pid}`).toString();
    return out.split('\n').filter((l) => l.includes('readWorker.mjs')).length;
  } catch {
    return 0;
  }
};
const HEAVY = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < ?) SELECT COUNT(*) AS n FROM c';

async function main() {
  process.env.SQLITE_READ_WORKERS = '2';
  process.env.SQLITE_READ_IDLE_MS = '600';
  process.env.SQLITE_READ_TIMEOUT_MS = '1000';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readpool-lazy-'));
  const dbPath = path.join(dir, 't.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t(v) VALUES (\'a\');');

  const pool = new NodeD1ReadPool({} as any, dbPath);
  assert.strictEqual(pool.start(), true);
  const rdb = pool.asD1();

  // 1) nothing is forked at start
  assert.strictEqual(children(), 0, 'no child before the first query');

  // 2) the first query forks exactly one child and gets its answer
  assert.strictEqual(await rdb.prepare('SELECT COUNT(*) AS n FROM t').first<number>('n'), 1);
  assert.strictEqual(children(), 1, 'one child after one sequential query');

  // 3) idle reap: the child goes away by itself
  await sleep(1500);
  assert.strictEqual(children(), 0, 'child reaped after idle');

  // 4) works again after reaping; two concurrent heavy queries wake two children
  const [a, b] = await Promise.all([
    rdb.prepare(HEAVY).bind(2_000_000).first<number>('n'),
    rdb.prepare(HEAVY).bind(2_000_000).first<number>('n')
  ]);
  assert.strictEqual(a, 2_000_000);
  assert.strictEqual(b, 2_000_000);
  assert.strictEqual(children(), 2, 'two children for two concurrent queries');
  await sleep(1500);
  assert.strictEqual(children(), 0, 'both reaped');

  // 5) timeout kills the child, no eager replacement, pool still serves later queries
  await assert.rejects(rdb.prepare(HEAVY).bind(2_000_000_000).first(), /exceeded|cancelled/i);
  await sleep(300);
  assert.strictEqual(children(), 0, 'no replacement spawned after a kill when nothing waits');
  assert.strictEqual(await rdb.prepare('SELECT v FROM t WHERE id = 1').first<string>('v'), 'a');

  // 6) stop() leaves no child behind, even right after use
  await pool.stop();
  await sleep(300);
  assert.strictEqual(children(), 0, 'no child after stop');

  // 7) SQLITE_READ_IDLE_MS=0 keeps the old eager behaviour
  process.env.SQLITE_READ_IDLE_MS = '0';
  const eager = new NodeD1ReadPool({} as any, dbPath);
  eager.start();
  await sleep(500);
  assert.strictEqual(children(), 2, 'eager mode forks all children at start');
  await eager.stop();
  await sleep(300);
  assert.strictEqual(children(), 0);

  raw.close();
  console.log('lazy read pool: all assertions passed');
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
