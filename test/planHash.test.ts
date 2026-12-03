import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PLAN_HASH, planHash, planHashKey, scopedResources, wholeServerResources } from '../src/push/planHash.js';
import type { Change } from '../src/push/index.js';
import type { CanonicalConfig } from '../src/types.js';

const channel = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, revision: 1, deployScript: 'return;', ...extra });
const config = (...channels: Array<Record<string, unknown>>): CanonicalConfig => ({ channels: { channel: channels } } as CanonicalConfig);
const update = (id: string, label: string): Change => ({ kind: 'channel', op: 'update', id, label });

const KEY = Buffer.alloc(32, 7);

describe('planHash', () => {
  it('is a 64-character hex digest that ignores key order and line-ending style', () => {
    const a = planHash(KEY, { b: 1, a: ['x\r\ny'] });
    expect(a).toMatch(PLAN_HASH);
    expect(planHash(KEY, { a: ['x\ny'], b: 1 })).toBe(a);
    expect(planHash(KEY, { a: ['x\ny'], b: 2 })).not.toBe(a);
  });

  it('depends on the key, so a printed hash of secret-bearing content cannot be checked against guesses without it', () => {
    expect(planHash(Buffer.alloc(32, 8), { a: 1 })).not.toBe(planHash(KEY, { a: 1 }));
  });
});

describe('planHashKey', () => {
  let dir: string;
  const previous = process.env['CHANNELVAULT_CONFIG_DIR'];
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'channelvault-key-'));
    process.env['CHANNELVAULT_CONFIG_DIR'] = dir;
  });
  afterEach(async () => {
    process.env['CHANNELVAULT_CONFIG_DIR'] = previous;
    await rm(dir, { recursive: true, force: true });
  });

  it('creates one key on first use and returns the same one after, even when first uses race', async () => {
    const keys = await Promise.all([planHashKey(), planHashKey(), planHashKey()]);
    expect(keys[0]).toHaveLength(32);
    expect(keys.every((k) => k.equals(keys[0]!))).toBe(true);
    expect((await planHashKey()).equals(keys[0]!)).toBe(true);
    expect((await readdir(dir)).filter((f) => f.startsWith('plan-hash.key'))).toEqual(['plan-hash.key']);
  });

  it('refuses a damaged key file rather than replacing it', async () => {
    await writeFile(path.join(dir, 'plan-hash.key'), 'not a key');
    await expect(planHashKey()).rejects.toThrow(/not a plan-hash key/);
  });
});

describe('scopedResources', () => {
  const local = config(channel('c1', 'Alpha', { deployScript: '// edited' }), channel('c2', 'Beta'));
  const remote = config(channel('c1', 'Alpha'), channel('c2', 'Beta'));
  const hashOf = (l: CanonicalConfig, r: CanonicalConfig) => planHash(KEY, scopedResources([update('c1', 'Alpha')], l, r));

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
    const before = planHash(KEY, scopedResources([change], withLibs(lib('l1', 'One')), withLibs(lib('l1', 'One'), lib('l2', 'Two'))));
    const after = planHash(KEY, scopedResources([change], withLibs(lib('l1', 'One')), withLibs(lib('l1', 'One'), lib('l2', 'Two renamed'))));
    expect(after).not.toBe(before);
  });
});

describe('wholeServerResources', () => {
  it("ignores the export date, which every GET changes, but nothing else on the server", () => {
    const local = config(channel('c1', 'Alpha'));
    const hashOf = (r: CanonicalConfig) => planHash(KEY, wholeServerResources(local, r));
    expect(hashOf({ ...config(channel('c1', 'Alpha')), date: '1' })).toBe(hashOf({ ...config(channel('c1', 'Alpha')), date: '2' }));
    expect(hashOf(config(channel('c1', 'Alpha'), channel('c2', 'New')))).not.toBe(hashOf(config(channel('c1', 'Alpha'))));
  });
});
