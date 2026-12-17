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

  it('quotes a tree path with a space, so each command stays one argument per word', () => {
    const spaced = agentsSection({ tree: 'my mirth', command: ['channelvault'], version: '1.2.3' });
    expect(spaced).toContain("`channelvault diff 'my mirth' --json`");
    expect(spaced).not.toContain('diff my mirth');
  });

  it('never suggests a password or a forced write, and suggests --yes only with a plan hash and a named profile', () => {
    const commands = [...section.matchAll(/`channelvault ([^`]+)`/g)].map(m => m[1]!);
    expect(commands.filter(c => /--(pass|force|allow-deletes|ignore-origin|no-backup|whole-server|overwrite-config-map)\b/.test(c))).toEqual([]);
    const unattended = commands.filter(c => / (--yes|-y)\b/.test(c));
    expect(unattended).toEqual([expect.stringMatching(/^push .*--profile <name> --expect-plan <planHash> /)]);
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

  it('ignores markers inside a fenced code block, so --force never replaces a person\'s example', () => {
    const example = '# Repo\n\n````md\n<!-- channelvault:begin -->\nexample\n```\nstill fenced\n```\n<!-- channelvault:end -->\n````\n';
    expect(merge(example).text).toBe(`${example}\n${section}`);
    const withSection = `${example}\n${section}`;
    expect(merge(withSection, true).text).toBe(withSection);
  });

  it('does not close a fence on a line with text after the delimiters, which is still content', () => {
    const example = '~~~md\n~~~example\n<!-- channelvault:begin -->\nmine\n<!-- channelvault:end -->\n~~~\n';
    expect(merge(example, true)).toEqual({ text: `${example}\n${section}`, action: 'appended' });
  });

  it('finds a section behind a byte-order mark, and keeps the mark', () => {
    const { text, action } = merge(`\uFEFF${section.replace('## Mirth configuration', '## Old')}`, true);
    expect(action).toBe('replaced');
    expect(text).toBe(`\uFEFF${section}`);
  });
});

describe('claudeSettings', () => {
  it('denies only commands that exist, for the global command and every way to run a local install', () => {
    const rules = claudeSettings(['npx', '--no', 'channelvault']).permissions.deny.filter(r => r.startsWith('Bash('));
    for (const prefix of ['channelvault', 'npx channelvault', 'npx --no channelvault', 'pnpm exec channelvault']) {
      expect(rules).toContain(`Bash(${prefix} restore:*)`);
    }
    for (const rule of rules) {
      const words = rule.slice('Bash('.length, -':*)'.length).replace(/^.*?channelvault /, '').split(' ');
      expect(() => parseArgs(program, [...words, '--help'])).toThrow(/help/);
    }
  });

  it('never denies push or channel, whose --plan-only forms an agent needs', () => {
    expect(claudeSettings(['channelvault']).permissions.deny.filter(r => / (push|channel)\b/.test(r))).toEqual([]);
  });

  it('denies reading every backup location, the pre-rc.3 .backup/ folder included', () => {
    expect(claudeSettings(['channelvault']).permissions.deny).toEqual(expect.arrayContaining(['Read(**/.backup/**)', 'Read(~/.channelvault/backups/**)']));
  });
});
