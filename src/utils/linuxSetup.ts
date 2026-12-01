/**
 * Linux Automated Setup Shell Script Generator
 * Installs AdGuard dnsproxy (DoH + DoT) as a systemd service on 127.0.0.1:53 - the same upstream setup
 * as the Windows installer. Without a key it installs the default profile (DoH /dns-query, DoT dot.<domain>). Re-running the script (any domain / key) replaces the previous install, and an
 * older cloudflared-based install (cloudflared-dns.service) is removed automatically (the service only;
 * the cloudflared binary is kept because it may serve a Cloudflare Tunnel). The new dnsproxy is downloaded and unpacked
 * before the running DNS service is stopped, so a re-run works even when the system DNS is already 127.0.0.1.
 * If the new service does not start, everything is put back as it was. A re-run keeps the user's config.yaml and
 * only replaces the upstream lines an earlier run wrote (recorded in managed-upstreams).
 */

const SERVICE = 'obexdns-dnsproxy';
const INSTALL_DIR = '/opt/obexdns-dnsproxy';

/**
 * Keeps the user's config.yaml and rewrites only its "upstream:" list.
 * Inputs: upstream values an earlier run wrote (or /dev/null), the new values, the current config.
 * Dropped from the list: those two sets, and https:// / tls:// entries on this server's own domains.
 * Exit code 3 = there is no "upstream:" block list to edit.
 */
const MERGE_AWK = String.raw`function value(v) {
  sub(/\r$/, "", v); sub(/^[ \t]*-[ \t]*/, "", v); sub(/[ \t]+#.*$/, "", v)
  gsub(/^[ \t\042\047]+|[ \t\042\047]+$/, "", v); return v
}
function managed(v,    h, i, n, d) {
  if (v in drop) return 1
  if (v !~ /^(https|tls):\/\//) return 0
  h = tolower(v); sub(/^[a-z]+:\/\//, "", h); sub(/[\/:?#].*$/, "", h)
  n = split(domains, d, " ")
  for (i = 1; i <= n; i++)
    if (h == d[i] || (length(h) > length(d[i]) && substr(h, length(h) - length(d[i])) == ("." d[i]))) return 1
  return 0
}
FILENAME == ARGV[1] { if ($0 != "") drop[$0] = 1; next }
FILENAME == ARGV[2] { if ($0 != "") { fresh[++added] = $0; drop[$0] = 1 }; next }
{ line[++count] = $0 }
END {
  for (i = 1; i <= count; i++) if (line[i] ~ /^upstream:[ \t]*(#.*)?\r?$/) { start = i; break }
  if (!start) exit 3
  indent = "  "
  for (i = start + 1; i <= count; i++) {
    if (line[i] ~ /^[ \t]*(#.*)?\r?$/) continue
    if (line[i] ~ /^[ \t]*-([ \t]|\r?$)/) { indent = line[i]; sub(/-.*$/, "", indent) }
    break
  }
  for (i = 1; i <= count; i++) {
    l = line[i]
    if (i == start) { print l; for (k = 1; k <= added; k++) print indent "- " fresh[k]; inup = 1; continue }
    if (inup) {
      if (l ~ /^[^ \t\r#-]/) inup = 0
      else if (l ~ /^[ \t]*-[ \t]/ && managed(value(l))) continue
    }
    print l
  }
}`;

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
  const hasDot = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(safeDot) && safeDot.includes('.');
  const upstreams = hasDot ? [dohUpstream, `tls://${dotPrefix}${safeDot}`] : [dohUpstream];
  const ownDomains = [new URL(cleanOrigin).hostname.toLowerCase(), ...(hasDot ? [safeDot] : [])].join(' ');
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

# ---- Prepare the new config before touching anything ----
UNIT="/etc/systemd/system/$SERVICE.service"
CF_UNIT=/etc/systemd/system/cloudflared-dns.service
MANAGED="$DIR/managed-upstreams"

printf '%s\\n' ${upstreams.map((u) => `'${u}'`).join(' ')} > "$TMP/new-upstreams"
cat > "$TMP/default.yaml" <<'EOF'
listen-addrs:
  - 127.0.0.1
listen-ports:
  - 53
upstream:
${upstreams.map((u) => `  - ${u}`).join('\n')}
bootstrap:
  - 1.1.1.1
  - 8.8.8.8
cache: false
EOF
cat > "$TMP/merge.awk" <<'EOF'
${MERGE_AWK}
EOF

# True for a config.yaml exactly as an earlier installer wrote it (nothing of the user's to keep).
is_untouched() {
  [ "$(sed -e 's/\\r$//' -e '/^upstream:$/,/^bootstrap:$/{/^  - /d;}' "$DIR/config.yaml")" = "$(sed -e '/^upstream:$/,/^bootstrap:$/{/^  - /d;}' "$TMP/default.yaml")" ] || return 1
  sed -e 's/\\r$//' -n -e '/^upstream:$/,/^bootstrap:$/{s/^  - //p;}' "$DIR/config.yaml" > "$TMP/old-upstreams"
  awk '
    { h = $0; sub(/^[a-z]+:\\/\\//, "", h); sub(/[\\/:?#].*$/, "", h); n = split(h, p, "."); base = p[n-1] "." p[n] }
    NR == 1 { first = base; if ($0 !~ /^https?:\\/\\//) bad = 1 }
    NR == 2 { if ($0 !~ /^tls:\\/\\// || base != first) bad = 1 }
    END { exit (bad || NR < 1 || NR > 2) }
  ' "$TMP/old-upstreams"
}

CONFIG_NOTE=""
KEPT_CONFIG=0
cp "$TMP/default.yaml" "$TMP/config.yaml"
# "Looks untouched" can be wrong (e.g. only the upstream lines were edited), so any config that gets replaced is saved.
if [ -s "$DIR/config.yaml" ] && [ ! -f "$MANAGED" ] && is_untouched && ! cmp -s "$DIR/config.yaml" "$TMP/default.yaml"; then
  cp "$DIR/config.yaml" "$DIR/config.yaml.bak"
  CONFIG_NOTE="config.yaml was replaced by the default config for this server. The previous file is saved at $DIR/config.yaml.bak"
fi
if [ -s "$DIR/config.yaml" ] && { [ -f "$MANAGED" ] || ! is_untouched; }; then
  PREVIOUS="$MANAGED"
  [ -f "$PREVIOUS" ] || PREVIOUS=/dev/null
  if awk -v domains='${ownDomains}' -f "$TMP/merge.awk" "$PREVIOUS" "$TMP/new-upstreams" "$DIR/config.yaml" > "$TMP/merged.yaml"; then
    cp "$TMP/merged.yaml" "$TMP/config.yaml"
    KEPT_CONFIG=1
    if [ ! -f "$MANAGED" ]; then
      CONFIG_NOTE="Your edited config.yaml was kept. If you moved to another server, remove its old upstream lines from $DIR/config.yaml"
    fi
  else
    cp "$DIR/config.yaml" "$DIR/config.yaml.bak"
    CONFIG_NOTE="Your previous config.yaml has no 'upstream:' list, so the default config is in use. Your old file is saved at $DIR/config.yaml.bak"
  fi
fi

# ---- Swap the old install for the new one (DNS is down only for a moment) ----
# Everything that is about to change is saved first and put back if anything below fails.
BACKUP="$TMP/backup"
mkdir -p "$BACKUP"
for f in "$DIR/dnsproxy" "$DIR/config.yaml" "$MANAGED" "$UNIT"; do
  if [ -f "$f" ]; then cp -p "$f" "$BACKUP/"; fi
done
OLD_ACTIVE=0
if systemctl is-active --quiet "$SERVICE"; then OLD_ACTIVE=1; fi
CF_ACTIVE=0
if [ -f "$CF_UNIT" ] && systemctl is-active --quiet cloudflared-dns; then CF_ACTIVE=1; fi

rollback() {
  set +e
  echo "Installation failed, restoring the previous DNS setup..." >&2
  systemctl stop "$SERVICE" >/dev/null 2>&1
  if [ ! -f "$BACKUP/$SERVICE.service" ]; then systemctl disable "$SERVICE" >/dev/null 2>&1; fi
  for f in "$DIR/dnsproxy" "$DIR/config.yaml" "$MANAGED" "$UNIT"; do
    if [ -f "$BACKUP/$(basename "$f")" ]; then cp -p "$BACKUP/$(basename "$f")" "$f"; else rm -f "$f"; fi
  done
  rmdir "$DIR" 2>/dev/null
  systemctl daemon-reload
  if [ "$OLD_ACTIVE" = 1 ]; then
    systemctl restart "$SERVICE" || echo "Could not restart the previous $SERVICE service." >&2
  fi
  if [ "$CF_ACTIVE" = 1 ]; then
    systemctl start cloudflared-dns || echo "Could not restart the previous cloudflared-dns service." >&2
  fi
}
SWAPPING=1
trap 'status=$?; if [ "$SWAPPING" = 1 ] && [ "$status" -ne 0 ]; then rollback; fi; rm -rf "$TMP"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# An older cloudflared-based install also holds port 53: stop it now, remove it only after the new service works.
if [ -f "$CF_UNIT" ]; then
  echo "Found old cloudflared DNS install, stopping it..."
  systemctl stop cloudflared-dns >/dev/null 2>&1 || true
fi

# Stop the current install (re-run / domain change) before replacing its files.
systemctl stop "$SERVICE" >/dev/null 2>&1 || true

mkdir -p "$DIR"
install -m 755 "$TMP/$PLATFORM/dnsproxy" "$DIR/dnsproxy"
cat "$TMP/config.yaml" > "$DIR/config.yaml"
cat "$TMP/new-upstreams" > "$MANAGED"

# ---- systemd service ----
cat > "$UNIT" <<'EOF'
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

start_service() {
  systemctl restart "$SERVICE" || return 1
  sleep 3
  systemctl is-active --quiet "$SERVICE"
}

STARTED=0
if start_service; then
  STARTED=1
elif [ "$KEPT_CONFIG" = 1 ]; then
  # Retry with the default config to learn whether the user's config is the cause
  echo "Service failed with your existing config.yaml, retrying with the default config..." >&2
  cp -p "$BACKUP/config.yaml" "$DIR/config.yaml.bak"
  cat "$TMP/default.yaml" > "$DIR/config.yaml"
  if start_service; then
    STARTED=1
    CONFIG_NOTE="Your previous config.yaml did not work and was replaced by the default config. Your old file is saved at $DIR/config.yaml.bak"
  fi
fi
if [ "$STARTED" != 1 ]; then
  echo "dnsproxy failed to start (is something else already using port 53?):" >&2
  journalctl -u "$SERVICE" -n 15 --no-pager >&2 || true
  exit 1
fi
SWAPPING=0

# The new service works: now drop the old cloudflared service.
# Only its service is removed: /usr/local/bin/cloudflared may be used by other things (e.g. Cloudflare Tunnel).
if [ -f "$CF_UNIT" ]; then
  echo "Removing the old cloudflared DNS service (the cloudflared binary is left in place)..."
  systemctl disable cloudflared-dns >/dev/null 2>&1 || true
  rm -f "$CF_UNIT"
  systemctl daemon-reload
fi

echo "${safeName} DoH/DoT Proxy ($TAG) installed successfully."
echo "Please change your system DNS to 127.0.0.1"
echo "Uninstall: sudo systemctl disable --now $SERVICE && sudo rm -rf $DIR /etc/systemd/system/$SERVICE.service"
if [ -n "$CONFIG_NOTE" ]; then echo "$CONFIG_NOTE"; fi
`;
}
