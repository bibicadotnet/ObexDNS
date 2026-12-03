import React, { useState, useMemo, useCallback, useEffect } from "react";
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

  const visible = showAll ? items : items.slice(0, COLLAPSED_COUNT);
  const topShare = items[0]?.share || 1;

  const renderRow = (item: RankedItem, rank: number) => {
    const isAnycast = item.code === ANYCAST;
    const open = selectedCode === item.code;
    const label = isAnycast
      ? t("analytics.anycastGlobalEdge", "Anycast / Global Edge")
      : formatCountryName(item.code, i18n.language) || item.name || item.code;
    const isps = ispCache[item.code] || [];
    // Bars are scaled to the largest country so small shares stay readable.
    const width = Math.max(2, Math.min(100, (item.share / Math.max(topShare, item.share)) * 100));
    return (
      <li key={item.code} className="border-b border-gray-100 last:border-b-0">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => void toggle(item.code)}
          className={`w-full flex items-center gap-3 px-2 py-2 text-left rounded-md cursor-pointer transition-colors ${
            open ? "bg-blue-50/50" : "hover:bg-gray-50"
          }`}
        >
          <span className="w-5 shrink-0 text-right text-[11px] font-mono text-gray-400">
            {rank}
          </span>
          <span className="shrink-0 text-base leading-none">{isAnycast ? "🌐" : getFlagEmoji(item.code)}</span>
          <span className="w-40 sm:w-52 shrink-0 truncate text-xs font-medium text-gray-800" title={label}>
            {label}
          </span>
          <span className="flex-1 min-w-0 h-1.5 bg-gray-100 rounded-full overflow-hidden">
            <span
              className={`block h-full rounded-full ${isAnycast ? "bg-sky-500" : "bg-blue-500"}`}
              style={{ width: `${width}%` }}
            />
          </span>
          <span className="w-16 shrink-0 text-right font-mono text-[11px] text-gray-700">{item.count.toLocaleString()}</span>
          <span className="w-12 shrink-0 text-right font-mono text-[11px] text-gray-400">{item.share.toFixed(1)}%</span>
          <ChevronDown size={14} className={`shrink-0 text-gray-400 transition-transform ${open ? "rotate-180" : ""}`} />
        </button>

        {open && (
          <div className="px-2 pb-2.5 pt-1 ml-8">
            <div className="text-[11px] font-semibold text-gray-500 mb-1.5">{t("analytics.topIsps", "Top ISPs")}</div>
            {loadingCode === item.code && isps.length === 0 ? (
              <div className="text-xs text-gray-400 italic">{t("analytics.loading", "Loading...")}</div>
            ) : isps.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {isps.slice(0, 10).map((isp) => (
                  <div key={isp.name} className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-gray-50 text-xs">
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
      </li>
    );
  };

  return (
    <div className="bg-white rounded-xl border border-gray-100 shadow-xs p-1.5">
      <ul>{visible.map((item, i) => renderRow(item, i + 1))}</ul>

      {items.length > COLLAPSED_COUNT && (
        <div className="flex justify-center border-t border-gray-100 mt-1.5 pt-2.5 pb-1.5">
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            className="text-xs text-blue-600 hover:text-blue-700 font-medium cursor-pointer"
          >
            {showAll
              ? t("analytics.showLess", "Show less")
              : t("analytics.showAllDestinations", "Show all ({{count}})", { count: items.length })}
          </button>
        </div>
      )}
    </div>
  );
};
