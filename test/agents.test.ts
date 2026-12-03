import { beforeAll, describe, expect, it } from 'vitest';
import type { Command } from 'commander';

import { AGENTS_SECTION, agentsSection, claudeSettings, markedRange, mergeSection } from '../src/agents.js';
import { ReasonError } from '../src/profiles.js';
import { argv, loadProgram, parseArgs } from './helpers/program.js';

let program: Command;
beforeAll(async () => {
  program = await loadProgram();
});

const section = agentsSection({ tree: 'mirth', command: ['channelvault'], version: '1.2.3' });
const merge = (existing: string | null, force = false) => mergeSection(existing, section, AGENTS_SECTION, force, 'AGENTS.md');

function reason(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof ReasonError) return error.reason;
    throw error;
  }
  throw new Error('expected a ReasonError');
}

describe('agentsSection', () => {
  it('is one marked section that links the guide for the installed version', () => {
    expect(markedRange(section, AGENTS_SECTION)).not.toBeNull();
    expect(section).toContain('https://github.com/MichaelLeeHobbs/channelvault/blob/v1.2.3/docs/agents.md');
  });

  it('names commands that parse against the real program, so it cannot suggest a removed flag', () => {
    const body = section.slice(section.indexOf('\n'));
    const runs = [...body.matchAll(/`channelvault ([^`]+)`/g)].map(m => argv(m[1]!.replace('<name>', 'prod').replace('<planHash>', 'ab'.repeat(32))));
    expect(runs.length).toBeGreaterThanOrEqual(4);
    for (const run of runs) parseArgs(program, run);
  });

  it('runs the local install through npx and points at its copy of the guide', () => {
    const local = agentsSection({ tree: '.', command: ['npx', '--no', 'channelvault'], version: '1.2.3' });
    expect(local).toContain('`npx --no channelvault diff . --json`');
    expect(local).toContain('node_modules/@ubercode/channelvault/docs/agents.md');
  });

  it('never suggests passing a password, --yes or --force', () => {
    const commands = [...section.matchAll(/`channelvault ([^`]+)`/g)].map(m => m[1]!);
    expect(commands.filter(c => /--(pass|yes|force|allow-deletes|no-backup)\b/.test(c))).toEqual([]);
  });
});

describe('mergeSection', () => {
  it('creates a file holding only the section', () => {
    expect(merge(null)).toEqual({ text: section, action: 'created' });
  });

  it('appends after a blank line and keeps the existing text byte for byte', () => {
    expect(merge('# Repo\n')).toEqual({ text: `# Repo\n\n${section}`, action: 'appended' });
    expect(merge('# Repo').text).toBe(`# Repo\n\n${section}`);
    expect(merge('# Repo\n\n').text).toBe(`# Repo\n\n${section}`);
  });

  it('writes the section with the file\'s CRLF line ends', () => {
    const { text } = merge('# Repo\r\n');
    expect(text.startsWith('# Repo\r\n\r\n<!-- channelvault:begin')).toBe(true);
    expect(text.replaceAll('\r\n', '')).not.toContain('\n');
  });

  it('refuses a file that has the section unless forced, and then replaces only the section', () => {
    const existing = `# Mine\n\n${section.replace('## Mirth configuration', '## Old heading')}\nMy notes after.\n`;
    expect(reason(() => merge(existing))).toBe('file-exists');
    const { text, action } = merge(existing, true);
    expect(action).toBe('replaced');
    expect(text).toBe(`# Mine\n\n${section}\nMy notes after.\n`);
  });

  it('refuses markers missing a half, repeated or out of order, since replacing a guess could delete a person\'s text', () => {
    const begin = '<!-- channelvault:begin -->\n', end = '<!-- channelvault:end -->\n';
    for (const broken of [begin, end, begin + end + begin + end, end + begin]) {
      expect(reason(() => merge(`# Repo\n${broken}`, true))).toBe('section-markers');
    }
  });

  it('ignores a marker quoted mid-line', () => {
    expect(merge('See `<!-- channelvault:begin -->` in the docs.\n').action).toBe('appended');
  });
});

describe('claudeSettings', () => {
  it('denies only commands that exist, for both the global and the local command', () => {
    const rules = claudeSettings(['npx', '--no', 'channelvault']).permissions.deny.filter(r => r.startsWith('Bash('));
    expect(rules.some(r => r.startsWith('Bash(npx --no channelvault restore'))).toBe(true);
    for (const rule of rules) {
      const words = rule.slice('Bash('.length, -':*)'.length).replace(/^npx --no /, '').split(' ').slice(1);
      expect(() => parseArgs(program, [...words, '--help'])).toThrow(/help/);
    }
  });

  it('never denies push, whose --plan-only form an agent needs', () => {
    expect(claudeSettings(['channelvault']).permissions.deny.filter(r => r.includes(' push'))).toEqual([]);
  });
});
