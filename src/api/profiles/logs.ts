import { Env, User, Profile, ProfileSettings, ExecutionContext } from "../../types";
import { LogModel } from "../../models/log";
import { cacheUtils } from "../../utils/cache";
import { handleProfileLogsWs } from "./logsWs";
import { scheduleSpaceReclaim } from "../../utils/dbMaintenance";
import { isServerfullEnv } from "../../utils/serverfullEnv";
import { pipelineCache } from "../../pipeline/cache";
import { alignRangeToMinutes, describeAnalyticsWindow } from "../../models/log/aggregation";
import { analyticsCachePolicy } from "../../utils/analyticsCache";
import { READ_PRIORITY, withReadContext } from "../../utils/readContext";
import { effectiveLogRetentionDays, resolveCustomRange, retentionThreshold, roleRetentionCap } from "../../utils/logRange";
import { envNumber } from "../../utils/envNumber";
import { checkRefreshCooldown, refreshCooldownResponse } from "../../utils/refreshCooldown";
import { fetchGeoIP, isLocalGeoReady } from "../../utils/geoip";
import { isIPv4, isIPv6 } from "../../utils/cidr";
import { isPublicInternetIP } from "../../utils/validator";
import { serializeSlimDestGeo } from "../../utils/destGeoSerialize";
import { yieldToEventLoop } from "../../utils/yieldToEventLoop";
import { isServerClientIp, maskLogEntryForServerLocation, resolveServerIdentity } from "../../utils/serverIdentity";

/**
 * Rows written with a local mmdb carry no `dest_geoip`: rebuilds it from the first public IP of the answer, the
 * same slim JSON that was stored before. `cache` (IP -> JSON) spares repeated lookups within one request.
 */
export async function rebuildDestGeo(answer: string | null | undefined, cache: Map<string, string>): Promise<string> {
  if (!answer) return "";
  const destIp = answer
    .split(",")
    .map((part) => part.trim())
    .find((part) => (isIPv4(part) || isIPv6(part)) && isPublicInternetIP(part));
  if (!destIp) return "";
  const hit = cache.get(destIp);
  if (hit !== undefined) return hit;
  const slim = serializeSlimDestGeo(await fetchGeoIP(destIp).catch(() => null));
  cache.set(destIp, slim);
  return slim;
}

/** Bounds of one windowed scan step of the Query Logs list (seconds); the client grows the window from 5 min to 1 h. */
const MIN_SCAN_WINDOW_SEC = 60;
const MAX_SCAN_WINDOW_SEC = 3600;

const jsonHeaders = { 'Content-Type': 'application/json' };

/** 400 for a custom range that cannot contain any log: rejected before any query runs. */
function invalidRangeResponse(error: string): Response {
  return new Response(JSON.stringify({ error }), { status: 400, headers: jsonHeaders });
}

/**
 * Retention that really applies to a profile: its own setting, capped by the owner's role limit
 * (NORMAL_USER_MAX_LOG_RETENTION_DAYS / ADMIN_USER_MAX_LOG_RETENTION_DAYS, themselves capped by
 * MAX_LOG_RETENTION_DAYS). Same rule as the settings PATCH and the cleanup job, so the range checks never
 * accept days that cleanup has already deleted. 0 = logging disabled.
 */
function profileRetentionDays(env: Env, user: User, profile: Profile): number {
  const global = envNumber(env.MAX_LOG_RETENTION_DAYS, 30);
  const cap = roleRetentionCap(user?.role, {
    global,
    normalUser: env.NORMAL_USER_MAX_LOG_RETENTION_DAYS === undefined || env.NORMAL_USER_MAX_LOG_RETENTION_DAYS === ''
      ? undefined : envNumber(env.NORMAL_USER_MAX_LOG_RETENTION_DAYS, Math.min(7, global)),
    admin: env.ADMIN_USER_MAX_LOG_RETENTION_DAYS === undefined || env.ADMIN_USER_MAX_LOG_RETENTION_DAYS === ''
      ? undefined : envNumber(env.ADMIN_USER_MAX_LOG_RETENTION_DAYS, global)
  });
  let settings: Partial<ProfileSettings>;
  try {
    settings = typeof profile.settings === 'string' ? JSON.parse(profile.settings || '{}') : (profile.settings || {});
  } catch {
    settings = {};
  }
  return effectiveLogRetentionDays(settings.log_retention_days, cap);
}

/**
 * Handle logs and analytics requests to /api/profiles/:id/logs and /api/profiles/:id/analytics
 */
export async function handleProfileLogsAndAnalyticsRequest(
  request: Request,
  env: Env,
  user: User,
  profile: Profile,
  pathParts: string[],
  ctx: ExecutionContext
): Promise<Response> {
  // Writes (delete) use the main connection; everything that only reads runs on the read-only worker processes
  // in serverfull mode (env.DB_READ), so a heavy report cannot stall DNS. Elsewhere DB_READ is absent.
  const logModel = new LogModel(env.DB, env);
  const readModel = env.DB_READ ? new LogModel(env.DB_READ, env) : logModel;
  // Urgency and cancellation of the read-worker queue: the client closing the connection (e.g. switching the
  // range) drops its queued queries. No effect when there is no pool.
  const reading = <T>(priority: number, fn: () => Promise<T>, signal: AbortSignal = request.signal): Promise<T> =>
    withReadContext({ priority, signal }, fn);
  const profileId = profile.id;

  // Handle Logs endpoint: /api/profiles/:id/logs
  if (pathParts[3] === 'logs') {
    // Handle WebSocket real-time streaming endpoint: /api/profiles/:id/logs/ws or Upgrade: websocket
    if (pathParts[4] === 'ws' || request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      return handleProfileLogsWs(request, env, user, profile, ctx);
    }

    if (request.method === 'DELETE') {
      await logModel.deleteByProfile(profileId);
      if (env.CF_ZONE_ID && env.CF_PURGE_TOKEN) {
        ctx.waitUntil(pipelineCache.purgeTags(env, [`analytics-${profileId}`]).catch(() => {}));
      }
      // Give the freed pages back to the disk in the background (never blocks DNS or this response).
      scheduleSpaceReclaim(env.DB, ctx);
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (request.method !== 'GET') {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const urlParams = new URL(request.url).searchParams;
    const range = urlParams.get('range') || '1h';
    const before = urlParams.get('before');
    const beforeIdParam = urlParams.get('before_id');
    const beforeId = beforeIdParam !== null && /^\d+$/.test(beforeIdParam) ? parseInt(beforeIdParam, 10) : undefined;
    const status = urlParams.get('status');
    const search = urlParams.get('search');
    const accessPointId = urlParams.get('access_point_id');
    const destCountry = urlParams.get('dest_country');
    const isp = urlParams.get('isp');
    const domain = urlParams.get('domain') || undefined;
    const recordType = urlParams.get('record_type') || undefined;
    const geoCountry = urlParams.get('geo_country') || undefined;
    const reason = urlParams.get('reason') || undefined;
    const startParam = urlParams.get('start');
    const endParam = urlParams.get('end');
    
    let since: number;
    let until = Math.floor(Date.now() / 1000);
    const logRetentionDays = profileRetentionDays(env, user, profile);

    if (logRetentionDays === 0) {
      if (pathParts.length > 4 && pathParts[4] !== 'export') {
        return new Response("Log Not Found", { status: 404 });
      }
      return new Response(JSON.stringify([]), { headers: { 'Content-Type': 'application/json' } });
    }

    const retentionFloor = retentionThreshold(logRetentionDays, until);

    if (startParam && endParam) {
      const custom = resolveCustomRange(startParam, endParam, logRetentionDays, until);
      if (!custom.ok) return invalidRangeResponse(custom.error);
      since = custom.since;
      until = custom.until;
    } else {
      since = until;
      switch (range) {
        case '10m': since -= 600; break;
        case '1h': since -= 3600; break;
        case '24h': since -= 86400; break;
        case '7d': since -= 604800; break;
        case '30d': since -= 2592000; break;
        default: since -= 3600; break;
      }
      since = Math.max(since, retentionFloor);
    }

    if (pathParts.length > 4) {
      const requestCache = typeof caches !== 'undefined' ? (caches as any).default : null;
      const serverIdentity = env.SERVERFULL_LOCATION?.trim()
        ? await resolveServerIdentity(env, new URL(request.url).hostname, requestCache).catch(() => null)
        : null;

      if (pathParts[4] === 'export') {
        const results = await reading(READ_PRIORITY.export, () => readModel.getLogs(profileId, {
          since,
          until,
          status: status || undefined,
          search: search || undefined,
          access_point_id: accessPointId || undefined,
          dest_country: destCountry || undefined,
          isp: isp || undefined,
          domain,
          record_type: recordType,
          geo_country: geoCountry,
          reason,
          export: true
        }));
        if (isLocalGeoReady()) {
          const geoCache = new Map<string, string>();
          for (let i = 0; i < results.length; i++) {
            const row = results[i];
            if (!row.dest_geoip) {
              const slim = await rebuildDestGeo(row.answer, geoCache);
              if (slim) row.dest_geoip = slim;
            }
            if (i % 250 === 249) await yieldToEventLoop();
          }
        }
        const masked = serverIdentity
          ? results.map((row) => maskLogEntryForServerLocation(row, serverIdentity))
          : results;
        return new Response(JSON.stringify(masked), { headers: { 'Content-Type': 'application/json' } });
      }

      const logId = parseInt(pathParts[4], 10);
      if (isNaN(logId)) {
        return new Response("Invalid Log ID", { status: 400 });
      }

      const timestampParam = urlParams.get('timestamp');
      const timestamp = timestampParam ? parseInt(timestampParam, 10) : undefined;

      const logDetail = await reading(READ_PRIORITY.logs, () => readModel.getLog(profileId, logId, timestamp));
      if (!logDetail) {
        return new Response("Log Not Found", { status: 404 });
      }
      let enrichedDetail = logDetail;
      if (
        isLocalGeoReady() &&
        logDetail.client_ip &&
        isPublicInternetIP(logDetail.client_ip) &&
        !(serverIdentity && isServerClientIp(logDetail.client_ip, serverIdentity))
      ) {
        const clientGeo = await fetchGeoIP(logDetail.client_ip).catch(() => null);
        if (clientGeo) {
          enrichedDetail = { ...logDetail, client_geoip: JSON.stringify(clientGeo) };
        }
      }
      if (isLocalGeoReady() && !enrichedDetail.dest_geoip) {
        const slim = await rebuildDestGeo(enrichedDetail.answer, new Map());
        if (slim) enrichedDetail = { ...enrichedDetail, dest_geoip: slim };
      }
      const responseDetail = serverIdentity
        ? maskLogEntryForServerLocation(enrichedDetail, serverIdentity)
        : enrichedDetail;
      return new Response(JSON.stringify(responseDetail), { headers: { 'Content-Type': 'application/json' } });
    }

    // Manual Refresh button: refused while the pause since the previous one is still running (REFRESH_COOLDOWN_SEC).
    // Only the first page counts; "load more" pages of the same refresh follow it.
    if (urlParams.get('fresh') === 'true' && !before) {
      const wait = checkRefreshCooldown(env, 'logs', user.id, profileId);
      if (wait > 0) return refreshCooldownResponse(wait);
    }

    let limit = parseInt(urlParams.get('limit') || '50', 10);
    if (isNaN(limit) || limit <= 0) {
      limit = 50;
    } else if (limit > 1000) {
      limit = 1000;
    }

    // Windowed scan (`window` = seconds): the filtered list is read one short time window at a time, newest first,
    // instead of one query over the whole range. A rare value costs a few small queries that each return at once,
    // not one long query that blocks until the oldest row has been checked. Each answer carries where it stopped:
    //   X-Logs-Cursor (+ X-Logs-Cursor-Id): pass back as before / before_id to continue;
    //   X-Logs-Complete: 1 when the whole range has been scanned.
    // Without `window` the response is the plain list, unchanged.
    const windowSec = parseInt(urlParams.get('window') || '', 10);
    const windowed = Number.isFinite(windowSec) && windowSec > 0;
    const winSize = windowed ? Math.min(MAX_SCAN_WINDOW_SEC, Math.max(MIN_SCAN_WINDOW_SEC, windowSec)) : 0;
    const upperExclusive = before ? parseInt(before) : until + 1;
    const lowerBound = windowed ? Math.max(since, upperExclusive - winSize) : since;

    const results = await reading(READ_PRIORITY.logs, () => readModel.getLogs(profileId, {
      since: lowerBound,
      until,
      status: status || undefined,
      search: search || undefined,
      before: windowed ? upperExclusive : (before ? parseInt(before) : undefined),
      beforeId: before ? beforeId : undefined,
      limit,
      access_point_id: accessPointId || undefined,
      dest_country: destCountry || undefined,
      isp: isp || undefined,
      domain,
      record_type: recordType,
      geo_country: geoCountry,
      reason
    }, windowed));
    const scanHeaders: Record<string, string> = {};
    if (windowed) {
      const full = results.length >= limit;
      const last = results[results.length - 1];
      scanHeaders['X-Logs-Cursor'] = String(full && last ? last.timestamp : lowerBound);
      if (full && last && last.id !== undefined) scanHeaders['X-Logs-Cursor-Id'] = String(last.id);
      scanHeaders['X-Logs-Complete'] = !full && lowerBound <= since ? '1' : '0';
    }
    const requestCache = typeof caches !== 'undefined' ? (caches as any).default : null;
    const serverIdentity = env.SERVERFULL_LOCATION?.trim()
      ? await resolveServerIdentity(env, new URL(request.url).hostname, requestCache).catch(() => null)
      : null;
    const maskedResults = serverIdentity
      ? results.map((row) => maskLogEntryForServerLocation(row, serverIdentity))
      : results;
    return new Response(JSON.stringify(maskedResults), { headers: { 'Content-Type': 'application/json', ...scanHeaders } });
  }

  // Handle Analytics endpoint: /api/profiles/:id/analytics
  if (pathParts[3] === 'analytics') {
    if (request.method !== 'GET') {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const urlParams = new URL(request.url).searchParams;
    const range = urlParams.get('range');
    const startParam = urlParams.get('start');
    const endParam = urlParams.get('end');
    const accessPointId = urlParams.get('access_point_id') || undefined;
    let since: number; let until = Math.floor(Date.now() / 1000); let interval: string;
    const analyticsRetentionDays = profileRetentionDays(env, user, profile);

    if (startParam && endParam) {
      // Reversed / malformed / entirely-expired ranges are refused here, so they never reach the database;
      // a start older than the retention is moved up to the boundary (nothing older exists).
      const custom = resolveCustomRange(startParam, endParam, analyticsRetentionDays, until);
      if (!custom.ok) return invalidRangeResponse(custom.error);
      since = custom.since; until = custom.until; interval = "(timestamp/3600)*3600";
    }
    else {
      switch (range) {
        case '10m': since = until - 600; interval = "(timestamp/60)*60"; break;
        case '1h': since = until - 3600; interval = "(timestamp/60)*60"; break;
        case '24h': since = until - 86400; interval = "(timestamp/3600)*3600"; break;
        case '7d': since = until - 604800; interval = "(timestamp/86400)*86400"; break;
        case '30d': since = until - 2592000; interval = "(timestamp/86400)*86400"; break;
        default: since = until - 3600; interval = "(timestamp/60)*60"; break;
      }
    }
    if (!(startParam && endParam) && analyticsRetentionDays > 0) {
      // A relative range wider than the retention only asks for rows that no longer exist.
      since = Math.max(since, retentionThreshold(analyticsRetentionDays, until));
    }
    ({ since, until } = alignRangeToMinutes(since, until, !!(startParam && endParam)));
    // Window with no whole hour inside and no minute data left: the answer is empty by definition.
    const analyticsWindow = describeAnalyticsWindow(since, until);

    // Cache bucket/TTL grow with the size of the window (see analyticsCachePolicy).
    const cachePolicy = analyticsCachePolicy(range, since, until, !!(startParam && endParam));

    // Manual Refresh: skip the cached answer (the new one still replaces it).
    const fresh = urlParams.get('fresh') === 'true';
    if (fresh) {
      const wait = checkRefreshCooldown(env, 'analytics', user.id, profileId);
      if (wait > 0) return refreshCooldownResponse(wait);
    }
    const subResource = pathParts[4];
    const isServerfull = isServerfullEnv(env);
    const cache = !isServerfull && typeof caches !== "undefined" && caches ? (caches as any).default : null;

    if (subResource) {
      const exact = urlParams.get('exact') === 'true';
      urlParams.delete('fresh'); // not part of the cache key
      // Relative ranges ("10m", "1h", ...) slide with the clock, so the key carries a time bucket whose
      // length equals the TTL: a cached answer is never older than one bucket.
      const subCacheKey = `analytics_sub:${profileId}:${subResource}:${urlParams.toString()}:${cachePolicy.windowKey}`;
      if (!exact && !fresh && cache) {
        const cached = await cacheUtils.get<any>(cache, subCacheKey);
        if (cached) {
          return new Response(JSON.stringify(cached), {
            headers: {
              'Content-Type': 'application/json',
              'X-Cache': 'HIT',
              'Cache-Control': 'private, no-cache'
            }
          });
        }
      }

      const summaryFiltered = Boolean(
        exact || urlParams.get('search') || urlParams.get('dest_country') || urlParams.get('isp') || urlParams.get('status')
      );
      const answeredFromPlan = subResource === 'summary' ? !summaryFiltered
        : ['trend', 'top_allowed', 'top_blocked', 'clients', 'destinations', 'isps'].includes(subResource);
      if (analyticsWindow.tooOld && answeredFromPlan) {
        // Nothing can be counted exactly in this window: skip the queries instead of running them to get zero rows.
        return new Response(JSON.stringify([]), {
          headers: { 'Content-Type': 'application/json', 'X-Cache': 'SKIP', 'Cache-Control': 'private, no-cache' }
        });
      }
      if (!['summary', 'trend', 'top_allowed', 'top_blocked', 'clients', 'destinations', 'isps'].includes(subResource)) {
        return new Response("Not Found", { status: 404 });
      }
      const readPriority = exact || until - since <= 2 * 3600 ? READ_PRIORITY.analyticsShort : READ_PRIORITY.analyticsLong;
      const computeSubInner = async (): Promise<any> => {
        if (subResource === 'summary') {
          const search = urlParams.get('search') || undefined;
          const destCountry = urlParams.get('dest_country') || undefined;
          const isp = urlParams.get('isp') || undefined;
          const status = urlParams.get('status') || undefined;
          return readModel.getSummary(profileId, since, until, search, accessPointId, destCountry, isp, status, exact);
        }
        if (subResource === 'trend') return readModel.getTrend(profileId, since, until, interval, accessPointId);
        if (subResource === 'top_allowed') return readModel.getTopAllowed(profileId, since, until, accessPointId);
        if (subResource === 'top_blocked') return readModel.getTopBlocked(profileId, since, until, accessPointId);
        if (subResource === 'clients') return readModel.getClients(profileId, since, until, accessPointId);
        const limitParam = urlParams.get('limit');
        const limit = limitParam ? parseInt(limitParam, 10) : undefined;
        const safeLimit = limit !== undefined && !isNaN(limit) ? limit : undefined;
        if (subResource === 'destinations') return readModel.getDestinations(profileId, since, until, accessPointId, safeLimit);
        return readModel.getISPByCountry(profileId, urlParams.get('country_code') || undefined, since, until, accessPointId, safeLimit);
      };
      const data: any = await reading(readPriority, computeSubInner, request.signal);

      if (!exact && cache) {
        await cacheUtils.set(cache, subCacheKey, data, cachePolicy.bucketSec, [`analytics-${profileId}`]);
      }
      return new Response(JSON.stringify(data), {
        headers: {
          'Content-Type': 'application/json',
          'X-Cache': 'MISS',
          'Cache-Control': exact ? 'no-cache, no-store' : 'private, no-cache'
        }
      });
    }
    
    // `since`/`until` slide with the clock for relative ranges, so key on the range label and time bucket.
    const cacheKey = `analytics:${profileId}:${cachePolicy.windowKey}:${interval}:${accessPointId || 'all'}`;
    if (cache && !fresh) {
      const cached = await cacheUtils.get<any>(cache, cacheKey);
      if (cached) {
        return new Response(JSON.stringify(cached), {
          headers: {
            'Content-Type': 'application/json',
            'X-Cache': 'HIT',
            'Cache-Control': 'private, no-cache'
          }
        });
      }
    }

    const win = analyticsWindow;
    // Tell the client which window the numbers really cover, so a window that had to be aligned to whole
    // hours (or has no exact answer at all) is not shown as if it were the one that was asked for.
    const analyticsPriority = until - since <= 2 * 3600 ? READ_PRIORITY.analyticsShort : READ_PRIORITY.analyticsLong;
    const computeAllInner = async () => {
      const result = win.tooOld
        ? { summary: [], trend: [], top_allowed: [], top_blocked: [], clients: [], destinations: [] }
        : await readModel.getAnalytics(profileId, since, until, interval, accessPointId);
      return {
        ...result,
        aligned: win.aligned,
        too_old: win.tooOld,
        aligned_since: win.alignedSince,
        aligned_until: win.alignedUntil
      };
    };
    const analytics = await reading(analyticsPriority, computeAllInner, request.signal);
    if (cache) {
      await cacheUtils.set(cache, cacheKey, analytics, cachePolicy.bucketSec, [`analytics-${profileId}`]);
    }

    return new Response(JSON.stringify(analytics), {
      headers: {
        'Content-Type': 'application/json',
        'X-Cache': 'MISS',
        'Cache-Control': 'private, no-cache'
      }
    });
  }

  return new Response("Not Found", { status: 404 });
}
