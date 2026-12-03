import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { createExplodeEngine } from '../explode/index.js';
import { lockTree } from '../tree/transaction.js';
import { channelEnabled, channelsOf, channelsUsing, librariesOf, templatesOf } from '../push/index.js';
import type { CanonicalConfig, Json } from '../types.js';
import { ToolError } from './result.js';

const text = (v: Json | undefined): string | null => (typeof v === 'string' && v !== '' ? v : null);
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'en');

/**
 * The tree as stored, placeholders unresolved: no env file is read, so no
 * secret value is in it. Held under the tree's lock, as the CLI's readers are,
 * so a pull or push running alongside can't hand back a half-written tree. A
 * cancelled call answers at once; the read itself is local and finishes behind
 * it, then releases the lock.
 */
async function treeOf(root: string, signal?: AbortSignal): Promise<CanonicalConfig> {
  if (!existsSync(path.join(root, 'server', 'configuration.json'))) {
    throw new ToolError('not-a-tree', `${root} is not a channelvault tree (missing server/configuration.json); pull it first`);
  }
  signal?.throwIfAborted();
  const unlock = await lockTree(root).catch((error: unknown) => {
    throw new ToolError('tree-locked', `${error instanceof Error ? error.message : String(error)}; retry once the other channelvault command finishes`);
  });
  const read = createExplodeEngine().implode({ root }).finally(unlock);
  if (!signal) return read;
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new ToolError('cancelled', 'the client cancelled the call'));
    signal.addEventListener('abort', cancel, { once: true });
    read.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

export async function treeChannels(root: string, signal?: AbortSignal): Promise<unknown> {
  const channels = channelsOf(await treeOf(root, signal))
    .map((c) => ({ id: String(c['id']), name: String(c['name']), enabled: channelEnabled(c), description: text(c['description']) }))
    .sort(byName);
  return { root, channels };
}

export async function treeLibraries(root: string, signal?: AbortSignal): Promise<unknown> {
  const tree = await treeOf(root, signal);
  const channels = channelsOf(tree);
  const nameOf = new Map(channels.map((c) => [String(c['id']), String(c['name'])]));
  const ids = [...nameOf.keys()];
  const libraries = librariesOf(tree).map((lib) => ({
    id: String(lib['id']),
    name: String(lib['name']),
    description: text(lib['description']),
    templates: templatesOf(lib).map((t) => ({ id: String(t['id']), name: String(t['name']) })).sort(byName),
    channels: channelsUsing(lib, ids).map((id) => nameOf.get(id)!).sort((a, b) => a.localeCompare(b, 'en')),
  })).sort(byName);
  return { root, libraries };
}
