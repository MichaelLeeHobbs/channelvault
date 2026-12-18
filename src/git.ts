import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { ReasonError } from './profiles.js';

interface GitRun { status: number | null; stdout: string; stderr: string }

function run(cwd: string, args: string[], input?: string): GitRun {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new ReasonError(`could not run git (is it installed and on PATH?): ${r.error.message}`, 'git-missing');
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** `p` itself, or its nearest ancestor that exists: git answers for a path a command has yet to create from there. */
export function nearestExisting(p: string): string {
  let dir = path.resolve(p);
  while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

/**
 * True when `file` is inside a git work tree and not ignored there (or is
 * already tracked). Outside a repository, or without git, there is nothing to
 * commit it to.
 */
export function gitWouldCommit(file: string): boolean {
  const target = path.resolve(file);
  return notIgnored(nearestExisting(path.dirname(target)), [target])?.length === 1;
}

/** `gitWouldCommit` for each of `files`, in one git process when they are all in `cwd`'s work tree. */
export function committable(cwd: string, files: string[]): string[] {
  if (files.length === 0) return [];
  // One path git can't answer for from `cwd` (in another repository, beyond a link) fails them all; then ask about each from its own folder.
  return notIgnored(cwd, files) ?? files.filter((file) => gitWouldCommit(file));
}

/** Those of `files` that `git check-ignore`, run in `cwd`, doesn't name; null when git fails or is missing. */
function notIgnored(cwd: string, files: string[]): string[] | null {
  const rel = files.map((file) => path.relative(cwd, path.resolve(file)).split(path.sep).join('/'));
  const r = spawnSync('git', ['check-ignore', '--stdin', '-z'], { cwd, encoding: 'utf8', input: rel.map((p) => `${p}\0`).join('') });
  if (r.status !== 0 && r.status !== 1) return null;
  const ignored = new Set(r.stdout.split('\0'));
  return files.filter((_, i) => !ignored.has(rel[i]!));
}

/** The work tree's top folder as git prints it, and `dir`'s path below it (`''` or ending in `/`); null outside a work tree. */
export function workTree(dir: string): { top: string; prefix: string } | null {
  const r = run(nearestExisting(dir), ['rev-parse', '--show-toplevel', '--show-prefix']);
  if (r.status !== 0) return null;
  const [top, prefix = ''] = r.stdout.split(/\r?\n/);
  if (!top) return null;
  const below = path.relative(nearestExisting(dir), path.resolve(dir)).split(path.sep).join('/');
  return { top, prefix: below ? `${prefix}${below}/` : prefix };
}

/** `--pathspec-from-file`, which `commitPaths` needs, arrived in git 2.25. */
export const MIN_GIT: readonly [number, number] = [2, 25];

/** The installed git's major and minor version; null when its output can't be read. */
export function gitVersion(): [number, number] | null {
  const m = /git version (\d+)\.(\d+)/.exec(run(process.cwd(), ['--version']).stdout);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * Untracked paths (from the repository root) under `pathspecs`, relative to
 * `cwd`, that git ignores, so `changedPaths` never lists them; a wholly
 * ignored folder is one entry ending in `/`.
 */
export function ignoredPaths(cwd: string, pathspecs: string[]): string[] {
  const r = run(cwd, ['--literal-pathspecs', 'ls-files', '-z', '--full-name', '--others', '--ignored', '--exclude-standard', '--directory', '--', ...pathspecs]);
  return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : [];
}

/**
 * Paths, from the repository root, that differ from HEAD (staged, unstaged or
 * untracked) under `pathspecs`, which are relative to `cwd`. A rename lists
 * both sides. Null when git fails, such as outside a work tree.
 */
export function changedPaths(cwd: string, pathspecs: string[] = ['.']): string[] | null {
  // -z: plain porcelain quotes paths with spaces (most channel names) and escapes non-ASCII.
  const r = run(cwd, ['--literal-pathspecs', 'status', '--porcelain', '-z', '--untracked-files=all', '--', ...pathspecs]);
  if (r.status !== 0) return null;
  const entries = r.stdout.split('\0');
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') files.push(entries[++i]!);
  }
  return files;
}

/**
 * Stage exactly `paths` (from the repository root) and commit only them,
 * leaving anything else already staged out of the commit. Runs the user's
 * hooks and signing. Returns the new commit's id.
 */
export function commitPaths(top: string, paths: string[], message: string): string {
  // Literal: channel folder names can hold pathspec magic such as `[` or `*`.
  const input = `${paths.join('\0')}\0`;
  const add = run(top, ['--literal-pathspecs', 'add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'], input);
  if (add.status !== 0) throw new ReasonError(`git add failed: ${add.stderr.trim() || `exit ${add.status}`}`, 'commit-failed');
  const commit = run(top, ['--literal-pathspecs', 'commit', '--quiet', '--message', message, '--pathspec-from-file=-', '--pathspec-file-nul'], input);
  if (commit.status !== 0) {
    const said = `${commit.stderr}\n${commit.stdout}`.trim();
    throw new ReasonError(`git commit failed${said ? `: ${said}` : ` (exit ${commit.status})`}`, 'commit-failed');
  }
  return run(top, ['rev-parse', 'HEAD']).stdout.trim();
}

/** What a tree commit changed, from paths below the tree's `prefix` (as `workTree` gives it). */
export function describeTreeChange(paths: string[], prefix: string): { channels: string[]; summary: string } {
  const segments = paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length).split('/'));
  const folders = (dir: string) => [...new Set(segments.filter((s) => s[0] === dir && s.length > 2).map((s) => s[1]!))].sort();
  const channels = folders('channels');
  const libraries = folders('codeTemplates');
  const parts: string[] = [];
  if (channels.length) parts.push(`${channels.length} channel${channels.length === 1 ? '' : 's'}`);
  if (libraries.length) parts.push(`${libraries.length} code template librar${libraries.length === 1 ? 'y' : 'ies'}`);
  if (segments.some((s) => s[0] === 'channelGroups')) parts.push('channel groups');
  if (segments.some((s) => s[0] === 'server')) parts.push('server configuration');
  if (parts.length === 0) parts.push('metadata');
  return { channels, summary: `${parts.join(', ')} changed` };
}
