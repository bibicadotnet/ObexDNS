import { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { Env, ResolutionLog } from "../../types";
import { discardPendingLogs } from "../../pipeline/logBatcher";
import { bumpProfileGeneration, clearBlockLogMarksFor, clearDnsCacheFor } from "../../pipeline/cache";
import { destCountryCodeExpr, destIspExpr } from "./geoSql";
import { rowRollupsReady } from "./aggregation";

let logSeqCounter = 0;

/** A `logs.upstream` value written since migration 0076: the id of a `log_upstreams` row (older rows hold the URL). */
const UPSTREAM_ID = /^[0-9]+$/;

/**
 * Generates a unique, monotonically increasing 64-bit safe integer ID for log records.
 * Fits within JavaScript Number.MAX_SAFE_INTEGER (9,007,199,254,740,991) and is valid until year 2255.
 *
 * Combines milliseconds timestamp with local sequence counter to guarantee uniqueness
 * across micro-batches and concurrent resolutions.
 *
 * @returns Monotonically increasing 64-bit safe integer ID.
 */
export function generateLogId(): number {
  const seq = (logSeqCounter++) % 1000;
  return Date.now() * 1000 + seq;
}

/**
 * Filter and pagination options for retrieving raw resolution logs.
 */
export interface GetLogsOptions {
  since: number;
  until: number;
  status?: string;
  search?: string;
  before?: number;
  /** With `before`: keyset cursor (timestamp, id). Rows sharing the boundary second are neither skipped nor repeated. */
  beforeId?: number;
  limit?: number;
  access_point_id?: string;
  dest_country?: string;
  isp?: string;
  export?: boolean;
  domain?: string;
  geo_country?: string;
  reason?: string;
  record_type?: string;
}

/** Partial index for the "Failed" filter (migration 0069): FAIL rows are rare, the index is tiny. */
const FAIL_INDEX = "idx_logs_profile_fail_time";
/** A device active in more hours than this is read with the plain query (it fills a page almost at once). */
const ACTIVE_HOURS_MAX = 96;

/**
 * Core model handling raw resolution log persistence, point lookups,
 * filtered pagination, and profile-scoped deletions.
 */
export class LogCoreModel {
  constructor(
    private readonly db: D1Database,
    private readonly env?: Env
  ) {}

  private getChunkSize(explicit?: number): number {
    if (explicit !== undefined && !isNaN(explicit)) return Math.max(100, Math.floor(explicit));
    const envVal = Number(this.env?.LOG_CLEANUP_CHUNK_SIZE);
    if (!isNaN(envVal) && envVal > 0) return Math.max(100, Math.floor(envVal));
    if (typeof process !== 'undefined') {
      const procVal = Number(process.env?.LOG_CLEANUP_CHUNK_SIZE);
      if (!isNaN(procVal) && procVal > 0) return Math.max(100, Math.floor(procVal));
    }
    return 2500;
  }

  private getYieldSleepMs(explicit?: number): number {
    if (explicit !== undefined && !isNaN(explicit)) return Math.max(0, Math.floor(explicit));
    const envVal = this.env?.LOG_CLEANUP_YIELD_SLEEP_MS !== undefined ? Number(this.env.LOG_CLEANUP_YIELD_SLEEP_MS) : undefined;
    if (envVal !== undefined && !isNaN(envVal) && envVal >= 0) return Math.max(0, Math.floor(envVal));
    if (typeof process !== 'undefined' && process.env?.LOG_CLEANUP_YIELD_SLEEP_MS !== undefined) {
      const procVal = Number(process.env.LOG_CLEANUP_YIELD_SLEEP_MS);
      if (!isNaN(procVal) && procVal >= 0) return Math.max(0, Math.floor(procVal));
    }
    return 10;
  }

  /**
   * Generates a prepared D1 INSERT statement for a single resolution log entry.
   *
   * @param log - Resolution log entry to insert.
   * @returns D1PreparedStatement ready for single or batch execution.
   */
  createInsertStatement(log: ResolutionLog): D1PreparedStatement {
    const logId = log.id ?? generateLogId();
    // The upstream is stored as the id of its `log_upstreams` row (see createUpstreamStatements, which must run
    // before this statement in the same batch). The URL itself is the fallback if the row is somehow missing.
    return this.db.prepare(
      "INSERT INTO logs (profile_id, timestamp, id, access_point_id, client_ip, geo_country, domain, record_type, action, reason, answer, dest_geoip, ecs, upstream, latency, dest_country_code, dest_country, dest_isp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT id FROM log_upstreams WHERE url = ?), ?), ?, ?, ?, ?)"
    ).bind(
      log.profile_id,
      log.timestamp,
      logId,
      log.access_point_id || null,
      log.client_ip,
      log.geo_country || null,
      log.domain,
      log.record_type,
      log.action,
      log.reason || null,
      log.answer || null,
      log.dest_geoip || null,
      log.ecs || null,
      log.upstream || null,
      log.upstream || null,
      log.latency || null,
      log.dest_country_code || null,
      log.dest_country || null,
      log.dest_isp || null
    );
  }

  /**
   * Inserts a single resolution log synchronously into D1.
   *
   * @param log - Resolution log to insert.
   * @returns Promise resolving to true if inserted successfully.
   */
  async insert(log: ResolutionLog): Promise<boolean> {
    const results = await this.db.batch([
      ...this.createUpstreamStatements([log]),
      this.createInsertStatement(log)
    ]);
    return results[results.length - 1].success;
  }

  /**
   * One `INSERT OR IGNORE` per distinct upstream URL of the given logs, to be run in the same batch before the
   * log inserts so that their subselect finds the id. An existing URL is only an index probe, not a write.
   */
  createUpstreamStatements(logs: ResolutionLog[]): D1PreparedStatement[] {
    const urls = new Set<string>();
    for (const log of logs) if (log.upstream) urls.add(log.upstream);
    return [...urls].map((url) => this.db.prepare("INSERT OR IGNORE INTO log_upstreams (url) VALUES (?)").bind(url));
  }

  /**
   * Replaces upstream ids by their URL, in place. Values that are not an id (rows written before migration 0076)
   * are left alone. A missing table or row only leaves the id as it is: a log is never refused for it.
   */
  private async expandUpstreams(rows: { upstream?: string | null }[]): Promise<void> {
    const ids = new Set<number>();
    for (const row of rows) if (row.upstream && UPSTREAM_ID.test(row.upstream)) ids.add(Number(row.upstream));
    if (ids.size === 0) return;
    const urls = new Map<string, string>();
    try {
      const list = [...ids];
      for (let i = 0; i < list.length; i += 100) {
        const chunk = list.slice(i, i + 100);
        const { results } = await this.db
          .prepare(`SELECT id, url FROM log_upstreams WHERE id IN (${chunk.map(() => "?").join(",")})`)
          .bind(...chunk)
          .all<{ id: number; url: string }>();
        for (const r of results) urls.set(String(r.id), r.url);
      }
    } catch {
      return;
    }
    for (const row of rows) {
      const url = row.upstream ? urls.get(row.upstream) : undefined;
      if (url) row.upstream = url;
    }
  }

  /**
   * Retrieves a paginated list of resolution logs based on provided query filters.
   *
   * @param profileId - Profile identifier.
   * @param options - Filtering and pagination options.
   * @returns Array of resolution log records.
   */
  async getLogs(profileId: string, options: GetLogsOptions, hoursChecked = false): Promise<ResolutionLog[]> {
    if (!hoursChecked && !options.export && options.access_point_id) {
      const viaHours = await this.getLogsByActiveHours(profileId, options);
      if (viaHours) return viaHours;
    }
    let baseSelect = "";
    if (options.export) {
      baseSelect = `
        SELECT l.profile_id, l.access_point_id, l.timestamp, l.client_ip, l.geo_country, l.domain, l.record_type, l.action, l.reason, l.answer, l.dest_geoip, l.ecs, l.upstream, l.latency, l.dest_country_code, l.dest_country, l.dest_isp
        FROM logs l
      `;
    } else {
      baseSelect = `
        SELECT l.id, l.timestamp, l.client_ip, l.domain, l.action, l.record_type, l.latency, l.answer, l.geo_country, l.reason, l.access_point_id, l.dest_country_code, l.dest_country, l.dest_isp, ap.name as access_point_name 
        FROM logs l
        LEFT JOIN access_points ap ON l.access_point_id = ap.id
      `;
    }

    const whereClauses: string[] = ["l.profile_id = ?"];
    const params: (string | number)[] = [profileId];

    // Place equality filters first so SQLite query planner matches composite indexes prefix
    if (options.access_point_id) {
      whereClauses.push("l.access_point_id = ?");
      params.push(options.access_point_id);
    }
    // FAIL is written as a literal (not a bound parameter) so SQLite can match the partial index
    // idx_logs_profile_fail_time (migration 0069); a parameter can never prove `action = 'FAIL'`.
    const failOnly = options.status === "FAIL";
    if (failOnly) {
      whereClauses.push("l.action = 'FAIL'");
    } else if (options.status) {
      whereClauses.push("l.action = ?");
      params.push(options.status);
    }
    if (options.geo_country) {
      whereClauses.push("l.geo_country = ?");
      params.push(options.geo_country.toUpperCase());
    }
    if (options.reason) {
      whereClauses.push("l.reason = ?");
      params.push(options.reason);
    }
    if (options.domain) {
      whereClauses.push("l.domain = ?");
      params.push(options.domain);
    }
    if (options.record_type) {
      whereClauses.push("l.record_type = ?");
      params.push(options.record_type);
    }
    if (options.search) {
      whereClauses.push("l.domain LIKE ?");
      params.push(`%${options.search}%`);
    }
    if (options.before) {
      if (options.beforeId !== undefined && Number.isFinite(options.beforeId)) {
        whereClauses.push("(l.timestamp < ? OR (l.timestamp = ? AND l.id < ?))");
        params.push(options.before, options.before, options.beforeId);
      } else {
        whereClauses.push("l.timestamp < ?");
        params.push(options.before);
      }
    }

    whereClauses.push("l.timestamp >= ?");
    params.push(options.since);
    whereClauses.push("l.timestamp <= ?");
    params.push(options.until);

    if (options.dest_country) {
      whereClauses.push(`${destCountryCodeExpr("l")} = ?`);
      params.push(options.dest_country.toUpperCase());
    }
    if (options.isp) {
      whereClauses.push(`COALESCE(${destIspExpr("l")}, '') = ?`);
      params.push(options.isp);
    }

    let queryStr = baseSelect + " WHERE " + whereClauses.join(" AND ");

    if (options.export) {
      queryStr += " ORDER BY l.timestamp DESC, l.id DESC LIMIT 5000";
    } else {
      let limit = options.limit !== undefined && !isNaN(options.limit) && options.limit > 0 ? options.limit : 50;
      if (limit > 1000) {
        limit = 1000;
      }
      queryStr += ` ORDER BY l.timestamp DESC, l.id DESC LIMIT ${limit}`;
    }

    // The planner prefers the primary key here (it already yields timestamp order) and then walks the whole range
    // looking for rare values, so the partial index of the filter is requested explicitly (FAIL: migration 0069). If the migration has not been applied yet the hint fails with "no such index":
    // fall back to the plain query instead of erroring.
    const hintIndex = failOnly ? FAIL_INDEX : null;
    if (hintIndex) {
      const hinted = queryStr.replace(/FROM logs l\b/, `FROM logs l INDEXED BY ${hintIndex}`);
      try {
        const { results } = await this.db.prepare(hinted).bind(...params).all<ResolutionLog>();
        if (options.export) await this.expandUpstreams(results);
        return results;
      } catch (err) {
        if (!/no such index|no query solution/i.test(String((err as Error)?.message ?? err))) throw err;
      }
    }

    const { results } = await this.db.prepare(queryStr).bind(...params).all<ResolutionLog>();
    if (options.export) await this.expandUpstreams(results);
    return results;
  }

  /**
   * Query Logs list filtered by device: instead of walking every row of the window (a rare device has a handful of
   * rows among millions), the exact per-hour row counts ('row' rollups, migration 0074, kept equal to `logs` by
   * triggers) say which hours hold a row of that device (and action). Only those hours are read, newest first, until
   * the page is full. A device with no row in the window answers without touching `logs`.
   *
   * Returns null when the plain query is the better choice: rollups not available, or the device appears in so many
   * hours that the plain query already stops after one page.
   */
  private async getLogsByActiveHours(profileId: string, options: GetLogsOptions): Promise<ResolutionLog[] | null> {
    if (!(await rowRollupsReady(this.db))) return null;
    let limit = options.limit !== undefined && !isNaN(options.limit) && options.limit > 0 ? options.limit : 50;
    if (limit > 1000) limit = 1000;

    const upper = options.before !== undefined && options.before > 0 ? Math.min(options.until, options.before) : options.until;
    if (upper < options.since) return [];

    let sql =
      "SELECT hour_timestamp AS h FROM hourly_rollups WHERE profile_id = ? AND metric_type = 'row' AND hour_timestamp >= ? AND hour_timestamp <= ? AND access_point_id = ? AND count > 0";
    const params: (string | number)[] = [profileId, Math.floor(options.since / 3600) * 3600, upper, options.access_point_id as string];
    if (options.status) {
      sql += " AND key = ?";
      params.push(options.status);
    }
    sql += " GROUP BY hour_timestamp ORDER BY hour_timestamp DESC LIMIT ?";
    params.push(ACTIVE_HOURS_MAX + 1);

    let hours: number[];
    try {
      const { results } = await this.db.prepare(sql).bind(...params).all<{ h: number }>();
      hours = results.map((r) => r.h);
    } catch {
      return null;
    }
    if (hours.length === 0) return [];
    if (hours.length > ACTIVE_HOURS_MAX) return null;

    // Consecutive hours form one window; each window is read with the normal query (same filters, same order).
    const out: ResolutionLog[] = [];
    let i = 0;
    while (i < hours.length && out.length < limit) {
      let j = i;
      while (j + 1 < hours.length && hours[j + 1] === hours[j] - 3600) j++;
      const since = Math.max(options.since, hours[j]);
      const until = Math.min(options.until, hours[i] + 3599);
      const rows = await this.getLogs(profileId, { ...options, since, until, limit: limit - out.length }, true);
      out.push(...rows);
      i = j + 1;
    }
    return out;
  }

  /**
   * Retrieves a single resolution log by ID and optional timestamp for fast indexed lookup.
   *
   * @param profileId - Profile identifier.
   * @param logId - Unique log integer ID.
   * @param timestamp - Optional timestamp to hit primary key index prefix.
   * @returns Detailed log entry or null if not found.
   */
  async getLog(profileId: string, logId: number, timestamp?: number): Promise<ResolutionLog | null> {
    let row: ResolutionLog | null;
    if (timestamp !== undefined && !isNaN(timestamp)) {
      row = await this.db.prepare(`
        SELECT l.*, p.name as profile_name, ap.name as access_point_name
        FROM logs l 
        JOIN profiles p ON l.profile_id = p.id 
        LEFT JOIN access_points ap ON l.access_point_id = ap.id
        WHERE l.profile_id = ? AND l.timestamp = ? AND l.id = ?
      `)
        .bind(profileId, timestamp, logId)
        .first<ResolutionLog | null>();
    } else {
      row = await this.db.prepare(`
        SELECT l.*, p.name as profile_name, ap.name as access_point_name
        FROM logs l 
        JOIN profiles p ON l.profile_id = p.id 
        LEFT JOIN access_points ap ON l.access_point_id = ap.id
        WHERE l.profile_id = ? AND l.id = ?
        LIMIT 1
      `)
        .bind(profileId, logId)
        .first<ResolutionLog | null>();
    }
    if (row) await this.expandUpstreams([row]);
    return row;
  }

  /**
   * Deletes raw logs of a profile in chunks with cooperative event loop yielding,
   * ensuring synchronous database drivers never freeze incoming DNS resolution.
   */
  async deleteLogsChunked(
    profileId: string,
    olderThanTimestamp?: number,
    chunkSize?: number,
    yieldSleepMs?: number
  ): Promise<number> {
    const chunk = this.getChunkSize(chunkSize);
    const sleepMs = this.getYieldSleepMs(yieldSleepMs);
    let totalDeleted = 0;

    try {
    for (;;) {
      const stmt = olderThanTimestamp !== undefined
        ? this.db.prepare(`
            DELETE FROM logs WHERE (profile_id, timestamp, id) IN (
              SELECT profile_id, timestamp, id FROM logs WHERE profile_id = ? AND timestamp < ? LIMIT ?
            )
          `).bind(profileId, olderThanTimestamp, chunk)
        : this.db.prepare(`
            DELETE FROM logs WHERE (profile_id, timestamp, id) IN (
              SELECT profile_id, timestamp, id FROM logs WHERE profile_id = ? LIMIT ?
            )
          `).bind(profileId, chunk);

      const result = await stmt.run();
      const count = result.meta?.changes ?? 0;
      if (count <= 0) break;
      totalDeleted += count;
      if (count < chunk) break;

      if (sleepMs > 0) {
        await new Promise((r) => setTimeout(r, sleepMs));
      } else {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    } finally {
      // Rows are gone (even if a later chunk failed): blocked domains must be logged again on their next query.
      if (totalDeleted > 0) clearBlockLogMarksFor([profileId], olderThanTimestamp);
    }
    return totalDeleted;
  }

  /**
   * Deletes all logs and hourly rollups belonging to a specific profile in chunks.
   *
   * @param profileId - Profile identifier.
   * @param chunkSize - Optional rows per batch (defaults to LOG_CLEANUP_CHUNK_SIZE or 2500).
   * @param yieldSleepMs - Optional delay between chunks in ms (defaults to LOG_CLEANUP_YIELD_SLEEP_MS or 10).
   * @returns Promise resolving to true if delete succeeded.
   */
  async deleteByProfile(profileId: string, chunkSize?: number, yieldSleepMs?: number): Promise<boolean> {
    discardPendingLogs(profileId);
    // Clean slate: drop the in-RAM DNS cache and block marks too, so every domain is logged again.
    // The generation bump discards answers that were still resolving.
    bumpProfileGeneration(profileId);
    clearDnsCacheFor([profileId]);
    await this.deleteLogsChunked(profileId, undefined, chunkSize, yieldSleepMs);
    clearDnsCacheFor([profileId]);
    const result = await this.db.prepare("DELETE FROM hourly_rollups WHERE profile_id = ?").bind(profileId).run();
    try {
      await this.db.prepare("DELETE FROM daily_rollups WHERE profile_id = ?").bind(profileId).run();
      await this.db.prepare("DELETE FROM rollup_daily_state WHERE profile_id = ?").bind(profileId).run();
    } catch {
      // daily tables absent on an older schema
    }
    return result.success;
  }

  /**
   * Deletes all logs and hourly rollups belonging to all profiles of an owner in chunks.
   *
   * @param ownerId - User identifier.
   * @param chunkSize - Optional rows per batch (defaults to LOG_CLEANUP_CHUNK_SIZE or 2500).
   * @param yieldSleepMs - Optional delay between chunks in ms (defaults to LOG_CLEANUP_YIELD_SLEEP_MS or 10).
   * @returns Promise resolving to true if delete succeeded.
   */
  async deleteByOwner(ownerId: string, chunkSize?: number, yieldSleepMs?: number): Promise<boolean> {
    const { results: profiles } = await this.db
      .prepare("SELECT id FROM profiles WHERE owner_id = ?")
      .bind(ownerId)
      .all<{ id: string }>();

    if (profiles && profiles.length > 0) {
      for (const p of profiles) {
        await this.deleteByProfile(p.id, chunkSize, yieldSleepMs);
      }
    }
    return true;
  }

  /**
   * Manually cleans up logs older than a given timestamp for a specific profile in bounded batches.
   *
   * @param profileId - Profile identifier.
   * @param olderThanTimestamp - Unix epoch timestamp threshold in seconds.
   * @param maxRows - Maximum number of raw log rows to delete (defaults to LOG_CLEANUP_CHUNK_SIZE or 2500).
   * @returns Total number of rows deleted.
   */
  async cleanup(profileId: string, olderThanTimestamp: number, maxRows?: number): Promise<number> {
    const limit = maxRows ?? this.getChunkSize();
    let totalDeleted = 0;
    const batchSize = Math.min(this.getChunkSize(), limit);
    while (totalDeleted < limit) {
      const currentBatch = Math.min(batchSize, limit - totalDeleted);
      const result = await this.db.prepare(`
        DELETE FROM logs WHERE (profile_id, timestamp, id) IN (
          SELECT profile_id, timestamp, id FROM logs WHERE profile_id = ? AND timestamp < ? LIMIT ?
        )
      `)
        .bind(profileId, olderThanTimestamp, currentBatch)
        .run();
      const count = result.meta.changes || 0;
      totalDeleted += count;
      if (count < currentBatch) {
        break;
      }
    }
    if (totalDeleted > 0) clearBlockLogMarksFor([profileId], olderThanTimestamp);
    return totalDeleted;
  }
}
