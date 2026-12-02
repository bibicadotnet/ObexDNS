import { OverlayToaster } from "@blueprintjs/core";

export interface SetupViewProps {
  profileId: string;
  profileKey: string;
  profileName?: string;
  toasterRef?: React.RefObject<OverlayToaster | null>;
}

export interface ClientInfo {
  ip: string;
  country: string;
  countryCode?: string;
  continentCode?: string;
  region?: string;
  city: string;
  timezone?: string;
  latitude?: number;
  longitude?: number;
  asn: number;
  isp?: string;
  asOrganization: string;
  asDomain?: string;
  confidence?: "high" | "medium" | "low" | "none";
  anycast?: boolean;
  proxy?: Record<string, boolean>;
  connectedProfileId?: string;
  substituteDomain?: string;
  dotDomain?: string;
  serverLocation?: string;
  isServerfull?: boolean;
  mode?: "serverfull" | "cloudflare";
}
