import { describe, expect, it } from 'vitest';

import { PLAN_HASH, planHash, scopedResources, wholeServerResources } from '../src/push/planHash.js';
import type { Change } from '../src/push/index.js';
import type { CanonicalConfig } from '../src/types.js';

const channel = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, revision: 1, deployScript: 'return;', ...extra });
const config = (...channels: Array<Record<string, unknown>>): CanonicalConfig => ({ channels: { channel: channels } } as CanonicalConfig);
const update = (id: string, label: string): Change => ({ kind: 'channel', op: 'update', id, label });

describe('planHash', () => {
  it('is a 64-character hex digest that ignores key order and line-ending style', () => {
    const a = planHash({ b: 1, a: ['x\r\ny'] });
    expect(a).toMatch(PLAN_HASH);
    expect(planHash({ a: ['x\ny'], b: 1 })).toBe(a);
    expect(planHash({ a: ['x\ny'], b: 2 })).not.toBe(a);
  });
});

describe('scopedResources', () => {
  const local = config(channel('c1', 'Alpha', { deployScript: '// edited' }), channel('c2', 'Beta'));
  const remote = config(channel('c1', 'Alpha'), channel('c2', 'Beta'));
  const hashOf = (l: CanonicalConfig, r: CanonicalConfig) => planHash(scopedResources([update('c1', 'Alpha')], l, r));

  it("changes when the tree's copy of a planned resource changes", () => {
    expect(hashOf(config(channel('c1', 'Alpha', { deployScript: '// edited again' }), channel('c2', 'Beta')), remote)).not.toBe(hashOf(local, remote));
  });

  it("changes when the server's copy or its revision changes, since that is what the push overwrites", () => {
    expect(hashOf(local, config(channel('c1', 'Alpha', { deployScript: '// someone else' }), channel('c2', 'Beta')))).not.toBe(hashOf(local, remote));
    expect(hashOf(local, config(channel('c1', 'Alpha', { revision: 2 }), channel('c2', 'Beta')))).not.toBe(hashOf(local, remote));
  });

  it('ignores resources the plan does not write, so an unrelated edit does not make the plan stale', () => {
    expect(hashOf(local, config(channel('c1', 'Alpha'), channel('c2', 'Beta', { deployScript: '// unrelated' })))).toBe(hashOf(local, remote));
  });

  it("ignores the server's volatile fields, which Mirth changes after unrelated saves", () => {
    const touched = config(channel('c1', 'Alpha', { lastModified: { time: 5 }, exportData: { channelTags: null } }), channel('c2', 'Beta'));
    expect(hashOf(local, touched)).toBe(hashOf(local, config(channel('c1', 'Alpha', { exportData: {} }), channel('c2', 'Beta'))));
  });

  it('takes every library when any library changes, since the library list is saved as a whole', () => {
    const lib = (id: string, name: string) => ({ id, name, revision: 1, codeTemplates: { codeTemplate: [] } });
    const withLibs = (...libs: Array<Record<string, unknown>>): CanonicalConfig => ({ codeTemplateLibraries: { codeTemplateLibrary: libs } } as CanonicalConfig);
    const change: Change = { kind: 'library', op: 'update', id: 'l1', label: 'One' };
    const before = planHash(scopedResources([change], withLibs(lib('l1', 'One')), withLibs(lib('l1', 'One'), lib('l2', 'Two'))));
    const after = planHash(scopedResources([change], withLibs(lib('l1', 'One')), withLibs(lib('l1', 'One'), lib('l2', 'Two renamed'))));
    expect(after).not.toBe(before);
  });
});

describe('wholeServerResources', () => {
  it("ignores the export date, which every GET changes, but nothing else on the server", () => {
    const local = config(channel('c1', 'Alpha'));
    const hashOf = (r: CanonicalConfig) => planHash(wholeServerResources(local, r));
    expect(hashOf({ ...config(channel('c1', 'Alpha')), date: '1' })).toBe(hashOf({ ...config(channel('c1', 'Alpha')), date: '2' }));
    expect(hashOf(config(channel('c1', 'Alpha'), channel('c2', 'New')))).not.toBe(hashOf(config(channel('c1', 'Alpha'))));
  });
});
