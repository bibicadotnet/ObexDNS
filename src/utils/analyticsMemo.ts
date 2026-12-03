/**
 * @file analyticsMemo.ts
 * @description In-process answer cache for the analytics endpoints in serverfull mode (Cloudflare deployments
 * use the Cache API instead, see analyticsCachePolicy).
 *
 * Two things, both about not repeating work:
 *  1. Single-flight: identical requests that arrive while one is running share its result (two tabs, a
 *     refresh while the first load is still in progress, the six sub-requests of the fallback path).
 *  2. A short TTL cache with the same bucket the Cloudflare cache uses, so an answer is never older than one
 *     bucket (60 s up to 24 h windows, 5 min up to 7 d, 15 min beyond).
 *
 * A failed computation is never cached. Entries are bounded (ANALYTICS_MEMO_MAX, default 300).
 */

interface Entry {
  exp: number;
  value: unknown;
}

const MAX_ENTRIES = Math.max(20, Number(process.env.ANALYTICS_MEMO_MAX) || 300);

const store = new Map<string, Entry>();
interface Flight {
  promise: Promise<unknown>;
  ac: AbortController;
  waiters: number;
}
const inflight = new Map<string, Flight>();

function abortedError(): Error {
  const e = new Error('Request cancelled');
  e.name = 'AbortError';
  return e;
}

/**
 * Waits for a shared computation. A waiter whose own signal fires leaves at once; the computation itself is
 * cancelled only when its last waiter has left, so one closed tab never cancels an answer another tab awaits.
 */
function join<T>(flight: Flight, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    flight.waiters++; // a caller that cannot cancel keeps the computation alive
    return flight.promise as Promise<T>;
  }
  if (signal.aborted) return Promise.reject(abortedError());
  flight.waiters++;
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const leave = () => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      if (--flight.waiters <= 0) flight.ac.abort();
    };
    const onAbort = () => {
      if (done) return;
      leave();
      reject(abortedError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    (flight.promise as Promise<T>).then(
      (v) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        flight.waiters--;
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        flight.waiters--;
        reject(e);
      }
    );
  });
}

export interface MemoResult<T> {
  value: T;
  /** 'HIT' served from the cache, 'JOIN' shared a running computation, 'MISS' computed here. */
  status: 'HIT' | 'JOIN' | 'MISS';
}

/**
 * @param key      Cache key; must contain `profileId` (see invalidateProfile).
 * @param ttlMs    0 = single-flight only (nothing is kept after the answer is delivered).
 * @param bypass   Skip a cached answer (manual Refresh); the new answer still replaces it.
 * @param signal   The caller's abort signal. `compute` receives a signal that fires once every caller waiting on
 *                 this computation has gone away (nothing is cached then).
 */
export async function memoAnalytics<T>(
  key: string,
  ttlMs: number,
  compute: (signal: AbortSignal) => Promise<T>,
  bypass = false,
  signal?: AbortSignal
): Promise<MemoResult<T>> {
  if (signal?.aborted) throw abortedError();
  const now = Date.now();
  if (!bypass && ttlMs > 0) {
    const hit = store.get(key);
    if (hit) {
      if (hit.exp > now) {
        store.delete(key);
        store.set(key, hit); // LRU order
        return { value: hit.value as T, status: 'HIT' };
      }
      store.delete(key);
    }
  }
  const running = inflight.get(key);
  if (running && !bypass) return { value: await join<T>(running, signal), status: 'JOIN' };

  const ac = new AbortController();
  const flight = {} as Flight;
  // Storing and cleaning up belong to the computation, not to whoever started it: the starter may leave
  // (aborted) while others still wait, and its answer must still be kept for them.
  const p = compute(ac.signal).then(
    (value) => {
      if (inflight.get(key) === flight) inflight.delete(key);
      if (ttlMs > 0 && !ac.signal.aborted) {
        if (store.size >= MAX_ENTRIES) {
          const t = Date.now();
          for (const [k, v] of store) if (v.exp <= t) store.delete(k);
          while (store.size >= MAX_ENTRIES) {
            const oldest = store.keys().next().value;
            if (oldest === undefined) break;
            store.delete(oldest);
          }
        }
        store.set(key, { exp: Date.now() + ttlMs, value });
      }
      return value;
    },
    (err) => {
      if (inflight.get(key) === flight) inflight.delete(key);
      throw err;
    }
  );
  p.catch(() => {}); // every waiter handles its own rejection; this one only avoids an unhandled-rejection report
  flight.promise = p;
  flight.ac = ac;
  flight.waiters = 0;
  inflight.set(key, flight);
  return { value: await join<T>(flight, signal), status: 'MISS' };
}

/** Drops every cached answer of a profile (after its logs were deleted). */
export function invalidateAnalyticsMemo(profileId: string): void {
  const needle = `:${profileId}:`;
  for (const k of store.keys()) if (k.includes(needle)) store.delete(k);
}
