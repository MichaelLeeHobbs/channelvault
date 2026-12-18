import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { committable, describeTreeChange, gitWouldCommit } from '../src/git.js';

describe('committable', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'channelvault-git-'));
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const repo = path.join(base, 'repo');
  mkdirSync(path.join(repo, 'tree'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  writeFileSync(path.join(repo, '.gitignore'), '.env\n*.log\n');
  writeFileSync(path.join(repo, 'tree', 'kept.log'), '');
  git('add', '-f', '.gitignore', 'tree/kept.log');
  const at = (...p: string[]) => path.join(repo, ...p);

  it('answers for many paths as gitWouldCommit does for each: ignored ones out, tracked or unignored ones in, existing or not', () => {
    const files = [at('tree', '.env'), at('tree', 'kept.log'), at('tree', 'new.log'), at('tree', 'channels'), at('tree', 'a [1] *.json')];
    const expected = [at('tree', 'kept.log'), at('tree', 'channels'), at('tree', 'a [1] *.json')];
    expect(committable(at('tree'), files)).toEqual(expected);
    expect(files.filter((file) => gitWouldCommit(file))).toEqual(expected);
  });

  it('still answers for each path when one is outside the work tree, which git refuses in one call', () => {
    const outside = path.join(base, 'elsewhere.json');
    expect(committable(at('tree'), [at('tree', '.env'), outside, at('tree', 'channel.json')])).toEqual([at('tree', 'channel.json')]);
  });

  it('is empty for no paths', () => {
    expect(committable(at('tree'), [])).toEqual([]);
  });
});

describe('describeTreeChange', () => {
  it('counts channels and libraries by folder, only below the tree', () => {
    const paths = [
      'mirth/channels/ADT/channel.json',
      'mirth/channels/ADT/scripts/deploy.js',
      'mirth/channels/Lab/channel.json',
      'mirth/codeTemplates/Util/library.json',
      'mirth/channelvault.json',
      'other/channels/X/channel.json',
    ];
    expect(describeTreeChange(paths, 'mirth/')).toEqual({ channels: ['ADT', 'Lab'], summary: '2 channels, 1 code template library changed' });
  });

  it('names groups and server settings, and calls a baseline-only change metadata', () => {
    expect(describeTreeChange(['channelGroups/Feeds.json', 'server/configuration.json'], '').summary).toBe('channel groups, server configuration changed');
    expect(describeTreeChange(['channelvault.json'], '').summary).toBe('metadata changed');
  });
});
