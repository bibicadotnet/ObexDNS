/**
 * Local GeoIP databases: MMDB reader, background update (against a local fake download server) and the lookup /
 * API behaviour once they are loaded. Needs the system `tar`. No network, no real MaxMind file.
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
import { readGeoIpConfig } from '../src/serverfull/geoip/config';
import { fetchGeoIP, isLocalGeoReady, resolveClientGeoCountry } from '../src/utils/geoip';
import { handleSystemRequest } from '../src/api/system';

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

function uintBytes(v: number): Buffer {
  const out: number[] = [];
  for (let n = v; n > 0; n = Math.floor(n / 256)) out.unshift(n % 256);
  return Buffer.from(out);
}

/** Encodes values into one section; repeated strings become pointers, like real databases. */
function encoder() {
  const chunks: Buffer[] = [];
  let length = 0;
  const strings = new Map<string, number>();
  const push = (b: Buffer) => {
    chunks.push(b);
    length += b.length;
  };
  const write = (v: unknown): void => {
    if (typeof v === 'string') {
      const seen = strings.get(v);
      if (seen !== undefined && seen < 2048) return push(Buffer.from([0x20 | (seen >> 8), seen & 255]));
      strings.set(v, length);
      const b = Buffer.from(v);
      push(control(2, b.length));
      return push(b);
    }
    if (typeof v === 'number') {
      const b = uintBytes(v);
      push(control(b.length > 4 ? 9 : 6, b.length));
      return push(b);
    }
    if (Array.isArray(v)) {
      push(control(11, v.length));
      return v.forEach(write);
    }
    const entries = Object.entries(v as Record<string, unknown>);
    push(control(7, entries.length));
    for (const [k, val] of entries) {
      write(k);
      write(val);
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
const cityRecord = (city: string) => ({
  city: names(city),
  country: { iso_code: 'VN', ...names('Vietnam') },
  subdivisions: [names('Ho Chi Minh'), names('Ignored')],
  location: { latitude: 'x', time_zone: 'Asia/Ho_Chi_Minh' }
});
const cityDb = (city: string, padding = 0) =>
  buildMmdb('GeoLite2-City', [
    ['8.8.8.0/24', cityRecord(city)],
    ['1.1.1.0/24', { registered_country: { iso_code: 'AU', ...names('Australia') } }],
    ['2606:4700::/32', cityRecord(`${city}6`)]
  ], 28, undefined, padding);
const asnDb = () =>
  buildMmdb('GeoLite2-ASN', [
    ['8.8.8.0/24', { autonomous_system_number: 15169, autonomous_system_organization: 'GOOGLE' }],
    ['9.9.9.0/24', { autonomous_system_number: 19281, autonomous_system_organization: 'QUAD9' }]
  ], 24);

// ─── Test run ────────────────────────────────────────────────────────────────

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'geoip-test-'));

/** Builds the .tar.gz layout MaxMind ships: <edition>_<date>/<edition>.mmdb */
function archive(edition: string, db: Buffer): Buffer {
  const work = fs.mkdtempSync(path.join(tmp, 'pack-'));
  const folder = `${edition}_20261127`;
  fs.mkdirSync(path.join(work, folder));
  fs.writeFileSync(path.join(work, folder, `${edition}.mmdb`), db);
  fs.writeFileSync(path.join(work, folder, 'LICENSE.txt'), 'test');
  execFileSync('tar', ['-czf', 'out.tar.gz', folder], { cwd: work });
  return fs.readFileSync(path.join(work, 'out.tar.gz'));
}

const releases = new Map<string, { body: Buffer; sha?: string }>();
const hits: string[] = [];
const storageAuth: Array<string | undefined> = [];
let status = 200;

const storage = http.createServer((req, res) => {
  storageAuth.push(req.headers.authorization);
  const body = releases.get(req.url!.slice(1))?.body;
  res.writeHead(body ? 200 : 404);
  res.end(body);
});
const api = http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://x');
  const edition = url.pathname.slice(1);
  const suffix = url.searchParams.get('suffix')!;
  hits.push(`${edition} ${suffix}`);
  if (req.headers.authorization !== `Basic ${Buffer.from('123:secret').toString('base64')}` || status !== 200) {
    res.writeHead(status !== 200 ? status : 401);
    return res.end();
  }
  const release = releases.get(edition);
  if (!release) {
    res.writeHead(404);
    return res.end();
  }
  if (suffix === 'tar.gz.sha256') {
    return res.end(`${release.sha ?? createHash('sha256').update(release.body).digest('hex')}  ${edition}_20261127.tar.gz\n`);
  }
  // Like MaxMind: redirect to a storage host on another origin.
  res.writeHead(302, { Location: `http://localhost:${(storage.address() as any).port}/${edition}` });
  res.end();
});

const externalCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const u = String(input);
  if (u.includes('ip-api.com') || u.includes('ipwho.is')) {
    externalCalls.push(u);
    return new Response(JSON.stringify({ status: 'success', countryCode: 'US', country: 'External' }), { status: 200 });
  }
  return realFetch(input, init);
}) as typeof fetch;

async function run() {
  // 1. Reader: every record size, IPv4 / IPv6, pointers, unknown addresses
  const pool = new BlockPool(4);
  for (const size of [24, 28, 32]) {
    const file = path.join(tmp, `r${size}.mmdb`);
    fs.writeFileSync(file, buildMmdb('Test-City', [['8.8.8.0/24', cityRecord('A')], ['5.0.0.0/8', cityRecord('B')], ['2606:4700::/32', cityRecord('C')]], size, undefined, 9000));
    const r = MmdbReader.open(file, pool);
    assert.deepEqual(r.lookup('8.8.8.200'), cityRecord('A'));
    assert.deepEqual(r.lookup('5.200.1.1'), cityRecord('B'));
    assert.deepEqual(r.lookup('2606:4700:1234::1'), cityRecord('C'));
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
  const good = buildMmdb('Test-City', [['8.8.8.0/24', cityRecord('A')]]);
  fs.writeFileSync(broken, good.subarray(good.length - 200));
  assert.throws(() => MmdbReader.open(broken, pool), /larger than the file/);
  console.log('  reader ok');

  // 2. Configuration
  const defaults = readGeoIpConfig({}, '/data/dns_worker.sqlite');
  assert.equal(defaults.dataDir, path.resolve('/data/geoip'));
  assert.deepEqual(defaults.databases.map((d) => d.download), [false, false], 'nothing is downloaded without credentials');
  assert.equal(defaults.syncIntervalHours, 24);

  await new Promise<void>((r) => storage.listen(0, 'localhost', () => r()));
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const env: any = {
    MAXMIND_ACCOUNT_ID: '123',
    MAXMIND_LICENSE_KEY: 'secret',
    GEOIP_CITY_URL: `${base}/GeoLite2-City?suffix=tar.gz`,
    GEOIP_ASN_URL: `${base}/GeoLite2-ASN?suffix=tar.gz`,
    GEOIP_YIELD_CHUNK_KB: 16,
    GEOIP_YIELD_SLEEP_MS: 1
  };
  const dbPath = path.join(tmp, 'data', 'db.sqlite');
  const dir = path.join(tmp, 'data', 'geoip');
  const testConfig = (e: any = env) => {
    const c = readGeoIpConfig(e, dbPath);
    return { databases: c.databases.map((d) => ({ ...d, minBytes: 100 })) };
  };
  releases.set('GeoLite2-City', { body: archive('GeoLite2-City', cityDb('First', 20000)) });
  releases.set('GeoLite2-ASN', { body: archive('GeoLite2-ASN', asnDb()) });

  // 3. First start: not ready, external providers still answer; then download
  let geo = initGeoIp(env, dbPath, testConfig());
  assert.equal(isLocalGeoReady(), false);
  assert.equal((await fetchGeoIP('4.4.4.4'))?.country, 'External');
  assert.equal(await geo.update(), true);
  assert.equal(isLocalGeoReady(), true);
  assert.ok(storageAuth.length === 2 && storageAuth.every((a) => a === undefined), 'credentials never reach the redirect target');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['GeoLite2-ASN.mmdb', 'GeoLite2-ASN.sha256', 'GeoLite2-City.mmdb', 'GeoLite2-City.sha256']);
  console.log('  first download ok');

  // 4. Lookups come from the databases only
  externalCalls.length = 0;
  assert.deepEqual(await fetchGeoIP('::ffff:8.8.8.8'), {
    country: 'Vietnam', country_code: 'VN', city: 'First', region: 'Ho Chi Minh', timezone: 'Asia/Ho_Chi_Minh',
    org: 'GOOGLE', isp: 'GOOGLE', as: 'AS15169 GOOGLE'
  });
  assert.equal((await fetchGeoIP('2606:4700::1111'))?.city, 'First6');
  assert.deepEqual(await fetchGeoIP('1.1.1.1'), { country: 'Australia', country_code: 'AU' }, 'registered_country fallback');
  assert.deepEqual(await fetchGeoIP('9.9.9.9'), { country: '', country_code: '', org: 'QUAD9', isp: 'QUAD9', as: 'AS19281 QUAD9' });
  assert.equal(await fetchGeoIP('4.4.4.4'), null, 'the earlier external answer is not served any more');
  assert.equal(await fetchGeoIP('192.168.1.1'), null);
  const req = new Request('http://x');
  assert.equal(await resolveClientGeoCountry(req, '8.8.8.8'), 'VN');
  assert.equal(await resolveClientGeoCountry(req, '4.4.4.4'), 'UNKNOWN');
  assert.equal(await resolveClientGeoCountry(new Request('http://x', { headers: { 'CF-IPCountry': 'jp' } }), '8.8.8.8'), 'JP');

  const api1 = async (ip: string) => (await handleSystemRequest(new Request(`http://x/api/geoip?ip=${ip}`), {} as any)).json() as Promise<any>;
  const found = await api1('8.8.8.8');
  assert.equal(found.success, true);
  assert.equal(found.local, true);
  assert.equal(found.connection.asn, 'AS15169 GOOGLE');
  assert.deepEqual(await api1('4.4.4.4'), { success: false, ip: '4.4.4.4', local: true });
  const info = (await (await handleSystemRequest(new Request('http://x/api/clientinfo', { headers: { 'CF-Connecting-IP': '8.8.8.8' } }), {} as any)).json()) as any;
  assert.equal(info.city, 'First');
  assert.equal(info.asn, 15169);
  assert.equal(externalCalls.length, 0, 'no external provider once the databases are loaded');
  console.log('  lookups ok');

  // 5. Unchanged: only the checksums are fetched
  hits.length = 0;
  assert.equal(await geo.update(), true);
  assert.deepEqual(hits, ['GeoLite2-City tar.gz.sha256', 'GeoLite2-ASN tar.gz.sha256']);

  // 6. Failures keep the current database
  const keeps = async (label: string) => {
    assert.equal(await geo.update(), false, label);
    assert.equal((await fetchGeoIP('8.8.8.8'))?.city, 'First', label);
    assert.equal(fs.readdirSync(dir).length, 4, `${label}: no leftovers`);
  };
  releases.set('GeoLite2-City', { body: archive('GeoLite2-City', cityDb('Bad', 20000)), sha: 'a'.repeat(64) });
  await keeps('checksum mismatch');
  releases.set('GeoLite2-City', { body: Buffer.from('not a gzip file') });
  await keeps('damaged archive');
  releases.set('GeoLite2-City', { body: archive('GeoLite2-City', Buffer.from('garbage'.repeat(100))) });
  await keeps('not a database');
  releases.set('GeoLite2-City', { body: archive('GeoLite2-City', asnDb()) });
  await keeps('wrong database type');
  releases.set('GeoLite2-City', { body: archive('GeoLite2-City', cityDb('Tiny')) });
  await keeps('much smaller than the current one');
  for (const code of [401, 429, 500]) {
    status = code;
    await keeps(`HTTP ${code}`);
  }
  status = 200;
  console.log('  failures ok');

  // 7. New release: swapped in place
  releases.set('GeoLite2-City', { body: archive('GeoLite2-City', cityDb('Second', 20000)) });
  assert.equal(await geo.update(), true);
  assert.equal((await fetchGeoIP('8.8.8.8'))?.city, 'Second');
  await geo.dispose();
  assert.equal(isLocalGeoReady(), false);

  // 8. Restart: loads from disk without any network, also without credentials
  hits.length = 0;
  geo = initGeoIp({} as any, dbPath);
  assert.equal(isLocalGeoReady(), true);
  assert.equal((await fetchGeoIP('8.8.8.8'))?.city, 'Second');
  assert.equal(hits.length, 0);
  await geo.dispose();

  // 9. A damaged file is downloaded again although the checksum is unchanged; leftovers are removed
  fs.writeFileSync(path.join(dir, 'GeoLite2-City.mmdb'), 'damaged');
  fs.writeFileSync(path.join(dir, 'GeoLite2-City.download.1.tar.gz'), 'partial');
  geo = initGeoIp(env, dbPath, testConfig());
  assert.equal(isLocalGeoReady(), false);
  assert.ok(!fs.existsSync(path.join(dir, 'GeoLite2-City.download.1.tar.gz')));
  // The first check is scheduled immediately because a database is missing.
  for (let i = 0; i < 500 && !isLocalGeoReady(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(isLocalGeoReady(), true);
  await geo.dispose();

  // 10. A silent server is abandoned, and stop() cancels a running download
  const silent = http.createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
  const silentEnv = { ...env, GEOIP_CITY_URL: `http://127.0.0.1:${(silent.address() as any).port}/c?x=1`, GEOIP_FETCH_TIMEOUT_MS: 500 };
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

  // 11. GEOIP_SYNC_MAX_RETRIES caps short retries and falls back to syncIntervalHours
  const retryEnv = {
    ...env,
    GEOIP_CITY_URL: `${base}/GeoLite2-City?suffix=tar.gz&status=429`,
    GEOIP_SYNC_MAX_RETRIES: 2,
    GEOIP_SYNC_RETRY_MINUTES: 30,
    GEOIP_SYNC_INTERVAL_HOURS: 24
  };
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
  }
  const cityWarns = warns.filter((w) => w.includes('GeoLite2-City update failed'));
  assert.ok(cityWarns[0].includes('Retrying in 30 min (1/2).'), cityWarns[0]);
  assert.ok(cityWarns[1].includes('Retrying in 30 min (2/2).'), cityWarns[1]);
  assert.ok(cityWarns[2].includes('Max retries (2) reached; next check in 24 h.'), cityWarns[2]);
  assert.ok(cityWarns[3].includes('Retrying in 30 min (1/2).'), cityWarns[3]);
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
