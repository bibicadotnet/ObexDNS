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
 * it differs every time. FAIL is never compared: every failure is logged (see recordFailure).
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
  reason?: string | null;
  upstream?: string | null;
  ecs?: string | null;
  /** One entry per answer record (its data), in any order. */
  answers: readonly string[];
}

export function buildLogFingerprint(parts: LogFingerprintParts): string {
  const answers = [...parts.answers].sort().join("\u0002");
  return [parts.action, parts.reason ?? "", parts.upstream ?? "", parts.ecs ?? "", answers].join("\u0001");
}
