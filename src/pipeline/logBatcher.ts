import { D1PreparedStatement } from "@cloudflare/workers-types";
import { Env, ExecutionContext, ProfileSettings, ResolutionLog } from "../types";
import { LogModel, generateLogId } from "../models/log";
import type { RollupItem } from "../models/log/aggregation";
import { cacheUtils } from "../utils/cache";
import { envNumber } from "../utils/envNumber";
import { unmarkBlockLogged, unmarkPassLogOf } from "./cache";

/** In-memory batch queue of logs waiting to be flushed to D1 */
const logBatchQueue: ResolutionLog[] = [];

/** Default hard ceiling for logBatchQueue (LOG_QUEUE_MAX_ROWS overrides it). */
const DEFAULT_MAX_LOG_QUEUE = 10_000;

/**
 * Hard ceiling for logBatchQueue (LOG_QUEUE_MAX_ROWS, default 10000; values below 100 are ignored). A flush drains only
 * MAX_BATCH_SIZE rows per database round trip, so a slow or failing database lets the queue grow
 * with the cache-miss rate. Beyond this many pending rows new logs are dropped (the oldest, already
 * queued logs keep their place), which bounds RAM (about 1 KB per row) instead of letting it climb
 * until the process is killed.
 */
function getMaxLogQueue(env: Env | undefined): number {
  return Math.floor(envNumber(envOrProcess(env, "LOG_QUEUE_MAX_ROWS"), DEFAULT_MAX_LOG_QUEUE, { min: 100 }));
}

/**
 * A BLOCK or PASS log that is lost before it is written (queue full, failed write overflowing the queue,
 * or write-quota breaker) must not keep its "already logged" mark: the domain would otherwise stay
 * unlogged until the mark is cleared by something else.
 */
function releaseBlockMarks(logs: Iterable<ResolutionLog>): void {
  for (const l of logs) {
    if (l.action === "BLOCK" && l.domain) unmarkBlockLogged(l.profile_id, l.domain);
    else if (l.action === "PASS" && l.domain) unmarkPassLogOf(l);
  }
}

/** Total logs dropped because the queue was full since process start (diagnostics and tests). */
let droppedLogsTotal = 0;
let droppedLogsSinceWarn = 0;
let lastDropWarnAt = 0;
const DROP_WARN_INTERVAL_MS = 60_000;

function noteDroppedLogs(count: number, max: number): void {
  if (count <= 0) return;
  droppedLogsTotal += count;
  droppedLogsSinceWarn += count;
  const now = Date.now();
  if (now - lastDropWarnAt >= DROP_WARN_INTERVAL_MS) {
    console.warn(
      `[LogBatcher] Log queue full (${max} pending): dropped ${droppedLogsSinceWarn} log(s) since the last warning. The database is writing slower than queries arrive.`
    );
    lastDropWarnAt = now;
    droppedLogsSinceWarn = 0;
  }
}

/** Number of logs waiting in the in-memory queue (diagnostics and tests). */
export function pendingLogCount(): number {
  return logBatchQueue.length;
}

/** Logs dropped because the queue was full since process start (diagnostics and tests). */
export function droppedLogCount(): number {
  return droppedLogsTotal;
}

/**
 * Immediately discards any pending in-memory logs for the specified profile IDs.
 * Called before deleting profile logs or deleting a profile to prevent stale logs
 * in logBatchQueue from being written to DB.
 */
/**
 * Listeners told which profiles just had log rows committed. The live log stream (WebSocket) uses it to query the
 * database only when something was written, instead of polling every couple of seconds.
 */
const flushListeners = new Set<(profileIds: Set<string>) => void>();

export function onLogsFlushed(listener: (profileIds: Set<string>) => void): () => void {
  flushListeners.add(listener);
  return () => {
    flushListeners.delete(listener);
  };
}

function notifyLogsFlushed(logs: ResolutionLog[]): void {
  if (flushListeners.size === 0 || logs.length === 0) return;
  const ids = new Set<string>();
  for (const l of logs) if (l.profile_id) ids.add(l.profile_id);
  if (ids.size === 0) return;
  for (const fn of flushListeners) {
    try {
      fn(ids);
    } catch {
      /* a listener must never break the flush */
    }
  }
}

/** In-flight batch being flushed */
let currentInFlightLogs: ResolutionLog[] | null = null;

/** Cache-hit rollup deltas taken out of hitCounters and currently being written (see flushLogBatch). */
let currentInFlightHitCounters: RollupItem[] | null = null;

export function discardPendingLogs(profileId: string): number {
  return discardPendingLogsFor([profileId]);
}

export function discardPendingLogsFor(profileIds: Set<string> | string[]): number {
  const pSet = profileIds instanceof Set ? profileIds : new Set(profileIds);
  if (pSet.size === 0) return 0;
  let count = 0;
  // Cache-hit counters of these profiles must not resurrect rollups after logs/profile deletion.
  for (const [k, item] of hitCounters) {
    if (pSet.has(item.profileId)) {
      hitCounters.delete(k);
    }
  }
  for (let i = logBatchQueue.length - 1; i >= 0; i--) {
    if (pSet.has(logBatchQueue[i].profile_id)) {
      logBatchQueue.splice(i, 1);
      count++;
    }
  }
  // Deltas already taken for the running flush: filtered in place so a failed write
  // cannot merge them back (phantom rollups after "delete logs").
  if (currentInFlightHitCounters) {
    for (let i = currentInFlightHitCounters.length - 1; i >= 0; i--) {
      if (pSet.has(currentInFlightHitCounters[i].profileId)) {
        currentInFlightHitCounters.splice(i, 1);
      }
    }
  }
  if (currentInFlightLogs) {
    for (let i = currentInFlightLogs.length - 1; i >= 0; i--) {
      if (pSet.has(currentInFlightLogs[i].profile_id)) {
        currentInFlightLogs.splice(i, 1);
        count++;
      }
    }
  }
  return count;
}

/** Maximum number of statements in a single db.batch() transaction */
const MAX_BATCH_SIZE = 40;

/** Debounce time window for micro-batch flushing (15 seconds) */
const FLUSH_INTERVAL_MS = 15_000;

/** Circuit breaker cooldown duration when D1 write quota is exceeded (1 hour) */
const CIRCUIT_BREAKER_COOLDOWN_SEC = 3600;

/** In-memory timestamp until which write operations are silenced */
let memoryCircuitBreakerUntil = 0;

/** Whether a deferred flush timer has already been scheduled */
let isFlushScheduled = false;

/** Concurrency guard: prevents multiple flush loops from executing simultaneously */
let isFlushing = false;

/** Timestamp of the last successful or attempted flush */
let lastFlushTime = Date.now();

/**
 * Checks if the D1 write quota circuit breaker is currently active.
 *
 * @param cache Cloudflare Cache API instance
 * @returns boolean True if write operations are currently silenced
 */
export async function isWriteQuotaTripped(cache?: any): Promise<boolean> {
  const now = Date.now();
  if (memoryCircuitBreakerUntil > now) {
    return true;
  }

  if (cache) {
    try {
      const trippedUntil = await cacheUtils.get<number>(cache, "d1:write_quota_tripped");
      if (trippedUntil && trippedUntil > Math.floor(now / 1000)) {
        memoryCircuitBreakerUntil = trippedUntil * 1000;
        return true;
      }
    } catch {
      // Non-critical cache read error
    }
  }

  return false;
}

/**
 * Activates the write circuit breaker when a D1 write quota limit error occurs.
 *
 * @param cache Cloudflare Cache API instance
 */
export async function tripWriteCircuitBreaker(cache?: any): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const trippedUntilSec = nowSec + CIRCUIT_BREAKER_COOLDOWN_SEC;
  memoryCircuitBreakerUntil = trippedUntilSec * 1000;

  // Clear pending queue to prevent memory leaks while writes are blocked
  releaseBlockMarks(logBatchQueue);
  logBatchQueue.length = 0;
  hitCounters.clear();
  isFlushScheduled = false;

  console.warn(
    `[LogBatcher] D1 write quota limit reached! Silencing log writes for ${CIRCUIT_BREAKER_COOLDOWN_SEC}s.`
  );

  if (cache) {
    try {
      await cacheUtils.set(cache, "d1:write_quota_tripped", trippedUntilSec, CIRCUIT_BREAKER_COOLDOWN_SEC);
    } catch {
      // Non-critical cache write error
    }
  }
}

/**
 * Flushes a batch of logs to D1 via db.batch().
 *
 * @param env Cloudflare Worker environment bindings
 * @param ctx ExecutionContext to extend background lifetime
 */
export async function flushLogBatch(env: Env, ctx?: ExecutionContext): Promise<void> {
  if (isFlushing) {
    return;
  }
  if (logBatchQueue.length === 0 && hitCounters.size === 0) {
    return;
  }

  isFlushing = true;
  let batchCommitted = false;
  try {
    isFlushScheduled = false;
    lastFlushTime = Date.now();

    const cache = (caches as any).default;
    if (await isWriteQuotaTripped(cache)) {
      releaseBlockMarks(logBatchQueue);
      logBatchQueue.length = 0;
      hitCounters.clear();
      return;
    }

    // Atomically extract up to MAX_BATCH_SIZE raw logs from the front of the queue
    // (may be empty when only cache-hit counters are pending)
    const logsToFlush = logBatchQueue.splice(0, MAX_BATCH_SIZE);

    if (logsToFlush.length === 0 && hitCounters.size === 0) {
      return;
    }

    currentInFlightLogs = logsToFlush;
    const logModel = new LogModel(env.DB);
    const statements: D1PreparedStatement[] = [];

    const hitChunkSize = getHitChunkSize(env);
    const hitItems = takeHitItems(hitChunkSize);
    currentInFlightHitCounters = hitItems;
    statements.push(...logModel.aggregation.createUpsertStatementsFromItems(hitItems));

    const rollupStatements = logModel.aggregation.createRollupUpsertStatements(logsToFlush);
    if (rollupStatements.length > 0) {
      statements.push(...rollupStatements);
    }

    // Upstream URLs go into their dictionary table first: the log rows store only the id.
    statements.push(...logModel.createUpstreamStatements(logsToFlush));
    for (const log of logsToFlush) {
      statements.push(logModel.createInsertStatement(log));
    }

    if (statements.length === 0) {
      return;
    }

    try {
      // One transaction for hit counters, log rollups and log rows
      await env.DB.batch(statements);
      batchCommitted = true;
      notifyLogsFlushed(logsToFlush);
    } catch (err: any) {
      const errorMsg = String(err?.message || err);

      // Detect Cloudflare D1 row write quota exhaustion
      if (
        errorMsg.includes("exceeded D1's free tier daily row write limit") ||
        errorMsg.includes("row write limit") ||
        errorMsg.includes("daily write limit")
      ) {
        releaseBlockMarks(logsToFlush);
        await tripWriteCircuitBreaker(cache);
      } else {
        console.warn(`[LogBatcher] Batch write failed (${statements.length} stmts):`, errorMsg);
        // Re-queue the failed logs at the front so they aren't lost, as far as the queue has room.
        const maxQueue = getMaxLogQueue(env);
        const room = Math.max(0, maxQueue - logBatchQueue.length);
        if (room >= logsToFlush.length) {
          logBatchQueue.unshift(...logsToFlush);
        } else {
          logBatchQueue.unshift(...logsToFlush.slice(0, room));
          releaseBlockMarks(logsToFlush.slice(room));
          noteDroppedLogs(logsToFlush.length - room, maxQueue);
        }
        // Merge uncommitted hit deltas back (already filtered by discardPendingLogsFor)
        if (hitCounters.size < MAX_HIT_COUNTER_KEYS) {
          for (const item of hitItems) addRollupDelta(hitCounters, item);
        }
      }
    }
  } finally {
    currentInFlightLogs = null;
    currentInFlightHitCounters = null;
    isFlushing = false;
    if (batchCommitted && hitCounters.size >= getHitChunkSize(env) && !isLogWriteSilenced()) {
      // Backlog larger than one chunk: same pattern as log cleanup - small chunk, short pause
      // (lets DNS sockets run, SQLite is synchronous in serverfull), then the next chunk.
      // Only after a successful write, so a failing DB cannot cause a tight retry loop.
      const next = new Promise<void>((resolve) => setTimeout(resolve, getChunkPauseMs(env)))
        .then(() => flushLogBatch(env, ctx))
        .catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(next);
    } else if (logBatchQueue.length > 0 || hitCounters.size > 0) {
      // If there are still items remaining, schedule the next batch
      scheduleDeferredFlush(env, ctx);
    }
  }
}

/**
 * Schedules a background deferred flush after FLUSH_INTERVAL_MS if one is not already pending.
 *
 * @param env Cloudflare Worker environment bindings
 * @param ctx ExecutionContext to extend background lifetime
 */
function scheduleDeferredFlush(env: Env, ctx?: ExecutionContext): void {
  if (isFlushScheduled) {
    return;
  }
  isFlushScheduled = true;

  // Use a promise timer resolved in background execution context
  const flushPromise = new Promise((resolve) => setTimeout(resolve, FLUSH_INTERVAL_MS))
    .then(() => flushLogBatch(env, ctx))
    .catch((e) => {
      isFlushScheduled = false;
      console.error("[LogBatcher] Deferred flush error:", e);
    });

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(flushPromise);
  }
}

/**
 * Decides whether a query would actually be persisted by enqueueLog.
 * Callers MUST check this before doing any log-only enrichment (e.g. GeoIP),
 * so no network lookups are spent on logs that are going to be discarded.
 */
export function shouldLogQuery(
  settings: ProfileSettings | undefined,
  action: string | undefined
): boolean {
  return isLogPolicyEnabled(settings, action) && !isLogWriteSilenced();
}

/**
 * Pure profile-policy part of shouldLogQuery (no transient state):
 * false when retention is 0 or when PASS queries are configured to be skipped.
 */
export function isLogPolicyEnabled(
  settings: ProfileSettings | undefined,
  action: string | undefined
): boolean {
  // 1. Zero-retention policy: logging fully disabled
  if (settings && Number(settings.log_retention_days) === 0) {
    return false;
  }

  // 2. Skip PASS queries when skip_log_on_pass is enabled
  if (settings?.skip_log_on_pass && (action || "PASS").toUpperCase() === "PASS") {
    return false;
  }

  return true;
}

/** Fast memory circuit-breaker check (D1 write quota exceeded). */
export function isLogWriteSilenced(): boolean {
  return memoryCircuitBreakerUntil > Date.now();
}

/**
 * Enqueues a DNS resolution log for 15-second micro-batching and quota protection.
 *
 * @param log ResolutionLog object to insert
 * @param settings Current profile settings
 * @param env Cloudflare Worker environment bindings
 * @param ctx ExecutionContext to extend background lifetime
 * @returns true when the log was placed in the queue, false when it was discarded (policy, breaker, full queue)
 */
export function enqueueLog(
  log: ResolutionLog,
  settings: ProfileSettings | undefined,
  env: Env,
  ctx: ExecutionContext
): boolean {
  if (!shouldLogQuery(settings, log.action)) {
    return false;
  }

  // Ensure unique id is assigned before queueing raw log
  if (!log.id) {
    log.id = generateLogId();
  }

  // Enqueue the raw log entry, unless the queue is full (database outage / overload).
  // The flush logic below still runs so the backlog keeps being drained.
  const maxQueue = getMaxLogQueue(env);
  let queued = false;
  if (logBatchQueue.length >= maxQueue) {
    noteDroppedLogs(1, maxQueue);
  } else {
    logBatchQueue.push(log);
    queued = true;
  }

  // Determine if an immediate flush is required or a deferred flush should be scheduled
  const now = Date.now();
  if (
    logBatchQueue.length >= MAX_BATCH_SIZE ||
    now - lastFlushTime >= FLUSH_INTERVAL_MS
  ) {
    ctx.waitUntil(flushLogBatch(env, ctx));
  } else {
    scheduleDeferredFlush(env, ctx);
  }
  return queued;
}

// ---------------------------------------------------------------------------
// Cache-hit counters
//
// A DNS cache hit is served from RAM and never produces a detailed log row (only misses do),
// but it is still a real query. Hits are therefore counted in memory and folded into the same
// hourly_rollups keys as logged queries, with `count = count + n`, every FLUSH_INTERVAL_MS.
// Rows written depend on the number of distinct keys, not on the number of queries.
// ---------------------------------------------------------------------------

/** Everything the rollup needs to know about one cache-hit query. */
export interface CacheHitEvent {
  profileId: string;
  accessPointId?: string;
  /** Unix seconds. */
  timestamp: number;
  action: string;
  domain: string;
  clientIp: string;
  geoCountry: string;
  destCountryCode?: string | null;
  destCountry?: string | null;
  destIsp?: string | null;
}

/** Pending cache-hit rollup deltas keyed like the hourly_rollups primary key. */
const hitCounters = new Map<string, RollupItem>();

/** Flush early when this many distinct keys are pending (bounds RAM, not accuracy). */
const MAX_HIT_COUNTER_KEYS = 5000;

/**
 * Hard RAM ceiling. If the database keeps failing, flushes cannot drain the map; beyond this many
 * distinct keys new hits are dropped (statistics lose a few counts, the process never balloons).
 */
const MAX_HIT_COUNTER_HARD_KEYS = MAX_HIT_COUNTER_KEYS * 4;

const envOrProcess = (env: Env | undefined, key: string): unknown =>
  (env as any)?.[key] ?? (typeof process !== "undefined" ? process.env?.[key] : undefined);

/** Pause between two chunks of a backlog; shares the knob used by log cleanup (LOG_CLEANUP_YIELD_SLEEP_MS, default 10 ms). */
function getChunkPauseMs(env: Env): number {
  return Math.floor(envNumber(envOrProcess(env, "LOG_CLEANUP_YIELD_SLEEP_MS"), 10, { min: 0 }));
}

/** Max distinct counter rows written per flush (CACHE_HIT_FLUSH_CHUNK_SIZE, default 200, min 20). */
function getHitChunkSize(env: Env): number {
  return Math.floor(envNumber(envOrProcess(env, "CACHE_HIT_FLUSH_CHUNK_SIZE"), 200, { min: 20 }));
}

/** Number of pending cache-hit counter rows (diagnostics and tests). */
export function pendingHitCounterRows(): number {
  return hitCounters.size;
}

function rollupMapKey(item: Omit<RollupItem, "count">): string {
  return `${item.profileId}|${item.metricType}|${item.hourTimestamp}|${item.key}|${item.subKey}|${item.accessPointId}`;
}

function addRollupDelta(
  map: Map<string, RollupItem>,
  item: RollupItem
): void {
  const k = rollupMapKey(item);
  const existing = map.get(k);
  if (existing) {
    existing.count += item.count;
  } else {
    map.set(k, { ...item });
  }
}

/**
 * Counts one cache hit into the in-memory rollup counters. Pure RAM work, no I/O.
 * Mirrors the metrics produced for logged queries (action, domain, client, destination)
 * so Analytics totals, per-device views and top-domain lists include cache hits.
 */
export function recordCacheHit(event: CacheHitEvent, env: Env, ctx?: ExecutionContext): void {
  if (!event.profileId) return;
  if (hitCounters.size >= MAX_HIT_COUNTER_HARD_KEYS) {
    scheduleDeferredFlush(env, ctx);
    return;
  }
  const hourTs = Math.floor(event.timestamp / 3600) * 3600;
  const minuteTs = Math.floor(event.timestamp / 60) * 60;
  const apId = event.accessPointId || "";
  const base = { profileId: event.profileId, hourTimestamp: hourTs, accessPointId: apId, count: 1 };

  // Every hit is counted twice: in the regular hourly rollup key (used by ranges of 24h or more,
  // together with logged queries) and in a `hit_*` key bucketed by MINUTE. Short ranges (10M, 1H)
  // read exact log rows for logged queries and add these minute buckets for the cache hits, so they
  // include hits without the hour-sized error of the hourly keys.
  const add = (metricType: string, key: string, subKey: string): void => {
    addRollupDelta(hitCounters, { ...base, metricType, key, subKey });
    addRollupDelta(hitCounters, { ...base, hourTimestamp: minuteTs, metricType: `hit_${metricType}`, key, subKey });
  };

  if (event.action) {
    add("action", event.action, "");
  }
  if (event.domain) {
    add("domain", event.domain, event.action || "");
  }
  if (event.clientIp) {
    add("client", event.clientIp, event.geoCountry || "");
  }
  if (event.destCountryCode) {
    add("dest", event.destCountryCode.toUpperCase(), event.destCountry || "");
  }
  if (event.destIsp) {
    const countryUpper = event.destCountryCode ? event.destCountryCode.toUpperCase() : "";
    add("isp", event.destIsp, countryUpper);
  }

  // No timer of its own: hits are written by flushLogBatch, in the same 15s cycle and the same
  // db.batch() transaction as the log rows (a single writer for SQLite).
  if (hitCounters.size >= MAX_HIT_COUNTER_KEYS) {
    const p = flushLogBatch(env, ctx).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  } else {
    scheduleDeferredFlush(env, ctx);
  }
}

/**
 * Removes up to `limit` pending deltas from hitCounters and returns them.
 */
function takeHitItems(limit: number): RollupItem[] {
  const taken: RollupItem[] = [];
  for (const [k, item] of hitCounters) {
    if (taken.length >= limit) break;
    hitCounters.delete(k);
    taken.push(item);
  }
  return taken;
}

/**
 * Flushes everything pending (logs and cache-hit counters), e.g. on shutdown.
 * Stops when a flush makes no progress (write failure, circuit breaker, concurrent flush).
 */
export async function flushAllPending(env: Env, ctx?: ExecutionContext): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const before = logBatchQueue.length + hitCounters.size;
    if (before === 0) return;
    await flushLogBatch(env, ctx);
    if (logBatchQueue.length + hitCounters.size >= before) return;
  }
}
