/**
 * @file dotClient.ts
 * @description Persistent connection pool for UPSTREAM DNS over TLS (RFC 7858), Node.js / Bun runtime only.
 *
 * Same idea as the DoH pool (http2Client.ts): nothing to configure, everything decided per upstream from what the
 * pool can read or measure. DoT announces no stream limit (unlike HTTP/2), so there is no number to read; the pool
 * assumes the same 100 queries per connection as the DoH pool does when an upstream announces none, and also grows
 * when a query proves a connection is slow (hedge).
 *
 *  1. The first query opens connection A (TLS handshake). Later queries reuse it: no new handshake per query.
 *     Queries go to the connected socket with the fewest queries running and are pipelined (RFC 7766 §6.2.1.1).
 *     A connection holds DOT_MAX_INFLIGHT queries at once (default 100; the hard limit is the 65536 message IDs):
 *     a full connection takes no more queries and the next one goes to another connection (one is opened if there
 *     is none);
 *     replies may come in any order, so each query gets a message ID unique on ITS connection and the original ID is
 *     restored on the answer. An answer whose question does not match the query is ignored.
 *  2. A query without an answer after the hedge delay (DOT_HEDGE_MS, default 100 ms) is
 *     sent a second time on ANOTHER connection (one is opened if there is none). Whoever answers first wins; the
 *     other copy is dropped.
 *  3. B won AND A has delivered nothing since that query was sent: A is SUSPECT (dead without FIN/RST, or just slow:
 *     one silent query cannot tell the two apart). A suspect connection takes no new queries, but the pool never drops
 *     a query it is holding: the queries already waiting on A finish through their own hedge or timeout. Any reply
 *     from A clears the suspicion.
 *  4. A connection that drains is closed when it is suspect, or when another connection exists that is not suspect and
 *     not silent: the extra connection was only opened for a slow moment. One healthy connection always stays.
 *  5. A connection the upstream closes (FIN/RST) leaves the pool at once. A query that was waiting on it is sent once
 *     more on another connection: DNS queries are idempotent (RFC 7766 §6.2.1), also when the connection never
 *     delivered a reply.
 *  6. TLS sessions are cached per upstream and offered on reconnect (session resumption).
 *
 * Time is used only where no other signal exists: the hedge delay, the query timeout and the connect timeout.
 * No domain or client address is ever logged.
 */

import type { TLSSocket } from 'node:tls';

/** True where the pool can run: native Node.js / Bun, not Cloudflare Workers. */
export function isDotPoolSupported(): boolean {
  const isCloudflare =
    (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') ||
    typeof WebSocketPair !== 'undefined';
  return !isCloudflare && typeof process !== 'undefined' && !!process.versions?.node;
}

/** Send a second copy of the query on another connection after this many ms without an answer (DOT_HEDGE_MS). */
export function getDotHedgeMs(): number {
  const n = typeof process !== 'undefined' ? Number(process.env?.DOT_HEDGE_MS) : NaN;
  return Number.isFinite(n) && n >= 20 ? n : 100;
}

/**
 * One TCP + TLS handshake attempt. Kept well below the 5 s query budget: a handshake that is black-holed is dropped and
 * tried again (see mayOpen() / pump()) instead of eating the whole budget of every query that waits on it.
 */
const CONNECT_TIMEOUT_MS = 2000;
const CLOSE_AT = 0.5;
const MAX_FRAME = 65537; // 2-byte length prefix + 65535 bytes of DNS message
/** DNS message IDs are 16 bit: the hard limit of DoT, at most this many queries wait on one connection (RFC 1035 §4.1.1). */
const MAX_IDS = 65536;
/**
 * Queries waiting on one connection before the next connection is used (DOT_MAX_INFLIGHT). DoT announces no limit, so
 * this is the same figure the DoH pool assumes for an upstream that announces none (RFC 9113 §6.5.2: not below 100).
 */
const DEFAULT_MAX_INFLIGHT = 100;

export function getDotMaxInflight(): number {
  const raw = typeof process !== 'undefined' ? process.env?.DOT_MAX_INFLIGHT : undefined;
  if (raw === undefined || raw === '') return DEFAULT_MAX_INFLIGHT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX_INFLIGHT;
  return Math.min(MAX_IDS, Math.max(1, Math.floor(n)));
}

/** The connection went away before a reply; `retryable` = the upstream did not process the query. */
class DotConnectionError extends Error {
  constructor(message: string, public retryable: boolean) {
    super(message);
    this.name = 'DotConnectionError';
  }
}

/** End offset of the (single) question section of a DNS message, or -1 when it cannot be read. */
function questionEnd(m: Uint8Array): number {
  let i = 12;
  while (i < m.length) {
    const l = m[i];
    if (l === 0) return i + 5 <= m.length ? i + 5 : -1;
    if (l >= 0xc0) return i + 6 <= m.length ? i + 6 : -1; // compression pointer (not expected in a question)
    i += l + 1;
  }
  return -1;
}

/** Case-insensitive (DNS names) equality of the question sections of two messages. */
function sameQuestion(a: Uint8Array, aEnd: number, b: Uint8Array): boolean {
  if (b.length < aEnd) return false;
  for (let i = 12; i < aEnd; i++) {
    let x = a[i], y = b[i];
    if (x >= 65 && x <= 90) x += 32;
    if (y >= 65 && y <= 90) y += 32;
    if (x !== y) return false;
  }
  return true;
}

interface PendingQuery {
  origId: number;
  sentAt: number;
  raw: Uint8Array;
  qEnd: number;
  resolve: (answer: Uint8Array) => void;
  reject: (err: Error) => void;
}

interface ConnAttempt {
  conn: DotConnection;
  sentAt: number;
  answer: Promise<Uint8Array>;
  /** Drops the copy (the other one answered). Never closes the connection. */
  abort: () => void;
}

class DotConnection {
  readonly pending = new Map<number, PendingQuery>();
  private buf: Uint8Array = new Uint8Array(0);
  private nextId = Math.floor(Math.random() * 65536);
  closed = false;
  /** A hedge won against this connection while it had delivered nothing (rule 3). Cleared by any reply. */
  suspect = false;
  /** Queries that hold a copy on this connection and are not decided yet: the connection is not closed meanwhile. */
  racing = 0;
  /** When this connection last lost a race against another one (tie-break when closing surplus). */
  lastLostAt = 0;
  /** Replies received so far. */
  responses = 0;
  lastResponseAt = 0;
  error = '';

  constructor(
    readonly socket: TLSSocket,
    readonly openedAt: number,
    readonly connectedAt: number,
    private readonly onClosed: (c: DotConnection) => void,
    private readonly onDrained: (c: DotConnection) => void
  ) {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    socket.on('data', (chunk: Uint8Array) => this.onData(chunk));
    socket.on('error', (err: NodeJS.ErrnoException) => {
      this.error = err.code ? `${err.code}: ${err.message}` : err.message;
      /* 'close' always follows and carries the cleanup */
    });
    socket.on('end', () => this.shutdown('Upstream closed the connection'));
    socket.on('close', () => this.shutdown('Upstream connection closed'));
    (socket as any).unref?.();
  }

  get inflight(): number {
    return this.pending.size;
  }

  /** The connection holds `limit` queries (never more than its message IDs): it takes no more. */
  isFull(limit: number): boolean {
    return this.pending.size >= Math.min(limit, MAX_IDS);
  }

  /** Has queries waiting and has delivered nothing since the oldest of them was sent: dead, not just slow. */
  isSilent(): boolean {
    let oldest = Infinity;
    for (const p of this.pending.values()) if (p.sentAt < oldest) oldest = p.sentAt;
    return oldest !== Infinity && this.lastResponseAt < oldest;
  }

  private allocId(): number | -1 {
    for (let i = 0; i < MAX_IDS; i++) {
      this.nextId = (this.nextId + 1) & 0xffff;
      if (!this.pending.has(this.nextId)) return this.nextId;
    }
    return -1;
  }

  send(raw: Uint8Array): ConnAttempt {
    const sentAt = Date.now();
    let abort = () => {};
    const answer = new Promise<Uint8Array>((resolve, reject) => {
      if (this.closed || this.socket.destroyed || !this.socket.writable) {
        reject(new DotConnectionError('Upstream connection is not writable', true));
        return;
      }
      const qEnd = questionEnd(raw);
      const id = this.allocId();
      if (id < 0) {
        // Not sent, nothing processed: safe to send on another connection.
        reject(new DotConnectionError('No free DNS message ID on this connection', true));
        return;
      }
      if (raw.length < 12 || raw.length > 65535 || qEnd < 0) {
        reject(new Error('Invalid DNS query for DoT upstream'));
        return;
      }

      const origId = (raw[0] << 8) | raw[1];
      const frame = new Uint8Array(2 + raw.length);
      frame[0] = (raw.length >> 8) & 0xff;
      frame[1] = raw.length & 0xff;
      frame.set(raw, 2);
      frame[2] = (id >> 8) & 0xff;
      frame[3] = id & 0xff;

      this.pending.set(id, {
        origId, sentAt, raw, qEnd,
        resolve,
        reject
      });
      abort = () => {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        p.reject(new Error('aborted'));
        if (this.pending.size === 0) this.onDrained(this);
      };

      this.socket.write(frame, (err) => {
        if (!err) return;
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          p.reject(new DotConnectionError(`Upstream write failed: ${err.message}`, true));
        }
        this.close();
      });
    });
    return { conn: this, sentAt, answer, abort: () => abort() };
  }

  private onData(chunk: Uint8Array): void {
    if (this.buf.length === 0) {
      this.buf = chunk;
    } else {
      const merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf, 0);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
    }

    let gotReply = false;
    while (this.buf.length >= 2) {
      const len = (this.buf[0] << 8) | this.buf[1];
      if (len > MAX_FRAME - 2) { this.close(); return; }
      if (this.buf.length < 2 + len) break;
      // Copy: the chunk buffer belongs to the socket.
      const msg = this.buf.slice(2, 2 + len);
      this.buf = this.buf.subarray(2 + len);
      if (len < 12) continue;
      // Any complete reply proves the connection is alive, even one nobody waits for any more.
      this.responses++;
      this.lastResponseAt = Date.now();
      this.suspect = false;
      gotReply = true;

      const id = (msg[0] << 8) | msg[1];
      const p = this.pending.get(id);
      if (!p) continue; // late answer of a query that already timed out or was dropped
      if (!sameQuestion(p.raw, p.qEnd, msg)) continue; // not the answer to this query (ID reused): ignore
      this.pending.delete(id);
      msg[0] = (p.origId >> 8) & 0xff;
      msg[1] = p.origId & 0xff;
      p.resolve(msg);
    }
    if (gotReply && this.pending.size === 0 && !this.closed) this.onDrained(this);
  }

  private shutdown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed(this);
    // Plain DNS queries are idempotent, so a query that lost its connection may always be sent once more on another
    // connection (RFC 7766 §6.2.1) - also when this connection never delivered a reply. Upstreams do close or reset a
    // brand-new connection on its first query; that must not fail the query.
    const retryable = true;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.reject(new DotConnectionError(reason, retryable));
    }
    if (!this.socket.destroyed) this.socket.destroy();
  }

  close(): void {
    this.shutdown('Upstream connection closed');
  }
}

export interface DotUpstreamStats {
  connections: number;
  inflight: number;
  queries: number;
  hedges: number;
  hedgesWon: number;
  opened: number;
  closedSilent: number;
  closedSurplus: number;
  retried: number;
}

interface DotWaiter {
  resolve: (c: DotConnection | null) => void;
  reject: (e: Error) => void;
  at: number;
  avoid: DotConnection | null;
  retry?: boolean;
}

interface OpeningConn {
  openedAt: number;
  socket: TLSSocket | null;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  fail: (err: Error) => void;
}

type AttemptKind = 'first' | 'hedge' | 'retry';

interface QueryAttempt {
  kind: AttemptKind;
  conn: DotConnection;
  sentAt: number;
  responsesAtSend: number;
  queuedMs: number;
  gotResponse: boolean;
  bytes: number;
  cancelled: boolean;
  done: boolean;
  cancel: () => void;
}

function errCode(err: unknown): string {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  if (e && typeof e.code === 'string') return e.code;
  if (e && e.cause && typeof e.cause.code === 'string') return e.cause.code;
  return '';
}

function isFatalTls(err: unknown): boolean {
  const code = errCode(err);
  return /^(ERR_TLS_CERT|ERR_SSL_|CERT_|DEPTH_ZERO|UNABLE_TO_VERIFY|SELF_SIGNED)/.test(code);
}

class DotUpstream {
  private conns: DotConnection[] = [];
  private opening = new Set<OpeningConn>();
  private waiters: DotWaiter[] = [];
  private hedgeWaiters: DotWaiter[] = [];
  private session: Buffer | undefined;
  private handshakeMs = getDotHedgeMs();
  private lastSlowOpenAt = 0;
  private lastOpenFailAt = 0;
  private openFailStreak = 0;
  private lastOpenError = '';
  private lastOpenErrorCode = '';
  private gateTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private s = { queries: 0, hedges: 0, hedgesWon: 0, opened: 0, closedSilent: 0, closedSurplus: 0, retried: 0 };

  constructor(private readonly host: string, private readonly port: number) {}

  private isAlive(c: DotConnection): boolean {
    return !c.closed && !c.suspect;
  }

  private openConn(): void {
    if (this.closed) return;
    const entry: OpeningConn = {
      openedAt: Date.now(),
      socket: null,
      settled: false,
      timer: null,
      fail: () => {}
    };
    this.opening.add(entry);

    void (async () => {
      try {
        const tls = await import('node:tls');
        const net = await import('node:net');
        if (entry.settled) return;

        const fail = (err: Error) => {
          if (entry.settled) return;
          entry.settled = true;
          if (entry.timer) clearTimeout(entry.timer);
          this.opening.delete(entry);
          try {
            if (entry.socket && !entry.socket.destroyed) entry.socket.destroy();
          } catch {}

          this.lastOpenFailAt = Date.now();
          const code = errCode(err);
          this.lastOpenError = code ? `${code}: ${err.message}` : err.message;
          this.lastOpenErrorCode = code;
          this.openFailStreak++;

          const giveUp = this.openFailStreak >= 2 || isFatalTls(err);
          if (giveUp && !this.conns.some((x) => this.isAlive(x)) && this.opening.size === 0) {
            const waiters = this.waiters;
            this.waiters = [];
            for (const w of waiters) {
              const e = new Error(`DoT connection failed: ${this.lastOpenError}`);
              if (this.lastOpenErrorCode) (e as any).code = this.lastOpenErrorCode;
              w.reject(e);
            }
            const rest: DotWaiter[] = [];
            for (const w of this.hedgeWaiters) {
              if (!w.retry) {
                rest.push(w);
                continue;
              }
              const e = new Error(`DoT connection failed: ${this.lastOpenError}`);
              if (this.lastOpenErrorCode) (e as any).code = this.lastOpenErrorCode;
              w.reject(e);
            }
            this.hedgeWaiters = rest;
          }
          this.pump();
        };
        entry.fail = fail;

        const socket = tls.connect({
          host: this.host,
          port: this.port,
          servername: net.isIP(this.host) ? undefined : this.host,
          session: this.session
        });
        entry.socket = socket;
        (socket as any).unref?.();

        entry.timer = setTimeout(() => {
          fail(new Error(`Connection to ${this.host}:${this.port} timed out after ${CONNECT_TIMEOUT_MS}ms`));
        }, CONNECT_TIMEOUT_MS);
        (entry.timer as any).unref?.();

        socket.on('session', (sess: Buffer) => { this.session = sess; });
        socket.once('error', (err) => fail(err));
        socket.once('close', () => {
          if (!entry.settled) fail(new Error('Upstream closed before TLS handshake completed'));
        });
        socket.once('secureConnect', () => {
          if (entry.settled) {
            try { if (!socket.destroyed) socket.destroy(); } catch {}
            return;
          }
          entry.settled = true;
          if (entry.timer) clearTimeout(entry.timer);
          this.opening.delete(entry);
          const now = Date.now();
          this.handshakeMs = Math.max(1, now - entry.openedAt);
          this.openFailStreak = 0;

          const conn = new DotConnection(
            socket,
            entry.openedAt,
            now,
            (c) => {
              this.conns = this.conns.filter((x) => x !== c);
              this.pump();
            },
            (c) => this.drained(c)
          );
          this.conns.push(conn);
          this.s.opened++;
          this.pump();
        });
      } catch (e) {
        entry.fail(e instanceof Error ? e : new Error(String(e)));
      }
    })();
  }

  private mayOpen(): boolean {
    const wait = this.lastOpenFailAt + this.handshakeMs - Date.now();
    if (wait <= 0) return true;
    if (!this.gateTimer) {
      this.gateTimer = setTimeout(() => {
        this.gateTimer = null;
        this.pump();
      }, wait + 1);
      (this.gateTimer as any).unref?.();
    }
    return false;
  }

  private ensureCapacity(): void {
    if (this.opening.size > 0) return; // one is coming up: share it
    if (this.waiters.length === 0) return;
    if (!this.mayOpen()) return;
    this.openConn();
  }

  private openForSlow(since: number, avoid: DotConnection | null): void {
    if (avoid) {
      for (const c of this.conns) {
        if (c !== avoid && this.isAlive(c) && c.openedAt >= since) return;
      }
    }
    if (this.lastSlowOpenAt >= since) return;
    if (!this.mayOpen()) return;
    this.lastSlowOpenAt = Date.now();
    this.openConn();
  }

  private ensureRetryConn(): void {
    for (const w of this.hedgeWaiters) {
      if (!w.retry) continue;
      for (const c of this.conns) if (c !== w.avoid && this.isAlive(c)) return;
      if (this.opening.size > 0) return;
      if (!this.mayOpen()) return;
      this.openConn();
      return;
    }
  }

  /** Rule 4: close suspect or surplus drained connections while preserving one healthy connection. */
  private drained(c: DotConnection): void {
    if (c.closed) return;
    if (c.suspect) {
      if (c.racing === 0 && c.inflight === 0) {
        this.s.closedSilent++;
        c.close();
      }
      return;
    }
    this.evaluateClose();
  }

  private evaluateClose(): void {
    if (this.conns.length < 2 || this.waiters.length > 0 || this.opening.size > 0) return;
    const live = this.conns.filter((c) => this.isAlive(c));
    if (live.length < 2) return;
    const limit = getDotMaxInflight();
    let cand: DotConnection | null = null;
    for (const c of live) {
      if (c.racing > 0) continue;
      if (
        !cand ||
        c.inflight < cand.inflight ||
        (c.inflight === cand.inflight &&
          (c.lastLostAt > cand.lastLostAt ||
            (c.lastLostAt === cand.lastLostAt && c.openedAt > cand.openedAt)))
      ) {
        cand = c;
      }
    }
    if (!cand) return;
    let running = 0;
    let rest = 0;
    for (const c of live) {
      running += c.inflight;
      if (c !== cand) rest += Math.min(limit, MAX_IDS);
    }
    if (running <= CLOSE_AT * rest && cand.inflight === 0) {
      this.s.closedSurplus++;
      cand.close();
    }
  }

  private tryAcquire(avoid: DotConnection | null): DotConnection | null {
    const limit = getDotMaxInflight();
    let best: DotConnection | undefined;
    for (const c of this.conns) {
      if (c === avoid || !this.isAlive(c) || c.isFull(limit)) continue;
      if (!best || c.inflight < best.inflight) best = c;
    }
    return best ?? null;
  }

  private pump(): void {
    while (this.waiters.length > 0) {
      const c = this.tryAcquire(null);
      if (!c) break;
      this.waiters.shift()!.resolve(c);
    }
    for (let i = 0; i < this.hedgeWaiters.length; ) {
      const w = this.hedgeWaiters[i];
      const c = this.tryAcquire(w.avoid);
      if (c) {
        this.hedgeWaiters.splice(i, 1);
        w.resolve(c);
      } else {
        i++;
      }
    }
    this.ensureCapacity();
    this.ensureRetryConn();
  }

  private suspectConn(a: QueryAttempt): void {
    const c = a.conn;
    if (c.closed || a.gotResponse) return;
    if (c.responses > a.responsesAtSend) return;
    c.suspect = true;
    if (c.inflight === 0 && c.racing === 0) {
      this.s.closedSilent++;
      c.close();
    }
  }

  async query(raw: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
    if (this.closed) throw new Error('DoT connection pool closed');
    this.s.queries++;
    const hedgeMs = getDotHedgeMs();
    const startedAt = Date.now();

    return new Promise<Uint8Array>((resolve, reject) => {
      let isSettled = false;
      let resent = false;
      let started = 0;
      let running = 0;
      let waiting = false;
      let hedged = false;
      let cancelWait: (() => void) | null = null;
      let cancelHedgeWait: (() => void) | null = null;
      let racingOn: DotConnection[] = [];
      const attempts: QueryAttempt[] = [];

      const describeAttempts = (): string => {
        const now = Date.now();
        if (attempts.length === 0) {
          const openingDesc = [...this.opening].map(
            (o, i) => `opening #${i + 1}: handshaking ${now - o.openedAt} ms`
          );
          const liveDesc = this.conns.map(
            (c, i) =>
              `conn #${i + 1}: connected ${c.connectedAt - c.openedAt} ms after opening, inflight ${c.inflight}${c.suspect ? ', suspect' : ''}${c.error ? `, error ${c.error}` : ''}`
          );
          const pool = [...liveDesc, ...openingDesc].join('; ') || 'no connection open';
          const last = this.lastOpenError ? `; last connection error: ${this.lastOpenError}` : '';
          return waiting
            ? ` [no attempt started: queued ${now - startedAt} ms for a DoT connection, ${this.waiters.length} waiting; ${pool}${last}]`
            : ` [no attempt started; ${pool}${last}]`;
        }
        const parts = attempts.map((a, i) => {
          const c = a.conn;
          const hs = `${c.connectedAt - c.openedAt} ms handshake`;
          const q = a.queuedMs > 0 ? `, queued ${a.queuedMs} ms` : '';
          const resp = a.gotResponse ? `${a.bytes} bytes received` : 'no reply';
          const err = c.error ? `, error ${c.error}` : '';
          return `${a.kind === 'first' ? 'conn' : `${a.kind} conn`} #${i + 1}: ${hs}${q}, ${resp}${err}`;
        });
        return ` [${parts.join('; ')}]`;
      };

      const overall = setTimeout(() => {
        for (const a of attempts) if (!a.done && !a.gotResponse) this.suspectConn(a);
        const now = Date.now();
        for (const o of [...this.opening]) {
          if (now - o.openedAt >= timeoutMs) {
            o.fail(new Error('TLS handshake timed out'));
          }
        }
        finish(new Error(`DoT Request Timeout (${timeoutMs}ms)${describeAttempts()}`));
      }, timeoutMs);
      (overall as any).unref?.();

      const finish = (err: Error | null, res?: Uint8Array, winner?: QueryAttempt) => {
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
        for (const c of racingOn) if (c.racing > 0) c.racing--;
        racingOn = [];

        if (!err) {
          const now = Date.now();
          for (const a of attempts) {
            if (a === winner || a.done) continue;
            a.conn.lastLostAt = now;
            if (!a.gotResponse && winner && a.sentAt < winner.sentAt) {
              this.suspectConn(a);
            }
          }
        }
        for (const a of attempts) if (a !== winner && !a.done) a.cancel();
        if (!err && winner?.kind === 'hedge') this.s.hedgesWon++;
        this.evaluateClose();
        for (const c of [...this.conns]) {
          if (c.suspect && c.inflight === 0 && c.racing === 0) {
            this.s.closedSilent++;
            c.close();
          }
        }

        if (err) reject(err);
        else resolve(res!);
      };

      const onFail = (err: Error, a?: QueryAttempt) => {
        if (a) {
          if (a.done) return;
          a.done = true;
          running--;
        }
        if (isSettled) return;
        if (running > 0 || waiting) return;
        if (cancelHedgeWait) {
          cancelHedgeWait();
          cancelHedgeWait = null;
        }
        const retryable = err instanceof DotConnectionError && err.retryable;
        if (!this.closed && !resent && retryable) {
          resent = true;
          this.s.retried++;
          launch('retry', a ? a.conn : null);
          return;
        }
        finish(err);
      };

      const launch = (kind: AttemptKind, avoid: DotConnection | null) => {
        attempt(kind, avoid).catch((e) => {
          if (isSettled || running > 0) return;
          finish(e instanceof Error ? e : new Error(String(e)));
        });
      };

      const attempt = async (kind: AttemptKind, avoid: DotConnection | null) => {
        if (isSettled) return;
        const waitStart = Date.now();
        let conn: DotConnection | null = null;
        let queuedMs = 0;

        if (kind === 'hedge' || (kind === 'retry' && avoid)) {
          while (true) {
            if (isSettled) return;
            conn = this.tryAcquire(avoid);
            if (!conn) {
              if (kind === 'hedge') this.openForSlow(startedAt, avoid);
              try {
                conn = await new Promise<DotConnection | null>((res, rej) => {
                  const w: DotWaiter = { resolve: res, reject: rej, at: waitStart, avoid, retry: kind === 'retry' };
                  this.hedgeWaiters.push(w);
                  cancelHedgeWait = () => {
                    const i = this.hedgeWaiters.indexOf(w);
                    if (i >= 0) this.hedgeWaiters.splice(i, 1);
                    res(null);
                  };
                  if (kind === 'retry') this.ensureRetryConn();
                });
              } catch (e) {
                cancelHedgeWait = null;
                finish(e instanceof Error ? e : new Error(String(e)));
                return;
              }
              cancelHedgeWait = null;
              if (!conn) return;
            }
            if (this.isAlive(conn) && !conn.isFull(getDotMaxInflight())) break;
          }
          if (kind === 'retry') queuedMs = Date.now() - waitStart;
          if (kind === 'hedge') {
            hedged = true;
            this.s.hedges++;
          }
        } else {
          while (true) {
            if (isSettled) return;
            conn = this.tryAcquire(avoid);
            if (!conn) {
              waiting = true;
              try {
                conn = await new Promise<DotConnection | null>((res, rej) => {
                  const w: DotWaiter = { resolve: res, reject: rej, at: waitStart, avoid: null };
                  this.waiters.push(w);
                  cancelWait = () => {
                    const i = this.waiters.indexOf(w);
                    if (i >= 0) this.waiters.splice(i, 1);
                    res(null);
                  };
                  this.ensureCapacity();
                });
              } catch (e) {
                waiting = false;
                cancelWait = null;
                onFail(e instanceof Error ? e : new Error(String(e)));
                return;
              }
              waiting = false;
              cancelWait = null;
              if (!conn) return;
              queuedMs = Date.now() - waitStart;
            }
            if (this.isAlive(conn) && !conn.isFull(getDotMaxInflight())) break;
          }
        }

        if (isSettled) {
          this.pump();
          return;
        }

        started++;
        running++;
        const responsesAtSend = conn.responses;
        const sentHandle = conn.send(raw);
        const a: QueryAttempt = {
          kind,
          conn,
          sentAt: sentHandle.sentAt,
          responsesAtSend,
          queuedMs,
          gotResponse: false,
          bytes: 0,
          cancelled: false,
          done: false,
          cancel: () => {
            if (a.cancelled) return;
            a.cancelled = true;
            sentHandle.abort();
          }
        };
        attempts.push(a);

        if (kind === 'hedge') {
          const first = attempts[0];
          if (first && !first.done) {
            first.conn.racing++;
            racingOn.push(first.conn);
          }
          conn.racing++;
          racingOn.push(conn);
        }

        this.pump();

        sentHandle.answer.then(
          (ans) => {
            if (a.cancelled || a.done) return;
            a.gotResponse = true;
            a.bytes = ans.length;
            a.done = true;
            running--;
            this.pump();
            finish(null, ans, a);
          },
          (err) => {
            if (a.cancelled || a.done) return;
            this.pump();
            onFail(err instanceof Error ? err : new Error(String(err)), a);
          }
        );
      };

      const hedgeTimer: ReturnType<typeof setTimeout> | null =
        hedgeMs < timeoutMs
          ? setTimeout(() => {
              if (isSettled || hedged) return;
              if (started === 0) {
                this.openForSlow(startedAt, null);
                return;
              }
              if (started !== 1 || running !== 1 || waiting) return;
              launch('hedge', attempts[0].conn);
            }, hedgeMs)
          : null;
      (hedgeTimer as any)?.unref?.();

      launch('first', null);
    });
  }

  closeAll(): void {
    this.closed = true;
    if (this.gateTimer) {
      clearTimeout(this.gateTimer);
      this.gateTimer = null;
    }
    for (const o of [...this.opening]) {
      o.settled = true;
      if (o.timer) clearTimeout(o.timer);
      try { if (o.socket && !o.socket.destroyed) o.socket.destroy(); } catch {}
    }
    this.opening.clear();
    const waiters = [...this.waiters, ...this.hedgeWaiters];
    this.waiters = [];
    this.hedgeWaiters = [];
    for (const w of waiters) w.reject(new Error('DoT connection pool closed'));
    for (const c of [...this.conns]) c.close();
  }

  stats(): DotUpstreamStats {
    return { connections: this.conns.length, inflight: this.conns.reduce((n, c) => n + c.inflight, 0), ...this.s };
  }
}

export class DotClientPool {
  private upstreams = new Map<string, DotUpstream>();

  query(host: string, port: number, raw: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
    const key = `${host.toLowerCase()}:${port}`;
    let up = this.upstreams.get(key);
    if (!up) {
      up = new DotUpstream(host, port);
      this.upstreams.set(key, up);
    }
    return up.query(raw, timeoutMs);
  }

  /** Closes every connection (shutdown, tests). */
  closeAll(): void {
    for (const up of this.upstreams.values()) up.closeAll();
    this.upstreams.clear();
  }

  statsSnapshot(): Record<string, DotUpstreamStats> {
    const out: Record<string, DotUpstreamStats> = {};
    for (const [k, up] of this.upstreams) out[k] = up.stats();
    return out;
  }
}

export const dotClientPool = new DotClientPool();
