import React, { useState, useRef, useEffect } from "react";
import {
  ComposableMap,
  ZoomableGroup,
  createCoordinates,
  createTranslateExtent,
} from "@vnedyalk0v/react19-simple-maps";
import { Tag } from "@blueprintjs/core";
import { Globe, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useMapData } from "./hooks/useMapData";
import { ZoomControls } from "./components/ZoomControls";
import { Legend } from "./components/Legend";
import { MapTooltip } from "./components/MapTooltip";
import { MapGeographies } from "./components/MapGeographies";
import { MapMarkers } from "./components/MapMarkers";
import { fetchDestinationIsps, type IspStat } from "./utils/fetchIsps";
import { formatCountryName } from "../../../../utils/formatCountryName";
import { getFlagEmoji } from "../../../../utils/getFlagEmoji";
import type { DestinationItem, HoveredCountry } from "./types";

interface DestinationMapProps {
  destinations: DestinationItem[];
  profileId: string;
  range: string;
  customRange: { start: string; end: string };
  accessPointId?: string;
}

export const DestinationMap: React.FC<DestinationMapProps> = ({
  destinations,
  profileId,
  range,
  customRange,
  accessPointId,
}) => {
  const { t, i18n } = useTranslation();
  const {
    geographyData,
    destinationMap,
    anycastCount,
    totalQueriesCount,
    rankedDestinations,
    scaleConfig,
    getLevel,
    formatNumber,
  } = useMapData(destinations);

  const [position, setPosition] = useState({ coordinates: createCoordinates(0, 0), zoom: 1.2 });
  const [hoveredCountry, setHoveredCountry] = useState<HoveredCountry | null>(null);
  const [debouncedCountry, setDebouncedCountry] = useState<HoveredCountry | null>(null);
  const [ispCache, setIspCache] = useState<Record<string, IspStat[]>>({});
  const [selectedCode, setSelectedCode] = useState<string | null>(null);
  const [selectedLoading, setSelectedLoading] = useState(false);
  const [showAllDestinations, setShowAllDestinations] = useState(false);

  const latestHoveredRef = useRef<HoveredCountry | null>(null);
  latestHoveredRef.current = hoveredCountry;

  useEffect(() => {
    if (!hoveredCountry) {
      setDebouncedCountry(null);
      return;
    }

    if (hoveredCountry.isPinned) {
      setDebouncedCountry(hoveredCountry);
      return;
    }

    if (debouncedCountry && debouncedCountry.code === hoveredCountry.code) {
      return;
    }

    const timer = setTimeout(() => {
      if (latestHoveredRef.current && latestHoveredRef.current.code === hoveredCountry.code) {
        setDebouncedCountry(latestHoveredRef.current);
      }
    }, 100);

    return () => clearTimeout(timer);
  }, [hoveredCountry?.code, hoveredCountry?.isPinned, debouncedCountry?.code]);

  useEffect(() => {
    if (
      hoveredCountry &&
      debouncedCountry &&
      hoveredCountry.code === debouncedCountry.code &&
      (hoveredCountry.x !== debouncedCountry.x ||
        hoveredCountry.y !== debouncedCountry.y ||
        hoveredCountry.isPinned !== debouncedCountry.isPinned)
    ) {
      setDebouncedCountry(hoveredCountry);
    }
  }, [hoveredCountry?.x, hoveredCountry?.y, hoveredCountry?.isPinned, debouncedCountry]);
  
  const containerRef = useRef<HTMLDivElement>(null);

  // Clear cache when filters change
  React.useEffect(() => {
    setIspCache({});
    setSelectedCode(null);
  }, [profileId, range, customRange, accessPointId]);

  const handleCacheIsp = React.useCallback((countryCode: string, isps: IspStat[]) => {
    setIspCache((prev) => ({
      ...prev,
      [countryCode]: isps
    }));
  }, []);

  const handleSelectBreakdown = React.useCallback(
    async (code: string) => {
      if (selectedCode === code) {
        setSelectedCode(null);
        return;
      }
      setSelectedCode(code);
      if (ispCache[code] || !profileId) return;
      setSelectedLoading(true);
      try {
        const list = await fetchDestinationIsps({
          countryCode: code,
          profileId,
          range,
          customRange,
          accessPointId,
        });
        if (list.length > 0) {
          handleCacheIsp(code, list);
        }
      } finally {
        setSelectedLoading(false);
      }
    },
    [selectedCode, ispCache, profileId, range, customRange, accessPointId, handleCacheIsp]
  );

  /** Define the boundaries for map panning */
  const bounds = React.useMemo(() => {
    return createTranslateExtent(
      createCoordinates(-100, -50),
      createCoordinates(900, 600)
    );
  }, []);

  const handleZoomIn = () => {
    if (position.zoom >= 8) return;
    setPosition((pos) => ({ ...pos, zoom: pos.zoom * 1.5 }));
  };

  const handleZoomOut = () => {
    if (position.zoom <= 1) return;
    setPosition((pos) => ({ ...pos, zoom: pos.zoom / 1.5 }));
  };

  const handleReset = () => {
    setPosition({ coordinates: createCoordinates(0, 0), zoom: 1.2 });
  };

  const anycastShare = totalQueriesCount > 0 ? ((anycastCount / totalQueriesCount) * 100).toFixed(1) : "0";
  const visibleDestinations = showAllDestinations ? rankedDestinations : rankedDestinations.slice(0, 9);
  const selectedItem = selectedCode ? rankedDestinations.find((d) => d.code === selectedCode) : null;
  const selectedIsps = selectedCode ? ispCache[selectedCode] || [] : [];

  return (
    <div className="space-y-3">
      <div className="relative w-full min-h-85 max-h-120 aspect-800/566 bg-gray-50 rounded-xl overflow-hidden border border-gray-100 flex flex-col justify-between shadow-sm">
        {/* Anycast / Global Edge summary pill */}
        {anycastCount > 0 && (
          <button
            type="button"
            onClick={() => void handleSelectBreakdown("ANYCAST")}
            className="absolute top-3 left-3 z-10 flex items-center gap-2 bg-white/90 hover:bg-white backdrop-blur-md px-2.5 py-1.5 rounded-lg border border-sky-200/80 shadow-sm text-xs text-gray-800 transition-colors cursor-pointer"
            title={t("analytics.anycastMapHint", "Anycast / Global Edge traffic is separated from country coordinates")}
          >
            <Globe size={14} className="text-sky-600 shrink-0" />
            <span className="font-semibold">{t("analytics.anycastGlobalEdge", "Anycast / Global Edge")}</span>
            <Tag minimal round className="font-mono text-[11px] bg-sky-50! text-sky-700!">
              {formatNumber(anycastCount)} ({anycastShare}%)
            </Tag>
          </button>
        )}

        {/* Map wrapper */}
        <div
          ref={containerRef}
          className="relative w-full flex-1 min-h-0 overflow-hidden select-none cursor-grab active:cursor-grabbing"
          onClick={(e) => {
            if (e.target === e.currentTarget || (e.target as SVGElement).tagName === "svg") {
              setHoveredCountry(null);
            }
          }}
        >
          <ComposableMap
            projection="geoEqualEarth"
            width={800}
            height={566}
            style={{ width: "100%", height: "100%" }}
          >
            <ZoomableGroup
              zoom={position.zoom}
              center={position.coordinates}
              onMoveEnd={(pos) => setPosition({ coordinates: createCoordinates(pos.coordinates[0], pos.coordinates[1]), zoom: pos.zoom })}
              maxZoom={8}
              minZoom={1}
              enablePan={true}
              translateExtent={bounds}
            >
              <MapGeographies
                geographyData={geographyData}
                destinationMap={destinationMap}
                getLevel={getLevel}
                containerRef={containerRef}
                hoveredCountry={hoveredCountry}
                setHoveredCountry={setHoveredCountry}
              />

              <MapMarkers
                destinationMap={destinationMap}
                getLevel={getLevel}
                containerRef={containerRef}
                hoveredCountry={hoveredCountry}
                setHoveredCountry={setHoveredCountry}
              />
            </ZoomableGroup>
          </ComposableMap>

          {/* Tooltip */}
          {debouncedCountry && (
            <MapTooltip
              name={debouncedCountry.name}
              count={debouncedCountry.count}
              flag={debouncedCountry.flag}
              x={debouncedCountry.x}
              y={debouncedCountry.y}
              countryCode={debouncedCountry.code}
              profileId={profileId}
              range={range}
              customRange={customRange}
              accessPointId={accessPointId}
              ispCache={ispCache}
              onCacheIsp={handleCacheIsp}
              isPinned={debouncedCountry.isPinned || false}
              onClose={() => setHoveredCountry(null)}
            />
          )}
        </div>

        {/* Zoom Controls */}
        <ZoomControls
          onZoomIn={handleZoomIn}
          onZoomOut={handleZoomOut}
          onReset={handleReset}
        />

        {/* Legend */}
        <Legend
          maxThreshold={scaleConfig.maxThreshold}
          formatNumber={formatNumber}
        />
      </div>

      {/* Top Destinations & Anycast Breakdown */}
      {rankedDestinations.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-100 p-3 shadow-xs space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-gray-600">
              {t("analytics.destinationBreakdown", "Top Destinations & Global Edge")}
            </span>
            <span className="text-[11px] text-gray-400">
              {t("analytics.clickToInspectIsps", "Click an item to inspect top networks / ISPs")}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {visibleDestinations.map((item) => {
              const isSelected = selectedCode === item.code;
              const label = item.isAnycast
                ? t("analytics.anycastGlobalEdge", "Anycast / Global Edge")
                : formatCountryName(item.code, i18n.language) || item.name || item.code;
              return (
                <button
                  key={item.code}
                  type="button"
                  onClick={() => void handleSelectBreakdown(item.code)}
                  className={`text-left p-2.5 rounded-lg border transition-colors cursor-pointer ${
                    isSelected
                      ? "border-blue-400 bg-blue-50/50"
                      : "border-gray-100 hover:border-gray-200 hover:bg-gray-50/70"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex items-center gap-1.5 min-w-0 font-medium text-gray-800">
                      <span className="shrink-0">{getFlagEmoji(item.code)}</span>
                      <span className="truncate" title={label}>{label}</span>
                    </span>
                    <span className="font-mono text-[11px] text-gray-600 shrink-0">
                      {item.count.toLocaleString()} ({item.share.toFixed(1)}%)
                    </span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full bg-gray-100 rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full ${item.isAnycast ? "bg-sky-500" : "bg-blue-500"}`}
                      style={{ width: `${Math.max(2, Math.min(100, item.share))}%` }}
                    />
                  </div>
                </button>
              );
            })}
          </div>

          {rankedDestinations.length > 9 && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setShowAllDestinations((v) => !v)}
                className="text-xs text-blue-600 hover:text-blue-700 font-medium cursor-pointer"
              >
                {showAllDestinations
                  ? t("analytics.showLess", "Show less")
                  : t("analytics.showAllDestinations", "Show all ({{count}})", { count: rankedDestinations.length })}
              </button>
            </div>
          )}

          {selectedItem && (
            <div className="pt-2.5 border-t border-gray-100 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-700">
                  <span>{getFlagEmoji(selectedItem.code)}</span>
                  <span>
                    {selectedItem.isAnycast
                      ? t("analytics.anycastGlobalEdge", "Anycast / Global Edge")
                      : formatCountryName(selectedItem.code, i18n.language) || selectedItem.name}
                  </span>
                  <span className="text-gray-400 font-normal">· {t("analytics.topIsps", "Top ISPs")}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedCode(null)}
                  className="p-1 text-gray-400 hover:text-gray-600 rounded cursor-pointer"
                  title={t("common.close", "Close")}
                >
                  <X size={14} />
                </button>
              </div>

              {selectedLoading && selectedIsps.length === 0 ? (
                <div className="text-xs text-gray-400 italic">{t("analytics.loading", "Loading...")}</div>
              ) : selectedIsps.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {selectedIsps.slice(0, 10).map((isp) => (
                    <div
                      key={isp.name}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-gray-50 text-xs"
                    >
                      <span className="truncate text-gray-700" title={isp.name}>{isp.name}</span>
                      <span className="font-mono text-[11px] text-gray-500 shrink-0">{isp.count.toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-xs text-gray-400 italic">{t("analytics.noData", "No data")}</div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
