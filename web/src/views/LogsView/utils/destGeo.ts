import type { LogEntry } from "../types";
import type { TFunction } from "i18next";
import { formatCountryName } from "../../../utils/formatCountryName";
import {
  extractGeoFlags,
  type ApiGeoIpResponse,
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
  isAnycast: boolean;
  flags: GeoFlagItem[];
}

export interface ClientGeoInput {
  country?: string;
  countryCode?: string;
  continentCode?: string;
  region?: string;
  city?: string;
  timezone?: string;
  latitude?: number;
  longitude?: number;
  asn?: number;
  isp?: string;
  asOrganization?: string;
  asDomain?: string;
  anycast?: boolean;
  proxy?: GeoProxyInput;
}

export interface GeoDisplayMeta {
  flagCode?: string;
  countryTitle: string;
  isAnycastOnly: boolean;
  isLan: boolean;
  locationTitle?: string;
}

function cleanText(val?: string | null): string | undefined {
  const s = val?.trim();
  return !s || s === "UNKNOWN" ? undefined : s;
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
  const country = cleanText(fallback?.country || raw?.country) || (isAnycast ? "Anycast" : undefined);
  const isp = cleanText(raw?.isp || raw?.connection?.org || fallback?.isp);
  const org = cleanText(raw?.org || raw?.connection?.org);
  const as = cleanText(raw?.as || raw?.connection?.asn);
  const asDomain = cleanText(raw?.as_domain || raw?.connection?.domain);
  const city = cleanText(raw?.city);
  const region = cleanText(raw?.region);
  const timezone = cleanText(typeof raw?.timezone === "string" ? raw.timezone : raw?.timezone?.id);
  const continentCode = cleanText(raw?.continent_code);
  const latitude = typeof raw?.latitude === "number" && Number.isFinite(raw.latitude) ? raw.latitude : undefined;
  const longitude = typeof raw?.longitude === "number" && Number.isFinite(raw.longitude) ? raw.longitude : undefined;

  if (!countryCode && !country && !isp && !org && !as && !city && !region && !isAnycast && flags.length === 0) {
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

/** Parses `/api/geoip` or `/api/server-info` responses into normalized Geo metadata. */
export function parseGeoFromApiResponse(
  apiGeo: ApiGeoIpResponse | null | undefined
): ParsedDestGeo | null {
  if (!apiGeo || !apiGeo.success) return null;
  return buildParsedGeo(apiGeo as Record<string, any>);
}

/** Converts `/api/clientinfo` response into the shared `ParsedDestGeo` model. */
export function parseGeoFromClientInfo(
  info: ClientGeoInput | null | undefined
): ParsedDestGeo | null {
  if (!info) return null;
  const org = cleanText(info.asOrganization);
  const as =
    info.asn && info.asn > 0
      ? org
        ? `AS${info.asn} ${org}`
        : `AS${info.asn}`
      : undefined;

  return buildParsedGeo({
    country_code: info.countryCode,
    country: info.country,
    continent_code: info.continentCode,
    city: info.city,
    region: info.region,
    timezone: info.timezone,
    latitude: info.latitude,
    longitude: info.longitude,
    isp: info.isp || org,
    org,
    as,
    as_domain: info.asDomain,
    anycast: info.anycast,
    proxy: info.proxy,
  });
}

/**
 * Formats flag code, localized tooltip country title, and location string without
 * repeating the country name when a flag already represents the country.
 */
export function resolveGeoDisplay(opts: {
  geo?: ParsedDestGeo | null;
  fallbackCountryCode?: string | null;
  locale: string;
  t: TFunction;
}): GeoDisplayMeta {
  const { geo, fallbackCountryCode, locale, t } = opts;
  const rawCode = (geo?.countryCode || fallbackCountryCode || "").trim().toUpperCase();
  const isLan =
    rawCode === "LAN" ||
    rawCode === "LOCAL" ||
    rawCode === "PRIVATE" ||
    rawCode === "PRIVATE NETWORK";
  const isUnknown = !rawCode || rawCode === "UN" || rawCode === "UNKNOWN" || rawCode === "XX";
  const isAnycastOnly = Boolean(
    geo?.isAnycast && (!rawCode || rawCode === "ANYCAST")
  ) || rawCode === "ANYCAST";

  if (isAnycastOnly) {
    const label = t("logs.anycastGlobalEdge", "Anycast / Global Edge");
    return {
      flagCode: "ANYCAST",
      countryTitle: label,
      isAnycastOnly: true,
      isLan: false,
      locationTitle: label,
    };
  }

  if (isLan) {
    const label = t("setup.privateNetwork", "Private Network");
    return {
      flagCode: "LAN",
      countryTitle: label,
      isAnycastOnly: false,
      isLan: true,
      locationTitle: label,
    };
  }

  const unknownLabel = t("common.unknown", "Unknown");
  const countryTitle = !isUnknown
    ? formatCountryName(rawCode, locale) || geo?.country || rawCode
    : geo?.country || unknownLabel;

  const subLocation = joinLocationParts([geo?.city, geo?.region]);
  const locationTitle =
    subLocation ||
    (countryTitle && countryTitle !== unknownLabel ? countryTitle : undefined);

  return {
    flagCode: rawCode || undefined,
    countryTitle,
    isAnycastOnly: false,
    isLan: false,
    locationTitle,
  };
}
