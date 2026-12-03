import React, { useEffect, useRef, useState } from "react";
import { Section, HTMLTable, Tag } from "@blueprintjs/core";
import { Globe, Network } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getFlagEmoji } from "../../../utils/getFlagEmoji";
import { formatCountryName } from "../../../utils/formatCountryName";
import {
  extractGeoFlags,
  fetchPublicIpGeo,
  isPublicIpLiteral,
  type ApiGeoIpResponse,
} from "../../../utils/geoFlags";
import { GeoFlagTag } from "../../../components/GeoFlagTag";
import { useContainerWidth } from "../../../hooks/useContainerWidth";
import { joinLocationParts } from "../../LogsView/utils/destGeo";
import type { AnalyticsData } from "../types";

export interface ClientActivitySectionProps {
  clients?: AnalyticsData["clients"];
}

type ClientItem = AnalyticsData["clients"][number];

// Below this container width the table switches to cards (same pattern as the other tables in the app).
const TABLE_MIN_WIDTH = 520;

const ClientActivitySectionImpl: React.FC<ClientActivitySectionProps> = ({ clients }) => {
  const { t, i18n } = useTranslation();
  const [containerRef, containerWidth] = useContainerWidth();
  const showCards = containerWidth > 0 && containerWidth < TABLE_MIN_WIDTH;
  const [fallbackGeoMap, setFallbackGeoMap] = useState<Record<string, ApiGeoIpResponse>>({});
  const attemptedIpsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!clients || clients.length === 0) return;
    const missing = Array.from(
      new Set(
        clients
          .filter((c) => !c.isp && !c.city && !c.as && isPublicIpLiteral(c.client_ip) && !attemptedIpsRef.current.has(c.client_ip))
          .map((c) => c.client_ip)
      )
    ).slice(0, 10);
    if (missing.length === 0) return;

    let cancelled = false;
    (async () => {
      // Probe the first IP: only fan out for the rest when local MMDB answers (/api/geoip returns local: true).
      const firstIp = missing[0];
      attemptedIpsRef.current.add(firstIp);
      const firstRes = await fetchPublicIpGeo(firstIp);
      if (cancelled) return;
      const updates: Record<string, ApiGeoIpResponse> = {};
      if (firstRes) updates[firstIp] = firstRes;

      if (firstRes?.local && missing.length > 1) {
        const rest = missing.slice(1);
        rest.forEach((ip) => attemptedIpsRef.current.add(ip));
        const restEntries = await Promise.all(
          rest.map(async (ip) => [ip, await fetchPublicIpGeo(ip)] as const)
        );
        if (cancelled) return;
        for (const [ip, res] of restEntries) {
          if (res) updates[ip] = res;
        }
      }

      if (Object.keys(updates).length > 0) {
        setFallbackGeoMap((prev) => ({ ...prev, ...updates }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clients]);

  const renderClientGeo = (c: ClientItem) => {
    const fb = fallbackGeoMap[c.client_ip];
    const rawCode = (c.geo_country || fb?.country_code || (c.anycast || fb?.anycast ? "ANYCAST" : "")).toUpperCase().trim();
    const isLan = rawCode === "LAN" || rawCode === "LOCAL" || rawCode === "PRIVATE" || rawCode === "PRIVATE NETWORK";
    const isUnknown = !rawCode || rawCode === "UN" || rawCode === "UNKNOWN" || rawCode === "XX";
    const isAnycast = Boolean(c.anycast || fb?.anycast || rawCode === "ANYCAST");

    const countryName = isLan
      ? t("setup.privateNetwork", "Private Network")
      : isAnycast
        ? t("logs.anycastGlobalEdge", "Anycast / Global Edge")
        : isUnknown
          ? t("common.unknown", "Unknown")
          : formatCountryName(rawCode, i18n.language) || c.country || fb?.country || rawCode;

    const subLocation = joinLocationParts([c.city || fb?.city, c.region || fb?.region]);
    const locationText = isLan || isAnycast || isUnknown
      ? countryName
      : subLocation || countryName;

    const isp = c.isp || fb?.connection?.org;
    const asDomain = c.as_domain || fb?.as_domain || fb?.connection?.domain;
    const asnCode = c.as?.match(/^AS\d+/i)?.[0] || fb?.connection?.asn?.match(/^AS\d+/i)?.[0];
    const flags = extractGeoFlags({ anycast: isAnycast, proxy: c.proxy || fb?.proxy });

    return (
      <div className="space-y-1 min-w-0">
        <div className="flex items-center gap-1.5 flex-wrap">
          <Tag minimal title={countryName}>
            {getFlagEmoji(rawCode)}
          </Tag>
          <span className="text-xs font-medium text-gray-800">{locationText}</span>
        </div>
        {(isp || asnCode || asDomain || flags.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-gray-500">
            {(isp || asnCode) && (
              <span className="inline-flex items-center gap-1 min-w-0" title={c.as || isp}>
                <Network size={11} className="shrink-0 opacity-70" />
                {isp && <span className="truncate max-w-48">{isp}</span>}
                {asnCode && <span className="font-mono text-[10px] opacity-80">{asnCode}</span>}
              </span>
            )}
            {asDomain && (
              <Tag minimal className="font-mono text-[10px]">
                {asDomain}
              </Tag>
            )}
            {flags.map((f) => (
              <GeoFlagTag key={f.key} flag={f} compact />
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <Section title={t("analytics.clientActivity")} icon={<Globe size={16} />}>
      <div ref={containerRef} className="w-full min-w-0">
      {showCards ? (
        <div className="flex flex-col gap-3 mt-2">
          {clients?.map((c, i) => (
            <div key={i} className="p-3 rounded-xl border border-gray-200 bg-white shadow-xs space-y-2">
              <div className="flex items-start justify-between gap-2">
                <span className="font-mono text-xs break-all">{c.client_ip || "-"}</span>
                <Tag minimal className="font-bold shrink-0">{Number(c.count).toLocaleString()}</Tag>
              </div>
              <div className="pt-2 border-t border-gray-100">{renderClientGeo(c)}</div>
            </div>
          ))}
          {(!clients || clients.length === 0) && (
            <div className="text-center py-8 opacity-50">{t("analytics.noData")}</div>
          )}
        </div>
      ) : (
        <HTMLTable striped className="w-full mt-2">
          <thead>
            <tr>
              <th className="text-xs uppercase opacity-60">{t("analytics.ipAddress")}</th>
              <th className="text-xs uppercase opacity-60">{t("analytics.location")}</th>
              <th className="text-xs uppercase opacity-60"><span className="flex justify-end">{t("analytics.queries")}</span></th>
            </tr>
          </thead>
          <tbody>
            {clients?.map((c, i) => (
              <tr key={i}>
                <td className="font-mono text-xs align-top">
                  {c.client_ip || "-"}
                </td>
                <td className="align-top">{renderClientGeo(c)}</td>
                <td className="align-top">
                      <span className="flex justify-end">
                        <Tag minimal className="font-bold">{Number(c.count).toLocaleString()}</Tag>
                      </span>
                    </td>
              </tr>
            ))}
            {(!clients || clients.length === 0) && (
              <tr>
                <td colSpan={3} className="text-center py-8 opacity-50">
                  {t("analytics.noData")}
                </td>
              </tr>
            )}
          </tbody>
        </HTMLTable>
      )}
      </div>
    </Section>
  );
};

export const ClientActivitySection = React.memo(ClientActivitySectionImpl);
