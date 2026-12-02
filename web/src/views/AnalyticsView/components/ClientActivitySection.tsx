import React, { useEffect, useRef, useState } from "react";
import { Section, HTMLTable, Tag } from "@blueprintjs/core";
import { Globe, Lock } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getFlagEmoji } from "../../../utils/getFlagEmoji";
import { formatCountryName } from "../../../utils/formatCountryName";
import {
  extractGeoFlags,
  fetchPublicIpGeo,
  isPublicIpLiteral,
  type ApiGeoIpResponse,
} from "../../../utils/geoFlags";
import type { AnalyticsData } from "../types";

export interface ClientActivitySectionProps {
  clients?: AnalyticsData["clients"];
}

type ClientItem = AnalyticsData["clients"][number];

const ClientActivitySectionImpl: React.FC<ClientActivitySectionProps> = ({ clients }) => {
  const { t, i18n } = useTranslation();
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

    missing.forEach((ip) => attemptedIpsRef.current.add(ip));
    let cancelled = false;
    Promise.all(
      missing.map(async (ip) => {
        const res = await fetchPublicIpGeo(ip);
        return [ip, res] as const;
      })
    ).then((entries) => {
      if (cancelled) return;
      const updates: Record<string, ApiGeoIpResponse> = {};
      for (const [ip, res] of entries) {
        if (res) updates[ip] = res;
      }
      if (Object.keys(updates).length > 0) {
        setFallbackGeoMap((prev) => ({ ...prev, ...updates }));
      }
    });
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

    const city = c.city || fb?.city;
    const region = c.region || fb?.region;
    const locationParts = isLan || isAnycast
      ? [countryName]
      : [city, region !== city ? region : undefined, countryName].filter(Boolean);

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
          <span className="text-xs font-medium text-gray-800">{locationParts.join(", ")}</span>
        </div>
        {(isp || asnCode || asDomain || flags.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-gray-500">
            {isp && <span className="truncate max-w-52" title={c.as || isp}>{isp}</span>}
            {asnCode && <span className="font-mono text-[10px] opacity-80">{asnCode}</span>}
            {asDomain && (
              <Tag minimal className="font-mono text-[10px]">
                {asDomain}
              </Tag>
            )}
            {flags.map((f) => (
              <Tag key={f.key} minimal round intent={f.intent} className="text-[10px]">
                {t(f.labelKey, f.defaultLabel)}
              </Tag>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <Section title={t("analytics.clientActivity")} icon={<Globe size={16} />}>
      <HTMLTable striped className="w-full mt-2">
        <thead>
          <tr>
            <th className="text-xs uppercase opacity-60">{t("analytics.ipAddress")}</th>
            <th className="text-xs uppercase opacity-60">{t("analytics.location")}</th>
            <th className="text-xs uppercase opacity-60 text-right">{t("analytics.queries")}</th>
          </tr>
        </thead>
        <tbody>
          {clients?.map((c, i) => (
            <tr key={i}>
              <td className="font-mono text-xs align-top">
                {c.client_ip === "[Encrypted]" ? (
                  <span className="inline-flex items-center gap-1.5 text-gray-400 italic">
                    <Lock size={12} className="text-amber-500 shrink-0" />
                    <span>{t("logs.encryptedRecord", "[Encrypted Record]")}</span>
                  </span>
                ) : c.client_ip === "[Decryption Failed]" ? (
                  <span className="inline-flex items-center gap-1.5 text-red-400 italic">
                    <Lock size={12} className="text-red-500 shrink-0" />
                    <span>{t("logs.decryptionFailed", "[Decryption Failed]")}</span>
                  </span>
                ) : (
                  c.client_ip || "-"
                )}
              </td>
              <td className="align-top">{renderClientGeo(c)}</td>
              <td className="text-right font-bold align-top">{c.count}</td>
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
    </Section>
  );
};

export const ClientActivitySection = React.memo(ClientActivitySectionImpl);
