/**
 * @file index.ts
 * @description Local GeoIP for Serverfull mode: loads either the unified `ip.mmdb` (from mmdb.bibica.net)
 * or legacy MaxMind GeoLite2 City + ASN databases, registers them as the lookup source of utils/geoip.ts
 * and keeps them up to date in the background.
 *
 * - Startup never waits for the network. Until the local database(s) are loaded, external providers keep being used.
 * - Every check downloads the small .sha256 first and stops when it matches the database in use.
 * - A new database is downloaded, verified, unpacked and test-opened next to the old one, then renamed over it.
 *   Any failure keeps the old file and is retried later. Nothing here throws into the server.
 *
 * Only imported by the Serverfull entry point (uses node:fs); the Workers build never includes it.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Env } from '../../types';
import { SizeCappedMap } from '../../pipeline/cache';
import {
  setLocalGeoProvider,
  type GeoIP,
  type GeoIPConfidence,
  type GeoIPProxyFlags
} from '../../utils/geoip';
import { readGeoIpConfig, type GeoIpConfig, type GeoIpDbSource } from './config';
import { downloadFile, extractArchive, fetchChecksum, findMmdb } from './download';
import { BlockPool, MmdbReader } from './mmdb';

const LOOKUP_CACHE_MAX = 4096;
const NULL_GEO = Symbol('null_geo');

/** MaxMind's licence requires replacing GeoLite2 data within 30 days of a newer release. */
const STALE_AFTER_DAYS = 30;
/** A new database smaller than this fraction of the current one is rejected. */
const MIN_SIZE_RATIO = 0.5;
const VALIDATION_IPS = ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111'];
const LOOKUP_WARN_INTERVAL_MS = 60 * 1000;
const CONFIDENCE_VALUES = new Set<GeoIPConfidence>(['high', 'medium', 'low', 'none']);
const PROXY_KEYS: ReadonlyArray<keyof GeoIPProxyFlags> = [
  'is_proxy',
  'is_vpn',
  'is_tor',
  'is_hosting',
  'is_cdn',
  'is_anycast',
  'is_school',
  'is_anonymous'
];

interface Database {
  source: GeoIpDbSource;
  file: string;
  checksumFile: string;
  reader: MmdbReader | null;
}

export interface GeoIpService {
  readonly config: GeoIpConfig;
  /** True when the database(s) are loaded and answer the lookups. */
  isReady(): boolean;
  lookup(ip: string): GeoIP | null;
  lookupCountry(ip: string): string | null;
  /** Runs one update pass now (joins the running one). False when a database could not be checked or updated. */
  update(): Promise<boolean>;
  /** Cancels the timer and a running download. The loaded databases stay usable. */
  stop(): void;
  /** stop() + waits for the running pass, closes the databases and unregisters the lookup source. */
  dispose(): Promise<void>;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

let regionNamesEn: Intl.DisplayNames | null | undefined;
const countryNameCache = new Map<string, string>();

function countryNameEn(code: string): string {
  const upper = code.toUpperCase();
  const cached = countryNameCache.get(upper);
  if (cached) return cached;
  let name = upper;
  try {
    if (regionNamesEn === undefined) {
      regionNamesEn = typeof Intl !== 'undefined' && Intl.DisplayNames ? new Intl.DisplayNames(['en'], { type: 'region' }) : null;
    }
    name = regionNamesEn?.of(upper) || upper;
  } catch {
    name = upper;
  }
  countryNameCache.set(upper, name);
  return name;
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf-8').trim();
  } catch {
    return '';
  }
}

function buildDate(reader: MmdbReader): string {
  return new Date(reader.metadata.buildEpoch * 1000).toISOString().slice(0, 10);
}

function assertType(reader: MmdbReader, source: GeoIpDbSource): void {
  const dbType = reader.metadata.databaseType;
  if (source.type === 'Merged') {
    const ok = dbType.includes('Merged-IP') || (dbType.includes('City') && dbType.includes('ASN'));
    if (!ok) throw new Error(`expected a merged City+ASN database, got "${dbType}"`);
    return;
  }
  if (!dbType.includes(source.type)) {
    throw new Error(`expected a ${source.type} database, got "${dbType}"`);
  }
}

function isDirectMmdbUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.mmdb');
  } catch {
    return url.toLowerCase().endsWith('.mmdb');
  }
}

/** Test-opens a downloaded database with its own small pool. */
function validateDatabase(file: string, source: GeoIpDbSource, currentSize: number): void {
  const reader = MmdbReader.open(file, new BlockPool(16));
  try {
    assertType(reader, source);
    const minBytes = Math.max(source.minBytes, Math.floor(currentSize * MIN_SIZE_RATIO));
    if (reader.fileSize < minBytes) throw new Error(`database is too small (${reader.fileSize} bytes, expected at least ${minBytes})`);
    for (const ip of VALIDATION_IPS) reader.lookup(ip);
  } finally {
    reader.close();
  }
}

function extractProxyFlags(raw: unknown): GeoIPProxyFlags | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const flags: GeoIPProxyFlags = {};
  let hasTrue = false;
  for (const key of PROXY_KEYS) {
    if (src[key] === true) {
      flags[key] = true;
      hasTrue = true;
    }
  }
  return hasTrue ? flags : undefined;
}

function applyCityDetails(reader: MmdbReader, at: number, geo: GeoIP): void {
  const text = (keys: Array<string | number>): string | undefined => nonEmptyStr(reader.get(at, keys));
  const cityName = text(['city', 'names', 'en']);
  const region = text(['subdivisions', 0, 'names', 'en']);
  if (cityName) geo.city = cityName;
  if (region) geo.region = region;

  const loc = reader.get(at, ['location']);
  if (loc && typeof loc === 'object' && !Array.isArray(loc)) {
    const l = loc as Record<string, unknown>;
    const tz = nonEmptyStr(l.time_zone);
    if (tz) geo.timezone = tz;
    if (typeof l.latitude === 'number' && Number.isFinite(l.latitude)) geo.latitude = l.latitude;
    if (typeof l.longitude === 'number' && Number.isFinite(l.longitude)) geo.longitude = l.longitude;
  }
}

function applyLegacyCountry(reader: MmdbReader, at: number, geo: GeoIP): void {
  const text = (keys: Array<string | number>): string | undefined => nonEmptyStr(reader.get(at, keys));
  // Some addresses (e.g. anycast) only carry the country the block is registered in.
  let key = 'country';
  let code = text([key, 'iso_code']);
  if (!code) {
    key = 'registered_country';
    code = text([key, 'iso_code']);
  }
  if (code) {
    geo.country_code = code.toUpperCase();
    geo.country = text([key, 'names', 'en']) ?? countryNameEn(geo.country_code);
  }
  const cont = text(['continent', 'code']);
  if (cont) geo.continent_code = cont.toUpperCase();
  applyCityDetails(reader, at, geo);
}

function applyAsnDetails(reader: MmdbReader, at: number, geo: GeoIP, allowNested: boolean): void {
  const nested = allowNested ? reader.get(at, ['asn']) : undefined;
  const src = nested && typeof nested === 'object' && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : undefined;

  const org = src
    ? nonEmptyStr(src.autonomous_system_organization)
    : nonEmptyStr(reader.get(at, ['autonomous_system_organization']));
  const number = src
    ? src.autonomous_system_number
    : reader.get(at, ['autonomous_system_number']);
  const asDomain = src ? nonEmptyStr(src.as_domain) : undefined;

  if (org) {
    geo.org = org;
    geo.isp = org;
  }
  // Same shape as the external providers: "AS15169 Google LLC".
  if (typeof number === 'number') geo.as = `AS${number} ${org ?? ''}`.trim();
  if (asDomain) geo.as_domain = asDomain;
}

function lookupUnified(reader: MmdbReader, ip: string): GeoIP | null {
  const at = reader.find(ip);
  if (at === null) return null;

  const geo: GeoIP = { country: '', country_code: '' };
  const text = (keys: Array<string | number>): string | undefined => nonEmptyStr(reader.get(at, keys));

  const proxyFlags = extractProxyFlags(reader.get(at, ['proxy']));
  if (proxyFlags) geo.proxy = proxyFlags;

  const resolvedRaw = reader.get(at, ['resolved']);
  if (resolvedRaw && typeof resolvedRaw === 'object' && !Array.isArray(resolvedRaw)) {
    const resolved = resolvedRaw as Record<string, unknown>;
    const conf = nonEmptyStr(resolved.confidence);
    if (conf && CONFIDENCE_VALUES.has(conf as GeoIPConfidence)) {
      geo.confidence = conf as GeoIPConfidence;
    }

    const isAnycast = resolved.anycast === true || proxyFlags?.is_anycast === true;
    if (isAnycast) geo.anycast = true;

    const resolvedCode = nonEmptyStr(resolved.country_code)?.toUpperCase();
    if (resolvedCode && !isAnycast) {
      geo.country_code = resolvedCode;
      const cont = nonEmptyStr(resolved.continent_code) ?? text(['continent', 'code']);
      if (cont) geo.continent_code = cont.toUpperCase();

      const rawCode = text(['country', 'iso_code'])?.toUpperCase();
      if (rawCode === resolvedCode) {
        geo.country = text(['country', 'names', 'en']) ?? countryNameEn(resolvedCode);
        applyCityDetails(reader, at, geo);
      } else {
        // When `resolved` overrides MaxMind (e.g. IPinfo says SG while MaxMind says US),
        // derive the country name from `resolvedCode` and avoid mixing MaxMind's disagreeing city/coords.
        geo.country = countryNameEn(resolvedCode);
      }
    } else if (!isAnycast) {
      const cont = nonEmptyStr(resolved.continent_code) ?? text(['continent', 'code']);
      if (cont) geo.continent_code = cont.toUpperCase();
    }
  } else {
    if (proxyFlags?.is_anycast) geo.anycast = true;
    applyLegacyCountry(reader, at, geo);
  }

  applyAsnDetails(reader, at, geo, true);
  return geo.country_code || geo.anycast || geo.org || geo.as ? geo : null;
}

function lookupUnifiedCountry(reader: MmdbReader, ip: string): string | null {
  const at = reader.find(ip);
  if (at === null) return null;
  if (reader.get(at, ['proxy', 'is_anycast']) === true) return null;

  const resolvedRaw = reader.get(at, ['resolved']);
  if (resolvedRaw && typeof resolvedRaw === 'object' && !Array.isArray(resolvedRaw)) {
    const resolved = resolvedRaw as Record<string, unknown>;
    if (resolved.anycast === true) return null;
    const resolvedCode = nonEmptyStr(resolved.country_code)?.toUpperCase();
    return resolvedCode || null;
  }

  const code =
    nonEmptyStr(reader.get(at, ['country', 'iso_code'])) ??
    nonEmptyStr(reader.get(at, ['registered_country', 'iso_code']));
  return code ? code.toUpperCase() : null;
}

/**
 * Loads the databases found on disk and starts the background updates. Synchronous and cheap (metadata only).
 *
 * @param dbPath - SQLite database path; the default GeoIP directory sits next to it.
 */
export function initGeoIp(env: Env, dbPath: string, overrides: Partial<GeoIpConfig> = {}): GeoIpService {
  const config: GeoIpConfig = { ...readGeoIpConfig(env, dbPath), ...overrides };
  const pool = new BlockPool();
  const databases: Database[] = config.databases.map((source) => ({
    source,
    file: path.join(config.dataDir, `${source.name}.mmdb`),
    checksumFile: path.join(config.dataDir, `${source.name}.sha256`),
    reader: null
  }));
  const merged = databases.find((d) => d.source.type === 'Merged');
  const city = databases.find((d) => d.source.type === 'City');
  const asn = databases.find((d) => d.source.type === 'ASN');
  const updatable = databases.filter((d) => d.source.download);
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<boolean> | null = null;
  let retryCount = 0;
  let lastLookupWarning = 0;
  const lookupCache = new SizeCappedMap<string, GeoIP | typeof NULL_GEO>(LOOKUP_CACHE_MAX);
  const countryCache = new SizeCappedMap<string, string>(LOOKUP_CACHE_MAX);

  const clearCaches = (): void => {
    lookupCache.clear();
    countryCache.clear();
  };

  const open = (db: Database): MmdbReader => {
    const reader = MmdbReader.open(db.file, pool);
    try {
      assertType(reader, db.source);
    } catch (err) {
      reader.close();
      throw err;
    }
    return reader;
  };

  const isReady = (): boolean =>
    merged ? merged.reader !== null : Boolean(city?.reader && asn?.reader);

  const lookup = (ip: string): GeoIP | null => {
    const cached = lookupCache.get(ip);
    if (cached !== undefined) {
      return cached === NULL_GEO ? null : cached;
    }

    try {
      let result: GeoIP | null = null;
      if (merged) {
        if (!merged.reader) return null;
        result = lookupUnified(merged.reader, ip);
      } else {
        const cityDb = city?.reader;
        const asnDb = asn?.reader;
        if (!cityDb || !asnDb) return null;

        const geo: GeoIP = { country: '', country_code: '' };
        const c = cityDb.find(ip);
        if (c !== null) {
          applyLegacyCountry(cityDb, c, geo);
        }

        const a = asnDb.find(ip);
        if (a !== null) {
          applyAsnDetails(asnDb, a, geo, false);
        }

        result = geo.country_code || geo.org || geo.as ? geo : null;
      }

      lookupCache.set(ip, result ?? NULL_GEO);
      return result;
    } catch (err) {
      if (Date.now() - lastLookupWarning >= LOOKUP_WARN_INTERVAL_MS) {
        lastLookupWarning = Date.now();
        console.warn(`[GeoIP] Lookup failed: ${errorText(err)}`);
      }
      return null;
    }
  };

  const lookupCountry = (ip: string): string | null => {
    const cachedFull = lookupCache.peek(ip);
    if (cachedFull !== undefined) {
      return cachedFull === NULL_GEO ? null : (cachedFull.country_code || null);
    }
    const cachedCountry = countryCache.get(ip);
    if (cachedCountry !== undefined) {
      return cachedCountry || null;
    }

    try {
      let code: string | null = null;
      if (merged) {
        if (!merged.reader) return null;
        code = lookupUnifiedCountry(merged.reader, ip);
      } else {
        const cityDb = city?.reader;
        if (!cityDb || !asn?.reader) return null;
        const at = cityDb.find(ip);
        if (at !== null) {
          const rawCode =
            nonEmptyStr(cityDb.get(at, ['country', 'iso_code'])) ??
            nonEmptyStr(cityDb.get(at, ['registered_country', 'iso_code']));
          code = rawCode ? rawCode.toUpperCase() : null;
        }
      }
      countryCache.set(ip, code || '');
      return code;
    } catch (err) {
      if (Date.now() - lastLookupWarning >= LOOKUP_WARN_INTERVAL_MS) {
        lastLookupWarning = Date.now();
        console.warn(`[GeoIP] Country lookup failed: ${errorText(err)}`);
      }
      return null;
    }
  };

  /** Puts a validated file in place of the current one and switches the lookups to it. */
  const install = async (db: Database, newFile: string): Promise<void> => {
    // Flush first, off the event loop: otherwise renaming over a file can write all the new data out synchronously.
    const handle = await fs.promises.open(newFile, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const old = db.reader;
    try {
      // The old reader keeps answering from the old file until the switch below.
      await fs.promises.rename(newFile, db.file);
    } catch (err) {
      if (!old) throw err;
      // Windows may refuse to rename over an open file. Synchronous, so no lookup runs while nothing is open.
      db.reader = null;
      old.close();
      try {
        fs.renameSync(newFile, db.file);
      } finally {
        db.reader = open(db); // the new file, or the old one when the rename failed again
        clearCaches();
      }
      return;
    }
    // Synchronous: opening reads only the metadata, then the old reader hands its memory blocks over.
    db.reader = open(db);
    clearCaches();
    old?.close(true); // frees the replaced file in the background
  };

  const updateOne = async (db: Database): Promise<void> => {
    const { name, url } = db.source;
    const checksumUrl = `${url}.sha256`;
    const expected = await fetchChecksum(checksumUrl, config, abort.signal);
    if (db.reader && readText(db.checksumFile) === expected) {
      const now = new Date();
      fs.utimesSync(db.checksumFile, now, now); // time of the last successful check
      return;
    }

    const direct = isDirectMmdbUrl(url);
    const downloadDest = path.join(
      config.dataDir,
      direct ? `${name}.download.${process.pid}.mmdb` : `${name}.download.${process.pid}.tar.gz`
    );
    const workDir = path.join(config.dataDir, `${name}.tmp.${process.pid}`);
    try {
      console.log(`[GeoIP] Downloading ${name}...`);
      const actual = await downloadFile(url, downloadDest, config, abort.signal);
      if (actual !== expected) throw new Error('SHA-256 mismatch');

      let mmdbFile = downloadDest;
      if (!direct) {
        fs.rmSync(workDir, { recursive: true, force: true });
        fs.mkdirSync(workDir, { recursive: true });
        await extractArchive(downloadDest, workDir, config, abort.signal);
        const extracted = findMmdb(workDir);
        if (!extracted) throw new Error('no .mmdb file in the archive');
        mmdbFile = extracted;
      }

      validateDatabase(mmdbFile, db.source, db.reader?.fileSize ?? 0);
      if (abort.signal.aborted) throw new Error('aborted');
      const wasReady = isReady();
      await install(db, mmdbFile);
      const tmp = `${db.checksumFile}.tmp`;
      fs.writeFileSync(tmp, `${expected}\n`);
      fs.renameSync(tmp, db.checksumFile);
      console.log(`[GeoIP] ${name} updated (built ${buildDate(db.reader!)}, ${(db.reader!.fileSize / 1048576).toFixed(1)} MB).`);
      if (!wasReady && isReady()) console.log('[GeoIP] Local database ready: lookups no longer use external providers.');
    } finally {
      await fs.promises.rm(downloadDest, { force: true });
      await fs.promises.rm(workDir, { recursive: true, force: true });
    }
  };

  /** One pass over the databases, one after the other to keep the load low. */
  const runPass = async (): Promise<boolean> => {
    let ok = true;
    for (const db of updatable) {
      if (abort.signal.aborted) return false;
      try {
        fs.mkdirSync(config.dataDir, { recursive: true });
        await updateOne(db);
      } catch (err) {
        if (abort.signal.aborted) return false;
        ok = false;
        const willRetrySoon = retryCount < config.syncMaxRetries;
        console.warn(
          `[GeoIP] ${db.source.name} update failed: ${errorText(err)}. ${db.reader ? 'Keeping the current database. ' : ''}` +
            (willRetrySoon
              ? `Retrying in ${config.syncRetryMinutes} min (${retryCount + 1}/${config.syncMaxRetries}).`
              : `Max retries (${config.syncMaxRetries}) reached; next check in ${config.syncIntervalHours} h.`)
        );
        if (
          db.reader &&
          db.reader.metadata.databaseType.includes('GeoLite2') &&
          Date.now() / 1000 - db.reader.metadata.buildEpoch > STALE_AFTER_DAYS * 86400
        ) {
          console.warn(`[GeoIP] ${db.source.name} was built on ${buildDate(db.reader)}: MaxMind's licence requires data newer than ${STALE_AFTER_DAYS} days.`);
        }
      }
    }
    return ok;
  };

  const schedule = (delayMs: number): void => {
    if (abort.signal.aborted || updatable.length === 0) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => void update(), delayMs);
    timer.unref?.();
  };

  const update = (): Promise<boolean> => {
    if (running) return running;
    if (timer !== undefined) clearTimeout(timer);
    running = runPass()
      .catch((err) => {
        console.warn(`[GeoIP] Update error: ${errorText(err)}`);
        return false;
      })
      .then((ok) => {
        running = null;
        let delayMs: number;
        if (ok) {
          retryCount = 0;
          delayMs = config.syncIntervalHours * 3600 * 1000;
        } else if (retryCount < config.syncMaxRetries) {
          retryCount++;
          delayMs = config.syncRetryMinutes * 60 * 1000;
        } else {
          retryCount = 0;
          delayMs = config.syncIntervalHours * 3600 * 1000;
        }
        schedule(delayMs);
        return ok;
      });
    return running;
  };

  const stop = (): void => {
    abort.abort();
    if (timer !== undefined) clearTimeout(timer);
  };

  const service: GeoIpService = {
    config,
    isReady,
    lookup,
    lookupCountry,
    update,
    stop,
    async dispose() {
      stop();
      await running;
      for (const db of databases) {
        db.reader?.close();
        db.reader = null;
      }
      clearCaches();
      setLocalGeoProvider(null);
    }
  };

  // Leftovers of a download interrupted by a restart.
  try {
    for (const entry of fs.readdirSync(config.dataDir)) {
      if (/^(?:ip|GeoLite2-(?:City|ASN))\.(download|tmp)\./.test(entry)) {
        fs.rmSync(path.join(config.dataDir, entry), { recursive: true, force: true });
      }
    }
  } catch {
    /* directory not there yet */
  }

  for (const db of databases) {
    if (!fs.existsSync(db.file)) continue;
    try {
      db.reader = open(db);
      console.log(`[GeoIP] Loaded ${db.source.name} (built ${buildDate(db.reader)}).`);
    } catch (err) {
      console.warn(`[GeoIP] Ignoring ${db.file}: ${errorText(err)}`);
    }
  }
  setLocalGeoProvider({ isReady, lookup, lookupCountry });

  if (updatable.length === 0) {
    if (isReady()) console.log('[GeoIP] Using the local database(s). Auto-update is disabled.');
    else console.log('[GeoIP] Local databases not configured: using external providers.');
  } else {
    if (!isReady()) console.log('[GeoIP] Local database not ready yet: external providers are used until the download completes.');
    // Next check: one interval after the oldest successful one; immediately when something is missing.
    const lastChecks = updatable.map((db) => {
      try {
        return db.reader ? fs.statSync(db.checksumFile).mtimeMs : 0;
      } catch {
        return 0;
      }
    });
    const intervalMs = config.syncIntervalHours * 3600 * 1000;
    schedule(Math.min(intervalMs, Math.max(0, Math.min(...lastChecks) + intervalMs - Date.now())));
  }

  return service;
}
