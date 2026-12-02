import React from "react";
import { Tag } from "@blueprintjs/core";
import {
  Globe,
  Zap,
  Server,
  Shield,
  Waypoints,
  EyeOff,
  GraduationCap,
  Lock,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { GeoFlagItem, GeoFlagKey } from "../utils/geoFlags";

const FLAG_ICONS: Record<GeoFlagKey, React.JSX.Element> = {
  anycast: <Globe size={10} />,
  cdn: <Zap size={10} />,
  hosting: <Server size={10} />,
  vpn: <Shield size={10} />,
  tor: <Lock size={10} />,
  proxy: <Waypoints size={10} />,
  anonymous: <EyeOff size={10} />,
  school: <GraduationCap size={10} />,
};

export interface GeoFlagTagProps {
  flag: GeoFlagItem;
  compact?: boolean;
}

export const GeoFlagTag: React.FC<GeoFlagTagProps> = React.memo(({ flag, compact = false }) => {
  const { t } = useTranslation();
  return (
    <Tag
      minimal
      round
      intent={flag.intent}
      className={compact ? "text-[10px]" : "text-[11px]"}
      icon={FLAG_ICONS[flag.key]}
    >
      {t(flag.labelKey, flag.defaultLabel)}
    </Tag>
  );
});
