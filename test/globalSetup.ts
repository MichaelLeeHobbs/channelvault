import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'tsup';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext { cliPath: string }
}

const repo = fileURLToPath(new URL('..', import.meta.url));

/**
 * Bundles the CLI with its dependencies into one file for `startCli`. Loading them from node_modules
 * reads about 290 files on every start, which is what made the CLI tests time out on slow Windows
 * runners (issue #85). Tests that spawn `src/cli.ts` themselves still cover loading from node_modules.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const dir = await mkdtemp(path.join(tmpdir(), 'channelvault-bundle-'));
  const teardown = () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  const bundle = () => build({
    config: false, silent: true, dts: false, entry: { cli: path.join(repo, 'src', 'cli.ts') }, outDir: path.join(dir, 'dist'),
    format: ['esm'], target: 'node20', splitting: false, noExternal: [/./],
    removeNodeProtocol: false, // node:sqlite, which undici loads, has no name without the prefix
    // Bundled CommonJS dependencies call require, which an ES module doesn't have.
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  });
  try {
    await mkdir(path.join(dir, 'dist'));
    // The CLI reads its version from ../package.json, and Node reads "type" from it.
    await copyFile(path.join(repo, 'package.json'), path.join(dir, 'package.json'));
    await bundle();
  } catch (error) {
    await teardown();
    throw error;
  }
  project.provide('cliPath', path.join(dir, 'dist', 'cli.js'));
  project.onTestsRerun(async () => { await bundle(); }); // watch mode
  return teardown;
}
