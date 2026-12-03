import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { createExplodeEngine } from '../explode/index.js';
import { channelEnabled, channelsOf, channelsUsing, librariesOf, templatesOf } from '../push/index.js';
import type { CanonicalConfig, Json } from '../types.js';
import { ToolError } from './result.js';

const text = (v: Json | undefined): string | null => (typeof v === 'string' && v !== '' ? v : null);
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'en');

/** The tree as stored, placeholders unresolved: no env file is read, so no secret value is in it. */
async function treeOf(root: string): Promise<CanonicalConfig> {
  if (!existsSync(path.join(root, 'server', 'configuration.json'))) {
    throw new ToolError('not-a-tree', `${root} is not a channelvault tree (missing server/configuration.json); pull it first`);
  }
  return createExplodeEngine().implode({ root });
}

export async function treeChannels(root: string): Promise<unknown> {
  const channels = channelsOf(await treeOf(root))
    .map((c) => ({ id: String(c['id']), name: String(c['name']), enabled: channelEnabled(c), description: text(c['description']) }))
    .sort(byName);
  return { root, channels };
}

export async function treeLibraries(root: string): Promise<unknown> {
  const tree = await treeOf(root);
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
