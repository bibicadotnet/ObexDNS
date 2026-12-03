/**
 * @file useLogsFetcher.ts
 * @description State coordinator hook for DNS query logs retrieval and pagination.
 */

import { useState, useRef, useEffect, useCallback } from "react";
import type { LogEntry, TimeRange } from "../../types";
import { logsWs, RefreshCooldownError } from "../../../../services";
import { calculateTimeBoundaries } from "./timeBoundaries";
import { prefetchDomainIcons } from "./utils/prefetchIcons";
import { fetchServerLogs } from "./strategies/serverStrategy";
import type { LogStats } from "./utils/stats";

export const PAGE_SIZE = 50;
export const PAGE_SIZE_IN_REALTIME = 25;
/** Filtered lists are scanned window by window (seconds), newest first: 5, 10, 15, 30 min, then 1 h per step. */
export const SCAN_WINDOWS_SEC = [300, 600, 900, 1800, 3600];

export interface UseLogsFetcherParams {
  profileId: string;
  range: TimeRange;
  customRange: { start: string; end: string };
  statusFilter: string | null;
  accessPointIdFilter: string | null;
  destCountryFilter: string | null;
  ispFilter: string | null;
  searchQuery: string;
  realtimeRefresh: boolean;
}

export interface UseLogsFetcherReturn {
  logs: LogEntry[];
  setLogs: React.Dispatch<React.SetStateAction<LogEntry[]>>;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  setHasMore: React.Dispatch<React.SetStateAction<boolean>>;
  stats: LogStats | null;
  setStats: React.Dispatch<React.SetStateAction<LogStats | null>>;
  prevLatestTimestamp: number | null;
  setPrevLatestTimestamp: React.Dispatch<React.SetStateAction<number | null>>;
  fetchLogs: (
    currentRange: TimeRange,
    isInitial?: boolean,
    isAutoRefresh?: boolean,
    forceSync?: boolean,
    /** True only for the Refresh button: the server then applies its refresh pause (REFRESH_COOLDOWN_SEC). */
    manualRefresh?: boolean
  ) => Promise<void>;
  isFetchingRef: React.MutableRefObject<boolean>;
  logsRef: React.MutableRefObject<LogEntry[]>;
}

export function useLogsFetcher({
  profileId,
  range: _range,
  customRange,
  statusFilter,
  accessPointIdFilter,
  destCountryFilter,
  ispFilter,
  searchQuery,
  realtimeRefresh
}: UseLogsFetcherParams): UseLogsFetcherReturn {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [hasMore, setHasMore] = useState<boolean>(true);
  const [stats, setStats] = useState<LogStats | null>(null);
  const [prevLatestTimestamp, setPrevLatestTimestamp] = useState<number | null>(null);

  const logsRef = useRef<LogEntry[]>([]);
  useEffect(() => {
    logsRef.current = logs;
  }, [logs]);

  /** Where the windowed scan of a filtered list stopped (null: not scanning / finished). */
  const scanRef = useRef<{ before: number; beforeId?: number; step: number } | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const isFetchingRef = useRef<boolean>(false);

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  const fetchLogs = useCallback(
    async (
      currentRange: TimeRange,
      isInitial: boolean = true,
      isAutoRefresh: boolean = false,
      _forceSync: boolean = false,
      manualRefresh: boolean = false
    ): Promise<void> => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;
      isFetchingRef.current = true;

      if (isInitial) setLoading(true);
      else setLoadingMore(true);

      try {
        const limit = realtimeRefresh ? PAGE_SIZE_IN_REALTIME : PAGE_SIZE;
        const { since, until } = calculateTimeBoundaries(currentRange, customRange);
        const lastRow = !isInitial && logsRef.current.length > 0
          ? logsRef.current[logsRef.current.length - 1]
          : undefined;
        const lastTimestamp = lastRow?.timestamp;
        const lastId = lastRow?.id;

        // Only the filters that have to read the rows (search, destination country, ISP) are scanned window by window.
        // Status and Access Point are answered in one fast query (partial index / hourly rollups), as before.
        const needsScan = !!(destCountryFilter || ispFilter || searchQuery);
        const windowed = needsScan && !realtimeRefresh;
        const common = {
          profileId,
          currentRange,
          customRange,
          since,
          until,
          statusFilter,
          accessPointIdFilter,
          destCountryFilter,
          ispFilter,
          searchQuery,
          signal: controller.signal
        };

        if (windowed) {
          // Filtered list: one short window per request, each answer shown as soon as it arrives, until a page of
          // PAGE_SIZE rows is full or the range is exhausted. The next page continues from the cursor on scroll.
          if (!isInitial && !scanRef.current) return;
          let cursor = isInitial ? undefined : scanRef.current!;
          let step = cursor?.step ?? 0;
          let collected = 0;
          let complete = false;
          let first = isInitial;
          let applied = !isInitial;
          while (collected < limit && !complete) {
            const res = await fetchServerLogs({
              ...common,
              limit: limit - collected,
              isInitial: first,
              windowSec: SCAN_WINDOWS_SEC[Math.min(step, SCAN_WINDOWS_SEC.length - 1)],
              scanCursor: cursor ? { before: cursor.before, beforeId: cursor.beforeId } : undefined,
              fresh: manualRefresh
            });
            if (controller.signal.aborted) return;
            if (first) {
              if (isAutoRefresh) {
                setPrevLatestTimestamp(logsRef.current.length > 0 ? logsRef.current[0].timestamp : null);
              } else {
                setPrevLatestTimestamp(null);
              }
              void res.statsPromise.then((st) => {
                if (st && !controller.signal.aborted) setStats(st);
              });
              first = false;
            }
            step++;
            const scan = res.scan!;
            complete = scan.complete || scan.cursor === undefined;
            if (scan.cursor !== undefined) cursor = { before: scan.cursor, beforeId: scan.cursorId, step };
            if (res.logs.length > 0) {
              const rows = res.logs;
              if (!applied) {
                setLogs(rows);
                applied = true;
                setLoading(false);
                setLoadingMore(true); // the scan goes on: keep the spinner under the list
              } else {
                setLogs((prev) => [...prev, ...rows]);
              }
              collected += rows.length;
              prefetchDomainIcons(rows);
            } else if (complete && !applied) {
              setLogs([]);
              applied = true;
            }
          }
          scanRef.current = complete || !cursor ? null : { before: cursor.before, beforeId: cursor.beforeId, step };
          setHasMore(!complete);
          return;
        }

        scanRef.current = null;
        const serverResult = await fetchServerLogs({
          ...common,
          limit,
          isInitial,
          lastTimestamp,
          lastId,
          fresh: manualRefresh
        });

        if (controller.signal.aborted) return;

        if (isInitial) {
          if (isAutoRefresh) {
            const oldLatest = logsRef.current.length > 0 ? logsRef.current[0].timestamp : null;
            setPrevLatestTimestamp(oldLatest);
          } else {
            setPrevLatestTimestamp(null);
          }
          setLogs(serverResult.logs);
          setHasMore(realtimeRefresh ? false : serverResult.logs.length >= limit);
          // The counters arrive on their own: the list is already on screen. A newer fetch aborts this one.
          void serverResult.statsPromise.then((stats) => {
            if (stats && !controller.signal.aborted) setStats(stats);
          });
        } else {
          setLogs((prev) => [...prev, ...serverResult.logs]);
          setHasMore(realtimeRefresh ? false : serverResult.logs.length >= limit);
        }

        if (serverResult.logs.length > 0) {
          if (realtimeRefresh) {
            logsWs.updateCursor(serverResult.logs[0].timestamp, serverResult.logs[0].id);
          }
          prefetchDomainIcons(serverResult.logs);
        }
      } catch (e: unknown) {
        if (e instanceof RefreshCooldownError) {
          console.warn("[useLogsFetcher] Refresh refused, retry in", e.retryAfterSec, "s");
        } else if ((e as Error).name !== "AbortError") {
          console.error(e);
        }
      } finally {
        if (abortControllerRef.current === controller) {
          setLoading(false);
          setLoadingMore(false);
          isFetchingRef.current = false;
        }
      }
    },
    [
      profileId,
      realtimeRefresh,
      customRange,
      searchQuery,
      statusFilter,
      accessPointIdFilter,
      destCountryFilter,
      ispFilter
    ]
  );

  return {
    logs,
    setLogs,
    loading,
    loadingMore,
    hasMore,
    setHasMore,
    stats,
    setStats,
    prevLatestTimestamp,
    setPrevLatestTimestamp,
    fetchLogs,
    isFetchingRef,
    logsRef
  };
}
