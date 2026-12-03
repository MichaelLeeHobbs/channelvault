import { expect, vi } from 'vitest';
import { Command, CommanderError } from 'commander';

import { commandPath } from '../../src/helpExamples.js';

export function allCommands(cmd: Command): Command[] {
  return [cmd, ...cmd.commands.flatMap(allCommands)];
}

/** The CLI's real program, defined but not run; its commands throw instead of exiting. */
export async function loadProgram(): Promise<Command> {
  // Importing the CLI defines the real program; capture it instead of letting it parse vitest's argv.
  const parseAsync = vi.spyOn(Command.prototype, 'parseAsync').mockImplementation(function (this: Command) { return Promise.resolve(this); });
  let program: Command;
  try {
    await import('../../src/cli.js');
    program = parseAsync.mock.contexts[0] as Command;
  } finally {
    parseAsync.mockRestore();
  }
  for (const cmd of allCommands(program)) {
    cmd.exitOverride((err: CommanderError) => { throw err; });
    cmd.configureOutput({ writeOut: () => undefined, writeErr: () => undefined });
  }
  return program;
}

/** Checks a command line's command, options and arguments without running its action; returns the command's path. */
export function parseArgs(program: Command, args: string[]): string {
  const words = [...args];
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
  const declared = cmd.registeredArguments;
  const required = declared.filter(a => a.required).length;
  const variadic = declared.some(a => a.variadic);
  if (operands.length < required || (!variadic && operands.length > declared.length)) {
    throw new Error(`${commandPath(cmd)} takes ${required}${variadic ? '+' : `-${declared.length}`} arguments, not ${operands.length}: ${operands.join(' ')}`);
  }
  return commandPath(cmd);
}

/** Double-quoted words stay one argument, as a shell passes them. */
export function argv(run: string): string[] {
  return run.match(/"[^"]*"|\S+/g)!.map(word => word.startsWith('"') ? word.slice(1, -1) : word);
}

export function parseExample(program: Command, run: string): string {
  const [bin, ...words] = argv(run);
  expect(bin).toBe('channelvault');
  return parseArgs(program, words);
}
