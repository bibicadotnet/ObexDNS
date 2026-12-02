import React, { useState } from "react";
import { Section, SectionCard, Spinner, PopoverNext, Tag, Tooltip } from "@blueprintjs/core";
import { Activity, ShieldCheck, Server, Globe, MapPin, Eye, EyeOff, RotateCw, Network, Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import clsx from "clsx";
import type { ClientInfo } from "../types";
import { useDeploymentMode } from "../../../hooks/useDeploymentMode";
import { getFlagEmoji } from "../../../utils/getFlagEmoji";
import { formatCountryName } from "../../../utils/formatCountryName";
import { extractGeoFlags } from "../../../utils/geoFlags";
import { isDummyOrPlaceholderDomain } from "../../../services";
import { GeoFlagTag } from "../../../components/GeoFlagTag";
import { joinLocationParts } from "../../LogsView/utils/destGeo";

export interface VerifyConnectionCardProps {
  isVerifying: boolean;
  verifyResult: { success: boolean; profileMatch: boolean; method?: "probe" | "ip"; transport?: "doh" | "dot" | "udp" } | null;
  handleVerify: () => void;
  isMobile: boolean;
  clientInfo: ClientInfo | null;
  showIp: boolean;
  setShowIp: (show: boolean) => void;
  showLocation: boolean;
  setShowLocation: (show: boolean) => void;
  traceInfo?: { colo: string; raw: string } | null;
  edgeLocation?: string | null;
}

export const VerifyConnectionCard: React.FC<VerifyConnectionCardProps> = ({
  isVerifying,
  verifyResult,
  handleVerify,
  isMobile: _isMobile,
  clientInfo,
  showIp,
  setShowIp,
  showLocation,
  setShowLocation,
  traceInfo,
  edgeLocation,
}) => {
  const { t, i18n } = useTranslation();
  const { isServerfull } = useDeploymentMode();
  const [isTraceOpen, setIsTraceOpen] = useState(false);
  const clientFlags = clientInfo
    ? extractGeoFlags({ anycast: clientInfo.anycast, proxy: clientInfo.proxy })
    : [];
  const clientOrg =
    clientInfo?.asOrganization && clientInfo.asOrganization !== "UNKNOWN"
      ? clientInfo.asOrganization
      : undefined;
  const clientIspLine = clientInfo
    ? [clientInfo.asn > 0 ? `AS${clientInfo.asn}` : "", clientOrg].filter(Boolean).join(" ")
    : "";
  const hasIpHoverDetails = Boolean(clientInfo?.asDomain || clientFlags.length > 0);

  const rawCode = clientInfo?.countryCode?.toUpperCase().trim() || "";
  const isLan = rawCode === "LAN" || rawCode === "LOCAL" || rawCode === "PRIVATE";
  const isUnknownCode = !rawCode || rawCode === "UNKNOWN" || rawCode === "UN" || rawCode === "XX";
  const clientCountryDisplay = isLan
    ? t("setup.privateNetwork", "Private Network")
    : rawCode === "ANYCAST" || clientInfo?.anycast
      ? t("logs.anycastGlobalEdge", "Anycast / Global Edge")
      : !isUnknownCode
        ? formatCountryName(rawCode, i18n.language) || clientInfo?.country || rawCode
        : clientInfo?.country && clientInfo.country !== "UNKNOWN"
          ? clientInfo.country
          : undefined;
  const countryPrimaryText = clientCountryDisplay
    ? `${rawCode || clientInfo?.anycast ? `${getFlagEmoji(rawCode || "ANYCAST")} ` : ""}${clientCountryDisplay}`
    : t("setup.detecting");
  const subLocationParts = clientInfo
    ? joinLocationParts([
        clientInfo.city && clientCountryDisplay && clientInfo.city.toLowerCase() === clientCountryDisplay.toLowerCase()
          ? undefined
          : clientInfo.city,
        clientInfo.region && clientCountryDisplay && clientInfo.region.toLowerCase() === clientCountryDisplay.toLowerCase()
          ? undefined
          : clientInfo.region,
      ])
    : "";
  const locationSecondaryLine =
    subLocationParts ||
    (clientInfo?.timezone && clientInfo.timezone !== "UNKNOWN" ? clientInfo.timezone : "");

  const validDotDomain =
    clientInfo?.dotDomain && !isDummyOrPlaceholderDomain(clientInfo.dotDomain)
      ? clientInfo.dotDomain
      : undefined;

  const edgeServerCardNode = (
    <div className="bg-white p-4 rounded-lg border border-gray-100 shadow-sm flex items-start gap-3 select-none h-full transition-all">
      <Server size={18} className="text-purple-500 mt-1 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="text-[10px] uppercase font-medium text-gray-500">
          {isServerfull ? t("setup.serverLocation", "Server Location") : t("setup.edgeServer")}
        </div>
        <div
          className="font-semibold text-sm text-gray-900 truncate"
          title={isServerfull ? (edgeLocation || "") : (edgeLocation || traceInfo?.colo || "")}
        >
          {isServerfull
            ? (edgeLocation || t("setup.detecting"))
            : (edgeLocation || traceInfo?.colo || t("setup.detecting"))}
        </div>
        {(validDotDomain || (!isServerfull && traceInfo?.colo)) && (
          <div className="text-xs text-gray-500 truncate mt-0.5 font-mono">
            {!isServerfull && traceInfo?.colo ? `Colo: ${traceInfo.colo}` : validDotDomain}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <Section title={t("setup.verifyConnection")} icon={<Activity size={16} />}>
      <SectionCard>
        <div className="flex flex-col space-y-6">
          <div className="flex flex-col sm:flex-row items-center justify-between bg-gray-50 p-4 sm:p-6 rounded-xl border border-gray-100 gap-4 sm:gap-6">
            <div className="flex flex-col sm:flex-row items-center gap-3 sm:gap-4 text-center sm:text-left">
              <div
                className={`p-3 rounded-full ${
                  verifyResult?.success ? "bg-green-100 text-green-600" : verifyResult ? "bg-red-100 text-red-600" : "bg-blue-100 text-blue-600"
                }`}
              >
                {isVerifying ? <Spinner size={24} /> : verifyResult?.success ? <ShieldCheck size={24} /> : <Server size={24} />}
              </div>
              <div>
                <div className="font-semibold text-base text-gray-900">
                  {isVerifying ? t("setup.verifying") : verifyResult?.success ? t("setup.connected") : t("setup.notConnected")}
                </div>
                <div className="text-sm opacity-60">
                  {verifyResult?.success
                    ? verifyResult.profileMatch
                      ? t("setup.profileMatch")
                      : t("setup.profileMismatch")
                    : verifyResult
                      ? t("setup.verifyNotDetected")
                      : t("setup.verifyHint")}
                  {verifyResult?.success && verifyResult.method === "ip" && (
                    <div className="text-xs opacity-70 mt-1">{t("setup.verifyIpFallback")}</div>
                  )}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={handleVerify}
              disabled={isVerifying}
              title={t("setup.refreshStatus", "Refresh Status")}
              className="p-2.5 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 hover:text-blue-600 transition-all cursor-pointer shadow-xs disabled:opacity-50 shrink-0"
            >
              <RotateCw className={`w-5 h-5 ${isVerifying ? "animate-spin text-blue-600" : ""}`} />
            </button>
          </div>

          {clientInfo && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
              {/* Card 1: Egress IP */}
              <div className="bg-white p-4 rounded-lg border border-gray-100 shadow-sm flex items-start gap-3">
                <Globe size={18} className="text-blue-500 mt-1 shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[10px] uppercase font-medium text-gray-500">{t("setup.egressIp")}</div>
                    <button
                      type="button"
                      onClick={() => setShowIp(!showIp)}
                      className="text-gray-400 hover:text-blue-500 transition-colors cursor-pointer"
                    >
                      {showIp ? <Eye size={15} /> : <EyeOff size={15} />}
                    </button>
                  </div>
                  <div className="font-mono font-semibold text-sm text-blue-600 truncate">
                    <span className={clsx("transition-[filter] duration-200 inline-block", !showIp && "filter blur-[6px] select-none")}>
                      {clientInfo.ip}
                    </span>
                  </div>
                  {clientIspLine && (
                    <div className={clsx("mt-0.5 flex items-center gap-1.5 text-xs text-gray-500 transition-[filter] duration-200", !showIp && "filter blur-[6px] select-none")}>
                      <span className="truncate" title={clientIspLine}>{clientIspLine}</span>
                      {hasIpHoverDetails && showIp && (
                        <Tooltip
                          placement="bottom"
                          interactionKind="hover"
                          portalClassName="z-20000"
                          content={
                            <div className="p-1.5 space-y-1.5 max-w-64 text-xs">
                              {clientIspLine && (
                                <div className="flex items-center gap-1.5 font-medium">
                                  <Network size={12} className="shrink-0 opacity-75" />
                                  <span>{clientIspLine}</span>
                                </div>
                              )}
                              {clientInfo.asDomain && (
                                <Tag minimal className="font-mono text-[10px]">
                                  {clientInfo.asDomain}
                                </Tag>
                              )}
                              {clientFlags.length > 0 && (
                                <div className="flex flex-wrap gap-1 pt-0.5">
                                  {clientFlags.map((f) => (
                                    <GeoFlagTag key={f.key} flag={f} compact />
                                  ))}
                                </div>
                              )}
                            </div>
                          }
                        >
                          <span className="inline-flex items-center text-gray-400 hover:text-blue-500 cursor-help shrink-0">
                            <Info size={13} />
                          </span>
                        </Tooltip>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Card 2: Current Location */}
              <div className="bg-white p-4 rounded-lg border border-gray-100 shadow-sm flex items-start gap-3">
                <MapPin size={18} className="text-red-500 mt-1 shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[10px] uppercase font-medium text-gray-500">{t("setup.currentLocation")}</div>
                    <button
                      type="button"
                      onClick={() => setShowLocation(!showLocation)}
                      className="text-gray-400 hover:text-red-500 transition-colors cursor-pointer"
                    >
                      {showLocation ? <Eye size={15} /> : <EyeOff size={15} />}
                    </button>
                  </div>
                  <div className="font-semibold text-sm text-gray-900 truncate">
                    <span className={clsx("transition-[filter] duration-200 inline-block", !showLocation && "filter blur-[6px] select-none")}>
                      {countryPrimaryText}
                    </span>
                  </div>
                  {locationSecondaryLine && (
                    <div
                      className={clsx(
                        "mt-0.5 text-xs text-gray-500 truncate transition-[filter] duration-200",
                        !showLocation && "filter blur-[6px] select-none"
                      )}
                      title={locationSecondaryLine}
                    >
                      {locationSecondaryLine}
                    </div>
                  )}
                </div>
              </div>

              {/* Card 3: Server Location / Edge Server */}
              {!isServerfull ? (
                <PopoverNext
                  isOpen={isTraceOpen}
                  onInteraction={setIsTraceOpen}
                  placement="bottom-end"
                  portalClassName="z-20000"
                  fill={true}
                  targetProps={{ className: "h-full" }}
                  content={
                    <div className="p-3 select-text w-72 sm:w-80 max-w-[85vw] space-y-2">
                      <div className="text-[11px] font-mono font-bold text-gray-500 tracking-wide border-b border-gray-100 pb-1.5">
                        /cdn-cgi/trace
                      </div>
                      <pre className="m-0 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all overflow-x-hidden max-h-64 overflow-y-auto text-gray-800">
                        {traceInfo?.raw || t("setup.noTraceData", "No trace data available")}
                      </pre>
                    </div>
                  }
                >
                  {edgeServerCardNode}
                </PopoverNext>
              ) : (
                edgeServerCardNode
              )}
            </div>
          )}
        </div>
      </SectionCard>
    </Section>
  );
};
