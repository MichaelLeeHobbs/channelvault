import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import { readJson } from './json.js';
import { isWithin } from './paths.js';
import { ReasonError } from './profiles.js';

export const PACKAGE_NAME = '@ubercode/channelvault';

/**
 * `npx --no channelvault` when the nearest package.json at or above the
 * workspace depends on channelvault (a dev dependency is not on PATH in a VS
 * Code terminal or an agent's shell), otherwise `channelvault`. `--no` keeps
 * npx from fetching an unrelated registry package of that name when the local
 * install is missing.
 */
export async function cliCommand(workspace: string): Promise<string[]> {
  for (let dir = path.resolve(workspace); ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'package.json');
    if (existsSync(file)) {
      const pkg = await readJson<Record<string, Record<string, unknown> | undefined>>(file);
      const local = ['dependencies', 'devDependencies', 'optionalDependencies'].some(k => pkg[k]?.[PACKAGE_NAME] !== undefined);
      return local ? ['npx', '--no', 'channelvault'] : ['channelvault'];
    }
    if (path.dirname(dir) === dir) return ['channelvault'];
  }
}

/** The tree and the folder an `init-*` command writes into, which must hold the tree; `why` ends the refusal. */
export function initFolders(dir: string, workspaceFlag: string | undefined, why: string): { root: string; workspace: string } {
  const root = path.resolve(dir);
  const workspace = path.resolve(workspaceFlag ?? dir);
  if (!isWithin(root, workspace)) throw new ReasonError(`${root} is not inside the workspace ${workspace}; ${why}`, 'tree-outside-workspace');
  return { root, workspace };
}

/** The tree's path from the workspace with `/` separators, or `.`, so a written file reads the same on every OS. */
export function relativeTree(workspace: string, root: string): string {
  return path.relative(workspace, root).split(path.sep).join('/') || '.';
}

/** Write `value` as JSON unless the file exists, which is never replaced. True when written. */
export async function writeJsonIfAbsent(file: string, value: unknown): Promise<boolean> {
  if (existsSync(file)) return false;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  return true;
}
