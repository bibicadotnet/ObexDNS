import { Env } from '../types';
import { cacheUtils } from '../utils/cache';
import { PROBE_NONCE_RE, getActiveProfileId, getVerifyProbe } from '../utils/activeDns';
import { getPresetEchFrontingDomains } from '../utils/ech/constants';
import { fetchGeoIP, isLocalGeoReady, GeoIP, GeoIPConfidence, GeoIPProxyFlags } from '../utils/geoip';
import { isPublicInternetIP, isIPv4, isIPv6 } from '../utils/validator';
import { isServerfullEnv } from '../utils/serverfullEnv';
import { getIconConfig, iconErrorResponse, iconHitResponse, iconMissResponse, lookupWebsiteIcon, normalizeIconDomain } from '../utils/websiteIcon';
import {
  DEFAULT_SUBSTITUTE_DOMAIN,
  getPresetUpstreams,
  getPresetExternalFilters,
  getDefaultProfileFilterUrls
} from '../constants/presets';
import { systemListsManager } from '../lib/filtering/systemListsManager';
import { getMaxCustomLists } from '../constants/presets';

/**
 * Handles system/utility routes like /api/clientinfo and /api/substitute
 */
export async function handleSystemRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const cache = typeof caches !== 'undefined' ? (caches as any).default : null;

  if (url.pathname === '/api/clientinfo') {
    const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";
    const connectedProfileId = await getActiveProfileId(clientIp);
    const cf = (request as any).cf;

    let country = cf?.country || request.headers.get("CF-IPCountry") || "";
    let countryCode = country;
    let region = cf?.region || request.headers.get("CF-Region") || "";
    let city = cf?.city || request.headers.get("CF-IPCity") || "";
    let timezone = cf?.timezone || request.headers.get("CF-Timezone") || "";
    let asn = cf?.asn ? Number(cf.asn) : (request.headers.get("CF-ASN") ? Number(request.headers.get("CF-ASN")) : 0);
    let asOrganization = cf?.asOrganization || request.headers.get("CF-AS-Org") || "";
    let continentCode: string | undefined = cf?.continent || undefined;
    let asDomain: string | undefined;
    let isp: string | undefined;
    let confidence: GeoIPConfidence | undefined;
    let anycast: boolean | undefined;
    let proxy: GeoIPProxyFlags | undefined;
    let latitude: number | undefined =
      typeof cf?.latitude === 'number'
        ? cf.latitude
        : typeof cf?.latitude === 'string' && Number.isFinite(Number(cf.latitude))
          ? Number(cf.latitude)
          : undefined;
    let longitude: number | undefined =
      typeof cf?.longitude === 'number'
        ? cf.longitude
        : typeof cf?.longitude === 'string' && Number.isFinite(Number(cf.longitude))
          ? Number(cf.longitude)
          : undefined;

    // Resolve via local GeoIP when ready (in-memory, zero external call) or when edge geolocation is missing
    if (!isPublicInternetIP(clientIp)) {
      country = "Private Network";
      countryCode = "LAN";
      region = "LAN";
      city = "Local";
      timezone = "UNKNOWN";
      asOrganization = "Private Network";
    } else if (isLocalGeoReady() || !country || country === "UNKNOWN" || country === "UN" || country === "XX") {
      try {
        const geo = await fetchGeoIP(clientIp);
        if (geo) {
          if (geo.country || !country || country === "UNKNOWN" || country === "UN" || country === "XX") {
            country = geo.country || geo.country_code || (geo.anycast ? "Anycast" : country || "UNKNOWN");
          }
          if (geo.country_code || !countryCode || countryCode === "UNKNOWN" || countryCode === "UN" || countryCode === "XX") {
            countryCode = geo.country_code || (geo.anycast ? "ANYCAST" : countryCode || "UNKNOWN");
          }
          if (geo.region) region = geo.region;
          if (geo.city) city = geo.city;
          if (geo.timezone) timezone = geo.timezone;
          if (geo.isp) isp = geo.isp;
          if (geo.org || geo.isp) asOrganization = geo.org || geo.isp || asOrganization;
          if (geo.continent_code) continentCode = geo.continent_code;
          if (geo.as_domain) asDomain = geo.as_domain;
          if (geo.confidence) confidence = geo.confidence;
          if (geo.anycast) anycast = geo.anycast;
          if (geo.proxy) proxy = geo.proxy;
          if (typeof geo.latitude === 'number' && Number.isFinite(geo.latitude)) latitude = geo.latitude;
          if (typeof geo.longitude === 'number' && Number.isFinite(geo.longitude)) longitude = geo.longitude;
          if (!asn && geo.as) {
            const asnMatch = geo.as.match(/^AS(\d+)/i);
            if (asnMatch) asn = Number(asnMatch[1]);
          }
        }
      } catch (e) {
        console.warn(`[ClientInfo] Failed resolving geoip for ${clientIp}:`, e);
      }
    }

    const isServerfull = isServerfullEnv(env);

    return new Response(JSON.stringify({
      ip: clientIp,
      country: country || "UNKNOWN",
      countryCode: countryCode || undefined,
      continentCode,
      region: region || "UNKNOWN",
      city: city || "UNKNOWN",
      timezone: timezone || "UNKNOWN",
      latitude,
      longitude,
      asn: asn || 0,
      isp,
      asOrganization: asOrganization || "UNKNOWN",
      asDomain,
      confidence,
      anycast,
      proxy,
      connectedProfileId: connectedProfileId || null,
      substituteDomain: env.SUBSTITUTE_DOMAIN || DEFAULT_SUBSTITUTE_DOMAIN,
      dotDomain: env.SERVERFULL_DOT_DOMAIN || env.DOT_DOMAIN || null,
      serverLocation: env.SERVERFULL_LOCATION || undefined,
      isServerfull,
      mode: isServerfull ? 'serverfull' : 'cloudflare'
    }), { headers: { 'Content-Type': 'application/json' } });
  }

  // Verification probe: which profile answered the unique "obexv-<nonce>" lookup made by the Setup page
  if (url.pathname === '/api/verify-probe') {
    const nonce = (url.searchParams.get('nonce') || '').toLowerCase();
    if (!PROBE_NONCE_RE.test(nonce)) {
      return new Response(JSON.stringify({ found: false }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
    const rec = await getVerifyProbe(nonce);
    return new Response(
      JSON.stringify(rec ? { found: true, profileId: rec.profileId, transport: rec.transport } : { found: false }),
      { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
    );
  }

  if (url.pathname === '/api/substitute') {
    const subDomain = env.SUBSTITUTE_DOMAIN || DEFAULT_SUBSTITUTE_DOMAIN;
    let substituteDomainIp: string | null = null;
    let substituteDomainIpv6: string | null = null;

    const resolveRecord = async (type: 'A' | 'AAAA'): Promise<string | null> => {
      const dnsServers = [
        'https://cloudflare-dns.com/dns-query',
        'https://1.1.1.1/dns-query'
      ];
      for (const server of dnsServers) {
        try {
          const res = await fetch(`${server}?name=${subDomain}&type=${type}`, {
            headers: { 'Accept': 'application/dns-json' },
            signal: AbortSignal.timeout(3000)
          });
          if (res.ok) {
            const data = await res.json() as any;
            if (data?.Answer?.length > 0) {
              const record = data.Answer.find((a: any) => a.type === (type === 'A' ? 1 : 28));
              if (record?.data) {
                return record.data;
              }
            }
          }
        } catch (e) {
          console.error(`[Substitute Resolve] Failed resolving ${type} via ${server}:`, e);
        }
      }
      return null;
    };

    try {
      const [ip, ipv6] = await Promise.all([
        resolveRecord('A'),
        resolveRecord('AAAA')
      ]);
      substituteDomainIp = ip;
      substituteDomainIpv6 = ipv6;
    } catch (e) {
      console.error('[Substitute API] Error resolving substitute domain:', e);
    }

    return new Response(JSON.stringify({
      ip: substituteDomainIp,
      ipv6: substituteDomainIpv6
    }), { headers: { 'Content-Type': 'application/json' } });
  }

  if (url.pathname === '/api/presets/upstreams') {
    const upstreams = getPresetUpstreams(env);
    return new Response(JSON.stringify(upstreams), { headers: { 'Content-Type': 'application/json' } });
  }

  if (url.pathname === '/api/presets/limits') {
    return new Response(JSON.stringify({ maxCustomLists: getMaxCustomLists(env) }), { headers: { 'Content-Type': 'application/json' } });
  }

  if (url.pathname === '/api/presets/filters') {
    const filters = getPresetExternalFilters(env);
    // Enrich each preset with what the dropdown needs to explain it: the description parsed from the
    // list header (system lists) and whether the admin flagged it as a recommended default.
    try {
      if (env.DB) await systemListsManager.ensureLoaded(env.DB, false, env);
    } catch (e) {
      console.warn('[Presets] Failed to load system lists for preset descriptions:', e);
    }
    const defaultUrls = new Set(getDefaultProfileFilterUrls(env).map((u) => u.trim().toLowerCase()));
    const enriched = filters.map((f) => ({
      ...f,
      description: systemListsManager.getDescriptionByUrl(f.url) || null,
      is_default: defaultUrls.has(f.url.trim().toLowerCase())
    }));
    return new Response(JSON.stringify(enriched), { headers: { 'Content-Type': 'application/json' } });
  }

  if (url.pathname === '/api/presets/ech-fronting-domains') {
    const domains = getPresetEchFrontingDomains(env);
    return new Response(JSON.stringify(domains), { headers: { 'Content-Type': 'application/json' } });
  }

  if (url.pathname.startsWith('/api/icon/')) {
    // The client asks for "<domain>.ico"; the suffix is not part of the hostname.
    const host = normalizeIconDomain(url.pathname.slice('/api/icon/'.length));
    if (!host) {
      return new Response("Invalid domain format", { status: 400 });
    }

    // Hits and "no favicon" answers are both cached (ICON_CACHE_TTL_SEC), so a busy log does not re-ask the provider.
    const cacheKey = new Request(`${url.origin}/api/icon/${host}.ico`);
    if (cache) {
      try {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
      } catch { /* cache unavailable: look it up */ }
    }

    const iconConfig = getIconConfig(env);
    const lookup = await lookupWebsiteIcon(host, iconConfig);
    // No answer from the provider (timeout, 429, 5xx): report it, but never cache it.
    if (lookup.kind === 'error') return iconErrorResponse();
    const response = lookup.kind === 'hit'
      ? iconHitResponse(lookup.icon, iconConfig.cacheTtlSec)
      : iconMissResponse(iconConfig.cacheTtlSec);
    if (cache) {
      try {
        await cache.put(cacheKey, response.clone());
      } catch { /* not cacheable here: still serve it */ }
    }
    return response;
  }

  if (url.pathname === '/api/server-info') {
    const configuredDomain = (env.SERVERFULL_DOT_DOMAIN || env.DOT_DOMAIN || '').trim();
    const configuredLocation = env.SERVERFULL_LOCATION?.trim();
    const isServerfull = isServerfullEnv(env);
    const mode = isServerfull ? 'serverfull' : 'cloudflare';

    if (configuredLocation) {
      return jsonResponse({
        success: true,
        source: 'location',
        serverLocation: configuredLocation,
        domain: configuredDomain || null,
        mode
      });
    }

    const candidateDomain = isUsablePublicHost(configuredDomain)
      ? configuredDomain
      : isUsablePublicHost(url.hostname)
        ? url.hostname
        : '';

    let fallbackDomainResult: { ip: string; geo: GeoIP } | null = null;

    if (candidateDomain) {
      let resolvedIp: string | undefined;
      const cleanHost = candidateDomain.replace(/^\[|\]$/g, '');
      if (isIPv4(cleanHost) || isIPv6(cleanHost)) {
        if (isPublicInternetIP(cleanHost)) resolvedIp = cleanHost;
      } else {
        const preferNativeDns = typeof process !== 'undefined' && Boolean(process.versions?.node);
        const resolved = await resolveHostIps(candidateDomain, preferNativeDns);
        resolvedIp = [...resolved.ipv4, ...resolved.ipv6].find((ip) => isPublicInternetIP(ip));
      }

      if (resolvedIp) {
        try {
          const geo = await fetchGeoIP(resolvedIp);
          if (geo) {
            if (!isAnycastOrCdnGeo(geo)) {
              return jsonResponse(
                buildGeoApiPayload(resolvedIp, geo, isLocalGeoReady(), {
                  source: 'domain',
                  domain: candidateDomain,
                  mode
                })
              );
            }
            fallbackDomainResult = { ip: resolvedIp, geo };
          }
        } catch (e) {
          console.warn(`[System API] Failed geoip lookup for domain ${candidateDomain} (${resolvedIp}):`, e);
        }
      }
    }

    const egress = await discoverServerEgress(cache);
    if (egress?.geo) {
      return jsonResponse(
        buildGeoApiPayload(egress.ip, egress.geo, isLocalGeoReady(), {
          source: 'egress',
          domain: candidateDomain || null,
          mode
        })
      );
    }

    if (fallbackDomainResult) {
      return jsonResponse(
        buildGeoApiPayload(fallbackDomainResult.ip, fallbackDomainResult.geo, isLocalGeoReady(), {
          source: 'domain',
          domain: candidateDomain,
          mode
        })
      );
    }

    return jsonResponse({
      success: false,
      domain: candidateDomain || null,
      mode
    });
  }

  if (url.pathname === '/api/geoip') {
    const rawIp = url.searchParams.get('ip');
    const connectingIp = request.headers.get("CF-Connecting-IP");
    const targetIp = (rawIp || connectingIp || "").trim();

    // Anything that is not a public IP must never be forwarded to the third-party provider.
    if (targetIp) {
      const isIpLiteral = isIPv4(targetIp) || isIPv6(targetIp.replace(/^\[|\]$/g, ''));
      if (targetIp.toLowerCase() === 'localhost' || (isIpLiteral && !isPublicInternetIP(targetIp))) {
        return jsonResponse({
          success: true,
          ip: targetIp,
          city: 'Local',
          country: 'Private Network',
          flag: { emoji: '🛜' }
        });
      }
      if (!isIpLiteral) {
        return jsonResponse({ success: false, ip: targetIp });
      }
    }

    try {
      let geo: GeoIP | null = null;
      let resolvedIp = targetIp;
      if (targetIp) {
        geo = await fetchGeoIP(targetIp);
      } else {
        const egress = await discoverServerEgress(cache);
        if (egress) {
          resolvedIp = egress.ip;
          geo = egress.geo;
        }
      }

      if (geo) {
        return jsonResponse(
          buildGeoApiPayload(resolvedIp || 'server', geo, Boolean(resolvedIp && isLocalGeoReady()))
        );
      }

      // The local databases have no data for this IP: that is the answer, no third-party lookup.
      if (resolvedIp && isLocalGeoReady()) {
        return jsonResponse({ success: false, ip: resolvedIp, local: true });
      }

      // Secondary fallback only when local DB is not ready and primary lookup failed
      const fallbackIp = resolvedIp;
      const geoUrl = fallbackIp ? `https://ipwho.is/${encodeURIComponent(fallbackIp)}` : 'https://ipwho.is/';
      const geoRes = await fetch(geoUrl, {
        signal: AbortSignal.timeout(3500)
      });
      if (geoRes.ok) {
        const data = await geoRes.json();
        return jsonResponse(data);
      }
    } catch (e) {
      console.warn(`[System API] Failed resolving geoip for ${targetIp || 'server'}:`, e);
    }
    return jsonResponse({ success: false, ip: targetIp || 'unknown' });
  }

  if (url.pathname === '/api/resolve') {
    const domain = url.searchParams.get('name') || url.searchParams.get('domain');
    if (!domain) {
      return jsonResponse({ error: "Missing domain parameter" }, 400);
    }

    // Direct IPv4 check
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(domain)) {
      return jsonResponse({ ipv4: [domain], ipv6: [] });
    }

    // Direct IPv6 check
    if (/^([0-9a-fA-F]{0,4}:){1,7}[0-9a-fA-F]{0,4}$/.test(domain)) {
      return jsonResponse({ ipv4: [], ipv6: [domain] });
    }

    try {
      const { ipv4, ipv6 } = await resolveHostIps(domain, false);
      return jsonResponse({ ipv4, ipv6 });
    } catch (e) {
      console.error('DNS resolve failed:', e);
      return jsonResponse({ ipv4: [], ipv6: [], error: 'Internal server error' }, 500);
    }
  }

  return new Response("Not Found", { status: 404 });
}

const SERVER_EGRESS_CACHE_KEY = 'server:egress_info_v1';
const SERVER_EGRESS_CACHE_TTL_SEC = 86400;

let serverEgressMemCache: { ip: string; geo: GeoIP | null; expiresAt: number } | null = null;
let inFlightServerEgress: Promise<{ ip: string; geo: GeoIP | null } | null> | null = null;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function isUsablePublicHost(domain?: string | null): boolean {
  if (!domain) return false;
  const d = domain.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!d) return false;
  if (
    d === 'localhost' ||
    d === 'dns.example.com' ||
    d === 'example.com' ||
    d.endsWith('.example.com') ||
    d.endsWith('.example') ||
    d.endsWith('.example.net') ||
    d.endsWith('.example.org') ||
    d.endsWith('.invalid') ||
    d.endsWith('.test') ||
    d.endsWith('.local')
  ) {
    return false;
  }
  if (isIPv4(d) || isIPv6(d)) {
    return isPublicInternetIP(d);
  }
  return d.includes('.');
}

function isAnycastOrCdnGeo(geo: GeoIP | null | undefined): boolean {
  return Boolean(
    geo &&
      (geo.anycast ||
        geo.proxy?.is_anycast ||
        geo.proxy?.is_cdn ||
        geo.country_code?.toUpperCase() === 'ANYCAST')
  );
}

function buildGeoApiPayload(
  ip: string,
  geo: GeoIP,
  local: boolean,
  extra?: Record<string, unknown>
): Record<string, unknown> {
  const emoji =
    geo.country_code && geo.country_code.length === 2
      ? String.fromCodePoint(...geo.country_code.toUpperCase().split('').map((c) => 127397 + c.charCodeAt(0)))
      : geo.anycast
        ? '🌐'
        : '';

  return {
    success: true,
    ip,
    country: geo.country,
    country_code: geo.country_code,
    continent_code: geo.continent_code,
    region: geo.region,
    city: geo.city,
    latitude: geo.latitude,
    longitude: geo.longitude,
    timezone: { id: geo.timezone },
    isp: geo.isp,
    connection: { org: geo.org || geo.isp, asn: geo.as, domain: geo.as_domain },
    as_domain: geo.as_domain,
    confidence: geo.confidence,
    anycast: geo.anycast,
    proxy: geo.proxy,
    flag: { emoji },
    ...(local ? { local: true } : {}),
    ...extra
  };
}

async function resolveNodeDnsIps(domain: string): Promise<{ ipv4: string[]; ipv6: string[] }> {
  if (typeof process === 'undefined' || !process.versions?.node) {
    return { ipv4: [], ipv6: [] };
  }
  try {
    const dnsPromises = await import('node:dns/promises');
    const [res4, res6] = await Promise.allSettled([
      dnsPromises.resolve4(domain),
      dnsPromises.resolve6(domain)
    ]);
    return {
      ipv4: res4.status === 'fulfilled' && Array.isArray(res4.value) ? res4.value : [],
      ipv6: res6.status === 'fulfilled' && Array.isArray(res6.value) ? res6.value : []
    };
  } catch {
    return { ipv4: [], ipv6: [] };
  }
}

async function resolveDoHIps(domain: string): Promise<{ ipv4: string[]; ipv6: string[] }> {
  const queryType = async (type: 'A' | 'AAAA'): Promise<string[]> => {
    const servers = ['https://cloudflare-dns.com/dns-query', 'https://1.1.1.1/dns-query'];
    for (const s of servers) {
      try {
        const res = await fetch(`${s}?name=${encodeURIComponent(domain)}&type=${type}`, {
          headers: { Accept: 'application/dns-json' },
          signal: AbortSignal.timeout(3000)
        });
        if (res.ok) {
          const data = (await res.json()) as { Answer?: Array<{ type: number; data: string }> };
          if (Array.isArray(data?.Answer) && data.Answer.length > 0) {
            const typeNum = type === 'A' ? 1 : 28;
            return data.Answer
              .filter((ans) => ans.type === typeNum && typeof ans.data === 'string')
              .map((ans) => ans.data);
          }
        }
      } catch {
        // Continue to next resolver
      }
    }
    return [];
  };

  const [ipv4, ipv6] = await Promise.all([queryType('A'), queryType('AAAA')]);
  return { ipv4, ipv6 };
}

async function resolveHostIps(domain: string, preferNativeDns: boolean): Promise<{ ipv4: string[]; ipv6: string[] }> {
  if (preferNativeDns) {
    const native = await resolveNodeDnsIps(domain);
    if (native.ipv4.length > 0 || native.ipv6.length > 0) return native;
    return resolveDoHIps(domain);
  }
  const doh = await resolveDoHIps(domain);
  if (doh.ipv4.length > 0 || doh.ipv6.length > 0) return doh;
  return resolveNodeDnsIps(domain);
}

async function probePublicEgressIpOnly(): Promise<string | null> {
  // 1. Lightweight JSON IP endpoint
  try {
    const res = await fetch('https://api.ipify.org?format=json', {
      signal: AbortSignal.timeout(2500)
    });
    if (res.ok) {
      const data = (await res.json()) as { ip?: string };
      if (data?.ip && isPublicInternetIP(data.ip)) return data.ip.trim();
    }
  } catch {
    // Try next source
  }

  // 2. Cloudflare trace IP extraction
  try {
    const res = await fetch('https://1.1.1.1/cdn-cgi/trace', {
      signal: AbortSignal.timeout(2500)
    });
    if (res.ok) {
      const text = await res.text();
      const match = text.match(/^ip=(.+)$/m);
      const ip = match?.[1]?.trim();
      if (ip && isPublicInternetIP(ip)) return ip;
    }
  } catch {
    // Ignore
  }
  return null;
}

async function probeEgressViaIpApi(): Promise<{ ip: string; geo: GeoIP } | null> {
  try {
    const res = await fetch(
      'http://ip-api.com/json/?fields=status,country,countryCode,regionName,city,isp,org,as,timezone,query',
      { signal: AbortSignal.timeout(3000) }
    );
    if (res.ok) {
      const data = (await res.json()) as any;
      if (data?.status === 'success' && data.query && isPublicInternetIP(data.query)) {
        return {
          ip: String(data.query).trim(),
          geo: {
            country: data.country,
            country_code: data.countryCode,
            region: data.regionName,
            city: data.city,
            isp: data.isp,
            org: data.org,
            as: data.as,
            timezone: data.timezone
          }
        };
      }
    }
  } catch {
    // Ignore
  }
  return null;
}

/**
 * Discovers the server's public egress IP once and caches it for 24 hours.
 * When local MMDB is ready, resolves geo directly from local DB instead of calling external geo APIs.
 */
async function discoverServerEgress(cache: Cache | null): Promise<{ ip: string; geo: GeoIP | null } | null> {
  const now = Date.now();
  if (serverEgressMemCache && serverEgressMemCache.expiresAt > now) {
    const geo = isLocalGeoReady()
      ? (await fetchGeoIP(serverEgressMemCache.ip)) ?? serverEgressMemCache.geo
      : serverEgressMemCache.geo;
    return { ip: serverEgressMemCache.ip, geo };
  }

  if (cache) {
    const cached = await cacheUtils.get<{ ip: string; geo: GeoIP | null }>(cache, SERVER_EGRESS_CACHE_KEY);
    if (cached?.ip) {
      const geo = isLocalGeoReady()
        ? (await fetchGeoIP(cached.ip)) ?? cached.geo
        : cached.geo;
      serverEgressMemCache = {
        ip: cached.ip,
        geo,
        expiresAt: now + SERVER_EGRESS_CACHE_TTL_SEC * 1000
      };
      return { ip: cached.ip, geo };
    }
  }

  if (inFlightServerEgress) {
    return inFlightServerEgress;
  }

  inFlightServerEgress = (async () => {
    try {
      let egressIp: string | null = null;
      let resolvedGeo: GeoIP | null = null;

      if (isLocalGeoReady()) {
        egressIp = await probePublicEgressIpOnly();
        if (egressIp) {
          resolvedGeo = await fetchGeoIP(egressIp);
        } else {
          const fallback = await probeEgressViaIpApi();
          if (fallback) {
            egressIp = fallback.ip;
            resolvedGeo = (await fetchGeoIP(fallback.ip)) ?? fallback.geo;
          }
        }
      } else {
        const ipApi = await probeEgressViaIpApi();
        if (ipApi) {
          egressIp = ipApi.ip;
          resolvedGeo = ipApi.geo;
        } else {
          egressIp = await probePublicEgressIpOnly();
          if (egressIp) {
            resolvedGeo = await fetchGeoIP(egressIp);
          }
        }
      }

      if (!egressIp || !isPublicInternetIP(egressIp)) {
        return null;
      }

      const result = { ip: egressIp, geo: resolvedGeo };
      serverEgressMemCache = {
        ...result,
        expiresAt: Date.now() + SERVER_EGRESS_CACHE_TTL_SEC * 1000
      };
      if (cache) {
        await cacheUtils.set(cache, SERVER_EGRESS_CACHE_KEY, result, SERVER_EGRESS_CACHE_TTL_SEC);
      }
      return result;
    } finally {
      inFlightServerEgress = null;
    }
  })();

  return inFlightServerEgress;
}
