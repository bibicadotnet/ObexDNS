import React from "react";
import { Card, Elevation, H5, FormGroup, InputGroup, HTMLSelect, Button, Intent, Tag, Callout } from "@blueprintjs/core";
import { Zap, MapPin, Activity } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TestResponse } from "../types";
import { getFlagEmoji } from "../../../utils/getFlagEmoji";
import { parseLogDestGeo, resolveGeoDisplay } from "../../LogsView/utils/destGeo";

export interface DnsTestCardProps {
  testInput: { domain: string; type: string };
  setTestInput: (input: { domain: string; type: string }) => void;
  handleDnsTest: () => void;
  testing: boolean;
  testResult: TestResponse | null;
}

export const DnsTestCard: React.FC<DnsTestCardProps> = ({ testInput, setTestInput, handleDnsTest, testing, testResult }) => {
  const { t, i18n } = useTranslation();

  // Lets long names wrap after a dot instead of mid-label on narrow screens.
  const renderData = (data: string) =>
    data.split(".").map((part, i, arr) => (
      <React.Fragment key={i}>
        {part}
        {i < arr.length - 1 && (
          <>
            .<wbr />
          </>
        )}
      </React.Fragment>
    ));

  // Compact one-liner for quick "where does this IP live": flag + "AS45899 VNPT Corp".
  const renderAnswerGeo = (geo?: Record<string, any>) => {
    if (!geo) return null;
    const parsed = parseLogDestGeo({
      dest_geoip: JSON.stringify(geo),
      dest_country_code: geo.country_code,
      dest_country: geo.country,
      dest_isp: geo.isp,
    });
    if (!parsed) return null;
    const d = resolveGeoDisplay({ geo: parsed, locale: i18n.language, t });
    const network = parsed.isp || parsed.org;
    const asText = parsed.as
      ? network && !parsed.as.toLowerCase().includes(network.toLowerCase())
        ? `${parsed.as} ${network}`
        : parsed.as
      : network;
    const label = asText || d.countryTitle;
    const tooltip = [d.locationTitle, d.countryTitle].filter((v, i, arr) => v && arr.indexOf(v) === i).join(", ");
    return (
      <span className="flex items-center gap-1.5 min-w-0 text-xs text-gray-700 font-sans" title={tooltip || undefined}>
        {d.flagCode && <span className="shrink-0">{getFlagEmoji(d.isAnycastOnly ? "ANYCAST" : d.flagCode)}</span>}
        <span className="truncate">{label}</span>
      </span>
    );
  };

  // Width (in monospace chars) of the IP column = longest answer IP that gets a geo label, so geo labels line up.
  const ipColumnCh = Math.max(
    0,
    ...(testResult?.answers ?? []).filter((a) => a.geo).map((a) => a.data.length),
  );

  // Size the TTL column to the longest value in the current answer list.
  const ttlColumnCh = Math.max(
    0,
    ...(testResult?.answers ?? []).map((a) => `TTL: ${a.ttl}s`.length),
  );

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

            <div className="inline-flex items-center gap-2 bg-white px-3 py-1.5 rounded-lg shadow-sm border border-gray-100 max-w-full">
              <MapPin size={14} className="text-red-500 shrink-0" />
              <div className="flex flex-col min-w-0">
                <span className="text-[10px] uppercase font-bold opacity-40 leading-none">{t("settings.sourceIp")}</span>
                <span className="text-xs font-mono break-all">
                  {testResult.client_ip} ({testResult.geo_country})
                </span>
              </div>
            </div>

            <div className="space-y-3">
              <div className="text-[10px] uppercase font-bold opacity-40 flex items-center gap-1">
                <Activity size={10} /> {t("settings.answerSection")}
              </div>
              <div
                className="@container font-mono text-sm leading-relaxed bg-white p-2 sm:p-4 rounded-xl border border-gray-100 shadow-inner"
                style={{ "--ip-w": `${ipColumnCh + 1}ch`, "--ttl-w": `${ttlColumnCh}ch` } as React.CSSProperties}
              >
                {testResult.answers && testResult.answers.length > 0 ? (
                  testResult.answers.map((a: any, i: number) => (
                    <div
                      key={i}
                      className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 @md:gap-x-4 @2xl:flex-nowrap py-2 @md:py-1.5 border-b border-gray-100 last:border-0 hover:bg-blue-50/50 transition-colors px-2"
                    >
                      <span className="order-1 @md:w-16 shrink-0 font-bold text-blue-500">{a.type}</span>
                      <span
                        className={`order-3 w-full min-w-0 break-words @md:order-2 @md:w-auto @md:flex-1 ${
                          a.geo ? "@2xl:flex-none @2xl:w-(--ip-w) @2xl:whitespace-nowrap" : ""
                        }`}
                      >
                        {a.geo ? a.data : renderData(a.data)}
                      </span>
                      {a.geo && (
                        <span className="order-4 w-full min-w-0 flex @md:pl-20 @2xl:order-3 @2xl:w-auto @2xl:flex-1 @2xl:pl-0">
                          {renderAnswerGeo(a.geo)}
                        </span>
                      )}
                      <span className="order-2 ml-auto shrink-0 whitespace-nowrap @md:order-3 @md:ml-0 @md:w-(--ttl-w) @2xl:order-4">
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
