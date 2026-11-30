/** `pull` on scripts like the ones in issue #36: no false-positive secrets, and echo warnings only for credentials, one line each. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CanonicalConfig, Json } from '../src/types.js';
import { runCli } from './helpers/cli.js';
import { startFakeMirth, type FakeMirth } from './helpers/fakeMirth.js';

type Obj = Record<string, Json>;
const PROPERTY = 'com.mirth.connect.util.ConfigurationProperty';
const entry = (key: string, value: string): Obj => ({ string: key, [PROPERTY]: { value, comment: null } });

const deployScript = [
  '/**',
  ' * @example',
  " * fetch(url, { user: 'svc', password: 'changeit' });",
  ' */',
  "var token = '\\n     =>';",
  "var remoteAddress = '10.20.30.40';",
  "login('svc', 'Hunter22!sftp');",
].join('\n');

function fixture(): CanonicalConfig {
  return {
    '@version': '4.5.2',
    channels: {
      channel: Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, name: `Feed ${i}`, revision: 1, deployScript, exportData: { metadata: { enabled: true } } })),
    },
    configurationMap: { entry: [entry('XRANMIP', '10.20.30.40'), entry('SFTP_PASSWORD', 'Hunter22!sftp')] },
  };
}

let dir: string, tree: string, mirth: FakeMirth, env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'channelvault-pull-echoes-'));
  tree = path.join(dir, 'tree');
  mirth = await startFakeMirth(fixture());
  env = { MIRTH_HOST: '127.0.0.1', MIRTH_PORT: String(mirth.port), MIRTH_USER: 'u', MIRTH_PASS: 'p' };
});
afterEach(async () => {
  await mirth?.close();
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const pull = () => runCli(['pull', tree, '--no-https'], env);
const warnings = (stderr: string) => stderr.split(/\r?\n/).filter((l) => l.startsWith('warning: the value of'));

describe('pull: plain-text repeats of known values', () => {
  it('extracts nothing from comments or separators, and warns once per credential name with a count', async () => {
    const r = await pull();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('extracted');
    const deploy = await readFile(path.join(tree, 'channels', 'Feed-0', 'scripts', 'deploy.js'), 'utf8');
    expect(deploy).toContain("password: 'changeit'");
    expect(deploy).toContain("var token = '\\n     =>';");
    expect(warnings(r.stderr)).toEqual([
      'warning: the value of CONFIG_MAP__SFTP_PASSWORD also appears in plain text in 5 places: ' +
        'Feed 0 › deployScript; Feed 1 › deployScript; Feed 2 › deployScript; and 2 more',
    ]);
    expect(r.stderr).not.toContain('Hunter22!sftp');
  });

  it('silences a name listed under "echo" in channelvault.allow.json', async () => {
    expect((await pull()).status).toBe(0);
    await writeFile(path.join(tree, 'channelvault.allow.json'), JSON.stringify({ echo: [{ name: 'CONFIG_MAP__SFTP_PASSWORD', note: 'test login' }] }));
    const r = await pull();
    expect(r.status, r.stderr).toBe(0);
    expect(warnings(r.stderr)).toEqual([]);
  });

  it.each([
    ['an "echo" entry without a name', { echo: ['CONFIG_MAP__SFTP_PASSWORD'] }],
    ['a file that is not an object', null],
  ])('refuses %s', async (_label, allow) => {
    expect((await pull()).status).toBe(0);
    await writeFile(path.join(tree, 'channelvault.allow.json'), JSON.stringify(allow));
    const r = await pull();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[allow-invalid]');
  });
});
