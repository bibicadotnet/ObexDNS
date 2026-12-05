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
 * tried again (see launch()) instead of eating the whole budget of every query that waits on it.
 */
const CONNECT_TIMEOUT_MS = 2000;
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

/** One copy of a query running on one connection. */
interface Attempt {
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
  /** Replies received so far. */
  responses = 0;
  lastResponseAt = 0;

  constructor(
    readonly socket: TLSSocket,
    private readonly onClosed: (c: DotConnection) => void,
    private readonly onDrained: (c: DotConnection) => void
  ) {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    socket.on('data', (chunk: Uint8Array) => this.onData(chunk));
    socket.on('error', () => { /* 'close' always follows and carries the cleanup */ });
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

  send(raw: Uint8Array, timeoutMs: number): Attempt {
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

      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error('Upstream Socket Timeout'));
        if (this.pending.size === 0) this.onDrained(this);
      }, timeoutMs);
      (timer as any).unref?.();

      this.pending.set(id, {
        origId, sentAt, raw, qEnd,
        resolve: (a) => { clearTimeout(timer); resolve(a); },
        reject: (e) => { clearTimeout(timer); reject(e); }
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

type Outcome = { ok: true; v: Uint8Array } | { ok: false; e: unknown };

class DotUpstream {
  private conns: DotConnection[] = [];
  private opening: Promise<DotConnection> | null = null;
  private session: Buffer | undefined;
  private s = { queries: 0, hedges: 0, hedgesWon: 0, opened: 0, closedSilent: 0, closedSurplus: 0, retried: 0 };

  constructor(private readonly host: string, private readonly port: number) {}

  private open(): Promise<DotConnection> {
    if (this.opening) return this.opening;
    const p = (async () => {
      const tls = await import('node:tls');
      const net = await import('node:net');
      return await new Promise<DotConnection>((resolveOpen, rejectOpen) => {
        // `opening` is cleared BEFORE the promise settles: a query that wakes up and finds every connection full must
        // start a NEW open, not wait on the one that has just finished.
        const resolve = (c: DotConnection) => { if (this.opening === p) this.opening = null; resolveOpen(c); };
        const reject = (e: Error) => { if (this.opening === p) this.opening = null; rejectOpen(e); };
        const socket = tls.connect({
          host: this.host,
          port: this.port,
          servername: net.isIP(this.host) ? undefined : this.host,
          session: this.session
        });
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error(`Connection to ${this.host}:${this.port} timed out after ${CONNECT_TIMEOUT_MS}ms`));
        }, CONNECT_TIMEOUT_MS);
        socket.on('session', (sess: Buffer) => { this.session = sess; });
        socket.once('error', (err) => { clearTimeout(timer); reject(err); });
        socket.once('secureConnect', () => {
          clearTimeout(timer);
          socket.removeAllListeners('error');
          const conn = new DotConnection(
            socket,
            (c) => { this.conns = this.conns.filter((x) => x !== c); },
            (c) => this.drained(c)
          );
          this.conns.push(conn);
          this.s.opened++;
          resolve(conn);
        });
      });
    })();
    this.opening = p;
    return p;
  }

  /** Rule 4: an extra connection is closed once it drains and another one that is not silent exists. */
  private drained(c: DotConnection): void {
    if (c.closed) return;
    // A suspect connection has nothing left to wait for: dead or slow, it is not worth keeping (rule 3).
    if (c.suspect) {
      this.s.closedSilent++;
      c.close();
      return;
    }
    const other = this.conns.some((x) => x !== c && !x.closed && !x.suspect && !x.isSilent());
    if (other) {
      this.s.closedSurplus++;
      c.close();
    }
  }

  private leastLoaded(exclude: DotConnection[], limit: number): DotConnection | undefined {
    let best: DotConnection | undefined;
    for (const c of this.conns) {
      if (c.closed || c.suspect || c.isFull(limit) || exclude.includes(c)) continue;
      if (!best || c.inflight < best.inflight) best = c;
    }
    return best;
  }

  /** Sends a copy on the least loaded connection that is not in `exclude`; opens one when there is none. */
  private async launch(raw: Uint8Array, timeoutMs: number, exclude: DotConnection[]): Promise<Attempt> {
    const limit = getDotMaxInflight();
    const until = Date.now() + timeoutMs;
    let openFailures = 0;
    let lastErr: unknown;
    // Every round either finds a connection with room or waits for a connection to open (a network event), so this
    // cannot spin; a burst of N queries on a cold pool needs about N / limit rounds, hence no fixed number of tries.
    while (Date.now() < until) {
      const c = this.leastLoaded(exclude, limit);
      if (c) return c.send(raw, Math.max(1, until - Date.now()));
      try {
        await (this.opening ?? this.open());
      } catch (e) {
        // The open this query waited on failed (timeout, refused, reset). Queries that joined it late still have most
        // of their time left: open again instead of inheriting the failure. The short pause keeps an instant refusal
        // from spinning; the loop ends with the query's own deadline.
        lastErr = e;
        openFailures++;
        const pause = Math.min(50 * openFailures, 250);
        if (Date.now() + pause >= until) break;
        await new Promise<void>((r) => setTimeout(r, pause));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`Connection to ${this.host}:${this.port} could not be kept open`);
  }

  async query(raw: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
    this.s.queries++;
    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(1, deadline - Date.now());
    const hedgeMs = getDotHedgeMs();
    const tried: DotConnection[] = [];
    const settle = (a: Attempt): Promise<Outcome> => a.answer.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
    const retryable = (e: unknown) => e instanceof DotConnectionError && e.retryable;

    for (let attempt = 0; ; attempt++) {
      const a = await this.launch(raw, left(), tried);
      tried.push(a.conn);
      const ra = settle(a);

      let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
      const hedge = new Promise<'hedge'>((r) => { hedgeTimer = setTimeout(() => r('hedge'), hedgeMs); (hedgeTimer as any).unref?.(); });
      const first = await Promise.race([ra, hedge]);
      clearTimeout(hedgeTimer);

      if (first !== 'hedge') {
        if (first.ok) return first.v;
        if (retryable(first.e) && attempt === 0) { this.s.retried++; continue; }
        throw first.e;
      }

      // No answer after the hedge delay: second copy on ANOTHER connection, first answer wins.
      this.s.hedges++;
      let b: Attempt;
      try {
        b = await this.launch(raw, left(), [a.conn]);
      } catch {
        const r = await ra;
        if (r.ok) return r.v;
        throw r.e;
      }
      const rb = settle(b);
      const tag = (p: Promise<Outcome>, who: 'a' | 'b') => p.then((o) => ({ o, who }));
      const w1 = await Promise.race([tag(ra, 'a'), tag(rb, 'b')]);
      let winner = w1;
      if (!w1.o.ok) {
        const w2 = await (w1.who === 'a' ? tag(rb, 'b') : tag(ra, 'a'));
        winner = w2.o.ok ? w2 : w1;
      }
      const loser = winner.who === 'a' ? b : a;
      if (winner.o.ok && winner.who === 'b') {
        this.s.hedgesWon++;
        // Rule 3, judged BEFORE the losing copy is dropped: A delivered nothing since this query was sent. A is only
        // marked: queries still waiting on it are not dropped; dropping this copy drains A when nothing else waits.
        if (a.conn.lastResponseAt < a.sentAt && !a.conn.closed) a.conn.suspect = true;
      }
      loser.abort();
      if (winner.o.ok) return winner.o.v;
      if (retryable(winner.o.e) && attempt === 0) { tried.push(b.conn); this.s.retried++; continue; }
      throw winner.o.e;
    }
  }

  closeAll(): void {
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
