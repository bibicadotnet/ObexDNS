import { ScheduledEvent } from '@cloudflare/workers-types';
import { Env, ExecutionContext } from './types';
import { LogModel } from './models/log';
import { DAILY_DAYS_PER_PASS, DAILY_COMPACT_LAG_SEC } from './models/log/aggregation';
import { UserModel } from './models/user';
import { ProfileModel } from './models/profile';
import { syncNextListForProfile, syncAllSystemLists } from './utils/sync';
import { syncCloudflareIpRanges } from './utils/ech';
import { cacheUtils } from './utils/cache';
import { envNumber } from './utils/envNumber';

import { SystemSettingsModel } from './models/systemSettings';

/** In-memory throttle tracker for cron cleanup phase across executions in the same isolate */
let lastCleanupMemoryTs = 0;
/** In-memory throttle tracker for system shared lists sync phase */
let lastSystemSyncMemoryTs = 0;
/** Concurrency lock preventing overlapping cron runs if execution exceeds trigger interval */
let isScheduledRunning = false;

/**
 * Handles cron-scheduled events to run background cleanup and list synchronization.
 *
 * Each trigger performs tasks in sequence:
 *   1. Cleanup         — delete stale logs and inactive users (hourly throttled, lightweight)
 *   2. Cloudflare IPs  — sync official Cloudflare IP ranges once daily
 *   3. Sync            — process ONE pending list for a profile (CPU-bound, incremental)
 */
export async function handleScheduled(
  _event: ScheduledEvent,
  env: Env,
  ctx: ExecutionContext
): Promise<void> {
  if (isScheduledRunning) {
    console.warn("[Cron] handleScheduled already in progress, skipping overlapping execution.");
    return;
  }
  isScheduledRunning = true;
  try {
    const cache = typeof caches !== 'undefined' ? (caches as any).default : null;
    const now = Math.floor(Date.now() / 1000);

    // ── CLEANUP (Throttled, default hourly) ───────────────────────────────────
    // Heavy D1 cleanups are throttled to run at most once per CLEANUP_INTERVAL_SEC
    // (default 3,600s) rather than every minute, saving ~98% of cron D1 read/write operations.
    const cleanupIntervalSec = envNumber(env.CLEANUP_INTERVAL_SEC, 3600, { min: 60 });
    let shouldRunCleanup = true;

    // 1. Fast L1 in-memory check (0ms, 0 subrequests)
    if (lastCleanupMemoryTs && now - lastCleanupMemoryTs < cleanupIntervalSec) {
      shouldRunCleanup = false;
    }

    const lastCleanupKey = "cron:last_cleanup_timestamp";
    const settingsModel = new SystemSettingsModel(env.DB);

    if (shouldRunCleanup) {
      // 2. L2 Cache API check
      const lastCleanup = await cacheUtils.get<number>(cache, lastCleanupKey);
      if (lastCleanup && now - lastCleanup < cleanupIntervalSec) {
        lastCleanupMemoryTs = lastCleanup;
        shouldRunCleanup = false;
      }
    }

    if (shouldRunCleanup) {
      // 3. Persistent DB fallback check via system_settings
      try {
        const persisted = await settingsModel.get("cron_last_cleanup_timestamp");
        if (persisted) {
          const persistedTs = parseInt(persisted, 10) || 0;
          if (now - persistedTs < cleanupIntervalSec) {
            lastCleanupMemoryTs = persistedTs;
            shouldRunCleanup = false;
          }
        }
      } catch (err) {
        console.warn("[Cron] Failed to read persistent cleanup timestamp:", err);
      }
    }

    if (shouldRunCleanup) {
      lastCleanupMemoryTs = now;
      await cacheUtils.set(cache, lastCleanupKey, now, cleanupIntervalSec);
      try {
        await settingsModel.set("cron_last_cleanup_timestamp", String(now));
      } catch (err) {
        console.warn("[Cron] Failed to persist cleanup timestamp:", err);
      }

      // Local SQLite (Serverfull File mode) exposes reclaimSpace(); D1 and Turso do not.
      const localDb = env.DB as unknown as { reclaimSpace?: () => Promise<unknown> };
      const hasLocalMaintenance = typeof localDb?.reclaimSpace === "function";

      try {
        const userModel = new UserModel(env.DB, env);
        const profileInactivityDays = env.INACTIVITY_THRESHOLD_DAYS !== undefined && env.INACTIVITY_THRESHOLD_DAYS !== ''
          ? Number(env.INACTIVITY_THRESHOLD_DAYS)
          : 30;
        const userInactivityDays = env.INACTIVITY_USER_DAYS !== undefined && env.INACTIVITY_USER_DAYS !== ''
          ? Number(env.INACTIVITY_USER_DAYS)
          : 90;

        const { clearedProfiles, deletedUsers } = await userModel.applyInactivityPolicy(
          now,
          profileInactivityDays,
          userInactivityDays
        );
        if (clearedProfiles > 0 || deletedUsers > 0) {
          console.log(`[Cron] Inactivity cleanup: cleared ${clearedProfiles} profile(s), deleted ${deletedUsers} user(s).`);
        }
      } catch (e) {
        console.error("[Cron] Inactivity policy execution failed:", e);
      }

      try {
        const logModel = new LogModel(env.DB, env);
        const maxRetentionDays = envNumber(env.MAX_LOG_RETENTION_DAYS, 30);
        const cleanupBatchLimit = envNumber(env.LOG_CLEANUP_BATCH_LIMIT, 1000);
        const cleanupDailyBudget = envNumber(env.LOG_CLEANUP_DAILY_BUDGET, 20000);
        const normalUserMaxDays = envNumber(env.NORMAL_USER_MAX_LOG_RETENTION_DAYS, Math.min(7, maxRetentionDays));
        const adminMaxDays = envNumber(env.ADMIN_USER_MAX_LOG_RETENTION_DAYS, maxRetentionDays);
        await logModel.cleanupGlobal(
          maxRetentionDays,
          cleanupBatchLimit,
          cleanupDailyBudget,
          // The per-profile row cap needs an indexed lookup per profile, which is free on local SQLite
          // but billed as row reads on Cloudflare D1, so it is only enabled where the DB can also
          // reclaim disk space (Serverfull File mode).
          {
            maxLogsPerProfile: hasLocalMaintenance ? envNumber(env.MAX_LOGS_PER_PROFILE, 0) : 0,
            chunkSize: envNumber(env.LOG_CLEANUP_CHUNK_SIZE, 2500, { min: 100 }),
            yieldSleepMs: envNumber(env.LOG_CLEANUP_YIELD_SLEEP_MS, 10, { min: 0 }),
          },
          {
            normalUserMaxDays,
            adminMaxDays,
          }
        );
      } catch (e) {
        console.error("[Cron] Global log cleanup failed:", e);
      }

      // Fold closed UTC days of hourly_rollups into daily_rollups (long Analytics ranges read those). Runs here,
      // never on the DNS write path, in short statements with a yield in between. Same pattern as log cleanup:
      // DAILY_ROLLUP_BATCH_LIMIT=0 (Serverfull default) folds the whole backlog; without a value (Workers) it is capped.
      try {
        const logModel = new LogModel(env.DB, env);
        const yieldMs = envNumber(env.LOG_CLEANUP_YIELD_SLEEP_MS, 10, { min: 0 });
        const units = await logModel.aggregation.compactDailyRollups(now, {
          batchLimit: envNumber(env.DAILY_ROLLUP_BATCH_LIMIT, 100),
          daysPerPass: Math.floor(envNumber(env.DAILY_ROLLUP_DAYS_PER_PASS, DAILY_DAYS_PER_PASS, { min: 1 })),
          lagSec: envNumber(env.DAILY_ROLLUP_LAG_HOURS, DAILY_COMPACT_LAG_SEC / 3600, { min: 1 }) * 3600,
          yield: () => new Promise<void>((r) => setTimeout(r, yieldMs))
        });
        if (units > 0) console.log(`[Cron] Daily rollups: compacted ${units} profile-day(s).`);
      } catch (e) {
        console.error("[Cron] Daily rollup compaction failed:", e);
      }

      try {
        const { SessionModel } = await import('./models/session');
        const sessionModel = new SessionModel(env.DB);
        const { deletedSessions, deletedPending } = await sessionModel.deleteExpiredSessions(now);
        if (deletedSessions > 0 || deletedPending > 0) {
          console.log(`[Cron] Purged ${deletedSessions} expired session(s) and ${deletedPending} pending token(s).`);
        }
      } catch (e) {
        console.error("[Cron] Session cleanup failed:", e);
      }

      // 4. Sweep expired in-memory DNS cache entries (TTL expired and never queried again)
      try {
        const { sweepExpiredDnsCache } = await import('./pipeline/cache');
        const swept = sweepExpiredDnsCache();
        if (swept > 0) {
          console.log(`[Cron] Swept ${swept} expired DNS cache entry/entries from RAM.`);
        }
      } catch (e) {
        console.warn("[Cron] Failed to sweep expired DNS cache:", e);
      }

      // Give disk space freed by the deletions above back to the filesystem, in short chunks that
      // yield to the event loop. Runs in the background so list sync below is not delayed.
      if (hasLocalMaintenance) {
        ctx.waitUntil(
          localDb.reclaimSpace!().catch((e: unknown) => console.warn("[Cron] Space reclaim failed:", e))
        );
      }

      console.log("[Cron] Cleanup phase completed at", new Date().toISOString());
    }

    // ── CLOUDFLARE IPS SYNC ───────────────────────────────────────────────────
    // Syncs official Cloudflare IP ranges (default once per day, see CF_IP_SYNC_INTERVAL_SEC)
    // from https://www.cloudflare.com/ips-v4 / v6
    try {
      await syncCloudflareIpRanges(env.DB, false, envNumber(env.CF_IP_SYNC_INTERVAL_SEC, 86400, { min: 60 }));
    } catch (e) {
      console.error("[Cron] Cloudflare IP range sync failed:", e);
    }

    // ── CONNECTION GUARD (country lists + allowlist sync, idle entry cleanup) ─
    if (env.ENABLE_ALLOW_COUNTRIES === 'true' || env.ENABLE_RATE_LIMIT === 'true') {
      const { guardTick } = await import('./serverfull/guard');
      await guardTick(env);
    }

    // ── SYSTEM SHARED LISTS SYNC (Configurable Interval with ETag/304) ───────
    try {
      const SYSTEM_SYNC_INTERVAL_SEC = Number(env.SYNC_SYSTEM_INTERVAL_SEC) || 21600; // 6 hours default
      let shouldSyncSystem = true;

      // 1. Fast L1 in-memory check (0ms, Node.js & warm isolate)
      if (lastSystemSyncMemoryTs && now - lastSystemSyncMemoryTs < SYSTEM_SYNC_INTERVAL_SEC) {
        shouldSyncSystem = false;
      }

      const lastSystemSyncKey = "cron:last_system_lists_sync";

      // 2. L2 Cache API check (Cloudflare Workers)
      if (shouldSyncSystem && cache) {
        const lastSysSync = await cacheUtils.get<number>(cache, lastSystemSyncKey);
        if (lastSysSync && now - lastSysSync < SYSTEM_SYNC_INTERVAL_SEC) {
          lastSystemSyncMemoryTs = lastSysSync;
          shouldSyncSystem = false;
        }
      }

      // 3. Persistent DB fallback check via system_settings (survives container/process restarts)
      if (shouldSyncSystem && env.DB) {
        try {
          const persisted = await settingsModel.get("cron_last_system_lists_sync");
          if (persisted) {
            const persistedTs = parseInt(persisted, 10) || 0;
            if (now - persistedTs < SYSTEM_SYNC_INTERVAL_SEC) {
              lastSystemSyncMemoryTs = persistedTs;
              shouldSyncSystem = false;
            }
          }
        } catch (err) {
          console.warn("[Cron] Failed to read persistent system sync timestamp:", err);
        }
      }

      if (shouldSyncSystem) {
        lastSystemSyncMemoryTs = now;
        if (cache) {
          await cacheUtils.set(cache, lastSystemSyncKey, now, SYSTEM_SYNC_INTERVAL_SEC);
        }
        if (env.DB) {
          try {
            await settingsModel.set("cron_last_system_lists_sync", String(now));
          } catch (err) {
            console.warn("[Cron] Failed to persist system sync timestamp:", err);
          }
        }
        await syncAllSystemLists(env);
      }
    } catch (e: unknown) {
      console.error("[Cron] System shared lists sync failed:", e);
    }

    // ── SYNC ──────────────────────────────────────────────────────────────────
    // Processes ONE list for a single stale profile per trigger.
    // Each list's FingerprintSet is stored independently (per-list filtering);
    // the profile stays in getSyncTargets until all its lists finish syncing.
    // Idle periods are throttled to SYNC_IDLE_INTERVAL_SEC (default 1800s = 30 min) to eliminate redundant D1 polls.
    try {
      const lastIdleSyncKey = "cron:last_idle_sync_check";
      const IDLE_SYNC_INTERVAL_SEC = Number(env.SYNC_IDLE_INTERVAL_SEC) || 1800;
      const lastIdleCheck = await cacheUtils.get<number>(cache, lastIdleSyncKey);
      const isIdleThrottled = Boolean(lastIdleCheck && (now - lastIdleCheck < IDLE_SYNC_INTERVAL_SEC));

      if (!isIdleThrottled) {
        const syncIntervalSec = Number(env.SYNC_PROFILE_INTERVAL_SEC) || 86400;
        const cutoffTime = now - syncIntervalSec;
        const profileModel = new ProfileModel(env.DB);
        const batchSize = Number(env.SYNC_BATCH_SIZE) || 1;
        const syncTargets = await profileModel.getSyncTargets(cutoffTime, batchSize);

        if (syncTargets.length > 0) {
          // Active targets found: clear idle throttle so next minute immediately processes the next list
          await cacheUtils.delete(cache, lastIdleSyncKey);

          for (const target of syncTargets) {
            try {
              // Each call processes ONE list; the profile stays in getSyncTargets
              // until its full cycle completes (list_updated_at gets refreshed).
              await syncNextListForProfile(target.id, env, ctx);
            } catch (err: unknown) {
              const errorMsg = err instanceof Error ? err.message : String(err);
              console.error(`[Cron] Sync failed for profile ${target.id}:`, errorMsg);
            }
          }
          console.log(`[Cron] Sync: processed ${syncTargets.length} profile(s).`);
        } else {
          // No profiles pending sync: enter 10-minute idle throttle
          await cacheUtils.set(cache, lastIdleSyncKey, now, IDLE_SYNC_INTERVAL_SEC);
        }
      }
    } catch (e: unknown) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      console.error("[Cron] Sync phase failed:", errorMsg);
    }
  } catch (e: unknown) {
    const errorMsg = e instanceof Error ? e.message : String(e);
    console.error("[Cron] Critical Failure:", errorMsg);
  } finally {
    isScheduledRunning = false;
  }
}
