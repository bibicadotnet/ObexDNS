import React, { useState, useMemo, useCallback, useEffect } from "react";
import { Button, HTMLTable, Tag } from "@blueprintjs/core";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useContainerWidth } from "../../../../hooks/useContainerWidth";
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
// Below this container width the table switches to cards (same pattern as the other tables in the app).
const TABLE_MIN_WIDTH = 520;
const COLLAPSE_ABOVE = 10;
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
  const [containerRef, containerWidth] = useContainerWidth();
  const showCards = containerWidth > 0 && containerWidth < TABLE_MIN_WIDTH;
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

  const labelOf = (item: RankedItem) =>
    item.code === ANYCAST
      ? t("analytics.anycastGlobalEdge", "Anycast / Global Edge")
      : formatCountryName(item.code, i18n.language) || item.name || item.code;

  // Bars are scaled to the largest destination so small shares stay readable.
  const barWidth = (item: RankedItem) => Math.max(2, Math.min(100, (item.share / topShare) * 100));

  /** Sub-list of a destination: its own bordered, zebra-striped mini list so it reads as a child of the row above. */
  const renderIsps = (item: RankedItem) => {
    const isps = ispCache[item.code] || [];
    return (
      <div>
        <div className="text-[11px] font-semibold uppercase opacity-60 mb-1.5">{t("analytics.topIsps", "Top ISPs")}</div>
        {loadingCode === item.code && isps.length === 0 ? (
          <div className="text-xs text-gray-400 italic">{t("analytics.loading", "Loading...")}</div>
        ) : isps.length > 0 ? (
          <ul className="rounded-lg border border-gray-200 overflow-hidden bg-white">
            {isps.slice(0, 10).map((isp, i) => (
              <li
                key={isp.name}
                className={`flex items-center gap-3 px-3 py-2 text-xs ${i % 2 === 0 ? "bg-gray-50" : "bg-white"} ${
                  i > 0 ? "border-t border-gray-100" : ""
                }`}
              >
                <span className="w-4 shrink-0 font-mono opacity-30">{i + 1}</span>
                <span className="flex-1 min-w-0 truncate text-gray-700" title={isp.name}>{isp.name}</span>
                <span className="shrink-0 font-mono text-[11px] text-gray-500">{isp.count.toLocaleString()}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="text-xs text-gray-400 italic">{t("analytics.noData", "No data")}</div>
        )}
      </div>
    );
  };

  const keyActivate = (code: string) => (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      void toggle(code);
    }
  };

  const renderRow = (item: RankedItem, index: number) => {
    const isAnycast = item.code === ANYCAST;
    const open = selectedCode === item.code;
    const label = labelOf(item);
    // Own zebra (gray, white, ...) instead of the global striped rule: the ISP row below must not shift it.
    const zebra = open ? "bg-blue-50/60" : index % 2 === 0 ? "bg-gray-50" : "bg-white";
    return (
      <React.Fragment key={item.code}>
        <tr
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onClick={() => void toggle(item.code)}
          onKeyDown={keyActivate(item.code)}
          className={`cursor-pointer ${zebra}`}
        >
          <td className="align-middle w-8 opacity-30 font-mono text-xs">{index + 1}</td>
          <td className="align-middle whitespace-nowrap">
            <span className="flex items-center gap-1.5">
              <Tag minimal>{isAnycast ? "🌐" : getFlagEmoji(item.code)}</Tag>
              <span className="text-xs font-medium text-gray-800">{label}</span>
            </span>
          </td>
          <td className="align-middle w-full">
            <span className="flex items-center gap-2">
              <span className="block flex-1 min-w-16 h-1.5 bg-gray-200/70 rounded-full overflow-hidden">
                <span
                  className={`block h-full rounded-full ${isAnycast ? "bg-sky-500" : "bg-blue-500"}`}
                  style={{ width: `${barWidth(item)}%` }}
                />
              </span>
              <span className="w-11 shrink-0 text-right font-mono text-[11px] text-gray-500">{item.share.toFixed(1)}%</span>
            </span>
          </td>
          <td className="align-middle">
            <span className="flex items-center justify-end gap-1.5 whitespace-nowrap">
              <Tag minimal className="font-bold">{item.count.toLocaleString()}</Tag>
              <ChevronDown size={13} className={`shrink-0 opacity-40 transition-transform ${open ? "rotate-180" : ""}`} />
            </span>
          </td>
        </tr>
        {open && (
          <tr className="bg-white">
            <td colSpan={4} className="pt-1! pb-3!">
              {/* Indented past the rank column with a connector line: clearly a child of the row above. */}
              <div className="ml-8 pl-4 border-l-2 border-blue-300">{renderIsps(item)}</div>
            </td>
          </tr>
        )}
      </React.Fragment>
    );
  };

  const renderCard = (item: RankedItem, index: number) => {
    const isAnycast = item.code === ANYCAST;
    const open = selectedCode === item.code;
    const label = labelOf(item);
    return (
      <div key={item.code} className="rounded-xl border border-gray-200 bg-white shadow-xs overflow-hidden">
        <div
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onClick={() => void toggle(item.code)}
          onKeyDown={keyActivate(item.code)}
          className={`p-3 space-y-2 cursor-pointer ${open ? "bg-blue-50/60" : ""}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 min-w-0">
              <span className="w-5 shrink-0 font-mono text-xs opacity-30">{index + 1}</span>
              <Tag minimal className="shrink-0">{isAnycast ? "🌐" : getFlagEmoji(item.code)}</Tag>
              <span className="text-xs font-medium text-gray-800 truncate" title={label}>{label}</span>
            </span>
            <span className="flex items-center gap-1.5 shrink-0">
              <Tag minimal className="font-bold">{item.count.toLocaleString()}</Tag>
              <ChevronDown size={13} className={`opacity-40 transition-transform ${open ? "rotate-180" : ""}`} />
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="block flex-1 min-w-0 h-1.5 bg-gray-200/70 rounded-full overflow-hidden">
              <span
                className={`block h-full rounded-full ${isAnycast ? "bg-sky-500" : "bg-blue-500"}`}
                style={{ width: `${barWidth(item)}%` }}
              />
            </span>
            <span className="w-11 shrink-0 text-right font-mono text-[11px] text-gray-500">{item.share.toFixed(1)}%</span>
          </div>
        </div>
        {open && (
          <div className="px-3 py-3 border-t border-gray-100">
            <div className="pl-3 border-l-2 border-blue-300">{renderIsps(item)}</div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div ref={containerRef} className="w-full min-w-0">
      {showCards ? (
        <div className="flex flex-col gap-3 mt-2">{visible.map(renderCard)}</div>
      ) : (
        <HTMLTable interactive className="w-full mt-2">
          <thead>
            <tr>
              <th className="w-8" />
              <th className="text-xs uppercase opacity-60">{t("analytics.location", "Location")}</th>
              <th className="text-xs uppercase opacity-60">{t("analytics.share", "Share")}</th>
              <th className="text-xs uppercase opacity-60"><span className="flex justify-end">{t("analytics.queries", "Queries")}</span></th>
            </tr>
          </thead>
          <tbody>{visible.map(renderRow)}</tbody>
        </HTMLTable>
      )}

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
