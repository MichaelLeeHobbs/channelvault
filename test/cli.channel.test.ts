import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalConfig } from '../src/types.js';
import { startFakeMirth, type FakeMirth } from './helpers/fakeMirth.js';
import { runCli, startCli } from './helpers/cli.js';

function fixture(): CanonicalConfig {
  return {
    '@version': '4.5.2',
    channels: { channel: ['Router', 'Lab Feed', 'Outbound', 'Archive'].map((name, i) => ({
      id: `c${i + 1}`, name, revision: 1, deployScript: 'return;', exportData: { metadata: { enabled: true } },
    })) },
  };
}

let dir: string, tree: string, mirth: FakeMirth, env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'channelvault-state-'));
  tree = path.join(dir, 'tree');
  mirth = await startFakeMirth(fixture());
  env = { MIRTH_HOST: '127.0.0.1', MIRTH_PORT: String(mirth.port), MIRTH_USER: 'u', MIRTH_PASS: 'p' };
  const pull = await runCli(['pull', tree, '--no-https'], env);
  expect(pull.status, pull.stderr).toBe(0);
  for (const id of ['c1', 'c2', 'c3']) mirth.deployed.add(id);
  mirth.states.set('c2', 'PAUSED');
});
afterEach(async () => {
  await mirth?.close();
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const run = (...args: string[]) => runCli([...args, '--no-https'], env);
const stateWrites = () => mirth.writes.filter(w => /\/_(pause|resume|stop|start)$/.test(w.path)).map(w => `${w.path.split('/').at(-1)} ${w.path.split('/').at(-2)}`);
/** The printed undo lines, as argument lists (fixture names hold no quotes). */
function undoLines(stdout: string): string[][] {
  return [...stdout.matchAll(/^(?:undo with|then): channelvault (.+)$/gm)].map(m => m[1]!.match(/'[^']*'|\S+/g)!.map(t => t.startsWith("'") ? t.slice(1, -1) : t));
}

describe('channel pause|resume|stop|start', () => {
  it('plans without writing: each channel with its current and target state', async () => {
    const r = await run('channel', 'pause', tree, 'Router', 'Lab Feed', 'c4', '--plan-only', '--json');
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout) as { action: string; serverId: string; channels: unknown[]; wouldStop: string[] };
    expect(doc).toMatchObject({ action: 'pause', serverId: mirth.serverId, wouldStop: [] });
    expect(doc.channels).toEqual([
      { id: 'c1', name: 'Router', state: 'STARTED', target: 'PAUSED', change: true },
      { id: 'c2', name: 'Lab Feed', state: 'PAUSED', target: 'PAUSED', change: false, note: 'already PAUSED' },
      { id: 'c4', name: 'Archive', state: 'UNDEPLOYED', target: 'PAUSED', change: false, note: 'not deployed' },
    ]);
    expect(r.stderr).toBe('');
    expect(mirth.writes).toEqual([]);
  });

  it('pauses, skips what needs nothing, and prints an undo that resumes exactly what it paused', async () => {
    const r = await run('channel', 'pause', tree, 'Router', 'Lab Feed', '--yes');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('pause   Router (STARTED -> PAUSED)');
    expect(r.stdout).toContain('skip    Lab Feed (already PAUSED)');
    expect(r.stdout).toContain('paused 1 of 1 channel(s): Router');
    expect(stateWrites()).toEqual(['_pause c1']);
    const [undo, ...more] = undoLines(r.stdout);
    expect(more).toEqual([]);
    expect(undo).toEqual(['channel', 'resume', tree, 'c1', '--host', '127.0.0.1', '--port', String(mirth.port), '--user', 'u', '--no-https']);
    const undone = await runCli([...undo!, '--yes'], env);
    expect(undone.status, undone.stderr).toBe(0);
    expect(mirth.states.get('c1')).toBe('STARTED');
    expect(mirth.states.get('c2')).toBe('PAUSED');
  });

  it('undoes stopping a paused channel by starting it and pausing it again', async () => {
    const r = await run('channel', 'stop', tree, 'Router', 'Lab Feed', '--yes');
    expect(r.status, r.stderr).toBe(0);
    expect([mirth.states.get('c1'), mirth.states.get('c2')]).toEqual(['STOPPED', 'STOPPED']);
    const steps = undoLines(r.stdout);
    expect(steps.map(s => s.slice(0, 2).concat(s.slice(3, s.indexOf('--host'))))).toEqual([['channel', 'start', 'c1', 'c2'], ['channel', 'pause', 'c2']]);
    for (const step of steps) expect((await runCli([...step, '--yes'], env)).status).toBe(0);
    expect([mirth.states.get('c1'), mirth.states.get('c2')]).toEqual(['STARTED', 'PAUSED']);
  });

  it('reports a channel Mirth accepted the request for but did not move, and leaves it out of the undo', async () => {
    mirth.onRequest = req => (req.path === '/api/channels/c1/_pause' ? { status: 204, raw: '' } : undefined);
    const r = await run('channel', 'pause', tree, 'Router', '--yes');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('pause failed: Router: Mirth accepted the request, but the channel is STARTED');
    expect(r.stdout).toContain('paused 0 of 1 channel(s)');
    expect(undoLines(r.stdout)).toEqual([]);
  });

  it('changes nothing when a channel moves while the prompt is open, naming its own states', async () => {
    const running = startCli(['channel', 'stop', tree, 'Router', 'Lab Feed', '--no-https'], env, true);
    await running.waitFor('Continue?');
    mirth.states.set('c2', 'STOPPED');
    running.child.stdin.end('y\n');
    const r = await running.finished;
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [channel-state-changed] changed on the server while this was being confirmed: Lab Feed (PAUSED -> STOPPED); nothing was changed');
    expect(stateWrites()).toEqual([]);
  });

  it('exits 1 when it cannot read the states back, and still prints the undo', async () => {
    let reads = 0;
    mirth.onRequest = req => (req.path === '/api/channels/statuses' && ++reads > 2 ? { status: 503, body: 'down' } : undefined);
    const r = await run('channel', 'pause', tree, 'Router', '--yes');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not read the channel states back, so the pause is not confirmed');
    expect(undoLines(r.stdout)[0]!.slice(0, 4)).toEqual(['channel', 'resume', tree, 'c1']);
  });

  it('refuses a name that matches no channel or several, before writing', async () => {
    const unknown = await run('channel', 'pause', tree, 'router', '--yes');
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/error: \[channel-unknown\] .*did you mean "Router"/);
    const raw = mirth.config.channels as { channel: Array<Record<string, unknown>> };
    raw.channel[3]!.name = 'Router';
    const ambiguous = await run('channel', 'pause', tree, 'Router', '--yes');
    expect(ambiguous.stderr).toContain('error: [channel-ambiguous]');
    expect(stateWrites()).toEqual([]);
  });

  it('refuses a channel in transition', async () => {
    mirth.states.set('c1', 'STARTING');
    const plan = await run('channel', 'stop', tree, 'Router', '--plan-only');
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).toContain('would stop: channels in transition: Router is STARTING');
    const r = await run('channel', 'stop', tree, 'Router', '--yes');
    expect(r.stderr).toContain('error: [channel-busy]');
    expect(stateWrites()).toEqual([]);
  });

  it("refuses a server that is not the tree's installation, even with --yes", async () => {
    mirth.serverId = 'another-installation';
    const r = await run('channel', 'pause', tree, 'Router', '--yes');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("this tree's baseline belongs to installation");
    expect(stateWrites()).toEqual([]);
  });

  it('needs --yes without a terminal, and --plan-only or --yes for --json', async () => {
    expect((await run('channel', 'pause', tree, 'Router')).stderr).toContain('no terminal to confirm on');
    expect((await run('channel', 'pause', tree, 'Router', '--json')).stderr).toContain('[flag-conflict] --json needs --plan-only, or --yes');
    expect(mirth.writes).toEqual([]);
  });

  it('needs the profile typed when only the tree selects it', async () => {
    const config = path.join(dir, 'config');
    await mkdir(config, { recursive: true });
    await writeFile(path.join(config, 'profiles.json'), JSON.stringify({ profiles: { gov: { host: '127.0.0.1', port: mirth.port, user: 'u', https: false, serverId: mirth.serverId } } }));
    await writeFile(path.join(config, 'credentials'), 'gov=gov-password-1234\n');
    const profileEnv = { CHANNELVAULT_CONFIG_DIR: config, MIRTH_PROFILE: '', MIRTH_HOST: '', MIRTH_PORT: '', MIRTH_USER: '', MIRTH_PASS: '' };
    const refused = await runCli(['channel', 'pause', tree, 'Router', '--yes'], profileEnv);
    expect(refused.stderr).toContain('[profile-not-typed]');
    expect((await runCli(['channel', 'pause', tree, 'Router', '--plan-only'], profileEnv)).status).toBe(0);
    const typed = await runCli(['channel', 'pause', tree, 'Router', '--yes', '--profile', 'gov'], profileEnv);
    expect(typed.status, typed.stderr).toBe(0);
    expect(undoLines(typed.stdout)[0]!.slice(-2)).toEqual(['--profile', 'gov']);
  });
});

describe('push --pause', () => {
  const edit = () => writeFile(path.join(tree, 'channels', 'Outbound', 'scripts', 'deploy.js'), '// edited\nreturn;');
  const pushArgs = (...flags: string[]) => ['push', tree, '--backup-dir', path.join(dir, 'backups'), '--pause', 'Router', '--pause', 'Lab Feed', ...flags];
  const order = () => mirth.writes.map(w => `${w.method} ${w.path}`).filter(w => !w.includes('/_logout'));

  it('pauses the named channels right before the writes and resumes them after the deploy', async () => {
    await edit();
    const r = await run(...pushArgs('--deploy', '--yes'));
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(order()).toEqual(['POST /api/channels/c1/_pause', 'PUT /api/channels/c3', 'POST /api/channels/c3/_deploy', 'POST /api/channels/c1/_resume']);
    expect(r.stdout).toContain('skip    Lab Feed (already PAUSED)');
    expect(r.stdout).toContain('paused 1 channel(s): Router');
    expect(r.stdout).toContain('resumed 1 channel(s): Router');
    expect([mirth.states.get('c1'), mirth.states.get('c2')]).toEqual(['STARTED', 'PAUSED']);
  });

  it('works with --deploy-all: leaves the paused channels it does not change out of the redeploy', async () => {
    await edit();
    const plan = await run(...pushArgs('--deploy-all', '--plan-only', '--json'));
    expect(JSON.parse(plan.stdout)).toMatchObject({ redeploy: ['Lab Feed', 'Outbound'], notRedeployed: [{ name: 'Router', reason: 'paused' }, { name: 'Archive', reason: 'not-deployed' }] });
    const r = await run(...pushArgs('--deploy-all', '--yes'));
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('not redeployed (paused by --pause, not changed): Router');
    expect(order()).toEqual([
      'POST /api/channels/c1/_pause', 'PUT /api/channels/c3', 'POST /api/channels/c2/_deploy', 'POST /api/channels/c3/_deploy', 'POST /api/channels/c1/_resume',
    ]);
  });

  it('still resumes them when the push fails', async () => {
    await edit();
    mirth.onRequest = req => (req.method === 'PUT' && req.path === '/api/channels/c3' ? { status: 500, body: 'boom' } : undefined);
    const r = await run(...pushArgs('--yes'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: applied 0 of 1');
    expect(order().at(-1)).toBe('POST /api/channels/c1/_resume');
    expect(mirth.states.get('c1')).toBe('STARTED');
  });

  it('reports a channel it could not resume and prints the command that resumes it', async () => {
    await edit();
    mirth.onRequest = req => (req.path === '/api/channels/c1/_resume' ? { status: 503, body: 'busy' } : undefined);
    const r = await run(...pushArgs('--yes'));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('pushed 1 change(s)');
    expect(r.stderr).toContain('resume failed: Router: HTTP 503');
    const line = /resume them with: channelvault (.+)$/m.exec(r.stderr)?.[1];
    expect(line).toBe(`channel resume '${tree}' 'c1' --host '127.0.0.1' --port ${mirth.port} --user 'u' --no-https`);
    expect(mirth.states.get('c1')).toBe('PAUSED');
  });

  it('refuses to pause a channel the push redeploys, since the redeploy restarts it at once', async () => {
    await writeFile(path.join(tree, 'channels', 'Router', 'scripts', 'deploy.js'), '// edited\nreturn;');
    const r = await run('push', tree, '--backup-dir', path.join(dir, 'backups'), '--pause', 'Router', '--deploy', '--yes');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the channels to pause include ones this push redeploys, which restarts them mid-push: Router');
    expect(mirth.writes).toEqual([]);
    const whole = await run('push', tree, '--whole-server', '--deploy', '--pause', 'Lab Feed', '--yes');
    expect(whole.stderr).toContain('error: [flag-conflict] pausing channels cannot be combined with a whole-server push that deploys');
    expect(mirth.writes).toEqual([]);
  });

  it('pushes nothing when a channel does not pause, and resumes the ones that did', async () => {
    await edit();
    mirth.states.set('c2', 'STARTED');
    mirth.onRequest = req => (req.path === '/api/channels/c2/_pause' ? { status: 204, raw: '' } : undefined);
    const r = await run(...pushArgs('--yes'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not pause Lab Feed (Mirth accepted the request, but the channel is STARTED); nothing was pushed');
    expect(order()).toEqual(['POST /api/channels/c1/_pause', 'POST /api/channels/c2/_pause', 'POST /api/channels/c1/_resume']);
    expect(r.stdout).toContain('not paused now, left as they are: Lab Feed (STARTED)');
    expect(mirth.states.get('c1')).toBe('STARTED');
  });

  it('reports a paused channel still changing state at the end, with the command that resumes it', async () => {
    await edit();
    mirth.onRequest = req => { if (req.method === 'PUT' && req.path === '/api/channels/c3') mirth.states.set('c1', 'PAUSING'); };
    const r = await run(...pushArgs('--yes'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('resume skipped: Router is still changing state');
    expect(r.stderr).toMatch(/1 channel\(s\) may still be paused: Router; resume them with: channelvault channel resume .* 'c1' /);
  }, 20_000);

  it('pauses nothing when there is nothing to push or the push is refused', async () => {
    expect((await run(...pushArgs('--yes'))).stdout).toContain('nothing to push');
    mirth.serverId = 'another-installation';
    await edit();
    expect((await run(...pushArgs('--yes'))).status).toBe(1);
    expect(stateWrites()).toEqual([]);
  });

  it('shows what it would pause with --plan-only, writing nothing', async () => {
    await edit();
    mirth.states.set('c1', 'PAUSING');
    const r = await run(...pushArgs('--plan-only', '--json'));
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout) as { pause: Array<{ id: string; change: boolean }>; wouldStop: string[] };
    expect(doc.pause.map(p => p.id)).toEqual(['c1', 'c2']);
    expect(doc.wouldStop).toContain('channels in transition: Router is PAUSING; wait for them to settle and try again');
    expect(mirth.writes).toEqual([]);
    expect(await readFile(path.join(tree, 'channels', 'Outbound', 'scripts', 'deploy.js'), 'utf8')).toContain('edited');
  });
});
