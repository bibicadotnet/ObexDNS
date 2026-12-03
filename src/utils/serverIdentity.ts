import { Env, ResolutionLog } from '../types';
import { cacheUtils } from './cache';
import { fetchGeoIP, isLocalGeoReady, type GeoIP } from './geoip';
import { isIPv4, isIPv6, isPublicInternetIP } from './validator';

export interface ParsedServerLocation {
  raw: string;
  label: string;
  countryCode?: string;
  country?: string;
  emoji?: string;
}

export interface ServerIdentity {
  location: ParsedServerLocation;
  domains: string[];
  ips: Set<string>;
}

const SERVER_EGRESS_CACHE_KEY = 'server:egress_info_v1';
const SERVER_EGRESS_CACHE_TTL_SEC = 86400;
const SERVER_EGRESS_NEG_TTL_MS = 60 * 1000;
const SERVER_IDENTITY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** Retry delay when the identity is incomplete (resolution timed out or found no server IP at all). */
const SERVER_IDENTITY_RETRY_TTL_MS = 5 * 60 * 1000;

let regionNamesEn: Intl.DisplayNames | null | undefined;
let serverEgressMemCache: { ip: string; geo: GeoIP | null; expiresAt: number } | null = null;
let serverEgressNegUntil = 0;
let inFlightServerEgress: Promise<{ ip: string; geo: GeoIP | null } | null> | null = null;

let identityCache: { fingerprint: string; identity: ServerIdentity; expiresAt: number } | null = null;
let inFlightIdentity: { fingerprint: string; promise: Promise<ServerIdentity> } | null = null;

export function buildFlagEmoji(countryCode?: string, anycast?: boolean): string {
  if (countryCode && countryCode.length === 2) {
    return String.fromCodePoint(
      ...countryCode.toUpperCase().split('').map((c) => 127397 + c.charCodeAt(0))
    );
  }
  return anycast ? '🌐' : '';
}

function countryNameEn(code: string): string {
  const upper = code.toUpperCase();
  try {
    if (regionNamesEn === undefined) {
      regionNamesEn =
        typeof Intl !== 'undefined' && Intl.DisplayNames
          ? new Intl.DisplayNames(['en'], { type: 'region' })
          : null;
    }
    return regionNamesEn?.of(upper) || upper;
  } catch {
    return upper;
  }
}

export function normalizeIpToken(raw: string): string {
  const stripped = raw.trim().replace(/^\[|\]$/g, '');
  if (stripped.toLowerCase().startsWith('::ffff:')) {
    const v4 = stripped.slice(7);
    if (isIPv4(v4)) return v4;
  }
  return stripped.toLowerCase();
}

/**
 * Parses `SERVERFULL_LOCATION` (e.g. `"BunnyCDN, SG"`) into label + optional ISO country metadata.
 */
export function parseServerLocation(raw?: string | null): ParsedServerLocation | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  const parts = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (parts.length >= 2) {
    const tail = parts[parts.length - 1];
    if (/^[a-zA-Z]{2}$/.test(tail)) {
      const countryCode = tail.toUpperCase();
      return {
        raw: trimmed,
        label: parts.slice(0, -1).join(', '),
        countryCode,
        country: countryNameEn(countryCode),
        emoji: buildFlagEmoji(countryCode)
      };
    }
  }

  return {
    raw: trimmed,
    label: trimmed,
    country: trimmed
  };
}

export function isUsablePublicHost(domain?: string | null): boolean {
  if (!domain) return false;
  const d = domain.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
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

export function isAnycastOrCdnGeo(geo: GeoIP | null | undefined): boolean {
  return Boolean(
    geo &&
      (geo.anycast ||
        geo.proxy?.is_anycast ||
        geo.proxy?.is_cdn ||
        geo.country_code?.toUpperCase() === 'ANYCAST')
  );
}

export async function resolveNodeDnsIps(domain: string): Promise<{ ipv4: string[]; ipv6: string[] }> {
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

export async function resolveDoHIps(domain: string): Promise<{ ipv4: string[]; ipv6: string[] }> {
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

export async function resolveHostIps(
  domain: string,
  preferNativeDns: boolean
): Promise<{ ipv4: string[]; ipv6: string[] }> {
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
export async function discoverServerEgress(
  cache: Cache | null
): Promise<{ ip: string; geo: GeoIP | null } | null> {
  const now = Date.now();
  if (serverEgressMemCache && serverEgressMemCache.expiresAt > now) {
    const geo = isLocalGeoReady()
      ? (await fetchGeoIP(serverEgressMemCache.ip)) ?? serverEgressMemCache.geo
      : serverEgressMemCache.geo;
    return { ip: serverEgressMemCache.ip, geo };
  }

  if (now < serverEgressNegUntil) {
    return null;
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
        serverEgressNegUntil = Date.now() + SERVER_EGRESS_NEG_TTL_MS;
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

export function collectConfiguredServerDomains(env: Partial<Env>, extraHosts: string[] = []): string[] {
  const e = env as Record<string, unknown>;
  const rawTokens: string[] = [];

  for (const key of ['SERVERFULL_DOT_DOMAIN', 'DOT_DOMAIN', 'CERTBOT_DOMAINS']) {
    const val = typeof e[key] === 'string' ? (e[key] as string) : '';
    if (val) {
      for (const item of val.split(',')) rawTokens.push(item);
    }
  }
  for (const h of extraHosts) {
    if (h) rawTokens.push(h);
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of rawTokens) {
    let clean = token.trim().toLowerCase().replace(/^https?:\/\//, '');
    clean = clean.split('/')[0].replace(/:\d+$/, '').replace(/^\*\./, '').replace(/\.$/, '');
    if (!clean || seen.has(clean)) continue;
    if (!isUsablePublicHost(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Resolves and caches the configured server identity (configured location, hostnames, and non-CDN origin IPs)
 * so Query Logs, Log Details, and `/api/geoip` can mask the real server location cleanly.
 */
export async function resolveServerIdentity(
  env: Partial<Env>,
  extraHost?: string,
  cache: Cache | null = null
): Promise<ServerIdentity | null> {
  const location = parseServerLocation(env.SERVERFULL_LOCATION);
  if (!location) return null;

  const domains = collectConfiguredServerDomains(env, extraHost ? [extraHost] : []);
  const fingerprint = `${location.raw}|${domains.join(',')}|${isLocalGeoReady() ? 1 : 0}`;
  const now = Date.now();

  if (identityCache && identityCache.fingerprint === fingerprint && identityCache.expiresAt > now) {
    return identityCache.identity;
  }

  if (inFlightIdentity && inFlightIdentity.fingerprint === fingerprint) {
    return inFlightIdentity.promise;
  }

  const task = (async (): Promise<ServerIdentity> => {
    const ips = new Set<string>();
    const preferNativeDns = typeof process !== 'undefined' && Boolean(process.versions?.node);

    let resolutionSettled = false;
    const resolveWithTimeout = Promise.allSettled([
      discoverServerEgress(cache).then((egress) => {
        if (egress?.ip && isPublicInternetIP(egress.ip)) {
          ips.add(normalizeIpToken(egress.ip));
        }
      }),
      ...domains.map(async (host) => {
        const clean = host.replace(/^\[|\]$/g, '');
        if (isIPv4(clean) || isIPv6(clean)) {
          if (isPublicInternetIP(clean)) ips.add(normalizeIpToken(clean));
          return;
        }
        const resolved = await resolveHostIps(clean, preferNativeDns);
        for (const candidate of [...resolved.ipv4, ...resolved.ipv6]) {
          if (!isPublicInternetIP(candidate)) continue;
          if (isLocalGeoReady()) {
            const geo = await fetchGeoIP(candidate).catch(() => null);
            if (isAnycastOrCdnGeo(geo)) continue;
          }
          ips.add(normalizeIpToken(candidate));
        }
      })
    ]).then((results) => {
      resolutionSettled = true;
      return results;
    });

    await Promise.race([
      resolveWithTimeout,
      new Promise<void>((resolve) => setTimeout(resolve, 2500))
    ]);

    const identity: ServerIdentity = { location, domains, ips };
    // Only keep the identity for the full TTL when every lookup finished inside the timeout and at least one
    // server IP was found. Otherwise (slow/failed DNS or egress discovery) retry soon instead of masking
    // nothing for 6 hours. Lookups still running keep adding to `ips`, so a late result is picked up too.
    const complete = resolutionSettled && ips.size > 0;
    identityCache = {
      fingerprint,
      identity,
      expiresAt: Date.now() + (complete ? SERVER_IDENTITY_CACHE_TTL_MS : SERVER_IDENTITY_RETRY_TTL_MS)
    };
    return identity;
  })();

  inFlightIdentity = { fingerprint, promise: task };
  try {
    return await task;
  } finally {
    if (inFlightIdentity?.fingerprint === fingerprint) {
      inFlightIdentity = null;
    }
  }
}

export function matchesServerDomain(domain: string | undefined | null, serverDomains: string[]): boolean {
  if (!domain || serverDomains.length === 0) return false;
  const clean = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!clean) return false;
  return serverDomains.some((sd) => clean === sd || clean.endsWith(`.${sd}`));
}

function isIpLiteralToken(val: string): boolean {
  const s = val.trim().replace(/^\[|\]$/g, '');
  return isIPv4(s) || isIPv6(s);
}

/**
 * Checks whether a DNS query / log entry resolves to or targets this server.
 */
export function isServerDestination(
  domain: string | undefined | null,
  answer: string | undefined | null,
  identity: ServerIdentity
): boolean {
  if (matchesServerDomain(domain, identity.domains)) {
    return true;
  }
  if (!answer || identity.ips.size === 0) return false;
  for (const part of answer.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (isIpLiteralToken(trimmed) && identity.ips.has(normalizeIpToken(trimmed))) {
      return true;
    }
    const hintMatch = trimmed.match(/(?:ipv4hint|ipv6hint)=([^\s]+)/gi);
    if (hintMatch) {
      for (const h of hintMatch) {
        const val = h.slice(h.indexOf('=') + 1);
        for (const ip of val.split(',')) {
          if (identity.ips.has(normalizeIpToken(ip))) return true;
        }
      }
    }
  }
  return false;
}

export function maskAnswerText(
  answer: string,
  identity: ServerIdentity,
  domainMatched: boolean
): string {
  if (!answer) return answer;
  const label = identity.location.label;
  const parts = answer
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (let part of parts) {
    if (isIpLiteralToken(part)) {
      const normalized = normalizeIpToken(part);
      const shouldMask =
        identity.ips.has(normalized) || (domainMatched && isPublicInternetIP(normalized));
      if (shouldMask) {
        if (!out.includes(label)) out.push(label);
        continue;
      }
    } else {
      for (const ip of identity.ips) {
        if (part.toLowerCase().includes(ip)) {
          part = part.replace(new RegExp(ip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), label);
        }
      }
    }
    out.push(part);
  }
  return out.join(', ');
}

export function isServerClientIp(clientIp: string | undefined | null, identity: ServerIdentity): boolean {
  if (!clientIp || identity.ips.size === 0) return false;
  return identity.ips.has(normalizeIpToken(clientIp));
}

export function maskLogEntryForServerLocation<T extends Partial<ResolutionLog>>(
  log: T,
  identity: ServerIdentity
): T {
  const destMatched = isServerDestination(log.domain, log.answer, identity);
  const clientMatched = isServerClientIp(log.client_ip, identity);
  if (!destMatched && !clientMatched) return log;

  const domainMatched = matchesServerDomain(log.domain, identity.domains);
  const next: T = { ...log };

  if (destMatched) {
    if (typeof next.answer === 'string' && next.answer) {
      next.answer = maskAnswerText(next.answer, identity, domainMatched);
    }
    next.dest_country_code = identity.location.countryCode || null;
    next.dest_country = identity.location.country || identity.location.label || null;
    next.dest_isp = identity.location.label;
    next.dest_geoip = '';
  }

  if (clientMatched) {
    next.client_ip = identity.location.label;
    next.geo_country = identity.location.countryCode || 'UNKNOWN';
    (next as any).client_geoip = JSON.stringify({
      country_code: identity.location.countryCode,
      country: identity.location.country || identity.location.label,
      isp: identity.location.label
    });
  }

  return next;
}

export function buildServerLocationGeoPayload(location: ParsedServerLocation): Record<string, unknown> {
  return {
    success: true,
    ip: location.label,
    country: location.country || location.label,
    country_code: location.countryCode,
    isp: location.label,
    connection: { org: location.label },
    flag: { emoji: location.emoji || '' },
    serverLocation: location.raw,
    local: true
  };
}
