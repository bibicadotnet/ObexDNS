/**
 * @file download.ts
 * @description Fetches a database archive: checksum first, then a paced download (hashed on the fly) and a paced
 * `tar` extraction in a low-priority child process. Everything is streamed, the archive is never held in RAM.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { GeoIpConfig } from './config';

const MAX_REDIRECTS = 5;
const MAX_CHECKSUM_BYTES = 4096;
const MAX_ARCHIVE_BYTES = 512 * 1048576;
/** Upper bound for the extraction, far above a paced run on a slow disk. */
const TAR_TIMEOUT_MS = 15 * 60 * 1000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type NetOptions = Pick<GeoIpConfig, 'accountId' | 'licenseKey' | 'fetchTimeoutMs'>;
type Pace = Pick<GeoIpConfig, 'yieldChunkKb' | 'yieldSleepMs'>;

/** Aborts when nothing happens for `ms` while armed, or when `signal` aborts. */
function stallGuard(ms: number, signal: AbortSignal) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => controller.abort(new Error('aborted'));
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  const disarm = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  return {
    signal: controller.signal,
    arm() {
      disarm();
      timer = setTimeout(() => controller.abort(new Error(`no data received for ${ms} ms`)), ms);
    },
    disarm,
    dispose() {
      disarm();
      signal.removeEventListener('abort', abort);
      // Releases the connection when the body was not read to the end.
      if (!controller.signal.aborted) controller.abort();
    }
  };
}

/**
 * GET with Basic authentication. Redirects are followed by hand so the credentials are only ever sent to the
 * configured origin (MaxMind redirects to a signed storage URL that must not receive them).
 */
async function request(url: string, options: NetOptions, guard: ReturnType<typeof stallGuard>): Promise<Response> {
  const origin = new URL(url).origin;
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const headers: Record<string, string> = { 'Accept-Encoding': 'identity', 'User-Agent': 'ObexDNS-GeoIP' };
    if (options.accountId && new URL(current).origin === origin) {
      headers.Authorization = `Basic ${Buffer.from(`${options.accountId}:${options.licenseKey}`).toString('base64')}`;
    }
    guard.arm();
    const res = await fetch(current, { headers, redirect: 'manual', signal: guard.signal });
    guard.disarm();
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      current = new URL(location, current).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const hint =
        (res.status === 401 || res.status === 403) && options.accountId
          ? ' (check MAXMIND_ACCOUNT_ID / MAXMIND_LICENSE_KEY)'
          : res.status === 429
            ? ' (download limit reached)'
            : '';
      throw new Error(`HTTP ${res.status}${hint}`);
    }
    return res;
  }
  throw new Error('too many redirects');
}

/** Reads a response body chunk by chunk; the stall timer only runs while waiting for the network. */
async function readBody(res: Response, guard: ReturnType<typeof stallGuard>, onChunk: (c: Uint8Array) => Promise<void> | void): Promise<void> {
  if (!res.body) throw new Error('empty response');
  const reader = res.body.getReader();
  for (;;) {
    guard.arm();
    const { done, value } = await reader.read();
    guard.disarm();
    if (done) return;
    await onChunk(value);
  }
}

/** The SHA-256 (lower-case hex) published for the archive. */
export async function fetchChecksum(url: string, options: NetOptions, signal: AbortSignal): Promise<string> {
  const guard = stallGuard(options.fetchTimeoutMs, signal);
  try {
    const res = await request(url, options, guard);
    let text = '';
    await readBody(res, guard, (chunk) => {
      text += Buffer.from(chunk).toString('latin1');
      if (text.length > MAX_CHECKSUM_BYTES) throw new Error('checksum file is too large');
    });
    const match = /(?:^|\s)([0-9a-fA-F]{64})(?:\s|$)/.exec(text);
    if (!match) throw new Error('no SHA-256 found in the checksum file');
    return match[1].toLowerCase();
  } finally {
    guard.dispose();
  }
}

/** Downloads `url` into `dest`, pausing after every chunk. Returns the SHA-256 of the received bytes. */
export async function downloadFile(url: string, dest: string, options: NetOptions & Pace, signal: AbortSignal): Promise<string> {
  const guard = stallGuard(options.fetchTimeoutMs, signal);
  const chunkBytes = options.yieldChunkKb * 1024;
  const hash = createHash('sha256');
  const handle = await fs.promises.open(dest, 'w');
  try {
    const res = await request(url, options, guard);
    let total = 0;
    let sinceRest = 0;
    await readBody(res, guard, async (data) => {
      total += data.byteLength;
      if (total > MAX_ARCHIVE_BYTES) throw new Error('archive is larger than expected');
      // The network may hand over large chunks: hash and write them in bounded slices.
      for (let at = 0; at < data.byteLength; ) {
        const part = data.subarray(at, at + chunkBytes - sinceRest);
        hash.update(part);
        for (let written = 0; written < part.byteLength; ) {
          written += (await handle.write(part, written, part.byteLength - written)).bytesWritten;
        }
        at += part.byteLength;
        sinceRest += part.byteLength;
        if (sinceRest >= chunkBytes) {
          sinceRest = 0;
          await sleep(options.yieldSleepMs);
          if (signal.aborted) throw new Error('aborted');
        }
      }
    });
    return hash.digest('hex');
  } finally {
    guard.dispose();
    await handle.close();
  }
}

/**
 * Unpacks a .tar.gz into `dir` with the system tar. The archive is fed through stdin in paced chunks, which
 * spreads the CPU and disk work of the child (also niced to the lowest priority) over time.
 */
export async function extractArchive(archive: string, dir: string, pace: Pace, signal: AbortSignal): Promise<void> {
  // `-o`: do not restore the archive's file owners (same meaning in GNU tar and bsdtar when extracting).
  const child = spawn('tar', ['-xzof', '-'], { cwd: dir, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  let spawnError: Error | undefined;
  child.stderr.on('data', (d) => {
    if (stderr.length < 2000) stderr += d;
  });
  const closed = new Promise<number | null>((resolve) => {
    child.on('error', (err) => {
      spawnError = err;
      resolve(null);
    });
    child.on('close', (code) => resolve(code));
  });
  // A broken pipe only means tar stopped early; its exit code and stderr tell why.
  child.stdin.on('error', () => {});
  try {
    if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
  } catch {
    /* not permitted: normal priority */
  }

  const kill = () => child.kill('SIGKILL');
  const timeout = setTimeout(kill, TAR_TIMEOUT_MS);
  signal.addEventListener('abort', kill, { once: true });
  const handle = await fs.promises.open(archive, 'r');
  try {
    if (signal.aborted) throw new Error('aborted');
    const buf = Buffer.allocUnsafe(pace.yieldChunkKb * 1024);
    while (child.exitCode === null && !spawnError && !child.stdin.destroyed) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      // The buffer is reused: wait until this write has been consumed. `closed` covers a child that died meanwhile.
      await Promise.race([new Promise<void>((resolve) => child.stdin.write(buf.subarray(0, bytesRead), () => resolve())), closed]);
      await sleep(pace.yieldSleepMs);
    }
    child.stdin.end();
    const code = await closed;
    if (signal.aborted) throw new Error('aborted');
    if (spawnError) throw new Error(`cannot run tar: ${spawnError.message}`);
    if (code !== 0) throw new Error(`tar failed (exit ${code}): ${stderr.trim().slice(0, 300)}`);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', kill);
    if (child.exitCode === null) kill();
    await handle.close();
  }
}

/** First .mmdb file in `dir` or one of its sub-directories (MaxMind archives hold a dated folder). */
export function findMmdb(dir: string, depth = 0): string | null {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.mmdb')) return path.join(dir, entry.name);
  }
  if (depth < 2) {
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const found = findMmdb(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
  }
  return null;
}
