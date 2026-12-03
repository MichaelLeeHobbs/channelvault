import { beforeAll, describe, expect, it } from 'vitest';
import type { Command } from 'commander';

import { commandPath, COMMAND_HELP } from '../src/helpExamples.js';
import { allCommands, argv, loadProgram, parseExample as parseWith } from './helpers/program.js';

let program: Command;

const parseExample = (run: string): string => parseWith(program, run);

const examples = Object.entries(COMMAND_HELP).flatMap(([key, help]) => help.examples.map(e => ({ key, run: e.run })));

beforeAll(async () => {
  program = await loadProgram();
});

describe('--help examples', () => {
  it('every command and subcommand has examples, and every entry names a real command', () => {
    const paths = allCommands(program).map(commandPath).sort();
    expect(Object.keys(COMMAND_HELP).sort()).toEqual(paths);
  });

  it.each(examples)('$key: "$run" parses against the real program, so it cannot name a removed flag or command', ({ key, run }) => {
    const path = parseExample(run);
    const owner = allCommands(program).find(c => commandPath(c) === key)!;
    if (owner.commands.length === 0) expect(path).toBe(key);
    else expect(`${path} `.startsWith(key ? `${key} ` : '')).toBe(true);
  });

  it.each(examples)('$key: "$run" never shows --pass or --yes, since examples get copied into scripts', ({ run }) => {
    const forbidden = argv(run).filter(word => /^(--pass|--yes|-y)(=|$)/.test(word));
    expect(forbidden).toEqual([]);
  });

  it.each(examples)('$key: "$run" has no unquoted <, > or |, which a shell would treat as a redirect or pipe when pasted', ({ run }) => {
    expect(run.replace(/"[^"]*"/g, '')).not.toMatch(/[<>|]/);
  });

  it('the checker rejects an unknown option, an unknown subcommand, a missing argument and a missing required option', () => {
    expect(() => parseExample('channelvault push ./mirth --no-such-flag')).toThrow(/unknown option/);
    expect(() => parseExample('channelvault profile rename prod')).toThrow(/unknown command/);
    expect(() => parseExample('channelvault diff')).toThrow(/arguments/);
    expect(() => parseExample('channelvault profile add prod --port 8443 --user deploy')).toThrow(/needs --host/);
  });

  it('push --help prints its examples, exit codes and README section after the options', () => {
    const push = program.commands.find(c => c.name() === 'push')!;
    let out = '';
    push.configureOutput({ writeOut: (s: string) => { out += s; } });
    push.outputHelp();
    expect(out.indexOf('Examples:')).toBeGreaterThan(out.indexOf('--plan-only'));
    expect(out).toContain('channelvault push ./mirth --profile prod --plan-only');
    expect(out).toContain('Exit codes:');
    expect(out).toContain('https://github.com/MichaelLeeHobbs/channelvault#pushing');
  });
});
