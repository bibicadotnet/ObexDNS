import React, { useState, useMemo, useCallback } from "react";
import { Button } from "@blueprintjs/core";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";

import { fetchDestinationIsps, type IspStat } from "./utils/fetchIsps";
import { formatCountryName } from "../../../../utils/formatCountryName";
import { getFlagEmoji } from "../../../../utils/getFlagEmoji";

export interface DestinationItem {
  country_code: string;
  country: string;
  count: number;
}

interface DestinationListProps {
  destinations: DestinationItem[];
  profileId: string;
  range: string;
  customRange: { start: string; end: string };
  accessPointId?: string;
}

interface RankedItem {
  code: string;
  name: string;
  count: number;
  share: number;
}

const ANYCAST = "ANYCAST";
// A short list is shown whole; only a long one collapses to its top rows.
const COLLAPSE_ABOVE = 10;
const COLLAPSED_COUNT = 8;
const MAX_ISPS = 10;

/** 0.04 -> "<0.1%", 12.34 -> "12.3%". */
const formatShare = (share: number) => (share > 0 && share < 0.1 ? "<0.1%" : `${share.toFixed(1)}%`);

/** Bar length is the real share, so the bar and the % next to it always agree. A sliver stays visible. */
const barWidth = (share: number) => `${Math.max(1.5, Math.min(100, share))}%`;

/**
 * Where DNS traffic ends up, by country.
 * - One row per country, biggest first: flag + name, count and share on one line, a bar underneath.
 * - Click a row to see the ISPs behind it.
 * - Anycast is one more row of the same ranking (its explanation is only a hover tooltip).
 */
const DestinationListInner: React.FC<DestinationListProps> = ({
  destinations,
  profileId,
  range,
  customRange,
  accessPointId,
}) => {
  const { t, i18n } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  const [selectedCode, setSelectedCode] = useState<string | null>(null);
  const [loadingCode, setLoadingCode] = useState<string | null>(null);
  const [ispCache, setIspCache] = useState<Record<string, IspStat[]>>({});

  const { items, countryCount, total } = useMemo(() => {
    const byCode = new Map<string, { name: string; count: number }>();
    let anycastCount = 0;
    for (const d of destinations) {
      if (!d.country_code) continue;
      const code = d.country_code.toUpperCase();
      const count = Number(d.count) || 0;
      if (count <= 0) continue;
      if (code === ANYCAST) {
        anycastCount += count;
        continue;
      }
      const prev = byCode.get(code);
      if (prev) {
        prev.count += count;
        if ((!prev.name || prev.name === "Unknown") && d.country && d.country !== "Unknown") prev.name = d.country;
      } else {
        byCode.set(code, { name: d.country, count });
      }
    }
    let countrySum = 0;
    byCode.forEach((v) => (countrySum += v.count));
    const totalCount = countrySum + anycastCount;
    const share = (n: number) => (totalCount > 0 ? (n / totalCount) * 100 : 0);
    const ranked: RankedItem[] = Array.from(byCode, ([code, v]) => ({
      code,
      name: v.name,
      count: v.count,
      share: share(v.count),
    }));
    const countryTotal = ranked.length;
    if (anycastCount > 0) ranked.push({ code: ANYCAST, name: "Anycast", count: anycastCount, share: share(anycastCount) });
    ranked.sort((a, b) => b.count - a.count);
    return { items: ranked, countryCount: countryTotal, total: totalCount };
  }, [destinations]);

  const toggle = useCallback(
    async (code: string) => {
      if (selectedCode === code) {
        setSelectedCode(null);
        return;
      }
      setSelectedCode(code);
      if (ispCache[code] || !profileId) return;
      setLoadingCode(code);
      try {
        const list = await fetchDestinationIsps({ countryCode: code, profileId, range, customRange, accessPointId });
        if (list.length > 0) setIspCache((prev) => ({ ...prev, [code]: list }));
      } finally {
        setLoadingCode((cur) => (cur === code ? null : cur));
      }
    },
    [selectedCode, ispCache, profileId, range, customRange, accessPointId]
  );

  if (total === 0) {
    return <div className="text-sm text-gray-400 italic py-8 text-center">{t("analytics.noData", "No data")}</div>;
  }

  const numberFmt = (n: number) => n.toLocaleString(i18n.language);
  const collapsible = items.length > COLLAPSE_ABOVE;
  const visible = showAll || !collapsible ? items : items.slice(0, COLLAPSED_COUNT);

  const labelOf = (item: RankedItem) =>
    item.code === ANYCAST
      ? t("analytics.anycastGlobalEdge", "Anycast / Global Edge")
      : formatCountryName(item.code, i18n.language) || item.name || item.code;

  /** ISPs of one country: name, a bar relative to that country's queries, and the count. */
  const renderIsps = (item: RankedItem, label: string) => {
    const isps = (ispCache[item.code] || []).slice(0, MAX_ISPS);
    const loading = loadingCode === item.code && isps.length === 0;
    return (
      <div id={`dest-isps-${item.code}`} className="ml-13 mr-10 pb-3 pt-1">
        <div className="text-xs font-semibold text-gray-500 mb-2">
          {t("analytics.topIspsIn", "Top ISPs in {{country}}", { country: label })}
        </div>
        {loading ? (
          <div className="text-xs text-gray-400 italic py-1">{t("analytics.loading", "Loading...")}</div>
        ) : isps.length > 0 ? (
          <ul className="space-y-2.5">
            {isps.map((isp) => {
              const ispShare = item.count > 0 ? (isp.count / item.count) * 100 : 0;
              return (
                <li key={isp.name} className="min-w-0">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 truncate text-xs text-gray-800" title={isp.name}>
                      {isp.name}
                    </span>
                    <span className="shrink-0 text-xs tabular-nums">
                      <span className="inline-block w-12 text-right text-gray-400">{formatShare(ispShare)}</span>
                      <span className="inline-block min-w-14 text-right font-semibold text-gray-700">{numberFmt(isp.count)}</span>
                    </span>
                  </div>
                  <div className="mt-1 h-1 rounded-full bg-gray-100 overflow-hidden">
                    <div className="h-full rounded-full bg-blue-300" style={{ width: barWidth(ispShare) }} />
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="text-xs text-gray-400 italic py-1">{t("analytics.noData", "No data")}</div>
        )}
      </div>
    );
  };

  const renderRow = (item: RankedItem) => {
    const isAnycast = item.code === ANYCAST;
    const open = selectedCode === item.code;
    const label = labelOf(item);
    return (
      <li key={item.code} className={`rounded-lg transition-colors ${open ? "bg-blue-50/60" : ""}`}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? `dest-isps-${item.code}` : undefined}
          onClick={() => void toggle(item.code)}
          className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left cursor-pointer border-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-400 ${
            open ? "bg-transparent" : "bg-transparent hover:bg-gray-50"
          }`}
        >
          <span className="w-7 shrink-0 text-center text-xl leading-none" aria-hidden="true">
            {isAnycast ? "🌐" : getFlagEmoji(item.code)}
          </span>
          <span className="flex-1 min-w-0">
            <span className="flex items-baseline justify-between gap-3">
              <span
                className="min-w-0 break-words text-sm font-medium text-gray-900"
                title={isAnycast ? t("analytics.anycastHint", "Shared addresses (CDN), not tied to one country") : label}
              >
                {label}
              </span>
              <span className="shrink-0 text-sm tabular-nums">
                <span className="inline-block w-14 text-right text-xs text-gray-500">{formatShare(item.share)}</span>
                <span className="inline-block min-w-16 text-right font-semibold text-gray-900">{numberFmt(item.count)}</span>
              </span>
            </span>
            <span className="mt-1.5 block h-2 rounded-full bg-gray-100 overflow-hidden">
              <span
                className={`block h-full rounded-full ${isAnycast ? "bg-gray-400" : "bg-blue-500"}`}
                style={{ width: barWidth(item.share) }}
              />
            </span>
          </span>
          <ChevronDown
            size={16}
            aria-hidden="true"
            className={`shrink-0 text-gray-400 transition-transform ${open ? "rotate-180" : ""}`}
          />
        </button>
        {open && renderIsps(item, label)}
      </li>
    );
  };

  return (
    <div className="w-full min-w-0 p-2 sm:p-3">
      {/* What this is, how to read it, and the totals: no need to guess. */}
      <p className="m-0 px-3 text-xs text-gray-500">{t("analytics.destinationHint", "Countries where your DNS queries were resolved to. Click a row to see its ISPs.")}</p>
      <div className="mt-1 mb-2 px-3 text-xs text-gray-500">
        {t("analytics.destinationSummary", "{{countries}} countries · {{total}} queries", {
          countries: numberFmt(countryCount),
          total: numberFmt(total),
        })}
      </div>

      <ul className="list-none m-0 p-0 space-y-0.5">{visible.map(renderRow)}</ul>

      {collapsible && (
        <Button
          minimal
          small
          fill
          rightIcon={showAll ? "chevron-up" : "chevron-down"}
          onClick={() => setShowAll((v) => !v)}
          className="mt-2 text-xs!"
        >
          {showAll
            ? t("analytics.showLess", "Show less")
            : t("analytics.showAllDestinations", "Show all ({{count}})", { count: items.length })}
        </Button>
      )}

    </div>
  );
};

/** Filters changed: the open row and the cached ISPs no longer match, so start over with fresh state. */
export const DestinationList: React.FC<DestinationListProps> = (props) => {
  const { profileId, range, customRange, accessPointId } = props;
  const resetKey = [profileId, range, customRange.start, customRange.end, accessPointId ?? ""].join("|");
  return <DestinationListInner key={resetKey} {...props} />;
};
