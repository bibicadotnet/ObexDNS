import { Context, DNSQuery, ProfileSettings, ResolutionResult } from "../../types";
import { fetchGeoIP, isLocalGeoReady, resolveClientGeoCountry } from "../../utils/geoip";
import { serializeSlimDestGeo } from "../../utils/destGeoSerialize";
import { isFailureReply } from "../../utils/dns";
import { createThrottledWarn } from "../../utils/throttledWarn";
import {
  isServerClientIp,
  isServerDestination,
  maskAnswerText,
  matchesServerDomain,
  resolveServerIdentity
} from "../../utils/serverIdentity";
import { dnsCache, getProfileGeneration } from "../cache";
import { enqueueLog, shouldLogQuery, isLogPolicyEnabled, isLogWriteSilenced } from "../logBatcher";
import { claimPassLog } from "../cache";
import { countCacheHit } from "../cacheHit";
import { buildLogFingerprint, isLogDedupeEnabled } from "../logDedupe";
import { UpstreamHttpError, ParsedDNSAnswerRecord } from "./types";

/**
 * Caches the result in memory immediately (synchronously), then - only if the log will
 * actually be persisted - enriches it with GeoIP in the background and enqueues it.
 * Latency is captured before any GeoIP work so it reflects the real resolution time.
 *
 * @param request - Inbound HTTP Request.
 * @param query - The incoming DNS query.
 * @param context - Request context.
 * @param settings - Current profile settings.
 * @param action - Action status ('PASS').
 * @param effectiveReason - Resolution reason note.
 * @param parsedAnswers - Decoded DNS answer records.
 * @param answer - Raw wire-format DNS answer.
 * @param minTTL - Minimum TTL across answers (bounded between 10 and 3600 seconds).
 * @param rawUpstreamUrl - Upstream URL or stamp string.
 * @param ecs - Normalized ECS string if applied.
 * @param ecsScope - Cache scope when the answer depends on the client's subnet (use_client_ip).
 */
export function recordSuccessAndCache(
  request: Request,
  query: DNSQuery,
  context: Context,
  settings: ProfileSettings,
  action: "PASS",
  effectiveReason: string | undefined,
  parsedAnswers: ParsedDNSAnswerRecord[],
  answer: Uint8Array,
  minTTL: number,
  rawUpstreamUrl: string,
  ecs?: string,
  ecsScope?: string
): void {
  // 1. Cache first, synchronously. Nothing log-related (GeoIP, batching) may delay it,
  //    otherwise identical queries arriving meanwhile miss the cache and hit upstream again.
  //    Guard against race: if profile config was invalidated while query was resolving, discard stale write.
  const currentGen = getProfileGeneration(context.profileId);
  const isGenerationValid = context.profileGeneration === undefined || context.profileGeneration === currentGen;

  let cacheEntry: Record<string, any> | undefined;
  if (answer.length > 0 && isGenerationValid && !context.internalLookup && !isFailureReply(answer)) {
    // Answers resolved with a per-client ECS subnet are keyed by that subnet so they are
    // never served to clients in other networks.
    const baseKey = `${context.profileId}:${query.name}:${query.type}`;
    cacheEntry = {
      answer,
      ttl: minTTL,
      action,
      reason: effectiveReason,
      expiresAt: Date.now() + minTTL * 1000,
      // Cache hits are counted into the hourly rollups (not logged) only when a miss
      // would have been logged for this profile. Profile setting changes clear dnsCache.
      countHits: !context.noLog && isLogPolicyEnabled(settings, action),
      destCountryCode: null,
      destCountry: null,
      destIsp: null
    };
    dnsCache.set(ecsScope ? `${baseKey}|${ecsScope}` : baseKey, cacheEntry);
  }

  // 2. Skip everything below (including GeoIP lookups) when the log would be discarded.
  if (context.noLog || !shouldLogQuery(settings, action)) {
    return;
  }

  // 3. Freeze latency and timestamp now: GeoIP time must not leak into the logged latency.
  const nowMs = Date.now();
  const latency = nowMs - context.startTime;
  const timestamp = Math.floor(nowMs / 1000);
  const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";

  context.ctx.waitUntil(
    (async () => {
      let claim: ReturnType<typeof claimPassLog> | undefined;
      try {
        const rawAnswerStr = parsedAnswers.map((a) => a.data).join(", ");
        // Same result as the row logged last for this device/domain/type: no new row (counted like a cache hit below).
        // Claimed here, before any await, so two identical resolutions arriving together are not both logged.
        claim = isLogDedupeEnabled(context.env) && !isFailureReply(answer)
          ? claimPassLog(
              context.profileId,
              context.accessPointId,
              query.type,
              query.name,
              buildLogFingerprint({
                action,
                rcode: answer.length >= 4 ? answer[3] & 0x0f : 0,
                reason: effectiveReason,
                upstream: rawUpstreamUrl,
                ecs,
                answers: parsedAnswers.map((a) => a.data)
              }),
              timestamp
            )
          : undefined;
        const firstIp = parsedAnswers.find(
          (a) => a.type === "A" || a.type === "AAAA"
        )?.data;

        const serverIdentity = context.env?.SERVERFULL_LOCATION?.trim()
          ? await resolveServerIdentity(context.env).catch(() => null)
          : null;
        const maskDest = Boolean(
          serverIdentity && isServerDestination(query.name, rawAnswerStr, serverIdentity)
        );
        const maskClient = Boolean(
          serverIdentity && isServerClientIp(clientIp, serverIdentity)
        );

        // Resolve client and destination GeoIP concurrently; skip lookups already masked by SERVERFULL_LOCATION.
        const [clientCountryRaw, destGeo] = await Promise.all([
          maskClient
            ? Promise.resolve(serverIdentity!.location.countryCode || "UNKNOWN")
            : resolveClientGeoCountry(request, clientIp).catch(() => "UNKNOWN"),
          maskDest || !firstIp
            ? Promise.resolve(null)
            : fetchGeoIP(firstIp).catch(() => null)
        ]);

        const destCountryCode = maskDest
          ? (serverIdentity!.location.countryCode || null)
          : destGeo?.country_code
            ? destGeo.country_code.toUpperCase()
            : destGeo?.anycast
              ? "ANYCAST"
              : null;
        const destCountry = maskDest
          ? (serverIdentity!.location.country || serverIdentity!.location.label || null)
          : destGeo?.country_code
            ? (destGeo.country || destGeo.country_code.toUpperCase())
            : destGeo?.anycast
              ? "Anycast"
              : null;
        const destIsp = maskDest
          ? serverIdentity!.location.label
          : destGeo?.isp || destGeo?.org || null;

        const loggedAnswer = maskDest
          ? maskAnswerText(
              rawAnswerStr,
              serverIdentity!,
              matchesServerDomain(query.name, serverIdentity!.domains)
            )
          : rawAnswerStr;

        if (cacheEntry) {
          if (destCountryCode) {
            cacheEntry.destCountryCode = destCountryCode;
            cacheEntry.destCountry = destCountry;
          }
          if (destIsp) {
            cacheEntry.destIsp = destIsp;
          }
        }

        if (claim?.duplicate) {
          if (!isLogWriteSilenced()) {
            countCacheHit(request, query, context, { action, destCountryCode, destCountry, destIsp });
          }
          return;
        }

        const queued = enqueueLog(
          {
            profile_id: context.profileId,
            access_point_id: context.accessPointId,
            timestamp,
            client_ip: maskClient ? serverIdentity!.location.label : clientIp,
            geo_country: clientCountryRaw,
            domain: query.name,
            record_type: query.type,
            action,
            reason: effectiveReason,
            answer: loggedAnswer,
            // With the local mmdb the detail endpoint looks the destination up again from `answer`
            // (like client_geoip), so the JSON is stored only when no local database is available.
            dest_geoip: maskDest || isLocalGeoReady() ? "" : serializeSlimDestGeo(destGeo),
            dest_country_code: destCountryCode,
            dest_country: destCountry,
            dest_isp: destIsp,
            upstream: rawUpstreamUrl,
            latency,
            ecs
          },
          settings,
          context.env,
          context.ctx
        );
        // Not queued (queue full, logging disabled meanwhile): the mark would hide the next identical resolution.
        if (!queued) claim?.release();
      } catch {
        // Ignore non-critical background logging errors
        claim?.release();
      }
    })()
  );
}

const warnUpstream = createThrottledWarn("[Upstream]");

export { serializeSlimDestGeo };

/** Host and port of the upstream only: the path of a DoH URL often carries the account's token. */
function upstreamHost(target: string | undefined): string {
  if (!target) return "(unresolved upstream)";
  try {
    return new URL(target).host || "(unknown upstream)";
  } catch {
    return "(unknown upstream)";
  }
}

/**
 * Handles upstream resolution failures, records diagnostic failure logs,
 * and formats the failure ResolutionResult.
 *
 * @param request - Inbound HTTP Request.
 * @param query - The incoming DNS query.
 * @param context - Request context.
 * @param settings - Current profile settings.
 * @param rawUpstreamUrl - Configured upstream URL or stamp.
 * @param error - The error caught during resolution.
 * @param ecs - Normalized ECS string if applied.
 * @param diagTarget - Diagnostic target address.
 * @param diagMethod - Diagnostic protocol method.
 * @returns ResolutionResult populated with FAIL status and diagnostic metadata.
 */
export function recordFailure(
  request: Request,
  query: DNSQuery,
  context: Context,
  settings: ProfileSettings,
  rawUpstreamUrl: string,
  error: unknown,
  ecs?: string,
  diagTarget?: string,
  diagMethod?: string
): ResolutionResult {
  let status = 0;
  let statusText: string | undefined;
  let errorDetail =
    error instanceof Error ? error.message : String(error);
  let responseBodySnippet: string | undefined;
  let cfRay: string | undefined;

  if (error instanceof UpstreamHttpError) {
    status = error.status;
    statusText = error.statusText || undefined;
    responseBodySnippet = error.responseBodySnippet || undefined;
    cfRay = error.cfRay;
  } else if (
    error &&
    typeof error === "object" &&
    "cause" in error &&
    error.cause
  ) {
    const cause = error.cause;
    const causeMsg =
      typeof cause === "object" && cause && "message" in cause
        ? String((cause as { message: unknown }).message)
        : String(cause);
    // The system error code (ECONNRESET, ETIMEDOUT, ERR_HTTP2_...) says more than the message; show what the
    // message does not already say.
    const causeCode =
      typeof cause === "object" && cause && "code" in cause ? String((cause as { code: unknown }).code) : "";
    const shown = causeCode && !causeMsg.includes(causeCode) ? `${causeCode}: ${causeMsg}` : causeMsg;
    if (!errorDetail.includes(shown)) errorDetail += ` (Cause: ${shown})`;
  }

  const failReason =
    status > 0
      ? `Upstream HTTP ${status}${statusText ? ` ${statusText}` : ""}`
      : `Upstream Error: ${errorDetail}`;

  const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";
  const failNowMs = Date.now();
  const failLatency = failNowMs - context.startTime;

  // Asynchronously persist failure log for upstream troubleshooting
  // (skip entirely, including client GeoIP, when the log would be discarded)
  if (!context.noLog && shouldLogQuery(settings, "FAIL")) context.ctx.waitUntil(
    (async () => {
      try {
        const serverIdentity = context.env?.SERVERFULL_LOCATION?.trim()
          ? await resolveServerIdentity(context.env).catch(() => null)
          : null;
        const maskClient = Boolean(serverIdentity && isServerClientIp(clientIp, serverIdentity));
        const clientCountry = maskClient
          ? (serverIdentity!.location.countryCode || "UNKNOWN")
          : await resolveClientGeoCountry(request, clientIp).catch(() => "UNKNOWN");
        enqueueLog(
          {
            profile_id: context.profileId,
            access_point_id: context.accessPointId,
            timestamp: Math.floor(failNowMs / 1000),
            client_ip: maskClient ? serverIdentity!.location.label : clientIp,
            geo_country: clientCountry,
            domain: query.name,
            record_type: query.type,
            action: "FAIL",
            reason: failReason,
            answer: "",
            dest_geoip: "",
            dest_country_code: null,
            dest_country: null,
            dest_isp: null,
            upstream: rawUpstreamUrl,
            latency: failLatency,
            ecs
          },
          settings,
          context.env,
          context.ctx
        );
      } catch {
        // Ignore background logging failures
      }
    })()
  );

  const effectiveDiagTarget = diagTarget || rawUpstreamUrl;
  const effectiveDiagMethod = diagMethod || "POST";

  // Console trace for every profile, also those that never write query logs. No domain or client IP here.
  // An HTTP error shows what the upstream said (plain text only, HTML is never kept), so a 502 is not just a number.
  const bodyNote = status > 0 ? (responseBodySnippet ? `, upstream said: "${responseBodySnippet.slice(0, 200)}"` : ", no text in the upstream response") : "";
  warnUpstream(
    `${effectiveDiagMethod} ${upstreamHost(diagTarget)} failed after ${failLatency} ms: ${status > 0 ? failReason : errorDetail}${bodyNote}`
  );

  return {
    answer: new Uint8Array(),
    ttl: 0,
    action: "FAIL",
    reason: failReason,
    latency: Date.now() - context.startTime,
    diagnostics: {
      upstream_url: rawUpstreamUrl.startsWith("sdns://")
        ? `${rawUpstreamUrl} (${effectiveDiagTarget})`
        : effectiveDiagTarget,
      method: effectiveDiagMethod,
      status,
      status_text: statusText,
      error_detail: errorDetail,
      response_body: responseBodySnippet,
      cf_ray: cfRay
    }
  };
}
