import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { readJson } from './json.js';

export const PACKAGE_NAME = '@ubercode/channelvault';

interface Task {
  label: string;
  detail: string;
  type: 'shell';
  command: string;
  windows: { command: string };
  args: string[];
  problemMatcher: ProblemMatcher[];
  presentation?: Record<string, unknown>;
}

interface ProblemMatcher {
  owner: string;
  source: string;
  severity: 'error' | 'warning';
  fileLocation: [string, string];
  pattern: { regexp: string; kind: 'file'; file: number; code?: number; message: number };
}

export interface TasksFile {
  version: '2.0.0';
  tasks: Task[];
  inputs: Array<Record<string, unknown>>;
}

export interface TasksInput {
  /** The tree as a task argument, from `treeArg`. */
  tree: string;
  /** The program and any leading arguments, from `cliCommand`. */
  command: string[];
  profiles: string[];
  defaultProfile?: string;
}

const PROFILE = '${input:profile}';

// A VS Code problem needs a file, and channelvault's error lines name none: the
// severity word stands in for it, so Problems groups entries under "error" and
// "warning" with the reason code beside each message.
const PROBLEM_MATCHERS: ProblemMatcher[] = [
  {
    owner: 'channelvault', source: 'channelvault', severity: 'error', fileLocation: ['relative', '${workspaceFolder}'],
    pattern: { regexp: '^(error): (?:\\[([a-z0-9-]+)\\] )?(.+)$', kind: 'file', file: 1, code: 2, message: 3 },
  },
  {
    owner: 'channelvault', source: 'channelvault', severity: 'warning', fileLocation: ['relative', '${workspaceFolder}'],
    pattern: { regexp: '^(warning): (.+)$', kind: 'file', file: 1, message: 2 },
  },
];

/** `${workspaceFolder}`, or below it with `/` separators so the file works on every OS. */
export function treeArg(workspace: string, root: string): string {
  const rel = path.relative(workspace, root);
  return rel === '' ? '${workspaceFolder}' : `\${workspaceFolder}/${rel.split(path.sep).join('/')}`;
}

/**
 * `npx --no channelvault` when the nearest package.json at or above the
 * workspace depends on channelvault (a dev dependency is not on PATH in a VS
 * Code terminal), otherwise `channelvault`. `--no` keeps npx from fetching an
 * unrelated registry package of that name when the local install is missing.
 */
export async function cliCommand(workspace: string): Promise<string[]> {
  for (let dir = path.resolve(workspace); ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'package.json');
    if (existsSync(file)) {
      const pkg = await readJson<Record<string, Record<string, unknown> | undefined>>(file);
      const local = ['dependencies', 'devDependencies', 'optionalDependencies'].some(k => pkg[k]?.[PACKAGE_NAME] !== undefined);
      return local ? ['npx', '--no', 'channelvault'] : ['channelvault'];
    }
    if (path.dirname(dir) === dir) return ['channelvault'];
  }
}

export function vscodeTasks(input: TasksInput): TasksFile {
  const [program, ...lead] = input.command as [string, ...string[]];
  const task = (label: string, detail: string, args: string[], presentation?: Record<string, unknown>): Task => ({
    label: `channelvault: ${label}`,
    detail,
    type: 'shell',
    command: program,
    // VS Code's default Windows shell is PowerShell, which prefers npm's .ps1
    // shims; its default execution policy refuses those, while .cmd shims run.
    windows: { command: `${program}.cmd` },
    args: [...lead, ...args],
    problemMatcher: PROBLEM_MATCHERS,
    ...(presentation ? { presentation } : {}),
  });
  // The confirmation prompt reads this terminal, so it must be the push's own and focused.
  const confirming = { reveal: 'always', focus: true, panel: 'dedicated', clear: true };
  const { tree } = input;
  const profileInput: Record<string, unknown> = input.profiles.length > 0
    ? { id: 'profile', type: 'pickString', description: 'channelvault connection profile', options: input.profiles, ...(input.defaultProfile ? { default: input.defaultProfile } : {}) }
    : { id: 'profile', type: 'promptString', description: 'channelvault connection profile (channelvault profile list)' };
  return {
    version: '2.0.0',
    tasks: [
      task('pull', 'live server -> this tree', ['pull', tree, '--profile', PROFILE]),
      task('diff', 'this tree vs the live server (exit 1: they differ)', ['diff', tree, '--profile', PROFILE]),
      task('status', 'summary of this tree; no connection', ['status', tree]),
      task('push (plan only)', 'what a push would change; changes nothing', ['push', tree, '--profile', PROFILE, '--plan-only']),
      task('push', 'push the changes; asks before writing the server', ['push', tree, '--profile', PROFILE], confirming),
      task('push and deploy', 'push, then deploy the changed and new channels; asks first', ['push', tree, '--profile', PROFILE, '--deploy-new'], confirming),
      task('backup', 'save the server configuration to ~/.channelvault/backups', ['backup', '--profile', PROFILE]),
    ],
    inputs: [profileInput],
  };
}

export const VSCODE_SETTINGS = {
  'files.exclude': { '**/.secrets': true },
  'search.exclude': { '**/.secrets': true },
};
