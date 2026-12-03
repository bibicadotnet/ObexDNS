import { D1Database } from "@cloudflare/workers-types";
import { LogAggregationModel, planRollupQuery, planHitRange, rollupSegments } from "../aggregation";
import {
  destCountryCodeExpr,
  destCountryNameExpr,
  destIspExpr,
  hasDestCountryExpr,
  hasDestIspExpr
} from "../geoSql";
import { DestinationCountResult, ISPCountResult } from "./types";

/**
 * Handles geographic destination country and ISP distribution analytics.
 * Ranges of 24h or more use `hourly_rollups` (cache hits included, whole hours); shorter ranges
 * read the raw logs with exact boundaries.
 */
export class LogDestinationAnalytics {
  constructor(
    private readonly db: D1Database,
    private readonly aggregation?: LogAggregationModel
  ) {}

  /**
   * Retrieves top destination countries for a given time range.
   *
   * @param profileId - Profile identifier.
   * @param since - Start timestamp in seconds.
   * @param until - End timestamp in seconds.
   * @param accessPointId - Optional device/access point ID.
   * @param limit - Maximum number of destinations to return (default 250).
   * @returns Array of destination country records ordered by query count descending.
   */
  async getDestinations(
    profileId: string,
    since: number,
    until: number,
    accessPointId?: string,
    limit = 250
  ): Promise<DestinationCountResult[]> {
    const destCodeExpr = destCountryCodeExpr();
    const destNameExpr = `MAX(${destCountryNameExpr()})`;

    const rawParts = (from: number, to: number) => {
      let where = `profile_id = ? AND timestamp >= ? AND timestamp <= ?
          AND ${hasDestCountryExpr()}`;
      const params: (string | number)[] = [profileId, from, to];
      if (accessPointId) {
        where += " AND access_point_id = ?";
        params.push(accessPointId);
      }
      const select = `SELECT ${destCodeExpr} as country_code, ${destNameExpr} as country, COUNT(*) as count FROM logs WHERE ${where} GROUP BY country_code`;
      return { select, params };
    };

    const plan = this.aggregation
      ? planRollupQuery(since, until, await this.aggregation.getLatestDestinationRollupHour(profileId))
      : null;

    if (!plan) {
      const raw = rawParts(since, until);
      const hits = this.aggregation ? planHitRange(since, until) : null;
      if (hits) {
        // Short range: exact log rows + minute buckets of cache hits.
        let hitWhere =
          "profile_id = ? AND metric_type = 'hit_dest' AND hour_timestamp >= ? AND hour_timestamp <= ?";
        const hitParams: (string | number)[] = [profileId, hits.from, hits.to];
        if (accessPointId) {
          hitWhere += " AND access_point_id = ?";
          hitParams.push(accessPointId);
        }
        const { results } = await this.db
          .prepare(
            `SELECT country_code, MAX(country) as country, SUM(count) as count FROM (
              ${raw.select}
              UNION ALL
              SELECT key as country_code, sub_key as country, SUM(count) as count
              FROM hourly_rollups WHERE ${hitWhere} GROUP BY key, sub_key
            ) WHERE country_code IS NOT NULL AND country_code != '' GROUP BY country_code ORDER BY count DESC LIMIT ${limit}`
          )
          .bind(...raw.params, ...hitParams)
          .all<DestinationCountResult>();
        return results;
      }
      const { results } = await this.db
        .prepare(`${raw.select} ORDER BY count DESC LIMIT ${limit}`)
        .bind(...raw.params)
        .all<DestinationCountResult>();
      return results;
    }

    // Whole closed UTC days come from daily_rollups (1 row per key per day), the edges from hourly_rollups.
    const dailyUntil = this.aggregation ? await this.aggregation.getDailyCompactedUntil(profileId) : 0;
    const rollupParts = rollupSegments(plan.rollupFrom, plan.rollupTo, dailyUntil).map((seg) => {
      let where = `profile_id = ? AND metric_type = 'dest' AND ${seg.col} >= ? AND ${seg.col} < ?`;
      const params: (string | number)[] = [profileId, seg.from, seg.to];
      if (accessPointId) {
        where += " AND access_point_id = ?";
        params.push(accessPointId);
      }
      return { table: seg.table, where, params };
    });
    const rollupWhere = rollupParts[0].where;
    const rollupParams = rollupParts[0].params;

    const subqueries: string[] = rollupParts.map(
      (p) => `SELECT key as country_code, sub_key as country, count FROM ${p.table} WHERE ${p.where}`
    );
    const allParams: (string | number)[] = rollupParts.flatMap((p) => p.params);

    for (const seg of [plan.head, plan.tail]) {
      if (!seg) continue;
      const rawHead = rawParts(seg.from, seg.to);
      let hitHeadWhere =
        "profile_id = ? AND metric_type = 'hit_dest' AND hour_timestamp >= ? AND hour_timestamp <= ?";
      const hitHeadParams: (string | number)[] = [profileId, Math.ceil(seg.from / 60) * 60, seg.to];
      if (accessPointId) {
        hitHeadWhere += " AND access_point_id = ?";
        hitHeadParams.push(accessPointId);
      }
      const hitHeadSql = `SELECT key as country_code, sub_key as country, SUM(count) as count FROM hourly_rollups WHERE ${hitHeadWhere} GROUP BY key, sub_key`;
      subqueries.push(rawHead.select, hitHeadSql);
      allParams.push(...rawHead.params, ...hitHeadParams);
    }

    if (plan.raw) {
      const rawTail = rawParts(plan.raw.from, plan.raw.to);
      subqueries.push(rawTail.select);
      allParams.push(...rawTail.params);
    }

    if (subqueries.length === 1) {
      const { results } = await this.db
        .prepare(
          `SELECT key as country_code, MAX(sub_key) as country, SUM(count) as count
           FROM ${rollupParts[0].table} WHERE ${rollupWhere}
           GROUP BY key ORDER BY count DESC LIMIT ${limit}`
        )
        .bind(...rollupParams)
        .all<DestinationCountResult>();
      return results;
    }

    const { results } = await this.db
      .prepare(
        `SELECT country_code, MAX(country) as country, SUM(count) as count FROM (
          ${subqueries.join(" UNION ALL ")}
        ) WHERE country_code != '' GROUP BY country_code ORDER BY count DESC LIMIT ${limit}`
      )
      .bind(...allParams)
      .all<DestinationCountResult>();
    return results;
  }

  /**
   * Retrieves ISP distribution for queries matching an optional country code.
   *
   * @param profileId - Profile identifier.
   * @param countryCode - Optional ISO 2-letter country code.
   * @param since - Start timestamp in seconds.
   * @param until - End timestamp in seconds.
   * @param accessPointId - Optional device filter.
   * @param limit - Maximum number of ISPs to return (default 250).
   * @returns Array of ISP count records.
   */
  async getISPByCountry(
    profileId: string,
    countryCode: string | undefined,
    since: number,
    until: number,
    accessPointId?: string,
    limit = 250
  ): Promise<ISPCountResult[]> {
    const normalizedCc = countryCode ? countryCode.trim().toUpperCase() : undefined;

    const rawParts = (from: number, to: number) => {
      let where = `profile_id = ? AND timestamp >= ? AND timestamp <= ?
          AND ${hasDestIspExpr()}`;
      const params: (string | number)[] = [profileId, from, to];
      if (normalizedCc) {
        where += ` AND ${destCountryCodeExpr()} = ?`;
        params.push(normalizedCc);
      }
      if (accessPointId) {
        where += " AND access_point_id = ?";
        params.push(accessPointId);
      }
      const select = `SELECT ${destIspExpr()} as name, COUNT(*) as count FROM logs WHERE ${where} GROUP BY name`;
      return { select, params };
    };

    const hitParts = (from: number, to: number) => {
      let where =
        "profile_id = ? AND metric_type = 'hit_isp' AND hour_timestamp >= ? AND hour_timestamp <= ?";
      const params: (string | number)[] = [profileId, from, to];
      if (normalizedCc) {
        where += " AND sub_key = ?";
        params.push(normalizedCc);
      }
      if (accessPointId) {
        where += " AND access_point_id = ?";
        params.push(accessPointId);
      }
      return {
        select: `SELECT key as name, SUM(count) as count FROM hourly_rollups WHERE ${where} GROUP BY key`,
        params
      };
    };

    const plan = this.aggregation
      ? planRollupQuery(since, until, await this.aggregation.getLatestIspRollupHour(profileId))
      : null;

    if (!plan) {
      const raw = rawParts(since, until);
      const hits = this.aggregation ? planHitRange(since, until) : null;
      if (hits) {
        const hitSub = hitParts(hits.from, hits.to);
        const { results } = await this.db
          .prepare(
            `SELECT name, SUM(count) as count FROM (
              ${raw.select}
              UNION ALL
              ${hitSub.select}
            ) WHERE name IS NOT NULL AND name != '' GROUP BY name ORDER BY count DESC LIMIT ${limit}`
          )
          .bind(...raw.params, ...hitSub.params)
          .all<{ name: string | null; count: number }>();
        return results.map((r) => ({ name: r.name || "Unknown", count: r.count }));
      }

      const { results } = await this.db
        .prepare(`${raw.select} ORDER BY count DESC LIMIT ${limit}`)
        .bind(...raw.params)
        .all<{ name: string | null; count: number }>();
      return results.map((r) => ({ name: r.name || "Unknown", count: r.count }));
    }

    if (plan.rollupFrom >= plan.rollupTo && !plan.head && !plan.tail && !plan.raw) {
      return [];
    }

    // Whole closed UTC days come from daily_rollups (1 row per key per day), the edges from hourly_rollups.
    const dailyUntil = this.aggregation ? await this.aggregation.getDailyCompactedUntil(profileId) : 0;
    const rollupParts =
      plan.rollupTo > plan.rollupFrom
        ? rollupSegments(plan.rollupFrom, plan.rollupTo, dailyUntil).map((seg) => {
            let where = `profile_id = ? AND metric_type = 'isp' AND ${seg.col} >= ? AND ${seg.col} < ?`;
            const params: (string | number)[] = [profileId, seg.from, seg.to];
            if (normalizedCc) {
              where += " AND sub_key = ?";
              params.push(normalizedCc);
            }
            if (accessPointId) {
              where += " AND access_point_id = ?";
              params.push(accessPointId);
            }
            return { table: seg.table, where, params };
          })
        : [];

    const subqueries: string[] = rollupParts.map((p) => `SELECT key as name, count FROM ${p.table} WHERE ${p.where}`);
    const allParams: (string | number)[] = rollupParts.flatMap((p) => p.params);

    for (const seg of [plan.head, plan.tail]) {
      if (!seg) continue;
      const rawHead = rawParts(seg.from, seg.to);
      const hitHead = hitParts(Math.ceil(seg.from / 60) * 60, seg.to);
      subqueries.push(rawHead.select, hitHead.select);
      allParams.push(...rawHead.params, ...hitHead.params);
    }

    if (plan.raw) {
      const rawTail = rawParts(plan.raw.from, plan.raw.to);
      subqueries.push(rawTail.select);
      allParams.push(...rawTail.params);
    }

    if (subqueries.length === 0) return [];

    if (subqueries.length === 1 && rollupParts.length === 1) {
      const { results } = await this.db
        .prepare(
          `SELECT key as name, SUM(count) as count
           FROM ${rollupParts[0].table} WHERE ${rollupParts[0].where}
           GROUP BY key ORDER BY count DESC LIMIT ${limit}`
        )
        .bind(...rollupParts[0].params)
        .all<{ name: string | null; count: number }>();
      return results.map((r) => ({ name: r.name || "Unknown", count: r.count }));
    }

    const { results } = await this.db
      .prepare(
        `SELECT name, SUM(count) as count FROM (
          ${subqueries.join(" UNION ALL ")}
        ) WHERE name IS NOT NULL AND name != '' GROUP BY name ORDER BY count DESC LIMIT ${limit}`
      )
      .bind(...allParams)
      .all<{ name: string | null; count: number }>();

    return results.map((r) => ({
      name: r.name || "Unknown",
      count: r.count
    }));
  }
}
