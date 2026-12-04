import { describe, expect, it } from 'vitest';

import { javaHashSetOrder, withDerivedChannelLinks } from '../src/client/associations.js';
import type { CanonicalConfig, Json } from '../src/types.js';

type Obj = Record<string, Json>;

const metadata = { enabled: true, userId: 1 };
const lab = { id: 'g1', name: 'LAB', channelIds: { string: ['c1', 'c2'] }, backgroundColor: { red: 0, green: 128, blue: 0, alpha: 255 } };
const hub = { id: 'g2', name: 'HUB', channelIds: { string: 'c2' }, backgroundColor: { red: 255, green: 0, blue: 255, alpha: 255 } };
const unused = { id: 'g3', name: 'UNUSED', channelIds: null, backgroundColor: { red: 1, green: 2, blue: 3, alpha: 255 } };

/** c2 and c3 depend on c1. */
const dependencies = {
  channelDependency: [
    { dependentId: 'c2', dependencyId: 'c1' },
    { dependentId: 'c3', dependencyId: 'c1' },
  ],
};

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
function fullExport(withDependencies = false): CanonicalConfig {
  const config = afterRestart(withDependencies ? { channelDependencies: dependencies } : {});
  const tags: Record<string, Json> = { c1: { channelTag: lab }, c2: { channelTag: [lab, hub] }, c3: null };
  // "c3" hashes into bucket 0 of a Java HashSet and "c2" into bucket 15.
  const dependents: Record<string, Json> = { c1: withDependencies ? { string: ['c3', 'c2'] } : null, c2: null, c3: null };
  const dependencyOf: Json = withDependencies ? { string: 'c1' } : null;
  for (const ch of (config['channels'] as { channel: Obj[] }).channel) {
    const id = ch['id'] as string;
    ch['exportData'] = { metadata: { ...metadata }, dependentIds: dependents[id]!, dependencyIds: id === 'c1' ? null : dependencyOf, channelTags: tags[id]! };
  }
  return config;
}

const exportDataOf = (config: CanonicalConfig, id: string): Obj =>
  (config['channels'] as { channel: Obj[] }).channel.find((c) => c['id'] === id)!['exportData'] as Obj;

describe('withDerivedChannelLinks', () => {
  it('gives an export taken after a restart the links a full export holds, byte for byte', () => {
    expect(JSON.stringify(withDerivedChannelLinks(afterRestart()))).toBe(JSON.stringify(fullExport()));
    const restarted = afterRestart({ channelDependencies: dependencies });
    expect(JSON.stringify(withDerivedChannelLinks(restarted))).toBe(JSON.stringify(fullExport(true)));
  });

  it('leaves a full export as it is, so trees pulled before the change stay put', () => {
    expect(JSON.stringify(withDerivedChannelLinks(fullExport()))).toBe(JSON.stringify(fullExport()));
    expect(JSON.stringify(withDerivedChannelLinks(fullExport(true)))).toBe(JSON.stringify(fullExport(true)));
  });

  it('follows the server-level lists when a channel copy disagrees with them', () => {
    const config = fullExport(true);
    exportDataOf(config, 'c1')['channelTags'] = null;
    exportDataOf(config, 'c3')['channelTags'] = { channelTag: hub };
    exportDataOf(config, 'c1')['dependentIds'] = { string: 'c2' };
    exportDataOf(config, 'c3')['dependencyIds'] = null;
    expect(withDerivedChannelLinks(config)).toEqual(fullExport(true));
  });

  it('writes a lone dependency id bare, several as a list, and none as null', () => {
    const out = withDerivedChannelLinks(afterRestart({ channelDependencies: { channelDependency: { dependentId: 'c2', dependencyId: 'c1' } } }));
    expect(exportDataOf(out, 'c1')).toMatchObject({ dependentIds: { string: 'c2' }, dependencyIds: null });
    expect(exportDataOf(out, 'c2')).toMatchObject({ dependentIds: null, dependencyIds: { string: 'c1' } });
    expect(exportDataOf(out, 'c3')).toMatchObject({ dependentIds: null, dependencyIds: null });
    expect(exportDataOf(withDerivedChannelLinks(afterRestart({ channelDependencies: dependencies })), 'c1')['dependentIds']).toEqual({ string: ['c3', 'c2'] });
  });

  it('gives every channel a null copy when the server has no tags', () => {
    const out = withDerivedChannelLinks(afterRestart({ channelTags: null }));
    for (const id of ['c1', 'c2', 'c3']) expect(exportDataOf(out, id)['channelTags']).toBeNull();
  });

  it('leaves the dependency links of a Mirth without channel dependencies as exported', () => {
    const config = afterRestart();
    delete config['channelDependencies'];
    exportDataOf(config, 'c1')['dependentIds'] = { string: 'c2' };
    expect(exportDataOf(withDerivedChannelLinks(config), 'c1')).toEqual({ metadata, dependentIds: { string: 'c2' }, channelTags: { channelTag: lab } });
  });

  it('leaves an export from a Mirth without channel tags or dependencies untouched', () => {
    const config = afterRestart();
    delete config['channelTags'];
    delete config['channelDependencies'];
    expect(withDerivedChannelLinks(config)).toBe(config);
  });

  it('does not share tag objects between channels or with the input', () => {
    const input = afterRestart();
    const out = withDerivedChannelLinks(input);
    ((exportDataOf(out, 'c1')['channelTags'] as Obj)['channelTag'] as Obj)['name'] = 'changed';
    expect(((exportDataOf(out, 'c2')['channelTags'] as Obj)['channelTag'] as Obj[])[0]!['name']).toBe('LAB');
    expect(exportDataOf(input, 'c1')).toEqual({ metadata });
  });
});

// Each expected order is what `Collectors.toSet()` iterates in Java (generated with jshell on JDK 25;
// HashMap's ordering is unchanged since Java 8).
describe('javaHashSetOrder', () => {
  it('orders ids by hash bucket, as Java does', () => {
    expect(javaHashSetOrder([
      '082e99af-e218-bdc1-9244-f8cfedb5971e', '702617f0-f7d3-96f7-16e9-f7fe771cf2cb', 'b09a1485-a719-d05c-64af-26566317d9f7',
      '929bdfe5-3b1d-2a2e-1acc-9dcb92cc01f6', '5b87359b-c8d1-c77d-f147-57c8d82de93f',
    ])).toEqual([
      '929bdfe5-3b1d-2a2e-1acc-9dcb92cc01f6', '5b87359b-c8d1-c77d-f147-57c8d82de93f', 'b09a1485-a719-d05c-64af-26566317d9f7',
      '082e99af-e218-bdc1-9244-f8cfedb5971e', '702617f0-f7d3-96f7-16e9-f7fe771cf2cb',
    ]);
  });

  it('uses the larger table Java grows to past 12 ids', () => {
    expect(javaHashSetOrder([
      '9d51ed93-dccf-c01e-900d-8a0b62b93c85', 'b24efd99-3e67-5de5-5181-6dc810a1f908', 'f1618f19-179f-7912-a3c6-d5190144e027',
      'f4252d2a-d158-a80b-728a-3295b2f3103a', 'ed5c4ed2-9f47-364b-953d-f73d5b9dd69e', 'cb46c184-6c21-169a-0635-6a96f6a50f10',
      '3b95b7e5-627c-447e-63d2-611d335ba43e', '25cb80d7-35ad-48f1-506d-74d75cfb059b', 'a1312ab7-06bc-d653-f5f6-a444e6f7a672',
      '1d6c96df-f786-afa1-a9c6-7b833d35da3e', '7c65c173-5083-4ee7-39f6-2ba71fbfa238', '51d24159-5fe0-fef3-4217-346d52914030',
      'bcaa4488-b1a8-5c4b-5789-8415fd1ba2a0', '393a8c85-ebf3-7160-6839-318c4778fdfd',
    ])).toEqual([
      '25cb80d7-35ad-48f1-506d-74d75cfb059b', 'a1312ab7-06bc-d653-f5f6-a444e6f7a672', '9d51ed93-dccf-c01e-900d-8a0b62b93c85',
      '393a8c85-ebf3-7160-6839-318c4778fdfd', '7c65c173-5083-4ee7-39f6-2ba71fbfa238', '1d6c96df-f786-afa1-a9c6-7b833d35da3e',
      '3b95b7e5-627c-447e-63d2-611d335ba43e', 'f1618f19-179f-7912-a3c6-d5190144e027', 'ed5c4ed2-9f47-364b-953d-f73d5b9dd69e',
      'cb46c184-6c21-169a-0635-6a96f6a50f10', '51d24159-5fe0-fef3-4217-346d52914030', 'f4252d2a-d158-a80b-728a-3295b2f3103a',
      'bcaa4488-b1a8-5c4b-5789-8415fd1ba2a0', 'b24efd99-3e67-5de5-5181-6dc810a1f908',
    ]);
  });

  it('keeps insertion order for ids in the same bucket', () => {
    const a = 'dc20198e-8fe9-877a-8c4c-5ff47866d2fc';
    const b = 'da7b30b7-561f-1ec5-799e-a2d55b024a05';
    expect(javaHashSetOrder([a, b])).toEqual([a, b]);
    expect(javaHashSetOrder([b, a])).toEqual([b, a]);
  });
});
