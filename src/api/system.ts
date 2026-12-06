import { Env } from '../types';
import { cacheUtils } from '../utils/cache';
import { PROBE_NONCE_RE, getActiveProfileId, getVerifyProbe } from '../utils/activeDns';
import { getPresetEchFrontingDomains } from '../utils/ech/constants';
import { fetchGeoIP, isLocalGeoReady, GeoIP, GeoIPConfidence, GeoIPProxyFlags } from '../utils/geoip';
import { isPublicInternetIP, isIPv4, isIPv6 } from '../utils/validator';
import { isServerfullEnv } from '../utils/serverfullEnv';
import {
  buildFlagEmoji,
  buildServerLocationGeoPayload,
  discoverServerEgress,
  isAnycastOrCdnGeo,
  isUsablePublicHost,
  normalizeIpToken,
  resolveHostIps,
  resolveServerIdentity
} from '../utils/serverIdentity';
import { getIconConfig, iconErrorResponse, iconHitResponse, iconMissResponse, lookupWebsiteIcon, normalizeIconDomain } from '../utils/websiteIcon';
import {
  DEFAULT_SUBSTITUTE_DOMAIN,
  getPresetUpstreams,
  getPresetExternalFilters,
  getDefaultProfileFilterUrls
} from '../constants/presets';
import { systemListsManager } from '../lib/filtering/systemListsManager';
import { getMaxCustomLists } from '../constants/presets';
import { getDomainUpstreamLimits } from '../lib/domainUpstreams';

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
    const { maxLines, maxDomains, maxUpstreams } = getDomainUpstreamLimits(env);
    return new Response(JSON.stringify({
      maxCustomLists: getMaxCustomLists(env),
      domainUpstreams: { maxLines, maxDomains, maxUpstreams }
    }), { headers: { 'Content-Type': 'application/json' } });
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

    // VPS: the DNS server's address is simply the address of its own domain.
    // No CDN skipping and no outbound-IP probing (that is only needed on Cloudflare, which has no fixed IP).
    if (isServerfull && candidateDomain) {
      const host = candidateDomain.replace(/^\[|\]$/g, '');
      let ip: string | undefined;
      if (isIPv4(host) || isIPv6(host)) {
        if (isPublicInternetIP(host)) ip = host;
      } else {
        const resolved = await resolveHostIps(candidateDomain, true);
        ip = [...resolved.ipv4, ...resolved.ipv6].find((addr) => isPublicInternetIP(addr));
      }
      if (ip) {
        const geo = await fetchGeoIP(ip).catch(() => null);
        const extra = { source: 'domain', domain: candidateDomain, mode };
        return jsonResponse(
          geo ? buildGeoApiPayload(ip, geo, isLocalGeoReady(), extra) : { success: true, ip, ...extra }
        );
      }
    }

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
      const serverIdentity = env.SERVERFULL_LOCATION?.trim()
        ? await resolveServerIdentity(env, url.hostname, cache)
        : null;

      if (
        serverIdentity &&
        (!targetIp || serverIdentity.ips.has(normalizeIpToken(targetIp)))
      ) {
        return jsonResponse(buildServerLocationGeoPayload(serverIdentity.location));
      }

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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function buildGeoApiPayload(
  ip: string,
  geo: GeoIP,
  local: boolean,
  extra?: Record<string, unknown>
): Record<string, unknown> {
  const emoji = buildFlagEmoji(geo.country_code, geo.anycast);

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
