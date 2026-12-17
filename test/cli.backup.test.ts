import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MANIFEST } from '../src/backup/index.js';
import type { CanonicalConfig } from '../src/types.js';
import { XmlConfigAdapter } from '../src/xml/index.js';
import { printedUndoArgs, runCli } from './helpers/cli.js';
import { startFakeMirth, type FakeMirth } from './helpers/fakeMirth.js';

const xml = new XmlConfigAdapter();

/** An XML-shaped server configuration, as a backup holds it. */
function serverXml(opts: { name?: string; channels: string[]; version?: string }): string {
  const version = opts.version ?? '4.5.2';
  const channels = opts.channels
    .map((n, i) => `<channel version="${version}"><id>c${i + 1}</id><name>${n}</name><revision>1</revision></channel>`)
    .join('');
  const name = opts.name === undefined ? '' : `<serverName>${opts.name}</serverName>`;
  return `<serverConfiguration version="${version}"><channels>${channels}</channels><serverSettings>${name}</serverSettings></serverConfiguration>`;
}
const config = (opts: Parameters<typeof serverXml>[0]): CanonicalConfig => xml.parse(serverXml(opts));
const channelNames = (c: CanonicalConfig): string[] =>
  (((c['channels'] as Record<string, unknown>)['channel'] ?? []) as Array<Record<string, unknown>>).map((ch) => String(ch['name']));

let dir: string, backups: string, mirth: FakeMirth, env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'channelvault-cli-backup-'));
  backups = path.join(dir, 'backups');
  mirth = await startFakeMirth(config({ name: 'Acme Prod', channels: ['Alpha', 'Beta'] }));
  env = { MIRTH_HOST: '127.0.0.1', MIRTH_PORT: String(mirth.port), MIRTH_USER: 'u', MIRTH_PASS: 'p' };
});
afterEach(async () => {
  await mirth?.close();
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const cli = (...args: string[]) => runCli([...args, '--no-https', '--backup-dir', backups], env);
const files = async () => (existsSync(backups) ? (await readdir(backups)).filter((f) => f.endsWith('.xml')).sort() : []);

describe('backup', () => {
  it('saves the server XML as <server name>-<UTC stamp>.xml', async () => {
    const r = await cli('backup');
    expect(r.status, r.stderr).toBe(0);
    const [file] = await files();
    expect(file).toMatch(/^acme-prod-\d{8}T\d{6}Z\.xml$/);
    expect(xml.parse(await readFile(path.join(backups, file!), 'utf8'))).toEqual(mirth.config);
    expect(r.stdout).toContain(path.join(backups, file!));
    // Which server it came from, by the ID a restore does not change.
    const manifest = JSON.parse(await readFile(path.join(backups, MANIFEST), 'utf8')) as { files: Record<string, unknown> };
    expect(manifest.files[file!]).toEqual({ serverId: mirth.serverId, host: `127.0.0.1:${mirth.port}` });
  });

  it('falls back to the host and port for a server with no name', async () => {
    mirth.config = config({ channels: ['Alpha'] });
    expect((await cli('backup')).status).toBe(0);
    expect(await files()).toEqual([expect.stringMatching(new RegExp(`^127-0-0-1-${mirth.port}-\\d{8}T\\d{6}Z\\.xml$`))]);
  });

  it('writes --out exactly, and never over an existing file', async () => {
    const out = path.join(dir, 'exports', 'before-upgrade.xml');
    expect((await cli('backup', '--out', out)).status).toBe(0);
    expect(xml.parse(await readFile(out, 'utf8'))).toEqual(mirth.config);
    const again = await cli('backup', '--out', out);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('already exists');
  });
});

describe('restore', () => {
  const OTHER = { serverId: 'id-other-server', host: 'other:8443' };
  /** A backup file in the backup directory, recorded in its manifest as taken from `origin` (default: this server). */
  async function backupFile(
    server: string,
    stamp: string,
    channels: string[],
    opts: { name?: string; version?: string; origin?: { serverId: string; host: string } } = {},
  ): Promise<string> {
    await mkdir(backups, { recursive: true });
    const file = path.join(backups, `${server}-${stamp}.xml`);
    await writeFile(file, serverXml({ name: opts.name ?? 'Acme Prod', channels, version: opts.version }));
    const manifest = path.join(backups, MANIFEST);
    const existing = existsSync(manifest) ? (JSON.parse(await readFile(manifest, 'utf8')) as { files: Record<string, unknown> }).files : {};
    const origin = opts.origin ?? { serverId: mirth.serverId, host: `127.0.0.1:${mirth.port}` };
    await writeFile(manifest, JSON.stringify({ version: 1, files: { ...existing, [path.basename(file)]: origin } }));
    return file;
  }

  // Mirth 4.5.0 answered GET /server/configuration with HTTP 500 after a saved template held U+FFFE.
  describe('when the server cannot export its configuration', () => {
    let exportBroken: boolean;
    beforeEach(() => {
      exportBroken = true;
      mirth.onRequest = (req) => req.method === 'GET' && req.path === '/api/server/configuration' && exportBroken
        ? { status: 500, body: 'cannot serialize' }
        : undefined;
    });

    it('names --export-broken when a plain restore cannot read the current configuration', async () => {
      await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
      const r = await cli('restore', '--yes');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('restore with --export-broken');
      expect(mirth.writes).toEqual([]);
    });

    it('restores the newest backup of this server without a preview or undo backup, then verifies', async () => {
      await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
      mirth.onRequest = (req) => {
        if (req.method === 'PUT' && req.path === '/api/server/configuration') exportBroken = false;
        return req.method === 'GET' && req.path === '/api/server/configuration' && exportBroken ? { status: 500, body: 'x' } : undefined;
      };
      const r = await cli('restore', '--export-broken', '--yes');
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('no preview, no undo backup and no version check');
      expect(r.stdout).toContain('the server exports its configuration again');
      expect(channelNames(mirth.config)).toEqual(['Alpha']);
      expect(await files()).toEqual(['acme-prod-20260921T100000Z.xml']);
    });

    it('says so when the server still cannot export after the restore', async () => {
      await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
      const r = await cli('restore', '--export-broken', '--yes');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('but the server still cannot export its configuration');
    });

    it('refuses a backup of another server, and one it cannot place, without --force', async () => {
      await backupFile('acme-dev', '20260922T100000Z', ['Dev Only'], { name: 'Acme Dev', origin: OTHER });
      const other = await cli('restore', path.join(backups, 'acme-dev-20260922T100000Z.xml'), '--export-broken', '--yes');
      expect(other.stderr).toContain('not this server');
      const outside = path.join(dir, 'exported.xml');
      await writeFile(outside, serverXml({ name: 'Acme Prod', channels: ['Alpha'] }));
      const unplaced = await cli('restore', outside, '--export-broken', '--yes');
      expect(unplaced.stderr).toContain('pass --force to restore it anyway');
      expect(mirth.writes).toEqual([]);
    });

    it('refuses --export-broken when the export fails for another reason, such as a proxy timeout', async () => {
      await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
      mirth.onRequest = (req) => req.method === 'GET' && req.path === '/api/server/configuration' ? { status: 504, body: 'gateway timeout' } : undefined;
      const r = await cli('restore', '--export-broken', '--yes');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('cannot tell whether the export is broken');
      expect(mirth.writes).toEqual([]);
    });

    it('refuses --export-broken when the export works', async () => {
      exportBroken = false;
      await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
      const r = await cli('restore', '--export-broken', '--yes');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('the server can export its configuration');
      expect(mirth.writes).toEqual([]);
    });
  });

  // A push from a git worktree left its undo file in that worktree, gone when the worktree was removed.
  it('keeps backups in the shared folder by default, wherever the command runs', async () => {
    const shared = path.join(process.env.CHANNELVAULT_CONFIG_DIR!, 'backups');
    try {
      const r = await runCli(['backup', '--no-https'], env);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(shared);
      const restored = await runCli(['restore', '--no-https', '--yes'], env);
      expect(restored.status, restored.stderr).toBe(0);
    } finally {
      await rm(shared, { recursive: true, force: true });
    }
  });

  it("restores this server's newest backup, not a newer one of another server, keeping an undo backup", async () => {
    await backupFile('acme-prod', '20260920T100000Z', ['Old']);
    await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
    await backupFile('acme-dev', '20260922T100000Z', ['Dev Only'], { name: 'Acme Dev', origin: OTHER });
    const r = await cli('restore', '--yes');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('acme-prod-20260921T100000Z.xml');
    expect(r.stdout).toMatch(/delete\s+channel Beta\n/);
    expect(channelNames(mirth.config)).toEqual(['Alpha']);
    // The configuration it replaced, kept as the newest backup.
    const undo = (await files()).filter((f) => f.startsWith('acme-prod-')).at(-1)!;
    expect(channelNames(xml.parse(await readFile(path.join(backups, undo), 'utf8')))).toEqual(['Alpha', 'Beta']);
    expect(printedUndoArgs(r.stdout)).toContain(path.join(backups, undo));
  });

  // A restore or whole-server push carries the server name to another server,
  // so a backup of another server can carry this one's name.
  it("ignores another server's backup that carries this server's name", async () => {
    await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
    const impostor = await backupFile('acme-prod', '20260922T100000Z', ['Staging Only'], { origin: OTHER });
    const r = await cli('restore', '--yes');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('acme-prod-20260921T100000Z.xml');
    expect(channelNames(mirth.config)).toEqual(['Alpha']);

    const named = await cli('restore', impostor, '--yes');
    expect(named.status).toBe(1);
    expect(named.stderr).toContain(`was taken from other:8443 (server ID id-other-server), not this server (${mirth.serverId})`);
  });

  it('refuses a backup of another server unless forced, and notes the name change', async () => {
    const other = await backupFile('acme-dev', '20260922T100000Z', ['Dev Only'], { name: 'Acme Dev', origin: OTHER });
    const refused = await cli('restore', other, '--yes');
    expect(refused.status).toBe(1);
    expect(channelNames(mirth.config)).toEqual(['Alpha', 'Beta']);

    const forced = await cli('restore', other, '--yes', '--force');
    expect(forced.status, forced.stderr).toBe(0);
    expect(forced.stdout).toContain('server name changes: acme-prod -> acme-dev');
    expect(channelNames(mirth.config)).toEqual(['Dev Only']);
  });

  it('compares names for a backup file from outside the backup directory', async () => {
    const outside = path.join(dir, 'exported.xml');
    await writeFile(outside, serverXml({ name: 'Acme Dev', channels: ['Dev Only'] }));
    const refused = await cli('restore', outside, '--yes');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('is a backup of acme-dev, not acme-prod');

    await writeFile(outside, serverXml({ name: 'Acme Prod', channels: ['Alpha'] }));
    const same = await cli('restore', outside, '--yes');
    expect(same.status, same.stderr).toBe(0);
    expect(same.stderr).toContain('so which server it came from cannot be checked');
  });

  it('refuses a backup holding a character XML 1.0 forbids, before changing anything', async () => {
    const outside = path.join(dir, 'exported.xml');
    await writeFile(outside, serverXml({ name: 'Acme Prod', channels: ['Al&#xFFFE;pha'] }));
    const refused = await cli('restore', outside, '--yes');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('1 character(s) that XML 1.0 forbids');
    expect(refused.stderr).toContain('line 1, column 3 of the value (U+FFFE)');
    expect(mirth.writes).toEqual([]);
    expect(await files()).toEqual([]);
  });

  it('refuses a backup from a newer Mirth version, even with a suffix', async () => {
    const newer = await backupFile('acme-prod', '20260922T100000Z', ['Alpha'], { version: '4.6.0-SNAPSHOT' });
    const r = await cli('restore', newer, '--yes');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('newer than this server (4.5.2)');
    expect(mirth.writes).toEqual([]);
  });

  it('refuses when the server changed while confirming, even with --force', async () => {
    const file = await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
    let configReads = 0;
    mirth.onRequest = (req) => {
      if (req.method === 'GET' && req.path === '/api/server/configuration' && ++configReads === 2) {
        mirth.config = config({ name: 'Acme Prod', channels: ['Alpha', 'Beta', 'Added Meanwhile'] });
      }
    };
    const r = await cli('restore', file, '--yes', '--force');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the server changed while this restore was being confirmed');
    expect(mirth.writes).toEqual([]);
  });

  it('keeps the backup being restored when rotation would drop it', async () => {
    const only = await backupFile('acme-prod', '20260920T100000Z', ['Alpha']);
    const r = await cli('restore', '--yes', '--keep', '1');
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(only)).toBe(true);
  });

  it('refuses changes made while saving the undo backup, even with force', async () => {
    const file = await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
    let idReads = 0;
    mirth.onRequest = req => {
      if (req.path === '/api/server/id' && ++idReads === 2) {
        mirth.config = config({ name: 'Acme Prod', channels: ['Alpha', 'Beta', 'Added During Backup'] });
      }
    };
    const result = await cli('restore', file, '--yes', '--force');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('changed during the undo backup');
    expect(mirth.writes).toEqual([]);
    expect(channelNames(mirth.config)).toContain('Added During Backup');
  });

  // The undo backup is the newest, so a second plain restore reverts the first.
  it('reverts with a second plain restore', async () => {
    await backupFile('acme-prod', '20260920T100000Z', ['Alpha']);
    expect((await cli('restore', '--yes')).status).toBe(0);
    expect(channelNames(mirth.config)).toEqual(['Alpha']);
    expect((await cli('restore', '--yes')).status).toBe(0);
    expect(channelNames(mirth.config)).toEqual(['Alpha', 'Beta']);
  });

  it('says which servers it has backups of when this one has none', async () => {
    await backupFile('acme-dev', '20260922T100000Z', ['Dev Only'], { name: 'Acme Dev', origin: OTHER });
    const r = await cli('restore', '--yes');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`no backups of http://127.0.0.1:${mirth.port}`);
    expect(r.stderr).toContain('it has backups of: other:8443');
  });

  it('needs --yes without a terminal, before connecting', async () => {
    await backupFile('acme-prod', '20260921T100000Z', ['Alpha']);
    const r = await cli('restore');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('pass --yes');
    expect(mirth.requests).toEqual([]);
  });
});
