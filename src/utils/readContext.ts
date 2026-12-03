/**
 * @file readContext.ts
 * @description Per-request hints for the serverfull read-only worker pool: how urgent the queries a request
 * starts are, and the signal that says the caller went away. Kept free of serverfull imports so shared API code
 * can use it; outside serverfull (no pool) it is simply never read. AsyncLocalStorage is available on Workers
 * through nodejs_compat.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** Smaller = served first. Live tail probes must never wait behind a report. */
export const READ_PRIORITY = {
  live: 0,
  logs: 1,
  analyticsShort: 2,
  analyticsLong: 3,
  export: 4
} as const;

export interface ReadContext {
  priority?: number;
  /** Aborting drops the query if it is still queued, or discards (and maybe kills) it if it is running. */
  signal?: AbortSignal;
}

export const readContext = new AsyncLocalStorage<ReadContext>();

/** Runs `fn`; every read-pool query started inside it (awaited or not) carries this priority and signal. */
export function withReadContext<T>(ctx: ReadContext, fn: () => T): T {
  return readContext.run(ctx, fn);
}

export function abortError(): Error {
  const e = new Error('Read query cancelled');
  e.name = 'AbortError';
  return e;
}
