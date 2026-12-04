import { describe, expect, it } from 'vitest';

import { withDerivedChannelTags } from '../src/client/associations.js';
import type { CanonicalConfig, Json } from '../src/types.js';

type Obj = Record<string, Json>;

const metadata = { enabled: true, userId: 1 };
const lab = { id: 'g1', name: 'LAB', channelIds: { string: ['c1', 'c2'] }, backgroundColor: { red: 0, green: 128, blue: 0, alpha: 255 } };
const hub = { id: 'g2', name: 'HUB', channelIds: { string: 'c2' }, backgroundColor: { red: 255, green: 0, blue: 255, alpha: 255 } };
const unused = { id: 'g3', name: 'UNUSED', channelIds: null, backgroundColor: { red: 1, green: 2, blue: 3, alpha: 255 } };

/** What GET /server/configuration returns after a restart: no channel holds its links. */
function afterRestart(extra: Obj = {}): CanonicalConfig {
  return {
    '@version': '4.5.2',
    channelGroups: null,
    channels: { channel: ['c1', 'c2', 'c3'].map((id) => ({ id, name: id.toUpperCase(), revision: 1, exportData: { metadata: { ...metadata } } })) },
    channelTags: { channelTag: [lab, hub, unused] },
    channelDependencies: null,
    ...extra,
  };
}

/** The same server once Mirth has read every channel singly: what a full export holds. */
function fullExport(): CanonicalConfig {
  const config = afterRestart();
  const links: Record<string, Json> = {
    c1: { channelTag: lab },
    c2: { channelTag: [lab, hub] },
    c3: null,
  };
  for (const ch of (config['channels'] as { channel: Obj[] }).channel) {
    ch['exportData'] = { metadata: { ...metadata }, dependentIds: null, dependencyIds: null, channelTags: links[ch['id'] as string]! };
  }
  return config;
}

const exportDataOf = (config: CanonicalConfig, id: string): Obj =>
  (config['channels'] as { channel: Obj[] }).channel.find((c) => c['id'] === id)!['exportData'] as Obj;

describe('withDerivedChannelTags', () => {
  it('gives an export taken after a restart the tag copies a full export holds, byte for byte', () => {
    expect(JSON.stringify(withDerivedChannelTags(afterRestart()))).toBe(JSON.stringify(fullExport()));
  });

  it('leaves a full export as it is, so trees pulled before the change stay put', () => {
    expect(JSON.stringify(withDerivedChannelTags(fullExport()))).toBe(JSON.stringify(fullExport()));
  });

  it('follows the server-level list when a channel copy disagrees with it', () => {
    const config = fullExport();
    exportDataOf(config, 'c1')['channelTags'] = null;
    exportDataOf(config, 'c3')['channelTags'] = { channelTag: hub };
    expect(withDerivedChannelTags(config)).toEqual(fullExport());
  });

  it('keeps real dependency links, which the server-level list cannot rebuild', () => {
    const dependencies = { channelDependency: { dependentId: 'c2', dependencyId: 'c1' } };
    const config = afterRestart({ channelDependencies: dependencies });
    exportDataOf(config, 'c1')['dependentIds'] = { string: 'c2' };
    const out = withDerivedChannelTags(config);
    expect(exportDataOf(out, 'c1')).toEqual({ metadata, dependentIds: { string: 'c2' }, channelTags: { channelTag: lab } });
    expect(exportDataOf(out, 'c2')).toEqual({ metadata, channelTags: { channelTag: [lab, hub] } });
  });

  it('gives every channel a null copy when the server has no tags', () => {
    const out = withDerivedChannelTags(afterRestart({ channelTags: null }));
    for (const id of ['c1', 'c2', 'c3']) expect(exportDataOf(out, id)['channelTags']).toBeNull();
  });

  it('leaves an export from a Mirth without channel tags untouched', () => {
    const config = afterRestart();
    delete config['channelTags'];
    expect(withDerivedChannelTags(config)).toBe(config);
  });

  it('does not share tag objects between channels or with the input', () => {
    const input = afterRestart();
    const out = withDerivedChannelTags(input);
    ((exportDataOf(out, 'c1')['channelTags'] as Obj)['channelTag'] as Obj)['name'] = 'changed';
    expect(((exportDataOf(out, 'c2')['channelTags'] as Obj)['channelTag'] as Obj[])[0]!['name']).toBe('LAB');
    expect(exportDataOf(input, 'c1')).toEqual({ metadata });
  });
});
