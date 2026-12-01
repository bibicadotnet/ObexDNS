/**
 * @file authGuard.ts
 * @description In-process guards against parallel requests slipping past authentication limits.
 *
 * The Cache API offers no atomic operation, so "read, check, write" counters let every request of a parallel burst
 * read the same old value. Everything here takes its decision synchronously (before the first await), which closes
 * that gap within one process (Serverfull) / one isolate (Workers). Nothing waits on another request's promise.
 */

import { cacheUtils } from "../utils/cache";

/** A slot left behind by a request that was killed before releasing it expires after this long. */
const SLOT_STALE_MS = 30_000;
/** How long a used TOTP step is remembered; a code is accepted for at most 90s (current step ±1). */
const TOTP_USED_TTL_SEC = 180;

const slots = new Map<string, number>();

/** Claims `key`; false while another request holds it. */
export function acquireSlot(key: string): boolean {
  const now = Date.now();
  const expiresAt = slots.get(key);
  if (expiresAt !== undefined && expiresAt > now) return false;
  slots.set(key, now + SLOT_STALE_MS);
  return true;
}

export function releaseSlot(key: string): void {
  slots.delete(key);
}

/**
 * Runs `fn` only if no other verification with the same key is in progress, so each attempt sees the failure count
 * left by the previous one. A parallel request is answered with 429 and is not evaluated.
 */
export async function runOneAtATime(key: string, fn: () => Promise<Response>): Promise<Response> {
  if (!acquireSlot(key)) {
    return new Response("Another verification is already in progress. Please try again.", { status: 429 });
  }
  try {
    return await fn();
  } finally {
    releaseSlot(key);
  }
}

/**
 * Marks a TOTP time step as used by this user, shared by every flow that accepts a code (login, password reset,
 * re-authentication). Returns false when the code was already used.
 */
export async function consumeTotpStep(cache: Cache | null | undefined, userId: string, timeStep: number): Promise<boolean> {
  const key = `totp_used:${userId}:${timeStep}`;
  if (!acquireSlot(key)) return false;
  try {
    if (await cacheUtils.get(cache, key)) return false;
    await cacheUtils.set(cache, key, 1, TOTP_USED_TTL_SEC);
    return true;
  } finally {
    releaseSlot(key);
  }
}
