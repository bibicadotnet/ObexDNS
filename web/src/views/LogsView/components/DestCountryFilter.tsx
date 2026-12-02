import React, { useState, useMemo } from "react";
import {
  PopoverNext,
  Button,
  Menu,
  MenuItem,
  MenuDivider,
  Intent,
  InputGroup,
  Spinner,
} from "@blueprintjs/core";
import { Globe } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getFlagEmoji } from "../../../utils/getFlagEmoji";
import { formatCountryName } from "../../../utils/formatCountryName";
import { useAnalyticsOptions } from "../hooks/useAnalyticsOptions";
import type { TimeRange } from "../types";

export interface DestCountryOption {
  country_code: string;
  country?: string;
  count: number;
}

export interface DestCountryFilterProps {
  profileId: string;
  range: TimeRange;
  customRange: { start: string; end: string };
  accessPointIdFilter: string | null;
  destCountryFilter: string | null;
  setDestCountryFilter: (val: string | null) => void;
  isMobile: boolean;
}

export const DestCountryFilter: React.FC<DestCountryFilterProps> = ({
  profileId,
  range,
  customRange,
  accessPointIdFilter,
  destCountryFilter,
  setDestCountryFilter,
  isMobile,
}) => {
  const { t, i18n } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState("");

  const { options, loading, ensureLoaded } = useAnalyticsOptions<DestCountryOption>({
    endpoint: "destinations",
    profileId,
    range,
    customRange,
    accessPointIdFilter,
  });

  const handleInteraction = (nextOpen: boolean) => {
    setIsOpen(nextOpen);
    if (nextOpen) {
      ensureLoaded();
    } else {
      setSearch("");
    }
  };

  // Map returned country options + keep current active selection if absent from latest result
  const countryList = useMemo(() => {
    const lang = i18n.language;
    const seen = new Set<string>();
    const mapEntry = (codeRaw: string, countryName?: string, count = 0) => {
      const code = codeRaw.toUpperCase().trim();
      const isAnycast = code === "ANYCAST";
      const localized = isAnycast
        ? t("logs.anycastGlobalEdge", "Anycast / Global Edge")
        : formatCountryName(code, lang) || countryName || code;
      const en = isAnycast ? "Anycast Global Edge CDN" : formatCountryName(code, "en");
      return {
        code,
        name: localized,
        count,
        searchStr: `${code} ${localized} ${en}`.toLowerCase(),
      };
    };

    const list: Array<{ code: string; name: string; count: number; searchStr: string }> = [];
    for (const item of options) {
      const code = item.country_code?.toUpperCase().trim();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      list.push(mapEntry(code, item.country, Number(item.count) || 0));
    }

    if (destCountryFilter) {
      const activeCode = destCountryFilter.toUpperCase().trim();
      if (activeCode && !seen.has(activeCode)) {
        list.unshift(mapEntry(activeCode, undefined, 0));
      }
    }

    return list;
  }, [options, destCountryFilter, i18n.language, t]);

  const filteredCountries = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return countryList;
    return countryList.filter((c) => c.searchStr.includes(q));
  }, [countryList, search]);

  const countryMenu = (
    <div className="w-72 flex flex-col p-1.5">
      <div className="pb-1.5">
        <InputGroup
          leftIcon="search"
          placeholder={t("logs.searchCountry", "Search country...")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          small
          autoFocus
          rightElement={
            search ? (
              <Button icon="cross" variant="minimal" small onClick={() => setSearch("")} />
            ) : undefined
          }
        />
      </div>
      <Menu className="max-h-64 overflow-y-auto">
        {loading ? (
          <div className="flex items-center justify-center p-6 text-gray-500 gap-2">
            <Spinner size={16} />
          </div>
        ) : (
          <>
            {!search && (
              <>
                <MenuItem
                  icon={destCountryFilter === null ? "tick" : undefined}
                  text={t("logs.allCountry")}
                  onClick={() => {
                    setDestCountryFilter(null);
                    setIsOpen(false);
                  }}
                />
                <MenuDivider />
              </>
            )}
            {filteredCountries.length === 0 ? (
              <MenuItem
                disabled
                text={
                  countryList.length === 0
                    ? t("logs.noData", "No data")
                    : t("logs.noMatchingCountries", "No matching countries found")
                }
              />
            ) : (
              filteredCountries.map((c) => (
                <MenuItem
                  key={c.code}
                  icon={destCountryFilter?.toUpperCase() === c.code ? "tick" : undefined}
                  text={
                    <span className="flex items-center justify-between gap-2 w-full">
                      <span className="truncate">
                        {getFlagEmoji(c.code)} {c.name}
                      </span>
                      <span className="text-xs text-gray-400 shrink-0 font-mono">
                        {c.count > 0 ? c.count.toLocaleString() : c.code}
                      </span>
                    </span>
                  }
                  onClick={() => {
                    setDestCountryFilter(c.code);
                    setIsOpen(false);
                  }}
                />
              ))
            )}
          </>
        )}
      </Menu>
    </div>
  );

  const selectedCountryName = destCountryFilter
    ? destCountryFilter.toUpperCase() === "ANYCAST"
      ? `${getFlagEmoji("ANYCAST")} ${t("logs.anycastGlobalEdge", "Anycast / Global Edge")}`
      : `${getFlagEmoji(destCountryFilter)} ${formatCountryName(destCountryFilter, i18n.language) || destCountryFilter} (${destCountryFilter})`
    : t("logs.filterCountry", "Country");

  return (
    <PopoverNext
      content={countryMenu}
      placement="bottom-start"
      isOpen={isOpen}
      onInteraction={handleInteraction}
    >
      <Button
        icon={<Globe size={14} />}
        rightIcon="caret-down"
        intent={destCountryFilter ? Intent.PRIMARY : Intent.NONE}
        text={selectedCountryName}
        variant="outlined"
        fill={isMobile}
      />
    </PopoverNext>
  );
};
