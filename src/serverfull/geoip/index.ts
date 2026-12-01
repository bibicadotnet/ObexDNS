/**
 * @file index.ts
 * @description Local GeoIP for Serverfull mode: loads the MaxMind GeoLite2 City + ASN databases, registers them as
 * the lookup source of utils/geoip.ts and keeps them up to date in the background.
 *
 * - Startup never waits for the network. Until BOTH databases are loaded, the external providers keep being used.
 * - Every check downloads the small .sha256 first and stops when it matches the database in use.
 * - A new database is downloaded, verified, unpacked and test-opened next to the old one, then renamed over it.
 *   Any failure keeps the old file and is retried later. Nothing here throws into the server.
 *
 * Only imported by the Serverfull entry point (uses node:fs); the Workers build never includes it.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Env } from '../../types';
import { setLocalGeoProvider, type GeoIP } from '../../utils/geoip';
import { readGeoIpConfig, type GeoIpConfig, type GeoIpDbSource } from './config';
import { downloadFile, extractArchive, fetchChecksum, findMmdb } from './download';
import { BlockPool, MmdbReader } from './mmdb';

/** MaxMind's licence requires replacing GeoLite2 data within 30 days of a newer release. */
const STALE_AFTER_DAYS = 30;
/** A new database smaller than this fraction of the current one is rejected. */
const MIN_SIZE_RATIO = 0.5;
const VALIDATION_IPS = ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111'];
const LOOKUP_WARN_INTERVAL_MS = 60 * 1000;

interface Database {
  source: GeoIpDbSource;
  file: string;
  checksumFile: string;
  reader: MmdbReader | null;
}

export interface GeoIpService {
  readonly config: GeoIpConfig;
  /** True when both databases are loaded and answer the lookups. */
  isReady(): boolean;
  lookup(ip: string): GeoIP | null;
  /** Runs one update pass now (joins the running one). False when a database could not be checked or updated. */
  update(): Promise<boolean>;
  /** Cancels the timer and a running download. The loaded databases stay usable. */
  stop(): void;
  /** stop() + waits for the running pass, closes the databases and unregisters the lookup source. */
  dispose(): Promise<void>;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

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
  if (!reader.metadata.databaseType.includes(source.type)) {
    throw new Error(`expected a ${source.type} database, got "${reader.metadata.databaseType}"`);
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
  const [city, asn] = [databases.find((d) => d.source.type === 'City')!, databases.find((d) => d.source.type === 'ASN')!];
  const updatable = databases.filter((d) => d.source.download);
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<boolean> | null = null;
  let retryCount = 0;
  let lastLookupWarning = 0;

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

  const isReady = (): boolean => city.reader !== null && asn.reader !== null;

  const lookup = (ip: string): GeoIP | null => {
    const cityDb = city.reader;
    const asnDb = asn.reader;
    if (!cityDb || !asnDb) return null;
    try {
      const geo: GeoIP = { country: '', country_code: '' };
      const text = (reader: MmdbReader, at: number, ...keys: Array<string | number>): string | undefined => {
        const v = reader.get(at, keys);
        return typeof v === 'string' && v ? v : undefined;
      };

      const c = cityDb.find(ip);
      if (c !== null) {
        // Some addresses (e.g. anycast) only carry the country the block is registered in.
        let key = 'country';
        let code = text(cityDb, c, key, 'iso_code');
        if (!code) {
          key = 'registered_country';
          code = text(cityDb, c, key, 'iso_code');
        }
        if (code) {
          geo.country_code = code;
          geo.country = text(cityDb, c, key, 'names', 'en') ?? code;
        }
        const cityName = text(cityDb, c, 'city', 'names', 'en');
        const region = text(cityDb, c, 'subdivisions', 0, 'names', 'en');
        const timezone = text(cityDb, c, 'location', 'time_zone');
        if (cityName) geo.city = cityName;
        if (region) geo.region = region;
        if (timezone) geo.timezone = timezone;
      }

      const a = asnDb.find(ip);
      if (a !== null) {
        const org = text(asnDb, a, 'autonomous_system_organization');
        const number = asnDb.get(a, ['autonomous_system_number']);
        if (org) {
          geo.org = org;
          geo.isp = org;
        }
        // Same shape as the external providers: "AS15169 Google LLC".
        if (typeof number === 'number') geo.as = `AS${number} ${org ?? ''}`.trim();
      }

      return geo.country_code || geo.org || geo.as ? geo : null;
    } catch (err) {
      if (Date.now() - lastLookupWarning >= LOOKUP_WARN_INTERVAL_MS) {
        lastLookupWarning = Date.now();
        console.warn(`[GeoIP] Lookup failed: ${errorText(err)}`);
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
      }
      return;
    }
    // Synchronous: opening reads only the metadata, then the old reader hands its memory blocks over.
    db.reader = open(db);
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

    const archive = path.join(config.dataDir, `${name}.download.${process.pid}.tar.gz`);
    const workDir = path.join(config.dataDir, `${name}.tmp.${process.pid}`);
    try {
      console.log(`[GeoIP] Downloading ${name}...`);
      const actual = await downloadFile(url, archive, config, abort.signal);
      if (actual !== expected) throw new Error('SHA-256 mismatch');
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.mkdirSync(workDir, { recursive: true });
      await extractArchive(archive, workDir, config, abort.signal);
      const extracted = findMmdb(workDir);
      if (!extracted) throw new Error('no .mmdb file in the archive');
      validateDatabase(extracted, db.source, db.reader?.fileSize ?? 0);
      if (abort.signal.aborted) throw new Error('aborted');
      const wasReady = isReady();
      await install(db, extracted);
      const tmp = `${db.checksumFile}.tmp`;
      fs.writeFileSync(tmp, `${expected}\n`);
      fs.renameSync(tmp, db.checksumFile);
      console.log(`[GeoIP] ${name} updated (built ${buildDate(db.reader!)}, ${(db.reader!.fileSize / 1048576).toFixed(1)} MB).`);
      if (!wasReady && isReady()) console.log('[GeoIP] Local databases ready: lookups no longer use external providers.');
    } finally {
      await fs.promises.rm(archive, { force: true });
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
        if (db.reader && Date.now() / 1000 - db.reader.metadata.buildEpoch > STALE_AFTER_DAYS * 86400) {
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
    update,
    stop,
    async dispose() {
      stop();
      await running;
      for (const db of databases) {
        db.reader?.close();
        db.reader = null;
      }
      setLocalGeoProvider(null);
    }
  };

  // Leftovers of a download interrupted by a restart.
  try {
    for (const entry of fs.readdirSync(config.dataDir)) {
      if (/^GeoLite2-(City|ASN)\.(download|tmp)\./.test(entry)) fs.rmSync(path.join(config.dataDir, entry), { recursive: true, force: true });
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
  setLocalGeoProvider({ isReady, lookup });

  if (updatable.length === 0) {
    if (isReady()) console.log('[GeoIP] Using the local databases. No MaxMind credentials: they will not be updated.');
    else console.log('[GeoIP] Local databases not configured (MAXMIND_ACCOUNT_ID / MAXMIND_LICENSE_KEY): using external providers.');
  } else {
    if (!isReady()) console.log('[GeoIP] Local databases not ready yet: external providers are used until the download completes.');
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
