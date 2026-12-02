import type { LogEntry } from "../types";
import {
  extractGeoFlags,
  normalizeConfidence,
  type ApiGeoIpResponse,
  type GeoConfidence,
  type GeoFlagItem,
  type GeoProxyInput,
} from "../../../utils/geoFlags";

export type { GeoFlagKey, GeoFlagItem } from "../../../utils/geoFlags";

export interface ParsedDestGeo {
  countryCode?: string;
  country?: string;
  continentCode?: string;
  city?: string;
  region?: string;
  timezone?: string;
  latitude?: number;
  longitude?: number;
  isp?: string;
  org?: string;
  as?: string;
  asDomain?: string;
  confidence?: GeoConfidence;
  isAnycast: boolean;
  flags: GeoFlagItem[];
}

function buildParsedGeo(
  raw: Record<string, any> | null,
  fallback?: { countryCode?: string | null; country?: string | null; isp?: string | null }
): ParsedDestGeo | null {
  let countryCode = fallback?.countryCode || raw?.country_code || undefined;
  if (typeof countryCode === "string") {
    countryCode = countryCode.trim().toUpperCase() || undefined;
  }

  const proxy = raw?.proxy && typeof raw.proxy === "object" ? (raw.proxy as GeoProxyInput) : undefined;
  const isAnycast = Boolean(raw?.anycast || proxy?.is_anycast || countryCode === "ANYCAST");

  if (!countryCode && isAnycast) {
    countryCode = "ANYCAST";
  }

  const flags = extractGeoFlags({ anycast: isAnycast, proxy });
  const country = fallback?.country || raw?.country || (isAnycast ? "Anycast" : undefined);
  const isp = raw?.isp || raw?.connection?.org || fallback?.isp || undefined;
  const org = raw?.org || raw?.connection?.org || undefined;
  const as = raw?.as || raw?.connection?.asn || undefined;
  const asDomain = raw?.as_domain || raw?.connection?.domain || undefined;
  const city = raw?.city || undefined;
  const region = raw?.region || undefined;
  const timezone = typeof raw?.timezone === "string" ? raw.timezone : raw?.timezone?.id || undefined;
  const continentCode = raw?.continent_code || undefined;
  const latitude = typeof raw?.latitude === "number" && Number.isFinite(raw.latitude) ? raw.latitude : undefined;
  const longitude = typeof raw?.longitude === "number" && Number.isFinite(raw.longitude) ? raw.longitude : undefined;
  const confidence = normalizeConfidence(raw?.confidence);

  if (!countryCode && !country && !isp && !org && !as && !isAnycast && flags.length === 0) {
    return null;
  }

  return {
    countryCode,
    country,
    continentCode,
    city,
    region,
    timezone,
    latitude,
    longitude,
    isp,
    org,
    as,
    asDomain,
    confidence,
    isAnycast,
    flags,
  };
}

function safeParseJson(jsonStr?: string | null): Record<string, any> | null {
  if (!jsonStr || typeof jsonStr !== "string" || !jsonStr.startsWith("{")) return null;
  try {
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

/** Deduplicates adjacent/equal location segments like `["Singapore", "Singapore"]` -> `["Singapore"]`. */
export function joinLocationParts(parts: Array<string | undefined | null>): string {
  const out: string[] = [];
  for (const raw of parts) {
    const p = raw?.trim();
    if (!p || p === "UNKNOWN" || p === "Local" || p === "LAN") continue;
    const lower = p.toLowerCase();
    if (out.some((existing) => existing.toLowerCase() === lower)) continue;
    out.push(p);
  }
  return out.join(", ");
}

const destGeoCache = new WeakMap<object, ParsedDestGeo | null>();

/**
 * Extracts normalized destination geolocation, ASN, confidence, and proxy/network flags
 * from a log entry's materialized columns and `dest_geoip` JSON payload.
 */
export function parseLogDestGeo(log: Partial<LogEntry> | null | undefined): ParsedDestGeo | null {
  if (!log) return null;
  if (destGeoCache.has(log)) {
    return destGeoCache.get(log) ?? null;
  }
  const parsed = buildParsedGeo(safeParseJson(log.dest_geoip), {
    countryCode: log.dest_country_code,
    country: log.dest_country,
    isp: log.dest_isp,
  });
  destGeoCache.set(log, parsed);
  return parsed;
}

/**
 * Extracts normalized client geolocation, ASN, confidence, and proxy/network flags
 * from `client_geoip` JSON or an on-demand `/api/geoip` lookup response.
 */
export function parseLogClientGeo(
  log: Partial<LogEntry> | null | undefined,
  apiGeo?: ApiGeoIpResponse | null
): ParsedDestGeo | null {
  const raw = safeParseJson(log?.client_geoip) || (apiGeo as Record<string, any> | null) || null;
  if (!raw && !log?.geo_country) return null;
  return buildParsedGeo(raw, { countryCode: log?.geo_country });
}
