/**
 * The plan hash: a digest of everything that decides what a write does, so a
 * write given `--expect-plan` refuses unless it would do exactly what was
 * reviewed. Mirth has no conditional save, so this closes the gap between
 * review and write, not the one between the last re-check and each save.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import { configDir, ReasonError } from '../profiles.js';
import type { CanonicalConfig, Json } from '../types.js';
import { entryContent, type ConfigMapChange } from './configMap.js';
import { findChannel, findTemplate, librariesOf, normalizeEolDeep, resourceState, type Change } from './index.js';

export const PLAN_HASH = /^[0-9a-f]{64}$/;

/** Keys sorted at every level, so the digest never depends on the order a server or parser wrote them in. */
function stableJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableJson(value[k]!)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Keyed, because the hashed content holds secret values and the hash is printed:
 * a plain digest would let anyone holding the rest of the tree test guesses of
 * a weak env value offline.
 */
export function planHash(key: Buffer, value: Json): string {
  return createHmac('sha256', key).update(stableJson(normalizeEolDeep(value))).digest('hex');
}

const KEY_FILE = 'plan-hash.key';

/** This machine's plan-hash key, created owner-only on first use; a plan hashed with another key never matches. */
export async function planHashKey(): Promise<Buffer> {
  const file = path.join(configDir(), KEY_FILE);
  const read = async (): Promise<Buffer | null> => {
    let text: string;
    try {
      text = (await readFile(file, 'utf8')).trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    if (!PLAN_HASH.test(text)) throw new ReasonError(`${file} is not a plan-hash key; delete it and plan again`, 'plan-key-invalid');
    return Buffer.from(text, 'hex');
  };
  const existing = await read();
  if (existing) return existing;
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // Written in full beside it, then linked into place: a concurrent first use either wins or reads the winner's key, never a partial file.
  const temp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    await link(temp, file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
  } finally {
    await rm(temp, { force: true });
  }
  return (await read())!;
}

/**
 * The tree's and the server's copy of every resource a scoped push writes. The
 * library list is saved as a whole, so any library change brings in all of them.
 */
export function scopedResources(changes: ReadonlyArray<Change | ConfigMapChange>, local: CanonicalConfig, remote: CanonicalConfig): Json {
  const out: Json[] = [];
  for (const c of changes) {
    if (c.kind === 'configMapKey') out.push({ kind: c.kind, id: c.id, local: entryContent(local, c.id), remote: entryContent(remote, c.id) });
    else if (c.kind === 'globalScripts') out.push({ kind: c.kind, local: local['globalScripts'] ?? null, remote: remote['globalScripts'] ?? null });
    else if (c.kind === 'channel') out.push({ kind: c.kind, id: c.id, local: findChannel(local, c.id) ?? null, remote: resourceState(c.kind, findChannel(remote, c.id)) });
    else if (c.kind === 'codeTemplate') out.push({ kind: c.kind, id: c.id, local: findTemplate(local, c.id) ?? null, remote: resourceState(c.kind, findTemplate(remote, c.id)) });
  }
  if (changes.some((c) => c.kind === 'library')) {
    out.push({ kind: 'libraries', local: librariesOf(local), remote: librariesOf(remote).map((l) => resourceState('library', l)) });
  }
  return out;
}

/** A whole-server replace writes all of the tree over all of the server (less the export `date`, which every GET changes). */
export function wholeServerResources(local: CanonicalConfig, remote: CanonicalConfig): Json {
  const { date: _date, ...server } = remote;
  return { local, remote: server as Json };
}
