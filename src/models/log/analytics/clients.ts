import { D1Database } from "@cloudflare/workers-types";
import { LogAggregationModel, planRollupQuery, planHitRange, rollupSegments } from "../aggregation";
import { fetchGeoIP, isLocalGeoReady, type GeoIP } from "../../../utils/geoip";
import { isPublicInternetIP } from "../../../utils/validator";
import { ClientCountResult } from "./types";

async function enrichClientsWithLocalGeo(rows: ClientCountResult[]): Promise<ClientCountResult[]> {
  if (!isLocalGeoReady() || rows.length === 0) return rows;

  const lookupMap = new Map<string, GeoIP | null>();
  const uniqueIps = Array.from(
    new Set(
      rows
        .map((r) => r.client_ip)
        .filter((ip) => ip && isPublicInternetIP(ip))
    )
  );

  await Promise.all(
    uniqueIps.map(async (ip) => {
      lookupMap.set(ip, await fetchGeoIP(ip).catch(() => null));
    })
  );

  return rows.map((row) => {
    const geo = lookupMap.get(row.client_ip);
    if (!geo) return row;
    return {
      ...row,
      geo_country: row.geo_country || (geo.country_code ? geo.country_code.toUpperCase() : geo.anycast ? "ANYCAST" : row.geo_country),
      ...(geo.city ? { city: geo.city } : {}),
      ...(geo.region ? { region: geo.region } : {}),
      ...(geo.country ? { country: geo.country } : {}),
      ...(geo.isp || geo.org ? { isp: geo.isp || geo.org } : {}),
      ...(geo.as ? { as: geo.as } : {}),
      ...(geo.as_domain ? { as_domain: geo.as_domain } : {}),
      ...(geo.confidence ? { confidence: geo.confidence } : {}),
      ...(geo.anycast ? { anycast: geo.anycast } : {}),
      ...(geo.proxy ? { proxy: geo.proxy } : {}),
    };
  });
}

/**
 * Handles client device and IP-level analytics.
 * Ranges of 24h or more use `hourly_rollups` (cache hits included, whole hours); shorter ranges
 * read the raw logs with exact boundaries.
 */
export class LogClientAnalytics {
  constructor(
    private readonly db: D1Database,
    private readonly aggregation?: LogAggregationModel
  ) {}

  /**
   * Retrieves top client IPs and locations for a given time range.
   *
   * @param profileId - Profile identifier.
   * @param since - Start timestamp in seconds.
   * @param until - End timestamp in seconds.
   * @param accessPointId - Optional device/access point ID.
   * @returns Array of top client records ordered by query count descending.
   */
  async getClients(
    profileId: string,
    since: number,
    until: number,
    accessPointId?: string
  ): Promise<ClientCountResult[]> {
    const rawWhere = (from: number, to: number) => {
      let where =
        "profile_id = ? AND timestamp >= ? AND timestamp <= ? AND client_ip IS NOT NULL AND client_ip != ''";
      const params: (string | number)[] = [profileId, from, to];
      if (accessPointId) {
        where += " AND access_point_id = ?";
        params.push(accessPointId);
      }
      return { where, params };
    };

    const plan = this.aggregation
      ? planRollupQuery(since, until, await this.aggregation.getLatestClientRollupHour(profileId))
      : null;

    if (!plan) {
      const { where, params } = rawWhere(since, until);
      const hits = this.aggregation ? planHitRange(since, until) : null;
      if (hits) {
        // Short range: exact log rows + minute buckets of cache hits.
        let hitWhere =
          "profile_id = ? AND metric_type = 'hit_client' AND hour_timestamp >= ? AND hour_timestamp <= ?";
        const hitParams: (string | number)[] = [profileId, hits.from, hits.to];
        if (accessPointId) {
          hitWhere += " AND access_point_id = ?";
          hitParams.push(accessPointId);
        }
        const { results } = await this.db
          .prepare(
            `SELECT client_ip, NULLIF(geo_country, '') as geo_country, SUM(count) as count FROM (
              SELECT client_ip, COALESCE(geo_country, '') as geo_country, COUNT(*) as count
              FROM logs WHERE ${where} GROUP BY client_ip, COALESCE(geo_country, '')
              UNION ALL
              SELECT key as client_ip, sub_key as geo_country, SUM(count) as count
              FROM hourly_rollups WHERE ${hitWhere} GROUP BY key, sub_key
            ) GROUP BY client_ip, geo_country ORDER BY count DESC LIMIT 20`
          )
          .bind(...params, ...hitParams)
          .all<ClientCountResult>();
        return enrichClientsWithLocalGeo(results);
      }
      const { results } = await this.db
        .prepare(
          `SELECT client_ip, geo_country, COUNT(*) as count FROM logs WHERE ${where} GROUP BY client_ip, geo_country ORDER BY count DESC LIMIT 20`
        )
        .bind(...params)
        .all<ClientCountResult>();
      return enrichClientsWithLocalGeo(results);
    }

    // Whole closed UTC days come from daily_rollups (1 row per key per day), the edges from hourly_rollups.
    const dailyUntil = this.aggregation ? await this.aggregation.getDailyCompactedUntil(profileId) : 0;
    const rollupParts = rollupSegments(plan.rollupFrom, plan.rollupTo, dailyUntil).map((seg) => {
      let where = `profile_id = ? AND metric_type = 'client' AND ${seg.col} >= ? AND ${seg.col} < ?`;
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
      (p) => `SELECT key as client_ip, sub_key as geo_country, count FROM ${p.table} WHERE ${p.where}`
    );
    const allParams: (string | number)[] = rollupParts.flatMap((p) => p.params);

    for (const seg of [plan.head, plan.tail]) {
      if (!seg) continue;
      const rawHead = rawWhere(seg.from, seg.to);
      const rawHeadSql = `SELECT client_ip, COALESCE(geo_country, '') as geo_country, COUNT(*) as count FROM logs WHERE ${rawHead.where} GROUP BY client_ip, COALESCE(geo_country, '')`;
      let hitHeadWhere =
        "profile_id = ? AND metric_type = 'hit_client' AND hour_timestamp >= ? AND hour_timestamp <= ?";
      const hitHeadParams: (string | number)[] = [profileId, Math.ceil(seg.from / 60) * 60, seg.to];
      if (accessPointId) {
        hitHeadWhere += " AND access_point_id = ?";
        hitHeadParams.push(accessPointId);
      }
      const hitHeadSql = `SELECT key as client_ip, sub_key as geo_country, SUM(count) as count FROM hourly_rollups WHERE ${hitHeadWhere} GROUP BY key, sub_key`;
      subqueries.push(rawHeadSql, hitHeadSql);
      allParams.push(...rawHead.params, ...hitHeadParams);
    }

    if (plan.raw) {
      const raw = rawWhere(plan.raw.from, plan.raw.to);
      subqueries.push(
        `SELECT client_ip, COALESCE(geo_country, '') as geo_country, COUNT(*) as count FROM logs WHERE ${raw.where} GROUP BY client_ip, COALESCE(geo_country, '')`
      );
      allParams.push(...raw.params);
    }

    if (subqueries.length === 1) {
      const { results } = await this.db
        .prepare(
          `SELECT key as client_ip, NULLIF(sub_key, '') as geo_country, SUM(count) as count
           FROM ${rollupParts[0].table} WHERE ${rollupWhere}
           GROUP BY key, sub_key ORDER BY count DESC LIMIT 20`
        )
        .bind(...rollupParams)
        .all<ClientCountResult>();
      return enrichClientsWithLocalGeo(results);
    }

    const { results } = await this.db
      .prepare(
        `SELECT client_ip, NULLIF(geo_country, '') as geo_country, SUM(count) as count FROM (
          ${subqueries.join(" UNION ALL ")}
        ) GROUP BY client_ip, geo_country ORDER BY count DESC LIMIT 20`
      )
      .bind(...allParams)
      .all<ClientCountResult>();
    return enrichClientsWithLocalGeo(results);
  }
}
