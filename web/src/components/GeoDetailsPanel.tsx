import React, { useState } from "react";
import { Tag, Spinner, Intent, Tooltip } from "@blueprintjs/core";
import { MapPin, Globe, Network, ShieldAlert, Copy, Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ParsedDestGeo } from "../views/LogsView/utils/destGeo";
import { getFlagEmoji } from "../utils/getFlagEmoji";
import { GeoFlagTag } from "./GeoFlagTag";

export interface GeoDetailsPanelProps {
  geo: ParsedDestGeo | null;
  loading?: boolean;
  headerLabel?: string;
  primaryText?: React.ReactNode;
  secondaryHeaderText?: string | null;
  copyValue?: string | null;
  onCopy?: (value: string) => void;
  flagCode?: string | null;
  countryTitle?: string;
  isAnycastOnly?: boolean;
  locationTitle?: string;
  headerExtra?: React.ReactNode;
  showBody?: boolean;
  emptyText?: string;
}

export const GeoDetailsPanel: React.FC<GeoDetailsPanelProps> = ({
  geo,
  loading = false,
  headerLabel,
  primaryText,
  secondaryHeaderText,
  copyValue,
  onCopy,
  flagCode,
  countryTitle,
  isAnycastOnly = false,
  locationTitle,
  headerExtra,
  showBody = true,
  emptyText,
}) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (!copyValue) return;
    navigator.clipboard.writeText(copyValue);
    setCopied(true);
    onCopy?.(copyValue);
    setTimeout(() => setCopied(false), 1500);
  };

  const coordsText =
    geo?.latitude !== undefined && geo?.longitude !== undefined
      ? `${geo.latitude.toFixed(4)}, ${geo.longitude.toFixed(4)}`
      : undefined;

  const hasLocationRow = Boolean(
    geo && (locationTitle || isAnycastOnly || geo.timezone || geo.continentCode || coordsText)
  );
  const hasNetworkRow = Boolean(geo && (geo.isp || geo.org || geo.as || geo.asDomain));
  const hasFlagsRow = Boolean(geo && geo.flags.length > 0);
  const hasAnyBodyContent = showBody && (hasLocationRow || hasNetworkRow || hasFlagsRow);

  return (
    <div className="space-y-1.5 min-w-0">
      {(headerLabel || primaryText !== undefined || flagCode || headerExtra || loading) && (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            {headerLabel && (
              <div className="text-[10px] uppercase font-bold opacity-50 mb-0.5">
                {headerLabel}
              </div>
            )}
            <div className="flex items-center gap-1.5 flex-wrap">
              {primaryText !== undefined && (
                <span className="font-mono text-sm font-medium select-text break-all">
                  {primaryText}
                </span>
              )}
              {copyValue && (
                <Tooltip content={t("common.copy", "Copy")} placement="top">
                  <button
                    type="button"
                    onClick={handleCopy}
                    aria-label={t("common.copy", "Copy")}
                    className="inline-flex items-center justify-center p-1 rounded hover:bg-gray-200/70 text-gray-500 hover:text-blue-600 transition-colors cursor-pointer shrink-0"
                  >
                    {copied ? <Check size={13} className="text-green-600" /> : <Copy size={13} />}
                  </button>
                </Tooltip>
              )}
            </div>
            {secondaryHeaderText && (
              <div className="font-mono text-xs text-gray-500 select-text break-all mt-0.5">
                {secondaryHeaderText}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {headerExtra}
            {(flagCode || loading) && (
              <Tag
                minimal
                intent={isAnycastOnly ? Intent.PRIMARY : Intent.NONE}
                title={isAnycastOnly ? t("logs.anycastGlobalEdge", "Anycast / Global Edge") : countryTitle || "Unknown"}
              >
                {flagCode
                  ? isAnycastOnly
                    ? `${getFlagEmoji("ANYCAST")} Anycast`
                    : getFlagEmoji(flagCode)
                  : "-"}
              </Tag>
            )}
          </div>
        </div>
      )}

      {loading && !geo ? (
        <div className="flex items-center justify-center py-3 bg-gray-50 rounded-lg">
          <Spinner size={16} />
        </div>
      ) : hasAnyBodyContent && geo ? (
        <div className="bg-gray-50 p-3 rounded-lg space-y-2.5">
          {hasLocationRow && (
            <div className="flex items-start gap-2.5">
              {isAnycastOnly ? (
                <Globe size={16} className="text-sky-600 mt-0.5 shrink-0" />
              ) : (
                <MapPin size={16} className="text-cyan-600 mt-0.5 shrink-0" />
              )}
              <div className="min-w-0 flex-1">
                {locationTitle && (
                  <div className="font-bold text-sm text-gray-800 select-text break-words">
                    {locationTitle}
                  </div>
                )}
                {isAnycastOnly ? (
                  <div className="text-xs text-gray-500 mt-0.5">
                    {t("logs.anycastDesc", "Distributed across multiple edge locations worldwide")}
                  </div>
                ) : (
                  (geo.timezone || geo.continentCode || coordsText) && (
                    <div className="text-[11px] text-gray-500 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      {geo.timezone && <span>{geo.timezone}</span>}
                      {geo.continentCode && <span className="font-mono">{geo.continentCode}</span>}
                      {coordsText && <span className="font-mono opacity-80 select-text">{coordsText}</span>}
                    </div>
                  )
                )}
              </div>
            </div>
          )}

          {hasNetworkRow && (
            <div className={hasLocationRow ? "pt-2 border-t border-gray-200/70 flex items-start gap-2.5" : "flex items-start gap-2.5"}>
              <Network size={15} className="text-gray-500 mt-0.5 shrink-0" />
              <div className="min-w-0 flex-1 text-xs">
                {(geo.isp || geo.org) && (
                  <div className="font-medium text-gray-800 select-text break-words">
                    {geo.isp || geo.org}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-gray-500">
                  {geo.as && <span className="font-mono text-[11px] select-text break-all">{geo.as}</span>}
                  {geo.asDomain && (
                    <Tag minimal className="font-mono text-[10px]">
                      {geo.asDomain}
                    </Tag>
                  )}
                </div>
              </div>
            </div>
          )}

          {hasFlagsRow && (
            <div
              className={
                hasLocationRow || hasNetworkRow
                  ? "pt-2 border-t border-gray-200/70 flex items-start gap-2.5"
                  : "flex items-start gap-2.5"
              }
            >
              <ShieldAlert size={15} className="text-gray-500 mt-1 shrink-0" />
              <div className="flex flex-wrap gap-1.5">
                {geo.flags.map((f) => (
                  <GeoFlagTag key={f.key} flag={f} />
                ))}
              </div>
            </div>
          )}
        </div>
      ) : emptyText ? (
        <div className="text-xs opacity-50 py-1">{emptyText}</div>
      ) : null}
    </div>
  );
};
