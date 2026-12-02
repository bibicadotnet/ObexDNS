import { Intent } from "@blueprintjs/core";

export type GeoFlagKey =
  | "anycast"
  | "cdn"
  | "hosting"
  | "vpn"
  | "tor"
  | "proxy"
  | "anonymous"
  | "school";

export type GeoConfidence = "high" | "medium" | "low" | "none";

export interface GeoFlagItem {
  key: GeoFlagKey;
  labelKey: string;
  defaultLabel: string;
  intent: "primary" | "warning" | "danger" | "none";
}

export interface GeoProxyInput {
  is_proxy?: boolean;
  is_vpn?: boolean;
  is_tor?: boolean;
  is_hosting?: boolean;
  is_cdn?: boolean;
  is_anycast?: boolean;
  is_school?: boolean;
  is_anonymous?: boolean;
  [key: string]: unknown;
}

export const CONFIDENCE_INTENT: Record<GeoConfidence, Intent> = {
  high: Intent.SUCCESS,
  medium: Intent.PRIMARY,
  low: Intent.WARNING,
  none: Intent.NONE,
};

export const CONFIDENCE_LABEL_META: Record<GeoConfidence, { key: string; defaultLabel: string }> = {
  high: { key: "logs.confidenceHigh", defaultLabel: "High confidence" },
  medium: { key: "logs.confidenceMedium", defaultLabel: "Medium confidence" },
  low: { key: "logs.confidenceLow", defaultLabel: "Low confidence" },
  none: { key: "logs.confidenceNone", defaultLabel: "Global / Anycast" },
};

const FLAG_DEFS: ReadonlyArray<{
  proxyKey: keyof GeoProxyInput;
  key: GeoFlagKey;
  labelKey: string;
  defaultLabel: string;
  intent: GeoFlagItem["intent"];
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

/** Extracts active network/proxy flags from an IP intelligence record. */
export function extractGeoFlags(opts: { anycast?: boolean; proxy?: GeoProxyInput | null }): GeoFlagItem[] {
  const isAnycast = Boolean(opts.anycast || opts.proxy?.is_anycast);
  const flags: GeoFlagItem[] = [];
  for (const def of FLAG_DEFS) {
    const active = def.key === "anycast" ? isAnycast : opts.proxy?.[def.proxyKey] === true;
    if (active) {
      flags.push({
        key: def.key,
        labelKey: def.labelKey,
        defaultLabel: def.defaultLabel,
        intent: def.intent,
      });
    }
  }
  return flags;
}

export function normalizeConfidence(value: unknown): GeoConfidence | undefined {
  return value === "high" || value === "medium" || value === "low" || value === "none"
    ? value
    : undefined;
}

/** Quick client-side guard to avoid calling /api/geoip for private/local or placeholder IPs. */
export function isPublicIpLiteral(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const s = ip.trim().toLowerCase();
  if (!s || s === "localhost" || s.startsWith("[") || s === "::1") return false;
  if (
    s.startsWith("127.") ||
    s.startsWith("10.") ||
    s.startsWith("192.168.") ||
    s.startsWith("169.254.") ||
    s.startsWith("0.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(s) ||
    s.startsWith("fc") ||
    s.startsWith("fd") ||
    s.startsWith("fe80:")
  ) {
    return false;
  }
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(s) || s.includes(":");
}

export interface ApiGeoIpResponse {
  success: boolean;
  ip?: string;
  country?: string;
  country_code?: string;
  continent_code?: string;
  region?: string;
  city?: string;
  latitude?: number;
  longitude?: number;
  timezone?: { id?: string } | string;
  connection?: { org?: string; asn?: string; domain?: string };
  as_domain?: string;
  confidence?: GeoConfidence;
  anycast?: boolean;
  proxy?: GeoProxyInput;
  local?: boolean;
}

const geoCache = new Map<string, ApiGeoIpResponse | null>();
const geoInflight = new Map<string, Promise<ApiGeoIpResponse | null>>();

/** Cached on-demand lookup against `/api/geoip?ip=...` for individual client IPs. */
export async function fetchPublicIpGeo(ip: string): Promise<ApiGeoIpResponse | null> {
  const key = ip.trim().toLowerCase();
  if (!isPublicIpLiteral(key)) return null;
  if (geoCache.has(key)) return geoCache.get(key) ?? null;

  const pending = geoInflight.get(key);
  if (pending) return pending;

  const task = fetch(`/api/geoip?ip=${encodeURIComponent(key)}`)
    .then(async (res) => {
      if (!res.ok) return null;
      const data = (await res.json()) as ApiGeoIpResponse;
      return data?.success ? data : null;
    })
    .catch(() => null)
    .then((data) => {
      if (geoCache.size >= 200) {
        const oldest = geoCache.keys().next().value;
        if (oldest !== undefined) geoCache.delete(oldest);
      }
      geoCache.set(key, data);
      return data;
    })
    .finally(() => {
      geoInflight.delete(key);
    });

  geoInflight.set(key, task);
  return task;
}
