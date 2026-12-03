import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PACKAGE_NAME } from '../src/init.js';
import { runCli } from './helpers/cli.js';

let dir: string, tree: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'channelvault-agents-'));
  tree = path.join(dir, 'mirth');
});
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const run = (args: string[]) => runCli(args);
const agentsFile = (ws = dir) => path.join(ws, 'AGENTS.md');
const settingsFile = (ws = dir) => path.join(ws, '.claude', 'settings.json');

describe('init-agents', () => {
  it('writes AGENTS.md and .claude/settings.json in the workspace, naming the tree from there, and reports them with --json', async () => {
    const r = await run(['init-agents', tree, '--workspace', dir, '--json']);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ agentsFile: agentsFile(), section: 'created', settingsFile: settingsFile(), settingsWritten: true, command: 'channelvault' });
    const text = await readFile(agentsFile(), 'utf8');
    expect(text).toContain('`channelvault diff mirth --json`');
    const settings = JSON.parse(await readFile(settingsFile(), 'utf8'));
    expect(settings.permissions.deny).toContain('Bash(channelvault restore:*)');
    expect(settings.permissions.ask).toContain('mcp__channelvault__push');
  });

  it('appends to an existing AGENTS.md and leaves an existing settings.json as it is', async () => {
    await writeFile(agentsFile(), '# Our repo\r\n\r\nBuild with make.\r\n');
    await mkdir(path.dirname(settingsFile()), { recursive: true });
    await writeFile(settingsFile(), '{"permissions":{"deny":["Bash(rm:*)"]}}');
    const r = await run(['init-agents', tree, '--workspace', dir]);
    expect(r.status, r.stderr).toBe(0);
    const text = await readFile(agentsFile(), 'utf8');
    expect(text.startsWith('# Our repo\r\n\r\nBuild with make.\r\n\r\n<!-- channelvault:begin')).toBe(true);
    expect(await readFile(settingsFile(), 'utf8')).toBe('{"permissions":{"deny":["Bash(rm:*)"]}}');
    expect(r.stdout).toContain(`left ${settingsFile()} as it is`);
    expect(r.stdout).toContain('"Bash(channelvault restore:*)"');
  });

  it('refuses a second run without --force and writes nothing; --force replaces only the section', async () => {
    expect((await run(['init-agents', tree, '--workspace', dir, '--no-claude-settings'])).status).toBe(0);
    await writeFile(agentsFile(), `${(await readFile(agentsFile(), 'utf8')).replace('## Mirth configuration', '## Edited')}\nAfter.\n`);
    const before = await readFile(agentsFile(), 'utf8');
    const refused = await run(['init-agents', tree, '--workspace', dir]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('error: [file-exists]');
    expect(await readFile(agentsFile(), 'utf8')).toBe(before);
    expect(existsSync(settingsFile())).toBe(false);
    const forced = await run(['init-agents', tree, '--workspace', dir, '--force', '--no-claude-settings', '--json']);
    expect(forced.status, forced.stderr).toBe(0);
    expect(JSON.parse(forced.stdout)).toMatchObject({ section: 'replaced', settingsFile: null, settingsWritten: false });
    const after = await readFile(agentsFile(), 'utf8');
    expect(after).toContain('## Mirth configuration');
    expect(after).not.toContain('## Edited');
    expect(after.endsWith('<!-- channelvault:end -->\n\nAfter.\n')).toBe(true);
  });

  it('writes into the tree by default, and into --file instead of AGENTS.md', async () => {
    const r = await run(['init-agents', tree, '--file', 'CLAUDE.md']);
    expect(r.status, r.stderr).toBe(0);
    expect(await readFile(path.join(tree, 'CLAUDE.md'), 'utf8')).toContain('`channelvault diff . --json`');
    expect(existsSync(agentsFile(tree))).toBe(false);
  });

  it('tells a Claude Code user to import AGENTS.md when there is no CLAUDE.md', async () => {
    const r = await run(['init-agents', tree]);
    expect(r.stdout).toContain('@AGENTS.md');
  });

  it('runs the local install through npx when the repository depends on channelvault', async () => {
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { [PACKAGE_NAME]: 'next' } }));
    const r = await run(['init-agents', tree, '--workspace', dir, '--json']);
    expect(JSON.parse(r.stdout).command).toBe('npx --no channelvault');
    expect(await readFile(agentsFile(), 'utf8')).toContain('`npx --no channelvault push mirth --plan-only --json`');
    expect(JSON.parse(await readFile(settingsFile(), 'utf8')).permissions.deny).toContain('Bash(npx --no channelvault restore:*)');
  });

  it('refuses a tree outside the workspace and writes nothing', async () => {
    const r = await run(['init-agents', dir, '--workspace', tree]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [tree-outside-workspace]');
    expect(existsSync(agentsFile(tree))).toBe(false);
  });

  it('refuses a --file outside the workspace, or a folder, and writes nothing', async () => {
    const outside = await run(['init-agents', tree, '--file', '../AGENTS.md']);
    expect(outside.status).toBe(1);
    expect(outside.stderr).toContain('error: [file-outside-workspace]');
    expect(existsSync(agentsFile())).toBe(false);
    await mkdir(path.join(tree, 'docs'), { recursive: true });
    const folder = await run(['init-agents', tree, '--file', 'docs']);
    expect(folder.stderr).toContain('error: [file-outside-workspace]');
  });

  it('reports the rules to merge in --json when settings.json exists', async () => {
    await mkdir(path.dirname(settingsFile()), { recursive: true });
    await writeFile(settingsFile(), '{}');
    const r = await run(['init-agents', tree, '--workspace', dir, '--json']);
    expect(JSON.parse(r.stdout)).toMatchObject({ settingsWritten: false, permissionsToMerge: { deny: expect.arrayContaining(['Read(**/.env)']) } });
  });

  it('writes nothing to AGENTS.md when the settings file can\'t be written, so a plain rerun still works', async () => {
    await writeFile(path.join(dir, '.claude'), 'a file where the folder should be');
    const r = await run(['init-agents', tree, '--workspace', dir]);
    expect(r.status).toBe(1);
    expect(existsSync(agentsFile())).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('updates the file a CLAUDE.md link points to, and keeps the link', async () => {
    const { lstat, symlink } = await import('node:fs/promises');
    await writeFile(agentsFile(), '# Repo\n');
    await symlink('AGENTS.md', path.join(dir, 'CLAUDE.md'));
    const r = await run(['init-agents', tree, '--workspace', dir, '--file', 'CLAUDE.md', '--no-claude-settings']);
    expect(r.status, r.stderr).toBe(0);
    expect((await lstat(path.join(dir, 'CLAUDE.md'))).isSymbolicLink()).toBe(true);
    expect(await readFile(agentsFile(), 'utf8')).toContain('<!-- channelvault:begin');
  });

  it.skipIf(process.platform === 'win32')('refuses a link that leads outside the workspace, dangling or not, and leaves its target alone', async () => {
    const { symlink } = await import('node:fs/promises');
    const outside = path.join(dir, 'outside.md');
    await mkdir(tree, { recursive: true });
    await writeFile(outside, 'not yours\n');
    await symlink(outside, path.join(tree, 'AGENTS.md'));
    await symlink(path.join(dir, 'missing.md'), path.join(tree, 'CLAUDE.md'));
    for (const file of ['AGENTS.md', 'CLAUDE.md']) {
      const r = await run(['init-agents', tree, '--file', file, '--no-claude-settings']);
      expect(r.stderr).toContain('error: [file-outside-workspace]');
    }
    expect(await readFile(outside, 'utf8')).toBe('not yours\n');
    expect(existsSync(path.join(dir, 'missing.md'))).toBe(false);
  });

  it('refuses damaged markers and leaves the file alone', async () => {
    await writeFile(agentsFile(), '# Repo\n<!-- channelvault:begin -->\nhalf a section\n');
    const r = await run(['init-agents', tree, '--workspace', dir, '--force']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error: [section-markers]');
    expect(await readFile(agentsFile(), 'utf8')).toBe('# Repo\n<!-- channelvault:begin -->\nhalf a section\n');
  });
});
