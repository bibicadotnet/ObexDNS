import React, { useState } from "react";
import {
  Button,
  Callout,
  Dialog,
  DialogBody,
  DialogFooter,
  Intent,
  TextArea,
} from "@blueprintjs/core";
import { GitBranch } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ProfileSettings } from "../types";

export interface DomainUpstreamsSectionProps {
  settings: ProfileSettings;
  /** Saves the rules (one per line). Rejects with the server's validation message on failure. */
  onSave: (lines: string[]) => Promise<void>;
}

/** Rule count and number of distinct upstreams, for the summary line (the server does the real validation). */
function summarize(lines: string[]): { rules: number; upstreams: number } {
  let rules = 0;
  const upstreams = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith("[/")) continue;
    const close = line.indexOf("/]", 2);
    if (close === -1) continue;
    rules++;
    const upstream = line.slice(close + 2).trim();
    if (upstream && upstream !== "#") upstreams.add(upstream);
  }
  return { rules, upstreams: upstreams.size };
}

function textToLines(text: string): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const SYNTAX_EXAMPLE = [
  "[/netflix.com/]tls://1.1.1.1",
  "[/a.com/b.com/]https://dns.example/dns-query",
  "[/*.example.com/]tls://dns.example",
  "[/www.example.com/]#",
  "[//]tls://dns.example",
  "# comment",
].join("\n");

export const DomainUpstreamsSection: React.FC<DomainUpstreamsSectionProps> = ({ settings, onSave }) => {
  const { t } = useTranslation();
  const savedLines = settings.domain_upstreams ?? [];
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const summary = summarize(savedLines);
  const draftLines = textToLines(text);
  const dirty = draftLines.join("\n") !== savedLines.join("\n");

  const openDialog = () => {
    setText(savedLines.join("\n"));
    setError(null);
    setOpen(true);
  };

  const closeDialog = () => {
    if (!saving) setOpen(false);
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(draftLines);
      setOpen(false);
    } catch (e) {
      const message = e instanceof Error ? e.message.trim() : "";
      // Server validation messages are plain text, one problem per row; never show an HTML error page.
      setError(message && message.length <= 1500 && !message.startsWith("<") ? message : t("common.saveFailed", "Save failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button
        size="small"
        variant="outlined"
        icon={<GitBranch size={14} />}
        onClick={openDialog}
        title={t("settings.domainUpstreamsDesc")}
      >
        {t("settings.domainUpstreamsTitle")}
      </Button>
      {summary.rules > 0 && (
        <span className="text-xs opacity-60">
          {t("settings.domainUpstreamsSummary", { rules: summary.rules, upstreams: summary.upstreams })}
        </span>
      )}

      <Dialog
        isOpen={open}
        onClose={closeDialog}
        canOutsideClickClose={!saving}
        canEscapeKeyClose={!saving}
        title={t("settings.domainUpstreamsTitle")}
        style={{ width: "720px", maxWidth: "95vw" }}
      >
        <DialogBody>
          <div className="flex flex-col gap-3">
            <p className="text-xs text-gray-600 m-0">{t("settings.domainUpstreamsDesc")}</p>

            <TextArea
              fill
              rows={16}
              value={text}
              disabled={saving}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              placeholder={SYNTAX_EXAMPLE}
              onChange={(e) => setText(e.target.value)}
              className="font-mono text-xs"
              style={{ whiteSpace: "pre", overflowX: "auto", resize: "vertical" }}
            />

            <div className="flex justify-between gap-3 text-xs text-gray-500">
              <span>{t("settings.domainUpstreamsLines", { count: draftLines.length })}</span>
              <span className="text-right">{t("settings.domainUpstreamsLimits")}</span>
            </div>

            {error && (
              <Callout intent={Intent.DANGER} icon="error" title={t("common.saveFailed", "Save failed")}>
                <pre className="m-0 whitespace-pre-wrap break-words font-sans text-xs">{error}</pre>
              </Callout>
            )}

            <details className="text-xs text-gray-600">
              <summary className="cursor-pointer font-medium">{t("settings.domainUpstreamsSyntaxTitle")}</summary>
              <pre className="mt-2 mb-2 p-2 rounded bg-gray-50 border border-gray-200 font-mono overflow-x-auto">
                {SYNTAX_EXAMPLE}
              </pre>
              <div className="whitespace-pre-line">{t("settings.domainUpstreamsSyntaxHelp")}</div>
            </details>
          </div>
        </DialogBody>
        <DialogFooter
          actions={
            <div className="flex gap-2">
              <Button onClick={closeDialog} disabled={saving}>
                {t("common.cancel", "Cancel")}
              </Button>
              <Button intent={Intent.PRIMARY} onClick={save} loading={saving} disabled={saving || !dirty}>
                {t("common.save", "Save")}
              </Button>
            </div>
          }
        />
      </Dialog>
    </div>
  );
};
