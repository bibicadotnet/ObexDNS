import { build, type PlistValue } from 'plist';

/**
 * Configuration options for generating an Apple MobileConfig profile.
 */
export interface GenerateMobileConfigOptions {
  /** The secret token or access point token. */
  profileKey: string;
  /** The human-readable name of the profile (e.g. "Default", "Family"). */
  profileName?: string;
  /** The human-readable name of the access point (e.g. "iPhone", "MacBook"). */
  accessPointName?: string;
  /** The server origin URL (e.g. "https://dns.example.com"). */
  origin: string;
  /** Custom application name for profile labels. */
  appName?: string;
}

/**
 * Extracts pure domain (hostname) from an origin URL or host string.
 *
 * @example
 * extractDomain("https://dns.example.com") // "dns.example.com"
 * extractDomain("http://localhost:5173") // "localhost"
 * extractDomain("https://dns.example.com:8443") // "dns.example.com"
 */
export function extractDomain(origin: string): string {
  const trimmed = origin.trim();
  try {
    const url = new URL(trimmed.startsWith('http://') || trimmed.startsWith('https://') ? trimmed : `https://${trimmed}`);
    return url.hostname || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//, '').split('/')[0].split(':')[0] || trimmed;
  }
}

/**
 * Formats profile name and access point name cleanly without nested parentheses.
 *
 * @example
 * formatProfileLabel("Default", "iPhone") // "Default - iPhone"
 * formatProfileLabel("Default", "Default") // "Default"
 * formatProfileLabel("DNS Worker", "iPhone") // "iPhone"
 * formatProfileLabel("Default (iPhone)", undefined) // "Default - iPhone" (legacy unpack)
 */
export function formatProfileLabel(profileName?: string, accessPointName?: string, appName?: string): string {
  let p = (profileName || '').trim().replace(/\s+/g, ' ');
  let ap = (accessPointName || '').trim().replace(/\s+/g, ' ');

  // If a compound string with nested parentheses was passed in legacy calls (e.g., "Default (iPhone)")
  if (!ap && p.includes('(') && p.endsWith(')')) {
    const match = p.match(/^(.+?)\s*\((.+?)\)$/);
    if (match) {
      p = match[1].trim();
      ap = match[2].trim();
    }
  }

  const isDefaultName = (name: string) => name === 'DNS Worker' || name === 'DNS Shield' || Boolean(appName && name === appName);
  const cleanP = p && !isDefaultName(p) ? p : '';
  const cleanAp = ap && !isDefaultName(ap) ? ap : '';

  if (cleanP && cleanAp) {
    if (cleanP.toLowerCase() === cleanAp.toLowerCase()) {
      return cleanP;
    }
    return `${cleanP} - ${cleanAp}`;
  }

  return cleanP || cleanAp || '';
}

/** Strip characters that are illegal in XML 1.0 (the plist library throws on them). */
function sanitize(value: string): string {
  return value.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '');
}

/**
 * Generates an Apple Configuration Profile (.mobileconfig) using plist 5.0.0.
 *
 * Supports both object options parameter and legacy positional arguments.
 *
 * @param profileKeyOrOptions - Token string or options object.
 * @param profileName - Optional profile name (when using positional arguments).
 * @param origin - Origin URL (when using positional arguments).
 * @param accessPointName - Optional access point name (when using positional arguments).
 * @returns The XML plist representation of the MobileConfig.
 */
export function generateMobileConfig(
  profileKeyOrOptions: string | GenerateMobileConfigOptions,
  profileName?: string,
  origin?: string,
  accessPointName?: string
): string {
  let key: string;
  let pName: string | undefined;
  let apName: string | undefined;
  let rawOrigin: string;

  if (typeof profileKeyOrOptions === 'object') {
    key = profileKeyOrOptions.profileKey;
    pName = profileKeyOrOptions.profileName;
    apName = profileKeyOrOptions.accessPointName;
    rawOrigin = profileKeyOrOptions.origin;
  } else {
    key = profileKeyOrOptions;
    pName = profileName;
    rawOrigin = origin || '';
    apName = accessPointName;
  }

  const cleanOrigin = rawOrigin.trim();
  const domain = extractDomain(cleanOrigin);
  const dohUrl = key ? `${cleanOrigin}/${key}` : `${cleanOrigin}/dns-query`;
  const brandName = (typeof profileKeyOrOptions === "object" && (profileKeyOrOptions as any)?.appName) ||
    (typeof window !== "undefined" ? window.DNS_WORKER_CONFIG?.appName : undefined) ||
    "DNS Shield";
  const label = formatProfileLabel(pName, apName, brandName);
  const payloadUUID = crypto.randomUUID();
  const profileUUID = crypto.randomUUID();

  // Outer profile display name (visible in iOS Profiles / VPN & Management)
  const displayName = label
    ? `${brandName} - ${domain} (${label})`
    : key
    ? `${brandName} - ${domain} (${key})`
    : `${brandName} (${domain})`;

  // Inner DoH DNS Settings payload name (visible in iOS DNS provider selection)
  const dohPayloadName = label
    ? `${brandName} DoH - ${domain} (${label})`
    : `${brandName} DoH - ${domain}`;

  // Human-readable descriptions with no nested parentheses
  const description = label
    ? `${brandName} DoH configuration profile for ${label} via ${domain}`
    : `${brandName} DoH configuration profile via ${domain}`;

  const payloadDescription = label
    ? `Configures encrypted DNS over HTTPS (DoH) for ${label} via ${domain}`
    : `Configures encrypted DNS over HTTPS (DoH) via ${domain}`;

  const mobileConfig: PlistValue = {
    PayloadContent: [
      {
        DNSSettings: {
          DNSProtocol: 'HTTPS',
          ServerHTTPVersion: 3,
          ServerURL: sanitize(dohUrl),
        },
        OnDemandRules: [
          {
            Action: 'Connect',
            InterfaceTypeMatch: 'WiFi',
          },
          {
            Action: 'Connect',
            InterfaceTypeMatch: 'Cellular',
          },
          {
            Action: 'Disconnect',
          },
        ],
        PayloadDescription: sanitize(payloadDescription),
        PayloadDisplayName: sanitize(dohPayloadName),
        PayloadIdentifier: `com.apple.dnsSettings.managed.${payloadUUID}`,
        PayloadName: sanitize(dohPayloadName),
        PayloadType: 'com.apple.dnsSettings.managed',
        PayloadUUID: payloadUUID,
        PayloadVersion: 1,
      },
    ],
    PayloadDescription: sanitize(description),
    PayloadDisplayName: sanitize(displayName),
    PayloadIdentifier: `com.dnsworker.profile.${sanitize(key || 'default')}`,
    PayloadName: sanitize(displayName),
    PayloadRemovalDisallowed: false,
    // macOS 26 (Tahoe) refuses to install DNS profiles without an explicit scope
    // ("The VPN service could not be created"). Ignored by iOS/iPadOS/tvOS.
    PayloadScope: 'System',
    PayloadType: 'Configuration',
    PayloadUUID: profileUUID,
    PayloadVersion: 1,
  };

  return build(mobileConfig, { indent: '\t' });
}