/**
 * @file http2Client.ts
 * @description Native HTTP/2 client session pool for high-performance DoH queries (RFC 8484).
 *
 * Built for many users sharing a few upstreams (Quad9, Cloudflare...). Everything is decided per upstream, from
 * numbers the pool can read or measure; the settings of the connection logic are the hedge delay and the share of the
 * limit at which the next connection is opened:
 *
 *  1. Open session A and wait for its SETTINGS: the limit of that connection is the upstream's own
 *     SETTINGS_MAX_CONCURRENT_STREAMS (256 for Cloudflare), used up to 100%. No query is sent before it is known.
 *     An upstream that announces no limit is treated as 100 streams per connection (RFC 9113 §6.5.2).
 *  2. Queries go to the first session with a free slot. A is filled first, the surplus goes to B.
 *  3. When what is running reaches DOH_H2_OPEN_PCT (default 90%) of the announced limits and no connection is being
 *     opened, the next session is opened right away, so it is ready before the current ones are full. A query that
 *     finds every session full simply waits for the next session (the same as the very first query waits for A).
 *  4. A query without an answer after DOH_H2_HEDGE_MS (default 100 ms) is sent a second time on ANOTHER session
 *     (one is opened if there is none; slow queries share it). Whoever answers first wins, the other stream is
 *     cancelled. A query still waiting for a connection after that time makes one more connection open.
 *  5. B won AND A has delivered nothing since that query was sent: A is silent, it is orphaned. If A kept answering
 *     other queries, only this query was slow and A stays.
 *  6. Two or more healthy sessions and what is running would still fit in half of what the others can carry:
 *     the session with the fewest queries is orphaned (a tie goes to the one that just lost). Never while a
 *     connection is being opened or while the session holds a copy of a query that is still undecided.
 *  7. An orphan accepts no new query and is closed gracefully: the queries running on it finish first.
 *
 * Errors: a query is NOT sent again when the upstream answered or failed it (an HTTP status is an answer). The only
 * exception is a query that LOST ITS CONNECTION without an answer: a refused stream (REFUSED_STREAM, on Bun "stream
 * ended without response"), a session that is going away (GOAWAY), or a connection reset or broken under it
 * (ECONNRESET, EPIPE): DNS queries are idempotent, so it is sent once more on another session. A GOAWAY retires the session at once (Bun keeps handing out a session that has
 * received one). One summary line per origin every DOH_H2_STATS_SEC seconds goes to stdout (docker logs). No domain
 * or client address is ever written.
 *
 * Time is used only where no other signal exists: the hedge delay, the query timeout, and the wait of one measured
 * handshake before opening again after a connection failed.
 *
 * All settings are optional environment variables, read at run time (see .env.serverfull).
 */

import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2';
import { getAppUserAgent } from '../constants/version';

/**
 * Result returned by an HTTP/2 query.
 */
export interface Http2Response {
  /** HTTP response status code (e.g. 200). */
  status: number;
  /** Binary response payload (DNS wireformat). */
  answer: Uint8Array;
  /** Response headers. */
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Determines whether HTTP/2 is natively supported in the current runtime.
 * Evaluates Node.js runtime and ensures cloudflare:sockets / stub environments are safely bypassed.
 *
 * @returns boolean True if native node:http2 client is available.
 */
export function isHttp2Supported(): boolean {
  const isCloudflare =
    (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') ||
    typeof WebSocketPair !== 'undefined';
  const isNode = !isCloudflare && typeof process !== 'undefined' && !!process.versions?.node;
  return isNode;
}

// ───────────────────────────── configuration ─────────────────────────────

/** Send a second copy of the query on another session after this many ms without a response. */
export function getHedgeMs(): number {
  const n = typeof process !== 'undefined' ? Number(process.env?.DOH_H2_HEDGE_MS) : NaN;
  return Number.isFinite(n) && n >= 20 ? n : 100;
}

/** Effective pool settings (see .env.serverfull for the meaning of each variable). */
export interface Http2PoolConfig {
  hedgeMs: number;
  /** The next connection is opened when what is running reaches this share (%) of the announced limits. */
  openPct: number;
  /** 0 = no summary line. */
  statsSec: number;
}

function envInt(name: string, def: number, min: number, max: number): number {
  const raw = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

let cfgCache: { at: number; value: Http2PoolConfig } | null = null;

/** Drops the cached settings (they are re-read from the environment at most every 5 s). Used by tests. */
export function resetHttp2PoolConfigCache(): void {
  cfgCache = null;
}

/** Current pool settings, read from the environment (cached for 5 s: this runs for every query). */
export function getHttp2PoolConfig(): Http2PoolConfig {
  const now = Date.now();
  if (cfgCache && now - cfgCache.at < 5000) return cfgCache.value;
  const value: Http2PoolConfig = {
    hedgeMs: getHedgeMs(),
    openPct: envInt('DOH_H2_OPEN_PCT', 90, 10, 100),
    statsSec: envInt('DOH_H2_STATS_SEC', 60, 0, 3600)
  };
  cfgCache = { at: now, value };
  return value;
}

// ───────────────────────────── internals ─────────────────────────────

/** Streams per connection assumed when the upstream announces no SETTINGS_MAX_CONCURRENT_STREAMS (RFC 9113 §6.5.2). */
const DEFAULT_STREAM_LIMIT = 100;
/** What Node reports for MAX_CONCURRENT_STREAMS when the peer did not announce one (2^32 - 1). */
const UNANNOUNCED_STREAM_LIMIT = 4294967295;
/** A session is orphaned when what is running would still fill at most this share of what the OTHER sessions carry. */
const CLOSE_AT = 0.5;
/** A connection that has not delivered the upstream's SETTINGS by then is dropped. */
const HANDSHAKE_TIMEOUT_MS = 5000;
/** A graceful close that has not finished by then is forced. */
const FORCE_DESTROY_MS = 10_000;

interface SessionState {
  session: ClientHttp2Session;
  openedAt: number;
  connectedAt?: number;
  /** When the upstream's SETTINGS arrived: until then the session carries no query. */
  settingsAt?: number;
  /** Last session error, for the timeout description. */
  error?: string;
  /** The upstream's SETTINGS_MAX_CONCURRENT_STREAMS (latest value). */
  remoteMax?: number;
  inflight: number;
  lastUsedAt: number;
  /** Responses received on this session so far: tells a dead session from one slow query (no clock involved). */
  responses: number;
  /** When this session last lost a race against another one (tie-break when closing). */
  lastLostAt?: number;
  /** Queries that hold a copy on this session and are not decided yet: the session is not closed meanwhile. */
  racing: number;
  /** Taken out of the pool (closed, orphaned, GOAWAY or suspected dead). */
  removed: boolean;
  /** Drops the session if its SETTINGS never come. */
  handshakeTimer?: ReturnType<typeof setTimeout>;
}

interface Waiter {
  resolve: (s: SessionState | null) => void;
  reject: (e: Error) => void;
  at: number;
  /** A hedge copy must not land on the session the original runs on. */
  avoid: SessionState | null;
  /** The copy is a resend after a refused stream / GOAWAY (it fails when no connection can be opened). */
  retry?: boolean;
}

interface OriginPool {
  origin: string;
  sessions: SessionState[];
  /** Queries waiting for a free slot (every session full, or none has delivered its SETTINGS yet). */
  waiters: Waiter[];
  /** Hedge copies waiting for a session other than the original's. Served after the queries above. */
  hedgeWaiters: Waiter[];
  /** Last measured time from opening a connection to its SETTINGS (before the first one: the hedge delay). */
  handshakeMs: number;
  /** When a connection was last opened because a query was slow: later slow queries share it. */
  lastSlowOpenAt: number;
  lastOpenFailAt: number;
  /** Connections in a row that failed before their SETTINGS; reset by the first SETTINGS that arrives. */
  openFailStreak: number;
  lastOpenError: string;
  lastOpenErrorCode: string;
  gateTimer: ReturnType<typeof setTimeout> | null;
}

type AttemptKind = 'first' | 'hedge' | 'retry';

interface Attempt {
  kind: AttemptKind;
  state: SessionState;
  sentAt: number;
  /** The session's response count when this attempt was sent. */
  responsesAtSend: number;
  queuedMs: number;
  gotResponse: boolean;
  bytes: number;
  released: boolean;
  cancelled: boolean;
  done: boolean;
  cancel: () => void;
}

interface OriginStats {
  since: number;
  queries: number;
  ok: number;
  failed: number;
  failedBy: Map<string, number>;
  retried: number;
  retriedBy: Map<string, number>;
  hedges: number;
  hedgesWon: number;
  queued: number;
  queueWaitMaxMs: number;
  sessionsOpened: number;
  /** Opened because what is running reached DOH_H2_OPEN_PCT (or none existed). */
  openedLoad: number;
  /** Opened because a query was slow (hedge) or kept waiting for a connection. */
  openedSlow: number;
  sessionsClosed: number;
  /** Orphaned because the others carry what is running. */
  closedSurplus: number;
  /** Orphaned because the other session won and this one had delivered nothing since. */
  closedSilent: number;
  /** Connections that ended before their SETTINGS arrived. */
  openFailed: number;
  sessionErrors: Map<string, number>;
  goaways: number;
  enhanceYourCalm: number;
  peakInflight: number;
  latencies: number[];
}

function newStats(): OriginStats {
  return {
    since: Date.now(),
    queries: 0,
    ok: 0,
    failed: 0,
    failedBy: new Map(),
    retried: 0,
    retriedBy: new Map(),
    hedges: 0,
    hedgesWon: 0,
    queued: 0,
    queueWaitMaxMs: 0,
    sessionsOpened: 0,
    openedLoad: 0,
    openedSlow: 0,
    sessionsClosed: 0,
    closedSurplus: 0,
    closedSilent: 0,
    openFailed: 0,
    sessionErrors: new Map(),
    goaways: 0,
    enhanceYourCalm: 0,
    peakInflight: 0,
    latencies: []
  };
}

const LATENCY_SAMPLES = 4096;
const NGHTTP2_ENHANCE_YOUR_CALM = 11;

function bump(m: Map<string, number>, key: string): void {
  m.set(key, (m.get(key) || 0) + 1);
}

function errCode(err: unknown): string {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  if (e && typeof e.code === 'string') return e.code;
  if (e && e.cause && typeof e.cause.code === 'string') return e.cause.code;
  return '';
}

/** Short stable label for the summary line: what kind of failure this was. */
function errClass(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/HTTP\/2 Request Timeout/.test(msg)) return 'timeout';
  if (/REFUSED_STREAM/.test(msg)) return 'REFUSED_STREAM';
  if (/ENHANCE_YOUR_CALM/.test(msg)) return 'ENHANCE_YOUR_CALM';
  if (/GOAWAY/.test(msg)) return 'GOAWAY';
  if (/ended without response|stream closed/i.test(msg)) return 'no-response';
  const code = errCode(err);
  if (code) return code;
  return 'other';
}

/** The stream failed, not the connection: the session stays in the pool. */
function isStreamLevel(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return errCode(err) === 'ERR_HTTP2_STREAM_ERROR' || /error code NGHTTP2_/.test(msg);
}

/**
 * The query lost its connection and got no answer: the upstream refused the stream (REFUSED_STREAM, rst code 7), the
 * session is going away (GOAWAY), or the connection was reset / broken under it (ECONNRESET, EPIPE, a destroyed
 * session). Bun reports a refused stream only as "stream ended without response" (no error, rstCode 0), so that
 * outcome counts too. Whether the upstream processed the query does not matter: DNS queries are idempotent, so
 * sending it once more on another session costs nothing, and the query does not fail for a connection that broke.
 * An answer or an HTTP error status is NOT a lost connection: it is returned as it is.
 */
function isUnprocessed(err: unknown): boolean {
  const code = errCode(err);
  if (code === 'ERR_HTTP2_GOAWAY_SESSION' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || code === 'ERR_HTTP2_INVALID_SESSION') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /REFUSED_STREAM|GOAWAY|\(code 7\)|ended without response|ECONNRESET|socket hang up|session has been destroyed/i.test(msg);
}

/** Sending again cannot help: certificate problems and an upstream that does not speak HTTP/2. */
function isFatal(err: unknown): boolean {
  if ((err as { noRetry?: boolean } | null)?.noRetry) return true;
  const code = errCode(err);
  if (/^(ERR_TLS_CERT|ERR_SSL_|CERT_|DEPTH_ZERO|UNABLE_TO_VERIFY|SELF_SIGNED)/.test(code)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /h2 is not supported/i.test(msg);
}

function fmtMap(m: Map<string, number>): string {
  if (m.size === 0) return '';
  return ' [' + [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${v}`).join(', ') + ']';
}

/**
 * Connection pool managing active ClientHttp2Session instances per origin.
 */
export class Http2SessionPool {
  private origins = new Map<string, OriginPool>();
  private statsMap = new Map<string, OriginStats>();
  private http2Module: typeof import('node:http2') | null = null;
  private timersStarted = false;

  /**
   * Lazily loads the node:http2 module in Node.js environments.
   */
  private async getHttp2Module(): Promise<typeof import('node:http2')> {
    if (!this.http2Module) {
      this.http2Module = await import('node:http2');
    }
    return this.http2Module;
  }

  private originPool(origin: string): OriginPool {
    let op = this.origins.get(origin);
    if (!op) {
      op = {
        origin,
        sessions: [],
        waiters: [],
        hedgeWaiters: [],
        handshakeMs: getHttp2PoolConfig().hedgeMs,
        lastSlowOpenAt: 0,
        lastOpenFailAt: 0,
        openFailStreak: 0,
        lastOpenError: '',
        lastOpenErrorCode: '',
        gateTimer: null
      };
      this.origins.set(origin, op);
    }
    return op;
  }

  private stats(origin: string): OriginStats {
    let s = this.statsMap.get(origin);
    if (!s) {
      s = newStats();
      this.statsMap.set(origin, s);
    }
    return s;
  }

  // ─────────────── sessions ───────────────

  private isAlive(st: SessionState): boolean {
    return !st.removed && !st.session.closed && !st.session.destroyed;
  }

  /** Concurrent streams one session may carry: what the upstream announced (nothing announced = 100). */
  private limitOf(st: SessionState): number {
    const n = st.remoteMax;
    return n !== undefined && n > 0 && n < UNANNOUNCED_STREAM_LIMIT ? n : DEFAULT_STREAM_LIMIT;
  }

  /** Opens a session and adds it to the pool. It carries no query until its SETTINGS arrive. */
  private openSession(op: OriginPool, why: 'load' | 'slow'): SessionState {
    const session = this.http2Module!.connect(op.origin);
    const st: SessionState = { session, openedAt: Date.now(), inflight: 0, lastUsedAt: Date.now(), responses: 0, racing: 0, removed: false };
    op.sessions.push(st);
    const stats = this.stats(op.origin);
    stats.sessionsOpened++;
    if (why === 'load') stats.openedLoad++;
    else stats.openedSlow++;

    // No SETTINGS after HANDSHAKE_TIMEOUT_MS: the connection is dropped, whatever the queries are doing. Without this
    // such a connection would block the opening of the next one until some query happened to time out.
    st.handshakeTimer = setTimeout(() => {
      if (st.settingsAt !== undefined || st.removed) return;
      this.removeSession(op, st, new Error('no HTTP/2 settings from the server'));
      try {
        st.session.destroy();
      } catch { }
    }, HANDSHAKE_TIMEOUT_MS);
    if (typeof (st.handshakeTimer as any).unref === 'function') (st.handshakeTimer as any).unref();

    session.once('connect', () => {
      st.connectedAt = Date.now();
    });
    session.on('remoteSettings', (settings: { maxConcurrentStreams?: number }) => {
      if (st.settingsAt === undefined) {
        st.settingsAt = Date.now();
        if (st.handshakeTimer) clearTimeout(st.handshakeTimer);
        op.handshakeMs = Math.max(1, st.settingsAt - st.openedAt);
        op.openFailStreak = 0;
      }
      if (typeof settings?.maxConcurrentStreams === 'number') st.remoteMax = settings.maxConcurrentStreams;
      this.pump(op); // queries waiting for a connection can go now (and the limit may have changed)
    });
    session.on('goaway', (code: number) => {
      const s = this.stats(op.origin);
      s.goaways++;
      if (code === NGHTTP2_ENHANCE_YOUR_CALM) s.enhanceYourCalm++;
      this.retire(op, st); // Node closes the session on its own, Bun does not
    });
    session.on('error', (err: NodeJS.ErrnoException) => {
      st.error = err.code ? `${err.code}: ${err.message}` : err.message;
      bump(this.stats(op.origin).sessionErrors, err.code || 'error');
      this.removeSession(op, st, err);
    });
    session.on('close', () => this.removeSession(op, st));
    // Unref socket so it does not prevent process termination
    if (typeof session.unref === 'function') {
      session.unref();
    }
    return st;
  }

  /** Takes a session out of the pool's selection; streams already running on it are left alone. */
  private removeSession(op: OriginPool, st: SessionState, err?: Error): void {
    if (st.removed) return;
    st.removed = true;
    if (st.handshakeTimer) clearTimeout(st.handshakeTimer);
    const i = op.sessions.indexOf(st);
    if (i >= 0) op.sessions.splice(i, 1);
    const stats = this.stats(op.origin);
    stats.sessionsClosed++;
    if (st.settingsAt === undefined) {
      // The connection ended before its handshake: remember why, and do not open the next one before one measured
      // handshake has passed (see ensureCapacity), so a dead upstream is not hammered.
      stats.openFailed++;
      op.lastOpenFailAt = Date.now();
      op.lastOpenError = err ? (errCode(err) ? `${errCode(err)}: ${err.message}` : err.message) : 'closed before the HTTP/2 handshake';
      op.lastOpenErrorCode = err ? errCode(err) : '';
      op.openFailStreak++;
      // One failed connection is not the upstream being down (a reset, a lost SYN): the queries that wait for it keep
      // waiting for the next one, which opens after one measured handshake (mayOpen) and is bounded by each query's own
      // timeout. They fail at once only when it cannot help: a second failure in a row, or an error that retrying does
      // not change (certificate, no HTTP/2).
      const giveUp = op.openFailStreak >= 2 || (err !== undefined && isFatal(err));
      if (giveUp && !op.sessions.some((x) => this.isAlive(x))) {
        // Nothing left to wait for: the waiting queries fail now instead of sitting in the queue until their timeout.
        const waiters = op.waiters;
        op.waiters = [];
        for (const w of waiters) {
          const e = new Error(`HTTP/2 connection failed: ${op.lastOpenError}`);
          if (op.lastOpenErrorCode) (e as any).code = op.lastOpenErrorCode;
          w.reject(e);
        }
      }
      if (giveUp && !op.sessions.some((x) => this.isAlive(x))) {
        // A resend waiting for "another" session has none left to wait for either.
        const rest: Waiter[] = [];
        for (const w of op.hedgeWaiters) {
          if (!w.retry) {
            rest.push(w);
            continue;
          }
          const e = new Error(`HTTP/2 connection failed: ${op.lastOpenError}`);
          if (op.lastOpenErrorCode) (e as any).code = op.lastOpenErrorCode;
          w.reject(e);
        }
        op.hedgeWaiters = rest;
      }
    }
    this.pump(op); // waiting queries may need a new session now
  }

  /**
   * Orphans a session: it takes no new query, and is closed gracefully (the queries running on it finish first);
   * destroyed if it never closes.
   */
  private retire(op: OriginPool, st: SessionState): void {
    if (st.removed) return;
    this.removeSession(op, st);
    try {
      st.session.close();
    } catch { }
    const t = setTimeout(() => {
      try {
        if (!st.session.destroyed) st.session.destroy();
      } catch { }
    }, FORCE_DESTROY_MS);
    if (typeof (t as any).unref === 'function') (t as any).unref();
  }

  /**
   * A query got no answer on this session. Orphan the session only if it has delivered nothing since that query was
   * sent: if other answers keep coming, only this one query was slow.
   */
  private suspect(op: OriginPool, a: Attempt): void {
    const st = a.state;
    if (st.removed || a.gotResponse) return;
    if (st.responses > a.responsesAtSend) return;
    this.stats(op.origin).closedSilent++;
    this.retire(op, st);
  }

  // ─────────────── opening and closing by the numbers ───────────────

  /**
   * OPEN: what is running reaches DOH_H2_OPEN_PCT of the announced limits (or there is no session at all and a query waits), and
   * no connection is being opened. One handshake at a time: queries that come meanwhile still fit in the sessions
   * that exist (up to 100%) or wait for the one coming up.
   */
  private ensureCapacity(op: OriginPool): void {
    const live: SessionState[] = [];
    for (const st of op.sessions) if (this.isAlive(st)) live.push(st);
    for (const st of live) if (st.settingsAt === undefined) return; // one is coming up: share it
    if (live.length === 0) {
      if (op.waiters.length === 0) return;
    } else {
      let running = 0;
      let cap = 0;
      for (const st of live) {
        running += st.inflight;
        cap += this.limitOf(st);
      }
      if (!(running >= (getHttp2PoolConfig().openPct / 100) * cap)) return;
    }
    if (!this.mayOpen(op)) return;
    this.openSession(op, 'load');
  }

  /** After a connection failed, the next one waits for one measured handshake. Returns false while that wait lasts. */
  private mayOpen(op: OriginPool): boolean {
    const wait = op.lastOpenFailAt + op.handshakeMs - Date.now();
    if (wait <= 0) return true;
    if (!op.gateTimer) {
      op.gateTimer = setTimeout(() => {
        op.gateTimer = null;
        this.pump(op);
      }, wait + 1);
      if (typeof (op.gateTimer as any).unref === 'function') (op.gateTimer as any).unref();
    }
    return false;
  }

  /**
   * A query is slow (or keeps waiting for a connection): make sure another connection exists for it. Slow queries
   * share it, they do not open one each.
   *  - `avoid` set: the query runs on that session; any other session opened after the query began serves as its copy.
   *  - `avoid` null: the query has not been sent, it waits for a connection (possibly one that never completes its
   *    handshake). The connection it waits for does not count; one opened for slow queries since it began does.
   */
  private openForSlow(op: OriginPool, since: number, avoid: SessionState | null): void {
    if (avoid) for (const st of op.sessions) if (st !== avoid && this.isAlive(st) && st.openedAt >= since) return;
    if (op.lastSlowOpenAt >= since) return;
    if (!this.mayOpen(op)) return;
    op.lastSlowOpenAt = Date.now();
    this.openSession(op, 'slow');
  }

  /**
   * CLOSE (runs when a query finishes): with two or more healthy sessions, orphan the one with the fewest queries
   * (a tie goes to the one that just lost) if what is running would still fill at most half of what the others carry.
   * Not while a connection is being opened, nor a session that holds a copy of a query that is still undecided.
   */
  private evaluateClose(op: OriginPool): void {
    if (op.sessions.length < 2 || op.waiters.length > 0) return;
    const live: SessionState[] = [];
    for (const st of op.sessions) if (this.isAlive(st)) live.push(st);
    if (live.length < 2) return;
    for (const st of live) if (st.settingsAt === undefined) return;
    let cand: SessionState | null = null;
    for (const st of live) {
      if (st.racing > 0) continue;
      if (
        !cand ||
        st.inflight < cand.inflight ||
        (st.inflight === cand.inflight &&
          ((st.lastLostAt ?? 0) > (cand.lastLostAt ?? 0) ||
            ((st.lastLostAt ?? 0) === (cand.lastLostAt ?? 0) && st.openedAt > cand.openedAt)))
      ) {
        cand = st;
      }
    }
    if (!cand) return;
    let running = 0;
    let rest = 0;
    for (const st of live) {
      running += st.inflight;
      if (st !== cand) rest += this.limitOf(st);
    }
    if (running <= CLOSE_AT * rest) {
      this.stats(op.origin).closedSurplus++;
      this.retire(op, cand);
    }
  }

  // ─────────────── slots ───────────────

  /**
   * Takes one stream slot on the first session with room (so the oldest session is filled first, the surplus goes to
   * the next). A session that has not delivered its SETTINGS carries nothing. `avoid` is skipped (the session a hedge
   * copy is meant to bypass). Returns null when nothing is free.
   */
  private tryAcquire(op: OriginPool, avoid: SessionState | null): SessionState | null {
    let pick: SessionState | null = null;
    for (const st of op.sessions) {
      if (st === avoid || st.settingsAt === undefined || !this.isAlive(st)) continue;
      if (st.inflight < this.limitOf(st)) {
        pick = st;
        break;
      }
    }
    if (pick === null) return null;
    pick.inflight++;
    pick.lastUsedAt = Date.now();
    let total = 0;
    for (const st of op.sessions) total += st.inflight;
    const s = this.stats(op.origin);
    if (total > s.peakInflight) s.peakInflight = total;
    this.ensureCapacity(op);
    return pick;
  }

  private release(op: OriginPool, st: SessionState): void {
    if (st.inflight > 0) st.inflight--;
    st.lastUsedAt = Date.now();
    this.pump(op);
    this.evaluateClose(op);
  }

  /** Hands free slots to the queries that wait for one, oldest first; hedge copies come after them. */
  private pump(op: OriginPool): void {
    while (op.waiters.length > 0) {
      const st = this.tryAcquire(op, null);
      if (!st) break;
      op.waiters.shift()!.resolve(st);
    }
    for (let i = 0; i < op.hedgeWaiters.length; ) {
      const w = op.hedgeWaiters[i];
      const st = this.tryAcquire(op, w.avoid);
      if (st) {
        op.hedgeWaiters.splice(i, 1);
        w.resolve(st);
      } else i++;
    }
    this.ensureCapacity(op);
    this.ensureRetrySession(op);
  }

  /**
   * A resend (after a refused stream / GOAWAY) must go to another session. If no session other than the one it must
   * avoid exists or is coming up, one is opened (after the wait that follows a failed connection, see mayOpen).
   */
  private ensureRetrySession(op: OriginPool): void {
    for (const w of op.hedgeWaiters) {
      if (!w.retry) continue;
      for (const st of op.sessions) if (st !== w.avoid && this.isAlive(st)) return;
      if (!this.mayOpen(op)) return;
      this.openSession(op, 'slow');
      return;
    }
  }

  // ─────────────── request ───────────────

  /**
   * Sends a DNS query over HTTP/2 using RFC 8484 POST framing.
   *
   * The query takes a stream slot on a pooled session (waiting if all are full). If no response arrives within the
   * hedge delay the same query is also sent on another session and the first answer wins (DNS queries are
   * idempotent). A session that did not answer anything while the other one did is considered dead and orphaned.
   * A failure is returned as it is, except a refused stream or a GOAWAY (the query was not processed): then the query
   * is sent once more on another session.
   *
   * @param url - Parsed target DoH URL.
   * @param queryRaw - Wire-format DNS query packet.
   * @param timeoutMs - Overall timeout in milliseconds (default 5000), queueing included.
   * @returns Promise resolving to the HTTP/2 response.
   */
  public async request(url: URL, queryRaw: Uint8Array, timeoutMs = 5000): Promise<Http2Response> {
    const http2 = await this.getHttp2Module();
    const cfg = getHttp2PoolConfig();
    this.ensureTimers(cfg);
    const origin = url.origin;
    const op = this.originPool(origin);
    const stats = this.stats(origin);
    stats.queries++;
    const startedAt = Date.now();

    return new Promise<Http2Response>((resolve, reject) => {
      let isSettled = false;
      /** The query was already sent again after a refused stream / GOAWAY: it is done only once. */
      let resent = false;
      /** Attempts whose stream was actually sent. */
      let started = 0;
      let running = 0;
      let waiting = false;
      let hedged = false;
      let hedgeWaiting = false;
      let cancelWait: (() => void) | null = null;
      let cancelHedgeWait: (() => void) | null = null;
      /** Sessions that hold one of the two copies of this query while it is undecided. */
      let racingOn: SessionState[] = [];
      const attempts: Attempt[] = [];

      const overall = setTimeout(() => {
        // Sessions that stayed silent are not reused by the next queries; a handshake that never came is dropped.
        for (const a of attempts) if (!a.done && !a.gotResponse) this.suspect(op, a);
        const now = Date.now();
        for (const st of [...op.sessions]) {
          if (st.settingsAt === undefined && now - st.openedAt >= timeoutMs) {
            this.removeSession(op, st, new Error('no HTTP/2 settings from the server'));
            try {
              st.session.destroy();
            } catch { }
          }
        }
        finish(new Error(`HTTP/2 Request Timeout (${timeoutMs}ms)${describeAttempts()}`));
      }, timeoutMs);

      /** " [session #1: connected 41 ms after opening, request sent, no response headers; ...]" */
      const describeAttempts = (): string => {
        if (attempts.length === 0) {
          // Nothing was sent: the query waited for a connection. Say what became of the connections it waited for.
          const now = Date.now();
          const live = op.sessions.filter((x) => this.isAlive(x));
          const conns = live.map((m, i) => {
            const conn = m.connectedAt !== undefined ? `connected ${m.connectedAt - m.openedAt} ms after opening` : `not connected after ${now - m.openedAt} ms`;
            const hs = m.settingsAt === undefined ? (m.connectedAt !== undefined ? ', no HTTP/2 settings from the server' : '') : ', HTTP/2 settings received';
            return `connection #${i + 1}: ${conn}${hs}`;
          });
          const pool = live.length ? conns.join('; ') : 'no connection open';
          const last = op.lastOpenError ? `; last connection error: ${op.lastOpenError}` : '';
          return waiting
            ? ` [no attempt started: queued ${now - startedAt} ms for a free HTTP/2 stream, ${op.waiters.length} waiting; ${pool}${last}]`
            : ` [no attempt started; ${pool}${last}]`;
        }
        const now = Date.now();
        const parts = attempts.map((a, i) => {
          const m = a.state;
          // 'connect' = the TCP / TLS connection is up; the HTTP/2 handshake is done once the server's SETTINGS arrive.
          const conn = m.connectedAt !== undefined
            ? `connected ${m.connectedAt - m.openedAt} ms after opening`
            : `not connected after ${now - m.openedAt} ms`;
          const alpn = m.connectedAt !== undefined && m.session.alpnProtocol ? `, ${m.session.alpnProtocol}` : '';
          const hs = m.connectedAt !== undefined && m.settingsAt === undefined ? ', no HTTP/2 settings from the server' : '';
          const q = a.queuedMs > 0 ? `, queued ${a.queuedMs} ms` : '';
          const resp = a.gotResponse ? `response headers received, ${a.bytes} body bytes` : 'no response headers';
          const err = m.error ? `, session error ${m.error}` : '';
          return `${a.kind === 'first' ? 'session' : 'retry session'} #${i + 1}: ${conn}${alpn}${hs}${q}, ${resp}${err}`;
        });
        return ` [${parts.join('; ')}]`;
      };

      const finish = (err: Error | null, res?: Http2Response, winner?: Attempt) => {
        if (isSettled) return;
        isSettled = true;
        clearTimeout(overall);
        if (hedgeTimer) clearTimeout(hedgeTimer);
        if (cancelWait) {
          cancelWait();
          cancelWait = null;
        }
        if (cancelHedgeWait) {
          cancelHedgeWait();
          cancelHedgeWait = null;
        }
        // The race is decided: its sessions may be closed again by the rule that follows each finished query.
        for (const st of racingOn) if (st.racing > 0) st.racing--;
        racingOn = [];
        if (!err) {
          const now = Date.now();
          for (const a of attempts) {
            if (a === winner || a.done) continue;
            a.state.lastLostAt = now;
            // Another attempt answered while this one stayed silent: its session may be dead. Only an attempt that was
            // sent BEFORE the winner counts: a copy that lost by a few ms has had no time to answer. (An attempt that
            // already failed was dealt with when it failed: a REFUSED_STREAM says nothing against its session.)
            if (!a.gotResponse && winner && a.sentAt < winner.sentAt) this.suspect(op, a);
          }
        }
        // Cancel only what is still running: a finished or failed stream needs no RST_STREAM.
        for (const a of attempts) if (a !== winner && !a.done) a.cancel();
        if (err) {
          stats.failed++;
          bump(stats.failedBy, errClass(err));
          reject(err);
        } else {
          stats.ok++;
          if (winner?.kind === 'hedge') stats.hedgesWon++;
          const lat = Date.now() - startedAt;
          if (stats.latencies.length < LATENCY_SAMPLES) stats.latencies.push(lat);
          else stats.latencies[Math.floor(Math.random() * LATENCY_SAMPLES)] = lat;
          resolve(res!);
        }
      };

      /** An attempt failed (or could not start). Only a query the upstream did not process is sent again, once. */
      const onFail = (err: Error, a?: Attempt) => {
        if (a) {
          if (a.done) return;
          a.done = true;
          running--;
        }
        if (isSettled) return;
        if (running > 0 || waiting) return; // another attempt is still going
        if (cancelHedgeWait) {
          // The copy that was still waiting for a session is dropped: the resend below replaces it.
          cancelHedgeWait();
          cancelHedgeWait = null;
        }
        if (!resent && !isFatal(err) && isUnprocessed(err)) {
          resent = true;
          stats.retried++;
          bump(stats.retriedBy, errClass(err));
          launch('retry', a ? a.state : null);
          return;
        }
        finish(err);
      };

      const launch = (kind: AttemptKind, avoid: SessionState | null) => {
        // An exception before the attempt began (connect() threw): end here unless another attempt is still running.
        attempt(kind, avoid).catch((e) => {
          if (isSettled || running > 0) return;
          finish(e instanceof Error ? e : new Error(String(e)));
        });
      };

      const attempt = async (kind: AttemptKind, avoid: SessionState | null) => {
        if (isSettled) return;
        const waitStart = Date.now();
        let state: SessionState | null;
        let queuedMs = 0;

        if (kind === 'hedge' || (kind === 'retry' && avoid)) {
          // The copy (a hedge, or the one resend of a refused query) goes to ANOTHER session. If none is ready, one is
          // opened and the copy waits for it; it never takes the place of a query that waits for a slot.
          state = this.tryAcquire(op, avoid);
          if (!state) {
            if (kind === 'hedge') this.openForSlow(op, startedAt, avoid);
            hedgeWaiting = true;
            try {
              state = await new Promise<SessionState | null>((res, rej) => {
                const w: Waiter = { resolve: res, reject: rej, at: waitStart, avoid, retry: kind === 'retry' };
                op.hedgeWaiters.push(w);
                cancelHedgeWait = () => {
                  const i = op.hedgeWaiters.indexOf(w);
                  if (i >= 0) op.hedgeWaiters.splice(i, 1);
                  res(null);
                };
                if (kind === 'retry') this.ensureRetrySession(op);
              });
            } catch (e) {
              // No other connection could be opened: the resend fails (it is the last try).
              hedgeWaiting = false;
              cancelHedgeWait = null;
              finish(e instanceof Error ? e : new Error(String(e)));
              return;
            }
            hedgeWaiting = false;
            cancelHedgeWait = null;
            if (!state) return; // the request ended (or failed over to a retry) while the copy waited
            if (kind === 'retry') queuedMs = Date.now() - waitStart;
          }
          if (kind === 'hedge') {
            hedged = true;
            stats.hedges++;
          }
        } else {
          state = this.tryAcquire(op, avoid);
          if (!state) {
            waiting = true;
            stats.queued++;
            try {
              state = await new Promise<SessionState | null>((res, rej) => {
                const w: Waiter = { resolve: res, reject: rej, at: waitStart, avoid: null };
                op.waiters.push(w);
                cancelWait = () => {
                  const i = op.waiters.indexOf(w);
                  if (i >= 0) op.waiters.splice(i, 1);
                  res(null);
                };
                this.ensureCapacity(op); // nothing is free: this is what opens the first (or the next) connection
              });
            } catch (e) {
              // The only connection(s) failed before their handshake: the query fails like any failed attempt.
              waiting = false;
              cancelWait = null;
              onFail(e instanceof Error ? e : new Error(String(e)));
              return;
            }
            waiting = false;
            cancelWait = null;
            if (!state) return; // the request ended while it waited
            queuedMs = Date.now() - waitStart;
            if (queuedMs > stats.queueWaitMaxMs) stats.queueWaitMaxMs = queuedMs;
          }
        }
        if (isSettled) {
          this.release(op, state);
          return;
        }

        started++;
        running++;
        const st = state;
        let req: ClientHttp2Stream | null = null;
        const a: Attempt = {
          kind,
          state: st,
          sentAt: Date.now(),
          responsesAtSend: st.responses,
          queuedMs,
          gotResponse: false,
          bytes: 0,
          released: false,
          cancelled: false,
          done: false,
          cancel: () => {
            if (a.cancelled) return;
            a.cancelled = true;
            try {
              req?.close(http2.constants.NGHTTP2_CANCEL);
            } catch { }
            doRelease(a);
          }
        };
        attempts.push(a);
        if (kind === 'hedge') {
          // Two copies are in the race now: neither session is closed before it is decided.
          const first = attempts[0];
          if (first && !first.done) {
            first.state.racing++;
            racingOn.push(first.state);
          }
          st.racing++;
          racingOn.push(st);
        }
        const doRelease = (x: Attempt) => {
          if (x.released) return;
          x.released = true;
          this.release(op, st);
        };

        try {
          req = st.session.request({
            [http2.constants.HTTP2_HEADER_METHOD]: 'POST',
            [http2.constants.HTTP2_HEADER_PATH]: url.pathname + url.search,
            [http2.constants.HTTP2_HEADER_SCHEME]: url.protocol.replace(':', ''),
            'accept': 'application/dns-message',
            'content-type': 'application/dns-message',
            'content-length': String(queryRaw.length),
            'user-agent': getAppUserAgent()
          });
        } catch (e) {
          // e.g. "New streams cannot be created after receiving a GOAWAY": this session is finished.
          doRelease(a);
          this.retire(op, st);
          onFail(e instanceof Error ? e : new Error(String(e)), a);
          return;
        }

        let status = 0;
        const chunks: Buffer[] = [];
        let responseHeaders: Record<string, string | string[] | undefined> = {};

        req.on('response', (headers) => {
          a.gotResponse = true;
          st.responses++;
          status = Number(headers[http2.constants.HTTP2_HEADER_STATUS]) || 0;
          responseHeaders = headers;
        });
        req.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          a.bytes += chunk.length;
        });
        req.on('end', () => {
          if (a.cancelled || a.done) return;
          // 'end' without a response means the stream was reset, not that we got an answer.
          if (!a.gotResponse) {
            doRelease(a);
            return onFail(new Error('HTTP/2 stream ended without response'), a);
          }
          a.done = true;
          running--;
          doRelease(a);
          const body = Buffer.concat(chunks);
          finish(null, {
            status,
            answer: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
            headers: responseHeaders
          }, a);
        });
        req.on('error', (err: Error) => {
          if (a.cancelled || a.done) return; // we cancelled the loser ourselves: not a session problem
          doRelease(a);
          if (!isStreamLevel(err)) this.retire(op, st); // the connection is the problem, not this one stream
          onFail(err, a);
        });
        req.on('close', () => {
          if (a.cancelled || a.done) return;
          doRelease(a);
          onFail(new Error(`HTTP/2 stream closed before an answer (code ${req?.rstCode ?? 'none'})`), a);
        });

        req.end(Buffer.from(queryRaw));
      };

      const hedgeTimer: ReturnType<typeof setTimeout> | null =
        cfg.hedgeMs < timeoutMs
          ? setTimeout(() => {
              if (isSettled || hedged) return;
              // Still waiting for a connection or a slot after the hedge delay: one more connection is needed.
              if (started === 0) {
                this.openForSlow(op, startedAt, null);
                return;
              }
              // The copy goes out only while exactly the first attempt is running (a resent query is not hedged).
              if (started !== 1 || running !== 1 || waiting) return;
              launch('hedge', attempts[0].state);
            }, cfg.hedgeMs)
          : null;

      launch('first', null);
    });
  }

  // ─────────────── housekeeping & stats ───────────────

  private ensureTimers(cfg: Http2PoolConfig): void {
    if (this.timersStarted) return;
    this.timersStarted = true;
    if (cfg.statsSec > 0) {
      const t = setInterval(() => this.flushStats(), cfg.statsSec * 1000);
      if (typeof (t as any).unref === 'function') (t as any).unref();
    }
  }

  /** Writes one summary line per origin that saw traffic since the last one, then starts a new interval. */
  private flushStats(): void {
    for (const [origin, s] of this.statsMap) {
      const quiet = s.queries === 0 && s.sessionsOpened === 0 && s.sessionsClosed === 0 && s.goaways === 0;
      if (!quiet) {
        try {
          console.log(this.formatStats(origin, s));
        } catch { }
      }
      this.statsMap.delete(origin);
    }
  }

  private formatStats(origin: string, s: OriginStats): string {
    let host = origin;
    try {
      host = new URL(origin).host;
    } catch { }
    const secs = Math.max(1, Math.round((Date.now() - s.since) / 1000));
    const lat = [...s.latencies].sort((x, y) => x - y);
    const pct = (p: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * p))] : 0);
    const op = this.origins.get(origin);
    const now = op ? op.sessions.filter((x) => this.isAlive(x)).length : 0;
    const waiting = op ? op.waiters.length : 0;
    return (
      `[Upstream/H2] ${host} last ${secs}s: ${s.queries} queries (${(s.queries / secs).toFixed(1)}/s), ok ${s.ok}, failed ${s.failed}${fmtMap(s.failedBy)}` +
      ` | latency p50/p95/p99 ${pct(0.5)}/${pct(0.95)}/${pct(0.99)} ms` +
      ` | retried ${s.retried}${fmtMap(s.retriedBy)}` +
      ` | hedged ${s.hedges} (won ${s.hedgesWon})` +
      ` | queued ${s.queued} (max wait ${s.queueWaitMaxMs} ms, waiting now ${waiting})` +
      ` | sessions now ${now} (opened ${s.sessionsOpened}: ${s.openedLoad} for load, ${s.openedSlow} for slow queries;` +
      ` closed ${s.sessionsClosed}: ${s.closedSurplus} surplus, ${s.closedSilent} silent, ${s.openFailed} failed to open), peak in-flight ${s.peakInflight}` +
      ` | GOAWAY ${s.goaways} (ENHANCE_YOUR_CALM ${s.enhanceYourCalm}), session errors ${s.sessionErrors.size ? fmtMap(s.sessionErrors).trim() : '0'}`
    );
  }

  /** Counters of the current (unfinished) interval per origin, for tests and diagnostics. Does not reset anything. */
  public statsSnapshot(): Record<string, { queries: number; ok: number; failed: number; retried: number; hedges: number; hedgesWon: number; queued: number; sessionsOpened: number; openedLoad: number; openedSlow: number; closedSurplus: number; closedSilent: number; openFailed: number; goaways: number; peakInflight: number }> {
    const out: Record<string, any> = {};
    for (const [origin, s] of this.statsMap) {
      out[origin] = {
        queries: s.queries,
        ok: s.ok,
        failed: s.failed,
        retried: s.retried,
        hedges: s.hedges,
        hedgesWon: s.hedgesWon,
        queued: s.queued,
        sessionsOpened: s.sessionsOpened,
        openedLoad: s.openedLoad,
        openedSlow: s.openedSlow,
        closedSurplus: s.closedSurplus,
        closedSilent: s.closedSilent,
        openFailed: s.openFailed,
        goaways: s.goaways,
        peakInflight: s.peakInflight
      };
    }
    return out;
  }

  /** Number of pooled sessions per origin that are still usable (tests). */
  public sessionCount(origin: string): number {
    const op = this.origins.get(origin);
    return op ? op.sessions.filter((x) => this.isAlive(x)).length : 0;
  }

  /**
   * Closes all active HTTP/2 sessions in the pool.
   */
  public closeAll(): void {
    for (const op of this.origins.values()) {
      for (const st of [...op.sessions]) {
        try {
          if (!st.session.closed && !st.session.destroyed) st.session.close();
        } catch { }
        st.removed = true;
      }
      op.sessions = [];
      if (op.gateTimer) clearTimeout(op.gateTimer);
      op.gateTimer = null;
      const waiters = [...op.waiters, ...op.hedgeWaiters];
      op.waiters = [];
      op.hedgeWaiters = [];
      for (const w of waiters) w.reject(new Error('HTTP/2 session pool closed'));
    }
    this.origins.clear();
  }
}

/**
 * Global shared HTTP/2 session pool singleton.
 */
export const http2SessionPool = new Http2SessionPool();
