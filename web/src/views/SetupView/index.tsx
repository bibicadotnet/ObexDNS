import React, { useEffect, useState, useMemo } from "react";
import { Intent } from "@blueprintjs/core";
import { useTranslation } from "react-i18next";
import { setSystemTimeZone } from "../../utils/date";

import type { SetupViewProps, ClientInfo } from "./types";
import { useIsMobile } from "../../hooks/useIsMobile";
import { SetupHeader } from "./components/SetupHeader";
import { VerifyConnectionCard } from "./components/VerifyConnectionCard";
import { AccessPointCard } from "./components/AccessPointCard";
import { DohUrlCard } from "./components/DohUrlCard";
import { SetupTabs } from "./components/SetupTabs";
import { AccessPointDrawer } from "./components/AccessPointDrawer";
import type { AccessPoint } from "../../types/auth";
import {
  getClientInfo,
  probeDnsPath,
  getTraceInfo,
  getSubstituteInfo,
  getProfileAccessPoints,
  getProfileDetails,
  getDomainGeoLocation,
  resolveDomainDnsIps,
  isDummyOrPlaceholderDomain,
} from "../../services";
import { getFlagEmoji } from "../../utils/getFlagEmoji";

export const SetupView: React.FC<SetupViewProps> = ({ profileId, profileKey, profileName, toasterRef }) => {
  const isMobile = useIsMobile();
  const { t } = useTranslation();

  const [accessPoints, setAccessPoints] = useState<AccessPoint[]>([]);
  const [loadingAccessPoints, setLoadingAccessPoints] = useState(false);
  const [isAccessPointDrawerOpen, setIsAccessPointDrawerOpen] = useState(false);
  const [selectedApId, setSelectedApId] = useState<string | null>(null);

  const fetchAccessPoints = async () => {
    setLoadingAccessPoints(true);
    try {
      const data = await getProfileAccessPoints(profileId);
      setAccessPoints(data);
    } catch (e) {
      console.error(e);
    } finally {
      setLoadingAccessPoints(false);
    }
  };

  useEffect(() => {
    fetchAccessPoints();
  }, [profileId]);

  const [currentProfileName, setCurrentProfileName] = useState<string>(profileName || "");

  useEffect(() => {
    if (profileName) {
      setCurrentProfileName(profileName);
    } else if (profileId) {
      getProfileDetails(profileId)
        .then((data: any) => {
          if (data?.name) setCurrentProfileName(data.name);
        })
        .catch(() => {});
    }
  }, [profileId, profileName]);

  const activeAp = useMemo(() => {
    if (accessPoints.length === 0) return null;
    if (selectedApId) {
      const found = accessPoints.find(ap => ap.id === selectedApId);
      if (found) return found;
    }
    return accessPoints.find(ap => ap.is_default) || accessPoints[0];
  }, [accessPoints, selectedApId]);

  const activeToken = activeAp ? activeAp.token : profileKey;
  const activeName = activeAp ? activeAp.name : undefined;
  const dohUrl = `${window.location.origin}/${activeToken}`;
  const [clientInfo, setClientInfo] = useState<ClientInfo | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [showIp, setShowIp] = useState(false);
  const [showLocation, setShowLocation] = useState(false);
  const [traceInfo, setTraceInfo] = useState<{ colo: string; raw: string } | null>(null);
  const [edgeLocation, setEdgeLocation] = useState<string | null>(null);
  const [domainIps, setDomainIps] = useState<{ ipv4: string[]; ipv6: string[] }>({ ipv4: [], ipv6: [] });
  const [verifyResult, setVerifyResult] = useState<{
    success: boolean;
    profileMatch: boolean;
    method?: "probe" | "ip";
    transport?: "doh" | "dot" | "udp";
  } | null>(null);

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    toasterRef?.current?.show({
      message: t("setup.copied"),
      intent: Intent.SUCCESS,
    });
  };

  const handleVerify = async () => {
    setIsVerifying(true);
    setVerifyResult(null);
    try {
      const [clientData, traceResult] = await Promise.all([
        getClientInfo(),
        getTraceInfo(),
      ]);

      // Fallback GeoIP lookup if country is still unknown
      if (clientData.ip && (clientData.country === "UNKNOWN" || !clientData.country)) {
        try {
          const fallbackRes = await fetch(`/api/geoip?ip=${encodeURIComponent(clientData.ip)}`);
          if (fallbackRes.ok) {
            const fallbackGeo = await fallbackRes.json();
            if (fallbackGeo.success) {
              if (fallbackGeo.country) clientData.country = fallbackGeo.country;
              if (fallbackGeo.country_code) clientData.countryCode = fallbackGeo.country_code;
              if (fallbackGeo.continent_code) clientData.continentCode = fallbackGeo.continent_code;
              if (fallbackGeo.region) clientData.region = fallbackGeo.region;
              if (fallbackGeo.city) clientData.city = fallbackGeo.city;
              if (fallbackGeo.timezone?.id) clientData.timezone = fallbackGeo.timezone.id;
              if (fallbackGeo.connection?.org) clientData.asOrganization = fallbackGeo.connection.org;
              if (fallbackGeo.as_domain || fallbackGeo.connection?.domain) {
                clientData.asDomain = fallbackGeo.as_domain || fallbackGeo.connection?.domain;
              }
              if (fallbackGeo.confidence) clientData.confidence = fallbackGeo.confidence;
              if (fallbackGeo.anycast) clientData.anycast = fallbackGeo.anycast;
              if (fallbackGeo.proxy) clientData.proxy = fallbackGeo.proxy;
              if (!clientData.asn && typeof fallbackGeo.connection?.asn === "string") {
                const m = fallbackGeo.connection.asn.match(/^AS(\d+)/i);
                if (m) clientData.asn = Number(m[1]);
              }
            }
          }
        } catch {
          // Ignore fallback errors
        }
      }

      setClientInfo(clientData);
      setTraceInfo(traceResult);

      if (clientData.timezone && clientData.timezone !== "UNKNOWN") {
        setSystemTimeZone(clientData.timezone);
      }

      // Determine active target domain for DNS IP resolution & Geo location
      // Avoid RFC 2606 dummy placeholders (e.g. dns.example.com)
      const isLocalHost = (
        window.location.hostname === "localhost" ||
        window.location.hostname === "127.0.0.1" ||
        window.location.hostname === "::1" ||
        window.location.hostname.startsWith("192.168.") ||
        window.location.hostname.startsWith("10.") ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(window.location.hostname)
      );

      const hasValidDotDomain = Boolean(
        clientData.dotDomain && !isDummyOrPlaceholderDomain(clientData.dotDomain)
      );

      const domainToResolve = (isLocalHost && hasValidDotDomain)
        ? clientData.dotDomain!
        : (hasValidDotDomain ? clientData.dotDomain! : (window.location.hostname || ""));

      // Server location: use custom SERVERFULL_LOCATION if configured, otherwise dynamically resolve
      if (clientData.serverLocation) {
        const parts = clientData.serverLocation.split(",").map((s) => s.trim());
        if (parts.length >= 2) {
          const name = parts[0];
          const cc = parts[1];
          const flag = getFlagEmoji(cc);
          setEdgeLocation(`${name} ${flag}`);
        } else {
          setEdgeLocation(clientData.serverLocation);
        }
      } else {
        // Fetch geographic location of the current domain from the frontend
        getDomainGeoLocation(domainToResolve)
          .then((loc) => setEdgeLocation(loc))
          .catch((e) => console.warn("Failed fetching domain geo location:", e));
      }

      // Resolve IPv4 and IPv6 addresses for SUBSTITUTE_DOMAIN (for Windows 11 setup)
      const targetSubstituteDomain = clientData.substituteDomain || "www.okx.com";
      getSubstituteInfo()
        .then((sub) => {
          setDomainIps((prev) => {
            if (prev.ipv4.length > 0 || prev.ipv6.length > 0) return prev;
            return {
              ipv4: sub.ip ? [sub.ip] : [],
              ipv6: sub.ipv6 ? [sub.ipv6] : [],
            };
          });
        })
        .catch(() => {});

      resolveDomainDnsIps(targetSubstituteDomain)
        .then((ips) => {
          if (ips.ipv4.length > 0 || ips.ipv6.length > 0) {
            setDomainIps(ips);
          }
        })
        .catch((e) => console.warn("Failed resolving substitute domain DNS IPs:", e));

      // Exact check last, so the info cards above are already on screen while it runs.
      const probe = await probeDnsPath().catch(() => null);
      if (probe === null) {
        // Probe impossible (IP / localhost host): fall back to the last profile seen from this IP.
        // Less reliable (NAT, IPv4/IPv6 mismatch), so the card labels it as such.
        setVerifyResult({
          success: !!clientData.connectedProfileId,
          profileMatch: clientData.connectedProfileId === profileId,
          method: "ip",
        });
      } else if (probe.found && probe.profileId) {
        // Exact proof: this browser's own lookup was answered by this server under this profile.
        setVerifyResult({
          success: true,
          profileMatch: probe.profileId === profileId,
          method: "probe",
          transport: probe.transport,
        });
      } else {
        // Probe ran and nothing arrived: not connected. Never fall back to IP here, another
        // device behind the same NAT would turn this into a false "connected".
        setVerifyResult({ success: false, profileMatch: false, method: "probe" });
      }
    } catch (e) {
      console.error("Verification failed", e);
    } finally {
      setIsVerifying(false);
    }
  };

  useEffect(() => {
    handleVerify();
  }, [profileId]); // Ensure it only runs once unless profileId changes

  // DNS IPs resolved directly from SUBSTITUTE_DOMAIN (capped at max 2 IPv4 and 2 IPv6)
  const currentIps = useMemo(() => {
    const list: { ip: string; area: string | null }[] = [];
    const v4 = (domainIps.ipv4 || []).slice(0, 2);
    const v6 = (domainIps.ipv6 || []).slice(0, 2);
    const domainLabel = clientInfo?.substituteDomain || "www.okx.com";

    for (const ip of v4) {
      list.push({
        ip,
        area: `${domainLabel} IPv4`,
      });
    }
    for (const ip of v6) {
      list.push({
        ip,
        area: `${domainLabel} IPv6`,
      });
    }

    return list;
  }, [domainIps, clientInfo?.substituteDomain]);

  return (
    <div className="w-full min-w-0 max-w-5xl mx-auto px-3 sm:px-6 lg:px-8 space-y-6 pb-24">
      <SetupHeader isMobile={isMobile} />

      <VerifyConnectionCard
        isVerifying={isVerifying}
        verifyResult={verifyResult}
        handleVerify={handleVerify}
        isMobile={isMobile}
        clientInfo={clientInfo}
        showIp={showIp}
        setShowIp={setShowIp}
        showLocation={showLocation}
        setShowLocation={setShowLocation}
        traceInfo={traceInfo}
        edgeLocation={edgeLocation}
      />

      <AccessPointCard
        accessPoints={accessPoints}
        selectedApId={activeAp?.id || null}
        onSelectAp={setSelectedApId}
        accessPointName={activeName}
        onManageAccessPoints={() => setIsAccessPointDrawerOpen(true)}
        isMobile={isMobile}
      />

      <DohUrlCard 
        dohUrl={dohUrl} 
        copyToClipboard={copyToClipboard} 
        isMobile={isMobile} 
      />

      <SetupTabs
        isMobile={isMobile}
        copyToClipboard={copyToClipboard}
        profileKey={activeToken}
        profileName={currentProfileName || undefined}
        accessPointName={activeName}
        currentIps={currentIps}
        dotDomain={clientInfo?.dotDomain}
      />

      <AccessPointDrawer
        isOpen={isAccessPointDrawerOpen}
        onClose={() => setIsAccessPointDrawerOpen(false)}
        profileId={profileId}
        isMobile={isMobile}
        accessPoints={accessPoints}
        loading={loadingAccessPoints}
        onRefresh={fetchAccessPoints}
        toasterRef={toasterRef as any}
      />
    </div>
  );
};
