import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Profile } from '../src/profiles.js';
import type { TasksFile } from '../src/vscode.js';
import { startFakeMirth, type FakeMirth } from './helpers/fakeMirth.js';
import { runCli } from './helpers/cli.js';

let dir: string, config: string, tree: string, mirth: FakeMirth | undefined;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'channelvault-vscode-'));
  config = path.join(dir, 'config');
  tree = path.join(dir, 'mirth');
  env = { CHANNELVAULT_CONFIG_DIR: config, MIRTH_PROFILE: '', MIRTH_HOST: '', MIRTH_PORT: '', MIRTH_USER: '', MIRTH_PASS: '', MIRTH_TLS_FINGERPRINT: '' };
});
afterEach(async () => {
  await mirth?.close();
  mirth = undefined;
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const run = (args: string[]) => runCli(args, env);
const tasksFile = (ws = tree) => path.join(ws, '.vscode', 'tasks.json');
const settingsFile = (ws = tree) => path.join(ws, '.vscode', 'settings.json');
const readTasks = async (ws = tree) => JSON.parse(await readFile(tasksFile(ws), 'utf8')) as TasksFile;

async function saveProfiles(profiles: Record<string, Profile>) {
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, 'profiles.json'), JSON.stringify({ profiles }));
  await writeFile(path.join(config, 'credentials'), Object.keys(profiles).map(n => `${n}=pw-${n}-123456\n`).join(''));
}

describe('init-vscode', () => {
  it('writes valid JSON tasks and settings into a tree that does not exist yet, and reports them with --json', async () => {
    const r = await run(['init-vscode', tree, '--json']);
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ tasksFile: tasksFile(), settingsFile: settingsFile(), settingsWritten: true, profiles: [], defaultProfile: null });
    const tasks = await readTasks();
    expect(tasks.version).toBe('2.0.0');
    expect(tasks.tasks.map(t => t.label)).toContain('channelvault: push (plan only)');
    expect(JSON.parse(await readFile(settingsFile(), 'utf8'))['files.exclude']).toEqual({ '**/.secrets': true });
  });

  it('every task\'s command runs (--help)', async () => {
    expect((await run(['init-vscode', tree])).status).toBe(0);
    const tasks = await readTasks();
    // Spawned in parallel: N sequential Node start-ups outlast the test timeout on a loaded Windows machine (#55).
    // Commander answers --help before the preAction hook, so no spawn takes the tree lock.
    const results = await Promise.all(tasks.tasks.map(async task => {
      const resolved = task.args.map(a => a.replace('${workspaceFolder}', tree).replace('${input:profile}', 'dev'));
      return { task, r: await run([...resolved, '--help']) };
    }));
    for (const { task, r } of results) {
      expect(r.status, `${task.label}: ${r.stderr}`).toBe(0);
      expect(r.stdout, `${task.label}: ${r.stdout}`).toContain(`Usage: channelvault ${task.args[0]}`);
    }
  });

  it('refuses to replace an existing tasks.json without --force, and writes nothing', async () => {
    await mkdir(path.join(tree, '.vscode'), { recursive: true });
    await writeFile(tasksFile(), '{"mine":true}');
    const r = await run(['init-vscode', tree]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [file-exists]');
    expect(await readFile(tasksFile(), 'utf8')).toBe('{"mine":true}');
    expect(existsSync(settingsFile())).toBe(false);
  });

  it('replaces tasks.json with --force but never an existing settings.json', async () => {
    await mkdir(path.join(tree, '.vscode'), { recursive: true });
    await writeFile(tasksFile(), '{"mine":true}');
    await writeFile(settingsFile(), '// my settings\n{}');
    const r = await run(['init-vscode', tree, '--force']);
    expect(r.status, r.stderr).toBe(0);
    expect((await readTasks()).version).toBe('2.0.0');
    expect(await readFile(settingsFile(), 'utf8')).toBe('// my settings\n{}');
    expect(r.stdout).toContain(`left ${settingsFile()} as it is`);
  });

  it('names the tree below the workspace with --workspace, and refuses a tree outside it', async () => {
    const r = await run(['init-vscode', tree, '--workspace', dir]);
    expect(r.status, r.stderr).toBe(0);
    expect((await readTasks(dir)).tasks.find(t => t.args[0] === 'pull')!.args[1]).toBe('${workspaceFolder}/mirth');

    const outside = await run(['init-vscode', dir, '--workspace', tree]);
    expect(outside.status).toBe(1);
    expect(outside.stderr).toContain('error: [tree-outside-workspace]');
  });

  it('offers the saved profiles, defaults to the tree\'s own, and a later pull keeps .vscode', async () => {
    mirth = await startFakeMirth({ '@version': '4.5.2', channels: { channel: [{ id: 'c1', name: 'Alpha', revision: 1, deployScript: 'return;' }] } });
    const profile = (serverId?: string): Profile => ({ host: '127.0.0.1', port: mirth!.port, user: 'u', https: false, ...(serverId ? { serverId } : {}) });
    await saveProfiles({ dev: profile('other-installation'), prod: profile(mirth.serverId) });
    expect((await run(['pull', tree, '--profile', 'prod'])).status).toBe(0);

    const r = await run(['init-vscode', tree, '--json']);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ profiles: ['dev', 'prod'], defaultProfile: 'prod' });
    expect((await readTasks()).inputs[0]).toMatchObject({ type: 'pickString', options: ['dev', 'prod'], default: 'prod' });

    const again = await run(['pull', tree, '--profile', 'prod']);
    expect(again.status, again.stderr).toBe(0);
    expect(existsSync(tasksFile())).toBe(true);
  });

  it('preselects no profile when two profiles own the tree, which the CLI itself calls ambiguous', async () => {
    mirth = await startFakeMirth({ '@version': '4.5.2', channels: { channel: [{ id: 'c1', name: 'Alpha', revision: 1 }] } });
    const profile: Profile = { host: '127.0.0.1', port: mirth.port, user: 'u', https: false, serverId: mirth.serverId };
    await saveProfiles({ blue: profile, green: profile });
    expect((await run(['pull', tree, '--profile', 'blue'])).status).toBe(0);
    const r = await run(['init-vscode', tree, '--json']);
    expect(JSON.parse(r.stdout)).toMatchObject({ defaultProfile: null });
    expect((await readTasks()).inputs[0]).not.toHaveProperty('default');
  });

  it('pulls into a folder that holds only .vscode, the first-run flow, and keeps the tasks', async () => {
    mirth = await startFakeMirth({ '@version': '4.5.2', channels: { channel: [{ id: 'c1', name: 'Alpha', revision: 1 }] } });
    await saveProfiles({ prod: { host: '127.0.0.1', port: mirth.port, user: 'u', https: false, serverId: mirth.serverId } });
    expect((await run(['init-vscode', tree])).status).toBe(0);
    const r = await run(['pull', tree, '--profile', 'prod']);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(path.join(tree, 'channels', 'Alpha', 'channel.json'))).toBe(true);
    expect((await readTasks()).version).toBe('2.0.0');
  });
});
