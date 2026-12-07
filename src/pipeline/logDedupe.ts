/**
 * @file logDedupe.ts
 * @description Decides when a PASS resolution is a repeat of the one that was logged last.
 *
 * Only a cache miss is ever logged, but a domain with a short TTL (CDNs) is resolved again and again and every time
 * produced a row that said the same thing. A row is now written only when something it shows has changed; a repeat is
 * counted in the rollups exactly like a cache hit, so Analytics stays complete.
 *
 * The fingerprint holds what Log Details shows and the person debugging reads: action, reason, upstream, ECS and the
 * answer. The answer is compared as a set (the order of the records is not a change). Latency is not part of it, since
 * it differs every time. FAIL is never compared: every failure is logged (see recordFailure), and neither is a failure
 * reply of the upstream (SERVFAIL, REFUSED, truncated), which is logged as before.
 */

/** Values that switch the feature off (LOG_DEDUPE=false restores one row per cache miss). */
const OFF_VALUES = new Set(["0", "false", "off", "no"]);

export function isLogDedupeEnabled(env: unknown): boolean {
  const raw = (env as any)?.LOG_DEDUPE ?? (typeof process !== "undefined" ? process.env?.LOG_DEDUPE : undefined);
  if (raw === undefined || raw === null || raw === "") return true;
  return !OFF_VALUES.has(String(raw).trim().toLowerCase());
}

export interface LogFingerprintParts {
  action: string;
  /** DNS RCODE of the reply (0 NOERROR, 3 NXDOMAIN): an empty answer means different things for each. */
  rcode?: number;
  reason?: string | null;
  upstream?: string | null;
  ecs?: string | null;
  /** One entry per answer record (its data), in any order. */
  answers: readonly string[];
}

/** 53-bit string hash (cyrb53): a mark then costs a few bytes instead of a copy of the whole answer. */
function hash53(str: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * Compact fingerprint of one result. Two results get the same string when they show the same thing; the length of
 * the source text is part of it, which together with the 53-bit hash makes an accidental clash practically impossible.
 */
export function buildLogFingerprint(parts: LogFingerprintParts): string {
  const answers = [...parts.answers].sort().join("\u0002");
  const text = [parts.action, parts.rcode ?? 0, parts.reason ?? "", parts.upstream ?? "", parts.ecs ?? "", answers].join("\u0001");
  return `${text.length.toString(36)}.${hash53(text).toString(36)}`;
}
