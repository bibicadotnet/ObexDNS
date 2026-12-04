/**
 * @file readPool.ts
 * @description D1Database facade that runs read-only SELECTs on a small pool of child processes, each with its
 * own read-only SQLite connection (see readWorker.mjs), and sends everything else to the main connection.
 *
 * Why: node:sqlite is synchronous. A heavy analytics query on the main connection blocks the event loop, so
 * DNS resolution stalls for as long as it runs. In WAL mode a reader never blocks the writer, so the heavy
 * queries go to child processes and the event loop only awaits a message. Processes, not threads, because a
 * running SQLite statement can only be stopped for real by killing its process (node:sqlite has no interrupt).
 *
 * Guarantees:
 *  - SELECT / WITH go to a worker; INSERT / UPDATE / DELETE / DDL / PRAGMA, batch() and exec() go to the main
 *    connection, so the facade is a drop-in `D1Database` for code that mixes reads and writes.
 *  - One query per worker at a time, shared queue: a slow query never queues behind or blocks another
 *    worker's query, and a timeout only kills the worker that ran the slow one (it is respawned).
 *  - Priorities (see READ_PRIORITY, set per request with withReadContext): a smaller number is served first,
 *    but waiting ages a job (SQLITE_READ_AGING_MS per level), so an export is delayed, never starved.
 *  - Cancellation: when the caller's AbortSignal fires, a queued job is dropped at once. A running job is answered
 *    with an error immediately; its child is SIGKILLed (and replaced) if the query has already run longer than
 *    SQLITE_READ_CANCEL_KILL_MS (a short query is cheaper to let finish). The kill frees the CPU and the read
 *    snapshot at once. Timeouts kill the same way.
 *  - DNS first: each child runs at a lower CPU priority (SQLITE_READ_NICE), so under load the kernel serves the
 *    DNS process before any report.
 *  - Bounded: at most SQLITE_READ_QUEUE_MAX waiting queries (default 256); beyond that a query is rejected
 *    instead of piling up memory.
 *  - Lazy: children exist only while reports are being used (SQLITE_READ_IDLE_MS); the first query after an idle
 *    period pays one process start (tens of ms), later ones reuse the warm child.
 *  - Falls back to the main connection when workers cannot start (missing file, crashes in a loop), exactly
 *    the behaviour before this existed.
 *
 * Environment:
 *   SQLITE_READ_WORKERS      number of read child processes (default 2; 0 disables the pool)
 *   SQLITE_READ_TIMEOUT_MS   per-query limit, default 20000 (min 1000)
 *   SQLITE_READ_QUEUE_MAX    waiting queries, default 256
 *   SQLITE_READ_CACHE_KB     page cache per worker, default 8192
 *   SQLITE_READ_AGING_MS     queue time that offsets one priority level, default 3000
 *   SQLITE_READ_CANCEL_KILL_MS  a cancelled query running longer than this is killed, default 1000
 *   SQLITE_READ_NICE         nice value of the children, 0-19 (default 15; higher = yields CPU to DNS)
 *   SQLITE_READ_IDLE_MS      lazy spawn + idle reap: a child is forked on the first query that needs it and is
 *                            stopped after this many ms without work, so an unused pool holds no RAM
 *                            (default 60000; 0 = old behaviour: all children forked at start and kept forever)
 */
import fs from 'node:fs';
import os from 'node:os';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import type { D1Database, D1PreparedStatement, D1Result, D1ExecResult, D1DatabaseSession } from '@cloudflare/workers-types';
import { fromSqliteRow, fromSqliteValue, toSqliteParam } from './db';
import { READ_PRIORITY, abortError, readContext } from '../utils/readContext';

export { READ_PRIORITY, withReadContext } from '../utils/readContext';

type Mode = 'all' | 'get';

interface Job {
  sql: string;
  params: unknown[];
  mode: Mode;
  priority: number;
  enqueuedAt: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (rows: any) => void;
  reject: (err: Error) => void;
}

interface Slot {
  worker: ChildProcess | null;
  ready: boolean;
  job: { id: number; job: Job; startedAt: number; timer: ReturnType<typeof setTimeout>; killTimer?: ReturnType<typeof setTimeout> } | null;
  failures: number;
  gaveUp: boolean;
  /** Lazy mode: no child on purpose; pump() forks one when a queued job needs it. */
  dormant: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const BUSY_MESSAGE = 'Database is busy with other reports; try again in a moment';

function envInt(name: string, def: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : def;
}

/** Only plain reads may leave the main connection. Leading whitespace and comments are skipped. */
export function isReadOnlySql(sql: string): boolean {
  const s = sql.replace(/^(?:\s+|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '');
  return /^(?:select|with)\b/i.test(s);
}

export class NodeD1ReadPool {
  private slots: Slot[] = [];
  private queue: Job[] = [];
  private nextId = 1;
  private stopped = false;
  private warnedFallback = false;
  private readonly workerUrl: URL;
  private readonly timeoutMs: number;
  private readonly queueMax: number;
  private readonly size: number;
  private readonly agingMs: number;
  private readonly cancelKillMs: number;
  private readonly nice: number;
  private readonly idleMs: number;

  constructor(
    private readonly main: D1Database,
    private readonly dbPath: string
  ) {
    this.workerUrl = new URL('./readWorker.mjs', import.meta.url);
    this.size = envInt('SQLITE_READ_WORKERS', 2, 0);
    this.timeoutMs = envInt('SQLITE_READ_TIMEOUT_MS', 20_000, 1000);
    this.queueMax = envInt('SQLITE_READ_QUEUE_MAX', 256, 1);
    this.agingMs = envInt('SQLITE_READ_AGING_MS', 3000, 0);
    this.cancelKillMs = envInt('SQLITE_READ_CANCEL_KILL_MS', 1000, 0);
    this.nice = Math.min(19, envInt('SQLITE_READ_NICE', 15, 0));
    this.idleMs = envInt('SQLITE_READ_IDLE_MS', 60_000, 0);
  }

  private get lazy(): boolean {
    return this.idleMs > 0;
  }

  /** Starts the workers. Returns false (and everything keeps running on the main connection) when it cannot. */
  start(): boolean {
    if (this.slots.length > 0) return true;
    if (this.size === 0) {
      console.log('[SQLite D1] Read workers disabled (SQLITE_READ_WORKERS=0); analytics run on the main connection.');
      return false;
    }
    try {
      if (!fs.existsSync(fileURLToPath(this.workerUrl))) {
        console.warn('[SQLite D1] readWorker.mjs not found next to the server bundle; analytics stay on the main connection.');
        return false;
      }
    } catch (err) {
      console.warn('[SQLite D1] Cannot locate the read worker; analytics stay on the main connection:', err);
      return false;
    }
    for (let i = 0; i < this.size; i++) {
      const slot: Slot = { worker: null, ready: false, job: null, failures: 0, gaveUp: false, dormant: this.lazy };
      this.slots.push(slot);
      if (!this.lazy) this.spawn(slot);
    }
    if (this.lazy) {
      console.log(
        `[SQLite D1] Up to ${this.size} read-only worker process(es) for Query Logs / Analytics, started on demand and stopped after ${this.idleMs} ms idle.`
      );
    } else {
      console.log(`[SQLite D1] ${this.size} read-only worker process(es) started for Query Logs / Analytics.`);
    }
    return true;
  }

  private clearIdle(slot: Slot): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = undefined;
    }
  }

  /** Lazy mode: a child that stays idle is stopped, so the pool gives its RAM back. */
  private armIdle(slot: Slot): void {
    this.clearIdle(slot);
    if (!this.lazy || this.stopped || !slot.worker || slot.job) return;
    slot.idleTimer = setTimeout(() => this.reap(slot), this.idleMs);
    slot.idleTimer.unref?.();
  }

  private reap(slot: Slot): void {
    slot.idleTimer = undefined;
    const worker = slot.worker;
    if (!worker || slot.job || !slot.ready || this.queue.length > 0 || this.stopped) return;
    // Detach first: the 'exit' handler sees slot.worker !== worker and does not count it as a failure.
    slot.worker = null;
    slot.ready = false;
    slot.dormant = true;
    const killer = setTimeout(() => {
      try {
        worker.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, 2000);
    killer.unref?.();
    worker.once('exit', () => clearTimeout(killer));
    try {
      worker.send({ type: 'stop' }); // the child closes its connection and exits
    } catch {
      try {
        worker.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }

  /** Lazy mode: wakes as many dormant slots as there are queued jobs that no idle or starting child can take. */
  private wake(): void {
    if (!this.lazy) return;
    let pending = this.queue.length;
    for (const s of this.slots) if (!s.gaveUp && !s.dormant && !s.job) pending--;
    for (const s of this.slots) {
      if (pending <= 0) return;
      if (s.dormant && !s.gaveUp) {
        s.dormant = false;
        this.spawn(s);
        pending--;
      }
    }
  }

  /** An idle child must not keep the process alive; a query in flight must (the answer is awaited). */
  private hold(worker: ChildProcess, busy: boolean): void {
    try {
      if (busy) {
        worker.ref();
        (worker as any).channel?.ref?.();
      } else {
        worker.unref();
        (worker as any).channel?.unref?.();
      }
    } catch {
      /* not supported by this runtime: the server's own sockets keep it alive */
    }
  }

  private spawn(slot: Slot): void {
    if (this.stopped) return;
    slot.dormant = false;
    let worker: ChildProcess;
    try {
      worker = fork(
        fileURLToPath(this.workerUrl),
        [
          JSON.stringify({
            dbPath: this.dbPath,
            cacheKb: envInt('SQLITE_READ_CACHE_KB', 8192, 1024),
            mmapBytes: envInt('SQLITE_MMAP_SIZE_BYTES', 67108864, 0)
          })
        ],
        // 'advanced' (structured clone) keeps BLOBs (Uint8Array) and BigInt intact, which JSON would not.
        { serialization: 'advanced', execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }
      );
    } catch (err) {
      this.onSlotFailure(slot, err);
      return;
    }
    slot.worker = worker;
    slot.ready = false;
    this.hold(worker, true); // until it reports ready
    try {
      if (worker.pid && this.nice > 0) os.setPriority(worker.pid, this.nice);
    } catch {
      /* not allowed or not supported: the child just keeps the default priority */
    }

    worker.on('message', (msg: any) => {
      if (slot.worker !== worker) return;
      if (msg?.type === 'ready') {
        slot.ready = true;
        slot.failures = 0;
        this.hold(worker, false);
        this.armIdle(slot);
        this.pump();
        return;
      }
      if (msg?.type !== 'result' || !slot.job || slot.job.id !== msg.id) return;
      const { job, timer, killTimer } = slot.job;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      slot.job = null;
      this.hold(worker, false);
      this.armIdle(slot);
      this.detach(job);
      if (job.signal?.aborted) {
        job.reject(abortError());
      } else if (msg.ok) {
        job.resolve(msg.rows);
      } else {
        const e = new Error(msg.error?.message || 'Read query failed') as Error & { code?: string };
        if (msg.error?.code) e.code = msg.error.code;
        job.reject(e);
      }
      this.pump();
    });
    const lost = (err?: unknown): void => {
      if (slot.worker !== worker) return;
      this.clearIdle(slot);
      slot.worker = null;
      if (worker.exitCode === null && !worker.killed) worker.kill('SIGKILL');
      slot.ready = false;
      if (slot.job) {
        clearTimeout(slot.job.timer);
        if (slot.job.killTimer) clearTimeout(slot.job.killTimer);
        this.detach(slot.job.job);
        slot.job.job.reject(new Error('Read worker stopped while running the query'));
        slot.job = null;
      }
      if (!this.stopped) this.onSlotFailure(slot, err);
    };
    worker.on('error', (err) => lost(err));
    worker.on('exit', () => lost());
    worker.on('disconnect', () => lost());
  }

  private onSlotFailure(slot: Slot, err?: unknown): void {
    slot.failures++;
    if (slot.failures >= 5) {
      slot.gaveUp = true;
      console.warn('[SQLite D1] A read worker keeps failing; it is no longer restarted.', err ?? '');
      this.pump();
      return;
    }
    const delay = Math.min(10_000, 250 * 2 ** slot.failures);
    const t = setTimeout(() => this.spawn(slot), delay);
    t.unref?.();
  }

  private get usable(): boolean {
    return !this.stopped && this.slots.some((s) => !s.gaveUp);
  }

  /** Hands queued jobs to idle, ready workers. */
  private pump(): void {
    if (!this.usable) {
      // No worker will ever come back: run what is waiting on the main connection instead of hanging.
      const waiting = this.queue.splice(0);
      for (const job of waiting) void this.runOnMain(job);
      return;
    }
    this.wake();
    for (const slot of this.slots) {
      if (this.queue.length === 0) return;
      if (!slot.ready || slot.job || !slot.worker) continue;
      this.clearIdle(slot);
      const job = this.takeNext();
      const id = this.nextId++;
      const timer = setTimeout(() => this.onTimeout(slot, id), this.timeoutMs);
      slot.job = { id, job, startedAt: Date.now(), timer };
      this.hold(slot.worker, true);
      try {
        slot.worker.send({ type: 'query', id, mode: job.mode, sql: job.sql, params: job.params });
      } catch (err) {
        clearTimeout(timer);
        slot.job = null;
        this.armIdle(slot);
        this.detach(job);
        job.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  /** Lowest score first: queued time offsets the priority level, so low priorities are delayed, not starved. */
  private takeNext(): Job {
    let best = 0;
    let bestScore = Infinity;
    for (let i = 0; i < this.queue.length; i++) {
      const j = this.queue[i];
      const score = j.enqueuedAt + j.priority * this.agingMs;
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    }
    return this.queue.splice(best, 1)[0];
  }

  private detach(job: Job): void {
    if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
    job.onAbort = undefined;
  }

  private onJobAbort(job: Job): void {
    const queued = this.queue.indexOf(job);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      this.detach(job);
      job.reject(abortError());
      return;
    }
    const slot = this.slots.find((s) => s.job?.job === job);
    if (!slot?.job) return;
    // The answer is no longer wanted. The result is dropped when it arrives; a query that has already been
    // running a while is stopped by killing its child, so it stops using CPU and a read snapshot.
    const running = slot.job;
    const remaining = Math.max(0, this.cancelKillMs - (Date.now() - running.startedAt));
    const id = running.id;
    const kill = () => {
      if (slot.job?.id === id) this.killSlot(slot, abortError());
    };
    if (remaining === 0) kill();
    else {
      running.killTimer = setTimeout(kill, remaining);
      running.killTimer.unref?.();
    }
  }

  private onTimeout(slot: Slot, id: number): void {
    if (!slot.job || slot.job.id !== id) return;
    this.killSlot(slot, new Error(`Query exceeded ${this.timeoutMs} ms and was cancelled`));
  }

  private killSlot(slot: Slot, reason: Error): void {
    if (!slot.job) return;
    const { job, timer, killTimer } = slot.job;
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    const worker = slot.worker;
    slot.job = null;
    slot.worker = null;
    slot.ready = false;
    this.detach(job);
    job.reject(reason);
    slot.failures = 0;
    this.clearIdle(slot);
    // SIGKILL cannot be ignored: the statement dies with the process, CPU and read snapshot are released now.
    try {
      worker?.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    if (this.lazy) {
      // No replacement until a query needs one (pump() below does that if jobs are already waiting).
      slot.dormant = true;
      this.pump();
    } else {
      this.spawn(slot);
    }
  }

  private async runOnMain(job: Job): Promise<void> {
    this.detach(job);
    if (job.signal?.aborted) {
      job.reject(abortError());
      return;
    }
    if (!this.warnedFallback) {
      this.warnedFallback = true;
      console.warn('[SQLite D1] Read workers unavailable; analytics run on the main connection.');
    }
    try {
      const stmt = this.main.prepare(job.sql).bind(...job.params);
      if (job.mode === 'get') job.resolve(await stmt.first());
      else job.resolve((await stmt.all()).results);
    } catch (err) {
      job.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** @internal used by the statements below */
  run(sql: string, params: unknown[], mode: Mode): Promise<any> {
    const ctx = readContext.getStore();
    return new Promise((resolve, reject) => {
      const job: Job = {
        sql,
        params,
        mode,
        priority: ctx?.priority ?? READ_PRIORITY.logs,
        enqueuedAt: Date.now(),
        signal: ctx?.signal,
        resolve,
        reject
      };
      if (job.signal?.aborted) {
        reject(abortError());
        return;
      }
      if (!this.usable) {
        void this.runOnMain(job);
        return;
      }
      if (this.queue.length >= this.queueMax) {
        reject(new Error(BUSY_MESSAGE));
        return;
      }
      if (job.signal) {
        job.onAbort = () => this.onJobAbort(job);
        job.signal.addEventListener('abort', job.onAbort, { once: true });
      }
      this.queue.push(job);
      this.pump();
    });
  }

  /** @internal */
  get mainDb(): D1Database {
    return this.main;
  }

  /** Stops the workers (call before closing the main connection). */
  async stop(timeoutMs = 2000): Promise<void> {
    this.stopped = true;
    for (const slot of this.slots) this.clearIdle(slot);
    const waiting = this.queue.splice(0);
    for (const job of waiting) {
      this.detach(job);
      job.reject(new Error('Shutting down'));
    }
    await Promise.all(
      this.slots.map(
        (slot) =>
          new Promise<void>((resolve) => {
            const worker = slot.worker;
            slot.worker = null;
            if (!worker) return resolve();
            const timer = setTimeout(() => {
              try {
                worker.kill('SIGKILL');
              } catch {
                /* already gone */
              }
              resolve();
            }, timeoutMs);
            worker.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
            try {
              worker.send({ type: 'stop' });
            } catch {
              clearTimeout(timer);
              try {
                worker.kill('SIGKILL');
              } catch {
                /* already gone */
              }
              resolve();
            }
          })
      )
    );
  }

  /** The D1Database to hand to read-only code. */
  asD1(): D1Database {
    return new ReadPoolDatabase(this) as unknown as D1Database;
  }
}

class ReadPoolStatement {
  private params: unknown[] = [];
  private readonly toMain: boolean;

  constructor(
    private readonly pool: NodeD1ReadPool,
    private readonly sql: string
  ) {
    this.toMain = !isReadOnlySql(sql);
  }

  bind(...values: unknown[]): D1PreparedStatement {
    this.params = values.map(toSqliteParam);
    return this as unknown as D1PreparedStatement;
  }

  private main(): D1PreparedStatement {
    return this.pool.mainDb.prepare(this.sql).bind(...this.params);
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    if (this.toMain) return this.main().first<T>(colName as any) as Promise<T | null>;
    const row = (await this.pool.run(this.sql, this.params, 'get')) as Record<string, any> | null;
    if (!row) return null;
    if (colName) return fromSqliteValue(row[colName] ?? null) as T;
    return fromSqliteRow<T>(row);
  }

  async all<T = unknown>(): Promise<D1Result<T>> {
    if (this.toMain) return this.main().all<T>();
    const rows = (await this.pool.run(this.sql, this.params, 'all')) as Record<string, any>[];
    return {
      results: rows.map((r) => fromSqliteRow<T>(r)),
      success: true,
      meta: { duration: 0, size_after: 0, rows_read: rows.length, rows_written: 0, last_row_id: 0, changed_db: false, changes: 0 }
    } as unknown as D1Result<T>;
  }

  async run<T = unknown>(): Promise<D1Result<T>> {
    return this.main().run<T>();
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<any> {
    if (this.toMain) return this.main().raw<T>(options as any);
    const rows = (await this.pool.run(this.sql, this.params, 'all')) as Record<string, any>[];
    const rawRows = rows.map((r) => Object.values(r).map(fromSqliteValue));
    if (options?.columnNames && rows.length > 0) return [Object.keys(rows[0]), ...rawRows];
    return rawRows;
  }
}

class ReadPoolDatabase {
  constructor(private readonly pool: NodeD1ReadPool) {}

  prepare(query: string): D1PreparedStatement {
    return new ReadPoolStatement(this.pool, query) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    // Statements were built by this facade; a transaction must run on the main connection with its own statements.
    const mainStmts = statements.map((s) => {
      const st = s as unknown as { sql?: string; params?: unknown[] };
      return typeof st.sql === 'string' ? this.pool.mainDb.prepare(st.sql).bind(...(st.params ?? [])) : s;
    });
    return this.pool.mainDb.batch<T>(mainStmts);
  }

  async exec(query: string): Promise<D1ExecResult> {
    return this.pool.mainDb.exec(query);
  }

  async dump(): Promise<ArrayBuffer> {
    return this.pool.mainDb.dump();
  }

  withSession(): D1DatabaseSession {
    return Object.assign(this, { getBookmark: () => null }) as unknown as D1DatabaseSession;
  }
}
