import { useState, useRef, useEffect, useCallback } from "react";
import { getProfileAnalytics } from "../../../services";
import type { TimeRange } from "../types";

export interface UseAnalyticsOptionsParams {
  endpoint: "destinations" | "isps";
  profileId: string;
  range: TimeRange;
  customRange: { start: string; end: string };
  accessPointIdFilter: string | null;
  extraParams?: Record<string, string | null | undefined>;
}

export interface UseAnalyticsOptionsResult<T> {
  options: T[];
  loading: boolean;
  hasFetched: boolean;
  ensureLoaded: () => void;
}

/**
 * Shared lazy-loading hook for Logs filter popovers (Country & ISP).
 * Fetches from `/api/profiles/:id/analytics/:endpoint` on popover open when
 * the active time range / device / extra filter fingerprint changes.
 */
export function useAnalyticsOptions<T>({
  endpoint,
  profileId,
  range,
  customRange,
  accessPointIdFilter,
  extraParams,
}: UseAnalyticsOptionsParams): UseAnalyticsOptionsResult<T> {
  const [options, setOptions] = useState<T[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasFetched, setHasFetched] = useState(false);
  const lastFetchedKeyRef = useRef<string>("");
  const abortRef = useRef<AbortController | null>(null);

  const startTs = customRange.start ? Math.floor(new Date(customRange.start).getTime() / 1000) : "";
  const endTs = customRange.end ? Math.floor(new Date(customRange.end).getTime() / 1000) : "";
  const serializedExtra = extraParams
    ? Object.keys(extraParams)
        .sort()
        .map((k) => `${k}=${extraParams[k] ?? ""}`)
        .join("&")
    : "";
  const paramKey = `${endpoint}:${profileId}:${range}:${startTs}:${endTs}:${accessPointIdFilter || ""}:${serializedExtra}`;

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const ensureLoaded = useCallback(() => {
    if (lastFetchedKeyRef.current === paramKey && hasFetched) {
      return;
    }

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);

    const params = new URLSearchParams();
    if (range === "custom" && customRange.start && customRange.end) {
      const since = Math.floor(new Date(customRange.start).getTime() / 1000);
      const until = Math.floor(new Date(customRange.end).getTime() / 1000);
      params.set("range", "custom");
      params.set("start", String(since));
      params.set("end", String(until));
    } else {
      params.set("range", range);
    }

    if (accessPointIdFilter) {
      params.set("access_point_id", accessPointIdFilter);
    }

    if (extraParams) {
      for (const [k, v] of Object.entries(extraParams)) {
        if (v) params.set(k, v);
      }
    }

    getProfileAnalytics(profileId, endpoint, params.toString(), { signal: ac.signal })
      .then((data) => {
        if (ac.signal.aborted) return;
        setOptions(Array.isArray(data) ? (data as T[]) : []);
        lastFetchedKeyRef.current = paramKey;
        setHasFetched(true);
      })
      .catch((err) => {
        if (ac.signal.aborted || err?.name === "AbortError") return;
        console.error(`Failed to fetch ${endpoint} options:`, err);
        setOptions([]);
      })
      .finally(() => {
        if (!ac.signal.aborted) {
          setLoading(false);
        }
      });
  }, [endpoint, profileId, range, customRange.start, customRange.end, accessPointIdFilter, extraParams, paramKey, hasFetched]);

  return { options, loading, hasFetched, ensureLoaded };
}
