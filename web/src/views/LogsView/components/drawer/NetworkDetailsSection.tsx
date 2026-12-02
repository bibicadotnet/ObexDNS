import React, { useEffect, useState } from "react";
import { Section, SectionCard, Tag, Spinner, Intent } from "@blueprintjs/core";
import { User, MapPin, Globe, Network, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LogEntry } from "../../types";
import { getFlagEmoji } from "../../../../utils/getFlagEmoji";
import { formatCountryName } from "../../../../utils/formatCountryName";
import {
  CONFIDENCE_INTENT,
  CONFIDENCE_LABEL_META,
  fetchPublicIpGeo,
  isPublicIpLiteral,
  type ApiGeoIpResponse,
} from "../../../../utils/geoFlags";
import { parseLogClientGeo, parseLogDestGeo, type ParsedDestGeo } from "../../utils/destGeo";

export interface NetworkDetailsSectionProps {
  selectedLog: LogEntry;
  detailedLog: LogEntry | null;
  loading: boolean;
}

const GeoDetailsCard: React.FC<{
  geo: ParsedDestGeo;
  isAnycastOnly: boolean;
  locationTitle?: string;
}> = ({ geo, isAnycastOnly, locationTitle }) => {
  const { t } = useTranslation();
  const coordsText =
    geo.latitude !== undefined && geo.longitude !== undefined
      ? `${geo.latitude.toFixed(4)}, ${geo.longitude.toFixed(4)}`
      : undefined;

  return (
    <div className="bg-gray-50 p-3 rounded-lg mt-1 space-y-2.5">
      {/* Location */}
      {(locationTitle || isAnycastOnly || geo.timezone || geo.continentCode || coordsText) && (
        <div className="flex items-start gap-2.5">
          {isAnycastOnly ? (
            <Globe size={16} className="text-sky-600 mt-0.5 shrink-0" />
          ) : (
            <MapPin size={16} className="text-cyan-600 mt-0.5 shrink-0" />
          )}
          <div className="min-w-0 flex-1">
            {locationTitle && (
              <div className="font-bold text-sm text-gray-800">{locationTitle}</div>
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
                  {coordsText && <span className="font-mono opacity-80">{coordsText}</span>}
                </div>
              )
            )}
          </div>
        </div>
      )}

      {/* ASN / ISP */}
      {(geo.isp || geo.org || geo.as || geo.asDomain) && (
        <div className="pt-2 border-t border-gray-200/70 flex items-start gap-2.5">
          <Network size={15} className="text-gray-500 mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1 text-xs">
            {(geo.isp || geo.org) && (
              <div className="font-medium text-gray-800">{geo.isp || geo.org}</div>
            )}
            <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-gray-500">
              {geo.as && <span className="font-mono text-[11px]">{geo.as}</span>}
              {geo.asDomain && (
                <Tag minimal className="font-mono text-[10px]">
                  {geo.asDomain}
                </Tag>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Proxy / Network Intelligence Flags */}
      {geo.flags.length > 0 && (
        <div className="pt-2 border-t border-gray-200/70 flex items-start gap-2.5">
          <ShieldAlert size={15} className="text-gray-500 mt-1 shrink-0" />
          <div className="flex flex-wrap gap-1.5">
            {geo.flags.map((f) => (
              <Tag key={f.key} minimal round intent={f.intent} className="text-[11px]">
                {t(f.labelKey, f.defaultLabel)}
              </Tag>
            ))}
          </div>
        </div>
      )}
    </div>
  );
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
  const [fallbackClientGeo, setFallbackClientGeo] = useState<{ ip: string; data: ApiGeoIpResponse | null } | null>(null);

  useEffect(() => {
    if (effectiveLog.client_geoip || !isPublicIpLiteral(clientIp)) {
      return;
    }
    let cancelled = false;
    fetchPublicIpGeo(clientIp).then((data) => {
      if (!cancelled) setFallbackClientGeo({ ip: clientIp, data });
    });
    return () => {
      cancelled = true;
    };
  }, [clientIp, effectiveLog.client_geoip]);

  const matchedFallbackClientGeo = fallbackClientGeo?.ip === clientIp ? fallbackClientGeo.data : null;
  const clientGeo = parseLogClientGeo(effectiveLog, matchedFallbackClientGeo);

  let clientCountryTitle = "Unknown";
  const effectiveClientCode = clientGeo?.countryCode || clientCountry;
  if (effectiveClientCode) {
    const upper = effectiveClientCode.toUpperCase().trim();
    if (upper === "LAN" || upper === "LOCAL" || upper === "PRIVATE" || upper === "PRIVATE NETWORK") {
      clientCountryTitle = t("setup.privateNetwork", "Private Network");
    } else if (upper === "UN" || upper === "UNKNOWN" || upper === "XX") {
      clientCountryTitle = t("common.unknown", "Unknown");
    } else if (upper === "ANYCAST") {
      clientCountryTitle = t("logs.anycastGlobalEdge", "Anycast / Global Edge");
    } else {
      clientCountryTitle = formatCountryName(upper, i18n.language) || clientGeo?.country || upper;
    }
  }
  const clientAnycastOnly = Boolean(
    clientGeo?.isAnycast && (!clientGeo.countryCode || clientGeo.countryCode === "ANYCAST")
  );
  const clientLocationTitle = clientAnycastOnly
    ? t("logs.anycastGlobalEdge", "Anycast / Global Edge")
    : [clientGeo?.city, clientGeo?.region, clientCountryTitle !== "Unknown" ? clientCountryTitle : undefined]
        .filter(Boolean)
        .join(", ") || undefined;
  const hasRichClientDetails = Boolean(
    clientGeo &&
      (clientGeo.isp || clientGeo.org || clientGeo.as || clientGeo.city || clientGeo.flags.length > 0 || clientAnycastOnly)
  );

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

  return (
    <Section title={t("logs.networkDetails")} icon={<User size={16} />} className="shadow-none! rounded-lg!">
      <SectionCard>
        <div className="space-y-4">
          {/* Client (Source) */}
          <div>
            <div className="text-[10px] uppercase font-bold opacity-50 mb-1">
              {t("logs.clientSource")}
            </div>
            <div className="flex justify-between items-center gap-2">
              <span className="font-mono">
                {clientIp || (loading ? <Spinner size={12} /> : "-")}
              </span>
              <div className="flex items-center gap-1.5">
                {clientGeo?.confidence && !clientAnycastOnly && (
                  <Tag minimal round intent={CONFIDENCE_INTENT[clientGeo.confidence]} className="text-[10px]">
                    {t(CONFIDENCE_LABEL_META[clientGeo.confidence].key, CONFIDENCE_LABEL_META[clientGeo.confidence].defaultLabel)}
                  </Tag>
                )}
                {(effectiveClientCode || loading) && (
                  <Tag minimal title={clientCountryTitle}>
                    {effectiveClientCode ? getFlagEmoji(effectiveClientCode) : "-"}
                  </Tag>
                )}
              </div>
            </div>
            {hasRichClientDetails && clientGeo && (
              <GeoDetailsCard
                geo={clientGeo}
                isAnycastOnly={clientAnycastOnly}
                locationTitle={clientLocationTitle}
              />
            )}
          </div>

          {/* Destination */}
          <div>
            <div className="flex justify-between items-center mb-1">
              <div className="text-[10px] uppercase font-bold opacity-50">
                {t("logs.destination")}
              </div>
              <div className="flex items-center gap-1.5">
                {dest?.confidence && !isAnycastOnly && (
                  <Tag minimal round intent={CONFIDENCE_INTENT[dest.confidence]} className="text-[10px]">
                    {t(CONFIDENCE_LABEL_META[dest.confidence].key, CONFIDENCE_LABEL_META[dest.confidence].defaultLabel)}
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
              <GeoDetailsCard
                geo={dest}
                isAnycastOnly={isAnycastOnly}
                locationTitle={locationTitle}
              />
            ) : (
              <div className="text-xs opacity-50 py-1">-</div>
            )}
          </div>
        </div>
      </SectionCard>
    </Section>
  );
};
