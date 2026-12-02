import React, { useState } from "react";
import { Section, SectionCard, Spinner, PopoverNext, Tag, Tooltip } from "@blueprintjs/core";
import { Activity, ShieldCheck, Server, RotateCw, User, Copy, Check, Terminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import clsx from "clsx";
import type { ClientInfo } from "../types";
import type { ServerInfo } from "../../../services";
import { useDeploymentMode } from "../../../hooks/useDeploymentMode";
import { getFlagEmoji } from "../../../utils/getFlagEmoji";
import { formatCountryName } from "../../../utils/formatCountryName";
import { isDummyOrPlaceholderDomain } from "../../../services";
import { GeoDetailsPanel } from "../../../components/GeoDetailsPanel";
import {
  parseGeoFromApiResponse,
  parseGeoFromClientInfo,
  resolveGeoDisplay,
} from "../../LogsView/utils/destGeo";

export interface VerifyConnectionCardProps {
  isVerifying: boolean;
  verifyResult: { success: boolean; profileMatch: boolean; method?: "probe" | "ip"; transport?: "doh" | "dot" | "udp" } | null;
  handleVerify: () => void;
  isMobile: boolean;
  clientInfo: ClientInfo | null;
  traceInfo?: { colo: string; raw: string } | null;
  serverInfo: ServerInfo | null;
  loadingServerInfo?: boolean;
  onCopy?: (text: string) => void;
}

function parseConfiguredServerLocation(raw: string): { label: string; countryCode?: string } {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    const tail = parts[parts.length - 1];
    if (/^[a-zA-Z]{2}$/.test(tail)) {
      return {
        label: parts.slice(0, -1).join(", "),
        countryCode: tail.toUpperCase(),
      };
    }
  }
  return { label: raw.trim() };
}

export const VerifyConnectionCard: React.FC<VerifyConnectionCardProps> = ({
  isVerifying,
  verifyResult,
  handleVerify,
  isMobile: _isMobile,
  clientInfo,
  traceInfo,
  serverInfo,
  loadingServerInfo = false,
  onCopy,
}) => {
  const { t, i18n } = useTranslation();
  const { isServerfull } = useDeploymentMode();
  const [activeTab, setActiveTab] = useState<"user" | "server">("user");
  const [isTraceOpen, setIsTraceOpen] = useState(false);
  const [copiedConfigured, setCopiedConfigured] = useState(false);

  const userGeo = parseGeoFromClientInfo(clientInfo);
  const userDisplay = resolveGeoDisplay({
    geo: userGeo,
    fallbackCountryCode: clientInfo?.countryCode,
    locale: i18n.language,
    t,
  });

  const validDotDomain =
    clientInfo?.dotDomain && !isDummyOrPlaceholderDomain(clientInfo.dotDomain)
      ? clientInfo.dotDomain
      : undefined;

  const configuredLocation = clientInfo?.serverLocation?.trim();
  const parsedConfigured = configuredLocation ? parseConfiguredServerLocation(configuredLocation) : null;
  const configuredCountryTitle = parsedConfigured?.countryCode
    ? formatCountryName(parsedConfigured.countryCode, i18n.language) || parsedConfigured.countryCode
    : undefined;

  const serverGeo = parseGeoFromApiResponse(serverInfo);
  const serverDisplay = resolveGeoDisplay({
    geo: serverGeo,
    fallbackCountryCode: serverInfo?.country_code,
    locale: i18n.language,
    t,
  });

  const resolvedDomain = validDotDomain || serverInfo?.domain || undefined;
  const serverIp = serverInfo?.ip && serverInfo.ip !== "server" ? serverInfo.ip : undefined;
  const serverPrimary = serverIp || resolvedDomain || (!isServerfull && traceInfo?.colo ? `Colo: ${traceInfo.colo}` : "-");
  const serverSecondaryParts = [
    serverIp && resolvedDomain && resolvedDomain !== serverIp ? resolvedDomain : undefined,
    !isServerfull && traceInfo?.colo ? `Colo: ${traceInfo.colo}` : undefined,
  ].filter(Boolean);
  const serverSecondary = serverSecondaryParts.length > 0 ? serverSecondaryParts.join(" · ") : undefined;
  const serverCopyValue = serverIp || resolvedDomain || (!isServerfull && traceInfo?.colo ? traceInfo.colo : undefined);

  const traceButtonNode =
    !isServerfull && traceInfo?.raw ? (
      <PopoverNext
        isOpen={isTraceOpen}
        onInteraction={setIsTraceOpen}
        placement="bottom-end"
        portalClassName="z-20000"
        content={
          <div className="p-3 select-text w-72 sm:w-80 max-w-[85vw] space-y-2">
            <div className="text-[11px] font-mono font-bold text-gray-500 tracking-wide border-b border-gray-100 pb-1.5">
              /cdn-cgi/trace
            </div>
            <pre className="m-0 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all overflow-x-hidden max-h-64 overflow-y-auto text-gray-800">
              {traceInfo.raw}
            </pre>
          </div>
        }
      >
        <button
          type="button"
          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-mono rounded-md border border-gray-200 bg-white hover:bg-gray-50 text-gray-600 cursor-pointer shrink-0"
        >
          <Terminal size={12} />
          <span>{t("setup.viewTrace", "Trace")}</span>
        </button>
      </PopoverNext>
    ) : undefined;

  const handleCopyConfiguredLocation = () => {
    if (!configuredLocation) return;
    navigator.clipboard.writeText(configuredLocation);
    setCopiedConfigured(true);
    onCopy?.(configuredLocation);
    setTimeout(() => setCopiedConfigured(false), 1500);
  };

  return (
    <Section title={t("setup.verifyConnection")} icon={<Activity size={16} />}>
      <SectionCard>
        <div className="flex flex-col space-y-4 sm:space-y-5">
          {/* Status Banner */}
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
            <div className="space-y-3">
              {/* Full-width 2 Tabs: User / Server */}
              <div
                role="tablist"
                aria-label={t("setup.verifyConnection")}
                className="grid grid-cols-2 gap-1.5 p-1 bg-gray-100 rounded-xl w-full"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "user"}
                  onClick={() => setActiveTab("user")}
                  className={clsx(
                    "min-h-[38px] px-3 py-1.5 rounded-lg text-sm font-medium flex items-center justify-center gap-2 transition-all cursor-pointer",
                    activeTab === "user"
                      ? "bg-white text-blue-600 shadow-xs"
                      : "text-gray-600 hover:text-gray-900"
                  )}
                >
                  <User size={15} className="shrink-0" />
                  <span className="truncate">{t("setup.verifyTabUser", "Your Connection")}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "server"}
                  onClick={() => setActiveTab("server")}
                  className={clsx(
                    "min-h-[38px] px-3 py-1.5 rounded-lg text-sm font-medium flex items-center justify-center gap-2 transition-all cursor-pointer",
                    activeTab === "server"
                      ? "bg-white text-purple-600 shadow-xs"
                      : "text-gray-600 hover:text-gray-900"
                  )}
                >
                  <Server size={15} className="shrink-0" />
                  <span className="truncate">{t("setup.verifyTabServer", "DNS Server")}</span>
                </button>
              </div>

              {/* Single-column Detail Panel */}
              <div role="tabpanel" className="bg-white p-4 rounded-xl border border-gray-100 shadow-xs min-w-0">
                {activeTab === "user" ? (
                  <GeoDetailsPanel
                    geo={userGeo}
                    headerLabel={t("setup.ipAddress", "IP Address")}
                    primaryText={clientInfo.ip}
                    copyValue={clientInfo.ip}
                    onCopy={onCopy}
                    flagCode={userDisplay.flagCode}
                    countryTitle={userDisplay.countryTitle}
                    isAnycastOnly={userDisplay.isAnycastOnly}
                    locationTitle={userDisplay.locationTitle}
                  />
                ) : parsedConfigured ? (
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="text-[10px] uppercase font-bold opacity-50 mb-0.5">
                          {t("setup.serverLocation", "Server Location")}
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-sm text-gray-900 select-text break-words">
                            {parsedConfigured.label}
                          </span>
                          <Tooltip content={t("common.copy", "Copy")} placement="top">
                            <button
                              type="button"
                              onClick={handleCopyConfiguredLocation}
                              aria-label={t("common.copy", "Copy")}
                              className="inline-flex items-center justify-center p-1 rounded hover:bg-gray-200/70 text-gray-500 hover:text-blue-600 transition-colors cursor-pointer shrink-0"
                            >
                              {copiedConfigured ? <Check size={13} className="text-green-600" /> : <Copy size={13} />}
                            </button>
                          </Tooltip>
                        </div>
                      </div>
                      {parsedConfigured.countryCode && (
                        <Tag minimal title={configuredCountryTitle}>
                          {getFlagEmoji(parsedConfigured.countryCode)}
                        </Tag>
                      )}
                    </div>
                  </div>
                ) : (
                  <GeoDetailsPanel
                    geo={serverGeo}
                    loading={loadingServerInfo && !serverGeo}
                    headerLabel={isServerfull ? t("setup.serverHost", "Server Endpoint") : t("setup.edgeServer")}
                    primaryText={serverPrimary}
                    secondaryHeaderText={serverSecondary}
                    copyValue={serverCopyValue}
                    onCopy={onCopy}
                    flagCode={serverDisplay.flagCode}
                    countryTitle={serverDisplay.countryTitle}
                    isAnycastOnly={serverDisplay.isAnycastOnly}
                    locationTitle={serverDisplay.locationTitle}
                    headerExtra={traceButtonNode}
                    emptyText={loadingServerInfo ? undefined : "-"}
                  />
                )}
              </div>
            </div>
          )}
        </div>
      </SectionCard>
    </Section>
  );
};
