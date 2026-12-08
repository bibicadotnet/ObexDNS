/**
 * @file markTable.ts
 * @description Compact, zero-GC slab-allocated TypedArray hash table with Clock eviction
 * for `blockLogMarks` (17 B/slot) and `passLogMarks` (25 B/slot).
 *
 * Memory grows lazily in 1024-slot slabs (~17 KB or ~25 KB per slab) as traffic touches
 * distinct entries, instead of allocating JS strings and objects per mark.
 */

const SLAB_SHIFT = 10;
const SLAB_SIZE = 1 << SLAB_SHIFT; // 1024 slots per slab
const SLAB_MASK = SLAB_SIZE - 1;

const BUCKET_EMPTY = -1;
const FREE_NONE = 0xffffffff;

const STATE_EMPTY = 0;
const STATE_OCCUPIED = 1;
const STATE_REFERENCED = 2;

const MIN_BUCKETS = 2048;
const MAX_CLOCK_SCAN = 64;

interface MarkSlab {
  keyLo: Uint32Array;
  keyHi: Uint32Array;
  ts: Uint32Array;
  profileId: Uint32Array;
  state: Uint8Array;
  fpLo: Uint32Array | null;
  fpHi: Uint32Array | null;
}

export interface SlabMarkTableOptions {
  maxEntries: number;
  withFingerprint: boolean;
}

/**
 * Reusable 64-bit hash output buffer to avoid tuple allocation on the hot path.
 * Safe because JS execution is single-threaded and callers read immediately.
 */
let outLo = 0;
let outHi = 0;

function mixString(h1: number, h2: number, s: string, lowercase: boolean): [number, number] {
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (lowercase && c >= 65 && c <= 90) c += 32;
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  return [h1, h2];
}

function finalizeHash64(h1: number, h2: number): void {
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  outLo = h1 >>> 0;
  outHi = h2 >>> 0;
}

/** Computes a 64-bit hash into `(outLo, outHi)` without allocating strings. */
function hashKeyParts(profileId: string, domain: string, accessPointId?: string, recordType?: string): void {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;

  [h1, h2] = mixString(h1, h2, profileId, false);
  h1 = Math.imul(h1 ^ 1, 2654435761);
  h2 = Math.imul(h2 ^ 1, 1597334677);

  if (accessPointId) {
    [h1, h2] = mixString(h1, h2, accessPointId, false);
  }
  h1 = Math.imul(h1 ^ 1, 2654435761);
  h2 = Math.imul(h2 ^ 1, 1597334677);

  if (recordType) {
    [h1, h2] = mixString(h1, h2, recordType, false);
  }
  h1 = Math.imul(h1 ^ 1, 2654435761);
  h2 = Math.imul(h2 ^ 1, 1597334677);

  [h1, h2] = mixString(h1, h2, domain, true);
  finalizeHash64(h1, h2);
}

function hashFingerprint64(fp: string): [number, number] {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  [h1, h2] = mixString(h1, h2, fp, false);
  finalizeHash64(h1, h2);
  return [outLo, outHi];
}

function nextPow2(n: number): number {
  let p = MIN_BUCKETS;
  while (p < n) p <<= 1;
  return p;
}

export class SlabMarkTable {
  private maxEntries: number;
  private readonly withFingerprint: boolean;

  private slabs: MarkSlab[] = [];
  private buckets: Int32Array | null = null;
  private bucketMask = 0;

  private allocatedSlots = 0;
  private activeCount = 0;
  private freeHead = -1;
  private clockHand = 0;

  private profileToId = new Map<string, number>();
  private nextProfileId = 1;

  constructor(opts: SlabMarkTableOptions) {
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries));
    this.withFingerprint = opts.withFingerprint;
  }

  get size(): number {
    return this.activeCount;
  }

  getMaxEntries(): number {
    return this.maxEntries;
  }

  setMaxEntries(entries: number): void {
    const next = Math.floor(entries);
    if (!Number.isFinite(next) || next <= 0 || next === this.maxEntries) return;
    if (next < this.maxEntries && this.activeCount > 0) {
      // Rebuild into a fresh table preserving newest/referenced entries up to `next`.
      const saved: Array<{ kLo: number; kHi: number; ts: number; pid: number; fpLo: number; fpHi: number }> = [];
      for (let s = 0; s < this.allocatedSlots; s++) {
        const slab = this.slabs[s >>> SLAB_SHIFT];
        const off = s & SLAB_MASK;
        if ((slab.state[off] & STATE_OCCUPIED) === 0) continue;
        saved.push({
          kLo: slab.keyLo[off],
          kHi: slab.keyHi[off],
          ts: slab.ts[off],
          pid: slab.profileId[off],
          fpLo: slab.fpLo ? slab.fpLo[off] : 0,
          fpHi: slab.fpHi ? slab.fpHi[off] : 0
        });
      }
      const start = Math.max(0, saved.length - next);
      const oldProfiles = new Map(this.profileToId);
      const oldNextPid = this.nextProfileId;
      this.clear();
      this.profileToId = oldProfiles;
      this.nextProfileId = oldNextPid;
      this.maxEntries = next;
      for (let i = start; i < saved.length; i++) {
        const item = saved[i];
        this.insertRaw(item.kLo, item.kHi, item.ts, item.pid, item.fpLo, item.fpHi);
      }
      return;
    }
    if (this.allocatedSlots > next) this.clear();
    this.maxEntries = next;
  }

  clear(): void {
    this.slabs = [];
    this.buckets = null;
    this.bucketMask = 0;
    this.allocatedSlots = 0;
    this.activeCount = 0;
    this.freeHead = -1;
    this.clockHand = 0;
    this.profileToId.clear();
    this.nextProfileId = 1;
  }

  /** Iterates live `{ ts }` values (used by tests). */
  *values(): IterableIterator<{ ts: number }> {
    for (let s = 0; s < this.allocatedSlots; s++) {
      const slab = this.slabs[s >>> SLAB_SHIFT];
      const off = s & SLAB_MASK;
      if ((slab.state[off] & STATE_OCCUPIED) !== 0) {
        yield { ts: slab.ts[off] };
      }
    }
  }

  has(profileId: string, domain: string, accessPointId?: string, recordType?: string): boolean {
    if (this.activeCount === 0 || !this.buckets) return false;
    hashKeyParts(profileId, domain, accessPointId, recordType);
    const slot = this.findSlot(outLo, outHi);
    if (slot < 0) return false;
    const slab = this.slabs[slot >>> SLAB_SHIFT];
    slab.state[slot & SLAB_MASK] |= STATE_REFERENCED;
    return true;
  }

  /** Sets a mark by composite `"profileId:domain"` key (compatibility helper for tests). */
  set(compositeKey: string, ts: number): this {
    const colon = compositeKey.indexOf(':');
    const profileId = colon >= 0 ? compositeKey.slice(0, colon) : '';
    const domain = colon >= 0 ? compositeKey.slice(colon + 1) : compositeKey;
    this.setMark(profileId, domain, ts);
    return this;
  }

  setMark(profileId: string, domain: string, ts: number, accessPointId?: string, recordType?: string, fp?: string): void {
    hashKeyParts(profileId, domain, accessPointId, recordType);
    const kLo = outLo;
    const kHi = outHi;
    const pid = this.internProfile(profileId);
    let fpLo = 0;
    let fpHi = 0;
    if (this.withFingerprint && fp !== undefined) {
      [fpLo, fpHi] = hashFingerprint64(fp);
    }
    this.insertRaw(kLo, kHi, ts >>> 0, pid, fpLo, fpHi);
  }

  /**
   * Atomically checks and claims a PASS mark.
   * Returns `{ duplicate: true }` if `fp` matches the current mark; otherwise writes the new mark.
   */
  claimPass(
    profileId: string,
    accessPointId: string | undefined,
    recordType: string,
    domain: string,
    fp: string,
    ts: number
  ): { duplicate: boolean; release: () => void } {
    hashKeyParts(profileId, domain, accessPointId, recordType);
    const kLo = outLo;
    const kHi = outHi;
    const [fpLo, fpHi] = hashFingerprint64(fp);

    if (this.activeCount > 0 && this.buckets) {
      const existing = this.findSlot(kLo, kHi);
      if (existing >= 0) {
        const slab = this.slabs[existing >>> SLAB_SHIFT];
        const off = existing & SLAB_MASK;
        slab.state[off] |= STATE_REFERENCED;
        if (slab.fpLo![off] === fpLo && slab.fpHi![off] === fpHi) {
          return { duplicate: true, release: () => {} };
        }
      }
    }

    const pid = this.internProfile(profileId);
    const tsU32 = ts >>> 0;
    this.insertRaw(kLo, kHi, tsU32, pid, fpLo, fpHi);

    return {
      duplicate: false,
      release: () => {
        if (this.activeCount === 0 || !this.buckets) return;
        const bIdx = this.findBucketIndex(kLo, kHi);
        if (bIdx < 0) return;
        const s = this.buckets[bIdx];
        const slab = this.slabs[s >>> SLAB_SHIFT];
        const off = s & SLAB_MASK;
        if (slab.ts[off] === tsU32 && slab.fpLo![off] === fpLo && slab.fpHi![off] === fpHi) {
          this.deleteSlotAtBucket(s, bIdx);
        }
      }
    };
  }

  delete(profileId: string, domain: string, accessPointId?: string, recordType?: string, expectedTs?: number): boolean {
    if (this.activeCount === 0 || !this.buckets) return false;
    hashKeyParts(profileId, domain, accessPointId, recordType);
    const bIdx = this.findBucketIndex(outLo, outHi);
    if (bIdx < 0) return false;
    const s = this.buckets[bIdx];
    if (expectedTs !== undefined) {
      const slab = this.slabs[s >>> SLAB_SHIFT];
      if (slab.ts[s & SLAB_MASK] !== (expectedTs >>> 0)) return false;
    }
    this.deleteSlotAtBucket(s, bIdx);
    return true;
  }

  clearFor(profileIdsOrCutoffs: Set<string> | string[] | Record<string, number>, before?: number): void {
    if (this.activeCount === 0 || !this.buckets) return;
    // Value in `cutoffs`: -1 means drop all marks of that profile; >= 0 means drop marks with ts < cutoff.
    const cutoffs = new Map<number, number>();
    if (Array.isArray(profileIdsOrCutoffs) || profileIdsOrCutoffs instanceof Set) {
      const cutoff = before !== undefined ? before >>> 0 : -1;
      for (const p of profileIdsOrCutoffs) {
        const id = this.profileToId.get(p);
        if (id !== undefined) cutoffs.set(id, cutoff);
      }
    } else {
      for (const [p, rawCutoff] of Object.entries(profileIdsOrCutoffs)) {
        const id = this.profileToId.get(p);
        if (id !== undefined) cutoffs.set(id, rawCutoff >>> 0);
      }
    }
    if (cutoffs.size === 0) return;

    for (let s = 0; s < this.allocatedSlots; s++) {
      const slab = this.slabs[s >>> SLAB_SHIFT];
      const off = s & SLAB_MASK;
      if ((slab.state[off] & STATE_OCCUPIED) === 0) continue;
      const cutoff = cutoffs.get(slab.profileId[off]);
      if (cutoff === undefined) continue;
      if (cutoff !== -1 && slab.ts[off] >= cutoff) continue;

      const bIdx = this.findBucketIndex(slab.keyLo[off], slab.keyHi[off]);
      if (bIdx >= 0) {
        this.deleteSlotAtBucket(s, bIdx);
      }
    }
  }

  private internProfile(profileId: string): number {
    let id = this.profileToId.get(profileId);
    if (id === undefined) {
      id = this.nextProfileId++;
      this.profileToId.set(profileId, id);
    }
    return id;
  }

  private ensureBucketsForInsert(): void {
    if (!this.buckets) {
      const initial = Math.min(nextPow2(Math.ceil(this.maxEntries / 0.7)), MIN_BUCKETS);
      const cap = Math.max(MIN_BUCKETS, initial);
      this.buckets = new Int32Array(cap);
      this.buckets.fill(BUCKET_EMPTY);
      this.bucketMask = cap - 1;
      return;
    }

    if ((this.activeCount + 1) * 4 >= this.buckets.length * 3) {
      const maxBuckets = nextPow2(Math.ceil(this.maxEntries / 0.7));
      if (this.buckets.length < maxBuckets) {
        this.rehash(Math.min(maxBuckets, this.buckets.length * 2));
      }
    }
  }

  private rehash(newCap: number): void {
    const next = new Int32Array(newCap);
    next.fill(BUCKET_EMPTY);
    const mask = newCap - 1;

    for (let s = 0; s < this.allocatedSlots; s++) {
      const slab = this.slabs[s >>> SLAB_SHIFT];
      const off = s & SLAB_MASK;
      if ((slab.state[off] & STATE_OCCUPIED) === 0) continue;
      let idx = slab.keyLo[off] & mask;
      while (next[idx] !== BUCKET_EMPTY) {
        idx = (idx + 1) & mask;
      }
      next[idx] = s;
    }

    this.buckets = next;
    this.bucketMask = mask;
  }

  private findBucketIndex(kLo: number, kHi: number): number {
    const buckets = this.buckets!;
    const mask = this.bucketMask;
    let idx = kLo & mask;
    while (true) {
      const entry = buckets[idx];
      if (entry === BUCKET_EMPTY) return -1;
      const slab = this.slabs[entry >>> SLAB_SHIFT];
      const off = entry & SLAB_MASK;
      if (slab.keyLo[off] === kLo && slab.keyHi[off] === kHi) {
        return idx;
      }
      idx = (idx + 1) & mask;
    }
  }

  private findSlot(kLo: number, kHi: number): number {
    const bIdx = this.findBucketIndex(kLo, kHi);
    return bIdx >= 0 ? this.buckets![bIdx] : -1;
  }

  /** Backward-shift deletion in linear probing: keeps zero tombstones. */
  private removeBucket(bIdx: number): void {
    const buckets = this.buckets!;
    const mask = this.bucketMask;
    let hole = bIdx;
    let next = (hole + 1) & mask;
    while (buckets[next] !== BUCKET_EMPTY) {
      const slot = buckets[next];
      const slab = this.slabs[slot >>> SLAB_SHIFT];
      const home = slab.keyLo[slot & SLAB_MASK] & mask;
      if (((hole - home) & mask) < ((next - home) & mask)) {
        buckets[hole] = slot;
        hole = next;
      }
      next = (next + 1) & mask;
    }
    buckets[hole] = BUCKET_EMPTY;
  }

  private deleteSlotAtBucket(s: number, bIdx: number): void {
    const slab = this.slabs[s >>> SLAB_SHIFT];
    const off = s & SLAB_MASK;
    slab.state[off] = STATE_EMPTY;
    slab.keyLo[off] = this.freeHead === -1 ? FREE_NONE : this.freeHead >>> 0;
    this.freeHead = s;

    this.removeBucket(bIdx);
    this.activeCount--;
  }

  private allocSlab(): MarkSlab {
    return {
      keyLo: new Uint32Array(SLAB_SIZE),
      keyHi: new Uint32Array(SLAB_SIZE),
      ts: new Uint32Array(SLAB_SIZE),
      profileId: new Uint32Array(SLAB_SIZE),
      state: new Uint8Array(SLAB_SIZE),
      fpLo: this.withFingerprint ? new Uint32Array(SLAB_SIZE) : null,
      fpHi: this.withFingerprint ? new Uint32Array(SLAB_SIZE) : null
    };
  }

  private allocSlot(): { slot: number; evicted: boolean } {
    if (this.freeHead !== -1) {
      const s = this.freeHead;
      const next = this.slabs[s >>> SLAB_SHIFT].keyLo[s & SLAB_MASK];
      this.freeHead = next === FREE_NONE ? -1 : next;
      return { slot: s, evicted: false };
    }

    if (this.allocatedSlots < this.maxEntries) {
      const s = this.allocatedSlots++;
      const slabIdx = s >>> SLAB_SHIFT;
      if (slabIdx >= this.slabs.length) {
        this.slabs.push(this.allocSlab());
      }
      return { slot: s, evicted: false };
    }

    // Table is full: bounded Clock eviction (O(1) capped at MAX_CLOCK_SCAN steps).
    const total = this.allocatedSlots;
    const scanLimit = Math.min(total, MAX_CLOCK_SCAN);
    let fallback = -1;
    for (let i = 0; i < scanLimit; i++) {
      const s = this.clockHand;
      this.clockHand = s + 1 >= total ? 0 : s + 1;
      const slab = this.slabs[s >>> SLAB_SHIFT];
      const off = s & SLAB_MASK;
      const st = slab.state[off];
      if ((st & STATE_OCCUPIED) === 0) continue;
      if ((st & STATE_REFERENCED) === 0) {
        this.evictSlot(s, slab, off);
        return { slot: s, evicted: true };
      }
      slab.state[off] = STATE_OCCUPIED;
      if (fallback < 0) fallback = s;
    }

    // All scanned entries were hot: force-evict the next occupied slot so eviction stays O(1).
    for (let i = 0; i < total; i++) {
      const s = this.clockHand;
      this.clockHand = s + 1 >= total ? 0 : s + 1;
      const slab = this.slabs[s >>> SLAB_SHIFT];
      const off = s & SLAB_MASK;
      if ((slab.state[off] & STATE_OCCUPIED) !== 0) {
        this.evictSlot(s, slab, off);
        return { slot: s, evicted: true };
      }
    }

    if (fallback >= 0) {
      const slab = this.slabs[fallback >>> SLAB_SHIFT];
      this.evictSlot(fallback, slab, fallback & SLAB_MASK);
      return { slot: fallback, evicted: true };
    }

    throw new Error('SlabMarkTable eviction failed');
  }

  private evictSlot(s: number, slab: MarkSlab, off: number): void {
    const bIdx = this.findBucketIndex(slab.keyLo[off], slab.keyHi[off]);
    if (bIdx >= 0) {
      this.removeBucket(bIdx);
    }
    slab.state[off] = STATE_EMPTY;
    this.activeCount--;
  }

  private insertRaw(kLo: number, kHi: number, ts: number, pid: number, fpLo: number, fpHi: number): void {
    this.ensureBucketsForInsert();
    const buckets = this.buckets!;
    const mask = this.bucketMask;

    let idx = kLo & mask;
    while (true) {
      const entry = buckets[idx];
      if (entry === BUCKET_EMPTY) break;
      const slab = this.slabs[entry >>> SLAB_SHIFT];
      const off = entry & SLAB_MASK;
      if (slab.keyLo[off] === kLo && slab.keyHi[off] === kHi) {
        slab.ts[off] = ts;
        slab.profileId[off] = pid;
        slab.state[off] = STATE_OCCUPIED | STATE_REFERENCED;
        if (this.withFingerprint) {
          slab.fpLo![off] = fpLo;
          slab.fpHi![off] = fpHi;
        }
        return;
      }
      idx = (idx + 1) & mask;
    }

    const { slot: s, evicted } = this.allocSlot();
    const slab = this.slabs[s >>> SLAB_SHIFT];
    const off = s & SLAB_MASK;
    slab.keyLo[off] = kLo;
    slab.keyHi[off] = kHi;
    slab.ts[off] = ts;
    slab.profileId[off] = pid;
    slab.state[off] = STATE_OCCUPIED;
    if (this.withFingerprint) {
      slab.fpLo![off] = fpLo;
      slab.fpHi![off] = fpHi;
    }

    // Backward-shift eviction may have shifted entries in this cluster, so re-locate the empty bucket.
    if (evicted) {
      idx = kLo & mask;
      while (buckets[idx] !== BUCKET_EMPTY) {
        idx = (idx + 1) & mask;
      }
    }
    buckets[idx] = s;
    this.activeCount++;
  }
}
