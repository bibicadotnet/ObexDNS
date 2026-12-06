import { OverlayToaster } from "@blueprintjs/core";
import React from "react";
import type { UserInfo } from "../../types/auth";

export interface ProfileSettings {
  upstream: string[]; // DoH URLs (https://), DoT (tls://) or Classic DNS
  /** Domain Upstreams: one AdGuard-style rule per line, e.g. `[/netflix.com/]tls://1.1.1.1`. */
  domain_upstreams?: string[];
  ecs: {
    enabled: boolean;
    use_client_ip: boolean;
    ipv4_cidr?: string;
    ipv6_cidr?: string;
  };
  log_retention_days: number;
  skip_log_on_pass?: boolean;
  default_policy: "ALLOW" | "BLOCK";
  block_mode?: "NULL_IP" | "NXDOMAIN" | "NODATA" | "CUSTOM_IP";
  custom_block_ipv4?: string;
  custom_block_ipv6?: string;
  best_effort_ech?: {
    enabled: boolean;
    fronting_domain?: string;
  };
  is_default?: boolean;
  default_ap_id?: string;
}

export interface Profile {
  id: string; // 6-char ID
  profile_key?: string;
  owner_id: string;
  name: string;
  settings: string; // JSON string of ProfileSettings
  created_at: number;
  updated_at: number;
  is_default?: boolean;
}

export interface SettingsViewProps {
  profileId: string;
  toasterRef?: React.RefObject<OverlayToaster | null>;
  currentUser: UserInfo | null;
  onSavingChange?: (saving: boolean | "saving" | "verifying") => void;
}

export interface ResolutionResult {
  answer: any;
  ttl: number;
  action: "PASS" | "BLOCK" | "REDIRECT" | "FAIL";
  reason?: string;
  latency?: number;
  timings?: Record<string, number>;
  diagnostics?: {
    upstream_url: string;
    method: string;
    status: number;
    status_text?: string;
    error_detail?: string;
    response_body?: string;
    cf_ray?: string;
    response_text?: string;
    sent_dns_param?: string;
  };
}

export interface TestResponse extends ResolutionResult {
  client_ip: string;
  geo_country: string;
  answers: { type: string; data: string; ttl: number; geo?: Record<string, any> }[];
}
