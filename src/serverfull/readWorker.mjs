/**
 * @file readWorker.mjs
 * @description Child process that answers read-only SQL (Query Logs, Analytics, live-tail probes) for the
 * serverfull process.
 *
 * Why it exists: node:sqlite is synchronous, so a 30-day GROUP BY on the main connection stops the event loop
 * (and with it every DNS socket) for as long as the query runs. Here the query runs on its own connection in
 * this process. SQLite WAL lets readers run in parallel with the writer on the main connection: they never block
 * it and are never blocked by it, and each statement sees one consistent committed snapshot.
 *
 * Safety: the connection is opened read-only AND with query_only = ON, so even a wrong routing decision on the
 * main thread cannot write anything. Plain .mjs on purpose: it is bundled separately to dist/readWorker.mjs.
 */
import { DatabaseSync } from 'node:sqlite';

// Child process (not a thread): a statement that runs too long can be stopped for real with SIGKILL, which a
// worker thread cannot offer because node:sqlite has no interrupt API.
const { dbPath, cacheKb = 8192, mmapBytes = 67108864 } = JSON.parse(process.argv[2] || '{}');
if (!process.send) {
  console.error('readWorker.mjs must be started with child_process.fork()');
  process.exit(1);
}
// The parent is gone (crash, kill -9): nothing is left to answer, so do not linger.
process.on('disconnect', () => process.exit(0));

let db;
try {
  db = new DatabaseSync(dbPath, { readOnly: true });
} catch {
  // Runtimes without the readOnly option: query_only below gives the same guarantee.
  db = new DatabaseSync(dbPath);
}
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA query_only = ON;');
db.exec(`PRAGMA cache_size = -${Math.max(1024, Number(cacheKb) || 8192)};`);
db.exec(`PRAGMA mmap_size = ${Math.max(0, Number(mmapBytes) || 0)};`);

/** Small LRU of prepared statements: the dashboard repeats the same few SQL texts all day. */
const STMT_LIMIT = 64;
const stmts = new Map();
function prepared(sql) {
  let st = stmts.get(sql);
  if (st) {
    stmts.delete(sql);
    stmts.set(sql, st);
    return st;
  }
  st = db.prepare(sql);
  stmts.set(sql, st);
  if (stmts.size > STMT_LIMIT) {
    const oldest = stmts.keys().next().value;
    stmts.delete(oldest);
  }
  return st;
}

process.on('message', (msg) => {
  if (!msg) return;
  if (msg.type === 'stop') {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  }
  if (msg.type !== 'query') return;
  const { id, mode, sql, params } = msg;
  try {
    const st = prepared(sql);
    const rows = mode === 'get' ? st.get(...params) : st.all(...params);
    process.send({ type: 'result', id, ok: true, rows: rows ?? null });
  } catch (err) {
    stmts.delete(sql);
    process.send({
      type: 'result',
      id,
      ok: false,
      error: { message: err && err.message ? err.message : String(err), code: err && err.code ? String(err.code) : undefined }
    });
  }
});

process.send({ type: 'ready' });
