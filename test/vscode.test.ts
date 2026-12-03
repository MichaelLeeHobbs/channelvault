import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Command } from 'commander';

import { cliCommand, PACKAGE_NAME } from '../src/init.js';
import { treeArg, vscodeTasks, type TasksFile } from '../src/vscode.js';
import { loadProgram, parseArgs } from './helpers/program.js';

let program: Command;
beforeAll(async () => {
  program = await loadProgram();
});

const generated = vscodeTasks({ tree: '${workspaceFolder}/mirth', command: ['channelvault'], profiles: ['dev', 'prod'] });

/** A task's arguments as VS Code would pass them, with the profile picked. */
const resolved = (args: string[]) => args.map(a => a.replace('${workspaceFolder}', '/work').replace('${input:profile}', 'dev'));

describe('vscodeTasks', () => {
  it.each(generated.tasks)('$label parses against the real program, so it cannot name a removed flag or command', task => {
    expect(task.command).toBe('channelvault');
    parseArgs(program, resolved(task.args));
  });

  it('covers pull, diff, status, push and backup', () => {
    expect(new Set(generated.tasks.map(t => parseArgs(program, resolved(t.args))))).toEqual(new Set(['pull', 'diff', 'status', 'push', 'backup']));
  });

  it.each(generated.tasks)('$label never passes --yes or --pass: a push must ask in the terminal', task => {
    expect(task.args.filter(a => /^(--pass|--yes|-y)(=|$)/.test(a))).toEqual([]);
  });

  it('runs every push that can write in its own focused terminal, so the confirmation prompt can be answered', () => {
    const writes = generated.tasks.filter(t => t.args[0] === 'push' && !t.args.includes('--plan-only'));
    expect(writes.length).toBeGreaterThan(0);
    for (const t of writes) expect(t.presentation).toMatchObject({ panel: 'dedicated', focus: true, reveal: 'always' });
  });

  it('offers the saved profiles as a pick list, defaulting to the tree\'s own profile', () => {
    const tasks = vscodeTasks({ tree: '${workspaceFolder}', command: ['channelvault'], profiles: ['dev', 'prod'], defaultProfile: 'prod' });
    expect(tasks.inputs).toEqual([expect.objectContaining({ id: 'profile', type: 'pickString', options: ['dev', 'prod'], default: 'prod' })]);
  });

  it('preselects no profile when the tree has no single owner, so Enter cannot pick an arbitrary server', () => {
    expect(generated.inputs[0]).not.toHaveProperty('default');
  });

  it('runs the .cmd shims on Windows, since PowerShell\'s default execution policy refuses npm\'s .ps1 shims', () => {
    expect(generated.tasks.every(t => t.windows.command === 'channelvault.cmd')).toBe(true);
    const npx = vscodeTasks({ tree: '${workspaceFolder}', command: ['npx', '--no', 'channelvault'], profiles: [] });
    expect(npx.tasks.every(t => t.windows.command === 'npx.cmd')).toBe(true);
  });

  it('asks for a profile name when none is saved, since a pick list needs options', () => {
    expect(vscodeTasks({ tree: '${workspaceFolder}', command: ['channelvault'], profiles: [] }).inputs)
      .toEqual([expect.objectContaining({ id: 'profile', type: 'promptString' })]);
  });

  it('puts the local-install prefix before the subcommand', () => {
    const tasks = vscodeTasks({ tree: '${workspaceFolder}', command: ['npx', '--no', 'channelvault'], profiles: [] });
    expect(tasks.tasks.every(t => t.command === 'npx' && t.args.slice(0, 2).join(' ') === '--no channelvault')).toBe(true);
  });

  it('every input a task references is defined', () => {
    const ids = new Set(generated.inputs.map(i => i.id));
    const used = generated.tasks.flatMap(t => t.args.flatMap(a => [...a.matchAll(/\$\{input:([^}]+)\}/g)].map(m => m[1])));
    expect(used.every(id => ids.has(id))).toBe(true);
  });
});

describe('the problem matchers', () => {
  const matchers = (generated as TasksFile).tasks[0]!.problemMatcher;
  const match = (line: string) => {
    for (const m of matchers) {
      const found = new RegExp(m.pattern.regexp).exec(line);
      if (found) return { severity: m.severity, file: found[m.pattern.file], code: m.pattern.code ? found[m.pattern.code] : undefined, message: found[m.pattern.message] };
    }
    return null;
  };

  it('reads the reason code and message from an error line', () => {
    expect(match('error: [profile-not-typed] writing to a server needs the profile typed')).toEqual({
      severity: 'error', file: 'error', code: 'profile-not-typed', message: 'writing to a server needs the profile typed',
    });
  });

  it('still reports an error without a reason code, and a warning', () => {
    expect(match('error: something broke')).toMatchObject({ severity: 'error', code: undefined, message: 'something broke' });
    expect(match('warning: git does not ignore x')).toMatchObject({ severity: 'warning', message: 'git does not ignore x' });
  });

  it('ignores ordinary output', () => {
    expect(match('pulled 3 channels')).toBeNull();
  });
});

describe('treeArg', () => {
  it('is the workspace folder itself, or a /-separated path below it on every OS', () => {
    const ws = path.resolve('ws');
    expect(treeArg(ws, ws)).toBe('${workspaceFolder}');
    expect(treeArg(ws, path.join(ws, 'mirth', 'prod'))).toBe('${workspaceFolder}/mirth/prod');
  });
});

describe('cliCommand', () => {
  let dir: string;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('uses npx --no when the nearest package.json depends on channelvault, which is not on PATH as a dev dependency', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'channelvault-vscode-'));
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { [PACKAGE_NAME]: 'next' } }));
    await mkdir(path.join(dir, 'mirth'));
    expect(await cliCommand(path.join(dir, 'mirth'))).toEqual(['npx', '--no', 'channelvault']);
  });

  it('uses the channelvault on PATH when the nearest package.json does not depend on it', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'channelvault-vscode-'));
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { [PACKAGE_NAME]: 'next' } }));
    await mkdir(path.join(dir, 'mirth'));
    await writeFile(path.join(dir, 'mirth', 'package.json'), JSON.stringify({ name: 'other' }));
    expect(await cliCommand(path.join(dir, 'mirth'))).toEqual(['channelvault']);
  });
});
