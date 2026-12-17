/** `pull --commit` and `explode --commit` (issue #40): commit exactly what the command wrote, for scheduled drift jobs. */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { CanonicalConfig, Json } from '../src/types.js';
import { runCli } from './helpers/cli.js';
import { startFakeMirth, type FakeMirth } from './helpers/fakeMirth.js';

type Obj = Record<string, Json>;
const SAMPLE = fileURLToPath(new URL('./fixtures/serverConfiguration.sample.xml', import.meta.url));
const PROPERTY = 'com.mirth.connect.util.ConfigurationProperty';

function fixture(): CanonicalConfig {
  const channel = (id: string, name: string): Obj => ({ id, name, revision: 1, deployScript: `// ${name}`, exportData: { metadata: { enabled: true } } });
  return {
    '@version': '4.5.2',
    channels: { channel: [channel('c1', 'ADT Router'), channel('c2', 'Lab [ORU]*')] },
    configurationMap: { entry: [{ string: 'SFTP_PASSWORD', [PROPERTY]: { value: 'Hunter22!sftp', comment: null } }] },
  };
}

let templates: string, newRepo: string, pulledRepo: string;
let dir: string, repo: string, tree: string, mirth: FakeMirth, env: NodeJS.ProcessEnv;
const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
const head = () => git('rev-parse', 'HEAD').stdout.trim();
const committed = (rev = 'HEAD') => git('show', '--name-only', '--format=', rev).stdout.split('\n').filter(Boolean).sort();
const subject = (rev = 'HEAD') => git('log', '-1', '--format=%B', rev).stdout.trim();
const pull = (...extra: string[]) => runCli(['pull', tree, '--no-https', '--commit', ...extra], env);

function workIn(folder: string): void {
  dir = folder;
  repo = path.join(dir, 'repo');
  tree = path.join(repo, 'mirth');
  env = { MIRTH_HOST: '127.0.0.1', MIRTH_PORT: String(mirth.port), MIRTH_USER: 'u', MIRTH_PASS: 'p', GIT_CEILING_DIRECTORIES: dir };
}

// One `pull --commit` starts over 20 git processes, so a runner slow to start them can use up a test's timeout (issue #80).
// Prepare the starting repositories once, and keep each test to one CLI run.
beforeAll(async () => {
  // Shared, because a pulled tree records the server's URL and id.
  mirth = await startFakeMirth(fixture());
  templates = await mkdtemp(path.join(tmpdir(), 'channelvault-commit-templates-'));
  workIn(path.join(templates, 'new'));
  newRepo = repo;
  await mkdir(repo, { recursive: true });
  expect(git('init', '-q').status).toBe(0);
  await appendFile(path.join(repo, '.git', 'config'), [
    '[user]', 'email = t@example.com', 'name = t',
    '[commit]', 'gpgsign = false',
    // The developer's own hooks must not run in tests.
    '[core]', 'autocrlf = false', 'hooksPath = .hooks',
    // Background maintenance could change a repository while it is copied or deleted.
    '[maintenance]', 'auto = false', '',
  ].join('\n'));
  await writeFile(path.join(repo, 'notes.txt'), 'one\n');
  expect(git('add', 'notes.txt').status).toBe(0);
  expect(git('commit', '-q', '-m', 'init').status).toBe(0);

  workIn(path.join(templates, 'pulled'));
  pulledRepo = repo;
  await cp(newRepo, pulledRepo, { recursive: true });
  // Committed by hand: --commit starts almost 20 more git processes.
  const r = await runCli(['pull', tree, '--no-https'], env);
  expect(r.status, r.stderr).toBe(0);
  expect(git('add', 'mirth').status).toBe(0);
  expect(git('commit', '-q', '-m', 'pull').status).toBe(0);
  // afterEach deletes `dir`, which must never be a template.
  dir = '';
}, 20_000); // a test's limit: the default 10 s is less than this takes on a runner as slow as issue #80's
afterAll(async () => {
  await mirth?.close();
  if (templates) await rm(templates, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

beforeEach(async () => {
  mirth.config = fixture();
  workIn(await mkdtemp(path.join(tmpdir(), 'channelvault-commit-')));
});
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('pull --commit', () => {
  beforeEach(() => cp(newRepo, repo, { recursive: true }));

  it('commits only the paths the pull wrote, never the env file, and leaves unrelated edits out', async () => {
    await writeFile(path.join(repo, 'notes.txt'), 'two\n');
    await writeFile(path.join(repo, 'staged.txt'), 'staged\n');
    expect(git('add', 'staged.txt').status).toBe(0);

    const r = await pull();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^committed [0-9a-f]{12}: pull: 127\.0\.0\.1:\d+ \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ \(2 channels, server configuration changed\)$/m);

    const files = committed();
    expect(files).toContain('mirth/channelvault.json');
    expect(files).toContain('mirth/.gitignore');
    expect(files.some((f) => f.startsWith('mirth/channels/Lab'))).toBe(true);
    expect(files.every((f) => f.startsWith('mirth/'))).toBe(true);
    expect(files.some((f) => f.endsWith('.env') || f.includes('.secrets'))).toBe(false);
    expect(existsSync(path.join(tree, '.env'))).toBe(true);
    expect(subject()).toMatch(/\n\nChannels: ADT-Router, Lab/);
    expect(git('status', '--porcelain').stdout).toBe(' M notes.txt\nA  staged.txt\n');
  });

  it('uses --message as given', async () => {
    const r = await pull('--message', 'nightly drift');
    expect(r.status, r.stderr).toBe(0);
    expect(subject()).toBe('nightly drift');
  });

  it('refuses outside a git work tree and writes nothing', async () => {
    const outside = path.join(dir, 'plain', 'mirth');
    const r = await runCli(['pull', outside, '--no-https', '--commit'], env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [not-a-repo]');
    expect(existsSync(outside)).toBe(false);
  });

  it('refuses before pulling when git would commit an existing env file', async () => {
    const envFile = path.join(repo, 'prod.env');
    await writeFile(envFile, 'OTHER=1\n');
    const r = await pull('--dotenv', envFile);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [env-not-ignored]');
    expect(r.stderr).toContain('Nothing was written');
    expect(existsSync(tree)).toBe(false);
  });

  it('writes but does not commit when the pull creates an env file git would commit', async () => {
    const envFile = path.join(repo, 'prod.env');
    const before = head();
    const r = await pull('--dotenv', envFile);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [env-not-ignored]');
    expect(r.stderr).toContain('The tree was written but not committed');
    expect(r.stdout).toContain('pulled 2 channels');
    expect(existsSync(path.join(tree, 'channelvault.json'))).toBe(true);
    expect(head()).toBe(before);
    expect(git('ls-files', 'prod.env').stdout).toBe('');
  });

  it('allows an env file another repository would commit, since this commit never reaches it', async () => {
    const other = path.join(dir, 'dotfiles');
    await mkdir(other);
    expect(spawnSync('git', ['init', '-q'], { cwd: other }).status).toBe(0);
    const envFile = path.join(other, 'prod.env');
    await writeFile(envFile, 'OTHER=1\n');
    const r = await pull('--dotenv', envFile);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('committed ');
  });

  it('refuses before writing when git ignores the whole tree', async () => {
    await writeFile(path.join(repo, '.gitignore'), 'mirth\n');
    expect(git('add', '.gitignore').status).toBe(0);
    expect(git('commit', '-q', '-m', 'ignore').status).toBe(0);
    const r = await pull();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [tree-ignored]');
    expect(r.stderr).toContain('Nothing was written');
    expect(existsSync(tree)).toBe(false);
  });

  it('writes but does not commit when git ignores a pulled channel, rather than reporting no change', async () => {
    await writeFile(path.join(repo, '.gitignore'), 'ADT-Router/\n');
    expect(git('add', '.gitignore').status).toBe(0);
    expect(git('commit', '-q', '-m', 'ignore').status).toBe(0);
    const before = head();
    const r = await pull();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [tree-ignored]');
    expect(r.stderr).toContain('mirth/channels/ADT-Router/');
    expect(r.stderr).toContain('The tree was written but not committed');
    expect(head()).toBe(before);
  });

  it("fails with the hook's message when a hook rejects the commit, keeping the pulled files", async () => {
    await mkdir(path.join(repo, '.hooks'));
    await writeFile(path.join(repo, '.hooks', 'pre-commit'), '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
    const before = head();
    const r = await pull();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [commit-failed]');
    expect(r.stderr).toContain('hook says no');
    expect(existsSync(path.join(tree, 'channelvault.json'))).toBe(true);
    expect(head()).toBe(before);
  });

  it('prints the commit in --json', async () => {
    const r = await pull('--json');
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout) as { commit: string; channels: number; serverId: string; secretsStored: number; connection: { url: string } };
    expect(doc.commit).toBe(head());
    expect(doc).toMatchObject({ channels: 2, serverId: mirth.serverId, secretsStored: 1 });
    expect(r.stderr).not.toContain('connection:');
  });

  it('refuses --message without --commit', async () => {
    const r = await runCli(['pull', tree, '--no-https', '--message', 'x'], env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [flag-conflict]');
  });
});

describe('pull --commit over an earlier committed pull', () => {
  beforeEach(() => cp(pulledRepo, repo, { recursive: true }));

  it('makes no commit when nothing changed, and exits 0', async () => {
    const before = head();
    const r = await pull();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('nothing changed in the tree; no commit');
    expect(head()).toBe(before);
  });

  it('prints a null commit in --json when nothing changed', async () => {
    const r = await pull('--json');
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as { commit: string | null }).commit).toBeNull();
  });

  it('commits a server-side change and a deletion, naming the channel', async () => {
    const channels = (mirth.config.channels as { channel: Obj[] }).channel;
    channels[0]!.deployScript = '// changed in the Administrator';
    channels.splice(1, 1);
    const r = await pull();
    expect(r.status, r.stderr).toBe(0);
    expect(subject()).toMatch(/^pull: 127\.0\.0\.1:\d+ \S+ \(2 channels(, server configuration)? changed\)\n\nChannels: ADT-Router, Lab/);
    expect(git('status', '--porcelain', '--', 'mirth').stdout).toBe('');
    expect(git('ls-files', 'mirth/channels').stdout).not.toContain('Lab');
  });

  it('refuses a tree with uncommitted changes where the pull writes, before connecting or writing', async () => {
    const script = path.join(tree, 'channels', 'ADT-Router', 'scripts', 'deploy.js');
    await writeFile(script, '// my local edit\n');
    const requests = mirth.requests.length;
    const r = await pull();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [tree-dirty]');
    expect(r.stderr).toContain('mirth/channels/ADT-Router/scripts/deploy.js');
    expect(mirth.requests.length).toBe(requests);
    expect(await readFile(script, 'utf8')).toBe('// my local edit\n');
  });

  it('refuses a staged change under the tree as dirty', async () => {
    await writeFile(path.join(tree, 'channels', 'extra.txt'), 'x\n');
    expect(git('add', 'mirth/channels/extra.txt').status).toBe(0);
    const r = await pull();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [tree-dirty]');
    expect(r.stderr).toContain('mirth/channels/extra.txt');
  });

  it("refuses before pulling when the tree's own env file and .secrets/ are no longer ignored", async () => {
    await mkdir(path.join(tree, '.secrets'), { recursive: true });
    await writeFile(path.join(tree, '.secrets', 'old.env'), 'X=1\n');
    await writeFile(path.join(tree, '.gitignore'), '# nothing\n');
    expect(git('commit', '-q', '-m', 'drop ignores', '--', 'mirth/.gitignore').status).toBe(0);
    const before = head();
    const r = await pull();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [env-not-ignored]');
    expect(r.stderr).toContain(path.join(tree, '.env'));
    expect(r.stderr).toContain(`${path.join(tree, '.secrets')}${path.sep}`);
    expect(head()).toBe(before);
  });
});

describe('explode --commit', () => {
  beforeEach(() => cp(newRepo, repo, { recursive: true }));

  it('commits the exploded tree with the backup file named', async () => {
    const backup = path.join(dir, 'backup.xml');
    await writeFile(backup, await readFile(SAMPLE, 'utf8'));
    const r = await runCli(['explode', backup, tree, '--commit', '--extract-secrets'], env);
    expect(r.status, r.stderr).toBe(0);
    expect(subject()).toMatch(/^explode: backup\.xml \S+Z \(\d+ channels, /);
    expect(committed().some((f) => f.endsWith('.env'))).toBe(false);
  });
});
