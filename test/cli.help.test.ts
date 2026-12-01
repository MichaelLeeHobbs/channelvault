import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Command, CommanderError } from 'commander';

import { commandPath, COMMAND_HELP } from '../src/helpExamples.js';

let program: Command;

function allCommands(cmd: Command): Command[] {
  return [cmd, ...cmd.commands.flatMap(allCommands)];
}

/** Double-quoted words stay one argument, as a shell passes them. */
function argv(run: string): string[] {
  return run.match(/"[^"]*"|\S+/g)!.map(word => word.startsWith('"') ? word.slice(1, -1) : word);
}

/** Checks an example's command, options and arguments without running its action; returns the command's path. */
function parseExample(run: string): string {
  const [bin, ...words] = argv(run);
  expect(bin).toBe('channelvault');
  let cmd = program;
  for (let sub = cmd.commands.find(c => c.name() === words[0]); sub; sub = cmd.commands.find(c => c.name() === words[0])) {
    cmd = sub;
    words.shift();
  }
  if (cmd.commands.length > 0) throw new Error(`unknown command after "${commandPath(cmd)}": ${words[0] ?? '(none)'}`);
  const { operands, unknown } = cmd.parseOptions(words);
  if (unknown.length > 0) throw new Error(`unknown option for ${commandPath(cmd)}: ${unknown.join(' ')}`);
  // parseOptions skips commander's required-option check, which runs only before an action.
  const missing = cmd.options.filter(o => o.mandatory && !words.some(w => w === o.long || w.startsWith(`${o.long}=`)));
  if (missing.length > 0) throw new Error(`${commandPath(cmd)} needs ${missing.map(o => o.long).join(', ')}`);
  const args = cmd.registeredArguments;
  const required = args.filter(a => a.required).length;
  const variadic = args.some(a => a.variadic);
  if (operands.length < required || (!variadic && operands.length > args.length)) {
    throw new Error(`${commandPath(cmd)} takes ${required}${variadic ? '+' : `-${args.length}`} arguments, not ${operands.length}: ${operands.join(' ')}`);
  }
  return commandPath(cmd);
}

const examples = Object.entries(COMMAND_HELP).flatMap(([key, help]) => help.examples.map(e => ({ key, run: e.run })));

beforeAll(async () => {
  // Importing the CLI defines the real program; capture it instead of letting it parse vitest's argv.
  const parseAsync = vi.spyOn(Command.prototype, 'parseAsync').mockImplementation(function (this: Command) { return Promise.resolve(this); });
  try {
    await import('../src/cli.js');
    program = parseAsync.mock.contexts[0] as Command;
  } finally {
    parseAsync.mockRestore();
  }
  for (const cmd of allCommands(program)) {
    cmd.exitOverride((err: CommanderError) => { throw err; });
    cmd.configureOutput({ writeOut: () => undefined, writeErr: () => undefined });
  }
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
