#!/usr/bin/env node
/**
 * @file env-sync.mjs
 * @description Keeps the user's config/.env up to date with the template shipped in the Docker image.
 *
 * Problem: config/.env is seeded once from the template and then edited by the user. When a new image adds a
 * setting, the user's old file never gets it (nobody tells them it exists), and after a restore on a new host
 * the file may be older than the image.
 *
 * What it does (run by entrypoint.sh at every start, after the restore step):
 *  - parses the template (/app/.env.serverfull) into blocks: the comment lines describing a setting plus its
 *    `KEY=value` line (or the commented-out `# KEY=value` form);
 *  - every setting the user's file does not mention (neither active nor commented out) is inserted, with its
 *    comments, right after the nearest preceding setting of the template that the user's file does have, so it
 *    lands in the same section and order as in the template;
 *  - nothing the user wrote is ever changed or removed: values, comments, custom keys and line endings stay.
 *
 * Safety: the file is replaced atomically (temp file + rename, mode kept, symlinks followed), the previous
 * content is kept as config/.env.bak whenever something was added, and any error only logs a warning: the
 * server must always start.
 *
 * Usage: env-sync.mjs [--template <file>] [--config <file>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** `KEY=...` or `# KEY=...` (UPPER_CASE names only, so prose such as "# e.g. foo=bar" is never mistaken for one). */
const KEY_LINE = /^\s*#?\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/;

const keyOf = (line) => {
  const m = KEY_LINE.exec(line);
  return m ? m[1] : null;
};

/** Splits text into lines and remembers the line ending / final newline so the file can be rebuilt unchanged. */
function splitLines(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const endsWithNewline = text.endsWith('\n');
  const lines = text.split(/\r?\n/);
  if (endsWithNewline) lines.pop();
  return { lines, eol, endsWithNewline };
}

/**
 * Template -> chunks (runs of non-blank lines). A chunk with keys is one setting (a few have two related keys);
 * a chunk without keys is a section header / free comment.
 */
export function parseTemplate(text) {
  const { lines } = splitLines(text);
  const chunks = [];
  let cur = [];
  const flush = () => {
    if (cur.length) {
      chunks.push({ lines: cur, keys: cur.map(keyOf).filter(Boolean) });
      cur = [];
    }
  };
  for (const line of lines) {
    if (line.trim() === '') flush();
    else cur.push(line);
  }
  flush();
  return chunks;
}

/** All setting names a template offers. */
export function templateKeys(templateText) {
  return parseTemplate(templateText).flatMap((c) => c.keys);
}

/** Index of the last line mentioning each key (active or commented out). */
function indexKeys(lines) {
  const map = new Map();
  lines.forEach((l, i) => {
    const k = keyOf(l);
    if (k) map.set(k, i);
  });
  return map;
}

/** Start of the comment block that belongs to the key line at `idx` (walks up over adjacent non-blank lines). */
function blockStart(lines, idx) {
  let s = idx;
  while (s > 0 && lines[s - 1].trim() !== '' && !keyOf(lines[s - 1])) s--;
  return s;
}

/** True when every line with letters in `chunk` (ignoring `# ---` rules) already exists in the user's file. */
function chunkPresent(chunk, userLineSet) {
  const words = chunk.lines.filter((l) => /[A-Za-z]/.test(l));
  return words.length > 0 && words.every((l) => userLineSet.has(l.trim()));
}

/**
 * Merges the template's new settings into the user's text.
 *
 * @param userText      current content of config/.env
 * @param templateText  the template of the running image
 * @returns {{ text: string, added: string[] }}
 */
export function mergeEnv(userText, templateText) {
  const chunks = parseTemplate(templateText);
  const { lines, eol, endsWithNewline } = splitLines(userText);
  const added = [];

  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    if (!chunk.keys.length) continue;

    const userKeys = indexKeys(lines);
    const missing = chunk.keys.filter((k) => !userKeys.has(k));
    if (!missing.length) continue;
    const wanted = missing;

    // Lines to insert: the whole chunk when none of its keys exists yet, otherwise only the missing key lines.
    const siblingPresent = missing.length < chunk.keys.length; // another key of this setting is already in the file
    const partial = siblingPresent || wanted.length < chunk.keys.length;
    let block;
    if (partial) {
      block = chunk.lines.filter((l) => wanted.includes(keyOf(l)));
    } else {
      block = [...chunk.lines];
      const prev = chunks[ci - 1];
      if (prev && !prev.keys.length) {
        const userLineSet = new Set(lines.map((l) => l.trim()));
        if (!chunkPresent(prev, userLineSet)) block = [...prev.lines, '', ...block];
      }
    }

    // Anchor: nearest earlier setting of the template that the user's file has; failing that, the nearest later one.
    let insertAt = -1;
    let before = false;
    if (siblingPresent) {
      const idxs = chunk.keys.filter((k) => userKeys.has(k)).map((k) => userKeys.get(k));
      insertAt = Math.max(...idxs) + 1; // right after the sibling key(s) of the same setting
    } else {
      for (let pj = ci - 1; pj >= 0 && insertAt < 0; pj--) {
        const present = chunks[pj].keys.filter((k) => userKeys.has(k));
        if (present.length) {
          let i = userKeys.get(present[present.length - 1]);
          while (i + 1 < lines.length && keyOf(lines[i + 1])) i++; // stay behind keys glued to the anchor
          insertAt = i + 1;
        }
      }
      if (insertAt < 0) {
        for (let nj = ci + 1; nj < chunks.length && insertAt < 0; nj++) {
          const present = chunks[nj].keys.filter((k) => userKeys.has(k));
          if (present.length) {
            insertAt = blockStart(lines, userKeys.get(present[0]));
            before = true;
          }
        }
      }
    }

    if (insertAt < 0) {
      // Nothing in common with the template (empty or foreign file): append at the end.
      while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
      if (lines.length) lines.push('');
      lines.push(...block);
    } else if (siblingPresent) {
      lines.splice(insertAt, 0, ...block);
    } else if (before) {
      lines.splice(insertAt, 0, ...block, '');
    } else {
      lines.splice(insertAt, 0, '', ...block);
    }
    added.push(...wanted);
  }

  const text = lines.join(eol) + (endsWithNewline || lines.length === 0 ? eol : '');
  return { text: added.length ? text : userText, added };
}

// ─── File update ─────────────────────────────────────────────────────────────

function writeAtomic(file, content, mode) {
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Brings `configFile` up to date with `templateFile`. Never throws.
 * Returns { status: 'updated' | 'current' | 'no-config' | 'no-template' | 'error', added: string[] }.
 */
export function syncEnvFile({ templateFile, configFile, log = console.log }) {
  try {
    if (!fs.existsSync(templateFile)) return { status: 'no-template', added: [] };
    // The app seeds a missing config/.env itself (same template) on first start: nothing to merge yet.
    if (!fs.existsSync(configFile)) return { status: 'no-config', added: [] };

    const templateText = fs.readFileSync(templateFile, 'utf-8');
    const target = fs.realpathSync(configFile); // /data/.env linked as config/.env stays a link
    const userText = fs.readFileSync(target, 'utf-8');
    const { text, added } = mergeEnv(userText, templateText);

    if (added.length) {
      const mode = fs.statSync(target).mode & 0o777;
      try {
        fs.copyFileSync(target, path.join(path.dirname(configFile), '.env.bak'));
      } catch {
        /* the copy is a convenience; the merge below is still safe (atomic) */
      }
      writeAtomic(target, text, mode);
      log(`[Config] Added ${added.length} new setting${added.length === 1 ? '' : 's'} from this version to ${configFile}: ${added.join(', ')}`);
      log(`[Config] Your previous file is kept as ${path.join(path.dirname(configFile), '.env.bak')}.`);
    } else {
      log(`[Config] ${configFile} already has every setting of this version.`);
    }
    return { status: added.length ? 'updated' : 'current', added };
  } catch (err) {
    log(`[Config] Warning: could not update ${configFile} with new settings (${err instanceof Error ? err.message : err}); continuing.`);
    return { status: 'error', added: [] };
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const arg = (name, def) => {
    const i = argv.indexOf(name);
    return i !== -1 && argv[i + 1] ? argv[i + 1] : def;
  };
  const dataDir = process.env.OBEXDNS_DATA_DIR || '/data';
  const configFile = arg('--config', path.join(dataDir, 'config', '.env'));
  syncEnvFile({ templateFile: arg('--template', '/app/.env.serverfull'), configFile });
  process.exit(0);
}
