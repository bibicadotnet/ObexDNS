import React from "react";
import { Section, SectionCard, Tag, Spinner, Intent } from "@blueprintjs/core";
import { User, MapPin, Globe, Network, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LogEntry } from "../../types";
import { getFlagEmoji } from "../../../../utils/getFlagEmoji";
import { formatCountryName } from "../../../../utils/formatCountryName";
import { parseLogDestGeo } from "../../utils/destGeo";

export interface NetworkDetailsSectionProps {
  selectedLog: LogEntry;
  detailedLog: LogEntry | null;
  loading: boolean;
}

const CONFIDENCE_INTENT: Record<"high" | "medium" | "low" | "none", Intent> = {
  high: Intent.SUCCESS,
  medium: Intent.PRIMARY,
  low: Intent.WARNING,
  none: Intent.NONE,
};

export const NetworkDetailsSection: React.FC<NetworkDetailsSectionProps> = ({
  selectedLog,
  detailedLog,
  loading,
}) => {
  const { t, i18n } = useTranslation();

  const effectiveLog = detailedLog || selectedLog;
  const clientIp = effectiveLog.client_ip;
  const clientCountry = effectiveLog.geo_country;

  let clientCountryTitle = "Unknown";
  if (clientCountry) {
    const upper = clientCountry.toUpperCase().trim();
    if (upper === "LAN" || upper === "LOCAL" || upper === "PRIVATE" || upper === "PRIVATE NETWORK") {
      clientCountryTitle = t("setup.privateNetwork", "Private Network");
    } else if (upper === "UN" || upper === "UNKNOWN" || upper === "XX") {
      clientCountryTitle = t("common.unknown", "Unknown");
    } else if (upper === "ANYCAST") {
      clientCountryTitle = t("logs.anycastGlobalEdge", "Anycast / Global Edge");
    } else {
      clientCountryTitle = formatCountryName(clientCountry, i18n.language) || clientCountry;
    }
  }

  const dest = parseLogDestGeo(effectiveLog);
  const isAnycastOnly = Boolean(dest && dest.isAnycast && (!dest.countryCode || dest.countryCode === "ANYCAST"));
  const resolvedCountryName =
    dest?.countryCode && dest.countryCode !== "ANYCAST"
      ? formatCountryName(dest.countryCode, i18n.language) || dest.country || dest.countryCode
      : dest?.country;

  const locationTitle = isAnycastOnly
    ? t("logs.anycastGlobalEdge", "Anycast / Global Edge")
    : [dest?.city, dest?.region, resolvedCountryName].filter(Boolean).join(", ") ||
      dest?.countryCode ||
      undefined;

  const confidenceLabel = dest?.confidence
    ? {
        high: t("logs.confidenceHigh", "High confidence"),
        medium: t("logs.confidenceMedium", "Medium confidence"),
        low: t("logs.confidenceLow", "Low confidence"),
        none: t("logs.confidenceNone", "Global / Anycast"),
      }[dest.confidence]
    : undefined;

  const coordsText =
    dest?.latitude !== undefined && dest?.longitude !== undefined
      ? `${dest.latitude.toFixed(4)}, ${dest.longitude.toFixed(4)}`
      : undefined;

  return (
    <Section title={t("logs.networkDetails")} icon={<User size={16} />} className="shadow-none! rounded-lg!">
      <SectionCard>
        <div className="space-y-4">
          {/* Client (Source) */}
          <div>
            <div className="text-[10px] uppercase font-bold opacity-50 mb-1">
              {t("logs.clientSource")}
            </div>
            <div className="flex justify-between items-center">
              <span className="font-mono">
                {clientIp || (loading ? <Spinner size={12} /> : "-")}
              </span>
              {(clientCountry || loading) && (
                <Tag minimal title={clientCountryTitle}>
                  {clientCountry ? getFlagEmoji(clientCountry) : "-"}
                </Tag>
              )}
            </div>
          </div>

          {/* Destination */}
          <div>
            <div className="flex justify-between items-center mb-1">
              <div className="text-[10px] uppercase font-bold opacity-50">
                {t("logs.destination")}
              </div>
              <div className="flex items-center gap-1.5">
                {confidenceLabel && dest?.confidence && !isAnycastOnly && (
                  <Tag minimal round intent={CONFIDENCE_INTENT[dest.confidence]} className="text-[10px]">
                    {confidenceLabel}
                  </Tag>
                )}
                {(dest?.countryCode || loading) && (
                  <Tag
                    minimal
                    intent={isAnycastOnly ? Intent.PRIMARY : Intent.NONE}
                    title={isAnycastOnly ? t("logs.anycastGlobalEdge", "Anycast / Global Edge") : resolvedCountryName || "Unknown"}
                  >
                    {dest?.countryCode
                      ? isAnycastOnly
                        ? `${getFlagEmoji("ANYCAST")} Anycast`
                        : getFlagEmoji(dest.countryCode)
                      : "-"}
                  </Tag>
                )}
              </div>
            </div>

            {loading && !dest ? (
              <div className="flex items-center justify-center py-2">
                <Spinner size={16} />
              </div>
            ) : dest ? (
              <div className="bg-gray-50 p-3 rounded-lg mt-1 space-y-2.5">
                {/* Location */}
                <div className="flex items-start gap-2.5">
                  {isAnycastOnly ? (
                    <Globe size={16} className="text-sky-600 mt-0.5 shrink-0" />
                  ) : (
                    <MapPin size={16} className="text-cyan-600 mt-0.5 shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    {locationTitle && (
                      <div className="font-bold text-sm text-gray-800">
                        {locationTitle}
                      </div>
                    )}
                    {isAnycastOnly ? (
                      <div className="text-xs text-gray-500 mt-0.5">
                        {t("logs.anycastDesc", "Distributed across multiple edge locations worldwide")}
                      </div>
                    ) : (
                      (dest.timezone || dest.continentCode || coordsText) && (
                        <div className="text-[11px] text-gray-500 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          {dest.timezone && <span>{dest.timezone}</span>}
                          {dest.continentCode && <span className="font-mono">{dest.continentCode}</span>}
                          {coordsText && <span className="font-mono opacity-80">{coordsText}</span>}
                        </div>
                      )
                    )}
                  </div>
                </div>

                {/* ASN / ISP */}
                {(dest.isp || dest.org || dest.as || dest.asDomain) && (
                  <div className="pt-2 border-t border-gray-200/70 flex items-start gap-2.5">
                    <Network size={15} className="text-gray-500 mt-0.5 shrink-0" />
                    <div className="min-w-0 flex-1 text-xs">
                      {(dest.isp || dest.org) && (
                        <div className="font-medium text-gray-800">{dest.isp || dest.org}</div>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-gray-500">
                        {dest.as && <span className="font-mono text-[11px]">{dest.as}</span>}
                        {dest.asDomain && (
                          <Tag minimal className="font-mono text-[10px]">
                            {dest.asDomain}
                          </Tag>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* Proxy / Network Intelligence Flags */}
                {dest.flags.length > 0 && (
                  <div className="pt-2 border-t border-gray-200/70 flex items-start gap-2.5">
                    <ShieldAlert size={15} className="text-gray-500 mt-1 shrink-0" />
                    <div className="flex flex-wrap gap-1.5">
                      {dest.flags.map((f) => (
                        <Tag key={f.key} minimal round intent={f.intent} className="text-[11px]">
                          {t(f.labelKey, f.defaultLabel)}
                        </Tag>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-xs opacity-50 py-1">-</div>
            )}
          </div>
        </div>
      </SectionCard>
    </Section>
  );
};
