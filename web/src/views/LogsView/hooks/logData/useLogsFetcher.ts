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

        const serverResult = await fetchServerLogs({
          profileId,
          currentRange,
          customRange,
          since,
          until,
          limit,
          isInitial,
          statusFilter,
          accessPointIdFilter,
          destCountryFilter,
          ispFilter,
          searchQuery,
          lastTimestamp,
          lastId,
          fresh: manualRefresh,
          signal: controller.signal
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
