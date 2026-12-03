import { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { SystemSettingsModel } from "../systemSettings";
import { ResolutionLog } from "../../types";
import {
  destCountryCodeExpr,
  destCountryNameExpr,
  destIspExpr,
  hasDestCountryExpr,
  hasDestIspExpr
} from "./geoSql";

/** One pre-aggregated hourly_rollups row delta (added to the stored count on conflict). */
export interface RollupItem {
  profileId: string;
  metricType: string;
  hourTimestamp: number;
  key: string;
  subKey: string;
  accessPointId: string;
  count: number;
}

/** Rollups only have hour granularity, so they are used for ranges of at least this many seconds. */
export const ROLLUP_MIN_SPAN_SEC = 86400;

/**
 * How long the minute buckets of cache hits (`hit_*` metrics) are kept. They only exist to make the two
 * partial edge hours of a window exact (and to answer windows under 24h), so they are needed for little
 * more than a day, unlike the hourly rollups that follow the profile's log retention.
 * 26h = the 24h range (24h + up to a minute of alignment) + the hour a reader may still be using + 1h guard.
 */
export const HIT_RETENTION_SEC = 26 * 3600;

/** Hits-metric rows older than this are deleted. Hour-aligned, so a whole hour of minutes goes at once. */
export function hitRetentionCutoff(nowSec: number = Math.floor(Date.now() / 1000)): number {
  return Math.floor((nowSec - HIT_RETENTION_SEC) / 3600) * 3600;
}

/**
 * Oldest instant whose minute buckets can be relied on. One hour above the retention cutoff, so a query
 * never depends on an hour that a cleanup (possibly with a slightly different clock) is deleting right now.
 * A window edge below this is "in the deleted zone": see `planRollupQuery` / `planHitRange`.
 */
export function minuteDataFloor(nowSec: number = Math.floor(Date.now() / 1000)): number {
  return hitRetentionCutoff(nowSec) + 3600;
}

/** Clock drift tolerated between a relative range's `until` (taken at request start) and the planner's `now`. */
export const LIVE_SLACK_SEC = 5;

/**
 * Whether a window ending at `until` owns the whole current hour ("live" window).
 * `until` of a relative range is the clock at request start, so a few seconds of slack separate it from `nowSec`.
 * A custom end is aligned to the last second of a minute (:59, see alignRangeToMinutes) and is a real boundary the
 * user chose: it only counts as "now" once it really is in the future, otherwise events after it would be added.
 */
export function isLiveEnd(until: number, nowSec: number): boolean {
  const currentHour = Math.floor(nowSec / 3600) * 3600;
  const slack = until % 60 === 59 ? 0 : LIVE_SLACK_SEC;
  return until >= nowSec - slack && until >= currentHour;
}

/** What an analytics answer really covers, compared to the window that was asked for. */
export interface AnalyticsWindowInfo {
  /** True when the answer covers a different (whole-hour) window than the requested one. */
  aligned: boolean;
  /** True when no exact answer exists at all: the window is too old and holds no whole hour. */
  tooOld: boolean;
  /** First / last second actually covered. Both null when `tooOld`. */
  alignedSince: number | null;
  alignedUntil: number | null;
}

/**
 * Describes the window `planRollupQuery` answers for [since, until], without touching the database.
 * Same rules as the planner: an edge below `minuteDataFloor` can only be answered in whole hours.
 * (If a profile has no rollups at all the planner falls back to raw logs; that case is exact and not reported.)
 */
export function describeAnalyticsWindow(
  since: number,
  until: number,
  nowSec: number = Math.floor(Date.now() / 1000)
): AnalyticsWindowInfo {
  const minuteFloor = minuteDataFloor(nowSec);
  if (since >= minuteFloor) {
    return { aligned: false, tooOld: false, alignedSince: since, alignedUntil: until };
  }
  const from = Math.ceil(since / 3600) * 3600;
  const currentHour = Math.floor(nowSec / 3600) * 3600;
  const live = isLiveEnd(until, nowSec);
  const windowEnd = live ? currentHour + 3600 : Math.floor((until + 1) / 3600) * 3600;
  if (windowEnd <= from) {
    return { aligned: true, tooOld: true, alignedSince: null, alignedUntil: null };
  }
  // The tail [windowEnd, until] stays exact while it lies inside the minute-data zone.
  const alignedUntil = live || until >= minuteFloor ? until : windowEnd - 1;
  return { aligned: from !== since || alignedUntil !== until, tooOld: false, alignedSince: from, alignedUntil };
}

/** UTC day length in seconds. */
const DAY_SEC = 86400;
/** A daily segment must span at least this many whole days to be worth an extra UNION branch. */
const DAILY_MIN_SPAN_SEC = 2 * DAY_SEC;
/** Default: days only get compacted once they ended this long ago, so late flushes have landed (env DAILY_ROLLUP_LAG_HOURS). */
export const DAILY_COMPACT_LAG_SEC = 3 * 3600;
/** Metric types folded into daily_rollups (the ones with many keys per hour; `action` has two keys). */
/** Default days folded per profile before the next profile gets its turn (env DAILY_ROLLUP_DAYS_PER_PASS). */
export const DAILY_DAYS_PER_PASS = 2;
export const DAILY_METRIC_TYPES = ["domain", "client", "dest", "isp"] as const;

/** One table/column/range slice of a rollup window; `to` is exclusive. */
export interface RollupSegment {
  table: "hourly_rollups" | "daily_rollups";
  col: "hour_timestamp" | "day_timestamp";
  from: number;
  to: number;
}

/**
 * Splits the hour window [from, to) of a RollupPlan into hourly slices at the edges and one daily slice of
 * whole UTC days in the middle, restricted to days already compacted (`dailyUntil`, exclusive).
 * Without enough compacted days it returns the single hourly segment, i.e. the old behaviour.
 */
export function rollupSegments(from: number, to: number, dailyUntil: number): RollupSegment[] {
  const hourly = (f: number, t: number): RollupSegment => ({ table: "hourly_rollups", col: "hour_timestamp", from: f, to: t });
  const dFrom = Math.ceil(from / DAY_SEC) * DAY_SEC;
  const dTo = Math.min(Math.floor(to / DAY_SEC) * DAY_SEC, dailyUntil);
  if (!(dTo - dFrom >= DAILY_MIN_SPAN_SEC)) return [hourly(from, to)];
  const segs: RollupSegment[] = [];
  if (from < dFrom) segs.push(hourly(from, dFrom));
  segs.push({ table: "daily_rollups", col: "day_timestamp", from: dFrom, to: dTo });
  if (dTo < to) segs.push(hourly(dTo, to));
  return segs;
}

/** Where a ranged analytics query reads from: rollup hours, plus raw logs for any uncovered tail. */
export interface RollupPlan {
  /** Rollup rows with `hour_timestamp >= rollupFrom AND hour_timestamp < rollupTo`. */
  rollupFrom: number;
  rollupTo: number;
  /** Uncovered head slice [since, rollupFrom - 1], or null when `since` is already hour-aligned. */
  head: { from: number; to: number } | null;
  /** Uncovered tail slice [rollupEnd, until] of a window that ended in the past (never set for a live window). */
  tail: { from: number; to: number } | null;
  /** Raw log rows with `timestamp >= from AND timestamp <= to`, or null when rollups cover everything. */
  raw: { from: number; to: number } | null;
}

/**
 * Decides how to answer an analytics query over [since, until] from hourly_rollups.
 *
 * Rollups are written live (cache hits and logged queries, including the current hour) and can only
 * be summed in whole hours. Summing whole hours around a sub-hour boundary over-counts, which made
 * 10M and 1H return the very same hour total. So:
 *  - ranges shorter than 24h return null: callers must query the raw logs with the exact boundaries;
 *  - otherwise the lower edge is snapped UP to the next full hour (never counting data before
 *    `since`), and the upper edge includes the current (live) hour or stops at the last full hour
 *    that ends before `until`.
 *
 * Partial edge hours (head/tail) are made exact with raw logs + the minute buckets of cache hits, but those
 * buckets are deleted after HIT_RETENTION_SEC. An edge that lies below `minuteDataFloor` therefore cannot be
 * exact any more (raw logs alone would miss the hits), so the window is aligned to whole hours instead:
 *  - `since` below the floor: no head; the window starts at the next full hour;
 *  - `until` below the floor (a window that ended long ago): no tail; the window ends at the last full hour;
 *  - a range of ANY length whose start is below the floor is answered from the rollups (never from raw logs),
 *    and one with no full hour inside returns an empty plan (zero rows), not a partial raw count.
 *
 * @param since - Range start (unix seconds).
 * @param until - Range end (unix seconds).
 * @param latestRollupHour - Newest hour_timestamp present for the metric, or null if none.
 * @param nowSec - Current time (unix seconds), injectable for tests.
 * @returns A plan, or null when the raw logs must answer the whole range.
 */
export function planRollupQuery(
  since: number,
  until: number,
  latestRollupHour: number | null,
  nowSec: number = Math.floor(Date.now() / 1000)
): RollupPlan | null {
  if (latestRollupHour === null) return null;
  const minuteFloor = minuteDataFloor(nowSec);
  const minutesKept = since >= minuteFloor;
  if (minutesKept && until - since < ROLLUP_MIN_SPAN_SEC) return null;

  const rollupFrom = Math.ceil(since / 3600) * 3600;
  const currentHour = Math.floor(nowSec / 3600) * 3600;
  // A window ending at "now" owns the whole live hour (nothing exists after now). Any other window ends at the
  // last full hour inside it, and the remainder [windowEnd, until] becomes the exact tail.
  const live = isLiveEnd(until, nowSec);
  const windowEnd = live ? currentHour + 3600 : Math.floor((until + 1) / 3600) * 3600;
  // Aligned to whole hours and not one of them inside: nothing can be answered exactly, so answer "nothing".
  if (!minutesKept && windowEnd <= rollupFrom) {
    return { rollupFrom: 0, rollupTo: 0, head: null, tail: null, raw: null };
  }
  const rollupTo = Math.min(windowEnd, latestRollupHour + 3600);
  if (rollupTo <= rollupFrom) return null;

  const head = since < rollupFrom && minutesKept ? { from: since, to: rollupFrom - 1 } : null;
  const tail = !live && until >= windowEnd && windowEnd >= minuteFloor ? { from: windowEnd, to: until } : null;
  const rawFrom = rollupTo;
  const rawTo = Math.min(until, windowEnd - 1);
  return {
    rollupFrom,
    rollupTo,
    head,
    tail,
    raw: rawFrom <= rawTo ? { from: rawFrom, to: rawTo } : null
  };
}

/**
 * Snaps an analytics window to whole minutes. Cache hits are only bucketed per minute, so a window that
 * starts or ends inside a minute can only be approximated for them; with whole-minute edges the log rows
 * (exact to the second) and the hit buckets describe exactly the same window.
 *
 * The start is always floored to the minute (for a relative range this equals `floor(now/60)*60 - span`).
 * A custom end is moved to the last second of its minute; a relative end stays at "now".
 */
export function alignRangeToMinutes(
  since: number,
  until: number,
  customEnd: boolean
): { since: number; until: number } {
  return {
    since: Math.floor(since / 60) * 60,
    until: customEnd ? Math.floor(until / 60) * 60 + 59 : until
  };
}

/**
 * Minute buckets of cache hits (`hit_*` rollup metrics) to add to the raw log rows of a SHORT range
 * (under 24h), where hourly rollups are too coarse. Returns null for long ranges, which are
 * answered from the hourly rollups instead (those already contain the hits), and for ranges that start
 * below `minuteDataFloor`, whose minute buckets have been deleted.
 * The lower edge is snapped up to the next whole minute.
 */
export function planHitRange(
  since: number,
  until: number,
  nowSec: number = Math.floor(Date.now() / 1000)
): { from: number; to: number } | null {
  if (until - since >= ROLLUP_MIN_SPAN_SEC) return null;
  // Minute buckets of that age are already deleted: there is nothing to add to the raw rows.
  if (since < minuteDataFloor(nowSec)) return null;
  return { from: Math.ceil(since / 60) * 60, to: until };
}

const rowRollupsState = new WeakMap<object, boolean>();

/**
 * True when the exact row-count rollups ('row' metric, migration 0074) are maintained (log flush + delete trigger) in this
 * database. Without the delete trigger (migration 0074) those rows would be missing or stale, so counters and the device filter of the
 * Query Logs list fall back to the raw logs. The answer is cached per database: migrations run at start-up, before
 * any query.
 */
export async function rowRollupsReady(db: D1Database): Promise<boolean> {
  const known = rowRollupsState.get(db);
  if (known !== undefined) return known;
  try {
    const row = await db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_logs_row_rollup_del' LIMIT 1")
      .first<{ ok: number }>();
    const ready = !!row;
    rowRollupsState.set(db, ready);
    return ready;
  } catch {
    return false;
  }
}

/**
 * Model responsible for maintaining and computing hourly rollups
 * across resolution logs, clients, destinations, and domains in a unified table.
 */
export class LogAggregationModel {
  private tablesEnsured = false;

  constructor(private readonly db: D1Database) {}

  /**
   * Automatically creates the unified hourly_rollups table if it does not exist yet.
   * Self-heals environments (such as Turso on Cloudflare Workers) where build-time D1 migrations
   * do not execute against the remote Turso database.
   */
  async ensureRollupTables(): Promise<void> {
    if (this.tablesEnsured) return;
    if (typeof this.db.exec !== 'function') return;
    try {
      await this.db.exec(`
        CREATE TABLE IF NOT EXISTS hourly_rollups (
            profile_id TEXT NOT NULL,
            metric_type TEXT NOT NULL,
            hour_timestamp INTEGER NOT NULL,
            key TEXT NOT NULL,
            sub_key TEXT NOT NULL DEFAULT '',
            access_point_id TEXT NOT NULL DEFAULT '',
            count INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (
                profile_id,
                metric_type,
                hour_timestamp,
                key,
                sub_key,
                access_point_id
            )
        ) WITHOUT ROWID;
      `);
      this.tablesEnsured = true;
    } catch (e: any) {
      console.warn("[LogAggregationModel] ensureRollupTables notice:", e.message || e);
    }
  }

  /**
   * Generates atomic UPSERT statements for in-flight log micro-batches.
   * Aggregates occurrences in-memory by (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id)
   * to drastically reduce database write row count.
   *
   * @param logs - Array of raw resolution logs.
   * @returns Array of D1PreparedStatements to be committed atomically with log batch.
   */
  createRollupUpsertStatements(
    logs: ResolutionLog[]
  ): D1PreparedStatement[] {
    if (!logs || logs.length === 0) return [];

    const map = new Map<string, RollupItem>();
    const bump = (item: RollupItem): void => {
      const k = `${item.profileId}|${item.metricType}|${item.hourTimestamp}|${item.key}|${item.subKey}|${item.accessPointId}`;
      const existing = map.get(k);
      if (existing) {
        existing.count += item.count;
      } else {
        map.set(k, item);
      }
    };

    for (const log of logs) {
      if (!log.profile_id) continue;
      const hourTs = Math.floor(log.timestamp / 3600) * 3600;
      const apId = log.access_point_id || '';

      // 0. Exact row count of the logs table (not the same as 'action', which also counts cache hits).
      //    Subtracted again by the delete trigger of migration 0074 when the row leaves the table.
      if (log.action) {
        bump({
          profileId: log.profile_id,
          metricType: 'row',
          hourTimestamp: hourTs,
          key: log.action,
          subKey: '',
          accessPointId: apId,
          count: 1
        });
      }

      // 1. Action metric (for traffic summary and trend)
      if (log.action) {
        bump({
          profileId: log.profile_id,
          metricType: 'action',
          hourTimestamp: hourTs,
          key: log.action,
          subKey: '',
          accessPointId: apId,
          count: 1
        });
      }

      // 2. Domain metric (for top allowed and blocked domains)
      if (log.domain) {
        bump({
          profileId: log.profile_id,
          metricType: 'domain',
          hourTimestamp: hourTs,
          key: log.domain,
          subKey: log.action || '',
          accessPointId: apId,
          count: 1
        });
      }

      // 3. Client IP & geo country metric (for client device analytics)
      if (log.client_ip) {
        bump({
          profileId: log.profile_id,
          metricType: 'client',
          hourTimestamp: hourTs,
          key: log.client_ip,
          subKey: log.geo_country || '',
          accessPointId: apId,
          count: 1
        });
      }

      // 4. Destination country & ISP metrics (for geo/ISP analytics)
      let destCode = log.dest_country_code || '';
      let destCountry = log.dest_country || '';
      let destIsp = log.dest_isp || '';
      if ((!destCode || !destIsp) && log.dest_geoip && log.dest_geoip.startsWith('{')) {
        try {
          const parsed = JSON.parse(log.dest_geoip);
          if (!destCode) {
            if (parsed.country_code) {
              destCode = parsed.country_code;
              destCountry = parsed.country || destCountry;
            } else if (parsed.anycast) {
              destCode = 'ANYCAST';
              destCountry = 'Anycast';
            }
          }
          if (!destIsp) {
            destIsp = parsed.isp || parsed.org || '';
          }
        } catch {}
      }

      const codeUpper = destCode ? destCode.toUpperCase() : '';
      if (codeUpper) {
        bump({
          profileId: log.profile_id,
          metricType: 'dest',
          hourTimestamp: hourTs,
          key: codeUpper,
          subKey: destCountry,
          accessPointId: apId,
          count: 1
        });
      }
      if (destIsp) {
        bump({
          profileId: log.profile_id,
          metricType: 'isp',
          hourTimestamp: hourTs,
          key: destIsp,
          subKey: codeUpper,
          accessPointId: apId,
          count: 1
        });
      }
    }

    return this.createUpsertStatementsFromItems(map.values());
  }

  /**
   * Builds atomic `count = count + n` UPSERT statements for already aggregated rollup deltas.
   * Shared by the log flush path (cache misses) and the in-memory cache-hit counter flush,
   * so both land on exactly the same hourly_rollups keys.
   *
   * @param items - Rollup deltas keyed by (profile, metric, hour, key, sub_key, access point).
   * @returns Array of D1PreparedStatements.
   */
  createUpsertStatementsFromItems(items: Iterable<RollupItem>): D1PreparedStatement[] {
    const statements: D1PreparedStatement[] = [];
    for (const item of items) {
      if (item.count <= 0) continue;
      statements.push(
        this.db.prepare(`
          INSERT INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id)
          DO UPDATE SET count = count + excluded.count
        `).bind(
          item.profileId,
          item.metricType,
          item.hourTimestamp,
          item.key,
          item.subKey,
          item.accessPointId,
          item.count
        )
      );
    }
    return statements;
  }

  /**
   * Exclusive end (UTC midnight) of the days already folded into daily_rollups for a profile; 0 when none, or
   * when the daily tables do not exist (older schema): readers then use hourly_rollups only.
   */
  async getDailyCompactedUntil(profileId: string): Promise<number> {
    try {
      const row = await this.db
        .prepare("SELECT compacted_until FROM rollup_daily_state WHERE profile_id = ?")
        .bind(profileId)
        .first<{ compacted_until: number }>();
      return row?.compacted_until ?? 0;
    } catch {
      return 0;
    }
  }

  /**
   * Moves the daily pointer of every profile back to the UTC midnight at or before `fromSec`, so the days from
   * there on are no longer read from daily_rollups and the cron folds them again (the fold REPLACES rows, so
   * this is safe to repeat). Call it whenever hourly_rollups of an already compacted day may have changed
   * (backfill, manual repair). Without the daily tables (older schema) it does nothing.
   */
  async invalidateDailyFrom(fromSec: number, profileId?: string): Promise<void> {
    const day = Math.floor(fromSec / DAY_SEC) * DAY_SEC;
    try {
      if (profileId) {
        await this.db
          .prepare("UPDATE rollup_daily_state SET compacted_until = ? WHERE profile_id = ? AND compacted_until > ?")
          .bind(day, profileId, day)
          .run();
      } else {
        await this.db
          .prepare("UPDATE rollup_daily_state SET compacted_until = ? WHERE compacted_until > ?")
          .bind(day, day)
          .run();
      }
    } catch {
      // daily tables absent on an older schema
    }
  }

  /**
   * Folds closed UTC days of hourly_rollups into daily_rollups, one profile/day/metric statement at a time, off
   * the DNS write path (called from the cleanup cron). Each statement REPLACES the day's rows with the sum of
   * the hourly rows, so a rerun after a crash gives the same result; the pointer only moves once all metrics of
   * the day are written.
   *
   * Works like log cleanup: by default (`batchLimit` 0) it runs until no closed day is left, in small statements
   * with `yield` after each one. A positive `batchLimit` caps the (profile, day) units of one run; the rest is
   * folded by the next runs.
   *
   * Profiles are served round-robin, at most DAILY_DAYS_PER_PASS days each per pass, so one profile with a long
   * backlog does not hold back the others.
   *
   * @returns number of (profile, day) units completed.
   */
  async compactDailyRollups(
    nowSec: number = Math.floor(Date.now() / 1000),
    options: { batchLimit?: number; daysPerPass?: number; lagSec?: number; yield?: () => Promise<void> } = {}
  ): Promise<number> {
    const batchLimit = Math.max(0, Math.floor(options.batchLimit ?? 0));
    const daysPerPass = Math.max(1, Math.floor(options.daysPerPass ?? DAILY_DAYS_PER_PASS));
    const lagSec = Math.max(0, options.lagSec ?? DAILY_COMPACT_LAG_SEC);
    const closedUntil = Math.floor((nowSec - lagSec) / DAY_SEC) * DAY_SEC;
    let units = 0;
    try {
      const { results: profiles } = await this.db
        .prepare("SELECT id AS profile_id FROM profiles")
        .all<{ profile_id: string }>();

      /** First day still to fold for a profile, or null when it has no hourly data to fold. */
      const firstDay = async (profileId: string): Promise<number | null> => {
        const pointer = await this.getDailyCompactedUntil(profileId);
        if (pointer > 0) return pointer;
        let earliest: number | null = null;
        for (const metric of DAILY_METRIC_TYPES) {
          const r = await this.db
            .prepare("SELECT MIN(hour_timestamp) AS t FROM hourly_rollups WHERE profile_id = ? AND metric_type = ?")
            .bind(profileId, metric)
            .first<{ t: number | null }>();
          if (r?.t != null && (earliest === null || r.t < earliest)) earliest = r.t;
        }
        return earliest === null ? null : Math.floor(earliest / DAY_SEC) * DAY_SEC;
      };

      const cursor = new Map<string, number>();
      let active = (profiles ?? []).map((p) => p.profile_id);
      while (active.length > 0) {
        const stillBehind: string[] = [];
        for (const profileId of active) {
          let day = cursor.get(profileId);
          if (day === undefined) {
            const first = await firstDay(profileId);
            if (first === null) continue;
            day = first;
          }
          let done = 0;
          while (day < closedUntil && done < daysPerPass) {
            if (batchLimit > 0 && units >= batchLimit) return units;
            for (const metric of DAILY_METRIC_TYPES) {
              await this.db
                .prepare(
                  `INSERT INTO daily_rollups (profile_id, metric_type, day_timestamp, key, sub_key, access_point_id, count)
                   SELECT profile_id, metric_type, ?, key, sub_key, access_point_id, SUM(count)
                   FROM hourly_rollups
                   WHERE profile_id = ? AND metric_type = ? AND hour_timestamp >= ? AND hour_timestamp < ?
                   GROUP BY key, sub_key, access_point_id
                   ON CONFLICT (profile_id, metric_type, day_timestamp, key, sub_key, access_point_id)
                   DO UPDATE SET count = excluded.count`
                )
                .bind(day, profileId, metric, day, day + DAY_SEC)
                .run();
              if (options.yield) await options.yield();
            }
            day += DAY_SEC;
            await this.db
              .prepare(
                "INSERT INTO rollup_daily_state (profile_id, compacted_until) VALUES (?, ?) ON CONFLICT (profile_id) DO UPDATE SET compacted_until = excluded.compacted_until"
              )
              .bind(profileId, day)
              .run();
            units++;
            done++;
          }
          cursor.set(profileId, day);
          if (day < closedUntil) stillBehind.push(profileId);
        }
        active = stillBehind;
      }
    } catch (e: any) {
      console.error("[LogAggregationModel] compactDailyRollups failed:", e.message || e);
    }
    return units;
  }

  /**
   * Retrieves the latest completed hour timestamp aggregated in hourly_rollups for a profile and metric.
   *
   * @param profileId - Profile identifier.
   * @param metricType - Optional metric type ('action', 'domain', 'client', 'dest'). Defaults to 'action'.
   * @returns The latest hour timestamp, or null if no rollups exist.
   */
  async getLatestRollupHour(profileId: string, metricType = 'action'): Promise<number | null> {
    try {
      const row = await this.db.prepare(
        "SELECT MAX(hour_timestamp) as max_hour FROM hourly_rollups WHERE profile_id = ? AND metric_type = ?"
      ).bind(profileId, metricType).first<{ max_hour: number | null }>();
      return row?.max_hour ?? null;
    } catch {
      await this.ensureRollupTables();
      return null;
    }
  }

  /**
   * Retrieves the latest completed hour timestamp aggregated in hourly_rollups for clients.
   */
  async getLatestClientRollupHour(profileId: string): Promise<number | null> {
    return this.getLatestRollupHour(profileId, 'client');
  }

  /**
   * Retrieves the latest completed hour timestamp aggregated in hourly_rollups for destinations.
   */
  async getLatestDestinationRollupHour(profileId: string): Promise<number | null> {
    return this.getLatestRollupHour(profileId, 'dest');
  }

  /**
   * Retrieves the latest completed hour timestamp aggregated in hourly_rollups for destination ISPs.
   */
  async getLatestIspRollupHour(profileId: string): Promise<number | null> {
    return this.getLatestRollupHour(profileId, 'isp');
  }

  /**
   * Retrieves the latest completed hour timestamp aggregated in hourly_rollups for domains.
   */
  async getLatestDomainRollupHour(profileId: string): Promise<number | null> {
    return this.getLatestRollupHour(profileId, 'domain');
  }

  /**
   * Aggregates completed hours of raw logs into the unified hourly_rollups table.
   * Runs in the background during hourly cron maintenance (or on-demand).
   *
   * @param sinceSec - Optional start timestamp. If omitted, bridges from system_settings or defaults to preceding hour.
   * @param untilSec - Optional end timestamp. Defaults to start of current hour (only completed hours).
   * @param minDomainCount - Minimum query count threshold for domain rollups (default 1).
   * @returns Total number of rollup records inserted or updated.
   */
  async aggregateHourlyRollups(
    sinceSec?: number,
    untilSec?: number,
    minDomainCount = 1
  ): Promise<number> {
    await this.ensureRollupTables();
    const now = Math.floor(Date.now() / 1000);
    const currentHourStart = Math.floor(now / 3600) * 3600;
    const effectiveUntil = untilSec !== undefined ? Math.min(untilSec, currentHourStart) : currentHourStart;

    let effectiveSince = sinceSec;
    const systemSettings = new SystemSettingsModel(this.db);

    if (effectiveSince === undefined) {
      const lastAggregatedStr = await systemSettings.get("last_hourly_rollup_timestamp");
      if (lastAggregatedStr) {
        const lastHour = parseInt(lastAggregatedStr, 10);
        if (!isNaN(lastHour) && lastHour > 0) {
          effectiveSince = Math.max(lastHour, effectiveUntil - 86400);
        }
      }
      if (effectiveSince === undefined) {
        effectiveSince = Math.max(0, effectiveUntil - 3600);
      }
    }

    if (effectiveSince >= effectiveUntil) {
      return 0;
    }

    try {
      const { results: profiles } = await this.db.prepare(
        "SELECT id FROM profiles"
      ).all<{ id: string }>();

      if (!profiles || profiles.length === 0) {
        await systemSettings.set("last_hourly_rollup_timestamp", String(effectiveUntil));
        return 0;
      }

      let totalAggregatedRows = 0;

      // Process profile-by-profile to guarantee clustered index range seeks (profile_id, timestamp)
      // and completely eliminate whole-table full scans on logs.
      for (const profile of profiles) {
        const statements: D1PreparedStatement[] = [
          // 1. Action rollups
          this.db.prepare(`
            INSERT INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count)
            SELECT
                ?,
                'action',
                (timestamp / 3600) * 3600 AS hour_timestamp,
                action,
                '',
                COALESCE(access_point_id, ''),
                COUNT(*) AS count
            FROM logs
            WHERE profile_id = ? AND timestamp >= ? AND timestamp < ?
            GROUP BY (timestamp / 3600) * 3600, action, COALESCE(access_point_id, '')
            ON CONFLICT (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id)
            DO UPDATE SET count = count + excluded.count
          `).bind(profile.id, profile.id, effectiveSince, effectiveUntil),

          // 2. Client IP & Country rollups
          this.db.prepare(`
            INSERT INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count)
            SELECT
                ?,
                'client',
                (timestamp / 3600) * 3600 AS hour_timestamp,
                client_ip,
                COALESCE(geo_country, ''),
                COALESCE(access_point_id, ''),
                COUNT(*) AS count
            FROM logs
            WHERE profile_id = ? AND timestamp >= ? AND timestamp < ?
              AND client_ip IS NOT NULL AND client_ip != ''
            GROUP BY (timestamp / 3600) * 3600, client_ip, COALESCE(geo_country, ''), COALESCE(access_point_id, '')
            ON CONFLICT (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id)
            DO UPDATE SET count = count + excluded.count
          `).bind(profile.id, profile.id, effectiveSince, effectiveUntil),

          // 3. Destination Country rollups
          this.db.prepare(`
            INSERT INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count)
            SELECT
                ?,
                'dest',
                (timestamp / 3600) * 3600 AS hour_timestamp,
                ${destCountryCodeExpr()} AS key,
                MAX(${destCountryNameExpr()}) AS sub_key,
                COALESCE(access_point_id, '') AS access_point_id,
                COUNT(*) AS count
            FROM logs
            WHERE profile_id = ? AND timestamp >= ? AND timestamp < ?
              AND ${hasDestCountryExpr()}
            GROUP BY (timestamp / 3600) * 3600,
                     ${destCountryCodeExpr()},
                     COALESCE(access_point_id, '')
            ON CONFLICT (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id)
            DO UPDATE SET count = count + excluded.count
          `).bind(profile.id, profile.id, effectiveSince, effectiveUntil),

          // 4. Domain rollups
          this.db.prepare(`
            INSERT INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count)
            SELECT
                ?,
                'domain',
                (timestamp / 3600) * 3600 AS hour_timestamp,
                domain,
                action,
                COALESCE(access_point_id, ''),
                COUNT(*) AS count
            FROM logs
            WHERE profile_id = ? AND timestamp >= ? AND timestamp < ?
              AND domain IS NOT NULL AND domain != ''
            GROUP BY (timestamp / 3600) * 3600, domain, action, COALESCE(access_point_id, '')
            HAVING COUNT(*) >= ?
            ON CONFLICT (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id)
            DO UPDATE SET count = count + excluded.count
          `).bind(profile.id, profile.id, effectiveSince, effectiveUntil, minDomainCount),

          // 5. Destination ISP rollups (key = ISP name, sub_key = uppercase country code or '')
          this.db.prepare(`
            INSERT INTO hourly_rollups (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id, count)
            SELECT
                ?,
                'isp',
                (timestamp / 3600) * 3600 AS hour_timestamp,
                ${destIspExpr()} AS key,
                COALESCE(${destCountryCodeExpr()}, '') AS sub_key,
                COALESCE(access_point_id, '') AS access_point_id,
                COUNT(*) AS count
            FROM logs
            WHERE profile_id = ? AND timestamp >= ? AND timestamp < ?
              AND ${hasDestIspExpr()}
            GROUP BY (timestamp / 3600) * 3600,
                     ${destIspExpr()},
                     COALESCE(${destCountryCodeExpr()}, ''),
                     COALESCE(access_point_id, '')
            ON CONFLICT (profile_id, metric_type, hour_timestamp, key, sub_key, access_point_id)
            DO UPDATE SET count = count + excluded.count
          `).bind(profile.id, profile.id, effectiveSince, effectiveUntil)
        ];

        const results = await this.db.batch(statements);
        for (const res of results) {
          totalAggregatedRows += res.meta.changes || 0;
        }
      }

      await systemSettings.set("last_hourly_rollup_timestamp", String(effectiveUntil));
      // This bridge ADDS to hourly rows of [effectiveSince, effectiveUntil): days already folded into
      // daily_rollups that it touched must be folded again.
      if (totalAggregatedRows > 0) await this.invalidateDailyFrom(effectiveSince);
      return totalAggregatedRows;
    } catch (e: any) {
      console.error("[LogAggregationModel] aggregateHourlyRollups failed:", e.message || e);
      return 0;
    }
  }
}
