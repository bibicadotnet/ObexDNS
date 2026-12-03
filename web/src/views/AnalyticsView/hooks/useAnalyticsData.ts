/**
 * @file useAnalyticsData.ts
 * @description Hook managing analytics data fetching, client-side caching, and abort control.
 */

import { useState, useEffect, useCallback, useRef } from "react";
import type { AnalyticsData, TimeRange } from "../types";
import {
  getProfileAnalytics,
  RefreshCooldownError,
  type AccessPoint
} from "../../../services";
import { analyticsCache } from "../utils/analyticsCache";
import {
  calculateTimeInterval,
  buildAnalyticsQueryParams
} from "../utils/timeInterval";
import { useProfileMetadata } from "./useProfileMetadata";

export interface UseAnalyticsDataReturn {
  data: AnalyticsData | null;
  loading: boolean;
  range: TimeRange;
  setRange: React.Dispatch<React.SetStateAction<TimeRange>>;
  customRange: { start: string; end: string };
  setCustomRange: React.Dispatch<React.SetStateAction<{ start: string; end: string }>>;
  accessPointIdFilter: string | null;
  setAccessPointIdFilter: React.Dispatch<React.SetStateAction<string | null>>;
  accessPoints: AccessPoint[];
  logRetentionDays: number;
  fetchData: (
    selectedRange: TimeRange,
    customStart?: string,
    customEnd?: string,
    apIdFilter?: string | null,
    force?: boolean
  ) => Promise<void>;
}

/**
 * Hook to manage analytics data retrieval from the authoritative backend endpoint.
 */
export function useAnalyticsData(profileId: string): UseAnalyticsDataReturn {
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [range, setRange] = useState<TimeRange>("1h");
  const [customRange, setCustomRange] = useState<{ start: string; end: string }>({ start: "", end: "" });
  const [accessPointIdFilter, setAccessPointIdFilter] = useState<string | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const dataScopeRef = useRef<string | null>(null);

  const { accessPoints, logRetentionDays } = useProfileMetadata(profileId);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const fetchData = useCallback(
    async (
      selectedRange: TimeRange,
      customStart?: string,
      customEnd?: string,
      apIdFilter?: string | null,
      force = false
    ): Promise<void> => {
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const signal = controller.signal;

      const cacheKey = analyticsCache.buildKey(
        profileId,
        selectedRange,
        customStart,
        customEnd,
        apIdFilter
      );

      // Stale-while-revalidate: fresh cache -> show it and do not touch the server; stale cache -> show it and
      // refresh quietly in the background (no loading state); expired/missing -> normal load; Refresh -> bypass.
      let servedFromCache = false;
      if (force) {
        analyticsCache.invalidateProfile(profileId);
      } else {
        const cached = analyticsCache.get(cacheKey);
        if (cached) {
          dataScopeRef.current = cacheKey;
          setData(cached.data);
          setLoading(false);
          if (!cached.isStale) return;
          servedFromCache = true;
        }
      }

      if (dataScopeRef.current !== cacheKey) {
        dataScopeRef.current = cacheKey;
        setData(null);
      }

      if (!servedFromCache) setLoading(true);

      const interval = calculateTimeInterval(selectedRange, customStart, customEnd);
      const queryParams = buildAnalyticsQueryParams(selectedRange, interval, apIdFilter, force);

      const loadServerAnalytics = async (): Promise<AnalyticsData> => {
        try {
          return await getProfileAnalytics(profileId, "", queryParams, { signal });
        } catch (unifiedErr) {
          if (signal.aborted || unifiedErr instanceof RefreshCooldownError) throw unifiedErr;
          const fallbackParams = queryParams.replace("&fresh=true", "");
          const [summary, trend, topAllowed, topBlocked, clients, destinations] =
            await Promise.all([
              getProfileAnalytics(profileId, "summary", fallbackParams, { signal }),
              getProfileAnalytics(profileId, "trend", fallbackParams, { signal }),
              getProfileAnalytics(profileId, "top_allowed", fallbackParams, { signal }),
              getProfileAnalytics(profileId, "top_blocked", fallbackParams, { signal }),
              getProfileAnalytics(profileId, "clients", fallbackParams, { signal }),
              getProfileAnalytics(profileId, "destinations", fallbackParams, { signal })
            ]);
          return { summary, trend, top_allowed: topAllowed, top_blocked: topBlocked, clients, destinations };
        }
      };

      try {
        const serverAnalytics = await loadServerAnalytics();
        if (serverAnalytics && !signal.aborted) {
          analyticsCache.set(cacheKey, serverAnalytics, selectedRange, customEnd);
          setData(serverAnalytics);
        }
      } catch (e) {
        if (!signal.aborted) {
          if (e instanceof RefreshCooldownError) {
            console.warn("[useAnalyticsData] Refresh refused, retry in", e.retryAfterSec, "s");
          } else {
            console.error("[useAnalyticsData] Failed to fetch server analytics:", e);
          }
        }
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    },
    [profileId]
  );

  useEffect(() => {
    if (range !== "custom") {
      fetchData(range, undefined, undefined, accessPointIdFilter);
    }
  }, [range, accessPointIdFilter, fetchData]);

  return {
    data,
    loading,
    range,
    setRange,
    customRange,
    setCustomRange,
    accessPointIdFilter,
    setAccessPointIdFilter,
    accessPoints,
    logRetentionDays,
    fetchData
  };
}
