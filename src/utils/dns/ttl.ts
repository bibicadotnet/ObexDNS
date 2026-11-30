/**
 * @file ttl.ts
 * @description Counts down the record TTLs of an answer served from the DNS cache.
 */

import { skipName, skipRR } from "./injectEcs";

/** EDNS pseudo-record: its TTL field holds flags and the extended RCODE, not a lifetime. */
const OPT_TYPE = 41;

/**
 * Lowers the TTL of every record (answer, authority and additional sections) by `elapsedSec`, in place.
 * A record that had time left never goes below 1; a TTL of 0 stays 0.
 *
 * @param message - Wire-format DNS answer. Pass a copy: it is modified.
 * @param elapsedSec - Whole seconds the answer has spent in the cache.
 * @param keepRecords - Number of leading records left untouched (Infinity = all of them).
 * @returns The smallest new TTL among the changed answer-section records, or undefined if none was changed.
 */
export function ageRecordTtls(message: Uint8Array, elapsedSec: number, keepRecords = 0): number | undefined {
  if (message.length < 12) return undefined;
  const qdCount = (message[4] << 8) | message[5];
  const anCount = (message[6] << 8) | message[7];
  const total = anCount + ((message[8] << 8) | message[9]) + ((message[10] << 8) | message[11]);

  let offset = 12;
  for (let i = 0; i < qdCount; i++) {
    offset = skipName(message, offset);
    if (offset === -1 || offset + 4 > message.length) return undefined;
    offset += 4; // QTYPE + QCLASS
  }

  let smallest: number | undefined;
  for (let i = 0; i < total; i++) {
    const end = skipRR(message, offset);
    if (end === -1) break; // truncated or malformed: leave the rest as it is
    if (i >= keepRecords) {
      const fixed = skipName(message, offset); // TYPE(2) CLASS(2) TTL(4) follow the owner name
      if (((message[fixed] << 8) | message[fixed + 1]) !== OPT_TYPE) {
        const at = fixed + 4;
        const ttl = ((message[at] << 24) | (message[at + 1] << 16) | (message[at + 2] << 8) | message[at + 3]) >>> 0;
        const left = ttl > elapsedSec ? ttl - elapsedSec : Math.min(ttl, 1);
        message[at] = left >>> 24;
        message[at + 1] = (left >>> 16) & 0xff;
        message[at + 2] = (left >>> 8) & 0xff;
        message[at + 3] = left & 0xff;
        if (i < anCount && (smallest === undefined || left < smallest)) smallest = left;
      }
    }
    offset = end;
  }
  return smallest;
}
