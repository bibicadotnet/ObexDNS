import type { GeoIP } from "./geoip";

/**
 * Serializes only the fields needed for Log Details / Workers fallback without repeating
 * columns already materialized (`dest_country_code`, `dest_country`, `dest_isp`) or unused fields.
 */
export function serializeSlimDestGeo(destGeo: GeoIP | null): string {
  if (!destGeo) return "";
  const compact: Record<string, unknown> = {};
  if (destGeo.continent_code) compact.continent_code = destGeo.continent_code;
  if (destGeo.region) compact.region = destGeo.region;
  if (destGeo.city) compact.city = destGeo.city;
  if (destGeo.timezone) compact.timezone = destGeo.timezone;
  if (typeof destGeo.latitude === "number" && Number.isFinite(destGeo.latitude)) {
    compact.latitude = Math.round(destGeo.latitude * 10000) / 10000;
  }
  if (typeof destGeo.longitude === "number" && Number.isFinite(destGeo.longitude)) {
    compact.longitude = Math.round(destGeo.longitude * 10000) / 10000;
  }
  if (destGeo.org && destGeo.isp && destGeo.org !== destGeo.isp) compact.org = destGeo.org;
  if (destGeo.as) compact.as = destGeo.as;
  if (destGeo.as_domain) compact.as_domain = destGeo.as_domain;
  if (destGeo.anycast) compact.anycast = true;
  if (destGeo.proxy) {
    const compactProxy: Record<string, true> = {};
    let hasFlag = false;
    for (const [k, v] of Object.entries(destGeo.proxy)) {
      if (v === true) {
        compactProxy[k] = true;
        hasFlag = true;
      }
    }
    if (hasFlag) compact.proxy = compactProxy;
  }
  return Object.keys(compact).length > 0 ? JSON.stringify(compact) : "";
}
