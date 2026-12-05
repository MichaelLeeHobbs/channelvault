/**
 * Differences between servers that are representation, not content: what a
 * tree pulled from one installation must not report against another.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CanonicalConfig, Json } from '../src/types.js';
import { XmlConfigAdapter } from '../src/xml/index.js';
import { runCli } from './helpers/cli.js';
import { asXmlShape, startFakeMirth, type FakeMirth } from './helpers/fakeMirth.js';

type Obj = Record<string, Json>;

const CONTEXTS = ['SOURCE_RECEIVER', 'DESTINATION_FILTER_TRANSFORMER', 'DESTINATION_DISPATCHER', 'SOURCE_FILTER_TRANSFORMER'];

function fixture(): CanonicalConfig {
  return {
    '@version': '4.5.2',
    channels: { channel: [{
      id: 'c1', name: 'Alpha', revision: 1, deployScript: 'return;',
      exportData: { metadata: { enabled: true } },
    }] },
    codeTemplateLibraries: { codeTemplateLibrary: [{
      id: 'l1', name: 'Lib', revision: 1, includeNewChannels: false,
      enabledChannelIds: { string: ['c1'] }, disabledChannelIds: null,
      codeTemplates: { codeTemplate: [{
        id: 't1', name: 'trim', revision: 1,
        contextSet: { delegate: { contextType: [...CONTEXTS] } },
        properties: { type: 'FUNCTION', code: 'function trim() {}' },
      }] },
    }] },
  };
}

let dir: string, tree: string, mirth: FakeMirth, env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'channelvault-diff-'));
  tree = path.join(dir, 'tree');
  mirth = await startFakeMirth(fixture());
  env = { MIRTH_HOST: '127.0.0.1', MIRTH_PORT: String(mirth.port), MIRTH_USER: 'u', MIRTH_PASS: 'p' };
  const pull = await runCli(['pull', tree, '--no-https'], env);
  expect(pull.status, pull.stderr).toBe(0);
});
afterEach(async () => {
  await mirth?.close();
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const run = (...args: string[]) => runCli([...args, '--no-https'], env);
const serverTemplate = (): Obj => {
  const libs = (mirth.config['codeTemplateLibraries'] as { codeTemplateLibrary: Obj[] }).codeTemplateLibrary;
  return ((libs[0]!['codeTemplates'] as Obj)['codeTemplate'] as Obj[])[0]!;
};
const serverExportData = (): Obj => (mirth.config['channels'] as { channel: Obj[] }).channel[0]!['exportData'] as Obj;

describe('diff and push across representations', () => {
  // Mirth holds context types in a Java set; another server lists them in another order (seen on 4.5.0).
  it('compares a code template\'s context types as a set', async () => {
    serverTemplate()['contextSet'] = { delegate: { contextType: [...CONTEXTS].reverse() } };

    const diff = await run('diff', tree, '--json');
    expect(diff.status, diff.stdout).toBe(0);
    expect(JSON.parse(diff.stdout)).toMatchObject({ clean: true, files: [] });

    const plan = await run('push', tree, '--plan-only', '--backup-dir', path.join(dir, 'backups'));
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).not.toMatch(/update\s+code template/);
  });

  it('still reports a context type that was added or removed', async () => {
    serverTemplate()['contextSet'] = { delegate: { contextType: CONTEXTS.slice(1) } };
    const diff = await run('diff', tree, '--json');
    expect(diff.status).toBe(1);
  });

  // Mirth flips these between absent and null after unrelated saves.
  it('treats null channel tags and dependency links as absent', async () => {
    Object.assign(serverExportData(), { channelTags: null, dependentIds: null, dependencyIds: null });
    const diff = await run('diff', tree, '--json');
    expect(diff.status, diff.stdout).toBe(0);
    expect(JSON.parse(diff.stdout)).toMatchObject({ clean: true, files: [] });
  });

  it('still reports channel tags that hold something', async () => {
    serverExportData()['channelTags'] = { channelTag: [{ id: 'g1', name: 'lab', channelIds: { string: ['c1'] } }] };
    const diff = await run('diff', tree, '--json');
    expect(diff.status).toBe(1);
  });

  // After a restart Mirth exports no channel's own tag copy until it reads the channel singly (seen on 4.5.2).
  it('takes channel tag copies from the server-level list, so a Mirth restart is no difference', async () => {
    const lab = { id: 'g1', name: 'lab', channelIds: { string: 'c1' } };
    mirth.config['channelTags'] = { channelTag: lab };
    Object.assign(serverExportData(), { channelTags: { channelTag: lab } });
    expect((await run('pull', tree)).status).toBe(0);
    const channelFile = path.join(tree, 'channels', 'Alpha', 'channel.json');
    const pulled = await readFile(channelFile, 'utf8');
    expect(JSON.parse(pulled).exportData.channelTags).toEqual({ channelTag: lab });

    delete serverExportData()['channelTags'];
    const diff = await run('diff', tree, '--json');
    expect(diff.status, diff.stdout).toBe(0);
    expect((await run('pull', tree)).status).toBe(0);
    expect(await readFile(channelFile, 'utf8')).toBe(pulled);
  });

  it('takes channel dependency links from the server-level list, so a Mirth restart is no difference', async () => {
    (mirth.config['channels'] as { channel: Obj[] }).channel.push({ id: 'c2', name: 'Beta', revision: 1, exportData: { metadata: { enabled: true } } });
    mirth.config['channelDependencies'] = { channelDependency: { dependentId: 'c2', dependencyId: 'c1' } };
    Object.assign(serverExportData(), { dependentIds: { string: 'c2' }, dependencyIds: null });
    expect((await run('pull', tree)).status).toBe(0);
    const channelFile = path.join(tree, 'channels', 'Alpha', 'channel.json');
    const pulled = await readFile(channelFile, 'utf8');
    expect(JSON.parse(pulled).exportData.dependentIds).toEqual({ string: 'c2' });

    delete serverExportData()['dependentIds'];
    delete serverExportData()['dependencyIds'];
    const diff = await run('diff', tree, '--json');
    expect(diff.status, diff.stdout).toBe(0);
    expect((await run('pull', tree)).status).toBe(0);
    expect(await readFile(channelFile, 'utf8')).toBe(pulled);
  });

  it('still reports a channel removed from a tag in the server-level list', async () => {
    const lab = { id: 'g1', name: 'lab', channelIds: { string: 'c1' } };
    mirth.config['channelTags'] = { channelTag: lab };
    expect((await run('pull', tree)).status).toBe(0);
    mirth.config['channelTags'] = { channelTag: { ...lab, channelIds: null } };
    const diff = await run('diff', tree, '--json');
    expect(diff.status).toBe(1);
    const files = (JSON.parse(diff.stdout) as { files: Array<{ path: string }> }).files.map((f) => f.path.replace(/\\/g, '/'));
    expect(files).toEqual(['channels/Alpha/channel.json', 'server/configuration.json']);
  });
});

// A restart reorders both on 4.5.2: Mirth holds context types in a Set and plugin properties in java.util.Properties.
describe('a Mirth restart that reorders code template contexts and the data pruner\'s properties', () => {
  const PRUNER = ['enabled', 'archiverOptions', 'archiveEnabled', 'includeAttachments'];
  const pruner = (names: string[]): Json => ({ entry: { string: 'Data Pruner', properties: { property: names.map((n) => ({ '@name': n, $: `${n}-value` })) } } });
  const libraryFile = () => path.join(tree, 'codeTemplates', 'Lib', 'library.json');
  const configFile = () => path.join(tree, 'server', 'configuration.json');
  const restart = () => {
    serverTemplate()['contextSet'] = { delegate: { contextType: [...CONTEXTS].reverse() } };
    mirth.config['pluginProperties'] = pruner([...PRUNER].reverse());
  };

  beforeEach(async () => {
    mirth.config['pluginProperties'] = pruner(PRUNER);
    expect((await run('pull', tree)).status).toBe(0);
  });

  it('changes no file on the next pull, and diff is clean', async () => {
    const before = [await readFile(libraryFile(), 'utf8'), await readFile(configFile(), 'utf8')];
    restart();
    const diff = await run('diff', tree, '--json');
    expect(diff.status, diff.stdout).toBe(0);
    expect((await run('pull', tree)).status).toBe(0);
    expect([await readFile(libraryFile(), 'utf8'), await readFile(configFile(), 'utf8')]).toEqual(before);
  });

  it('still reports a pruner property added or removed', async () => {
    mirth.config['pluginProperties'] = pruner(PRUNER.slice(1));
    const diff = await run('diff', tree, '--json');
    expect(diff.status).toBe(1);
    expect((JSON.parse(diff.stdout) as { files: Array<{ path: string }> }).files.map((f) => f.path.replace(/\\/g, '/'))).toEqual(['server/configuration.json']);
  });

  it('lets a push of an edited template pass the "changed during the push" check when the server answers in another order', async () => {
    restart();
    // The single read answers in yet another order than the configuration read.
    mirth.onRequest = (req) => {
      if (req.method !== 'GET' || req.path !== '/api/codeTemplates/t1') return;
      const template = structuredClone(serverTemplate());
      template['contextSet'] = { delegate: { contextType: [CONTEXTS[2]!, CONTEXTS[0]!, CONTEXTS[3]!, CONTEXTS[1]!] } };
      return { status: 200, body: { codeTemplate: template } };
    };
    await writeFile(path.join(tree, 'codeTemplates', 'Lib', 'trim.js'), 'function trim() { return 1; }');
    const push = await run('push', tree, '--yes', '--backup-dir', path.join(dir, 'backups'));
    expect(push.status, push.stderr).toBe(0);
    expect(mirth.writes.some((w) => w.method === 'PUT' && w.path === '/api/codeTemplates/t1')).toBe(true);
  });

  it('writes them in the same order as an explode of a backup that lists them in another', async () => {
    restart();
    const backup = path.join(dir, 'backup.xml');
    await writeFile(backup, new XmlConfigAdapter().build(asXmlShape(mirth.config) as CanonicalConfig));
    const exploded = path.join(dir, 'exploded');
    const result = await runCli(['explode', backup, exploded], env);
    expect(result.status, result.stderr).toBe(0);

    const read = async (root: string) => {
      const library = JSON.parse(await readFile(path.join(root, 'codeTemplates', 'Lib', 'library.json'), 'utf8')) as Obj;
      const config = JSON.parse(await readFile(path.join(root, 'server', 'configuration.json'), 'utf8')) as Obj;
      const template = ((library['codeTemplates'] as Obj)['codeTemplate'] as Obj[] | Obj);
      const properties = ((config['pluginProperties'] as { entry: Obj | Obj[] }).entry as Obj | Obj[]);
      const entry = (Array.isArray(properties) ? properties[0] : properties)!;
      return {
        contexts: ((Array.isArray(template) ? template[0] : template)!['contextSet'] as { delegate: Obj }).delegate['contextType'],
        properties: ((entry['properties'] as Obj)['property'] as Obj[]).map((p) => p['@name'] ?? p['@_name']),
      };
    };
    const pulled = await read(tree);
    expect(pulled.contexts).toEqual([...CONTEXTS].sort());
    expect(await read(exploded)).toEqual(pulled);
  });
});

describe('a code template holding a character XML 1.0 forbids', () => {
  // The production incident: U+FFFE in a regex inside a code template.
  it('is refused before any backup or save, naming the template and its file', async () => {
    await writeFile(path.join(tree, 'codeTemplates', 'Lib', 'trim.js'), 'function trim() { return /[\uFFFE]/; }');
    const result = await run('push', tree, '--yes', '--backup-dir', path.join(dir, 'backups'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Lib › trim › code: line 1, column 28 of the value (U+FFFE)');
    expect(result.stderr).toContain('codeTemplates/Lib/trim.js:1:28 (U+FFFE)');
    expect(mirth.writes).toEqual([]);
  });
});

describe('diff without the values behind the tree\'s placeholders', () => {
  let secretTree: string;
  beforeEach(async () => {
    (mirth.config['channels'] as { channel: Obj[] }).channel[0]!['password'] = 'hunter2-secret';
    secretTree = path.join(dir, 'secret-tree');
    const pull = await runCli(['pull', secretTree, '--no-https'], env);
    expect(pull.status, pull.stderr).toBe(0);
  });

  it('compares cleanly when the env file holds every value', async () => {
    const diff = await run('diff', secretTree, '--json');
    expect(diff.status, diff.stderr).toBe(0);
    expect(JSON.parse(diff.stdout)).toMatchObject({ clean: true, secretDrift: [] });
  });

  it('exits 2 with [env-missing], naming the file it looked for, instead of reporting every secret as drift', async () => {
    await rm(path.join(secretTree, '.env'));
    const diff = await run('diff', secretTree, '--json');
    expect(diff.status).toBe(2);
    expect(diff.stderr).toContain('[env-missing]');
    expect(diff.stderr).toContain(path.join(secretTree, '.env'));
    expect(diff.stderr).toContain('--dotenv');
    expect(diff.stdout).not.toContain('secretDrift');
  });

  it('exits 2 with [env-incomplete], naming the missing variables, when the env file lacks some', async () => {
    await writeFile(path.join(secretTree, '.env'), 'UNRELATED=1\n');
    const diff = await run('diff', secretTree);
    expect(diff.status).toBe(2);
    expect(diff.stderr).toContain('[env-incomplete]');
    expect(diff.stderr).toContain('ALPHA__PASSWORD');
    expect(diff.stderr).not.toContain('hunter2-secret');
  });

  // An agent adds a channel with a placeholder; a person fills in its value later.
  it('still diffs a new channel whose placeholder has no value yet', async () => {
    const channelDir = path.join(secretTree, 'channels', 'Alpha');
    const newDir = path.join(secretTree, 'channels', 'Beta');
    await cp(channelDir, newDir, { recursive: true });
    const file = path.join(newDir, 'channel.json');
    const channel = JSON.parse(await readFile(file, 'utf8')) as Obj;
    Object.assign(channel, { id: 'c2', name: 'Beta', password: '{{env:BETA__PASSWORD}}' });
    await writeFile(file, JSON.stringify(channel, null, 2));

    const diff = await run('diff', secretTree, '--json');
    expect(diff.status, diff.stderr).toBe(1);
    const result = JSON.parse(diff.stdout) as { files: Array<{ change: string }>; secretDrift: string[]; notes: string[] };
    expect(result.files.some((f) => f.change === 'only-in-tree')).toBe(true);
    expect(result.secretDrift).toEqual([]);
    expect(result.notes.join('\n')).toContain('no value yet for BETA__PASSWORD');
  });

  it('accepts values supplied by the process environment instead of a file', async () => {
    await rm(path.join(secretTree, '.env'));
    const diff = await runCli(['diff', secretTree, '--no-https'], { ...env, ALPHA__PASSWORD: 'hunter2-secret' });
    expect(diff.status, diff.stderr).toBe(0);
  });
});
