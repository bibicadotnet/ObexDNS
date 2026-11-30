/**
 * Linux Automated Setup Shell Script Generator
 * Installs AdGuard dnsproxy (DoH + DoT) as a systemd service on 127.0.0.1:53 - the same upstream setup
 * as the Windows installer. Without a key it installs the default profile (DoH /dns-query, DoT dot.<domain>). Re-running the script (any domain / key) replaces the previous install, and an
 * older cloudflared-based install (cloudflared-dns.service) is removed automatically (the service only;
 * the cloudflared binary is kept because it may serve a Cloudflare Tunnel). The new dnsproxy is downloaded and unpacked
 * before the running DNS service is stopped, so a re-run works even when the system DNS is already 127.0.0.1.
 */

const SERVICE = 'obexdns-dnsproxy';
const INSTALL_DIR = '/opt/obexdns-dnsproxy';

export function generateLinuxSetupScript(
  origin: string,
  key: string | undefined,
  appName: string = 'DNS Shield',
  dotDomain: string = ''
): string {
  // This text is executed as root (curl | sudo bash), and appName / origin can come from the request,
  // so only plain characters are allowed to reach the script.
  const cleanOrigin = (origin || '').replace(/\/+$/, '');
  if (!/^https?:\/\/[A-Za-z0-9.\-]+(:\d{1,5})?$/.test(cleanOrigin)) {
    return `#!/bin/bash\necho "Invalid origin" >&2\nexit 1\n`;
  }
  const cleanKey = (key || '').trim();
  if (cleanKey && !/^[A-Za-z0-9]+$/.test(cleanKey)) {
    return `#!/bin/bash\necho "Invalid key" >&2\nexit 1\n`;
  }
  const safeName = (appName || '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'DNS Shield';
  const safeDot = (dotDomain || '').trim().toLowerCase();
  // No key: default profile (DoH canonical /dns-query, DoT on dot.<domain>), same as the Windows installer.
  const dohUpstream = cleanKey ? `${cleanOrigin}/${cleanKey}` : `${cleanOrigin}/dns-query`;
  const dotPrefix = cleanKey ? `${cleanKey}.` : (safeDot.startsWith('dot.') ? '' : 'dot.');
  const dotLine = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(safeDot) && safeDot.includes('.')
    ? `\n  - tls://${dotPrefix}${safeDot}`
    : '';
  const setupUrl = cleanKey ? `${cleanOrigin}/setup.sh?key=${cleanKey}` : `${cleanOrigin}/setup.sh`;

  return `#!/bin/bash
# ${safeName} DoH/DoT proxy - Auto Installer (dnsproxy + systemd)
set -e

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root, e.g.: curl -sL '${setupUrl}' | sudo bash" >&2
  exit 1
fi
for tool in curl tar systemctl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing required tool: $tool" >&2; exit 1; }
done

SERVICE='${SERVICE}'
DIR='${INSTALL_DIR}'

case "$(uname -m)" in
  x86_64|amd64)  PLATFORM=linux-amd64 ;;
  aarch64|arm64) PLATFORM=linux-arm64 ;;
  armv7*)        PLATFORM=linux-arm7 ;;
  armv6*)        PLATFORM=linux-arm6 ;;
  i386|i686)     PLATFORM=linux-386 ;;
  *) echo "Unsupported CPU architecture: $(uname -m)" >&2; exit 1 ;;
esac

# ---- Download the latest dnsproxy release FIRST ----
# The current DNS service (if any) keeps running until the new binary is downloaded and unpacked,
# so a re-run can still resolve github.com when the system DNS is 127.0.0.1.
echo "Downloading dnsproxy ($PLATFORM)..."
TAG="$(curl -fsSIL -o /dev/null -w '%{url_effective}' https://github.com/AdguardTeam/dnsproxy/releases/latest | sed 's#.*/##')"
case "$TAG" in
  v[0-9]*) ;;
  *) echo "Could not detect the latest dnsproxy version" >&2; exit 1 ;;
esac
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL "https://github.com/AdguardTeam/dnsproxy/releases/download/$TAG/dnsproxy-$PLATFORM-$TAG.tar.gz" -o "$TMP/dnsproxy.tar.gz"
tar -xzf "$TMP/dnsproxy.tar.gz" -C "$TMP"
if [ ! -x "$TMP/$PLATFORM/dnsproxy" ]; then
  echo "Downloaded archive does not contain dnsproxy ($PLATFORM)" >&2
  exit 1
fi

# ---- Download OK: now swap the old install for the new one (DNS is down only for a moment) ----
# Remove the older cloudflared-based install, if any (it would also hold port 53).
# Only its service is removed: /usr/local/bin/cloudflared may be used by other things (e.g. Cloudflare Tunnel).
if [ -f /etc/systemd/system/cloudflared-dns.service ]; then
  echo "Found old cloudflared DNS install, removing its service (the cloudflared binary is left in place)..."
  systemctl disable --now cloudflared-dns >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/cloudflared-dns.service
  systemctl daemon-reload
fi

# Stop the current install (re-run / domain change) before replacing its files.
systemctl stop "$SERVICE" >/dev/null 2>&1 || true

mkdir -p "$DIR"
install -m 755 "$TMP/$PLATFORM/dnsproxy" "$DIR/dnsproxy"

# ---- Config ----
cat > "$DIR/config.yaml" <<'EOF'
listen-addrs:
  - 127.0.0.1
listen-ports:
  - 53
upstream:
  - ${dohUpstream}${dotLine}
bootstrap:
  - 1.1.1.1
  - 8.8.8.8
cache: false
EOF

# ---- systemd service ----
cat > "/etc/systemd/system/$SERVICE.service" <<'EOF'
[Unit]
Description=${safeName} DoH/DoT Proxy (dnsproxy)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
ExecStart=${INSTALL_DIR}/dnsproxy --config-path=config.yaml
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
systemctl restart "$SERVICE"

sleep 2
if ! systemctl is-active --quiet "$SERVICE"; then
  echo "dnsproxy failed to start (is something else already using port 53?):" >&2
  journalctl -u "$SERVICE" -n 15 --no-pager >&2 || true
  exit 1
fi

echo "${safeName} DoH/DoT Proxy ($TAG) installed successfully."
echo "Please change your system DNS to 127.0.0.1"
echo "Uninstall: sudo systemctl disable --now $SERVICE && sudo rm -rf $DIR /etc/systemd/system/$SERVICE.service"
`;
}
