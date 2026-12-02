/**
 * @file config.ts
 * @description Settings of the local unified GeoIP database (`ip.mmdb`), read from env.
 */

import path from 'node:path';
import type { Env } from '../../types';
import { envNumber } from '../../utils/envNumber';

export const DEFAULT_GEOIP_DB_URL = 'https://mmdb.bibica.net/ip.mmdb.tar.gz';

const DISABLED_VALUES = new Set(['none', 'off', 'false', 'disabled']);

export interface GeoIpDbSource {
  /** File name without extension (`ip`). */
  name: string;
  /** Database role: unified `Merged` ip.mmdb. */
  type: 'Merged';
  /** Archive (.tar.gz) or direct .mmdb URL. The checksum is read from the same URL + ".sha256". */
  url: string;
  /** True when this database may be downloaded automatically. */
  download: boolean;
  /** A smaller downloaded database is rejected. */
  minBytes: number;
}

export interface GeoIpConfig {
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
 * Uses only the unified `ip.mmdb` archive (`GEOIP_DB_URL`). Set `GEOIP_DB_URL=none` to disable auto-download.
 */
export function readGeoIpConfig(env: Partial<Env> | Record<string, unknown>, dbPath: string): GeoIpConfig {
  const e = env as Record<string, unknown>;
  const str = (key: string): string => String(e[key] ?? '').trim();

  const rawDbUrl = str('GEOIP_DB_URL');
  const disabled = DISABLED_VALUES.has(rawDbUrl.toLowerCase());
  const url = disabled ? '' : rawDbUrl || DEFAULT_GEOIP_DB_URL;

  return {
    dataDir: path.resolve(str('GEOIP_DATA_DIR') || path.join(path.dirname(path.resolve(dbPath)), 'geoip')),
    databases: [
      {
        name: 'ip',
        type: 'Merged',
        url,
        download: Boolean(url),
        minBytes: 10 * 1048576
      }
    ],
    syncIntervalHours: envNumber(e.GEOIP_SYNC_INTERVAL_HOURS, 24, { min: 0.01, max: 500 }),
    syncRetryMinutes: envNumber(e.GEOIP_SYNC_RETRY_MINUTES, 30, { min: 1, max: 10080 }),
    syncMaxRetries: envNumber(e.GEOIP_SYNC_MAX_RETRIES, 3, { min: 0, max: 100 }),
    fetchTimeoutMs: envNumber(e.GEOIP_FETCH_TIMEOUT_MS, 30000, { min: 500, max: 600000 }),
    yieldChunkKb: envNumber(e.GEOIP_YIELD_CHUNK_KB, 256, { min: 16, max: 8192 }),
    yieldSleepMs: envNumber(e.GEOIP_YIELD_SLEEP_MS, 10, { min: 0, max: 1000 })
  };
}
