import type { Command } from 'commander';

import { STATE_ACTIONS, type StateAction } from './channelState.js';

export interface Example {
  run: string;
  note?: string;
}

export interface CommandHelp {
  examples: Example[];
  exitCodes?: Array<[code: number, meaning: string]>;
  /** Anchor of the README section that documents the command. */
  readme: string;
}

const README = 'https://github.com/MichaelLeeHobbs/channelvault#';

const CHANNEL_NOTE: Record<StateAction, string> = {
  pause: 'messages wait upstream; queued ones keep flowing',
  resume: 'resume paused channels',
  stop: 'stop the whole channel',
  start: 'start stopped channels',
};

const CHANNEL_EXIT: CommandHelp['exitCodes'] = [
  [0, 'done, or every channel skipped; --plan-only, even with wouldStop reasons'],
  [1, 'an error, a channel that did not move, or states that could not be read back'],
];

const channelActions = Object.fromEntries(STATE_ACTIONS.map((action): [string, CommandHelp] => [`channel ${action}`, {
  examples: [
    { run: `channelvault channel ${action} ./mirth "ADT Router" "Lab Router" --profile prod --plan-only`, note: 'current and target states; changes nothing' },
    { run: `channelvault channel ${action} ./mirth "ADT Router" "Lab Router" --profile prod`, note: `${CHANNEL_NOTE[action]} (asks first)` },
    { run: `channelvault channel ${action} ./mirth "ADT Router" --profile prod --plan-only --json`, note: 'the plan as JSON, with its planHash' },
    { run: `channelvault channel ${action} ./mirth "ADT Router" --profile prod --expect-plan "$PLAN_HASH"`, note: 'act only if the plan is unchanged' },
  ],
  exitCodes: CHANNEL_EXIT,
  readme: 'channel-runtime-state',
}]));

/** Keyed by the command's path below the program, as `commandPath` returns it; '' is the program itself. */
export const COMMAND_HELP: Record<string, CommandHelp> = {
  '': {
    examples: [
      { run: 'channelvault pull ./mirth --profile prod', note: 'live server -> tree' },
      { run: 'channelvault diff ./mirth', note: 'tree vs live server' },
      { run: 'channelvault push ./mirth --profile prod --plan-only', note: 'what a push would change; changes nothing' },
    ],
    exitCodes: [[0, 'success'], [1, 'an error; for diff, the tree differs'], [2, 'diff only: an error; see `channelvault diff --help`']],
    readme: 'commands',
  },
  explode: {
    examples: [
      { run: 'channelvault explode backup.xml ./mirth', note: 'Administrator Backup Config XML -> tree' },
      { run: 'channelvault explode backup.xml ./mirth --dotenv .env.dev', note: 'secret values go to this env file' },
      { run: 'channelvault explode backup.xml ./mirth --extract-secrets', note: 'also move secrets found inside values' },
      { run: 'channelvault explode backup.xml ./mirth --commit', note: 'commit what changed in the tree to git' },
    ],
    readme: 'secrets-and-per-environment-values',
  },
  implode: {
    examples: [
      { run: 'channelvault implode ./mirth backup.xml', note: 'tree -> XML, placeholders filled from <dir>/.env' },
      { run: 'channelvault implode ./mirth backup.xml --dotenv .env.prod', note: "another environment's values" },
      { run: 'channelvault implode ./mirth backup.xml --force', note: 'a tree pulled from a live server' },
    ],
    readme: 'commands',
  },
  pull: {
    examples: [
      { run: 'channelvault pull ./mirth --profile prod', note: 'first pull records the installation in channelvault.json' },
      { run: 'channelvault pull ./mirth', note: "later pulls: the tree's installation picks the profile" },
      { run: 'channelvault pull ./mirth --profile prod --dotenv .env.prod', note: 'secret values go to this env file' },
      { run: 'channelvault pull ./mirth --extract-secrets', note: 'replace secrets found inside values with placeholders' },
      { run: 'channelvault pull ./mirth --commit --json', note: 'drift job: commit what changed; commit is null when nothing did' },
    ],
    readme: 'commands',
  },
  adopt: {
    examples: [
      { run: 'channelvault adopt ./mirth --profile prod --dotenv .env.prod --plan-only', note: 'review the resulting push plan first' },
      { run: 'channelvault adopt ./mirth --profile prod --dotenv .env.prod', note: 'then capture the baseline (asks first)' },
      { run: 'channelvault adopt ./mirth --profile prod --plan-only --json' },
    ],
    readme: 'pushing',
  },
  push: {
    examples: [
      { run: 'channelvault push ./mirth --profile prod --plan-only', note: 'the plan and what would stop it; changes nothing' },
      { run: 'channelvault push ./mirth --profile prod --channel "ADT Router" --deploy', note: 'one channel, then redeploy it' },
      { run: 'channelvault push ./mirth --profile prod --deploy-new', note: 'redeploy what changed and deploy the channels the push creates' },
      { run: 'channelvault push ./mirth --plan-only --json', note: 'the plan as JSON, with its planHash' },
      { run: 'channelvault push ./mirth --profile prod --expect-plan "$PLAN_HASH"', note: 'push only if the plan is still the one reviewed (asks first)' },
    ],
    exitCodes: [
      [0, 'pushed, or nothing to push; --plan-only, even with wouldStop reasons'],
      [1, 'an error or a refusal, a failed redeploy, or a --pause channel that could not be resumed'],
    ],
    readme: 'pushing',
  },
  backup: {
    examples: [
      { run: 'channelvault backup --profile prod', note: '~/.channelvault/backups/<server>-<UTC time>.xml' },
      { run: 'channelvault backup --profile prod --out before-upgrade.xml', note: 'exactly this file (no rotation)' },
      { run: 'channelvault backup --profile prod --keep 20', note: 'keep the newest 20 of this server' },
      { run: 'channelvault backup --profile prod --json', note: 'the file written, as JSON; never its contents' },
    ],
    readme: 'backups',
  },
  restore: {
    examples: [
      { run: 'channelvault restore --profile prod', note: 'the newest backup of this server (asks first)' },
      { run: 'channelvault restore before-upgrade.xml --profile prod --deploy', note: 'this file, then redeploy every channel' },
      { run: 'channelvault restore before-upgrade.xml --profile prod --overwrite-config-map', note: 'also replace the configuration map' },
    ],
    readme: 'backups',
  },
  channel: {
    examples: [
      { run: 'channelvault channel pause ./mirth "ADT Router" "Lab Router" --profile prod --plan-only' },
      { run: 'channelvault channel pause ./mirth "ADT Router" "Lab Router" --profile prod' },
      { run: 'channelvault channel resume ./mirth "ADT Router" "Lab Router" --profile prod' },
    ],
    exitCodes: CHANNEL_EXIT,
    readme: 'channel-runtime-state',
  },
  ...channelActions,
  logs: {
    examples: [
      { run: 'channelvault logs errors ./mirth --since 1h', note: 'errored messages per channel since an hour ago, error text only' },
      { run: 'channelvault logs server --profile prod --level WARN --follow', note: 'tail warnings and errors until Ctrl+C' },
      { run: 'channelvault logs events --profile prod --outcome FAILURE --since 1d' },
    ],
    readme: 'logs',
  },
  'logs server': {
    examples: [
      { run: 'channelvault logs server --profile prod', note: 'the newest 100 lines in the server log buffer' },
      { run: 'channelvault logs server ./mirth --level ERROR --grep "ADT Router"' },
      { run: 'channelvault logs server --profile prod --follow --json', note: 'one JSON object per line until Ctrl+C' },
    ],
    readme: 'logs',
  },
  'logs connections': {
    examples: [
      { run: 'channelvault logs connections ./mirth --channel "ADT Router"', note: 'its connectors connecting, idling, erroring' },
      { run: 'channelvault logs connections --profile prod --follow' },
      { run: 'channelvault logs connections --profile prod --limit 20 --json' },
    ],
    readme: 'logs',
  },
  'logs events': {
    examples: [
      { run: 'channelvault logs events --profile prod --since 1h', note: 'deploys, logins and setting changes' },
      { run: 'channelvault logs events --profile prod --outcome FAILURE --name login' },
      { run: 'channelvault logs events ./mirth --level ERROR --limit 20 --json' },
    ],
    readme: 'logs',
  },
  'logs errors': {
    examples: [
      { run: 'channelvault logs errors ./mirth', note: 'every channel, the last 24 hours' },
      { run: 'channelvault logs errors --profile prod --channel "ADT Router" --since 30m', note: 'after a deploy' },
      { run: 'channelvault logs errors --profile prod --since 2026-12-01T08:00 --json' },
    ],
    readme: 'logs',
  },
  stats: {
    examples: [
      { run: 'channelvault stats ./mirth', note: 'every channel, undeployed ones included' },
      { run: 'channelvault stats --profile prod --since 30d --zero-only', note: 'before disabling or deleting channels' },
      { run: 'channelvault stats --profile prod --channel "ADT Router" --since 7d --json' },
    ],
    readme: 'stats',
  },
  diff: {
    examples: [
      { run: 'channelvault diff ./mirth', note: "the tree's installation picks the profile" },
      { run: 'channelvault diff ./mirth --profile prod --dotenv .env.prod' },
      { run: 'channelvault diff ./mirth --json', note: 'files, secret drift and the redacted patch' },
    ],
    exitCodes: [[0, 'the tree matches the server'], [1, 'they differ'], [2, 'any error, including a bad flag or missing env values']],
    readme: 'commands',
  },
  status: {
    examples: [
      { run: 'channelvault status ./mirth', note: 'counts, origin, and which profile live commands would use' },
      { run: 'channelvault status ./mirth --json' },
      { run: 'channelvault status ./mirth --dotenv .env.prod' },
    ],
    readme: 'commands',
  },
  'init-vscode': {
    examples: [
      { run: 'channelvault init-vscode ./mirth', note: 'tasks in ./mirth/.vscode; open ./mirth in VS Code' },
      { run: 'channelvault init-vscode ./mirth --workspace .', note: 'tasks in ./.vscode, for a repository holding the tree' },
      { run: 'channelvault init-vscode ./mirth --force', note: 'replace the tasks, e.g. after adding a profile' },
    ],
    readme: 'vs-code-tasks',
  },
  'init-agents': {
    examples: [
      { run: 'channelvault init-agents ./mirth --workspace .', note: 'a channelvault section in ./AGENTS.md and deny rules in ./.claude/settings.json, for a repository holding the tree' },
      { run: 'channelvault init-agents ./mirth --workspace . --file CLAUDE.md', note: 'the section in CLAUDE.md instead' },
      { run: 'channelvault init-agents ./mirth --workspace . --force', note: 'replace the section after upgrading channelvault; the rest of the file is kept' },
    ],
    readme: 'using-channelvault-with-an-ai-agent',
  },
  mcp: {
    examples: [
      { run: 'channelvault mcp', note: 'serve the trees in this folder to an MCP client, which starts this command itself (see the README for client set-up)' },
      { run: 'channelvault mcp ~/mirth-config', note: 'serve the trees in that folder, for a client that cannot set the working folder' },
    ],
    readme: 'mcp-server',
  },
  profile: {
    examples: [
      { run: 'channelvault profile add prod --host mirth-prod.internal --port 8443 --user deploy --dotenv ~/secrets/mirth-prod.env' },
      { run: 'channelvault profile list' },
      { run: 'channelvault profile check', note: 'log in with each profile' },
    ],
    readme: 'connection-profiles',
  },
  'profile list': {
    examples: [
      { run: 'channelvault profile list' },
      { run: 'channelvault profile list --json' },
    ],
    readme: 'connection-profiles',
  },
  'profile add': {
    examples: [
      { run: 'channelvault profile add prod --host mirth-prod.internal --port 8443 --user deploy --dotenv ~/secrets/mirth-prod.env', note: 'asks you to confirm the certificate, then for the password' },
      { run: 'channelvault profile add prod --host mirth-prod.internal --port 8443 --user deploy --tls-fingerprint "$FINGERPRINT"', note: 'the SHA-256 fingerprint the administrator gave you' },
      { run: 'channelvault profile add local --host localhost --port 8443 --user admin --insecure', note: 'loopback hosts only' },
    ],
    readme: 'connection-profiles',
  },
  'profile set-password': {
    examples: [
      { run: 'channelvault profile set-password prod', note: 'asks for the new password at a terminal' },
    ],
    readme: 'connection-profiles',
  },
  'profile set': {
    examples: [
      { run: 'channelvault profile set prod --dotenv ~/secrets/mirth-prod.env', note: 'values in another env file are not moved' },
      { run: 'channelvault profile set prod --user deploy2', note: "asks for that user's password and logs in" },
      { run: 'channelvault profile set prod --port 8444', note: 'must reach the same installation and certificate' },
    ],
    readme: 'connection-profiles',
  },
  'profile remove': {
    examples: [
      { run: 'channelvault profile remove prod', note: 'asks first; its env file is kept' },
    ],
    readme: 'connection-profiles',
  },
  'profile check': {
    examples: [
      { run: 'channelvault profile check', note: 'every profile' },
      { run: 'channelvault profile check prod --json' },
    ],
    exitCodes: [[0, 'every profile checked passes'], [1, 'any profile fails to log in or verify']],
    readme: 'connection-profiles',
  },
  'profile repin': {
    examples: [
      { run: 'channelvault profile repin prod', note: 'after the administrator replaced the certificate' },
    ],
    readme: 'connection-profiles',
  },
};

export function commandPath(cmd: Command): string {
  const names: string[] = [];
  for (let c: Command | null = cmd; c?.parent; c = c.parent) names.unshift(c.name());
  return names.join(' ');
}

export function formatHelp(help: CommandHelp): string {
  return [
    '',
    'Examples:',
    ...help.examples.flatMap((e, i) => [...(i > 0 ? [''] : []), ...(e.note ? [`  # ${e.note}`] : []), `  ${e.run}`]),
    ...(help.exitCodes ? ['', 'Exit codes:', ...help.exitCodes.map(([code, meaning]) => `  ${code}  ${meaning}`)] : []),
    '',
    `More: ${README}${help.readme}`,
  ].join('\n');
}

export function addExamples(cmd: Command): void {
  const help = COMMAND_HELP[commandPath(cmd)];
  if (help) cmd.addHelpText('after', formatHelp(help));
  for (const sub of cmd.commands) addExamples(sub);
}
