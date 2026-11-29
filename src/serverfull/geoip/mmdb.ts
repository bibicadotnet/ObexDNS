/**
 * @file mmdb.ts
 * @description Minimal reader for MaxMind DB files (.mmdb, format 2.0: https://maxmind.github.io/MaxMind-DB/), no dependency.
 *
 * Memory model: the file is never loaded as a whole. It is read in 4 KB blocks, only when a lookup touches them, into
 * buffers taken from a shared {@link BlockPool}. RAM therefore grows gradually with the traffic (at most the file size),
 * and when a database is replaced the old reader hands its buffers back to the pool for the new one: no second copy of
 * the database is ever held and nothing waits for the garbage collector.
 *
 * Lookups are synchronous (fs.readSync), so a reader can be swapped between two lookups without any locking.
 * Every read is bounds checked and decoding work is bounded, so a damaged file throws instead of looping.
 */

import fs from 'node:fs';
import { ipv4ToNumeric, ipv6ToBigInt } from '../../utils/cidr';

export const BLOCK_SIZE = 4096;

const METADATA_MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1');
const METADATA_MAX_BYTES = 128 * 1024;
const DATA_SEPARATOR_BYTES = 16;
/** Decoder limits recommended by the format specification. */
const MAX_DEPTH = 512;
const MAX_VALUES = 65536;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

// ─── Block pool ──────────────────────────────────────────────────────────────

/**
 * Fixed-size buffers carved from slabs. Slabs are allocated on demand and kept for the life of the pool;
 * released blocks are reused first, so memory stays at its high-water mark instead of piling up garbage.
 */
export class BlockPool {
  private readonly free: Buffer[] = [];
  private slabs = 0;

  constructor(private readonly blocksPerSlab = 256) {}

  acquire(): Buffer {
    if (this.free.length === 0) {
      const slab = Buffer.allocUnsafeSlow(this.blocksPerSlab * BLOCK_SIZE);
      this.slabs++;
      for (let i = this.blocksPerSlab - 1; i >= 0; i--) {
        this.free.push(slab.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE));
      }
    }
    return this.free.pop()!;
  }

  release(block: Buffer): void {
    this.free.push(block);
  }

  /** Total memory held by the pool. */
  get allocatedBytes(): number {
    return this.slabs * this.blocksPerSlab * BLOCK_SIZE;
  }

  get usedBlocks(): number {
    return this.slabs * this.blocksPerSlab - this.free.length;
  }
}

// ─── Byte sources ────────────────────────────────────────────────────────────

interface ByteSource {
  readonly length: number;
  /** Unsigned big-endian integer of `n` bytes (0..6). */
  uint(offset: number, n: number): number;
  /** A copy the caller owns. */
  copy(offset: number, n: number): Buffer;
  utf8(offset: number, n: number): string;
}

function checkRange(length: number, offset: number, n: number): void {
  if (offset < 0 || n < 0 || offset + n > length) throw new RangeError('MMDB: read outside the file (damaged database)');
}

class BufferSource implements ByteSource {
  constructor(private readonly buf: Buffer) {}
  get length(): number {
    return this.buf.length;
  }
  uint(offset: number, n: number): number {
    checkRange(this.buf.length, offset, n);
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + this.buf[offset + i];
    return v;
  }
  copy(offset: number, n: number): Buffer {
    checkRange(this.buf.length, offset, n);
    return Buffer.from(this.buf.subarray(offset, offset + n));
  }
  utf8(offset: number, n: number): string {
    checkRange(this.buf.length, offset, n);
    return this.buf.toString('utf8', offset, offset + n);
  }
}

/** The file on disk, cached block by block in buffers of the pool. */
class FileSource implements ByteSource {
  private blocks: Array<Buffer | undefined>;
  private closed = false;

  constructor(private readonly fd: number, readonly length: number, private readonly pool: BlockPool) {
    this.blocks = new Array(Math.ceil(length / BLOCK_SIZE));
  }

  private block(index: number): Buffer {
    const cached = this.blocks[index];
    if (cached !== undefined) return cached;
    if (this.closed) throw new Error('MMDB: reader is closed');
    const buf = this.pool.acquire();
    const start = index * BLOCK_SIZE;
    const want = Math.min(BLOCK_SIZE, this.length - start);
    try {
      let got = 0;
      while (got < want) {
        const n = fs.readSync(this.fd, buf, got, want - got, start + got);
        if (n <= 0) throw new Error('MMDB: file is shorter than expected');
        got += n;
      }
    } catch (err) {
      this.pool.release(buf);
      throw err;
    }
    this.blocks[index] = buf;
    return buf;
  }

  uint(offset: number, n: number): number {
    checkRange(this.length, offset, n);
    let index = Math.floor(offset / BLOCK_SIZE);
    let pos = offset - index * BLOCK_SIZE;
    let buf = n > 0 ? this.block(index) : undefined;
    let v = 0;
    for (let i = 0; i < n; i++) {
      if (pos === BLOCK_SIZE) {
        buf = this.block(++index);
        pos = 0;
      }
      v = v * 256 + buf![pos++];
    }
    return v;
  }

  copy(offset: number, n: number): Buffer {
    checkRange(this.length, offset, n);
    const out = Buffer.allocUnsafe(n);
    let done = 0;
    while (done < n) {
      const index = Math.floor((offset + done) / BLOCK_SIZE);
      const pos = offset + done - index * BLOCK_SIZE;
      const take = Math.min(BLOCK_SIZE - pos, n - done);
      this.block(index).copy(out, done, pos, pos + take);
      done += take;
    }
    return out;
  }

  utf8(offset: number, n: number): string {
    checkRange(this.length, offset, n);
    const index = Math.floor(offset / BLOCK_SIZE);
    const pos = offset - index * BLOCK_SIZE;
    if (n > 0 && pos + n <= BLOCK_SIZE) return this.block(index).toString('utf8', pos, pos + n);
    return this.copy(offset, n).toString('utf8');
  }

  /** Returns every buffer to the pool (immediately) and closes the file. */
  close(background: boolean): void {
    if (this.closed) return;
    this.closed = true;
    for (const b of this.blocks) if (b !== undefined) this.pool.release(b);
    this.blocks = [];
    if (background) fs.close(this.fd, () => {});
    else fs.closeSync(this.fd);
  }
}

// ─── Data section decoder ────────────────────────────────────────────────────

const T_POINTER = 1;
const T_STRING = 2;
const T_DOUBLE = 3;
const T_BYTES = 4;
const T_UINT16 = 5;
const T_UINT32 = 6;
const T_MAP = 7;
const T_INT32 = 8;
const T_UINT64 = 9;
const T_UINT128 = 10;
const T_ARRAY = 11;
const T_BOOLEAN = 14;
const T_FLOAT = 15;

interface Field {
  type: number;
  /** Payload bytes; element count for maps / arrays; the value for booleans; the target for pointers. */
  size: number;
  /** First byte after the control bytes. */
  offset: number;
}

interface Budget {
  values: number;
  bytes: number;
}

const newBudget = (): Budget => ({ values: MAX_VALUES, bytes: MAX_PAYLOAD_BYTES });

function spend(budget: Budget, bytes: number): void {
  if (--budget.values < 0 || (budget.bytes -= bytes) < 0) throw new Error('MMDB: record exceeds the decoder limits');
}

class Decoder {
  /**
   * @param base Pointers are relative to this offset.
   * @param end  Nothing may be read at or after this offset.
   */
  constructor(private readonly src: ByteSource, private readonly base: number, private readonly end: number) {}

  private uint(offset: number, n: number): number {
    if (offset + n > this.end) throw new RangeError('MMDB: value runs past its section');
    return this.src.uint(offset, n);
  }

  private field(offset: number): Field {
    const ctrl = this.uint(offset++, 1);
    let type = ctrl >> 5;
    if (type === T_POINTER) {
      const sizeClass = (ctrl >> 3) & 3;
      const n = sizeClass + 1;
      const raw = this.uint(offset, n);
      const high = ctrl & 7;
      let value: number;
      if (sizeClass === 0) value = high * 0x100 + raw;
      else if (sizeClass === 1) value = high * 0x10000 + raw + 2048;
      else if (sizeClass === 2) value = high * 0x1000000 + raw + 526336;
      else value = raw;
      return { type, size: this.base + value, offset: offset + n };
    }
    if (type === 0) type = this.uint(offset++, 1) + 7;
    let size = ctrl & 0x1f;
    if (size === 29) {
      size = 29 + this.uint(offset, 1);
      offset += 1;
    } else if (size === 30) {
      size = 285 + this.uint(offset, 2);
      offset += 2;
    } else if (size === 31) {
      size = 65821 + this.uint(offset, 3);
      offset += 3;
    }
    return { type, size, offset };
  }

  /** The field at `offset` with a pointer already followed. `next` is where the following sibling starts, if known. */
  private resolve(offset: number): { field: Field; next: number | undefined } {
    const f = this.field(offset);
    if (f.type !== T_POINTER) return { field: f, next: undefined };
    const target = this.field(f.size);
    if (target.type === T_POINTER) throw new Error('MMDB: pointer to a pointer');
    return { field: target, next: f.offset };
  }

  private payload(f: Field, max: number): number {
    if (f.size > max) throw new Error('MMDB: invalid value size');
    if (f.offset + f.size > this.end) throw new RangeError('MMDB: value runs past its section');
    return f.size;
  }

  /** Decodes the value at `offset`; returns it with the offset of the next sibling. */
  decode(offset: number, budget: Budget = newBudget(), depth = 0): [unknown, number] {
    if (depth > MAX_DEPTH) throw new Error('MMDB: data nested too deeply');
    const { field: f, next } = this.resolve(offset);
    let value: unknown;
    let end = f.offset + f.size;

    switch (f.type) {
      case T_STRING: {
        const n = this.payload(f, MAX_PAYLOAD_BYTES);
        spend(budget, n);
        value = this.src.utf8(f.offset, n);
        break;
      }
      case T_BYTES: {
        const n = this.payload(f, MAX_PAYLOAD_BYTES);
        spend(budget, n);
        value = this.src.copy(f.offset, n);
        break;
      }
      case T_UINT16:
      case T_UINT32:
      case T_UINT64:
      case T_UINT128: {
        const n = this.payload(f, f.type === T_UINT16 ? 2 : f.type === T_UINT32 ? 4 : f.type === T_UINT64 ? 8 : 16);
        spend(budget, n);
        if (n <= 6) value = this.src.uint(f.offset, n);
        else value = BigInt('0x' + this.src.copy(f.offset, n).toString('hex'));
        break;
      }
      case T_INT32: {
        const n = this.payload(f, 4);
        spend(budget, n);
        const v = this.src.uint(f.offset, n);
        value = n === 4 ? v | 0 : v;
        break;
      }
      case T_DOUBLE:
      case T_FLOAT: {
        const width = f.type === T_DOUBLE ? 8 : 4;
        if (this.payload(f, width) !== width) throw new Error('MMDB: invalid floating point size');
        spend(budget, width);
        const b = this.src.copy(f.offset, width);
        value = f.type === T_DOUBLE ? b.readDoubleBE(0) : b.readFloatBE(0);
        break;
      }
      case T_BOOLEAN: {
        if (f.size > 1) throw new Error('MMDB: invalid boolean');
        spend(budget, 0);
        value = f.size === 1;
        end = f.offset;
        break;
      }
      case T_MAP: {
        spend(budget, 0);
        const map: Record<string, unknown> = {};
        let at = f.offset;
        for (let i = 0; i < f.size; i++) {
          const [key, valueAt] = this.decode(at, budget, depth + 1);
          if (typeof key !== 'string') throw new Error('MMDB: map key is not a string');
          const [v, after] = this.decode(valueAt, budget, depth + 1);
          if (key !== '__proto__') map[key] = v;
          at = after;
        }
        value = map;
        end = at;
        break;
      }
      case T_ARRAY: {
        spend(budget, 0);
        const list: unknown[] = [];
        let at = f.offset;
        for (let i = 0; i < f.size; i++) {
          const [v, after] = this.decode(at, budget, depth + 1);
          list.push(v);
          at = after;
        }
        value = list;
        end = at;
        break;
      }
      default:
        throw new Error(`MMDB: unsupported data type ${f.type}`);
    }
    return [value, next ?? end];
  }

  /** Offset of the sibling after the value at `offset`, without building anything. Pointers are not followed. */
  private skip(offset: number, budget: Budget, depth: number): number {
    if (depth > MAX_DEPTH) throw new Error('MMDB: data nested too deeply');
    spend(budget, 0);
    const f = this.field(offset);
    if (f.type === T_POINTER || f.type === T_BOOLEAN) return f.offset;
    if (f.type !== T_MAP && f.type !== T_ARRAY) return f.offset + f.size;
    const count = f.type === T_MAP ? f.size * 2 : f.size;
    let at = f.offset;
    for (let i = 0; i < count; i++) at = this.skip(at, budget, depth + 1);
    return at;
  }

  /** Decodes only the value found by walking `path` (map keys / array indexes). Undefined when it does not exist. */
  get(offset: number, path: ReadonlyArray<string | number>): unknown {
    const budget = newBudget();
    let at = offset;
    for (const step of path) {
      const { field: f } = this.resolve(at);
      let found: number | undefined;
      if (typeof step === 'string' && f.type === T_MAP) {
        let cursor = f.offset;
        for (let i = 0; i < f.size && found === undefined; i++) {
          const [key, valueAt] = this.decode(cursor, budget, 1);
          if (key === step) found = valueAt;
          else cursor = this.skip(valueAt, budget, 1);
        }
      } else if (typeof step === 'number' && f.type === T_ARRAY && step < f.size) {
        let cursor = f.offset;
        for (let i = 0; i < step; i++) cursor = this.skip(cursor, budget, 1);
        found = cursor;
      }
      if (found === undefined) return undefined;
      at = found;
    }
    return this.decode(at, budget)[0];
  }
}

// ─── Reader ──────────────────────────────────────────────────────────────────

export interface MmdbMetadata {
  nodeCount: number;
  recordSize: number;
  ipVersion: number;
  databaseType: string;
  /** Unix time (seconds) the database was built. */
  buildEpoch: number;
}

/** 4 or 16 address bytes, or null when `ip` is not an IP literal. */
export function ipToBytes(ip: string): Uint8Array | null {
  if (!ip.includes(':')) {
    const n = ipv4ToNumeric(ip);
    return n === null ? null : Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  }
  let v = ipv6ToBigInt(ip);
  if (v === null) return null;
  const out = new Uint8Array(16);
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(v & 255n);
    v >>= 8n;
  }
  return out;
}

export class MmdbReader {
  private ipv4Start: number | undefined;

  private constructor(
    private readonly source: FileSource,
    private readonly data: Decoder,
    private readonly dataStart: number,
    private readonly dataEnd: number,
    readonly metadata: MmdbMetadata
  ) {}

  /** Opens a database. Only the metadata is read here. Throws when the file is not a usable MMDB. */
  static open(file: string, pool: BlockPool): MmdbReader {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size, METADATA_MAX_BYTES));
      let got = 0;
      while (got < tail.length) {
        const n = fs.readSync(fd, tail, got, tail.length - got, size - tail.length + got);
        if (n <= 0) throw new Error('MMDB: file is shorter than expected');
        got += n;
      }
      const markerAt = tail.lastIndexOf(METADATA_MARKER);
      if (markerAt < 0) throw new Error('MMDB: metadata not found (not a MaxMind database, or truncated)');

      const metaBuf = tail.subarray(markerAt + METADATA_MARKER.length);
      const raw = new Decoder(new BufferSource(metaBuf), 0, metaBuf.length).decode(0)[0] as Record<string, unknown>;
      const num = (key: string): number => {
        const v = Number(raw?.[key]);
        if (!Number.isSafeInteger(v) || v < 0) throw new Error(`MMDB: invalid metadata field ${key}`);
        return v;
      };
      const metadata: MmdbMetadata = {
        nodeCount: num('node_count'),
        recordSize: num('record_size'),
        ipVersion: num('ip_version'),
        databaseType: String(raw.database_type ?? ''),
        buildEpoch: num('build_epoch')
      };
      if (num('binary_format_major_version') !== 2) throw new Error('MMDB: unsupported format version');
      if (![24, 28, 32].includes(metadata.recordSize)) throw new Error(`MMDB: unsupported record size ${metadata.recordSize}`);
      if (metadata.ipVersion !== 4 && metadata.ipVersion !== 6) throw new Error('MMDB: invalid ip_version');
      if (metadata.nodeCount < 1 || !metadata.databaseType) throw new Error('MMDB: incomplete metadata');

      const dataStart = (metadata.nodeCount * metadata.recordSize) / 4 + DATA_SEPARATOR_BYTES;
      const dataEnd = size - tail.length + markerAt;
      if (dataStart > dataEnd) throw new Error('MMDB: search tree is larger than the file');

      const source = new FileSource(fd, size, pool);
      return new MmdbReader(source, new Decoder(source, dataStart, dataEnd), dataStart, dataEnd, metadata);
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
  }

  get fileSize(): number {
    return this.source.length;
  }

  private readRecord(node: number, bit: number): number {
    const src = this.source;
    switch (this.metadata.recordSize) {
      case 24:
        return src.uint(node * 6 + bit * 3, 3);
      case 28: {
        const at = node * 7;
        const middle = src.uint(at + 3, 1);
        return bit === 0 ? (middle >>> 4) * 0x1000000 + src.uint(at, 3) : (middle & 0x0f) * 0x1000000 + src.uint(at + 4, 3);
      }
      default:
        return src.uint(node * 8 + bit * 4, 4);
    }
  }

  /** Position of the record for `ip` in the file, or null when the database has no data for it. */
  find(ip: string): number | null {
    const bytes = ipToBytes(ip);
    if (!bytes) return null;
    const { nodeCount, ipVersion } = this.metadata;
    if (bytes.length === 16 && ipVersion === 4) return null;

    let node = 0;
    if (bytes.length === 4 && ipVersion === 6) {
      // IPv4 lives under ::/96: walk the 96 zero bits once and remember where they lead.
      if (this.ipv4Start === undefined) {
        let n = 0;
        for (let i = 0; i < 96 && n < nodeCount; i++) n = this.readRecord(n, 0);
        this.ipv4Start = n;
      }
      node = this.ipv4Start;
    }
    const bits = bytes.length * 8;
    for (let i = 0; i < bits && node < nodeCount; i++) {
      node = this.readRecord(node, (bytes[i >> 3] >> (7 - (i & 7))) & 1);
    }
    if (node === nodeCount) return null;
    if (node < nodeCount) throw new Error('MMDB: search tree is deeper than the address');
    const at = this.dataStart + (node - nodeCount - DATA_SEPARATOR_BYTES);
    if (at < this.dataStart || at >= this.dataEnd) throw new Error('MMDB: record pointer outside the data section');
    return at;
  }

  /** One value of the record returned by {@link find}. */
  get(record: number, path: ReadonlyArray<string | number>): unknown {
    return this.data.get(record, path);
  }

  /** The whole decoded record for `ip`, or null. */
  lookup(ip: string): unknown {
    const at = this.find(ip);
    return at === null ? null : this.data.decode(at)[0];
  }

  /**
   * Releases the memory blocks and the file. `background` closes the file off the event loop: closing the last handle
   * of a replaced (deleted) file makes the file system free it, which can take tens of milliseconds.
   */
  close(background = false): void {
    this.source.close(background);
  }
}
