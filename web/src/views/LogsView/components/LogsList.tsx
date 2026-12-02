import React from "react";
import { Card, Tag, Intent } from "@blueprintjs/core";
import { clsx } from "clsx";
import { useTranslation } from "react-i18next";
import { Lock } from "lucide-react";
import type {  LogEntry  } from "../types";
import { DomainIcon } from "./DomainIcon";
import { getFlagEmoji } from "../../../utils/getFlagEmoji";
import { formatCountryName } from "../../../utils/formatCountryName";
import { parseLogDestGeo } from "../utils/destGeo";

export interface LogsListProps {
  logs: LogEntry[];
  setSelectedLog: (log: LogEntry) => void;
  setIsDrawerOpen: (open: boolean) => void;
  lastLogElementRef: (node: HTMLDivElement | null) => void;
  prevLatestTimestamp: number | null;
  realtimeRefresh: boolean;
}

export const LogsList: React.FC<LogsListProps> = ({
  logs,
  setSelectedLog,
  setIsDrawerOpen,
  lastLogElementRef,
  prevLatestTimestamp,
  realtimeRefresh,
}) => {
  const { t, i18n } = useTranslation();

  return (
    <div className="space-y-3 py-4">
      {logs.map((log, idx) => {
        const isNew = realtimeRefresh && prevLatestTimestamp !== null && log.timestamp > prevLatestTimestamp;
        const isEncrypted = (log.encrypt_version ?? 0) > 0 || Boolean(log.kem_key_id || log.encrypted_payload);
        const isEncryptedLocked = isEncrypted && (!log.domain || log.domain === "[Encrypted]");
        const isEncryptedUnlocked = isEncrypted && Boolean(log.domain && log.domain !== "[Encrypted]");
        const dest = parseLogDestGeo(log);
        const destLabel = dest
          ? dest.isAnycast && (!dest.countryCode || dest.countryCode === "ANYCAST")
            ? t("logs.anycastGlobalEdge", "Anycast / Global Edge")
            : formatCountryName(dest.countryCode || "", i18n.language) || dest.country || dest.countryCode
          : undefined;

        return (
          <Card
            key={log.id}
            interactive
            onClick={() => {
              setSelectedLog(log);
              setIsDrawerOpen(true);
            }}
            className={clsx(
              "p-3 rounded-xl border border-gray-200 shadow-sm overflow-hidden",
              { "animate-row-glow": isNew }
            )}
            ref={idx === logs.length - 1 ? lastLogElementRef : null}
          >
          <div className="flex justify-between items-start mb-2">
            <div className="flex items-center gap-2 min-w-0">
              {isEncryptedLocked ? (
                <Lock size={14} className="text-amber-500 shrink-0" />
              ) : (
                <DomainIcon domain={log.domain} />
              )}
              <span className={clsx("font-bold text-sm truncate", { "italic text-gray-400": isEncryptedLocked })}>
                {isEncryptedLocked ? t("logs.encryptedRecord", "[Encrypted Record]") : log.domain}
              </span>
              {isEncryptedUnlocked && (
                <Lock size={12} className="text-emerald-500 shrink-0 opacity-80" />
              )}
            </div>
            <Tag
              minimal
              round
              intent={
                log.action === "PASS"
                  ? Intent.SUCCESS
                  : log.action === "BLOCK"
                  ? Intent.DANGER
                  : log.action === "FAIL"
                  ? Intent.NONE
                  : Intent.WARNING
              }
              className="text-[10px] shrink-0"
            >
              {log.action}
            </Tag>
          </div>
          <div className="flex justify-between items-center">
            <div className="flex gap-2 items-center">
              <span className="text-[10px] font-mono opacity-50">
                {new Date(log.timestamp * 1000).toLocaleTimeString([], { hour12: false })}
              </span>
              <span className="text-[10px] bg-gray-100 px-1 rounded opacity-60">
                {log.record_type}
              </span>
              {log.access_point_name && (
                <span className="text-[10px] opacity-50 truncate max-w-25">
                  {log.access_point_name}
                </span>
              )}
            </div>
            <div className="text-[10px] opacity-40 font-mono italic">
              {log.latency ? `${log.latency}ms` : ""}
            </div>
          </div>
          {dest && (destLabel || dest.isp || dest.flags.length > 0) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-gray-500">
              {destLabel && (
                <span className="inline-flex items-center gap-1">
                  <span>{getFlagEmoji(dest.countryCode || (dest.isAnycast ? "ANYCAST" : undefined))}</span>
                  <span>{destLabel}</span>
                </span>
              )}
              {dest.isp && <span className="truncate max-w-44 opacity-80">· {dest.isp}</span>}
              {dest.flags.slice(0, 3).map((f) => (
                <Tag key={f.key} minimal round intent={f.intent} className="text-[9px] px-1.5 py-0 min-h-0">
                  {t(f.labelKey, f.defaultLabel)}
                </Tag>
              ))}
            </div>
          )}
          {log.reason && (
            <div className="mt-1 text-[11px] text-gray-500 italic truncate" title={log.reason}>
              {log.reason}
            </div>
          )}
          </Card>
        );
      })}
    </div>
  );
};
