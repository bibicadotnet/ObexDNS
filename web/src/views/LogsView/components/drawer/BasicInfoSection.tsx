import React from "react";
import { Section, SectionCard, Tag, Intent, Spinner } from "@blueprintjs/core";
import { Activity } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../../../utils/date";
import type { LogEntry } from "../../types";
import { DetailItem } from "./DetailItem";
import { DomainIcon } from "../DomainIcon";

export interface BasicInfoSectionProps {
  selectedLog: LogEntry;
  detailedLog: LogEntry | null;
  loading: boolean;
}

export const BasicInfoSection: React.FC<BasicInfoSectionProps> = ({
  selectedLog,
  detailedLog,
  loading,
}) => {
  const { t } = useTranslation();

  return (
    <Section title={t("logs.basicInfo")} icon={<Activity size={16} />} className="shadow-none! rounded-lg!">
      <SectionCard>
        <div className="space-y-3">
          <DetailItem
            label={t("logs.detailDomain")}
            value={
              <div className="flex items-center gap-2 justify-end font-bold">
                <DomainIcon domain={selectedLog.domain} />
                <span>{selectedLog.domain}</span>
              </div>
            }
            bold
          />
          <DetailItem label={t("logs.detailType")} value={selectedLog.record_type} />
          <DetailItem
            label={t("logs.detailLatency")}
            value={selectedLog.latency ? `${selectedLog.latency} ms` : "-"}
          />
          <DetailItem
            label={t("logs.detailAccessPoint")}
            value={
              (() => {
                const apName = detailedLog?.access_point_name || selectedLog.access_point_name;
                const apId = detailedLog?.access_point_id || selectedLog.access_point_id;

                if (apName) {
                  return apId && apId !== apName ? (
                    <span title={apId} className="cursor-help">
                      {apName}
                    </span>
                  ) : (
                    apName
                  );
                }
                if (apId) {
                  return <span className="font-mono text-xs">{apId}</span>;
                }
                if (loading) {
                  return <Spinner size={12} />;
                }
                return "-";
              })()
            }
          />
          <DetailItem
            label={t("logs.detailProfile")}
            value={
              detailedLog?.profile_name || detailedLog?.client_ip || selectedLog.client_ip || (loading ? <Spinner size={12} /> : "-")
            }
          />
          <DetailItem
            label={t("logs.detailTime")}
            value={formatDateTime(new Date(selectedLog.timestamp * 1000))}
          />
          <DetailItem
            label={t("logs.detailStatus")}
            value={
              <Tag
                minimal
                intent={
                  selectedLog.action === "PASS"
                    ? Intent.SUCCESS
                    : selectedLog.action === "BLOCK"
                    ? Intent.DANGER
                    : selectedLog.action === "FAIL"
                    ? Intent.NONE
                    : Intent.WARNING
                }
              >
                {selectedLog.action}
              </Tag>
            }
          />
          <DetailItem
            label={t("logs.detailUpstream")}
            value={detailedLog?.upstream || selectedLog.upstream || (loading ? <Spinner size={12} /> : "-")}
          />
          <DetailItem
            label={t("logs.detailReason")}
            value={selectedLog.reason || t("logs.detailNoReason")}
            italic
          />
          <DetailItem
            label={t("logs.detailECS")}
            value={detailedLog?.ecs || selectedLog.ecs || (loading ? <Spinner size={12} /> : "-")}
            italic
          />
        </div>
      </SectionCard>
    </Section>
  );
};
