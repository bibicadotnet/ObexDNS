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
import { Network } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAnalyticsOptions } from "../hooks/useAnalyticsOptions";
import type { TimeRange } from "../types";

export interface IspFilterProps {
  profileId: string;
  range: TimeRange;
  customRange: { start: string; end: string };
  destCountryFilter: string | null;
  accessPointIdFilter: string | null;
  ispFilter: string | null;
  setIspFilter: (val: string | null) => void;
  isMobile: boolean;
}

export const IspFilter: React.FC<IspFilterProps> = ({
  profileId,
  range,
  customRange,
  destCountryFilter,
  accessPointIdFilter,
  ispFilter,
  setIspFilter,
  isMobile,
}) => {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState("");

  const extraParams = useMemo(
    () => (destCountryFilter ? { country_code: destCountryFilter } : undefined),
    [destCountryFilter]
  );

  const { options: rawIsps, loading, ensureLoaded } = useAnalyticsOptions<{ name: string; count: number }>({
    endpoint: "isps",
    profileId,
    range,
    customRange,
    accessPointIdFilter,
    extraParams,
  });

  const isps = useMemo(() => {
    if (!ispFilter || rawIsps.some((item) => item.name === ispFilter)) {
      return rawIsps;
    }
    return [{ name: ispFilter, count: 0 }, ...rawIsps];
  }, [rawIsps, ispFilter]);

  const handleInteraction = (nextOpen: boolean) => {
    setIsOpen(nextOpen);
    if (nextOpen) {
      ensureLoaded();
    } else {
      setSearch("");
    }
  };

  // Static frontend filter over fetched ISPs
  const filteredIsps = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return isps;
    return isps.filter((item) => item.name.toLowerCase().includes(q));
  }, [isps, search]);

  const ispMenu = (
    <div className="w-72 flex flex-col p-1.5">
      <div className="pb-1.5">
        <InputGroup
          leftIcon="search"
          placeholder={t("logs.searchIsp", "Search ISP...")}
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
            <span className="text-xs">{t("logs.loadingIsps", "Loading ISPs...")}</span>
          </div>
        ) : (
          <>
            {!search && (
              <>
                <MenuItem
                  icon={ispFilter === null ? "tick" : undefined}
                  text={t("logs.allIsp")}
                  onClick={() => {
                    setIspFilter(null);
                    setIsOpen(false);
                  }}
                />
                <MenuDivider />
              </>
            )}
            {filteredIsps.length === 0 ? (
              <MenuItem
                disabled
                text={isps.length === 0 ? t("logs.noData", "No data") : t("logs.noMatchingIsps", "No matching ISPs found")}
              />
            ) : (
              filteredIsps.map((isp) => (
                <MenuItem
                  key={isp.name}
                  icon={ispFilter === isp.name ? "tick" : undefined}
                  text={
                    <span className="flex items-center justify-between gap-2 w-full">
                      <span className="truncate" title={isp.name}>
                        {isp.name}
                      </span>
                      {isp.count > 0 && (
                        <span className="text-xs text-gray-400 shrink-0 font-mono">
                          {isp.count.toLocaleString()}
                        </span>
                      )}
                    </span>
                  }
                  onClick={() => {
                    setIspFilter(isp.name);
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

  const selectedIspName = ispFilter || t("logs.filterIsp", "ISP");

  return (
    <PopoverNext
      content={ispMenu}
      placement="bottom-start"
      isOpen={isOpen}
      onInteraction={handleInteraction}
    >
      <Button
        icon={<Network size={14} />}
        rightIcon="caret-down"
        intent={ispFilter ? Intent.PRIMARY : Intent.NONE}
        text={selectedIspName}
        variant="outlined"
        fill={isMobile}
      />
    </PopoverNext>
  );
};
