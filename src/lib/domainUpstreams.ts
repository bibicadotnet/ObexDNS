/**
 * @file domainUpstreams.ts
 * @description Per-domain upstream routing ("Domain Upstreams"), modelled on AdGuard Home's
 * "Specifying upstreams for domains".
 *
 * Settings store one rule per line (`ProfileSettings.domain_upstreams: string[]`):
 *
 *   [/netflix.com/]tls://1.1.1.1              netflix.com and all of its subdomains
 *   [/a.com/b.com/]https://dns.example/dns-query   several domains on one line
 *   [/*.example.com/]tls://dns.example        subdomains only, NOT example.com itself
 *   [/example.com/]#                          use the default upstream (carves an exception out of a broader rule)
 *   [//]tls://dns.example                     unqualified names only (no dots, e.g. "myhost")
 *   # comment                                 "#" or "!" at the start of a line
 *
 * Upstreams are limited to DoH (https://) and DoT (tls:// or dot://), exactly like the main
 * "Upstream Services" setting, and exactly one upstream per rule.
 *
 * Precedence: the most specific domain wins. When both `[/host.com/]` and `[/*.host.com/]`
 * exist, host.com itself uses the first and its subdomains use the second.
 * DS queries follow the RFC 4035 delegation assumption: they are routed by the parent zone.
 *
 * The matcher is pure and allocation-free per query (Map lookups, O(labels)).
 */

/**
 * Built-in limits, enforced by the settings API so a profile's settings JSON stays small.
 * Operators can change them with DOMAIN_UPSTREAMS_MAX_LINES / _MAX_LINE_LENGTH / _MAX_DOMAINS / _MAX_UPSTREAMS (see getDomainUpstreamLimits).
 */
export const DOMAIN_UPSTREAM_LIMITS = {
  /** Total lines, comments and blank lines included. */
  maxLines: 100,
  /** Characters per line (comments included), so a single huge line cannot bypass the other limits. */
  maxLineLength: 4096,
  /** Total domains over all rules (`[/a.com/b.com/]` is 2, `*.a.com` is 1). */
  maxDomains: 200,
  /** Distinct upstream URLs (each one is SSRF-checked and probed when it is new). */
  maxUpstreams: 5,
} as const;

export interface DomainUpstreamLimits {
  maxLines: number;
  maxLineLength: number;
  maxDomains: number;
  maxUpstreams: number;
}

export interface DomainUpstreamLimitsEnv {
  DOMAIN_UPSTREAMS_MAX_LINES?: string | number;
  DOMAIN_UPSTREAMS_MAX_LINE_LENGTH?: string | number;
  DOMAIN_UPSTREAMS_MAX_DOMAINS?: string | number;
  DOMAIN_UPSTREAMS_MAX_UPSTREAMS?: string | number;
}

/** A limit from the environment: a whole number >= 1, otherwise the built-in default. */
function limitFromEnv(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

/** Effective limits: the built-in defaults, overridden by the DOMAIN_UPSTREAMS_MAX_* environment variables. */
export function getDomainUpstreamLimits(env?: DomainUpstreamLimitsEnv | null): DomainUpstreamLimits {
  return {
    maxLines: limitFromEnv(env?.DOMAIN_UPSTREAMS_MAX_LINES, DOMAIN_UPSTREAM_LIMITS.maxLines),
    maxLineLength: limitFromEnv(env?.DOMAIN_UPSTREAMS_MAX_LINE_LENGTH, DOMAIN_UPSTREAM_LIMITS.maxLineLength),
    maxDomains: limitFromEnv(env?.DOMAIN_UPSTREAMS_MAX_DOMAINS, DOMAIN_UPSTREAM_LIMITS.maxDomains),
    maxUpstreams: limitFromEnv(env?.DOMAIN_UPSTREAMS_MAX_UPSTREAMS, DOMAIN_UPSTREAM_LIMITS.maxUpstreams),
  };
}

/** Same schemes a user may type for the main upstream: DoH and DoT (RFC 7858). */
const UPSTREAM_SCHEME = /^(https|tls|dot):\/\//;
const MAX_UPSTREAM_LENGTH = 2048;
const DEFAULT_UPSTREAM_MARKER = "#";
const HOST_LABEL = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;

export type DomainUpstreamKind = "sub" | "wild" | "unqualified";

export interface DomainUpstreamEntry {
  /** 1-based line number in the stored lines (matches the textarea). */
  line: number;
  kind: DomainUpstreamKind;
  /** Lower-case domain without trailing dot; empty for "unqualified". */
  domain: string;
  /** Upstream URL, or null when the rule says "use the default upstream" (#). */
  upstream: string | null;
}

export interface DomainUpstreamError {
  line: number;
  message: string;
}

export interface ParsedDomainUpstreams {
  entries: DomainUpstreamEntry[];
  errors: DomainUpstreamError[];
  /** Distinct upstream URLs in first-seen order (the "#" marker is not included). */
  upstreams: string[];
  /** Number of domain entries (the unqualified entry counts as one). */
  domainCount: number;
}

type DomainToken =
  | { ok: true; kind: DomainUpstreamKind; domain: string }
  | { ok: false; message: string };

function parseDomainToken(rawToken: string): DomainToken {
  let token = rawToken.trim().toLowerCase();
  if (token === "") return { ok: true, kind: "unqualified", domain: "" };

  let kind: DomainUpstreamKind = "sub";
  if (token.startsWith("*.")) {
    kind = "wild";
    token = token.slice(2);
  }
  token = token.replace(/\.+$/, "");

  if (!token) return { ok: false, message: `Invalid domain "${rawToken.trim()}".` };
  if (/[^\x00-\x7f]/.test(token)) {
    return { ok: false, message: `Domain "${rawToken.trim()}" must be ASCII (use punycode, e.g. xn--...).` };
  }
  if (token.length > 253) return { ok: false, message: `Domain "${rawToken.trim()}" is too long.` };
  if (token.includes("*")) {
    return { ok: false, message: `Wildcard is only allowed as a leading "*." (got "${rawToken.trim()}").` };
  }
  for (const label of token.split(".")) {
    if (label.length === 0 || label.length > 63 || !HOST_LABEL.test(label)) {
      return { ok: false, message: `Invalid domain "${rawToken.trim()}".` };
    }
  }
  return { ok: true, kind, domain: token };
}

type UpstreamValue = { ok: true; upstream: string | null } | { ok: false; message: string };

function parseUpstreamValue(raw: string): UpstreamValue {
  const value = raw.trim();
  if (!value) return { ok: false, message: "Missing upstream after the domain list." };
  if (value === DEFAULT_UPSTREAM_MARKER) return { ok: true, upstream: null };
  if (/\s/.test(value)) return { ok: false, message: "Only one upstream per rule is supported." };
  if (value.length > MAX_UPSTREAM_LENGTH) return { ok: false, message: "Upstream is too long." };
  if (!UPSTREAM_SCHEME.test(value)) {
    return {
      ok: false,
      message: `Invalid upstream "${value}". Only DoH (https://) and DoT (tls://) are supported.`,
    };
  }
  try {
    const host = new URL(value.replace(/^(tls|dot):\/\//, "https://")).hostname;
    if (!host) throw new Error("no host");
  } catch {
    return { ok: false, message: `Invalid upstream URL "${value}".` };
  }
  return { ok: true, upstream: value };
}

/**
 * Parses stored lines. Never throws: invalid lines are reported in `errors` and skipped,
 * so the matcher built from a partially valid set still works.
 */
export function parseDomainUpstreamLines(lines: readonly string[]): ParsedDomainUpstreams {
  const entries: DomainUpstreamEntry[] = [];
  const errors: DomainUpstreamError[] = [];
  const upstreams: string[] = [];
  const seenUpstream = new Set<string>();
  const seenDomain = new Map<string, number>();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = typeof lines[i] === "string" ? lines[i].trim() : "";
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;

    if (!line.startsWith("[/")) {
      errors.push({ line: lineNo, message: 'Rule must look like [/domain/]upstream (or start with "#" for a comment).' });
      continue;
    }
    const close = line.indexOf("/]", 2);
    if (close === -1) {
      errors.push({ line: lineNo, message: 'Missing closing "/]" in the domain list.' });
      continue;
    }

    const upstream = parseUpstreamValue(line.slice(close + 2));
    if (!upstream.ok) {
      errors.push({ line: lineNo, message: upstream.message });
      continue;
    }

    const tokens = line.slice(2, close).split("/");
    const lineEntries: DomainUpstreamEntry[] = [];
    let lineFailed = false;
    for (const rawToken of tokens) {
      const parsed = parseDomainToken(rawToken);
      if (!parsed.ok) {
        errors.push({ line: lineNo, message: parsed.message });
        lineFailed = true;
        break;
      }
      const key = `${parsed.kind}|${parsed.domain}`;
      const firstLine = seenDomain.get(key);
      if (firstLine !== undefined) {
        const shown = parsed.kind === "unqualified" ? "[//]" : parsed.kind === "wild" ? `*.${parsed.domain}` : parsed.domain;
        errors.push({ line: lineNo, message: `Duplicate rule for ${shown} (already on line ${firstLine}).` });
        lineFailed = true;
        break;
      }
      seenDomain.set(key, lineNo);
      lineEntries.push({ line: lineNo, kind: parsed.kind, domain: parsed.domain, upstream: upstream.upstream });
    }
    if (lineFailed) continue;

    entries.push(...lineEntries);
    if (upstream.upstream && !seenUpstream.has(upstream.upstream)) {
      seenUpstream.add(upstream.upstream);
      upstreams.push(upstream.upstream);
    }
  }

  return { entries, errors, upstreams, domainCount: entries.length };
}

export class DomainUpstreamMatcher {
  /** domain -> upstream; applies to the domain and all subdomains. null = default upstream. */
  private readonly sub = new Map<string, string | null>();
  /** domain -> upstream; applies to strict subdomains only. */
  private readonly wild = new Map<string, string | null>();
  /** undefined = no `[//]` rule. */
  private unqualified: string | null | undefined;

  constructor(entries: readonly DomainUpstreamEntry[]) {
    for (const e of entries) {
      if (e.kind === "sub") this.sub.set(e.domain, e.upstream);
      else if (e.kind === "wild") this.wild.set(e.domain, e.upstream);
      else this.unqualified = e.upstream;
    }
  }

  get isEmpty(): boolean {
    return this.sub.size === 0 && this.wild.size === 0 && this.unqualified === undefined;
  }

  /**
   * Returns the upstream URL for the queried name, or null when the default upstream applies
   * (no rule matched, or the winning rule is "#").
   */
  match(name: string, qtype?: string): string | null {
    if (this.isEmpty) return null;
    let d = name.toLowerCase().replace(/\.+$/, "");
    if (!d) return null;

    // RFC 4035: a DS record lives in the parent zone, so route it like the parent name.
    if (qtype === "DS") {
      const dot = d.indexOf(".");
      if (dot === -1) return null;
      d = d.slice(dot + 1);
    }

    const self = this.sub.get(d);
    if (self !== undefined) return self;

    // Walk the strict ancestors, most specific first. At one level "*.x" (subdomains only)
    // is checked before "x" because the queried name is below that level.
    let parent = d;
    for (;;) {
      const dot = parent.indexOf(".");
      if (dot === -1) break;
      parent = parent.slice(dot + 1);
      const w = this.wild.get(parent);
      if (w !== undefined) return w;
      const s = this.sub.get(parent);
      if (s !== undefined) return s;
    }

    // Unqualified rule: only for single-label names.
    if (!d.includes(".") && this.unqualified !== undefined) return this.unqualified;
    return null;
  }
}

// The lines array comes from the per-profile cached settings, so its identity is stable between queries.
const matcherCache = new WeakMap<readonly string[], DomainUpstreamMatcher | null>();

export function getDomainUpstreamMatcher(lines: readonly string[] | undefined | null): DomainUpstreamMatcher | null {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const cached = matcherCache.get(lines);
  if (cached !== undefined) return cached;
  const matcher = new DomainUpstreamMatcher(parseDomainUpstreamLines(lines).entries);
  const result = matcher.isEmpty ? null : matcher;
  matcherCache.set(lines, result);
  return result;
}

/**
 * Picks the upstream a profile's rules assign to a queried name.
 * @returns The upstream URL, or null to use the profile's default upstream.
 */
export function selectDomainUpstream(
  lines: readonly string[] | undefined | null,
  name: string,
  qtype?: string
): string | null {
  const matcher = getDomainUpstreamMatcher(lines);
  return matcher ? matcher.match(name, qtype) : null;
}
