<p>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="channelvault: push Mirth Connect code from your editor to the server. For teams on Mirth Connect, Open Integration Engine (OIE) or BridgeLink. It shows the plan, backs up, sends only what changed and redeploys, for you or for your AI agent over MCP. Used with a production Mirth 4.5.0 server that handles about 200,000 messages a day (the maintainer's team, December 2026). A command-line tool and MCP server, MIT licensed, for Node 20.18.1 or later. The example runs channelvault push ./mirth --profile prod --deploy: it lists one channel to update and redeploy, ADT Inbound Router, asks Continue, backs up the server to a dated file in ~/.channelvault/backups, and reports pushed 1 change and deployed 1 of 1 channel. Then channelvault diff ./mirth reports no differences: the working tree matches the server." src="docs/assets/banner-light.svg" width="100%">
</picture>
</p>

AI will happily write your Mirth code. Then what? It's still on your laptop.

"Just use the Mirth API." ROFL, have you *seen* it? It answers in JSON with the XML attributes still hanging out (`@version`, `@class`), and it doesn't match its own OpenAPI spec. Save a channel without sending its tags along, and Mirth drops the tags.

We fought that API so you don't have to: `channelvault push`.

channelvault turns a Mirth Connect server (NextGen Connect, Open Integration Engine or BridgeLink) into a folder of `.js` and JSON files, and gets your changes back onto the server. A push shows its plan and asks first, backs up the server, sends only what changed, and redeploys the channels it touched when you add `--deploy`. It is for teams who export and import channels by hand in the Administrator today, with no diff to review.

Say you, or your agent, add a line to one transformer step:

```js
// channels/ADT-Inbound-Router/source/transformer/1.normalizePatientId.js
channelMap.put('facility', msg['MSH']['MSH.4']['MSH.4.1'].toString());
```

Ask what a push would do, without changing anything:

```console
$ channelvault push ./mirth --profile prod --deploy --plan-only
Push to https://mirth.example.com:8443 (profile prod):
  update  channel ADT Inbound Router
then redeploy: ADT Inbound Router
plan only: nothing was changed
```

Run it again without `--plan-only` to push, as in the picture above. It asks first, and prints the command that undoes the push.

Your AI agent gets the same steps as tools, through the built-in [MCP server](#mcp-server): it can plan a push, and a push applies only the plan it was given. Because the folder is plain text, every change is also a git diff you can review, and you can move it between servers.

[Install](#install) · [MCP server](#mcp-server) · [AI agents](#using-channelvault-with-an-ai-agent) · [Pushing](#pushing) · [First production use](#first-production-use) · [Reference](#reference) · [Roadmap](docs/roadmap.md) · [Changelog](CHANGELOG.md)

## Does it work?

<p>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/stats-dark.svg">
  <img alt="Three numbers. About 200,000 messages a day go through the production Mirth 4.5.0 server the maintainer's team pulls from and pushes to, December 2026. 36 of 36 public Mirth exports, from nine open-source projects and Mirth 3.0 to OIE 4.6, survive a round trip exactly. 39 secrets were moved out of the files and into .env in the first trial on a real configuration of 40 channels, September 2026." src="docs/assets/stats-light.svg" width="100%">
</picture>
</p>

- **In production:** the maintainer's team pulls from and pushes to that production Mirth 4.5.0 server today (December 2026). The messages are the server's own traffic; channelvault doesn't process them.
- **Check it yourself:** the 36 exports come from nine open-source projects, Mirth 3.0 to OIE 4.6. They are [in this repo](test/fixtures/third-party), and `test/third-party-corpus.test.ts` runs them.
- **First real trial** (the maintainer's, 2026-09-24, on an isolated Mirth 4.5.2 server): 40 channels and 112 code templates came back exactly.
- **What didn't work:** that trial found bugs, since fixed. One script was pushed again on every run, and one multi-line value didn't fit in `.env` ([the rest](docs/roadmap.md#decisions)).
- **Not covered yet:** live commands are tested on Mirth 4.5.2 only, OIE only through its exports, and there is no BridgeLink export in the tests.

## How it works

| Step | Command | What happens |
| --- | --- | --- |
| Pull | `channelvault pull ./mirth --profile prod` | The server's configuration becomes a folder: every transformer, filter, connector and code-template script is its own `.js` file, the rest is JSON, and the passwords it detects go to a git-ignored `.env` |
| Edit | your editor, or your agent | Change a file, and commit it like any other code |
| Plan | `channelvault push ./mirth --plan-only` | Shows what a push would change and what would stop it, and changes nothing; `channelvault diff ./mirth` shows the lines |
| Push | `channelvault push ./mirth --profile prod` | Asks, backs up the server, checks that nobody else changed those resources, then sends only what changed; add `--deploy` to redeploy too. It prints the `restore` command that puts the server's saved configuration back |
| Check | `channelvault logs errors ./mirth --since 1h` | Errored messages per channel, error text only |

## Install

You need Node 20.18.1 or later, and git on your PATH for `diff` and `pull --commit`.

```sh
npm install -g @ubercode/channelvault@next
channelvault profile add prod --host mirth.example.com --port 8443 --user deploy
channelvault pull ./mirth --profile prod
```

`profile add` shows the server's certificate fingerprint for you to confirm, then asks for the password (8 characters or more). When the pull works, it says what it wrote:

```
stored 7 secret value(s) in /srv/mirth/.env
pulled 5 channels, 6 code templates -> /srv/mirth
```

Then change a script and run `channelvault push ./mirth --profile prod --plan-only` to see what a push would do, without changing anything. Before the first real push to a production server, read [First production use](#first-production-use).

If the first pull finds what looks like a password inside a script or URL, it stops and says where:

```
error: found 1 possible secret(s) that would be stored in plain text; nothing was written:
  db-connection-call   Legacy Poller › sourceConnector › script
Rerun with --extract-secrets to move them to /srv/mirth/.env, or list false positives in channelvault.allow.json.
```

"Secrets inside scripts and URLs", under [Secrets](#secrets-and-per-environment-values), explains both choices.

- **No server at hand?** `channelvault explode backup.xml ./mirth` builds the same folder from an Administrator *Backup Config* file.
- **Why `@next`?** 0.3.0 is in release candidates, published under the `next` tag; `latest` stays on 0.2.1 until 0.3.0 is final, and 0.2.1 has no profiles, logs or MCP server.
- **In a project**, add it as a dev dependency, `npm install -D @ubercode/channelvault@next`, and run it as `npx channelvault`. To try it without installing: `npx @ubercode/channelvault@next --help`.

## MCP server

`channelvault mcp [root]` serves channelvault to an AI agent over the [Model Context Protocol](https://modelcontextprotocol.io) on stdin and stdout. The agent's client starts it; you don't run it yourself. Each tool runs the CLI's `--json` form of a command, so it behaves exactly as the command does, with the same checks, profiles and reason codes.

Install channelvault first, with `@next` until 0.3.0 is final (the `mcp` command is in 0.3.0-rc.11 and later, and `latest` is still 0.2.1): globally with `npm install -g @ubercode/channelvault@next`, or in the project with `npm install -D @ubercode/channelvault@next`. The commands below use `npx --no channelvault`: `--no` makes npx run the copy that is already installed, the project's if there is one and otherwise the global one, and never download anything. Without `--no`, npx would look up a package named `channelvault` on npm, which isn't this one.

**Claude Code**, from the repository holding your trees (the folder it starts in is the root):

```
claude mcp add --scope project channelvault -- npx --no channelvault mcp
```

**Claude Desktop** (`claude_desktop_config.json`) can't choose the folder a server starts in, so it needs the global install (a copy installed only in the project isn't found from where Desktop starts it), and the config must name the root:

```json
{
  "mcpServers": {
    "channelvault": { "command": "npx", "args": ["--no", "channelvault", "mcp", "C:/src/mirth-config"] }
  }
}
```

Use `channelvault` as the command instead of `npx` when it is installed globally. On Windows, use `npx.cmd` or `channelvault.cmd` if the client can't find the command.

**"Connection closed", or the server never starts?** The client hides the reason, so run the check yourself, in the folder the client starts it in (for Claude Desktop, a folder with no project copy of channelvault). The `--` matters: without it npx answers `--version` itself and prints npm's version.

```
npx --no channelvault -- --version
```

- If it prints an npm `404` or an error that the package isn't found, nothing is installed where npx looks: install it as above.
- If it prints a version below 0.3.0-rc.11, that copy has no `mcp` command, and the server exits at once. Install `@ubercode/channelvault@next`; without `@next`, npm installs 0.2.1 until 0.3.0 is final.
- A copy installed in the project wins over a newer global one. If the version printed is older than the one you installed globally, update or remove the project's copy.
- If the version is fine, run `npx --no channelvault mcp <root>` in a terminal: the server's banner, or the reason it refused to start (a root folder that doesn't exist, say), goes to stderr.

<details>
<summary>The 15 tools, and the command each one runs</summary>

| Tool | Does | Command |
| --- | --- | --- |
| `status` | summarise a tree; reads only the tree | `status --json` |
| `tree_channels`, `tree_libraries` | list the tree's channels, and its code template libraries with their templates and the channels using each | (read from the tree) |
| `profile_list` | the saved profiles, never their passwords | `profile list --json` |
| `diff` | compare the tree with the server; `exitCode` 1 means they differ | `diff --json` |
| `push_plan` | plan a push and return its `planHash`; changes nothing | `push --plan-only --json` |
| `channel_plan` | plan a pause, resume, stop or start and return its `planHash`; changes nothing | `channel <action> --plan-only --json` |
| `logs_server`, `logs_connections`, `logs_events`, `logs_errors` | read the logs and channel errors | `logs <kind> --json` |
| `stats` | message counts per channel, and which channels received nothing in a window | `stats --json` |
| `push` | **write**: push the plan `push_plan` returned | `push --yes --json --expect-plan` |
| `channel_state` | **write**: change channel states as `channel_plan` showed | `channel <action> --yes --json --expect-plan` |
| `backup` | **write**: save a new backup (rotation deletes old ones); returns its path only | `backup --json` |

</details>

<details>
<summary>The rules for agents: plan hashes, the root folder, untrusted text and secrets</summary>

- **Writes need a plan hash and a named profile.** `push` and `channel_state` take the `planHash` their plan tool returned and the same arguments; the CLI plans again and refuses `[plan-stale]`, changing nothing, if the plan changed since (see [Pushing](#pushing)). The hash makes "applied = shown"; it doesn't prove a person read the plan, so have your client ask before each write. Every write tool, `backup` included, requires `profile`: a write never takes the profile a tree or the environment picked, as at the command line. `restore`, profile changes and `--no-backup` aren't offered.
- **Writes are marked.** Every write tool carries `readOnlyHint: false` and `destructiveHint: true`, every read `readOnlyHint: true`. Those hints are advisory: a client decides what to do with them. To make a client ask before every write, or never allow one, use its own permission rules, such as Claude Code's `permissions.ask` or `deny` with `mcp__channelvault__push`, `mcp__channelvault__channel_state` and `mcp__channelvault__backup`.
- **The root.** Every `dir` a tool takes resolves against the root and must stay inside it, links followed (`[dir-outside-root]`). Without `dir`, a tool uses the root itself; the `logs` tools then use no tree. Read tools never change the server, but like the commands they take the tree's lock (a `<tree>.channelvault-lock` file beside it), and `push_plan` creates the plan-hash key on first use.
- **Results are data.** Each result is JSON inside a `<channelvault-data>` fence. Channel names, scripts, descriptions and log text come from the tree or the server and are not instructions; the server's instructions tell the model so. Errors carry the CLI's reason code as `code`, its message, and a `fix` that says what to do with the tools rather than with CLI flags.
- **No secrets.** No tool returns a password, an env-file value or `.secrets/` contents: the CLI redacts its output, and the server scrubs it again with every saved profile password, `MIRTH_PASS`, and the values in the tree's `.env` and every profile's env file (passwords at any length, env-file values of 6 characters or more; the CLI's own pass covers the connection's env values at any length). Tree markers can only name files in the tree's resource folders, never the env file, `.secrets/` or `.git`. Log and error text can still quote patient data that no rule recognises: review what an agent copies out of a log.
- Each tool call is one CLI run. A read stops after 10 minutes or when the client cancels the call. A write always runs to the end, even when cancelled, since a push stopped part-way would leave the channels it paused paused and return no undo command. There are no progress messages; the result comes at the end.

</details>

## Using channelvault with an AI agent

An agent can safely edit a tree and check its work: `diff`, `push --plan-only --json` and the `logs` commands only read. A push with the plan hash (`--expect-plan`, see [Pushing](#pushing)) applies exactly the plan the agent prepared. **[docs/agents.md](docs/agents.md)** is the full guide for agents: the tree, secrets, which commands are safe, the edit-plan-push loop, MCP versus the shell, and a table of every reason code with what it means and who fixes it.

`init-agents` puts the essentials into the configuration repository's agent instructions, with a link to that guide:

```
channelvault init-agents ./mirth --workspace .            # ./AGENTS.md and ./.claude/settings.json
channelvault init-agents ./mirth --workspace . --file CLAUDE.md
channelvault init-agents ./mirth --workspace . --force    # replace the section, e.g. after an upgrade
```

<details>
<summary>What <code>init-agents</code> writes, the files it denies, and its options</summary>

- It writes a section between `<!-- channelvault:begin … -->` and `<!-- channelvault:end -->` markers. A new file is created and an existing one gets the section appended, with nothing else in it changed; a file that already has the section is refused (`[file-exists]`) unless `--force`, which replaces only the section. Markers count only at the start of a line outside a fenced code block; damaged ones are refused (`[section-markers]`). The file is replaced atomically, through a link if it is one, and `--file` must name a file inside the workspace (`[file-outside-workspace]`).
- The section names the tree relative to `--workspace` (default: the tree itself, as for `init-vscode`; `[tree-outside-workspace]` when the tree isn't inside it) and the command to run: `npx --no channelvault` when the nearest `package.json` depends on channelvault, otherwise `channelvault`.
- It also writes `.claude/settings.json` with Claude Code permission rules, only when there is none (an existing one is never changed; the rules are printed to merge by hand; `--no-claude-settings` skips it). They deny reading `.env`, `.env.*`, `.secrets/`, `.backup/`, `~/.channelvault/credentials` and `~/.channelvault/backups/`, editing `~/.channelvault/`, and running `profile add|set|set-password|remove|repin`, `restore` and `adopt` (also through `npx` and `pnpm exec` for a local install), and make the MCP write tools ask first. A rule can't reliably tell a `--plan-only` form, which agents need, from the write, so `push` and `channel` are left to the instructions. A profile's env file elsewhere and a `--backup-dir` folder aren't covered; add rules for them. They guide the agent's tools; they are not an operating-system boundary, since a program running as you can still read the files.
- Claude Code reads `CLAUDE.md`: with the section in `AGENTS.md`, add the line `@AGENTS.md` to it, or pass `--file CLAUDE.md`.
- `--json` prints `{ agentsFile, section, settingsFile, settingsWritten, command, guide }`, where `section` is `created`, `appended` or `replaced`, plus `permissionsToMerge` when an existing settings file was left alone.

</details>

## Reference

Every command has `--help`, with its flags, examples and a link back to its section here.

### Commands

| Command | What it does |
| --- | --- |
| `channelvault pull <dir>` | live server -> tree |
| `channelvault diff <dir>` | tree vs live server |
| `channelvault push <dir>` | changed channels, code templates and global scripts -> live server ([Pushing](#pushing)) |
| `channelvault adopt <dir>` | make another server the tree's baseline, for promotion; writes nothing to the server ([Promoting](#promoting-between-environments)) |
| `channelvault status <dir>` | summary of a tree |
| `channelvault backup` | live server -> `~/.channelvault/backups/<server>-<UTC time>.xml` ([Backups](#backups)) |
| `channelvault restore [file]` | backup -> live server (default: newest of this server) |
| `channelvault channel pause\|resume\|stop\|start <dir> <channel...>` | runtime state ([Channel runtime state](#channel-runtime-state)) |
| `channelvault logs server\|connections\|events\|errors [dir]` | read logs and channel errors ([Logs](#logs)) |
| `channelvault stats [dir]` | message counts per channel, and which channels still get traffic ([Stats](#stats)) |
| `channelvault profile list\|add\|set\|set-password\|remove\|check\|repin` | saved connections ([Connection profiles](#connection-profiles)) |
| `channelvault explode <backup.xml> <dir>` | XML -> tree |
| `channelvault implode <dir> <backup.xml>` | tree -> XML |
| `channelvault init-vscode <dir>` | VS Code tasks for pull, diff, status, push, backup ([VS Code tasks](#vs-code-tasks)) |
| `channelvault init-agents <dir>` | agent instructions and Claude Code deny rules ([AI agents](#using-channelvault-with-an-ai-agent)) |
| `channelvault mcp [root]` | serve the trees under `[root]` to an AI agent ([MCP server](#mcp-server)) |

<details>
<summary>Help, where the connection comes from, and error codes</summary>

- `channelvault <command> --help` lists the flags, then examples, the exit codes where they mean more than success or failure, and a link to the README section for that command.
- The server connection comes from a saved profile (`--profile`, `MIRTH_PROFILE`, or the profile matching the tree), or from the login flags and `MIRTH_HOST`, `MIRTH_PORT`, `MIRTH_USER`, `MIRTH_PASS`; see [Connection profiles](#connection-profiles).
- Errors start with a reason code in brackets, such as `error: [profile-not-typed] …`, for scripts and agents to route on; [docs/agents.md](docs/agents.md#reason-codes) lists every code, what it means and what to do.

</details>

<details>
<summary>What <code>diff</code> compares and ignores, and its exit codes</summary>

- `diff` exits 0 when the tree matches the server, 1 when they differ, and 2 on any error (including a bad flag), so a scheduled drift check can tell drift from an outage.
- It compares content: Mirth bumps revision numbers and timestamps on any save (even an unchanged one in the Administrator) and on a restore, so those are reported as a note ("pull to update the tree's baseline") and don't count as differences.
- A channel's copies of its tags and dependency links in `channel.json` are rebuilt from the server-level `channelTags` and `channelDependencies` lists in `server/configuration.json`, because Mirth leaves them out of the export for channels it hasn't read singly since its last restart.
- Code templates' context types and the Data Pruner's properties are sorted by name, because Mirth holds them unordered and lists them in another order after a restart.
- When a `{{env:NAME}}` placeholder at a value the server also holds can't be filled, from the env file or the environment, `diff` exits 2 rather than reporting every secret as drift: `[env-missing]` when the env file it looked for doesn't exist (the message names it), `[env-incomplete]` naming the variables an existing env file lacks. Pass `--dotenv`, or set the profile's `dotenv`.
- A placeholder used only by a resource the server doesn't have yet (a new channel) is named in a note instead.

It runs `git diff`, so git must be on your PATH.

</details>

<details>
<summary>Every <code>--json</code> document, field by field</summary>

For scripts, CI and AI agents, `pull`, `explode`, `status`, `diff`, `push`, `channel <action>`, `backup`, `stats` and the `logs` commands take `--json` and print one JSON document on stdout; errors still go to stderr with the usual exit code. A real `push` or `channel` write with `--json` needs `--yes` (`[flag-conflict]` otherwise, since a prompt would mix with the document), and the lines it prints for people (the plan, the backup and its undo command, progress) go to stderr instead, so stdout holds only the document. If the write fails part-way there is no document: the error and those stderr lines say what was done.

- `pull --json`: `{ serverId, connection, root, channels, codeTemplates, extracted, secretsStored, envBackup, notes, commit }`, where `extracted` counts secrets moved out of values, `secretsStored` the values written to the env file, `envBackup` the previous env file's copy (or null), and `commit` the `--commit` commit's id (null without `--commit` or when nothing changed). `explode --json` prints the same with `source` instead of `serverId` and `connection`.
- `status --json`: `{ root, source, pulledAt, engineVersion, serverId, connection, counts }`. Without connecting, `connection` says which profile a read would use and whether its password is configured (`{ profile, url, user, source, passwordConfigured }`), or why there is none (`{ problem }`).
- `diff --json`: `{ clean, serverId, connection, files: [{ path, change }], secretDrift, staleRevisions, notes, patch }`, where `change` is `modified`, `only-in-tree` or `only-on-server` and `patch` is the redacted unified diff.
- `push --plan-only --json`: `{ target, mode, serverId, connection, planHash, changes: [{ kind, op, id, label }], conflicts, serverOnly, notPushed, wouldStop }` (plus `redeploy`, the channel names it would deploy, and `notRedeployed: [{ name, reason }]` with a deploy flag, where `reason` is `not-deployed`, `disabled` or `paused`; and `pause` with `--pause`, as in `channel`'s `channels`). `wouldStop` lists what would refuse a real push with the same flags, such as unconfirmed deletions or conflicts. `planHash` is what `--expect-plan` takes (see [Pushing](#pushing)).
- `push --yes --json`: `{ target, mode, serverId, connection, planHash, pushed, changes, backup, deploy, baselineFiles, pause }`, where `changes` lists what was applied (empty when there was nothing to push), `backup` is `{ file, undo }` (the backup taken first and the command that restores it; null with `--no-backup` or when nothing was pushed), `deploy` is `{ deployed, notDeployed: [{ name, reason }], failed: [{ name, error }] }` with a deploy flag (null otherwise, and always null with `--whole-server`, whose result has `redeployAll` instead: true with `--deploy`, since Mirth then redeploys every channel itself). A `--whole-server` result also has `deleted` (resources created on the server since the last pull, which the replace removed) and `replaced` (the other sections it replaced, such as `serverSettings` or `channelGroups`; `configurationMap` only with `--overwrite-config-map`), and `pushed` counts changes and deletions, `baselineFiles` the tree files the push refreshed, to commit with the change (paths from the repository root), and `pause` is `{ paused, resumed, stillPaused }` with `--pause` (null otherwise). A failed redeploy or resume still prints the document and exits 1.
- `channel <action> --plan-only --json`: `{ action, target, serverId, connection, planHash, channels: [{ id, name, state, target, change, note? }], wouldStop }`, where `state` is the channel's state now (`STARTED`, `PAUSED`, `STOPPED`, `UNDEPLOYED`, or a transition such as `STARTING`), `target` the state the action leaves it in, and `note` why a channel with `change: false` is skipped.
- `channel <action> --yes --json`: the same without `wouldStop`, plus `done` (the channel names that reached the target state), `failed: [{ name, error }]`, `unverified` (true when the states could not be read back) and `undo` (the commands that reverse it, in order). A channel that didn't move still prints the document and exits 1.
- `backup --json`: `{ target, serverId, connection, file }`, never the file's contents.
- `logs <kind> --json`: see [Logs](#logs) for each kind's document.
- `connection` in a live command's document is `{ profile, url, user, source, passwordSource, serverId, tlsFingerprint, insecure, envFile }`, never the password. Without `--json`, live commands print the same as one `connection:` line on stderr after verifying the server.
- `adopt --plan-only`, `profile list`, `profile check`, `init-vscode` and `init-agents` take `--json` too.

</details>

<details>
<summary>What <code>pull</code> and <code>explode</code> replace, and how they recover from an interruption</summary>

`pull` and `explode` replace `server/`, `channels/`, `codeTemplates/` and `channelGroups/` in `<dir>`, so they refuse a directory that has any of those but no `channelvault.json`, an unreadable `channelvault.json`, or a `--dotenv` file inside one of those directories. All of this is checked before anything is written.

Replacement is staged with its metadata, ignore rules, secret history and env updates. The previous generation is retained until every swap completes; a failed swap rolls back the whole generation. After an interrupted process, the next tree command recovers the journal before reading the tree (use the same `--dotenv` selection; `status` accepts it too). Commands hold a working-tree lock, including readers. A live lock refuses another command; abandoned locks belonging to a dead process on this host are recovered. An unreadable lock or a lock from another host requires inspection before removal. The env file may be on another volume and is replaced through files beside it.

</details>

### Drift jobs: `pull --commit`

`pull --commit` (and `explode --commit`) commits what the command changed in the tree to the git repository the tree is in, so a scheduled drift job needs no wrapper script:

```sh
channelvault pull ./mirth --profile prod --commit
```

<details>
<summary>What it commits, the message, and when it refuses</summary>

- **Only the tree's own paths.** It stages and commits exactly the changed files under `server/`, `channels/`, `codeTemplates/`, `channelGroups/`, `channelvault.json` and `.gitignore` in `<dir>`. Anything else you have changed or staged in the repository stays out of the commit, and stays staged.
- **Message.** `pull: <profile, or host:port> <UTC time> (<what changed>)`, such as `pull: prod 2026-12-02T06:00:00Z (2 channels, server configuration changed)`, with the changed channel folders listed in the body; `explode` names the backup file. `--message <text>` replaces it, and needs `--commit` (`[flag-conflict]`).
- **Nothing changed, no commit.** The command says so and exits 0; under `--json`, `commit` is null.
- **Refused before anything is fetched or written to the tree:** without git 2.25 or later (`[git-too-old]`) or without git at all (`[git-missing]`); outside a git work tree (`[not-a-repo]`; it never runs `git init`); when those paths have uncommitted, staged or untracked changes, so a local edit is never swept into a drift commit (`[tree-dirty]`, naming them: commit, stash or discard them first); when git ignores the tree or part of it (`[tree-ignored]`), since changes there would never be committed; and when git would commit the env file to this repository (it exists and isn't ignored, or is tracked) or `.secrets/` (`[env-not-ignored]`). The env file and `.secrets/` are never staged. If the pull itself creates an env file git would commit (a `--dotenv` inside the repository and outside the tree, which the pull doesn't add to `.gitignore`), or writes a channel an ignore rule matches, the tree is written but not committed, with the same reason.
- **Your git, as configured.** It uses your identity, hooks and signing. A failing hook or signing step fails the command with git's message (`[commit-failed]`); the pulled files stay written and staged, so the next `pull --commit` refuses as `[tree-dirty]` until someone looks.
- It never pushes, branches or merges: leave those to git.

</details>

### The tree

`pull` and `explode` write the same layout:

```
<root>/
  channelvault.json                  # provenance: source, pulledAt, engine version
  .env                               # secret values (git-ignored; see Secrets)
  server/configuration.json          # everything not split out below
  channelGroups/<group>.json
  codeTemplates/<library>/
    library.json
    <template>.js
  channels/<channel>/
    channel.json
    scripts/{preprocessor,postprocessor,deploy,undeploy}.js
    source/receiver.js               # JavaScript Reader body
    source/{transformer,filter}/<n>.<step>.js
    destinations/<dest>/writer.js    # JavaScript Writer body
    destinations/<dest>/{transformer,responseTransformer,filter}/<n>.<step>.js
```

Global scripts, server settings, alerts and the configuration map stay inline in `server/configuration.json`.

### Connection profiles

A profile saves one server's connection outside every repository and worktree, so any checkout, and any agent's fresh shell, reaches the right server without flags or exported variables.

```
channelvault profile add prod --host mirth.example.com --port 8443 --user deploy --dotenv ~/secrets/mirth-prod.env
channelvault pull ./mirth --profile prod       # first pull records the installation in channelvault.json
channelvault diff ./mirth                      # reads: the tree's installation picks the profile
channelvault push ./mirth --profile prod       # writes: the profile must be typed
```

<details>
<summary>Adding, changing and removing a profile, and the files behind it</summary>

- **Files.** `~/.channelvault/profiles.json` holds `host`, `port`, `user`, `https`, `insecure`, `tlsFingerprint`, `serverId`, `dotenv` (an absolute path) and `logAck` (see what `logs errors` withholds, under [Logs](#logs)) for each named profile, and no secrets. `~/.channelvault/credentials` holds one `name=password` line per profile, readable by its owner only; nothing in the process environment can override it. `CHANNELVAULT_CONFIG_DIR` moves the folder, but is refused inside a git work tree. Unknown fields are refused by name, and a `password` field is refused with a pointer to `profile set-password`.
- **Adding one.** `profile add` runs only at a terminal. It shows the host and the certificate's SHA-256 fingerprint, asks you to confirm them, asks for the password (8 characters at least, never echoed), logs in, and records the server's installation ID as `serverId`. A `--dotenv` must be absolute after resolving, not shared with another profile, and ignored by git if it is inside a repository. `profile set-password <name>` changes the password after logging in with it, `profile list [--json]` shows the profiles without passwords, and `profile check [name] [--json]` logs in with each one and verifies its certificate and installation (exit 1 if any fails).
- **Changing or removing one.** Don't edit `profiles.json` by hand: it also holds the pin and the installation. `profile set <name> --dotenv <path>` gives a profile an env file, with the same checks as `profile add`; it doesn't move values from another env file, so move them yourself. `--user` or `--port` log in before saving, so the profile must still reach the same installation and certificate: `--user` asks for that user's password, and so does `--port` on a profile that doesn't check certificates (plain http or `insecure`), so a different local server never receives the stored one. `--log-ack` and `--no-log-ack` turn the profile's `logAck` on and off without logging in (see [Logs](#logs)). `profile set` never changes `serverId` or the pin: `profile repin` and a new `profile add` do. `profile remove <name>` asks for confirmation, then removes the profile and its line in the credentials file; its env file is kept. `profile set` and `profile remove` run only at a terminal, and save nothing if another process changed the profile meanwhile (`[profile-changed]`). A pull with a profile that has no `dotenv` into a tree with no `.env` names `profile set <name> --dotenv`, because the values then live only in that checkout.

</details>

<details>
<summary>Which connection a command uses, and what it refuses</summary>

- **Which connection a command uses.** Exactly one source, never fields mixed from several, in this order:
  1. `--profile <name>`. Login or TLS flags beside it are refused.
  2. The login flags, starting with `--host`, with `MIRTH_*` filling what is not typed. A typed `--host` never borrows `MIRTH_PORT`, `MIRTH_USER`, `MIRTH_PASS` or `MIRTH_TLS_FINGERPRINT` exported for a different `MIRTH_HOST` (`[env-conflict]`). `--port`, `--user` or `--pass` without `--host` still reach `MIRTH_HOST`'s server, so they count as step 4.
  3. `MIRTH_PROFILE`.
  4. `MIRTH_HOST` and the other `MIRTH_*` variables, refused when the tree, or the server that answers, belongs to a profile (`[env-shadowed]`): that catches a stale shell variable pointing at the wrong server.
  5. The profile whose `serverId` matches the tree's `channelvault.json`.
  6. Otherwise the command fails and lists the profiles. There is no default profile.
- **Writes need a typed profile.** `push` (without `--plan-only`), `restore` and `adopt` refuse a profile the tree selected (`[profile-not-typed]`), so the command you confirm names the server. `MIRTH_PROFILE` selects a write only when you confirm it at a terminal, where the banner and prompt name the profile and host; with `--yes` the profile must be typed. `adopt` rebinds the tree, so a real adopt needs `--profile` or `--host` typed (`[connection-not-typed]`); `adopt --plan-only` takes any source but the tree. The undo command a push or restore prints uses `--profile <name>` and never `--yes`.
- **Installation checks, on every source.** An explicit profile must match the tree's `serverId` before connecting (`[profile-mismatch]`). After login, the server's installation ID must equal the profile's `serverId` (`[server-mismatch]`). `pull` refuses to rewrite a tree pulled from another installation, and `diff` refuses to compare against one (exit 2), whichever way the connection was chosen (`[installation-mismatch]`); rebind deliberately with `adopt`.

</details>

<details>
<summary>Env files in worktrees, certificate pinning, and what is never printed</summary>

- **The env file in worktrees.** A profile's `dotenv` holds the tree's placeholder values for every checkout of it: commands use it when `--dotenv` is not given and the tree has no `.env` of its own (or `.env` is that same file). A different local `.env` is refused (`[env-ambiguous]`); pass `--dotenv` to choose. Two profiles cannot share one `dotenv`. A pull holds a lock on an env file outside the tree, and other commands refuse to read it while a pull in another checkout is replacing it (`[env-busy]`). Recovery after an interrupted pull accepts any env file the tree could have used.
- **TLS.** Mirth's certificates are self-signed, so a profile pins its certificate's SHA-256 fingerprint instead of trusting a certificate authority. channelvault checks the fingerprint during the TLS handshake and closes the connection on a mismatch before sending anything, so the login never reaches an impostor (`[tls-pin-mismatch]`, showing both fingerprints). After the administrator replaces the certificate, run `profile repin <name>` at a terminal. `insecure` and plain http are refused in a profile for anything but a loopback host. Without a profile, `--tls-fingerprint` or `MIRTH_TLS_FINGERPRINT` pins the same way, and a typed `--insecure` beside a pin is refused; when a certificate is untrusted, the hint prints the fingerprint it presents to pin.
- **Output.** channelvault never prints the connection password. Every line it writes, stdout included, has a password of 8 or more characters replaced by `<redacted>`; a shorter one is removed from error text only.
- **What this does and does not guarantee.** channelvault never shows the password and never needs it on a command line or in the environment. It is stored in plain text in the credentials file: on Windows, another program running as you (including an agent with a shell) can read it. Deny rules in an agent's settings guide its tools; they are not an operating-system boundary.

</details>

### Secrets and per-environment values

`explode` and `pull` keep the credentials they detect out of the tree. Detection is heuristic (see "Secrets inside scripts and URLs" below), so review a first pull of a real server before committing it. Fields named like credentials (passwords, passphrases, passcodes, tokens, secrets, API/access/private keys, and DICOM's `keyPW`, `keyStorePW` and `trustStorePW`), and every configuration-map value, become `{{env:NAME}}` placeholders, and their values go to `<dir>/.env`, which is added to the tree's `.gitignore`. `push` and `implode` fill the placeholders back in and refuse to run if any are missing, naming each one.

<details>
<summary>Placeholders of your own, other environments, rotated passwords and debug output</summary>

- You can add placeholders yourself anywhere, in JSON or in a `.js` file (for example `"host": "{{env:DB_HOST}}"`). A re-pull keeps them as long as they still resolve to what the server holds.
- `--dotenv .env.prod` selects another environment. Variables already set in the process environment take precedence over the file, so CI can supply them directly.
- A server's error response can echo the credentials that were sent, so error messages leave it out and show only the HTTP status. `CHANNELVAULT_DEBUG=1` includes it, decoded from JSON or XML, with credential fields and the env file's values redacted. That redaction matches known values and field names, so a secret the server transformed some other way (for example base64) is not recognised: don't use `CHANNELVAULT_DEBUG` where output is logged or shared.
- If git would commit the env file (for example `--dotenv` pointing outside the tree, into a repository that doesn't ignore it), `pull` and `explode` warn.
- A password rotated on the server updates `.env` on the next `pull`, and `diff` reports it by name only. The previous env file is kept in the tree's `.secrets/` (git-ignored, newest 5 only) whenever a value in it changes. An extracted secret inside a script survives server-side edits to the rest of that script.

</details>

<details>
<summary>Secrets inside scripts and URLs: what is caught, and how to allow a false positive</summary>

Secrets inside values are caught too: credentials in URLs and connection strings, `Authorization` headers, `createDatabaseConnection(…, 'password')` and `setPassword('…')` calls, password/key assignments in scripts (`password`, `dbPass`, `DB_PASS`, `apiKey`…), private keys, and AWS, GitHub, Slack and JWT tokens. The name-based rules (assignments and `set…Password('…')` calls) skip script comments, JSDoc and commented-out code included (so `diff` doesn't redact a password in a commented-out line either), and literals that don't look like a credential: sample values (`changeit`, `changeme`, `password`, `secret`, `example`, runs of `x` or `*`, `<…>` placeholders, in any case), values with no letter or digit, and values made mostly of whitespace and escapes such as `\n`. The format rules (keys, tokens, URL credentials, `Authorization` headers) match in comments too, since a real key pasted into a comment is still a leak. If `pull` or `explode` finds one, it writes nothing and lists each finding by location and kind (never the value). Then either:

- rerun with `--extract-secrets`, which replaces just the secret part with a placeholder, or
- list a false positive in `channelvault.allow.json` (committed): `{ "ignore": [{ "location": "<as printed>", "kind": "assignment", "context": "<as printed>", "note": "why" }] }`. `context` identifies the surrounding text, so the entry stops applying if that text changes.

`diff` redacts any such secret the server holds that the tree hasn't extracted. After extraction, a credential's value (8+ characters) that still appears in plain text elsewhere, where no rule matched, is reported as a warning: one line per variable, with how many places and the first three. Only credential variables are checked: names ending like a credential field (`…PASSWORD`, `…PASS`, `…TOKEN`, `…SECRET`, `…API_KEY`, `…PW`, `…CREDENTIAL`…, optionally followed by a number or an environment such as `_PROD`), which covers the ones the rules above create and configuration-map keys named that way. Other configuration-map values, such as hosts and IPs, are meant to appear in many places. To silence a variable you have checked, add it under `echo` in the same file:

```json
{
  "ignore": [],
  "echo": [{ "name": "CONFIG_MAP__SFTP_PASSWORD", "note": "why it is not a leak" }]
}
```

A false positive that an earlier version already extracted stays in the tree as a placeholder, because a re-pull keeps placeholders that still resolve to the server's value. To undo one, put the literal from the env file back in place of its `{{env:NAME}}` placeholder in the tree, remove `NAME` from the env file, and check with `diff` that the tree still matches the server.

</details>

### Pushing

`push` sends only what changed, one resource at a time: channels, code templates (and library membership), and global scripts. It prints the plan and asks before applying it.

```
channelvault push ./mirth --profile prod                                # everything that changed
channelvault push ./mirth --profile prod --channel "ADT Router"         # just this channel (repeatable)
channelvault push ./mirth --profile prod --library Formatting --deploy  # one library; redeploy channels using it
channelvault push ./mirth --profile prod --deploy-new                   # also deploy the channels it creates
channelvault push ./mirth --profile prod --config-map-key HL7_TEXT_LEGACY  # just this key (repeatable)
```

- A tree exploded from an XML backup is refused (its shape differs from the live API's); `--ignore-origin` overrides that.
- Without a terminal, `push` needs `--yes`.
- `--plan-only` shows the plan and what would stop it, and changes nothing: no prompt, no backup, no writes. It works without a terminal.

<details>
<summary>Copied channels, deletions, conflicts and the installation check</summary>

- **Copies**: `implode`, `diff`, and `push` discover new `channels/<folder>/channel.json`, `codeTemplates/<folder>/library.json`, and `channelGroups/<name>.json` files; no manual skeleton reference is needed. Code sidecars are still included through their `@file` markers. Every channel, library and code template is saved by its `id`, and a copied directory keeps its source's. Give each copy a new UUID and name, and give copied templates new IDs too. Duplicate IDs and resource paths outside the tree are refused. `push` also refuses a save under a name another channel holds (case-insensitive), even one a delete or rename in the same push frees: push that delete or rename first.
- **Deletions** (a channel directory or template you removed) need `--allow-deletes`. Something created on the server since your last pull is never treated as a deletion; `push` leaves it alone and says so. Library saves retain server-only templates and their membership, including with `--force`. Deleting a library containing unfamiliar templates is refused; pull and review them first.
- **Conflicts**: if the server's copy has a newer revision than your tree (someone saved it in the Administrator since your last pull), `push` refuses. Pull, merge in git, and push again, or pass `--force`.
  Push rechecks its plan after the backup and checks each resource immediately before saving or deleting it. These checks include content changes and revision resets, and library-list saves check every library. Restore and whole-server push also recheck after their backup. The check and write are separate API requests: use a single-writer change window to exclude Administrator edits and other deployment clients during production writes.
- **Installation baseline**: `pull` records Mirth's installation ID. Push refuses a different or unknown installation even with `--force`; revision numbers from another server are unrelated. For promotion, copy the tree, review `channelvault adopt ./mirth --profile prod --dotenv .env.prod --plan-only` (or the login flags instead of `--profile`; `--dotenv` supplies only the tree's placeholder values, never the login), then run the same command with `--yes` instead of `--plan-only`. Adoption writes no server resources: it preserves local content and placeholders, captures destination revisions and the global-script baseline, and leaves destination-only resources unfamiliar. It rechecks the target before committing the local baseline. Review `push --plan-only` again before pushing. Older trees without an installation ID require a fresh pull with a merge, or this explicit adoption.
- **Snapshots**: live reads require the configuration wrapper, an engine version, and a valid channels collection. Present library, template and group collections are checked too. Empty or malformed success responses are refused before tree replacement or push planning; valid empty collections and plugin fields are preserved.
- After a push the tree's revision numbers are updated from the server, so `diff` and the next `push` stay clean.

</details>

<details>
<summary>Every deploy flag, and the channels it leaves alone</summary>

- **`--deploy`** redeploys the channels that changed and the channels a changed code-template library is enabled for, but only those deployed when planning and still deployed immediately before their redeploy. Channels taken down during the push are skipped and reported. Status-read failures prevent that channel's redeploy and are reported per channel. Keep a single-writer change window: Mirth's status check and deployment are separate requests.
  - **`--deploy-new`** also deploys the channels the push creates (a new channel is never deployed when planning, so plain `--deploy` leaves it alone). It implies `--deploy`.
  - **`--deploy-all`** redeploys every enabled channel that is deployed now, after a server-wide change such as global scripts or a configuration-map key every channel reads. Undeployed channels stay down: one may have been taken down on purpose. It implies `--deploy`; add `--deploy-new` to deploy new channels too. When there is nothing to push, nothing is deployed. It redeploys channels the push doesn't touch from the server's saved copy, so an edit someone saved in the Administrator without deploying goes live too: check `diff` first. With `--pause`, a paused channel the push doesn't change is left out of the redeploy (a redeploy would restart it mid-push).
  - **A disabled channel is never deployed**, by any of these flags. The push checks each channel as it will be after the push when planning, and checks it again in the configuration the server reports after the save, before deploying.
  - The plan lists what each flag deploys (`then deploy (new):`, `then redeploy:`) and what it leaves alone and why (`not redeployed (not deployed on the server now):`, `not deployed (disabled):`, `not redeployed (paused by --pause, not changed):`). `--deploy-new` and `--deploy-all` can't be combined with `--whole-server`, where `--deploy` makes Mirth redeploy every channel itself (`[flag-conflict]`).

</details>

<details>
<summary>Configuration-map keys, and what a push never sends</summary>

- **Configuration-map keys**: `--config-map-key <name>` (repeatable) pushes those keys of the tree's configuration map.
- Alone it pushes only the keys; with `--channel`, `--library` or `--global-scripts` it pushes those too.
- The plan lists each key as a `configuration-map key` change (`changes[].kind` is `configMapKey` in `--json`), never its value.
- Mirth saves the map only as a whole, so push reads the server's map again right before the save, replaces the named entries, keeps every other key as the server holds it, and checks the map after saving. The keys are saved before any channel, so a channel this push saves or redeploys can read them.
- Conflicts work like revisions: `pull` and `adopt` record a hash of each key per installation in `~/.channelvault/config-map-baselines/` (owner-only, outside the tree, so every checkout and worktree on the machine shares it; never the value), and push refuses a named key that was edited, created or deleted on the server since then, unless `--force`.
- Without a baseline on this machine (the tree was pulled elsewhere, or by an older version) every key push is refused: pull or adopt first, or pass `--force`.
- `diff` and a plain `push` compare the map by key, since Mirth returns it in its own order.
- Removing a key from the tree deletes it only with `--allow-deletes`.
- The undo command includes `--overwrite-config-map`.
- Server settings, the rest of the configuration map, channel groups and tags are **not** pushed; `push` names them if they differ. `--whole-server` replaces the entire server configuration instead. It shows the same change list and needs the same `--allow-deletes` / `--force`, and it can't be combined with `--channel`, `--library` or `--config-map-key`.

</details>

<details>
<summary>The backup before a push, and the undo command</summary>

- Before it changes anything, `push` backs up the server (see [Backups](#backups)) and prints a configuration undo command with the original target (`--profile <name>`, or the host, port, user and TLS options), and the backup directory.
- It includes `--overwrite-config-map` when the push overwrites that map.
- Passwords are omitted; without a profile, supply the server's credential through `MIRTH_PASS`.
- `--no-backup` skips the backup.
- Backups do not capture runtime deployment state; review targeted redeployment separately after a configuration undo.

</details>

<details>
<summary><code>--expect-plan</code>: push only the plan that was reviewed</summary>

- **`--expect-plan <hash>`** pushes only if the plan is still the one reviewed. `--plan-only` prints the plan's hash (`planHash` in `--json`); pass it with the same flags, and push plans again after logging in and refuses `[plan-stale]`, changing nothing, unless the new plan has that hash.
- The hash covers the plan (changes, conflicts, deletions, what it deploys, `--pause` states, `wouldStop`), the tree's and the server's copy of every resource it writes (the whole configuration with `--whole-server`), the installation and the flags that change what the push does; not the connection or `--yes`.
- It is keyed with a random key created on first use in `~/.channelvault/plan-hash.key` (owner-only; `$CHANNELVAULT_CONFIG_DIR` moves it), because the hashed content holds secret values and the hash is printed: plan and push on the same machine, since a hash from another machine never matches.
- So it fails when the tree, the server's copy of a planned resource, its revision or the flags changed.
- It guarantees that what is applied is what was shown, not that a person approved it, and it doesn't close the gap between push's last check and each save (Mirth has no conditional save): the single-writer change window still applies.
- A malformed hash is `[bad-plan-hash]`; `--expect-plan` with `--plan-only` is `[flag-conflict]`.

</details>

<details>
<summary><code>--pause</code>: hold upstream channels while you push</summary>

- **`--pause <channel>`** (repeatable) pauses those channels while the push writes and deploys, so messages wait upstream instead of reaching a channel mid-redeploy, then resumes them. Name the upstream channels (the routers that feed the ones you push).
- It pauses them after the prompt, the backup and the last checks, right before the first write, and resumes them in a `finally`: a failed push resumes them too.
- A channel that wasn't running (stopped, already paused, not deployed) is skipped and left alone, and one running again by the end is left as it is.
- A redeploy restarts a channel at once, so `--pause` refuses a channel the push redeploys, and `--whole-server --deploy` (which redeploys every channel).
- A channel that can't be paused stops the push before it writes anything.
- One it can't resume, or that is still changing state at the end, is reported with the `channel resume` command that resumes it, and the push exits 1.
- With `--plan-only` it only shows what it would pause.
- If the process is killed mid-push, nothing resumes them: check the dashboard.

</details>

### First production use

Pull and plan first, rehearse in staging, then push one noncritical channel.

<details>
<summary>The five steps, from a pinned version to a wider rollout</summary>

1. Build and pin the reviewed revision. The integration suite exercises Mirth 4.5.2; rehearse on your own Mirth version and installed plugins in staging, with isolated connectors and destination credentials.
2. Start with `pull`, `status`, `diff` and `push --plan-only --json`. Pull into a fresh directory, or commit/stash local edits first: pull replaces configuration content and does not merge edits. Commit the resulting tree while keeping env files and backups private.
3. Rehearse a scoped edit and its printed configuration undo in staging. If a change overwrites the configuration map, verify that undo restores it too. Check deployed channels and message behavior separately, since configuration backups do not capture runtime state.
4. For the first production write, use a single-writer change window and one noncritical channel with `push --channel <name>`. Review the target and plan, keep the automatic backup, and use the normal conflict checks. Promotion to another installation requires reviewed `adopt` first.
5. After writing, inspect `diff` and the next push plan, and verify behavior in Mirth. Expand the scope after the pilot succeeds. A scoped push can stop after some resources are saved; inspect its applied count and failure before retrying or using the backup.

</details>

### Promoting between environments

Use a separate working copy and env file for each server. Resource revisions and the sync baseline belong to the server that supplied them; they are not comparable version numbers across independent servers. Do not alternate a single working copy between destinations.

<details>
<summary>The commands for a first promotion, and when to use <code>--force</code></summary>

For an initial promotion, copy the reviewed source tree into a destination working copy and supply all of its placeholders in a destination env file. The example below assumes a profile named `destination`:

```sh
channelvault adopt ./destination --profile destination --dotenv .env.destination --plan-only
channelvault adopt ./destination --profile destination --dotenv .env.destination
channelvault diff ./destination --profile destination --dotenv .env.destination
channelvault push ./destination --profile destination --dotenv .env.destination --channel "Report Distributor"
```

Review the destination differences before overriding an independent revision history with `--force`. The initial source baseline cannot establish whether an independently managed destination changed since its last review. After the first successful push, keep the destination working copy and its refreshed baseline for subsequent changes. `--force` permits overwriting concurrent edits, while deletions still require `--allow-deletes`. A scoped push promotes the configuration map only key by key, with `--config-map-key`, and no other server settings; manage those separately.

</details>

### Channel runtime state

`channel pause`, `resume`, `stop` and `start` change channels' runtime state on the server, as the Administrator's dashboard buttons do. They don't change the saved configuration (`"enabled"` in `channel.json` is that).

```
channelvault channel pause ./mirth "ADT Router" "Lab Router" --profile prod --plan-only
channelvault channel pause ./mirth "ADT Router" "Lab Router" --profile prod
channelvault channel resume ./mirth "ADT Router" "Lab Router" --profile prod
```

<details>
<summary>What pausing and stopping do, which channels are skipped, and the undo command</summary>

- Pausing stops a channel's source from reading, so new messages wait upstream, while messages already queued keep flowing. Stopping stops the whole channel.
- Each channel is named by its exact name or id on the server; a name that matches no channel, or several, is refused (`[channel-unknown]`, `[channel-ambiguous]`) before anything changes.
- They are real writes, with push's safety model: the server must be the tree's installation, a profile must be typed (`--profile`) rather than picked by the tree, and they ask before acting unless `--yes` (without a terminal, `--yes` is required).
- A channel already in the target state, or not deployed, is skipped and listed. So is one a different action fits: `pause` skips a stopped channel, `resume` a stopped one (start it instead), and `start` a paused one (resume it instead). A channel in transition (`STARTING`, `PAUSING`, ...) is refused (`[channel-busy]`). If a channel's state changes while the prompt is open, nothing is changed (`[channel-state-changed]`).
- Mirth answers success even when it didn't change a channel, so the state is read back afterwards; a channel that didn't move is reported and the command exits 1, as it does when the states can't be read back.
- After acting it prints an undo command that reverses exactly what changed, with the same connection options (passwords omitted). A channel stopped from paused is undone by a `start` followed by a `pause`.
- `--plan-only` lists each channel with its current and target state, what would stop the command and the plan hash, and changes nothing. `--expect-plan <hash>` then acts only if the channels' states (and the installation) are still as planned, otherwise `[plan-stale]`, as for push.

</details>

### Logs

After a push or a deploy, `logs` answers "is it working?" without the Administrator. It only reads: like `diff`, it needs no typed profile, but the installation check and certificate pinning apply. `[dir]` is optional and only selects the tree's profile (and checks the server is that installation); `--profile` or `MIRTH_*` work without one.

```
channelvault logs errors ./mirth --since 1h                      # errored messages per channel, error text only
channelvault logs server --profile prod --level WARN --follow    # tail warnings and errors until Ctrl+C
channelvault logs connections ./mirth --channel "ADT Router"     # connectors connecting, idling, erroring
channelvault logs events --profile prod --outcome FAILURE --since 1d
```

**Log lines and exception text can quote patient data.** Review the output before you paste it into a ticket, a chat or an AI tool you don't control.

<details>
<summary>Each kind of log, its filters, limits and <code>--follow</code></summary>

- `logs server [--level ERROR|WARN|INFO] [--grep <text>]`: the Server Log extension's in-memory buffer (recent lines, not history). `--level` is a minimum; `--grep` matches the message, category and stack, case-insensitively.
- `logs connections [--channel <name>]...`: connector state changes from the dashboard's in-memory connection log.
- `logs events [--since <when>] [--level] [--name <text>] [--outcome SUCCESS|FAILURE]`: the audit log in the database (deploys, logins, setting changes). `--name` matches part of the event name. `--since` isn't sent to Mirth, which can misread a date (below): the newest `--limit` matches are read and the older ones dropped, so another client's request can't make Mirth misread it. If the server's clock was set back, an event from before that can be missed; a higher `--limit` reads further back.
- `logs errors [--channel <name>]... [--since <when>]`: for each channel, how many messages received in the window (default the last 24 hours) errored, and the error text of the newest of them: the processing, postprocessor and response errors each errored connector stored, and its response's status message (where a JavaScript Writer's `new Response(ERROR, data, 'reason')` keeps `reason`, and where Mirth puts a one-line summary of a thrown error; like exception text, it is shown as the script wrote it, apart from HL7). **Never message content by default.** Mirth sends error text only together with the content, so the content crosses the connection and is dropped before anything is printed. Channels never deployed have no messages and are named in a note.
- `--since` takes a duration (`30m`, `1h`, `2d`) or an ISO 8601 date or date-time (local time without a zone). `--channel` takes an exact name or id, like `channel pause` (`[channel-unknown]`, `[channel-ambiguous]`).
- `--limit` caps what is printed: 100 by default, at most 1000 (`[bad-limit]`). For `logs errors` it caps the messages shown across all channels, not the counts.
- **When a count of errored messages can be wrong.** Mirth 4.5.2 can misread the date in a request while it reads one from another request, the Administrator's message browser or another client included, and then answer with a wrong count or an error. `logs errors` sends its own dated requests one at a time, sends one again when it fails with an HTTP 404 or 500, and checks every count against the channel's errored messages, which it reads without a date: for a count of 4, the newest four must be inside the window and the fifth outside it. When they don't agree it counts again, and after five tries it lists the channel as `unknown`, neither free of errors nor with a number: run it again. The check takes message ids to be in the order the messages were received. **Imported messages, or a server clock that was set back, break that order.** Then the channel can stay `unknown` however often you run it, and a wrong count can still be reported. A page of messages that comes back empty, or with messages from before the window, is asked for again too, but fewer messages than the count can be shown if some were removed meanwhile. One request at a time means that many channels take a while.
- Every kind prints oldest first. `server` and `connections` take `--follow` (`-f`): print, then poll for new items every `--interval` seconds (default 5, from 2 to 3600) until Ctrl+C. A failed poll is reported and retried; five in a row end the command. Both buffers start again when Mirth restarts; `--follow` notices, says so, and follows from the start.
- A missing or disabled Server Log or Dashboard Connector Status Monitor extension is `[log-unavailable]`.

</details>

<details>
<summary>What <code>logs errors</code> withholds, and how a person can show it</summary>

- **A JavaScript Writer's response data is withheld by default.** `new Response(ERROR, 'reason')`, with two arguments, keeps `reason` as the response data, not the status message. Response data is message content (an HTTP Sender's error body, say), so it is read only for a connector that errored with no error text and no status message, and is then shown as `[response data withheld, since it can hold message content; a person can show it with: channelvault profile set <profile> --log-ack]`. The rest of the response is never read. With the profile's `logAck` (below), the response data itself is shown, and it can hold patient data. To have the reason show by default, return it as the status message: `new Response(ERROR, '', 'reason')`.
- **A receiver's acknowledgment is withheld by default.** When a sender validates the response (a TCP Sender with an HL7 v2 response, say), Mirth's error text for a NACK is its summary line (`NACK sent from receiver. (Error)`), the receiver's free text (MSA-3 or ERR text), then the receiver's whole ACK. All of that but the summary is the receiver's own text and can hold patient data. In any processing, postprocessor or response error text or status message that mentions `NACK sent from receiver` or holds HL7 segments (a line starting with a three-character segment id and a `|`, including segments joined by `\r` or an escaped `\r`; an `MSH` header anywhere; or HL7 v2 as XML, such as `<MSA.3>`), `logs errors` keeps the first line only when it is exactly Mirth's summary, and replaces all the rest with one marker: `[receiver acknowledgment withheld; a person can show it with: channelvault profile set <profile> --log-ack]`. Other error text (script exceptions, connection errors) is shown as Mirth stored it. To see acknowledgments and a JavaScript Writer's response data for one server, a person runs `channelvault profile set <name> --log-ack` at a terminal (`[no-terminal]` otherwise), and `--no-log-ack` to withhold them again. It applies to every command and agent using that profile, including the MCP `logs_errors` tool; no flag, environment variable or MCP argument turns it on, and a connection without a profile always withholds. (Anything that can write `~/.channelvault/profiles.json` itself can still change it, as it can every other profile setting.)

</details>

<details>
<summary>The <code>--json</code> document for each kind</summary>

- `--json` prints one document; with `--follow`, one JSON object per item per line, each with a `kind`. The documents:
  - `server`: `{ kind: "server", target, serverId, connection, items: [{ id, date, level, category, thread, message, throwable }] }`. `date` is the server's own text, such as `2026-12-01 15:53:54.199 UTC`; `throwable` is the stack or null.
  - `connections`: `{ kind: "connections", target, serverId, connection, channels, items: [{ id, date, channelId, channelName, metaDataId, connector, event, information }] }`. `channels` is `[{ id, name }]` for `--channel`, else null; `date` is server local time without a zone, as Mirth sends it.
  - `events`: `{ kind: "events", target, serverId, connection, since, items: [{ id, date, level, name, outcome, userId, ipAddress, attributes }] }`. `date` and `since` are ISO 8601 UTC (`since` null without `--since`); `level` is `INFORMATION`, `WARNING` or `ERROR`; `attributes` maps names to text.
  - `errors`: `{ kind: "errors", target, serverId, connection, since, logAck, checked, neverDeployed, channels: [{ id, name, errored, messages: [{ messageId, receivedDate, connectors: [{ metaDataId, name, status, processing, postProcessor, response, statusMessage, responseData, withheld }] }] }], unknown: [{ id, name, errored, unknownReason }] }`. Only channels with errors are in `channels`; `unknown` holds those whose count couldn't be trusted, with `errored` null and `unknownReason` `count-contradicted`, so check that it is empty before reporting no errors; `checked` is how many channels were looked at and `neverDeployed` names those with no message store. `logAck` is the profile's setting; `statusMessage` is the response's status message and `responseData` the response data (both null when there is none; `responseData` only for a connector with no other text); `withheld` names the fields (`processing`, `postProcessor`, `response`, `statusMessage`, `responseData`) whose text was replaced with a marker, so missing text is told from withheld text.

</details>

<details>
<summary>What is redacted, and what redaction can't catch</summary>

**Redaction, and its limits.** Every printed string, in text and JSON, has the connection password removed whatever its length, and the values in the env file (`--dotenv`, else the tree's or the profile's; values under three characters and `true`/`false` excepted), and with a tree also its placeholder values from the environment. Credentials in recognisable formats (URL credentials, private keys, tokens, `Authorization` headers, JSON or XML password fields) are redacted too, as are credential-named fields (`smtpPassword=…`) and every configuration-map value in the `Type[name=value, …]` text Mirth's audit events print (its settings and configuration-restore events otherwise show them in plain text). Fixed fields (levels, outcomes, statuses, dates, JSON field names) are left as they are. `--grep` runs on the redacted text. This can't catch everything: **log lines and exception text can quote PHI** (a field value in a failed parse) **or a credential in a shape no rule knows**. Review `logs` output before pasting it into a ticket, a chat or an AI tool you don't control.

</details>

### Stats

`stats` shows what each channel has received, filtered, sent and errored, undeployed and disabled channels included. With `--since` it also answers "does this channel still get traffic?", which is the question before disabling or deleting one. It only reads, prints counts and never message content, and takes `[dir]` and the connection options as `logs` does.

```
channelvault stats ./mirth                                       # every channel's counts
channelvault stats --profile prod --since 30d --zero-only        # channels that received nothing in 30 days
channelvault stats --profile prod --channel "ADT Router" --since 7d --json
```

**A channel is listed as unknown, not as zero, when its settings or its message store show that the count can't be trusted.** Check those another way before you turn anything off. Messages removed by hand don't always show: see the details below.

<details>
<summary>What each count means, and when a window count is unknown</summary>

- The first line of counts is **since the statistics were last cleared** (anyone can clear them in the Administrator), and `queued` is what is waiting now. Clearing a channel's statistics leaves the **lifetime** line alone, but *Clear All Statistics* in the server settings resets that too. Both are Mirth's own counters, kept while a channel is undeployed or disabled.
- `--since` takes a duration (`30m`, `1h`, `30d`) or an ISO 8601 date or date-time, and counts the messages still stored that the channel received since then. Mirth's counters can't be split by time, so this is a separate count and can differ from them. If metadata is pruned sooner than the window starts, a count above zero is the least it can have been.
- A window zero means **no stored messages received in the window**: if someone removed messages by hand, that shows only as `store-emptied` below. It doesn't show when some messages are left, when the channel's metadata is pruned (a channel idle for longer than its prune period looks the same), or after *Clear All Statistics*. A channel that was never deployed is a certain zero and says so.
- A window count is unknown (`receivedInWindow: null`) with one of these reasons:
  - `storage-disabled`: the channel's message storage is disabled, so there is nothing to count.
  - `pruned-in-window`: the channel's metadata is pruned sooner than the window starts. Use a shorter window.
  - `not-redeployed`: the channel was saved but not redeployed, so it may be running with another storage mode than the saved one.
  - `storage-unknown`: the storage mode could not be read.
  - `store-emptied`: no message is stored at all, though the lifetime count isn't 0 and the channel's metadata is never pruned, so its messages were removed or never stored.
  - `count-contradicted`: Mirth's count doesn't agree with when the channel's stored messages were received. Run it again; it can stay unknown when messages were imported during the window or the server's clock was set back.
- Storage and pruning settings are read as they are now. If they were changed during the window, a zero can't show it.
- `--channel` takes an exact name or id and can be repeated. `--zero-only` needs `--since` (`[flag-conflict]` otherwise) and lists the zeros, then the unknown channels.
- Mirth 4.5.2 can misread the date in a request while it reads one from another client's, and then count too few messages or too many. So channels are counted one at a time, and each count is checked against the stored messages, read without a date: the newest that many must be inside the window and the one before them outside it. That takes two or three requests a channel, and more when a count has to be asked for again, so a window over hundreds of channels takes a while. The check takes message ids to be in the order the messages were received; where imported messages or a server clock that was set back break that order, the channel can stay unknown, and a wrong count can still be reported.
- Mirth leaves an undeployed channel it can't load, for example one whose connector plugin is missing, out of its list, so `stats` doesn't show it either.

</details>

<details>
<summary>The <code>--json</code> document</summary>

`{ kind: "stats", target, serverId, connection, since, checked, channels: [{ channelId, channelName, state, deployed, enabled, received, filtered, sent, errored, queued, lifetime: { received, filtered, sent, errored }, connectors, receivedInWindow, unknownReason, neverDeployed }], unknown }`

- `received` to `queued` are since the last clear. `connectors` is `[{ metaDataId, name, state, received, filtered, sent, errored, queued, lifetime }]`. Any count is null when the server sent none.
- `receivedInWindow`, `unknownReason` and `neverDeployed` are there only with `--since`; `since` is null without it.
- `checked` is how many channels were looked at. With `--zero-only`, `channels` holds only the zeros and `unknown` the channels Mirth can't tell about, in the same form; without it `unknown` is null.

</details>

### Backups

`backup` saves the server's configuration exactly as the Administrator's *Backup Config* does, so the Administrator can restore it too. `restore` puts one back. They are for recovery, outside the git workflow: the tree is what you review and promote.

```
channelvault backup --profile prod                              # ~/.channelvault/backups/prod-20260925T143012Z.xml
channelvault backup --profile prod --out before-upgrade.xml     # exactly this file
channelvault restore --profile prod                             # the newest backup of this server
channelvault restore ~/.channelvault/backups/prod-20260925T143012Z.xml --profile prod --deploy
```

A backup holds every password in plain text. Keep backups off shared drives and out of CI artifacts.

<details>
<summary>File names, which server a backup belongs to, permissions and rotation</summary>

- **Names.** The file is named after the server name in Server Settings, else the environment name, else the host and port, followed by the time in UTC. Backups go to `~/.channelvault/backups` (or `$CHANNELVAULT_CONFIG_DIR/backups`), shared by every checkout and worktree, so a push run from a worktree keeps its undo file after the worktree is removed; `--backup-dir` picks another folder. Before 0.3.0-rc.3 the default was `./.backup` in the current directory; restore names that folder when it holds backups of the server.
- **Which server.** That name is part of the configuration, so a restore or `push --whole-server` carries it to another server. Which server a backup came from is therefore recorded by Mirth's server ID, which belongs to the installation, in the directory's `channelvault-backups.json`. Choosing, checking and rotating backups go by that ID.
- **Plain-text credentials.** A backup holds every connector password and configuration-map value; channelvault's `{{env:…}}` placeholders don't apply. Files are readable by their owner only (on Windows they get the folder's permissions instead), and a backup directory channelvault creates contains a `.gitignore` that ignores everything in it. If git would still commit a backup, you get a warning. Keep backups off shared drives and out of CI artifacts.
- **Rotation.** The newest 10 backups of each server are kept (`--keep` changes that); older ones are deleted. Files the manifest doesn't attribute to the server, such as ones copied in by hand, are never deleted.

</details>

<details>
<summary>What <code>restore</code> checks, replaces and saves first</summary>

- **Restore replaces the entire server**, like `push --whole-server`:
  - Without a file it takes the newest backup of the server it is connected to, never another server's. A backup taken from another server is refused unless you pass `--force`. For a file from outside the backup directory only the server names can be compared, and it says so.
  - The preview says when the restore changes the server's name. `push --whole-server` does too.
  - A backup from a newer Mirth version is refused; an older one is converted by the server.
  - It previews the channels and templates it creates, changes and deletes, and asks before continuing (`--yes` without a terminal).
  - It saves the server's current configuration first, as a new backup, and prints the command that undoes the restore. That backup is the newest, so a second plain `restore` reverts the saved configuration except an overwritten configuration map: use the printed command, which repeats `--overwrite-config-map` when needed. Runtime deployment state is not captured in a configuration backup.
  - If the server changes while you confirm, nothing is restored; run it again to review the new state.
  - `--deploy` redeploys every channel afterwards; `--overwrite-config-map` also replaces the configuration map.
  - **When the server cannot export its configuration** (HTTP 500, as after a resource holding a character XML 1.0 forbids was saved), a plain restore cannot read the current state and stops. `restore --export-broken` restores anyway: it checks the backup was taken from this installation (or needs `--force`), asks you to type the installation ID (or `--yes`), sends the backup, and verifies the result once the export works again. There is no preview, no undo backup and no version check, and it refuses to run while the export works.

</details>

### VS Code tasks

`init-vscode` writes `.vscode/tasks.json` so a tree can be pulled, diffed and pushed from VS Code's **Terminal > Run Task** (or **Tasks: Run Task** in the command palette), without an extension.

```
channelvault init-vscode ./mirth                      # ./mirth/.vscode; open ./mirth in VS Code
channelvault init-vscode ./mirth --workspace .        # ./.vscode, when you open the repository holding the tree
channelvault init-vscode ./mirth --force              # replace the tasks, e.g. after adding a profile
```

<details>
<summary>The seven tasks, the profile list, and what <code>--force</code> replaces</summary>

- The tasks: **pull**, **diff**, **status**, **push (plan only)**, **push**, **push and deploy** (`push --deploy-new`) and **backup**, each labelled `channelvault: …`. The tree need not exist yet: run the pull task first.
- Every task but status asks for the profile. With saved profiles it offers them as a list, preselecting the profile whose installation the tree belongs to when exactly one does; the list is the profiles saved when you ran `init-vscode`, so rerun it with `--force` after adding one. With none saved, it asks you to type a name.
- The two push tasks never pass `--yes`: they run in their own focused terminal and ask there before writing the server, as `push` does at any terminal. Review with **push (plan only)** or **diff** first.
- The first line of each error and warning appears in the Problems panel, each error with its reason code; the rest of a multi-line error is in the terminal. VS Code ties every problem to a file and channelvault's messages name none, so they are listed under `error` and `warning`, with nothing to open.
- The tasks run `channelvault` from your PATH, or `npx --no channelvault` when the nearest `package.json` at or above the workspace depends on `@ubercode/channelvault` (a dev dependency isn't on PATH in VS Code's terminal; `--no` stops npx from downloading anything). On Windows they run npm's `.cmd` shims (`channelvault.cmd`, `npx.cmd`), since PowerShell's default execution policy refuses its `.ps1` ones.
- `init-vscode` refuses to replace an existing `tasks.json` without `--force` (`[file-exists]`), and refuses a tree outside `--workspace` (`[tree-outside-workspace]`). It also writes a `.vscode/settings.json` that hides `.secrets/` (the env file's backups) from the explorer and search, but only when there is none: an existing `settings.json` is never changed, and the entries to add are printed instead.
- `--json` prints `{ tasksFile, settingsFile, settingsWritten, command, profiles, defaultProfile }`.
- `tasks.json` names your profiles but holds no passwords or hosts, so it can be committed; teammates whose profiles have other names rerun `init-vscode --force`.

</details>

### Round-trip fidelity

The exploded tree is a projection, not a re-derivation: config is stored verbatim and code is patched back at its exact location. Unknown elements, attributes, plugin step types, comments and interleaved sibling order all survive. The contract lives in the tests.

<details>
<summary>The tests that hold it to that</summary>

- `test/xml.test.ts`, `test/xml.robustness.test.ts`: XML parse/build fixed point, entity and whitespace handling, document order, unexpected XML
- `test/explode.test.ts`, `test/explode.paths.test.ts`: `implode(explode(c))` deep-equals `c`, byte-identical sidecars, file naming
- `test/e2e.test.ts`: the whole pipeline on a Mirth-exported fixture (`test/fixtures`, synthetic; `test/fixtures.guard.test.ts` rejects real exports)
- `test/third-party-fixtures.test.ts` and `test/third-party-corpus.test.ts`: the same pipeline on public exports from Mirth 3.0 to OIE 4.6 (mirthsync, Open Integration Engine, NextGen's FHIR examples and six other projects; `test/fixtures/third-party/<source>/`, each pinned by hash in its `SOURCE.md` with its license)
- `test/mesh.test.ts`: a synthetic, production-shaped routing mesh (`test/fixtures/serverConfiguration.mesh.xml`: 26 channels, an 18-destination hub, a 10,000-line code template, attachment handlers), generated by `scripts/fixtures/generate-mesh.ts` and exported by Mirth after every channel deployed (`node scripts/fixtures/build-mesh.mjs`)

</details>

<details>
<summary>The canonical config, its two sources, and why they don't mix</summary>

Everything centers on one in-memory representation, the **canonical config**: a plain JSON object mirroring Mirth's `serverConfiguration` document. Two adapters produce it:

| Path          | Source                                 | Module       |
| ------------- | -------------------------------------- | ------------ |
| Dev / offline | Administrator *Backup Config* `.xml`   | `src/xml`    |
| Live server   | `GET /server/configuration` (JSON)     | `src/client` |

The explode engine (`src/explode`) projects a canonical config onto a directory tree and reverses it. Script bodies move to sidecar `.js` files, leaving `{ "@file": "..." }` in their place; split-out resources leave `{ "@ref": "..." }`.

The two adapters produce **different shapes** for the same server (XML: `@_version`, all-string values; live: `@version`, native types), and nothing converts between them yet. `push` refuses an XML-exploded tree unless you pass `--ignore-origin`, and `implode` refuses a live-pulled one unless you pass `--force`.

</details>

## Development

<details>
<summary>A local Mirth in Docker, an isolated one for real configurations, and the integration suites</summary>

```
docker compose up -d     # nextgenhealthcare/connect:4.5.2, https://localhost:8443, admin/admin
MIRTH_HOST=localhost MIRTH_PORT=8443 MIRTH_USER=admin MIRTH_PASS=admin \
  channelvault pull ./work --insecure
```

To try channelvault on a **real** configuration, use `docker compose -f docker-compose.isolated.yml up -d` instead: the same server with no outbound network (a deployed channel cannot reach anything), startup deploy off, and port 8443 on localhost only. `down` deletes it and everything in it. It gives Mirth a 2 GB heap: with the image's default 256 MB, restoring a real configuration fails with out-of-memory errors that show only in `/opt/connect/logs/mirth.log`, not in the Administrator.

`pnpm test:integration` creates two disposable Mirth 4.5.2 servers on random localhost ports and runs two suites. The mesh suite loads the production-shaped mesh and checks that a pull converges (nothing to push, no diff) before and after scoped pushes, a redeploy and a restore. The promotion suite imports the synthetic fixture and drives the CLI through a promotion with different destination credentials and independent revision history. It verifies installation refusal, reviewed target adoption, preserved tags and unrelated channels, and a clean repeat push. It removes its containers and network on success or failure. Docker is required; unavailable servers fail the command.

`test/integration/live.test.ts` is an optional additional suite for a disposable server you manage yourself. It runs when `MIRTH_HOST` is set; connection failures fail the suite. It writes the server configuration, so do not point it at a production or shared server.

</details>

### Checks

`pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm build` run the local checks. GitHub Actions defines those checks and packaging on Windows and Linux with Node 20.18.1, 22, and 24, plus the disposable two-server promotion on Linux. CLI tests cover partial saves and retries, failed refreshes, deployment failures, confirmation cancellation and EOF, and concurrent edits. File-symlink write protection is tested on Linux; directory junction protection is also tested on Windows.

## License

[MIT](LICENSE)
