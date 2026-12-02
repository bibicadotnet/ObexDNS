import React, { useEffect, useState } from "react";
import { Spinner } from "@blueprintjs/core";

import type { LogEntry, LogsViewProps } from "./types";
import { useIsMobile } from "../../hooks/useIsMobile";
import { LogsHeader } from "./components/LogsHeader";
import { LogsContent } from "./components/LogsContent";
import { LogDetailsDrawer } from "./components/LogDetailsDrawer";
import { useLogs } from "./hooks/useLogs";

export const LogsView: React.FC<LogsViewProps> = ({ profileId, onQuickAction, toasterRef }) => {
  const isMobile = useIsMobile();
  const [selectedLog, setSelectedLog] = useState<LogEntry | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(false);
  // The full-page spinner is only for the very first load. Later reloads (e.g. a search that returns no rows)
  // must keep the header mounted, otherwise the search box is destroyed and loses focus/typed text.
  const [initialLoadDone, setInitialLoadDone] = useState<boolean>(false);

  const {
    // states
    realtimeRefresh,
    setRealtimeRefresh,

    // filters
    range,
    setRange,
    customRange,
    setCustomRange,
    statusFilter,
    setStatusFilter,
    accessPointIdFilter,
    setAccessPointIdFilter,
    accessPoints,
    destCountryFilter,
    setDestCountryFilter,
    ispFilter,
    setIspFilter,
    searchQuery,
    setSearchQuery,

    // data
    logs,
    loading,
    loadingMore,
    hasMore,
    stats,
    logRetentionDays,
    prevLatestTimestamp,
    scrollContainerRef,
    lastLogElementRef,
    fetchLogs,

    // export
    exporting,
    handleExportLogs
  } = useLogs({ profileId, toasterRef });

  useEffect(() => {
    if (!loading) setInitialLoadDone(true);
  }, [loading]);

  const nowStr = new Date().toLocaleString("sv-SE").replace(" ", "T").slice(0, 16);

  if (!initialLoadDone && loading && logs.length === 0) {
    return (
      <div className="h-full flex items-center justify-center">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="w-full min-w-0 max-w-5xl mx-auto px-1 md:px-8 space-y-6 pb-24">
      <LogsHeader
        profileId={profileId}
        range={range}
        setRange={setRange}
        customRange={customRange}
        setCustomRange={setCustomRange}
        nowStr={nowStr}
        fetchLogs={fetchLogs}
        isMobile={isMobile}
        realtimeRefresh={realtimeRefresh}
        setRealtimeRefresh={setRealtimeRefresh}
        statusFilter={statusFilter}
        setStatusFilter={setStatusFilter}
        accessPointIdFilter={accessPointIdFilter}
        setAccessPointIdFilter={setAccessPointIdFilter}
        accessPoints={accessPoints}
        destCountryFilter={destCountryFilter}
        setDestCountryFilter={setDestCountryFilter}
        ispFilter={ispFilter}
        setIspFilter={setIspFilter}
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        stats={stats}
        logRetentionDays={logRetentionDays}
        onExport={handleExportLogs}
        exporting={exporting}
        loading={loading}
        toasterRef={toasterRef}
      />

      <LogsContent
        logs={logs}
        loading={loading}
        loadingMore={loadingMore}
        hasMore={hasMore}
        realtimeRefresh={realtimeRefresh}
        isMobile={isMobile}
        searchQuery={searchQuery}
        scrollContainerRef={scrollContainerRef}
        lastLogElementRef={lastLogElementRef}
        prevLatestTimestamp={prevLatestTimestamp}
        setSelectedLog={setSelectedLog}
        setIsDrawerOpen={setIsDrawerOpen}
        logRetentionDays={logRetentionDays}
      />

      <LogDetailsDrawer
        isDrawerOpen={isDrawerOpen}
        setIsDrawerOpen={setIsDrawerOpen}
        selectedLog={selectedLog}
        profileId={profileId}
        isMobile={isMobile}
        onQuickAction={onQuickAction}
      />
    </div>
  );
};
