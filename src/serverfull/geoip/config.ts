/**
 * @file config.ts
 * @description Settings of the local GeoIP databases (MaxMind GeoLite2 City + ASN), read from env.
 */

import path from 'node:path';
import type { Env } from '../../types';
import { envNumber } from '../../utils/envNumber';

export const DEFAULT_CITY_URL = 'https://download.maxmind.com/geoip/databases/GeoLite2-City/download?suffix=tar.gz';
export const DEFAULT_ASN_URL = 'https://download.maxmind.com/geoip/databases/GeoLite2-ASN/download?suffix=tar.gz';

export interface GeoIpDbSource {
  /** File name without extension, e.g. 'GeoLite2-City'. */
  name: string;
  /** Substring the database_type metadata must contain. */
  type: 'City' | 'ASN';
  /** Archive (.tar.gz) URL. The checksum is read from the same URL + ".sha256". */
  url: string;
  /** True when this database may be downloaded (credentials set, or a custom mirror URL). */
  download: boolean;
  /** A smaller downloaded database is rejected. */
  minBytes: number;
}

export interface GeoIpConfig {
  accountId: string;
  licenseKey: string;
  dataDir: string;
  databases: GeoIpDbSource[];
  syncIntervalHours: number;
  syncRetryMinutes: number;
  syncMaxRetries: number;
  /** Longest silence (ms) tolerated while downloading. */
  fetchTimeoutMs: number;
  /** Bytes handled between two pauses while downloading and unpacking. */
  yieldChunkKb: number;
  yieldSleepMs: number;
}

/**
 * Reads the GeoIP configuration. Default directory: "geoip" next to the database file (Docker: /data/geoip).
 */
export function readGeoIpConfig(env: Partial<Env> | Record<string, unknown>, dbPath: string): GeoIpConfig {
  const e = env as Record<string, unknown>;
  const str = (key: string): string => String(e[key] ?? '').trim();

  const accountId = str('MAXMIND_ACCOUNT_ID');
  const licenseKey = str('MAXMIND_LICENSE_KEY');
  const hasCredentials = Boolean(accountId && licenseKey);
  if (!hasCredentials && (accountId || licenseKey)) {
    console.warn('[GeoIP] Both MAXMIND_ACCOUNT_ID and MAXMIND_LICENSE_KEY are required: ignoring the one that is set.');
  }

  const source = (name: string, type: 'City' | 'ASN', key: string, fallback: string, minBytes: number): GeoIpDbSource => {
    const url = str(key) || fallback;
    return { name, type, url, download: hasCredentials || url !== fallback, minBytes };
  };

  return {
    accountId: hasCredentials ? accountId : '',
    licenseKey: hasCredentials ? licenseKey : '',
    dataDir: path.resolve(str('GEOIP_DATA_DIR') || path.join(path.dirname(path.resolve(dbPath)), 'geoip')),
    databases: [
      source('GeoLite2-City', 'City', 'GEOIP_CITY_URL', DEFAULT_CITY_URL, 10 * 1048576),
      source('GeoLite2-ASN', 'ASN', 'GEOIP_ASN_URL', DEFAULT_ASN_URL, 1048576)
    ],
    syncIntervalHours: envNumber(e.GEOIP_SYNC_INTERVAL_HOURS, 24, { min: 0.01, max: 500 }),
    syncRetryMinutes: envNumber(e.GEOIP_SYNC_RETRY_MINUTES, 30, { min: 1, max: 10080 }),
    syncMaxRetries: envNumber(e.GEOIP_SYNC_MAX_RETRIES, 3, { min: 0, max: 100 }),
    fetchTimeoutMs: envNumber(e.GEOIP_FETCH_TIMEOUT_MS, 30000, { min: 500, max: 600000 }),
    yieldChunkKb: envNumber(e.GEOIP_YIELD_CHUNK_KB, 256, { min: 16, max: 8192 }),
    yieldSleepMs: envNumber(e.GEOIP_YIELD_SLEEP_MS, 10, { min: 0, max: 1000 })
  };
}
