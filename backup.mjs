#!/usr/bin/env node
/**
 * @file backup.mjs
 * @description ObexDNS backup job (replaces backup.sh).
 *
 * Pipeline: lock -> stage data files -> consistent snapshot (VACUUM INTO) -> integrity_check -> tar | zstd (paced)
 *           -> verify archive -> optional local copy -> upload to S3/R2 + refresh latest alias + prune.
 *
 * What is backed up (exclusion design): EVERYTHING under the data dir (/data) except the entries listed in
 * EXCLUDE_TOP / EXCLUDE_ANYWHERE below, so files added to /data in the future are included automatically.
 * Today that is: the database (as a consistent snapshot), .jwt_secret, ssl/ (certificate + key), acme/
 * (acme.sh account + certificate state) and config/ (the user's config/.env and its env-sync state file), so a
 * new host starts with the user's own settings; entrypoint.sh then adds the settings that are new in the image
 * (env-sync.mjs). The archive therefore holds private keys and the secrets written in config/.env (Cloudflare
 * token, S3 keys): keep the bucket private.
 *
 * Why it is built this way:
 * - Correctness first: the snapshot is produced by SQLite in ONE read transaction (VACUUM INTO), so it is
 *   transactionally consistent even while the app commits and checkpoints. `.backup` is only a fallback for
 *   SQLite builds without VACUUM INTO. The live DB file is never copied byte-by-byte (that yields torn,
 *   corrupt copies under concurrent writes). The snapshot must pass integrity_check before it is packed.
 * - Every pipeline stage is checked (no shell pipes), the finished archive is tested, and the upload size is
 *   verified, before `latest` is allowed to point at a new backup.
 * - CPU: compression is paced (BACKUP_YIELD_CHUNK_KB / BACKUP_YIELD_SLEEP_MS) so it is spread out instead of
 *   one burst; zstd level defaults to 1; the process is niced to 19 and children inherit it.
 * - Progress/results go to <dataDir>/.backup_status.json so the admin UI can poll them; the job itself
 *   runs detached from the HTTP request.
 *
 * Usage: backup.mjs [--trigger cron|manual] [--no-upload]
 * Exit codes: 0 ok, 75 another backup is running, 1 failed.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { listBackups, loadConfig, missingConfig, publishBackup, uploadFile } from './s3-client.mjs';

export const EXIT_BUSY = 75;
const STATUS_FILE = '.backup_status.json';
const LOCK_FILE = 'obexdns_backup.lock';
/** Written by entrypoint.sh when the container started without restoring its database from the bucket. */
export const HOLD_FILE = '.backup_hold';

// ─── Pacing Stream ──────────────────────────────────────────────────────────

/**
 * Transform stream that yields between chunks to eliminate CPU spikes (>100%)
 * and keep the event loop free for uninterrupted DNS resolution.
 */
export class PacedTransform extends Transform {
  constructor(chunkBytes = 512 * 1024, sleepMs = 10) {
    super();
    this.chunkBytes = chunkBytes;
    this.sleepMs = sleepMs;
    this.remainder = null;
  }

  async _transform(chunk, encoding, callback) {
    let data = this.remainder ? Buffer.concat([this.remainder, chunk]) : chunk;
    this.remainder = null;

    let offset = 0;
    while (offset + this.chunkBytes <= data.length) {
      const slice = data.subarray(offset, offset + this.chunkBytes);
      offset += this.chunkBytes;
      this.push(slice);
      if (this.sleepMs > 0) {
        await new Promise((r) => setTimeout(r, this.sleepMs));
      }
    }

    if (offset < data.length) {
      this.remainder = data.subarray(offset);
    }
    callback();
  }

  _flush(callback) {
    if (this.remainder && this.remainder.length > 0) {
      this.push(this.remainder);
      this.remainder = null;
    }
    callback();
  }
}

// ─── Status file ─────────────────────────────────────────────────────────────

export function statusPath(dataDir) {
  return path.join(dataDir, STATUS_FILE);
}

export function readStatus(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(statusPath(dataDir), 'utf-8'));
  } catch {
    return null;
  }
}

function writeStatus(dataDir, status) {
  const file = statusPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(status));
    fs.renameSync(tmp, file); // atomic: the UI never reads a half-written file
  } catch {
    fs.rmSync(tmp, { force: true });
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

// ─── Lock ────────────────────────────────────────────────────────────────────

function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let holder = 0;
      try {
        holder = parseInt(fs.readFileSync(lockPath, 'utf-8'), 10);
      } catch {
        /* lock vanished: retry */
      }
      if (holder && pidAlive(holder)) return false;
      fs.rmSync(lockPath, { force: true }); // stale lock from a dead process
    }
  }
  return false;
}

// ─── Child processes ─────────────────────────────────────────────────────────

/** Runs a command, resolving { code, stdout, stderr }. Never throws on non-zero exit. */
function run(cmd, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** Runs `producer | pacer | consumer`, writing consumer's stdout to outFile. Both stages must succeed. */
async function runPipe(producer, consumer, outFile, chunkBytes = 512 * 1024, sleepMs = 10) {
  const p = spawn(producer[0], producer.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
  const c = spawn(consumer[0], consumer.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
  let pErr = '';
  let cErr = '';
  p.stderr.on('data', (d) => (pErr += d));
  c.stderr.on('data', (d) => (cErr += d));

  const exits = [p, c].map(
    (proc) =>
      new Promise((resolve, reject) => {
        proc.on('error', reject);
        proc.on('close', (code) => resolve(code));
      })
  );
  const out = fs.createWriteStream(outFile);
  const pacer = new PacedTransform(chunkBytes, sleepMs);
  try {
    await Promise.all([pipeline(p.stdout, pacer, c.stdin), pipeline(c.stdout, out)]);
  } catch (err) {
    p.kill();
    c.kill();
    await Promise.allSettled(exits);
    // A broken pipe is a symptom; the failing stage's stderr is the cause.
    throw new Error(`${producer[0]} | ${consumer[0]} failed: ${(pErr || cErr).trim().slice(0, 300) || err.message}`);
  }
  const [pCode, cCode] = await Promise.all(exits);
  if (pCode !== 0) throw new Error(`${producer[0]} failed (exit ${pCode}): ${pErr.trim().slice(0, 300)}`);
  if (cCode !== 0) throw new Error(`${consumer[0]} failed (exit ${cCode}): ${cErr.trim().slice(0, 300)}`);
}

function hasBinary(cmd) {
  try {
    return spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

const sqlQuote = (p) => `'${p.replace(/'/g, "''")}'`;

// ─── What goes into a backup ─────────────────────────────────────────────────

/** Top-level entries of the data dir that are never backed up (paths relative to the data dir). */
export const EXCLUDE_TOP = [
  'config/.env.bak', //     env-sync's copy of the previous config/.env: only useful on this host
  'backups', //             local backup copies (BACKUP_KEEP_LOCAL): never back up backups
  'geoip', //               MaxMind databases: downloaded again on the new host
  '.backup_status.json', // job status for the admin UI: describes THIS host's last run
  HOLD_FILE //              backup hold: describes THIS host's start
];

/** Name patterns excluded at any depth: lock files and temporary / partial files. */
export const EXCLUDE_ANYWHERE = ['*.lock', '*.tmp', '*.tmp.*', '.restore_tmp.*', '*.download.*', 'obexdns_backup_*.tar.*'];

/** Relative path of `target` inside `base`, or null when it is not inside it. */
function relInside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null;
}

/** Total size in bytes of a file or directory tree (symlinks are not followed). */
function treeBytes(p) {
  try {
    const st = fs.lstatSync(p);
    if (!st.isDirectory()) return st.size;
    return fs.readdirSync(p).reduce((sum, f) => sum + treeBytes(path.join(p, f)), 0);
  } catch {
    return 0;
  }
}

const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);

/**
 * Copies the data dir into pkgDir with `tar | tar` (keeps modes and symlinks; acme/ stays 700 and privkey.pem
 * 600), minus the exclusions. The live database (+ -wal/-shm/-journal) is excluded here because the snapshot
 * replaces it, and so is the local backup destination when it lives inside the data dir.
 */
async function stageDataDir(dataDir, pkgDir, { dbFile, localDest, geoipDir }, log) {
  const top = [...EXCLUDE_TOP];
  const dbRel = relInside(dataDir, dbFile);
  if (dbRel) top.push(dbRel, `${dbRel}-wal`, `${dbRel}-shm`, `${dbRel}-journal`);
  const destRel = localDest ? relInside(dataDir, localDest) : null;
  if (destRel) top.push(destRel);
  const geoipRel = geoipDir ? relInside(dataDir, geoipDir) : null;
  if (geoipRel) top.push(geoipRel);

  const args = [
    '-C', dataDir, '-cf', '-',
    '--anchored', ...top.map((e) => `--exclude=./${e}`),
    '--no-anchored', ...EXCLUDE_ANYWHERE.map((e) => `--exclude=${e}`),
    '.'
  ];
  const p = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const c = spawn('tar', ['-C', pkgDir, '-xpf', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
  let pErr = '';
  let cErr = '';
  p.stderr.on('data', (d) => (pErr += d));
  c.stderr.on('data', (d) => (cErr += d));
  const exits = [p, c].map(
    (proc) =>
      new Promise((resolve, reject) => {
        proc.on('error', reject);
        proc.on('close', (code) => resolve(code));
      })
  );
  try {
    await pipeline(p.stdout, c.stdin);
  } catch (err) {
    p.kill();
    c.kill();
    await Promise.allSettled(exits);
    throw new Error(`Collecting data files failed: ${(pErr || cErr).trim().slice(0, 300) || err.message}`);
  }
  const [pCode, cCode] = await Promise.all(exits);
  // GNU tar exit 1 = "some files differ / changed while being read": acceptable for a live data dir.
  if (pCode !== 0 && pCode !== 1) throw new Error(`Collecting data files failed (tar exit ${pCode}): ${pErr.trim().slice(0, 300)}`);
  if (cCode !== 0) throw new Error(`Staging data files failed (tar exit ${cCode}): ${cErr.trim().slice(0, 300)}`);

  // A stray dns_worker.sqlite (database kept outside the data dir) must not collide with the snapshot target.
  fs.rmSync(path.join(pkgDir, 'dns_worker.sqlite'), { force: true });

  const entries = fs.readdirSync(pkgDir).sort();
  const total = entries.reduce((sum, f) => sum + treeBytes(path.join(pkgDir, f)), 0);
  log(`[Backup] [1/4] Collecting data files -> ${entries.length ? entries.map((f) => `${f} (${fmtBytes(treeBytes(path.join(pkgDir, f)))})`).join(', ') : 'none besides the database'}.`);
  if (total > 256 * 1048576) log(`[Backup]       WARNING: data files other than the database total ${fmtBytes(total)}; check ${dataDir} for unexpected large files.`);
}

// ─── Steps ───────────────────────────────────────────────────────────────────

async function snapshotDatabase(dbFile, snapFile, log) {
  log(`[Backup] [1/4] Snapshotting SQLite database (${dbFile})...`);

  // Correctness rule: the snapshot is always produced BY SQLite inside one read transaction.
  // The live file is never copied byte-by-byte: while the app commits/checkpoints, a raw copy mixes pages
  // from different moments and yields a corrupt database that still looks valid at a glance.
  let r = await run('sqlite3', [dbFile, '.timeout 5000', `VACUUM INTO ${sqlQuote(snapFile)}`]);
  if (r.code !== 0) {
    log(`[Backup]       VACUUM INTO unavailable (${(r.stderr || r.stdout).trim().slice(0, 120)}); falling back to .backup`);
    fs.rmSync(snapFile, { force: true });
    r = await run('sqlite3', [dbFile, '.timeout 5000', `.backup main ${sqlQuote(snapFile)}`]);
    if (r.code !== 0) throw new Error(`SQLite snapshot failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  }
  if (!fs.existsSync(snapFile) || fs.statSync(snapFile).size === 0) throw new Error('SQLite snapshot is empty');

  // integrity_check (not quick_check): it also verifies that every index matches its table. It runs on the
  // private snapshot, so it never touches the live database.
  const check = await run('sqlite3', [snapFile, 'PRAGMA integrity_check;']);
  if (check.code !== 0 || check.stdout.trim() !== 'ok') {
    throw new Error(`Snapshot failed integrity_check: ${(check.stdout || check.stderr).trim().slice(0, 200)}`);
  }
  log(`[Backup]       -> snapshot OK (${(fs.statSync(snapFile).size / 1048576).toFixed(1)} MB, integrity_check ok).`);
}

async function createArchive(pkgDir, archive, codec, chunkBytes, sleepMs, log) {
  log(`[Backup] [2/4] Creating ${codec.name} archive (paced)...`);
  await runPipe(['tar', '-cf', '-', '-C', pkgDir, '.'], codec.compress, archive, chunkBytes, sleepMs);
  if (!fs.existsSync(archive) || fs.statSync(archive).size === 0) throw new Error('Archive is empty');
  log(`[Backup]       -> archive ${(fs.statSync(archive).size / 1048576).toFixed(1)} MB.`);
}

async function verifyArchive(archive, codec, log) {
  log('[Backup] [3/4] Verifying archive...');
  const t = await run(codec.test[0], [...codec.test.slice(1), archive]);
  if (t.code !== 0) throw new Error(`Archive integrity test failed: ${(t.stderr || t.stdout).trim().slice(0, 300)}`);

  // List contents. The decompressor may get SIGPIPE if tar stops at the end marker, so only tar's output matters.
  const dec = spawn(codec.decompress[0], [...codec.decompress.slice(1), archive], { stdio: ['ignore', 'pipe', 'ignore'] });
  const tar = spawn('tar', ['-tf', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
  dec.stdout.pipe(tar.stdin);
  tar.stdin.on('error', () => {});
  let listing = '';
  tar.stdout.on('data', (d) => (listing += d));
  const code = await new Promise((resolve, reject) => {
    tar.on('error', reject);
    tar.on('close', resolve);
  });
  dec.kill();
  if (code !== 0) throw new Error('Archive is not a readable tar');
  if (!/(^|\/)dns_worker\.sqlite$/m.test(listing)) throw new Error('Archive does not contain dns_worker.sqlite');
  log('[Backup]       -> archive verified.');
}

function pickCodec(level) {
  if (hasBinary('zstd')) {
    return {
      name: 'zstd',
      ext: 'tar.zst',
      compress: ['zstd', `-${level}`, '-T1', '-q', '-c'],
      test: ['zstd', '-t', '-q'],
      decompress: ['zstd', '-dc', '-q']
    };
  }
  return {
    name: 'gzip',
    ext: 'tar.gz',
    compress: ['gzip', '-1', '-c'],
    test: ['gzip', '-t'],
    decompress: ['gzip', '-dc']
  };
}

function pruneLocal(dir, keepDays, log) {
  const maxAge = keepDays * 86_400_000;
  for (const f of fs.readdirSync(dir)) {
    if (!/^obexdns_backup_\d{8}_\d{6}\.tar\.(zst|gz)$/.test(f)) continue;
    const p = path.join(dir, f);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > maxAge) {
        fs.rmSync(p);
        log(`[Backup]       -> removed expired local copy ${f}`);
      }
    } catch {
      /* ignore */
    }
  }
}

function timestamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}_${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/**
 * Deletes every work directory this job ever created in tmpRoot (obexdns_backup_<random>).
 * Only call while holding the backup lock: then no other backup is running, so any such directory is
 * leftover from a run that was killed hard (SIGKILL / OOM) before its own cleanup could run.
 * Matches directories only, by the exact mkdtemp naming, so the lock file and unrelated files are untouched.
 */
export function removeWorkDirs(tmpRoot) {
  let removed = 0;
  try {
    for (const entry of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^obexdns_backup_[A-Za-z0-9]{4,16}$/.test(entry.name)) continue;
      try {
        fs.rmSync(path.join(tmpRoot, entry.name), { recursive: true, force: true });
        removed++;
      } catch {
        /* busy or no permission: leave it, try again next run */
      }
    }
  } catch {
    /* tmpRoot unreadable: nothing to clean */
  }
  return removed;
}

// ─── Main job ────────────────────────────────────────────────────────────────

/**
 * Runs one backup. Returns { ok, busy?, error?, file?, sizeBytes? }.
 * Paths/config are injectable for tests.
 */
export async function runBackup(opts = {}) {
  const log = opts.log || ((m) => console.log(m));
  const dataDir = opts.dataDir || process.env.OBEXDNS_DATA_DIR || '/data';
  const cfg = opts.cfg || loadConfig();
  const dbFile = opts.dbFile || cfg.dbPath || path.join(dataDir, 'dns_worker.sqlite');
  const tmpRoot = opts.tmpDir || os.tmpdir();
  const trigger = opts.trigger || 'cron';
  const upload = opts.upload !== false && missingConfig(cfg).length === 0;
  const keepLocal = Boolean(cfg.keepLocal);
  const localDest = cfg.localDest || path.join(dataDir, 'backups');
  const yieldChunkKb = opts.yieldChunkKb ?? cfg.yieldChunkKb;
  const yieldChunkBytes = yieldChunkKb * 1024;
  const yieldSleepMs = opts.yieldSleepMs ?? cfg.yieldSleepMs;

  const lockPath = path.join(tmpRoot, LOCK_FILE);
  if (!acquireLock(lockPath)) {
    log('[Backup] Another backup is already running. Skipping.');
    return { ok: false, busy: true };
  }

  const startedAt = Date.now();
  const previous = readStatus(dataDir);
  const lastSuccess = previous?.lastSuccess || null;
  const status = { state: 'running', trigger, phase: 'snapshot', pid: process.pid, startedAt, lastSuccess };
  const setPhase = (phase) => {
    status.phase = phase;
    writeStatus(dataDir, status);
  };
  writeStatus(dataDir, status);

  const leftovers = removeWorkDirs(tmpRoot);
  if (leftovers > 0) log(`[Backup] Removed ${leftovers} leftover work director${leftovers === 1 ? 'y' : 'ies'} from an interrupted run.`);

  const workDir = fs.mkdtempSync(path.join(tmpRoot, 'obexdns_backup_'));
  // Remove our own directory, then any other leftovers (we still hold the lock, so none can belong to a live run).
  const cleanup = () => {
    fs.rmSync(workDir, { recursive: true, force: true });
    removeWorkDirs(tmpRoot);
  };
  const onSignal = (sig) => {
    writeStatus(dataDir, { ...status, state: 'failed', error: `Interrupted (${sig})`, finishedAt: Date.now() });
    cleanup();
    fs.rmSync(lockPath, { force: true });
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  const sigHandlers = ['SIGINT', 'SIGTERM'].map((s) => {
    const h = () => onSignal(s);
    process.on(s, h);
    return [s, h];
  });

  try {
    try {
      os.setPriority(0, 19); // children inherit the nice level; DNS traffic keeps priority
    } catch {
      /* not supported / not permitted: continue at normal priority */
    }

    if (!upload && !keepLocal) {
      throw new Error('No backup destination: configure BACKUP_S3_* or BACKUP_KEEP_LOCAL=true');
    }
    if (!fs.existsSync(dbFile) || fs.statSync(dbFile).size === 0) throw new Error(`Database not found or empty: ${dbFile}`);

    const pkgDir = path.join(workDir, 'pkg');
    fs.mkdirSync(pkgDir);
    // Everything under the data dir except the live database and the exclusions (.jwt_secret, ssl/, acme/, ...).
    // Staged BEFORE the snapshot so that the snapshot is the only database copy in pkgDir.
    await stageDataDir(dataDir, pkgDir, { dbFile, localDest, geoipDir: cfg.geoipDir }, log);
    await snapshotDatabase(dbFile, path.join(pkgDir, 'dns_worker.sqlite'), log);

    const codec = pickCodec(cfg.zstdLevel);
    const stamp = timestamp();
    const name = `obexdns_backup_${stamp}.${codec.ext}`;
    const archive = path.join(workDir, name);

    setPhase('archive');
    await createArchive(pkgDir, archive, codec, yieldChunkBytes, yieldSleepMs, log);
    fs.rmSync(pkgDir, { recursive: true, force: true }); // free disk before upload

    setPhase('verify');
    await verifyArchive(archive, codec, log);
    const sizeBytes = fs.statSync(archive).size;

    if (keepLocal) {
      fs.mkdirSync(localDest, { recursive: true });
      fs.copyFileSync(archive, path.join(localDest, name));
      log(`[Backup]       -> local copy saved to ${localDest}.`);
      pruneLocal(localDest, cfg.keepDays, log);
    }

    if (upload) {
      setPhase('upload');
      log('[Backup] [4/4] Uploading to S3/R2...');
      // A database that was not restored from this bucket must not replace the backups already in it: the new
      // archive is still uploaded under its own name, but `latest` is left alone and nothing is pruned.
      const holdFile = path.join(dataDir, HOLD_FILE);
      if (fs.existsSync(holdFile)) {
        if ((await listBackups(cfg)).length > 0) {
          const holdId = fs.readFileSync(holdFile, 'utf-8').split('\n')[0].trim();
          await uploadFile(cfg, archive, name, { onLog: log });
          throw new Error(
            `Uploaded ${name}, but 'latest' was NOT updated and nothing was pruned: this database was not restored from the bucket at startup. ` +
            'To get the old data back, start with an empty /data (set DB_INIT_URL=<backup file name> to pick a specific one). ' +
            `To keep the current database instead, set BACKUP_ACCEPT_CURRENT_DB=${holdId} and restart.`
          );
        }
        // The bucket holds no backup yet, so there is nothing to protect. Lifted before publishing: an upload that
        // fails half way must not leave this database blocked by its own first backup.
        fs.rmSync(holdFile, { force: true });
      }
      await publishBackup(cfg, archive, name, `latest.${codec.ext}`, cfg.keepDays, { onLog: log });
    } else {
      log('[Backup] [4/4] No S3 bucket configured; skipping upload.');
    }

    const finishedAt = Date.now();
    const done = { file: name, sizeBytes, finishedAt, uploaded: upload };
    writeStatus(dataDir, {
      state: 'success',
      trigger,
      pid: process.pid,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      ...done,
      lastSuccess: done
    });
    log(`[Backup] Completed in ${((finishedAt - startedAt) / 1000).toFixed(1)}s: ${name} (${(sizeBytes / 1048576).toFixed(1)} MB).`);
    return { ok: true, file: name, sizeBytes };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[Backup] FAILED: ${message}`);
    writeStatus(dataDir, {
      state: 'failed',
      trigger,
      pid: process.pid,
      startedAt,
      finishedAt: Date.now(),
      phase: status.phase,
      error: message,
      lastSuccess
    });
    return { ok: false, error: message };
  } finally {
    for (const [s, h] of sigHandlers) process.off(s, h);
    cleanup();
    fs.rmSync(lockPath, { force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const t = argv.indexOf('--trigger');
  runBackup({
    trigger: t !== -1 && argv[t + 1] === 'manual' ? 'manual' : 'cron',
    upload: !argv.includes('--no-upload')
  }).then(
    (result) => process.exit(result.busy ? EXIT_BUSY : result.ok ? 0 : 1),
    (err) => {
      console.error('[Backup] Fatal error:', err instanceof Error ? err.message : err);
      process.exit(1);
    }
  );
}
