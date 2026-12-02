/**
 * Local unified GeoIP database (ip.mmdb): MMDB reader, background update (against a local fake download server),
 * lookup / API behaviour, clear log labels, and SERVERFULL_LOCATION masking. Needs the system `tar`. No real network.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { BlockPool, MmdbReader } from '../src/serverfull/geoip/mmdb';
import { initGeoIp } from '../src/serverfull/geoip';
import { DEFAULT_GEOIP_DB_URL, readGeoIpConfig } from '../src/serverfull/geoip/config';
import { fetchGeoIP, isLocalGeoReady, resolveClientGeoCountry } from '../src/utils/geoip';
import { handleSystemRequest } from '../src/api/system';
import { serializeSlimDestGeo } from '../src/pipeline/resolver/observability';
import { maskLogEntryForServerLocation, resolveServerIdentity } from '../src/utils/serverIdentity';

// ─── A tiny MMDB writer ──────────────────────────────────────────────────────

function control(type: number, size: number): Buffer {
  const extra: number[] = [];
  let low = size;
  if (size >= 285) {
    low = 30;
    extra.push((size - 285) >> 8, (size - 285) & 255);
  } else if (size >= 29) {
    low = 29;
    extra.push(size - 29);
  }
  return type <= 7 ? Buffer.from([(type << 5) | low, ...extra]) : Buffer.from([low, type - 7, ...extra]);
}

function uintBytes(n: number): Buffer {
  if (n === 0) return Buffer.alloc(0);
  const out: number[] = [];
  for (let v = n; v > 0; v >>>= 8) out.unshift(v & 0xff);
  return Buffer.from(out);
}

function encoder() {
  const chunks: Buffer[] = [];
  let length = 0;
  const write = (val: unknown): void => {
    const push = (b: Buffer) => { chunks.push(b); length += b.length; };
    if (typeof val === 'string') {
      const b = Buffer.from(val, 'utf-8');
      push(control(2, b.length));
      push(b);
    } else if (typeof val === 'boolean') {
      push(control(14, val ? 1 : 0));
    } else if (typeof val === 'number') {
      if (Number.isInteger(val) && val >= 0) {
        const b = uintBytes(val);
        push(control(6, b.length));
        push(b);
      } else {
        const b = Buffer.alloc(8);
        b.writeDoubleBE(val, 0);
        push(control(3, 8));
        push(b);
      }
    } else if (Array.isArray(val)) {
      push(control(11, val.length));
      for (const item of val) write(item);
    } else if (val && typeof val === 'object') {
      const entries = Object.entries(val);
      push(control(7, entries.length));
      for (const [k, v] of entries) {
        write(k);
        write(v);
      }
    }
  };
  return { write, get length() { return length; }, bytes: () => Buffer.concat(chunks) };
}

function v6Bits(ip: string): number[] {
  const [head, tail = ''] = ip.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const groups = [...a, ...Array(8 - a.length - b.length).fill('0'), ...b];
  return groups.flatMap((g) => Array.from({ length: 16 }, (_, i) => (parseInt(g, 16) >> (15 - i)) & 1));
}

function buildMmdb(type: string, networks: Array<[string, unknown]>, recordSize = 28, buildEpoch = Math.floor(Date.now() / 1000), padding = 0): Buffer {
  type Node = [Node | number | null, Node | number | null];
  const root: Node = [null, null];
  const data = encoder();
  if (padding) data.write('x'.repeat(padding));
  for (const [cidr, record] of networks) {
    const [ip, prefix] = cidr.split('/');
    const bits = ip.includes(':')
      ? v6Bits(ip).slice(0, Number(prefix))
      : [...Array(96).fill(0), ...ip.split('.').flatMap((o) => Array.from({ length: 8 }, (_, i) => (Number(o) >> (7 - i)) & 1)).slice(0, Number(prefix))];
    const offset = data.length;
    data.write(record);
    let node = root;
    bits.forEach((bit, i) => {
      if (i === bits.length - 1) node[bit] = offset;
      else {
        if (node[bit] === null) node[bit] = [null, null];
        node = node[bit] as Node;
      }
    });
  }
  const nodes: Node[] = [root];
  for (let i = 0; i < nodes.length; i++) for (const child of nodes[i]) if (Array.isArray(child)) nodes.push(child);
  const index = new Map(nodes.map((n, i) => [n, i]));
  const count = nodes.length;
  const value = (r: Node | number | null) => (r === null ? count : typeof r === 'number' ? count + 16 + r : index.get(r)!);
  const tree = Buffer.alloc((count * recordSize) / 4);
  nodes.forEach(([l, r], i) => {
    const [a, b] = [value(l), value(r)];
    if (recordSize === 24) {
      tree.writeUIntBE(a, i * 6, 3);
      tree.writeUIntBE(b, i * 6 + 3, 3);
    } else if (recordSize === 28) {
      tree.writeUIntBE(a & 0xffffff, i * 7, 3);
      tree[i * 7 + 3] = ((a >>> 24) << 4) | (b >>> 24);
      tree.writeUIntBE(b & 0xffffff, i * 7 + 4, 3);
    } else {
      tree.writeUInt32BE(a, i * 8);
      tree.writeUInt32BE(b, i * 8 + 4);
    }
  });
  const meta = encoder();
  meta.write({
    node_count: count, record_size: recordSize, ip_version: 6, database_type: type,
    binary_format_major_version: 2, binary_format_minor_version: 0, build_epoch: buildEpoch
  });
  return Buffer.concat([tree, Buffer.alloc(16), data.bytes(), Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1'), meta.bytes()]);
}

const names = (en: string) => ({ names: { de: `${en}-de`, en } });
const sampleRecord = (city: string) => ({
  city: names(city),
  country: { iso_code: 'VN', ...names('Vietnam') },
  subdivisions: [names('Ho Chi Minh'), names('Ignored')],
  location: { latitude: 'x', time_zone: 'Asia/Ho_Chi_Minh' }
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'geoip-test-'));

/** Builds a flat .tar.gz archive (like mmdb.bibica.net/ip.mmdb.tar.gz): ip.mmdb at root */
function flatArchive(filename: string, db: Buffer): Buffer {
  const work = fs.mkdtempSync(path.join(tmp, 'pack-flat-'));
  fs.writeFileSync(path.join(work, filename), db);
  execFileSync('tar', ['-czf', 'out.tar.gz', filename], { cwd: work });
  return fs.readFileSync(path.join(work, 'out.tar.gz'));
}

const mergedDb = (tag: string, padding = 0) =>
  buildMmdb(
    'Merged-IP-City-ASN',
    [
      // Normal residential IP: resolved matches country -> keeps city, region, timezone, coords, sparse proxy absent
      [
        '8.8.8.0/24',
        {
          city: names(tag),
          continent: { code: 'AS' },
          country: { iso_code: 'VN', ...names('Vietnam') },
          subdivisions: [names('Ho Chi Minh')],
          location: { latitude: 10.9794, longitude: 106.6485, time_zone: 'Asia/Ho_Chi_Minh' },
          asn: { autonomous_system_number: 45899, autonomous_system_organization: 'VNPT Corp', as_domain: 'vnpt.vn' },
          resolved: { country_code: 'VN', continent_code: 'AS', confidence: 'high' }
        }
      ],
      // Explicit anycast IP: must NOT leak AU/Sydney or registered_country
      [
        '1.1.1.0/24',
        {
          city: names('Sydney'),
          continent: { code: 'OC' },
          country: { iso_code: 'AU', ...names('Australia') },
          registered_country: { iso_code: 'AU', ...names('Australia') },
          location: { latitude: -33.8688, longitude: 151.209 },
          asn: { autonomous_system_number: 13335, autonomous_system_organization: 'Cloudflare, Inc.', as_domain: 'cloudflare.com' },
          proxy: { is_anonymous: true, is_anycast: true, is_cdn: true, is_proxy: true },
          resolved: { anycast: true, confidence: 'none' }
        }
      ],
      // CDN anycast where proxy.is_anycast is absent, but resolved.anycast is true
      [
        '142.250.4.0/24',
        {
          continent: { code: 'NA' },
          country: { iso_code: 'US', ...names('United States') },
          location: { latitude: 37.751, longitude: -97.822, time_zone: 'America/Chicago' },
          asn: { autonomous_system_number: 15169, autonomous_system_organization: 'Google LLC', as_domain: 'google.com' },
          proxy: { is_cdn: true, is_hosting: true },
          resolved: { anycast: true, confidence: 'none' }
        }
      ],
      // Disagreement case: MaxMind says US/Mountain View, IPinfo/resolved corrects to SG
      [
        '74.125.200.0/24',
        {
          city: names('Mountain View'),
          continent: { code: 'NA' },
          country: { iso_code: 'US', ...names('United States') },
          location: { latitude: 37.4056, longitude: -122.0775, time_zone: 'America/Los_Angeles' },
          asn: { autonomous_system_number: 15169, autonomous_system_organization: 'Google LLC', as_domain: 'google.com' },
          proxy: { is_cdn: true, is_hosting: true },
          resolved: { country_code: 'SG', continent_code: 'AS', confidence: 'low' }
        }
      ],
      // Origin VPS IP (non-CDN, non-anycast) for SERVERFULL_LOCATION masking checks
      [
        '45.77.12.0/24',
        {
          city: names('Ho Chi Minh City'),
          continent: { code: 'AS' },
          country: { iso_code: 'VN', ...names('Vietnam') },
          subdivisions: [names('Ho Chi Minh')],
          location: { latitude: 10.822, longitude: 106.6257, time_zone: 'Asia/Ho_Chi_Minh' },
          asn: { autonomous_system_number: 63760, autonomous_system_organization: 'AZDIGI Corporation', as_domain: 'azdigi.com' },
          proxy: { is_hosting: true },
          resolved: { country_code: 'VN', continent_code: 'AS', confidence: 'high' }
        }
      ],
      // VPN endpoint
      [
        '192.248.189.0/24',
        {
          city: names('Frankfurt'),
          continent: { code: 'EU' },
          country: { iso_code: 'DE', ...names('Germany') },
          asn: { autonomous_system_number: 20473, autonomous_system_organization: 'The Constant Company, LLC', as_domain: 'vultr.com' },
          proxy: { is_anonymous: true, is_hosting: true, is_proxy: true, is_vpn: true },
          resolved: { country_code: 'DE', continent_code: 'EU', confidence: 'high' }
        }
      ],
      ['2606:4700::/32', { city: names(`${tag}6`), continent: { code: 'AS' }, country: { iso_code: 'SG', ...names('Singapore') }, resolved: { country_code: 'SG', continent_code: 'AS', confidence: 'medium' } }]
    ],
    28,
    undefined,
    padding
  );

let currentRelease: { body: Buffer; sha?: string } | null = null;
const hits: string[] = [];
let status = 200;

const storage = http.createServer((req, res) => {
  res.writeHead(currentRelease ? 200 : 404);
  res.end(currentRelease?.body);
});
const api = http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://x');
  hits.push(url.pathname);
  if (status !== 200) {
    res.writeHead(status);
    return res.end();
  }
  if (!currentRelease) {
    res.writeHead(404);
    return res.end();
  }
  if (url.pathname.endsWith('.sha256')) {
    return res.end(`${currentRelease.sha ?? createHash('sha256').update(currentRelease.body).digest('hex')}  ip.mmdb.tar.gz\n`);
  }
  // Redirect to a separate storage origin cleanly
  res.writeHead(302, { Location: `http://localhost:${(storage.address() as any).port}/ip.mmdb.tar.gz` });
  res.end();
});

const externalCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const u = String(input);
  if (u.includes('ip-api.com') || u.includes('ipwho.is')) {
    externalCalls.push(u);
    return new Response(
      JSON.stringify({ status: 'success', countryCode: 'US', country: 'External', query: '45.77.12.34' }),
      { status: 200 }
    );
  }
  if (u.includes('api.ipify.org')) {
    return new Response(JSON.stringify({ ip: '45.77.12.34' }), { status: 200 });
  }
  if (u.includes('1.1.1.1/cdn-cgi/trace')) {
    return new Response('ip=45.77.12.34\n', { status: 200 });
  }
  return realFetch(input, init);
}) as typeof fetch;

async function run() {
  // 1. Reader: every record size, IPv4 / IPv6, pointers, unknown addresses
  const pool = new BlockPool(4);
  for (const size of [24, 28, 32]) {
    const file = path.join(tmp, `r${size}.mmdb`);
    fs.writeFileSync(file, buildMmdb('Merged-IP-City-ASN', [['8.8.8.0/24', sampleRecord('A')], ['5.0.0.0/8', sampleRecord('B')], ['2606:4700::/32', sampleRecord('C')]], size, undefined, 9000));
    const r = MmdbReader.open(file, pool);
    assert.deepEqual(r.lookup('8.8.8.200'), sampleRecord('A'));
    assert.deepEqual(r.lookup('5.200.1.1'), sampleRecord('B'));
    assert.deepEqual(r.lookup('2606:4700:1234::1'), sampleRecord('C'));
    assert.equal(r.lookup('8.8.9.1'), null);
    assert.equal(r.lookup('2001:4860::1'), null);
    assert.equal(r.lookup('not-an-ip'), null);
    assert.equal(r.get(r.find('8.8.8.8')!, ['subdivisions', 1, 'names', 'en']), 'Ignored');
    assert.equal(r.get(r.find('8.8.8.8')!, ['nothing', 'here']), undefined);
    r.close();
    assert.equal(pool.usedBlocks, 0, 'close() returns every block');
  }
  const broken = path.join(tmp, 'broken.mmdb');
  fs.writeFileSync(broken, 'definitely not a database');
  assert.throws(() => MmdbReader.open(broken, pool), /metadata not found/);
  const good = buildMmdb('Merged-IP-City-ASN', [['8.8.8.0/24', sampleRecord('A')]]);
  fs.writeFileSync(broken, good.subarray(good.length - 200));
  assert.throws(() => MmdbReader.open(broken, pool), /larger than the file/);
  console.log('  reader ok');

  // 2. Configuration: unified ip.mmdb only (legacy GeoLite2 vars are ignored)
  const defaults = readGeoIpConfig({}, '/data/dns_worker.sqlite');
  assert.equal(defaults.dataDir, path.resolve('/data/geoip'));
  assert.equal(defaults.databases.length, 1);
  assert.equal(defaults.databases[0].name, 'ip');
  assert.equal(defaults.databases[0].type, 'Merged');
  assert.equal(defaults.databases[0].url, DEFAULT_GEOIP_DB_URL);
  assert.equal(defaults.databases[0].download, true);
  assert.equal(defaults.syncIntervalHours, 24);

  const disabledCfg = readGeoIpConfig({ GEOIP_DB_URL: 'none' }, '/data/dns_worker.sqlite');
  assert.equal(disabledCfg.databases[0].download, false);

  const ignoredLegacyCfg = readGeoIpConfig({ GEOIP_CITY_URL: 'https://example.com/city.tar.gz' }, '/data/dns_worker.sqlite');
  assert.equal(ignoredLegacyCfg.databases.length, 1);
  assert.equal(ignoredLegacyCfg.databases[0].name, 'ip');

  await new Promise<void>((r) => storage.listen(0, 'localhost', () => r()));
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(api.address() as any).port}`;

  const dbPath = path.join(tmp, 'data', 'db.sqlite');
  const dir = path.join(tmp, 'data', 'geoip');
  const env: any = {
    GEOIP_DB_URL: `${base}/ip.mmdb.tar.gz`,
    GEOIP_YIELD_CHUNK_KB: 16,
    GEOIP_YIELD_SLEEP_MS: 1
  };
  const testConfig = (e: any = env) => {
    const c = readGeoIpConfig(e, dbPath);
    return { databases: c.databases.map((d) => ({ ...d, minBytes: 100 })) };
  };
  currentRelease = { body: flatArchive('ip.mmdb', mergedDb('MergedFirst', 20000)) };

  // 3. First start: not ready -> external provider answers; then download ip.mmdb + check clear log wording
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => logs.push(a.join(' '));
  let geo = initGeoIp(env, dbPath, testConfig());
  try {
    assert.equal(isLocalGeoReady(), false);
    assert.equal((await fetchGeoIP('4.4.4.4'))?.country, 'External');
    assert.equal(await geo.update(), true);
  } finally {
    console.log = origLog;
  }
  assert.equal(isLocalGeoReady(), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['ip.mmdb', 'ip.sha256']);
  assert.ok(logs.some((l) => l.includes('Downloading GeoIP database (ip.mmdb)...')));
  assert.ok(logs.some((l) => l.includes('GeoIP database updated (ip.mmdb,')));
  assert.ok(logs.some((l) => l.includes('Local GeoIP database (ip.mmdb) is ready')));

  // 4. Unified ip.mmdb lookup fidelity & fast country-only path
  externalCalls.length = 0;
  assert.deepEqual(await fetchGeoIP('::ffff:8.8.8.8'), {
    country: 'Vietnam',
    country_code: 'VN',
    continent_code: 'AS',
    city: 'MergedFirst',
    region: 'Ho Chi Minh',
    timezone: 'Asia/Ho_Chi_Minh',
    latitude: 10.9794,
    longitude: 106.6485,
    confidence: 'high',
    org: 'VNPT Corp',
    isp: 'VNPT Corp',
    as: 'AS45899 VNPT Corp',
    as_domain: 'vnpt.vn'
  });
  // Anycast: must NOT report Australia/Sydney
  assert.deepEqual(await fetchGeoIP('1.1.1.1'), {
    country: '',
    country_code: '',
    anycast: true,
    confidence: 'none',
    org: 'Cloudflare, Inc.',
    isp: 'Cloudflare, Inc.',
    as: 'AS13335 Cloudflare, Inc.',
    as_domain: 'cloudflare.com',
    proxy: { is_anycast: true, is_cdn: true, is_proxy: true, is_anonymous: true }
  });
  assert.deepEqual(await fetchGeoIP('142.250.4.95'), {
    country: '',
    country_code: '',
    anycast: true,
    confidence: 'none',
    org: 'Google LLC',
    isp: 'Google LLC',
    as: 'AS15169 Google LLC',
    as_domain: 'google.com',
    proxy: { is_hosting: true, is_cdn: true }
  });
  assert.deepEqual(await fetchGeoIP('74.125.200.132'), {
    country: 'Singapore',
    country_code: 'SG',
    continent_code: 'AS',
    confidence: 'low',
    org: 'Google LLC',
    isp: 'Google LLC',
    as: 'AS15169 Google LLC',
    as_domain: 'google.com',
    proxy: { is_hosting: true, is_cdn: true }
  });
  assert.equal((await fetchGeoIP('192.248.189.215'))?.proxy?.is_vpn, true);
  assert.equal((await fetchGeoIP('2606:4700::1111'))?.city, 'MergedFirst6');
  assert.equal(await fetchGeoIP('4.4.4.4'), null);
  assert.equal(await fetchGeoIP('192.168.1.1'), null);

  assert.equal(geo.lookupCountry('8.8.8.8'), 'VN');
  assert.equal(geo.lookupCountry('1.1.1.1'), null);
  assert.equal(await resolveClientGeoCountry(new Request('http://x'), '8.8.8.8'), 'VN');
  assert.equal(await resolveClientGeoCountry(new Request('http://x'), '4.4.4.4'), 'UNKNOWN');
  assert.equal(await resolveClientGeoCountry(new Request('http://x', { headers: { 'CF-IPCountry': 'jp' } }), '8.8.8.8'), 'JP');
  assert.equal(externalCalls.length, 0, 'no external provider once ip.mmdb is loaded');

  // 5. /api/geoip, /api/clientinfo, /api/server-info, SERVERFULL_LOCATION masking, & serializeSlimDestGeo
  const anycastApi = (await (await handleSystemRequest(new Request('http://x/api/geoip?ip=1.1.1.1'), {} as any)).json()) as any;
  assert.equal(anycastApi.success, true);
  assert.equal(anycastApi.local, true);
  assert.equal(anycastApi.anycast, true);
  assert.equal(anycastApi.as_domain, 'cloudflare.com');
  assert.equal(anycastApi.flag.emoji, '🌐');

  const clientInfoApi = (await (await handleSystemRequest(new Request('http://x/api/clientinfo', {
    headers: { 'CF-Connecting-IP': '8.8.8.8', 'CF-IPCountry': 'VN' }
  }), {} as any)).json()) as any;
  assert.equal(clientInfoApi.city, 'MergedFirst');
  assert.equal(clientInfoApi.asOrganization, 'VNPT Corp');
  assert.equal(clientInfoApi.asDomain, 'vnpt.vn');
  assert.equal(clientInfoApi.continentCode, 'AS');

  const srvLocRes = (await (await handleSystemRequest(new Request('http://x/api/server-info'), {
    SERVERFULL_LOCATION: 'BunnyCDN, SG'
  } as any)).json()) as any;
  assert.equal(srvLocRes.success, true);
  assert.equal(srvLocRes.source, 'location');
  assert.equal(srvLocRes.serverLocation, 'BunnyCDN, SG');
  assert.equal(srvLocRes.country_code, undefined);

  const srvDomainRes = (await (await handleSystemRequest(new Request('http://x/api/server-info'), {
    SERVERFULL_DOT_DOMAIN: '8.8.8.8'
  } as any)).json()) as any;
  assert.equal(srvDomainRes.success, true);
  assert.equal(srvDomainRes.source, 'domain');
  assert.equal(srvDomainRes.country_code, 'VN');
  assert.equal(srvDomainRes.local, true);

  // CDN/Anycast domain IP falls back to discovered server egress IP
  const srvCdnFallbackRes = (await (await handleSystemRequest(new Request('http://x/api/server-info'), {
    SERVERFULL_DOT_DOMAIN: '74.125.200.132'
  } as any)).json()) as any;
  assert.equal(srvCdnFallbackRes.success, true);
  assert.equal(srvCdnFallbackRes.source, 'egress');
  assert.equal(srvCdnFallbackRes.ip, '45.77.12.34');

  // SERVERFULL_LOCATION must also mask /api/geoip for server egress / server IP and matching Query Logs / Log Details
  const maskedEnv = {
    SERVERFULL_LOCATION: 'BunnyCDN, SG',
    SERVERFULL_DOT_DOMAIN: '45.77.12.34'
  } as any;
  const maskedGeoApi = (await (await handleSystemRequest(new Request('http://x/api/geoip?ip=45.77.12.34'), maskedEnv)).json()) as any;
  assert.equal(maskedGeoApi.success, true);
  assert.equal(maskedGeoApi.ip, 'BunnyCDN');
  assert.equal(maskedGeoApi.country_code, 'SG');
  assert.equal(maskedGeoApi.city, undefined);

  const serverIdentity = (await resolveServerIdentity(maskedEnv))!;
  assert.ok(serverIdentity.ips.has('45.77.12.34'));
  const maskedOriginLog = maskLogEntryForServerLocation({
    domain: 'web.other.net',
    answer: '45.77.12.34',
    client_ip: '8.8.8.8',
    geo_country: 'VN',
    dest_country_code: 'VN',
    dest_country: 'Vietnam',
    dest_isp: 'AZDIGI Corporation',
    dest_geoip: JSON.stringify({ city: 'Ho Chi Minh City', latitude: 10.822, longitude: 106.6257, as_domain: 'azdigi.com' })
  }, serverIdentity);
  assert.equal(maskedOriginLog.answer, 'BunnyCDN');
  assert.equal(maskedOriginLog.dest_country_code, 'SG');
  assert.equal(maskedOriginLog.dest_country, 'Singapore');
  assert.equal(maskedOriginLog.dest_isp, 'BunnyCDN');
  assert.equal(maskedOriginLog.dest_geoip, '');

  const untouchedLog = maskLogEntryForServerLocation({
    domain: 'cloudflare.com',
    answer: '1.1.1.1',
    client_ip: '8.8.8.8',
    geo_country: 'VN',
    dest_country_code: 'ANYCAST',
    dest_country: 'Anycast',
    dest_isp: 'Cloudflare, Inc.'
  }, serverIdentity);
  assert.equal(untouchedLog.answer, '1.1.1.1');
  assert.equal(untouchedLog.dest_isp, 'Cloudflare, Inc.');

  const slimJson = serializeSlimDestGeo({
    country: 'United States',
    country_code: 'US',
    continent_code: 'NA',
    city: 'Mountain View',
    region: 'California',
    timezone: 'America/Los_Angeles',
    latitude: 37.4056789,
    longitude: -122.0775123,
    isp: 'Google LLC',
    org: 'Google LLC',
    as: 'AS15169 Google LLC',
    as_domain: 'google.com',
    confidence: 'high',
    proxy: { is_hosting: true, is_vpn: false }
  });
  const slimParsed = JSON.parse(slimJson);
  assert.equal(slimParsed.country, undefined);
  assert.equal(slimParsed.country_code, undefined);
  assert.equal(slimParsed.isp, undefined);
  assert.equal(slimParsed.org, undefined);
  assert.equal(slimParsed.confidence, undefined);
  assert.equal(slimParsed.latitude, 37.4057);
  assert.deepEqual(slimParsed.proxy, { is_hosting: true });
  console.log('  lookups, API, slim dest_geoip & SERVERFULL_LOCATION masking ok');

  // 6. SQLite destination & ISP analytics
  const { initServerfullDb } = await import('../src/serverfull/db');
  const { LogModel } = await import('../src/models/log');
  const { LogAggregationModel } = await import('../src/models/log/aggregation');
  const sqliteDb = initServerfullDb(dbPath);
  const agg = new LogAggregationModel(sqliteDb as any);
  const logModel = new LogModel(sqliteDb as any, {} as any);
  const baseTs = Math.floor(Date.now() / 1000) - 300;
  const g1 = await fetchGeoIP('1.1.1.1');
  const g2 = await fetchGeoIP('74.125.200.132');
  const stmts = [
    logModel.createInsertStatement({
      id: 1, profile_id: 'p1', timestamp: baseTs, client_ip: '8.8.8.8', geo_country: 'VN',
      domain: 'cloudflare.com', record_type: 'A', action: 'PASS', answer: '1.1.1.1',
      dest_geoip: JSON.stringify(g1), dest_country_code: 'ANYCAST', dest_country: 'Anycast', dest_isp: g1?.isp || null
    }),
    logModel.createInsertStatement({
      id: 2, profile_id: 'p1', timestamp: baseTs, client_ip: '8.8.8.8', geo_country: 'VN',
      domain: 'google.com', record_type: 'A', action: 'PASS', answer: '74.125.200.132',
      dest_geoip: JSON.stringify(g2), dest_country_code: 'SG', dest_country: 'Singapore', dest_isp: g2?.isp || null
    })
  ];
  await (sqliteDb as any).batch(stmts);
  const dests = await logModel.getDestinations('p1', baseTs - 60, baseTs + 60);
  assert.deepEqual(
    dests.map((d) => [d.country_code, d.count]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [['ANYCAST', 1], ['SG', 1]]
  );
  const anycastIsps = await logModel.getISPByCountry('p1', 'ANYCAST', baseTs - 60, baseTs + 60);
  assert.deepEqual(anycastIsps, [{ name: 'Cloudflare, Inc.', count: 1 }]);
  const rollupStmts = agg.createRollupUpsertStatements([
    { profile_id: 'p1', timestamp: baseTs, client_ip: '8.8.8.8', geo_country: 'VN', domain: 'cloudflare.com', record_type: 'A', action: 'PASS', dest_geoip: JSON.stringify(g1) }
  ]);
  assert.ok(rollupStmts.length > 0);
  sqliteDb.close();
  console.log('  sqlite analytics ok');

  // 7. Unchanged checksum skips download
  hits.length = 0;
  assert.equal(await geo.update(), true);
  assert.deepEqual(hits, ['/ip.mmdb.tar.gz.sha256']);

  // 8. Failures keep the current database
  const keeps = async (label: string) => {
    assert.equal(await geo.update(), false, label);
    assert.equal((await fetchGeoIP('8.8.8.8'))?.city, 'MergedFirst', label);
    assert.equal(fs.readdirSync(dir).length, 2, `${label}: no leftovers`);
  };
  currentRelease = { body: flatArchive('ip.mmdb', mergedDb('Bad', 20000)), sha: 'a'.repeat(64) };
  await keeps('checksum mismatch');
  currentRelease = { body: Buffer.from('not a gzip file') };
  await keeps('damaged archive');
  currentRelease = { body: flatArchive('ip.mmdb', Buffer.from('garbage'.repeat(100))) };
  await keeps('not a database');
  currentRelease = { body: flatArchive('ip.mmdb', buildMmdb('GeoLite2-ASN', [['8.8.8.0/24', { autonomous_system_number: 1 }]], 24)) };
  await keeps('wrong database type');
  currentRelease = { body: flatArchive('ip.mmdb', mergedDb('Tiny')) };
  await keeps('much smaller than the current one');
  for (const code of [429, 500]) {
    status = code;
    await keeps(`HTTP ${code}`);
  }
  status = 200;
  console.log('  failures ok');

  // 9. New release swaps in place & invalidates LRU lookup cache
  currentRelease = { body: flatArchive('ip.mmdb', mergedDb('MergedSecond', 20000)) };
  assert.equal(await geo.update(), true);
  assert.equal((await fetchGeoIP('8.8.8.8'))?.city, 'MergedSecond');
  assert.equal(geo.lookupCountry('8.8.8.8'), 'VN');
  await geo.dispose();
  assert.equal(isLocalGeoReady(), false);

  // 10. Restart loads from disk without network when GEOIP_DB_URL=none
  hits.length = 0;
  geo = initGeoIp({ GEOIP_DB_URL: 'none' } as any, dbPath);
  assert.equal(isLocalGeoReady(), true);
  assert.equal((await fetchGeoIP('8.8.8.8'))?.city, 'MergedSecond');
  assert.equal(hits.length, 0);
  await geo.dispose();

  // 11. Damaged local ip.mmdb is re-downloaded; partial leftovers are removed
  fs.writeFileSync(path.join(dir, 'ip.mmdb'), 'damaged');
  fs.writeFileSync(path.join(dir, 'ip.download.1.tar.gz'), 'partial');
  geo = initGeoIp(env, dbPath, testConfig());
  assert.equal(isLocalGeoReady(), false);
  assert.ok(!fs.existsSync(path.join(dir, 'ip.download.1.tar.gz')));
  for (let i = 0; i < 500 && !isLocalGeoReady(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(isLocalGeoReady(), true);
  await geo.dispose();

  // 12. Silent server timeout & stop() abort
  const silent = http.createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
  const silentEnv = { ...env, GEOIP_DB_URL: `http://127.0.0.1:${(silent.address() as any).port}/ip.mmdb.tar.gz`, GEOIP_FETCH_TIMEOUT_MS: 500 };
  geo = initGeoIp(silentEnv, dbPath, testConfig(silentEnv));
  let started = Date.now();
  assert.equal(await geo.update(), false);
  assert.ok(Date.now() - started < 5000, 'stalled request times out');
  await geo.dispose();
  geo = initGeoIp({ ...silentEnv, GEOIP_FETCH_TIMEOUT_MS: 60000 }, dbPath, testConfig(silentEnv));
  started = Date.now();
  const pending = geo.update();
  setTimeout(() => geo.stop(), 100);
  assert.equal(await pending, false);
  assert.ok(Date.now() - started < 5000, 'stop() aborts the request');
  await geo.dispose();
  silent.closeAllConnections();
  silent.close();

  // 13. GEOIP_SYNC_MAX_RETRIES caps short retries & uses clear GeoIP database labels
  const retryEnv = {
    ...env,
    GEOIP_DB_URL: `${base}/ip.mmdb.tar.gz?status=429`,
    GEOIP_SYNC_MAX_RETRIES: 2,
    GEOIP_SYNC_RETRY_MINUTES: 30,
    GEOIP_SYNC_INTERVAL_HOURS: 24
  };
  status = 429;
  geo = initGeoIp(retryEnv, dbPath, testConfig(retryEnv));
  assert.equal(geo.config.syncMaxRetries, 2);
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => warns.push(a.join(' '));
  try {
    assert.equal(await geo.update(), false);
    assert.equal(await geo.update(), false);
    assert.equal(await geo.update(), false);
    assert.equal(await geo.update(), false);
  } finally {
    console.warn = origWarn;
    status = 200;
  }
  const dbWarns = warns.filter((w) => w.includes('GeoIP database (ip.mmdb) update failed'));
  assert.ok(dbWarns[0].includes('Retrying in 30 min (1/2).'), dbWarns[0]);
  assert.ok(dbWarns[1].includes('Retrying in 30 min (2/2).'), dbWarns[1]);
  assert.ok(dbWarns[2].includes('Max retries (2) reached; next check in 24 h.'), dbWarns[2]);
  assert.ok(dbWarns[3].includes('Retrying in 30 min (1/2).'), dbWarns[3]);
  await geo.dispose();
  console.log('  max retries ok');

  api.close();
  storage.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('geoip mmdb tests passed');
  process.exit(0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
