/**
 * Who acts on a refusal: `agent` when the caller can fix its own command or
 * files, `person` when only someone at a terminal with authority over the
 * server, the profiles or the secrets can.
 */
export type Actor = 'agent' | 'person';

export interface Reason {
  means: string;
  fix: string;
  /** What to do, for a caller of the MCP tools, which take arguments rather than CLI flags. Needed when `fix` names a flag or a CLI command. */
  mcp?: string;
  who: Actor;
}

// docs/agents.md renders these tables (`pnpm docs:reasons`); a test fails when they differ.
export const REASONS = {
  'allow-invalid': { means: '`channelvault.allow.json` is not `{ "ignore": [...], "echo": [...] }` with the entry shapes the README gives.', fix: 'Fix the file\'s shape. Adding an entry silences a secret finding, which is a person\'s call.', who: 'agent' },
  'bad-fingerprint': { means: '`--tls-fingerprint` (or `MIRTH_TLS_FINGERPRINT`) is not 64 hex digits.', fix: 'A person pins certificates; agents pass no TLS options.', who: 'person' },
  'bad-interval': { means: '`--interval` is not a whole number of seconds from 2 to 3600.', fix: 'Pass a value in range.', who: 'agent' },
  'bad-limit': { means: '`--limit` is not a whole number from 1 to 1000.', fix: 'Pass a value in range.', who: 'agent' },
  'bad-plan-hash': { means: 'The plan hash (`--expect-plan`, MCP `planHash`) is not a 64-character plan hash.', fix: 'Pass the `planHash` that the same command with `--plan-only` printed, unchanged.', mcp: 'Pass the `planHash` that `push_plan` or `channel_plan` returned, unchanged.', who: 'agent' },
  'bad-port': { means: 'The port is not a number from 1 to 65535.', fix: 'Agents pass no login options; tell a person if a profile or `MIRTH_PORT` holds it.', who: 'person' },
  'bad-since': { means: '`--since` is neither a duration (`30m`, `1h`, `2d`) nor an ISO 8601 date-time in the past.', fix: 'Pass one of those forms.', who: 'agent' },
  'channel-ambiguous': { means: 'Several channels on the server have that name.', fix: 'Name the channel by the id the message lists.', who: 'agent' },
  'channel-busy': { means: 'A channel is changing state (`STARTING`, `PAUSING`, ...).', fix: 'Wait, then plan again.', who: 'agent' },
  'channel-state-changed': { means: 'A channel\'s state changed while the command waited for confirmation; nothing was changed.', fix: 'Plan again, and check the new plan is still what the person asked for.', mcp: 'Call `channel_plan` again, and check the new plan is still what the person asked for.', who: 'agent' },
  'channel-unknown': { means: 'No channel on the server has that exact name or id (names are case-sensitive).', fix: 'Use the name as the server has it; the message suggests near matches.', who: 'agent' },
  'commit-failed': { means: '`git add` or `git commit` failed for `--commit` (often a hook or signing step); the pulled files stay written.', fix: 'A person reads git\'s message and resolves it.', who: 'person' },
  'config-in-repo': { means: '`CHANNELVAULT_CONFIG_DIR` is inside a git work tree.', fix: 'A person moves channelvault\'s folder outside every repository.', who: 'person' },
  'config-map-key-unknown': { means: '`--config-map-key` names a key that neither the tree nor the server has.', fix: 'Check the key\'s spelling in `server/configuration.json`.', who: 'agent' },
  'connection-not-typed': { means: 'A real `adopt` needs `--profile` or `--host` typed, since it rebinds the tree.', fix: 'Adoption is a person\'s decision.', who: 'person' },
  'env-ambiguous': { means: 'Both the tree\'s `.env` and the profile\'s env file exist, and they differ.', fix: 'A person chooses one (`--dotenv`) or removes the stale one.', mcp: 'A person removes the stale one.', who: 'person' },
  'env-busy': { means: 'A pull in another checkout is replacing the env file.', fix: 'Retry when it finishes.', who: 'agent' },
  'env-conflict': { means: 'A typed `--host` would borrow `MIRTH_*` values exported for a different `MIRTH_HOST`.', fix: 'Agents pass no login options and set no `MIRTH_*`; tell a person.', who: 'person' },
  'env-incomplete': { means: 'The env file lacks values for the placeholders the message names.', fix: 'A person adds the values. Never read, print or write the env file.', who: 'person' },
  'env-missing': { means: 'There is no env file where the command looked (the message names it).', fix: 'A person creates it or sets the profile\'s `dotenv`.', who: 'person' },
  'env-not-ignored': { means: 'git would commit the env file or `.secrets/`, which hold secret values.', fix: 'A person adds them to `.gitignore` and removes any committed copy.', who: 'person' },
  'env-shadowed': { means: '`MIRTH_HOST` is set, but the tree or the server that answered belongs to a profile.', fix: 'Pass `--profile <name>` as the message says; if your environment sets `MIRTH_HOST`, tell a person.', mcp: 'Pass `profile` with the profile the message names; if your environment sets `MIRTH_HOST`, tell a person.', who: 'agent' },
  'file-exists': { means: 'An `init-*` command would replace a file or section that exists; nothing was written.', fix: 'A person decides whether to rerun it with `--force`.', who: 'person' },
  'file-outside-workspace': { means: '`init-agents --file` names a folder, or a path outside the workspace.', fix: 'Pass a file name inside the workspace, such as `CLAUDE.md`.', who: 'agent' },
  'flag-conflict': { means: 'These options can\'t be combined, or one needs another (the message says which).', fix: 'Change the options as the message says.', mcp: 'Change the arguments as the message says.', who: 'agent' },
  'git-missing': { means: 'git could not be run.', fix: 'A person installs git or puts it on PATH.', who: 'person' },
  'git-too-old': { means: '`--commit` needs git 2.25 or later.', fix: 'A person upgrades git.', who: 'person' },
  'installation-mismatch': { means: 'The tree belongs to a different Mirth installation than the server that answered.', fix: 'Stop. A person picks the right server, or rebinds the tree with `adopt`.', who: 'person' },
  'log-unavailable': { means: 'The server\'s Server Log or Dashboard Connector Status Monitor extension is missing or disabled.', fix: 'A person enables it in the Administrator\'s Extensions view.', who: 'person' },
  'no-connection': { means: 'No server could be chosen: no matching profile, flags or `MIRTH_*`.', fix: 'A person adds a profile at a terminal (`profile add`).', mcp: 'Pass `profile` with one of the profiles the message lists; if there are none, a person adds one at a terminal (`profile add`).', who: 'person' },
  'no-password': { means: 'The profile has no saved password.', fix: 'A person runs `profile set-password <name>` at a terminal.', who: 'person' },
  'no-terminal': { means: 'The command asks at a terminal, and there is none.', fix: 'A person runs it at a terminal.', who: 'person' },
  'not-a-repo': { means: '`--commit` was given outside a git work tree, or `git status` failed there.', fix: 'A person runs `git init` or drops `--commit`.', who: 'person' },
  'not-a-tree': { means: 'The folder has no `server/configuration.json`.', fix: 'Check the folder. Pull or explode into a new one only when the person tells you to.', mcp: 'Check `dir`. No tool here pulls a new tree; tell a person if one is needed.', who: 'agent' },
  'plan-key-invalid': { means: 'The plan-hash key file (`~/.channelvault/plan-hash.key`) is damaged.', fix: 'A person deletes it; the next plan creates a new one.', who: 'person' },
  'plan-stale': { means: 'The plan changed since it was hashed or confirmed (the tree, the server, a revision or the options); nothing was changed.', fix: 'Plan again with the same arguments, check the new plan is still what the person asked for, and pass its new `planHash`.', mcp: 'Call `push_plan` (or `channel_plan`) again with the same arguments, check the new plan is still what the person asked for, and pass its new `planHash`.', who: 'agent' },
  'profile-ambiguous': { means: 'Several profiles name the tree\'s installation.', fix: 'Pass `--profile` with one of them; ask a person which if unsure.', mcp: 'Pass `profile` with one of them; ask a person which if unsure.', who: 'agent' },
  'profile-changed': { means: 'Another process changed the profile while this one waited at a prompt; nothing was saved.', fix: 'A person runs it again.', who: 'person' },
  'profile-exists': { means: '`profile add` names a profile that exists.', fix: 'A person uses `profile set`, `set-password` or `remove`.', who: 'person' },
  'profile-invalid': { means: 'The profile would be refused (the message lists why).', fix: 'A person fixes the options.', who: 'person' },
  'profile-mismatch': { means: 'The named profile is a different installation than the tree\'s `channelvault.json`.', fix: 'To read, use the profile whose `serverId` matches the tree (`profile list --json`). To write, stop: tell the person the profile they named is not this tree\'s server.', mcp: 'To read, use the profile whose `serverId` matches the tree (`profile_list`). To write, stop: tell the person the profile they named is not this tree\'s server.', who: 'agent' },
  'profile-not-typed': { means: 'A write needs `--profile` typed: one the tree picked is enough only for reading, and `MIRTH_PROFILE` only for a write confirmed at a terminal, not with `--yes`.', fix: 'Pass `--profile` with the profile the person named; ask if they named none.', mcp: 'Pass `profile` with the profile the person named; ask if they named none.', who: 'agent' },
  'profile-unknown': { means: 'No profile has that name.', fix: 'Check the names with `profile list --json`.', mcp: 'Check the names with `profile_list`.', who: 'agent' },
  'profiles-invalid': { means: '`~/.channelvault/profiles.json` is not valid, or a change would make it invalid.', fix: 'A person fixes or removes the file.', who: 'person' },
  'root-missing': { means: 'The folder given to `channelvault mcp` does not exist.', fix: 'A person fixes the MCP client\'s configuration.', who: 'person' },
  'section-markers': { means: 'A file\'s `channelvault:begin` and `channelvault:end` markers are not each there once, begin first, so the section to replace is unclear.', fix: 'Fix the markers by hand, then run the command again.', who: 'agent' },
  'server-mismatch': { means: 'The server answered as a different installation than the profile records.', fix: 'Stop. A person checks with the server\'s administrator.', who: 'person' },
  'tls-pin-mismatch': { means: 'The server\'s certificate is not the pinned one; nothing was sent.', fix: 'Stop. A person confirms the new fingerprint with the administrator and runs `profile repin`.', who: 'person' },
  'tree-dirty': { means: '`--commit` found uncommitted changes under the tree\'s paths; nothing was written.', fix: 'A person commits, stashes or discards them.', who: 'person' },
  'tree-ignored': { means: 'git ignores the tree, or part of it, so `--commit` could not commit it.', fix: 'A person fixes `.gitignore`.', who: 'person' },
  'tree-outside-workspace': { means: 'An `init-*` command\'s tree is not inside `--workspace`.', fix: 'Pass a workspace that contains the tree.', who: 'agent' },
  'weak-password': { means: 'A profile password needs at least 8 characters.', fix: 'A person enters a longer one.', who: 'person' },
} as const satisfies Record<string, Reason>;

export type ReasonCode = keyof typeof REASONS;

/** Codes only the MCP server reports; a tool error otherwise carries the CLI's reason code. */
export const MCP_REASONS = {
  'bad-output': { means: 'The CLI printed something other than one JSON document.', fix: 'Report it as a channelvault bug.', who: 'person' },
  cancelled: { means: 'The client cancelled a read.', fix: 'Call the tool again if you still need it.', who: 'agent' },
  'command-failed': { means: 'The CLI failed without a reason code.', fix: 'Read `message` and `messages`; tell a person if they don\'t say what to do.', who: 'agent' },
  'dir-outside-root': { means: '`dir` resolves outside the folder the server was started in.', fix: 'Pass a `dir` inside the root, or ask a person to start the server higher up.', who: 'agent' },
  'input-invalid': { means: 'The tool\'s arguments don\'t match its schema.', fix: 'Fix the arguments as the message says.', who: 'agent' },
  'internal-error': { means: 'The server failed unexpectedly.', fix: 'Report it as a channelvault bug.', who: 'person' },
  'tree-locked': { means: 'Another channelvault command holds the tree\'s lock.', fix: 'Retry when it finishes.', who: 'agent' },
} as const satisfies Record<string, Reason>;

export type ToolErrorCode = ReasonCode | keyof typeof MCP_REASONS;

export function mcpFix(code: ToolErrorCode): string {
  const reason: Reason = isReasonCode(code) ? REASONS[code] : MCP_REASONS[code];
  return reason.mcp ?? reason.fix;
}

export function isReasonCode(code: string): code is ReasonCode {
  return Object.hasOwn(REASONS, code);
}

const cell = (text: string): string => text.replaceAll('|', '\\|');

export function reasonTable(reasons: Record<string, Reason>): string {
  const rows = Object.entries(reasons)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, r]) => `| \`${code}\` | ${cell(r.means)} | ${cell(r.mcp ? `${r.fix} MCP: ${r.mcp}` : r.fix)} | ${r.who} |`);
  return ['| Code | Means | What to do | Who |', '| --- | --- | --- | --- |', ...rows].join('\n');
}
