import React, { useEffect, useState } from "react";
import { Card, Elevation, H5, FormGroup, InputGroup, HTMLSelect, Button, Intent, Tag, Callout } from "@blueprintjs/core";
import { Zap, Activity } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TestResponse } from "../types";
import { GeoDetailsPanel } from "../../../components/GeoDetailsPanel";
import { fetchPublicIpGeo, isPublicIpLiteral, type ApiGeoIpResponse } from "../../../utils/geoFlags";
import { parseLogClientGeo, resolveGeoDisplay } from "../../LogsView/utils/destGeo";

export interface DnsTestCardProps {
  testInput: { domain: string; type: string };
  setTestInput: (input: { domain: string; type: string }) => void;
  handleDnsTest: () => void;
  testing: boolean;
  testResult: TestResponse | null;
}

export const DnsTestCard: React.FC<DnsTestCardProps> = ({ testInput, setTestInput, handleDnsTest, testing, testResult }) => {
  const { t, i18n } = useTranslation();

  const clientIp = testResult?.client_ip;
  const [fallbackGeo, setFallbackGeo] = useState<{ ip: string; data: ApiGeoIpResponse | null } | null>(null);

  // Server did not return local geoip (e.g. local DB not ready) -> fall back to the public lookup, same as Log Details.
  useEffect(() => {
    if (!clientIp || testResult?.client_geoip || !isPublicIpLiteral(clientIp)) return;
    let cancelled = false;
    fetchPublicIpGeo(clientIp).then((data) => {
      if (!cancelled) setFallbackGeo({ ip: clientIp, data });
    });
    return () => {
      cancelled = true;
    };
  }, [clientIp, testResult?.client_geoip]);

  const matchedFallback = fallbackGeo && fallbackGeo.ip === clientIp ? fallbackGeo.data : null;
  const clientGeo = testResult ? parseLogClientGeo(testResult, matchedFallback) : null;
  const clientDisplay = resolveGeoDisplay({
    geo: clientGeo,
    fallbackCountryCode: testResult?.geo_country,
    locale: i18n.language,
    t,
  });

  return (
    <Card elevation={Elevation.TWO} className="border-t-2 border-blue-500">
      <H5 className="section-title flex items-center gap-2 mb-6!">
        <Zap size={20} className="text-yellow-500 fill-yellow-500" /> {t("settings.testToolTitle")}
      </H5>

      <div className="flex flex-col space-y-6">
        <FormGroup label={t("settings.testDomain")} className="mb-0">
          <InputGroup
            fill
            large
            placeholder={t("settings.domainPlaceholder")}
            value={testInput.domain}
            onChange={(e) => setTestInput({ ...testInput, domain: e.target.value })}
            onKeyDown={(e) => e.key === "Enter" && handleDnsTest()}
          />
        </FormGroup>
        <div className="flex justify-end gap-3 sm:gap-4 items-end">
          <FormGroup label={t("settings.recordType")} className="flex-1 sm:flex-none sm:w-32 mb-0">
            <HTMLSelect
              fill
              large
              value={testInput.type}
              onChange={(e) => setTestInput({ ...testInput, type: e.target.value })}
            >
              <option value="A">A</option>
              <option value="AAAA">AAAA</option>
              <option value="CNAME">CNAME</option>
              <option value="TXT">TXT</option>
            </HTMLSelect>
          </FormGroup>
          <FormGroup label={"\u00A0"} className="flex-1 sm:flex-none mb-0">
            <Button size="large" fill intent={Intent.PRIMARY} icon="search" text={t("settings.runTest")} onClick={handleDnsTest} loading={testing} />
          </FormGroup>
        </div>

        {testResult && (
          <div className="bg-gray-50 p-3 sm:p-6 rounded-xl border border-gray-100 space-y-4 sm:space-y-6 animate-in fade-in slide-in-from-top-4">
            <div className="flex flex-wrap gap-x-4 gap-y-3 items-center">
              <Tag
                large
                round
                intent={testResult.action === "PASS" ? Intent.SUCCESS : testResult.action === "BLOCK" ? Intent.DANGER : Intent.WARNING}
                className="px-4 font-bold"
              >
                {testResult.action}
              </Tag>
              <div className="flex flex-col min-w-0">
                <span className="text-[10px] uppercase font-bold opacity-40">{t("settings.hitRule")}</span>
                <span className="text-sm font-bold break-words">{testResult.reason || t("settings.defaultAllow")}</span>
              </div>
              <div className="flex flex-col sm:border-l sm:border-gray-200 sm:pl-4">
                <span className="text-[10px] uppercase font-bold opacity-40">{t("settings.parseLatency")}</span>
                <span className="text-sm font-mono font-bold">{testResult.latency ? `${testResult.latency}ms` : "-"}</span>
              </div>
            </div>

            {testResult.timings && Object.keys(testResult.timings).length > 0 && (
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {Object.entries(testResult.timings).map(([stage, ms]) => (
                  <div key={stage} className="flex gap-1 items-baseline">
                    <span className="text-[9px] text-gray-500 uppercase font-mono">{stage}:</span>
                    <span className="text-[10px] font-mono font-bold">{ms}ms</span>
                  </div>
                ))}
              </div>
            )}

            {/* Source IP: full-width so city / ISP / ASN have room, same panel as Log Details */}
            <div className="bg-white p-3 rounded-lg shadow-sm border border-gray-100">
              <GeoDetailsPanel
                geo={clientGeo}
                headerLabel={t("settings.sourceIp")}
                primaryText={testResult.client_ip || "-"}
                copyValue={testResult.client_ip || undefined}
                flagCode={clientDisplay.flagCode}
                countryTitle={clientDisplay.countryTitle}
                isAnycastOnly={clientDisplay.isAnycastOnly}
                locationTitle={clientDisplay.locationTitle}
              />
            </div>

            <div className="space-y-3">
              <div className="text-[10px] uppercase font-bold opacity-40 flex items-center gap-1">
                <Activity size={10} /> {t("settings.answerSection")}
              </div>
              <div className="font-mono text-sm leading-relaxed bg-white p-2 sm:p-4 rounded-xl border border-gray-100 shadow-inner">
                {testResult.answers && testResult.answers.length > 0 ? (
                  testResult.answers.map((a: any, i: number) => (
                    <div
                      key={i}
                      className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-4 py-2 sm:py-1 border-b border-gray-100 last:border-0 hover:bg-blue-50/50 transition-colors px-2"
                    >
                      <span className="sm:w-16 shrink-0 font-bold text-blue-500">{a.type}</span>
                      <span className="flex-1 min-w-0 break-all">{a.data}</span>
                      <span className="shrink-0 self-start sm:self-auto text-[11px] font-semibold text-gray-600 bg-gray-200/70 rounded px-1.5 py-0.5 whitespace-nowrap">
                        TTL: {a.ttl}s
                      </span>
                    </div>
                  ))
                ) : (
                  <div className="p-4 opacity-40 italic text-center">{t("settings.noRecordsReturned")}</div>
                )}
              </div>
            </div>

            {testResult.diagnostics && (
              <Callout
                minimal
                intent={testResult.action === "FAIL" ? Intent.DANGER : Intent.NONE}
                className="text-xs font-mono"
              >
                <div className="flex flex-col gap-2">
                  <div className="flex justify-between items-center">
                    <span className="font-bold uppercase tracking-wider">{t("settings.diagnostics")}</span>
                    <span className="font-bold">
                      {testResult.action === "FAIL"
                        ? (testResult.diagnostics.status > 0
                            ? `HTTP ${testResult.diagnostics.status}${testResult.diagnostics.status_text ? ` (${testResult.diagnostics.status_text})` : ""}`
                            : "Network / Connection Error")
                        : (testResult.diagnostics.method === "POST" || testResult.diagnostics.method === "GET"
                            ? `HTTP ${testResult.diagnostics.status}${testResult.diagnostics.status_text ? ` (${testResult.diagnostics.status_text})` : ""}`
                            : "Connected (OK)")}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 text-xs opacity-80">
                    <span className="px-1.5 py-0.5 bg-gray-200 rounded text-[10px] font-bold">
                      {testResult.diagnostics.method}
                    </span>
                    <span className="break-all">{testResult.diagnostics.upstream_url}</span>
                  </div>

                  {testResult.diagnostics.cf_ray && (
                    <div className="text-[11px] opacity-75">
                      CF-Ray: <span className="font-bold">{testResult.diagnostics.cf_ray}</span>
                    </div>
                  )}

                  {testResult.diagnostics.error_detail && testResult.action === "FAIL" && (
                    <div className="p-2 bg-red-50 rounded border border-red-200 text-red-700 break-words">
                      <div className="font-bold mb-0.5">{t("settings.errorDetail")}:</div>
                      <div>{testResult.diagnostics.error_detail}</div>
                    </div>
                  )}

                  {testResult.diagnostics.response_body && (
                    <div className="p-2 bg-gray-100 rounded border border-gray-200 text-gray-700 break-words text-[11px]">
                      <div className="font-bold mb-0.5 opacity-60">{t("settings.upstreamResponse")}:</div>
                      <div className="line-clamp-3">{testResult.diagnostics.response_body}</div>
                    </div>
                  )}
                </div>
              </Callout>
            )}
          </div>
        )}
      </div>
    </Card>
  );
};
