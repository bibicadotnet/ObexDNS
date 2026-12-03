/**
 * @file serverStrategy.ts
 * @description Remote server logs and analytics summary fetch strategy.
 */

import type { LogEntry, TimeRange } from "../../../types";
import { getProfileLogs, getProfileLogsPage, getProfileAnalytics } from "../../../../../services";
import { buildSummaryParams, summarizeActionCounts, type LogStats } from "../utils/stats";

export interface ServerStrategyParams {
  profileId: string;
  currentRange: TimeRange;
  customRange: { start: string; end: string };
  since: number;
  until: number;
  limit: number;
  isInitial: boolean;
  statusFilter: string | null;
  accessPointIdFilter: string | null;
  destCountryFilter: string | null;
  ispFilter: string | null;
  searchQuery: string;
  lastTimestamp?: number;
  /** id of the last row shown; with lastTimestamp it forms the (timestamp, id) keyset cursor. */
  lastId?: number;
  /**
   * Windowed scan (filtered list): the server reads only `windowSec` seconds below the cursor and answers with
   * where it stopped. `scanCursor` continues a scan started by an earlier call.
   */
  windowSec?: number;
  scanCursor?: { before: number; beforeId?: number };
  /** Manual Refresh: the server applies its refresh pause to this request. */
  fresh?: boolean;
  signal: AbortSignal;
}

export interface ServerStrategyResult {
  logs: LogEntry[];
  /** Windowed scan only: continuation cursor and whether the whole range has been scanned. */
  scan?: { cursor?: number; cursorId?: number; complete: boolean };
  /**
   * Header counters. Resolved separately: the (exact, full-range) count is the slowest query of the page, so the
   * list is shown as soon as the rows arrive and the numbers fill in afterwards. Never rejects; null on failure.
   */
  statsPromise: Promise<LogStats | null>;
}

/**
 * Fetches logs and summary analytics from the remote backend.
 */
export async function fetchServerLogs(params: ServerStrategyParams): Promise<ServerStrategyResult> {
  const {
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
    windowSec,
    scanCursor,
    fresh,
    signal
  } = params;

  const urlParams = new URLSearchParams({ range: currentRange, limit: String(limit) });
  if (currentRange === "custom" && customRange.start && customRange.end) {
    urlParams.set("start", String(since));
    urlParams.set("end", String(until));
  }
  if (statusFilter) urlParams.set("status", statusFilter);
  if (accessPointIdFilter) urlParams.set("access_point_id", accessPointIdFilter);
  if (destCountryFilter) urlParams.set("dest_country", destCountryFilter);
  if (ispFilter) urlParams.set("isp", ispFilter);
  if (searchQuery) urlParams.set("search", searchQuery);
  if (windowSec) urlParams.set("window", String(windowSec));
  if (scanCursor) {
    urlParams.set("before", String(scanCursor.before));
    if (scanCursor.beforeId !== undefined) urlParams.set("before_id", String(scanCursor.beforeId));
  } else if (!isInitial && lastTimestamp !== undefined) {
    urlParams.set("before", String(lastTimestamp));
    if (lastId !== undefined) urlParams.set("before_id", String(lastId));
  }
  if (fresh && isInitial && !scanCursor) urlParams.set("fresh", "true");

  const fetchLogsPromise = windowSec
    ? getProfileLogsPage(profileId, urlParams.toString(), { signal })
    : getProfileLogs(profileId, urlParams.toString(), { signal });
  let statsPromise: Promise<LogStats | null> = Promise.resolve(null);

  if (isInitial && !scanCursor) {
    const statsParams = buildSummaryParams({
      range: currentRange,
      since,
      until,
      searchQuery,
      statusFilter,
      accessPointIdFilter,
      destCountryFilter,
      ispFilter
    });
    statsPromise = getProfileAnalytics(profileId, "summary", statsParams.toString(), { signal })
      .then((rows: Array<{ action: string; count: number }> | null) => (rows ? summarizeActionCounts(rows) : null))
      .catch(() => null);
  }

  const data = await fetchLogsPromise;
  if (windowSec) {
    const page = data as Awaited<ReturnType<typeof getProfileLogsPage>>;
    return {
      logs: page.rows || [],
      scan: { cursor: page.cursor, cursorId: page.cursorId, complete: page.complete },
      statsPromise
    };
  }

  return {
    logs: (data as LogEntry[]) || [],
    statsPromise
  };
}
