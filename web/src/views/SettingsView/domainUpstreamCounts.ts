/**
 * Display-only counts for Domain Upstreams. This mirrors the validity rules of the server's parser
 * (src/lib/domainUpstreams.ts: parseDomainUpstreamLines), so what the user sees while typing is what the
 * server will count; the web project cannot import from src/. The server stays the only real validation.
 * Keep the two in sync when the syntax changes.
 */

const UPSTREAM_SCHEME = /^(https|tls|dot):\/\//;
const HOST_LABEL = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;
const MAX_UPSTREAM_LENGTH = 2048;

export interface DomainUpstreamCounts {
  /** All lines, comments and blank lines included (what the server's line limit counts). */
  lines: number;
  /** Valid domain entries: `[/a.com/b.com/]` is 2, `*.a.com` is 1, `[//]` is 1. */
  domains: number;
  /** Distinct upstream URLs of valid rules; the "#" marker is not an upstream. */
  upstreams: number;
  /** Non-comment lines the server would reject (bad syntax, domain, upstream or duplicate). */
  invalid: number;
}

/** Normalized key of one domain token, or null when it is not a valid domain. */
function domainKey(rawToken: string): string | null {
  let token = rawToken.trim().toLowerCase();
  if (token === "") return "unqualified|";
  let kind = "sub";
  if (token.startsWith("*.")) {
    kind = "wild";
    token = token.slice(2);
  }
  token = token.replace(/\.+$/, "");
  if (!token || /[^\x00-\x7f]/.test(token) || token.length > 253 || token.includes("*")) return null;
  for (const label of token.split(".")) {
    if (label.length === 0 || label.length > 63 || !HOST_LABEL.test(label)) return null;
  }
  return `${kind}|${token}`;
}

/** The upstream of a rule: undefined = invalid, null = "#" (default upstream), string = the URL. */
function upstreamValue(raw: string): string | null | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  if (value === "#") return null;
  if (/\s/.test(value) || value.length > MAX_UPSTREAM_LENGTH || !UPSTREAM_SCHEME.test(value)) return undefined;
  try {
    if (!new URL(value.replace(/^(tls|dot):\/\//, "https://")).hostname) return undefined;
  } catch {
    return undefined;
  }
  return value;
}

export function countDomainUpstreams(lines: readonly string[]): DomainUpstreamCounts {
  let domains = 0;
  let invalid = 0;
  const upstreams = new Set<string>();
  const seen = new Set<string>();

  for (const raw of lines) {
    const line = typeof raw === "string" ? raw.trim() : "";
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;

    const close = line.startsWith("[/") ? line.indexOf("/]", 2) : -1;
    const upstream = close === -1 ? undefined : upstreamValue(line.slice(close + 2));
    if (close === -1 || upstream === undefined) {
      invalid++;
      continue;
    }

    // Like the server, a line is all-or-nothing: one bad or duplicate domain rejects the whole line.
    const keys: string[] = [];
    let ok = true;
    for (const token of line.slice(2, close).split("/")) {
      const key = domainKey(token);
      if (key === null || seen.has(key) || keys.includes(key)) {
        ok = false;
        break;
      }
      keys.push(key);
    }
    if (!ok) {
      invalid++;
      continue;
    }

    keys.forEach((k) => seen.add(k));
    domains += keys.length;
    if (upstream) upstreams.add(upstream);
  }

  return { lines: lines.length, domains, upstreams: upstreams.size, invalid };
}
