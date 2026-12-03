/**
 * The plan hash (`--plan-only` prints it, `--expect-plan` checks it) and the
 * JSON results of real writes, which the MCP server builds on (#41).
 */
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CanonicalConfig } from '../src/types.js';
import { runCli } from './helpers/cli.js';
import { startFakeMirth, type FakeMirth } from './helpers/fakeMirth.js';

const PASSWORD = 'a-long-connection-password';

function fixture(): CanonicalConfig {
  return {
    '@version': '4.5.2',
    channels: { channel: ['Alpha', 'Beta'].map((name, i) => ({
      id: `c${i + 1}`, name, revision: 1, deployScript: 'return;', exportData: { metadata: { enabled: true } },
    })) },
  };
}

let dir: string, tree: string, backups: string, mirth: FakeMirth, env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'channelvault-expect-'));
  tree = path.join(dir, 'tree');
  backups = path.join(dir, 'backups');
  mirth = await startFakeMirth(fixture());
  env = { MIRTH_HOST: '127.0.0.1', MIRTH_PORT: String(mirth.port), MIRTH_USER: 'u', MIRTH_PASS: PASSWORD };
  const pull = await runCli(['pull', tree, '--no-https'], env);
  expect(pull.status, pull.stderr).toBe(0);
});
afterEach(async () => {
  await mirth?.close();
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const edit = (name: string, text = `// ${name} edited\nreturn;`) => writeFile(path.join(tree, 'channels', name, 'scripts', 'deploy.js'), text);
const push = (...args: string[]) => runCli(['push', tree, '--backup-dir', backups, ...args, '--no-https'], env);
const json = (stdout: string): Record<string, unknown> => JSON.parse(stdout) as Record<string, unknown>;
const planHashOf = async (...args: string[]): Promise<string> => {
  const r = await push('--plan-only', '--json', ...args);
  expect(r.status, r.stderr).toBe(0);
  return json(r.stdout)['planHash'] as string;
};
const serverChannel = (id: string) => (mirth.config['channels'] as { channel: Array<Record<string, unknown>> }).channel.find(c => c['id'] === id)!;

describe('push plan hash', () => {
  it('is in the plan, the same for the same plan, and printed for people too', async () => {
    await edit('Alpha');
    const hash = await planHashOf();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await planHashOf()).toBe(hash);
    const text = await push('--plan-only');
    expect(text.stdout).toContain(`plan hash: ${hash}`);
  });

  it('pushes the plan reviewed, with one JSON result on stdout and the lines for people on stderr', async () => {
    await edit('Alpha');
    const hash = await planHashOf();
    const r = await push('--yes', '--json', '--expect-plan', hash);
    expect(r.status, r.stderr).toBe(0);
    const out = json(r.stdout);
    expect(out).toMatchObject({
      mode: 'scoped', serverId: mirth.serverId, planHash: hash, pushed: 1,
      changes: [{ kind: 'channel', op: 'update', id: 'c1', label: 'Alpha' }], deploy: null, pause: null,
    });
    const backup = out['backup'] as { file: string; undo: string };
    expect(existsSync(backup.file)).toBe(true);
    expect(backup.undo).toContain('channelvault restore');
    expect(r.stderr).toContain(`backed up the server to ${backup.file}`);
    expect(r.stderr).toContain('pushed 1 change(s)');
    expect(`${r.stdout}${r.stderr}`).not.toContain(PASSWORD);
    expect(serverChannel('c1')['deployScript']).toContain('Alpha edited');
  });

  it('refuses [plan-stale] and changes nothing when the tree changed after review', async () => {
    await edit('Alpha');
    const hash = await planHashOf();
    await edit('Alpha', '// edited again\nreturn;');
    const r = await push('--yes', '--expect-plan', hash);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[plan-stale]');
    expect(mirth.writes).toEqual([]);
    expect(existsSync(backups)).toBe(false);
  });

  it("refuses [plan-stale] when the server's copy of a planned resource moved", async () => {
    await edit('Alpha');
    const hash = await planHashOf('--force');
    Object.assign(serverChannel('c1'), { revision: 2, deployScript: '// saved in the Administrator' });
    const r = await push('--yes', '--force', '--expect-plan', hash);
    expect(r.stderr).toContain('[plan-stale]');
    expect(mirth.writes).toEqual([]);
  });

  it('refuses [plan-stale] when the flags differ from the ones the plan was made with', async () => {
    mirth.deployed.add('c1');
    await edit('Alpha');
    const hash = await planHashOf();
    const r = await push('--yes', '--deploy', '--expect-plan', hash);
    expect(r.stderr).toContain('[plan-stale]');
    expect(mirth.writes).toEqual([]);
  });

  it('reports deploy results and nothing-to-push in the JSON result', async () => {
    mirth.deployed.add('c1');
    await edit('Alpha');
    await edit('Beta');
    const deployed = json((await push('--yes', '--json', '--deploy')).stdout);
    expect(deployed['deploy']).toEqual({ deployed: ['Alpha'], notDeployed: [{ name: 'Beta', reason: 'not-deployed' }], failed: [] });

    const again = await push('--yes', '--json', '--deploy');
    expect(again.status, again.stderr).toBe(0);
    expect(json(again.stdout)).toMatchObject({ pushed: 0, changes: [], backup: null, deploy: { deployed: [], notDeployed: [], failed: [] } });
  });

  it('covers --whole-server, reporting what the replace deleted as well as changed', async () => {
    await edit('Alpha');
    (mirth.config['channels'] as { channel: unknown[] }).channel.push({ id: 'c9', name: 'Made on the server', revision: 1, exportData: { metadata: { enabled: true } } });
    const args = ['--whole-server', '--force', '--allow-deletes'];
    const hash = await planHashOf(...args);
    const r = await push('--yes', '--json', ...args, '--expect-plan', hash);
    expect(r.status, r.stderr).toBe(0);
    const out = json(r.stdout);
    expect(out).toMatchObject({ mode: 'whole-server', planHash: hash, redeployAll: false, deploy: null, pushed: 2, deleted: [expect.stringContaining('Made on the server')] });
    expect(out['changes']).toEqual([{ kind: 'channel', op: 'update', id: 'c1', label: 'Alpha' }]);
  });

  it('gives a different hash on a machine with another key, so a plan is pushed where it was reviewed', async () => {
    await edit('Alpha');
    const here = await planHashOf();
    const other = await runCli(['push', tree, '--plan-only', '--json', '--no-https'], { ...env, CHANNELVAULT_CONFIG_DIR: path.join(dir, 'other-machine') });
    expect(json(other.stdout)['planHash']).not.toBe(here);
  });

  it('refuses a malformed hash, --expect-plan with --plan-only, and a write --json without --yes, before connecting', async () => {
    mirth.requests.length = 0;
    const bad = await push('--yes', '--expect-plan', 'abc');
    expect(bad.stderr).toContain('[bad-plan-hash]');
    const planOnly = await push('--plan-only', '--expect-plan', 'a'.repeat(64));
    expect(planOnly.stderr).toContain('[flag-conflict]');
    const noYes = await push('--json');
    expect(noYes.stderr).toContain('[flag-conflict]');
    expect(mirth.requests).toEqual([]);
  });
});

describe('channel plan hash and results', () => {
  const channel = (...args: string[]) => runCli(['channel', ...args, '--no-https'], env);
  beforeEach(() => {
    mirth.deployed.add('c1');
    mirth.deployed.add('c2');
  });

  it('acts on the plan reviewed and reports the result as JSON', async () => {
    const plan = json((await channel('pause', tree, 'Alpha', '--plan-only', '--json')).stdout);
    const hash = plan['planHash'] as string;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const r = await channel('pause', tree, 'Alpha', '--yes', '--json', '--expect-plan', hash);
    expect(r.status, r.stderr).toBe(0);
    const out = json(r.stdout);
    expect(out).toMatchObject({ action: 'pause', planHash: hash, done: ['Alpha'], failed: [], unverified: false });
    expect(out['undo']).toEqual([expect.stringContaining('channelvault channel resume')]);
    expect(mirth.states.get('c1')).toBe('PAUSED');
  });

  it("refuses [plan-stale] when a channel's state changed after review", async () => {
    const hash = json((await channel('pause', tree, 'Alpha', '--plan-only', '--json')).stdout)['planHash'] as string;
    mirth.states.set('c1', 'STOPPED');
    const r = await channel('pause', tree, 'Alpha', '--yes', '--expect-plan', hash);
    expect(r.stderr).toContain('[plan-stale]');
    expect(mirth.writes).toEqual([]);
  });
});

describe('backup --json', () => {
  it('reports the file written, never its contents', async () => {
    const r = await runCli(['backup', '--json', '--backup-dir', backups, '--no-https'], env);
    expect(r.status, r.stderr).toBe(0);
    const out = json(r.stdout);
    expect(out).toMatchObject({ serverId: mirth.serverId, target: `http://127.0.0.1:${mirth.port}` });
    expect(existsSync(out['file'] as string)).toBe(true);
    expect(r.stdout).not.toContain('<serverConfiguration');
    expect(r.stderr).toBe('');
  });
});
