import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'tsup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('..', import.meta.url));
let out: string;

beforeAll(async () => {
  out = await mkdtemp(path.join(tmpdir(), 'channelvault-build-'));
  await build({ config: path.join(repo, 'tsup.config.ts'), outDir: out, dts: false, sourcemap: false, silent: true });
});

afterAll(() => rm(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

/** Packages a module of the published bundle imports before any of its code runs, following its static imports of other chunks. */
async function loadedAtStart(file: string, seen = new Set<string>()): Promise<Set<string>> {
  const packages = new Set<string>();
  if (seen.has(file)) return packages;
  seen.add(file);
  const text = await readFile(path.join(out, file), 'utf8');
  for (const match of text.matchAll(/^import\s[^;]*?from\s*"([^"]+)";?$|^import\s*"([^"]+)";?$/gm)) {
    const from = match[1] ?? match[2]!;
    if (from.startsWith('./')) for (const p of await loadedAtStart(from.slice(2), seen)) packages.add(p);
    else packages.add(from);
  }
  return packages;
}

describe('the published CLI', () => {
  it('starts without the MCP SDK, zod or the HTTP client, which only some commands use', async () => {
    const packages = [...await loadedAtStart('cli.js')];
    expect(packages).toContain('commander');
    expect(packages.filter((p) => /^(zod|@modelcontextprotocol\/|undici|tough-cookie)/.test(p))).toEqual([]);
  });
});
