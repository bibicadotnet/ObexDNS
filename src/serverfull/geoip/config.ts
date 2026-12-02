/**
 * @file config.ts
 * @description Settings of the local GeoIP database (unified ip.mmdb from mmdb.bibica.net, or legacy GeoLite2 City + ASN), read from env.
 */

import path from 'node:path';
import type { Env } from '../../types';
import { envNumber } from '../../utils/envNumber';

export const DEFAULT_GEOIP_DB_URL = 'https://mmdb.bibica.net/ip.mmdb.tar.gz';
export const DEFAULT_CITY_URL = 'https://download.maxmind.com/geoip/databases/GeoLite2-City/download?suffix=tar.gz';
export const DEFAULT_ASN_URL = 'https://download.maxmind.com/geoip/databases/GeoLite2-ASN/download?suffix=tar.gz';

const DISABLED_VALUES = new Set(['none', 'off', 'false', 'disabled']);

export interface GeoIpDbSource {
  /** File name without extension, e.g. 'ip' or 'GeoLite2-City'. */
  name: string;
  /** Database role: 'Merged' for combined ip.mmdb, or 'City' / 'ASN' for legacy MaxMind pair. */
  type: 'Merged' | 'City' | 'ASN';
  /** Archive (.tar.gz) or direct .mmdb URL. The checksum is read from the same URL + ".sha256". */
  url: string;
  /** True when this database may be downloaded automatically. */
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
 * Defaults to the unified `ip.mmdb` archive (`GEOIP_DB_URL`); switches to legacy dual-DB mode when
 * `GEOIP_CITY_URL` or `GEOIP_ASN_URL` is configured without `GEOIP_DB_URL`.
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

  const rawDbUrl = str('GEOIP_DB_URL');
  const rawCityUrl = str('GEOIP_CITY_URL');
  const rawAsnUrl = str('GEOIP_ASN_URL');
  const legacyDualMode = !rawDbUrl && Boolean(rawCityUrl || rawAsnUrl);

  const legacySource = (name: string, type: 'City' | 'ASN', customUrl: string, fallback: string, minBytes: number): GeoIpDbSource => {
    const url = customUrl || fallback;
    return { name, type, url, download: hasCredentials || url !== fallback, minBytes };
  };

  let databases: GeoIpDbSource[];
  if (legacyDualMode) {
    databases = [
      legacySource('GeoLite2-City', 'City', rawCityUrl, DEFAULT_CITY_URL, 10 * 1048576),
      legacySource('GeoLite2-ASN', 'ASN', rawAsnUrl, DEFAULT_ASN_URL, 1048576)
    ];
  } else {
    const disabled = DISABLED_VALUES.has(rawDbUrl.toLowerCase());
    const url = disabled ? '' : rawDbUrl || DEFAULT_GEOIP_DB_URL;
    databases = [
      {
        name: 'ip',
        type: 'Merged',
        url,
        download: Boolean(url),
        minBytes: 10 * 1048576
      }
    ];
  }

  return {
    accountId: hasCredentials ? accountId : '',
    licenseKey: hasCredentials ? licenseKey : '',
    dataDir: path.resolve(str('GEOIP_DATA_DIR') || path.join(path.dirname(path.resolve(dbPath)), 'geoip')),
    databases,
    syncIntervalHours: envNumber(e.GEOIP_SYNC_INTERVAL_HOURS, 24, { min: 0.01, max: 500 }),
    syncRetryMinutes: envNumber(e.GEOIP_SYNC_RETRY_MINUTES, 30, { min: 1, max: 10080 }),
    syncMaxRetries: envNumber(e.GEOIP_SYNC_MAX_RETRIES, 3, { min: 0, max: 100 }),
    fetchTimeoutMs: envNumber(e.GEOIP_FETCH_TIMEOUT_MS, 30000, { min: 500, max: 600000 }),
    yieldChunkKb: envNumber(e.GEOIP_YIELD_CHUNK_KB, 256, { min: 16, max: 8192 }),
    yieldSleepMs: envNumber(e.GEOIP_YIELD_SLEEP_MS, 10, { min: 0, max: 1000 })
  };
}
