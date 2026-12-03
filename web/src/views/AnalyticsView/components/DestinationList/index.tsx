import React, { useState, useMemo, useCallback, useEffect } from "react";
import { HTMLTable, Tag } from "@blueprintjs/core";
import { ChevronDown, ChevronUp } from "lucide-react";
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
// Short lists are shown whole; only long ones collapse to the top rows.
const COLLAPSE_ABOVE = 15;
const COLLAPSED_COUNT = 10;

/** Ranked list of traffic destinations; Anycast / Global Edge is one more row of the same ranking. */
export const DestinationList: React.FC<DestinationListProps> = ({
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

  // Filters changed: cached ISPs and the open row no longer match.
  useEffect(() => {
    setIspCache({});
    setSelectedCode(null);
  }, [profileId, range, customRange, accessPointId]);

  const { items, total } = useMemo(() => {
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
    const ranked: RankedItem[] = Array.from(byCode, ([code, v]) => ({ code, name: v.name, count: v.count, share: share(v.count) }));
    if (anycastCount > 0) ranked.push({ code: ANYCAST, name: "Anycast", count: anycastCount, share: share(anycastCount) });
    ranked.sort((a, b) => b.count - a.count);
    return { items: ranked, total: totalCount };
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
    return <div className="text-xs text-gray-400 italic py-4 text-center">{t("analytics.noData", "No data")}</div>;
  }

  const collapsible = items.length > COLLAPSE_ABOVE;
  const visible = showAll || !collapsible ? items : items.slice(0, COLLAPSED_COUNT);
  const topShare = items[0]?.share || 1;

  const renderRows = (item: RankedItem) => {
    const isAnycast = item.code === ANYCAST;
    const open = selectedCode === item.code;
    const label = isAnycast
      ? t("analytics.anycastGlobalEdge", "Anycast / Global Edge")
      : formatCountryName(item.code, i18n.language) || item.name || item.code;
    const isps = ispCache[item.code] || [];
    // Bars are scaled to the largest destination so small shares stay readable.
    const width = Math.max(2, Math.min(100, (item.share / topShare) * 100));
    return (
      <React.Fragment key={item.code}>
        <tr
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onClick={() => void toggle(item.code)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              void toggle(item.code);
            }
          }}
          className="cursor-pointer"
        >
          <td className="align-middle">
            <span className="flex items-center gap-1.5 min-w-0">
              <Tag minimal title={label} className="shrink-0">{isAnycast ? "🌐" : getFlagEmoji(item.code)}</Tag>
              <span className="text-xs font-medium text-gray-800 truncate">{label}</span>
            </span>
          </td>
          <td className="align-middle">
            <span className="flex items-center gap-2">
              <span className="flex-1 min-w-0 h-1.5 bg-gray-200/70 rounded-full overflow-hidden">
                <span
                  className={`block h-full rounded-full ${isAnycast ? "bg-sky-500" : "bg-blue-500"}`}
                  style={{ width: `${width}%` }}
                />
              </span>
              <span className="w-11 shrink-0 text-right font-mono text-[11px] text-gray-500">{item.share.toFixed(1)}%</span>
            </span>
          </td>
          <td className="align-middle text-right font-bold whitespace-nowrap">
            {item.count.toLocaleString()}
            <ChevronDown
              size={13}
              className={`inline-block ml-1.5 -mt-0.5 opacity-40 transition-transform ${open ? "rotate-180" : ""}`}
            />
          </td>
        </tr>

        {open && (
          <tr>
            <td colSpan={3} className="bg-blue-50/40!">
              <div className="text-[11px] font-semibold uppercase opacity-60 mb-1.5">{t("analytics.topIsps", "Top ISPs")}</div>
              {loadingCode === item.code && isps.length === 0 ? (
                <div className="text-xs text-gray-400 italic">{t("analytics.loading", "Loading...")}</div>
              ) : isps.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1">
                  {isps.slice(0, 10).map((isp) => (
                    <div key={isp.name} className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate text-gray-700" title={isp.name}>{isp.name}</span>
                      <span className="font-mono text-[11px] text-gray-500 shrink-0">{isp.count.toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-xs text-gray-400 italic">{t("analytics.noData", "No data")}</div>
              )}
            </td>
          </tr>
        )}
      </React.Fragment>
    );
  };

  return (
    <div>
      <HTMLTable striped interactive className="w-full mt-2 table-fixed">
        {/* Fixed column widths: every row's bar starts and ends at the same x, at any screen size. */}
        <colgroup>
          <col className="w-36 sm:w-56" />
          <col />
          <col className="w-28 sm:w-32" />
        </colgroup>
        <thead>
          <tr>
            <th className="text-xs uppercase opacity-60">{t("analytics.location", "Location")}</th>
            <th className="text-xs uppercase opacity-60">{t("analytics.share", "Share")}</th>
            <th className="text-xs uppercase opacity-60 text-right">{t("analytics.queries", "Queries")}</th>
          </tr>
        </thead>
        <tbody>{visible.map(renderRows)}</tbody>
      </HTMLTable>

      <div className="flex items-center justify-between gap-3 mt-3">
        <span className="text-[11px] text-gray-400">{t("analytics.destinationsHint", "Click a country to see top ISPs")}</span>
        {collapsible && (
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            className="inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-700 font-medium cursor-pointer"
          >
            {showAll
              ? t("analytics.showLess", "Show less")
              : t("analytics.showAllDestinations", "Show all ({{count}})", { count: items.length })}
            {showAll ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
        )}
      </div>
    </div>
  );
};
