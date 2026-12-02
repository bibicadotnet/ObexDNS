import type { LogEntry } from "../types";

export type DestFlagKey =
  | "anycast"
  | "cdn"
  | "hosting"
  | "vpn"
  | "tor"
  | "proxy"
  | "anonymous"
  | "school";

export interface DestFlagItem {
  key: DestFlagKey;
  labelKey: string;
  defaultLabel: string;
  intent: "primary" | "warning" | "danger" | "none";
}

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
  confidence?: "high" | "medium" | "low" | "none";
  isAnycast: boolean;
  flags: DestFlagItem[];
}

const FLAG_DEFS: ReadonlyArray<{
  proxyKey: string;
  key: DestFlagKey;
  labelKey: string;
  defaultLabel: string;
  intent: DestFlagItem["intent"];
}> = [
  { proxyKey: "is_anycast", key: "anycast", labelKey: "logs.flagAnycast", defaultLabel: "Anycast", intent: "primary" },
  { proxyKey: "is_cdn", key: "cdn", labelKey: "logs.flagCdn", defaultLabel: "CDN", intent: "primary" },
  { proxyKey: "is_hosting", key: "hosting", labelKey: "logs.flagHosting", defaultLabel: "Hosting", intent: "none" },
  { proxyKey: "is_vpn", key: "vpn", labelKey: "logs.flagVpn", defaultLabel: "VPN", intent: "warning" },
  { proxyKey: "is_tor", key: "tor", labelKey: "logs.flagTor", defaultLabel: "Tor", intent: "danger" },
  { proxyKey: "is_proxy", key: "proxy", labelKey: "logs.flagProxy", defaultLabel: "Proxy", intent: "warning" },
  { proxyKey: "is_anonymous", key: "anonymous", labelKey: "logs.flagAnonymous", defaultLabel: "Anonymous", intent: "warning" },
  { proxyKey: "is_school", key: "school", labelKey: "logs.flagSchool", defaultLabel: "School", intent: "none" },
];

/**
 * Extracts normalized destination geolocation, ASN, confidence, and proxy/network flags
 * from a log entry's materialized columns and `dest_geoip` JSON payload.
 */
export function parseLogDestGeo(log: Partial<LogEntry> | null | undefined): ParsedDestGeo | null {
  if (!log) return null;

  let raw: Record<string, any> | null = null;
  if (log.dest_geoip && typeof log.dest_geoip === "string" && log.dest_geoip.startsWith("{")) {
    try {
      raw = JSON.parse(log.dest_geoip);
    } catch {
      raw = null;
    }
  }

  let countryCode = log.dest_country_code || raw?.country_code || undefined;
  if (typeof countryCode === "string") {
    countryCode = countryCode.trim().toUpperCase() || undefined;
  }

  const proxy = raw?.proxy && typeof raw.proxy === "object" ? (raw.proxy as Record<string, unknown>) : undefined;
  const isAnycast = Boolean(raw?.anycast || proxy?.is_anycast || countryCode === "ANYCAST");

  if (!countryCode && isAnycast) {
    countryCode = "ANYCAST";
  }

  const flags: DestFlagItem[] = [];
  for (const def of FLAG_DEFS) {
    const active = def.key === "anycast" ? isAnycast : proxy?.[def.proxyKey] === true;
    if (active) {
      flags.push({
        key: def.key,
        labelKey: def.labelKey,
        defaultLabel: def.defaultLabel,
        intent: def.intent,
      });
    }
  }

  const country = log.dest_country || raw?.country || (isAnycast ? "Anycast" : undefined);
  const isp = raw?.isp || log.dest_isp || undefined;
  const org = raw?.org || undefined;
  const as = raw?.as || undefined;
  const asDomain = raw?.as_domain || undefined;
  const city = raw?.city || undefined;
  const region = raw?.region || undefined;
  const timezone = raw?.timezone || undefined;
  const continentCode = raw?.continent_code || undefined;
  const latitude = typeof raw?.latitude === "number" && Number.isFinite(raw.latitude) ? raw.latitude : undefined;
  const longitude = typeof raw?.longitude === "number" && Number.isFinite(raw.longitude) ? raw.longitude : undefined;
  const confidence =
    raw?.confidence === "high" || raw?.confidence === "medium" || raw?.confidence === "low" || raw?.confidence === "none"
      ? raw.confidence
      : undefined;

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
