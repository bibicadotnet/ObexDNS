/**
 * Apple macOS / iOS / iPadOS / tvOS Configuration Profile (.mobileconfig) Generator
 * Generates an Apple configuration profile (XML plist) for DNS-over-HTTPS (DoH).
 * When key is omitted, configures for the server's default profile (canonical /dns-query).
 */

export interface AppleMobileConfigOptions {
  origin: string;
  key?: string;
  profileName?: string;
  accessPointName?: string;
  appName?: string;
}

export function formatProfileLabel(profileName?: string, accessPointName?: string, appName?: string): string {
  let p = (profileName || '').trim().replace(/\s+/g, ' ');
  let ap = (accessPointName || '').trim().replace(/\s+/g, ' ');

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

/**
 * Escapes text for an XML plist <string>. Characters that are illegal in XML 1.0 are dropped,
 * otherwise a name containing them would make the whole .mobileconfig unreadable.
 */
export function escapeXml(value: string): string {
  return String(value)
    .replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Builds a Content-Disposition header value that is safe for any file name.
 * HTTP header values must be ASCII/Latin-1, so a name like "Điện_thoại" would throw and cause a 500.
 * Sends an ASCII fallback (`filename`) plus the real UTF-8 name (`filename*`, RFC 5987/6266).
 */
export function buildAttachmentDisposition(filename: string, asciiFallback: string): string {
  const fallback = asciiFallback.replace(/[^A-Za-z0-9._-]/g, '_') || 'profile.mobileconfig';
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** Turns text into a plain ASCII file-name part: "Điện thoại" -> "Dien_thoai". */
export function toAsciiFileTag(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

export function generateAppleMobileConfig(options: AppleMobileConfigOptions): string {
  const cleanOrigin = (options.origin || '').replace(/\/+$/, '');
  let domain = 'obexdns';
  try {
    domain = new URL(cleanOrigin).hostname;
  } catch {
    domain = cleanOrigin.replace(/^https?:\/\//, '').split('/')[0].split(':')[0] || 'obexdns';
  }

  const key = (options.key || '').trim();
  const dohUrl = key ? `${cleanOrigin}/${key}` : `${cleanOrigin}/dns-query`;
  const appName = options.appName?.trim() || 'DNS Shield';
  const label = formatProfileLabel(options.profileName, options.accessPointName, appName);

  const payloadUUID = crypto.randomUUID();
  const profileUUID = crypto.randomUUID();

  const displayName = label
    ? `${appName} - ${domain} (${label})`
    : key
    ? `${appName} - ${domain} (${key})`
    : `${appName} (${domain})`;

  const dohPayloadName = label
    ? `${appName} DoH - ${domain} (${label})`
    : `${appName} DoH - ${domain}`;

  const description = label
    ? `${appName} DoH configuration profile for ${label} via ${domain}`
    : `${appName} DoH configuration profile via ${domain}`;

  const payloadDescription = label
    ? `Configures encrypted DNS over HTTPS (DoH) for ${label} via ${domain}`
    : `Configures encrypted DNS over HTTPS (DoH) via ${domain}`;

  // Every value placed into the XML goes through escapeXml (names can contain & < > quotes etc.).
  const x = {
    dohUrl: escapeXml(dohUrl),
    payloadDescription: escapeXml(payloadDescription),
    dohPayloadName: escapeXml(dohPayloadName),
    description: escapeXml(description),
    displayName: escapeXml(displayName),
    identifierKey: escapeXml(key || 'default'),
    payloadUUID: escapeXml(payloadUUID),
    profileUUID: escapeXml(profileUUID)
  };

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
\t<dict>
\t\t<key>PayloadContent</key>
\t\t<array>
\t\t\t<dict>
\t\t\t\t<key>DNSSettings</key>
\t\t\t\t<dict>
\t\t\t\t\t<key>DNSProtocol</key>
\t\t\t\t\t<string>HTTPS</string>
\t\t\t\t\t<key>ServerHTTPVersion</key>
\t\t\t\t\t<integer>3</integer>
\t\t\t\t\t<key>ServerURL</key>
\t\t\t\t\t<string>${x.dohUrl}</string>
\t\t\t\t</dict>
\t\t\t\t<key>OnDemandRules</key>
\t\t\t\t<array>
\t\t\t\t\t<dict>
\t\t\t\t\t\t<key>Action</key>
\t\t\t\t\t\t<string>Connect</string>
\t\t\t\t\t\t<key>InterfaceTypeMatch</key>
\t\t\t\t\t\t<string>WiFi</string>
\t\t\t\t\t</dict>
\t\t\t\t\t<dict>
\t\t\t\t\t\t<key>Action</key>
\t\t\t\t\t\t<string>Connect</string>
\t\t\t\t\t\t<key>InterfaceTypeMatch</key>
\t\t\t\t\t\t<string>Cellular</string>
\t\t\t\t\t</dict>
\t\t\t\t\t<dict>
\t\t\t\t\t\t<key>Action</key>
\t\t\t\t\t\t<string>Disconnect</string>
\t\t\t\t\t</dict>
\t\t\t\t</array>
\t\t\t\t<key>PayloadDescription</key>
\t\t\t\t<string>${x.payloadDescription}</string>
\t\t\t\t<key>PayloadDisplayName</key>
\t\t\t\t<string>${x.dohPayloadName}</string>
\t\t\t\t<key>PayloadIdentifier</key>
\t\t\t\t<string>com.apple.dnsSettings.managed.${x.payloadUUID}</string>
\t\t\t\t<key>PayloadName</key>
\t\t\t\t<string>${x.dohPayloadName}</string>
\t\t\t\t<key>PayloadType</key>
\t\t\t\t<string>com.apple.dnsSettings.managed</string>
\t\t\t\t<key>PayloadUUID</key>
\t\t\t\t<string>${x.payloadUUID}</string>
\t\t\t\t<key>PayloadVersion</key>
\t\t\t\t<integer>1</integer>
\t\t\t</dict>
\t\t</array>
\t\t<key>PayloadDescription</key>
\t\t<string>${x.description}</string>
\t\t<key>PayloadDisplayName</key>
\t\t<string>${x.displayName}</string>
\t\t<key>PayloadIdentifier</key>
\t\t<string>com.dnsworker.profile.${x.identifierKey}</string>
\t\t<key>PayloadName</key>
\t\t<string>${x.displayName}</string>
\t\t<key>PayloadRemovalDisallowed</key>
\t\t<false/>
\t\t<key>PayloadScope</key>
\t\t<string>System</string>
\t\t<key>PayloadType</key>
\t\t<string>Configuration</string>
\t\t<key>PayloadUUID</key>
\t\t<string>${x.profileUUID}</string>
\t\t<key>PayloadVersion</key>
\t\t<integer>1</integer>
\t</dict>
</plist>
`;
}
