import React, { useEffect, useState } from "react";
import { Card, Elevation, H5, FormGroup, InputGroup, Button, PopoverNext, Menu, MenuItem } from "@blueprintjs/core";
import { Server } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {  ProfileSettings  } from "../types";
import { usePresetUpstreams } from "../hooks";
import { DomainUpstreamsSection } from "./DomainUpstreamsSection";

export interface UpstreamCardProps {
  settings: ProfileSettings;
  setSettings: (settings: ProfileSettings) => void;
  /** Saves the Domain Upstreams rules; rejects with the server's validation message. */
  onSaveDomainUpstreams: (lines: string[]) => Promise<void>;
}

export const UpstreamCard: React.FC<UpstreamCardProps> = ({ settings, setSettings, onSaveDomainUpstreams }) => {
  const { t } = useTranslation();
  const PRESET_UPSTREAMS = usePresetUpstreams();

  // Typing must not save anything: the value is only committed (and verified by the server)
  // on Enter / blur / preset pick. The draft re-syncs when the saved value changes (incl. rollback on failure).
  const committed = settings.upstream?.[0] || "";
  const [draft, setDraft] = useState(committed);
  useEffect(() => {
    setDraft(committed);
  }, [committed]);

  const commit = (raw: string) => {
    const value = raw.trim();
    if (!value || value === committed) {
      setDraft(committed);
      return;
    }
    setDraft(value);
    setSettings({ ...settings, upstream: [value] });
  };

  const upstreamMenu = (
    <Menu className="min-w-96">
      {PRESET_UPSTREAMS.map((preset, i) => {
        const label = preset.label.startsWith("settings.")
          ? t(preset.label)
          : preset.label.startsWith("preset")
          ? t(`settings.${preset.label}`)
          : preset.label;
        return (
          <MenuItem
            key={i}
            text={label}
            onClick={() => commit(preset.url)}
            labelElement={
              <div className="flex flex-col items-end text-right">
                <span className="text-[9px] opacity-85 max-w-64 truncate" title={preset.url}>
                  {preset.url}
                </span>
              </div>
            }
          />
        );
      })}
    </Menu>
  );

  return (
    <Card elevation={Elevation.ONE} className="h-full min-w-0">
      <div className="flex items-center justify-between min-h-[30px] mb-4">
        <H5 className="section-title flex items-center gap-2 m-0">
          <Server size={18} className="text-blue-500" /> {t("settings.upstreamTitle")}
        </H5>
      </div>
      <FormGroup label={t("settings.upstreamLabel")}>
        <InputGroup
          fill
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => commit(draft)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit(draft);
            } else if (e.key === "Escape") {
              setDraft(committed);
            }
          }}
          onFocus={(e) => e.target.select()}
          rightElement={
            <PopoverNext content={upstreamMenu} placement="bottom-end" animation="minimal" arrow={false}>
              <Button variant="minimal" icon="chevron-down" />
            </PopoverNext>
          }
        />
      </FormGroup>
      <p className="text-xs opacity-60">{t("settings.upstreamDesc")}</p>
      <DomainUpstreamsSection settings={settings} onSave={onSaveDomainUpstreams} />
    </Card>
  );
};
