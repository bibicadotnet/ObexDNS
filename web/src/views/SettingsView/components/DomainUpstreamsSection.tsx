import React, { useEffect, useState } from "react";
import {
  Button,
  Callout,
  Dialog,
  DialogBody,
  DialogFooter,
  Intent,
  Switch,
  TextArea,
} from "@blueprintjs/core";
import { GitBranch } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ProfileSettings } from "../types";
import { countDomainUpstreams } from "../domainUpstreamCounts";
import { getListLimits, type DomainUpstreamLimits } from "../../../services/system";

export interface DomainUpstreamsSectionProps {
  settings: ProfileSettings;
  /** Saves the rules (one per line). Rejects with the server's validation message on failure. */
  onSave: (lines: string[]) => Promise<void>;
}

/** Shown until the server's limits (DOMAIN_UPSTREAMS_MAX_* in the environment) arrive; the server enforces them. */
const DEFAULT_LIMITS: DomainUpstreamLimits = { maxLines: 100, maxDomains: 200, maxUpstreams: 5 };

function textToLines(text: string): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const SYNTAX_EXAMPLE = [
  "[/netflix.com/]https://1.1.1.1/dns-query",
  "[/a.com/b.com/]https://dns.example/dns-query",
  "[/*.example.com/]https://dns.example/dns-query",
  "[/www.example.com/]#",
  "[//]https://dns.example/dns-query",
  "# comment",
].join("\n");

const YOUTUBE_AD_BLOCK_LINES = [
  "[/youtube.com/www.youtube.com/*.googlevideo.com/]https://dns.nextdns.io/6beffc",
  "[/*.youtube.com/]#",
] as const;

const YOUTUBE_AD_BLOCK_SET = new Set<string>(YOUTUBE_AD_BLOCK_LINES);

/** "3 lines · 4 domains · 2 upstreams" with correct singular/plural. */
function useCountsText() {
  const { t } = useTranslation();
  return (c: { lines: number; domains: number; upstreams: number; invalid?: number }) =>
    [
      t("settings.domainUpstreamsLines", { count: c.lines }),
      t("settings.domainUpstreamsDomains", { count: c.domains }),
      t("settings.domainUpstreamsUpstreams", { count: c.upstreams }),
      ...(c.invalid ? [t("settings.domainUpstreamsInvalid", { count: c.invalid })] : []),
    ].join(" · ");
}

export const DomainUpstreamsSection: React.FC<DomainUpstreamsSectionProps> = ({ settings, onSave }) => {
  const { t } = useTranslation();
  const countsText = useCountsText();
  const [limits, setLimits] = useState<DomainUpstreamLimits>(DEFAULT_LIMITS);
  useEffect(() => {
    let cancelled = false;
    getListLimits()
      .then((res) => {
        if (!cancelled && res.domainUpstreams) setLimits(res.domainUpstreams);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const savedLines = settings.domain_upstreams ?? [];
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const summary = countDomainUpstreams(savedLines);
  const draftLines = textToLines(text);
  const draft = countDomainUpstreams(draftLines);
  const hasInvalid = draft.invalid > 0;
  const overLimit =
    draft.lines > limits.maxLines || draft.domains > limits.maxDomains || draft.upstreams > limits.maxUpstreams;
  const dirty = draftLines.join("\n") !== savedLines.join("\n");
  const youtubeAdBlockEnabled = YOUTUBE_AD_BLOCK_LINES.every((rule) => draftLines.includes(rule));

  const toggleYoutubeAdBlock = (enable: boolean) => {
    const nextLines = enable
      ? [...draftLines, ...YOUTUBE_AD_BLOCK_LINES.filter((rule) => !draftLines.includes(rule))]
      : draftLines.filter((line) => !YOUTUBE_AD_BLOCK_SET.has(line));
    setText(nextLines.join("\n"));
  };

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
      {summary.domains > 0 && (
        <span className="text-xs opacity-60">
          {countsText(summary)}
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

            <Switch
              className="m-0"
              checked={youtubeAdBlockEnabled}
              disabled={saving}
              label={t("settings.youtubeAdBlocking", "YouTube Ad Blocking")}
              onChange={(e) => toggleYoutubeAdBlock(e.currentTarget.checked)}
            />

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
              <span className={overLimit || hasInvalid ? "text-red-600 font-medium" : undefined}>
                {countsText(draft)}
              </span>
              <span className="text-right">{t("settings.domainUpstreamsLimits", {
                lines: t("settings.domainUpstreamsLines", { count: limits.maxLines }),
                domains: t("settings.domainUpstreamsDomains", { count: limits.maxDomains }),
                upstreams: t("settings.domainUpstreamsDifferentUpstreams", { count: limits.maxUpstreams }),
              })}</span>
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
              <Button intent={Intent.PRIMARY} onClick={save} loading={saving} disabled={saving || !dirty || overLimit}>
                {t("common.save", "Save")}
              </Button>
            </div>
          }
        />
      </Dialog>
    </div>
  );
};
