import React, { useEffect, useState } from "react";
import { Section, SectionCard } from "@blueprintjs/core";
import { User } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LogEntry } from "../../types";
import {
  fetchPublicIpGeo,
  isPublicIpLiteral,
  type ApiGeoIpResponse,
} from "../../../../utils/geoFlags";
import { GeoDetailsPanel } from "../../../../components/GeoDetailsPanel";
import {
  parseLogClientGeo,
  parseLogDestGeo,
  resolveGeoDisplay,
} from "../../utils/destGeo";

export interface NetworkDetailsSectionProps {
  selectedLog: LogEntry;
  detailedLog: LogEntry | null;
  loading: boolean;
}

export const NetworkDetailsSection: React.FC<NetworkDetailsSectionProps> = ({
  selectedLog,
  detailedLog,
  loading,
}) => {
  const { t, i18n } = useTranslation();

  const effectiveLog = detailedLog || selectedLog;
  const clientIp = effectiveLog.client_ip;
  const clientCountry = effectiveLog.geo_country;
  const [fallbackClientGeo, setFallbackClientGeo] = useState<{ ip: string; data: ApiGeoIpResponse | null } | null>(null);

  useEffect(() => {
    if (effectiveLog.client_geoip || !isPublicIpLiteral(clientIp)) {
      return;
    }
    let cancelled = false;
    fetchPublicIpGeo(clientIp).then((data) => {
      if (!cancelled) setFallbackClientGeo({ ip: clientIp, data });
    });
    return () => {
      cancelled = true;
    };
  }, [clientIp, effectiveLog.client_geoip]);

  const matchedFallbackClientGeo = fallbackClientGeo?.ip === clientIp ? fallbackClientGeo.data : null;
  const clientGeo = parseLogClientGeo(effectiveLog, matchedFallbackClientGeo);
  const clientDisplay = resolveGeoDisplay({
    geo: clientGeo,
    fallbackCountryCode: clientCountry,
    locale: i18n.language,
    t,
  });

  const hasRichClientDetails = Boolean(
    clientGeo &&
      (clientGeo.isp ||
        clientGeo.org ||
        clientGeo.as ||
        clientGeo.city ||
        clientGeo.region ||
        clientGeo.flags.length > 0 ||
        clientDisplay.isAnycastOnly)
  );

  const dest = parseLogDestGeo(effectiveLog);
  const destDisplay = resolveGeoDisplay({
    geo: dest,
    locale: i18n.language,
    t,
  });

  return (
    <Section title={t("logs.networkDetails")} icon={<User size={16} />} className="shadow-none! rounded-lg!">
      <SectionCard>
        <div className="space-y-4">
          <GeoDetailsPanel
            geo={clientGeo}
            headerLabel={t("logs.clientSource")}
            primaryText={clientIp || (loading ? "..." : "-")}
            copyValue={clientIp || undefined}
            flagCode={clientDisplay.flagCode}
            countryTitle={clientDisplay.countryTitle}
            isAnycastOnly={clientDisplay.isAnycastOnly}
            locationTitle={clientDisplay.locationTitle}
            showBody={hasRichClientDetails}
          />

          <GeoDetailsPanel
            geo={dest}
            loading={loading && !dest}
            headerLabel={t("logs.destination")}
            flagCode={destDisplay.flagCode}
            countryTitle={destDisplay.countryTitle}
            isAnycastOnly={destDisplay.isAnycastOnly}
            locationTitle={destDisplay.locationTitle}
            emptyText="-"
          />
        </div>
      </SectionCard>
    </Section>
  );
};
