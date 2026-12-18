# Changelog

All notable changes to `@ubercode/channelvault` are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the version follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] — 2026-12-17

The first stable release, published under the npm `latest` tag: `npm install -g @ubercode/channelvault` now installs it instead of 0.2.1. It holds everything in 0.3.0-rc.1 to 0.3.0-rc.15 below, so upgrading from 0.2.1 means reading those entries too, plus the changes here since rc.15. From here the version follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html) for the CLI's commands and flags, its `--json` output, its reason codes, the MCP tools and the package's exports: removing or changing one is a major version.

### Changed

- **Install without `@next`.** The README's install and MCP setup now use the plain package name.

- **Every command starts faster** ([#87](https://github.com/MichaelLeeHobbs/channelvault/issues/87)). The CLI loaded the MCP SDK, `zod` and the HTTP client at every start, though only `mcp` uses the SDK and only commands that reach a server use the client. They now load when a command needs them: `channelvault --version` reads 54 files instead of 289 and starts in about 120 ms instead of 340 ms (Windows, Node 24), and each MCP tool call, which runs the CLI, saves the same. The published `dist/` now holds the CLI in several files.
- **`pull --commit` and `explode --commit` start fewer git processes** ([#86](https://github.com/MichaelLeeHobbs/channelvault/issues/86)). They asked git whether each path was ignored in a call of its own, and looked up the tree's work tree up to six times. One `explode --commit` of a two-channel tree now starts 13 git processes instead of 22, and takes about 1.8 s instead of 2.8 s on Windows.

## [0.3.0-rc.15] — 2026-12-17

Release candidate, published under the npm `next` tag.

### Added

- **`stats`: which channels still get traffic** ([#72](https://github.com/MichaelLeeHobbs/channelvault/issues/72)). `channelvault stats [dir]` and the MCP tool `stats` show what each channel received, filtered, sent and errored, since the statistics were last cleared and in its lifetime, undeployed and disabled channels included. `--since 30d` adds how many stored messages each channel received in that window, and with it `--zero-only` lists only the channels that received none, and the unknown ones separately. A channel is listed as unknown, with the reason, when a count of 0 can't be trusted: its message storage is disabled or can't be read, its metadata is pruned sooner than the window, a saved change is not redeployed, or it is never pruned and yet all its messages are gone. So is a channel whose count, 0 or not, doesn't agree with its stored messages, because Mirth 4.5.2 can misread the date in a request; the check, and what it can't catch, are those of `logs errors` (see Fixed, #89). Messages removed by hand can't be told from no traffic when some messages are left, when the channel's metadata is pruned, or after *Clear All Statistics*, so such a channel can be listed as having received none. `--channel` and `--json` work as for `logs`.

### Changed

- **The client's `countErroredMessages(channelId, since)` is now `countMessages(channelId, { status: 'ERROR', since })`.** Without `status` it counts every message. It also takes `maxMessageId`.
- **`logs errors` lists the channels it can't count as unknown**: those whose count doesn't agree with their stored messages (see Fixed, #78 and #89). They are in a new `unknown` list in `--json`, and after the other channels in the text output, whose "no errored messages in N channel(s)" line leaves them out of N. Check that the list is empty before reading an empty `channels` as no errors.
- **Agents push when the person tells them to.** `docs/agents.md` and the section `init-agents` writes used to keep pushes from the shell for a person. Now an agent told to push plans it, then applies that plan with its hash, and asks first when the plan holds anything it wasn't told to do. `channel pause|resume|stop|start` works the same way. `pull`, `explode`, `backup`, `--force`, `--allow-deletes`, `--ignore-origin`, `--no-backup`, `--whole-server` and `--overwrite-config-map` are now for when the person asks for exactly that; the section used to keep `pull`, `backup` and channel changes for a person and forbid `--force`, `--allow-deletes`, `--yes` and `--no-backup`. `restore`, `adopt`, `implode` and profile changes are still a person's. The Claude Code rules are unchanged: they deny `restore`, `adopt` and profile changes, and ask before each MCP write. To update a repository that has the section, run `init-agents` again with `--force`. The MCP server's instructions and the `fix` text of its errors say the same: on a write, `profile-mismatch` now says to stop and tell the person, not to switch to the tree's own profile, and `profile-not-typed` is now the agent's to fix, with the profile the person named.
- **The README is reworked around getting a change onto the server**, and corrects what it had wrong: 0.3.0 is installed with `@next` (plain `npm install` gets 0.2.1, which has no profiles, logs or MCP server), `diff` and `pull --commit` need git, a tree made from an XML backup is pushed with `--ignore-origin` and not `--force`, and a write names its `--profile`.

### Fixed

- **`logs errors` no longer counts messages from before the window when requests overlap** ([#89](https://github.com/MichaelLeeHobbs/channelvault/issues/89)). Mirth 4.5.2 can misread the date in a request while it reads one from another, most often as a date before every stored message. `logs errors` overlapped its own counts (see #78 below), and another client's requests can overlap them too, so `logs errors --since 1h` could report old errors as recent. Every count is now checked against the channel's stored errored messages, read without a date: the newest that many must be inside the window and the one before them outside it. A count that fails the check is asked for again, and after five tries the channel is listed as unknown. A page of messages that holds any from before the window is asked for again too. The check costs one more request for each channel, two more for one with errored messages in the window, and more when a count has to be asked for again. It can't be relied on where imported messages or a clock that was set back put message ids and received dates in different orders: such a channel can stay unknown, and a wrong count can still be reported. The new `stats --since` checks its counts the same way, and the MCP tools `logs_errors` and `stats` run the same commands.
- **`logs events --since` no longer fails, or lists the wrong events, when another client's request overlaps** ([#82](https://github.com/MichaelLeeHobbs/channelvault/issues/82)). Mirth 4.5.2 can misread the date in a request while it reads one from another, so the command could fail with an HTTP 500, list no events when there were some, or list events from before the window. It now sends no date: it reads the newest `--limit` matches and drops those older than `--since`. The MCP tool `logs_events` runs the same command.
- **`logs events` reads at most `--limit` events on SQL Server and Oracle.** Mirth 4.5.2 ignores the limit there unless the request also has an offset, which is now sent.
- **`logs errors` no longer misses errored messages when requests overlap** ([#78](https://github.com/MichaelLeeHobbs/channelvault/issues/78)). Mirth 4.5.2 can misread the date in a request while it reads one from another, and `logs errors` counted up to six channels at once, so it could report no errors for a channel that had some, or fail with an HTTP 404 or 500. It now sends one dated request at a time, so it takes longer on a server with many channels. Because another client's requests can overlap too, it also checks every count, a zero included (see #89 above), and asks again for a page of messages that comes back empty. A dated request that fails with a 404 or 500 is sent up to five times before the command fails; `stats --since` does the same. The README no longer says the counts are always complete.
- **The README's MCP setup says what has to be installed, and what a "connection closed" means** ([#70](https://github.com/MichaelLeeHobbs/channelvault/issues/70)). `npx --no channelvault mcp` runs only an installed copy, so it failed with an npm 404 when nothing was installed, and with an exited server when the copy was older than 0.3.0-rc.11, which has no `mcp` command; the client showed only "connection closed". The "MCP server" section now says to install first (globally, or as a dev dependency; Claude Desktop needs the global install), why `--no` stays, and how to find the cause with `npx --no channelvault -- --version` (without the `--`, npx prints npm's own version). A new test starts `channelvault mcp` over real stdio and checks that stdout holds only JSON-RPC. No version check was added: published versions can't change, and a version that has `mcp` never hits the error.

## [0.3.0-rc.14] — 2026-12-05

Release candidate, published under the npm `next` tag.

### Fixed

- **Reason codes and wording that MCP callers can act on** ([#65](https://github.com/MichaelLeeHobbs/channelvault/issues/65)).
  - A folder that isn't a tree is now `[not-a-tree]` from the CLI (it had no code) and from MCP `status` and the other tools that read a tree through the CLI (they returned `command-failed`). With `--json` the error still goes to stderr, with no document on stdout.
  - MCP `push` and `channel_state` take `planHash` as any string and leave the check to the CLI, so a malformed hash is `bad-plan-hash`, as documented, instead of `input-invalid`.
  - An MCP tool error now carries `fix`, what to do in terms of the tools and their arguments: for `plan-stale`, call `push_plan` or `channel_plan` again and pass the new `planHash`. Reasons whose fix named a flag or a CLI command have a separate MCP text in `src/reasons.ts`, and `docs/agents.md` shows both. MCP no longer passes on the CLI's `hint:` lines, which name flags, so the `hint` field is gone from MCP errors.
  - Refusals that MCP can reach no longer name flags in their message; what to type at the CLI moved to a `hint:` line. This covers the plan hash and stale-plan refusals, the push option conflicts, which are now `[flag-conflict]` throughout (`--whole-server` with a scope, `--overwrite-config-map` without `--whole-server`), the profile and connection choices, the env file refusals, the limit and since checks, a server that answers with a redirect, an interrupted tree replacement, the installation-binding refusal and the plan's `wouldStop` texts ("allow deletes", "force the push"). The CLI prints the flags as a `hint:` line under a refused push or channel change, and under `--plan-only`'s "would stop" lines. An untrusted or changed certificate's hint (the fingerprint it presents, `profile repin`) is now CLI-only too; through MCP the error says a person must act. A push that finds the server changed after its plan (while confirming, during the backup, or a whole-server replace that now deletes) is now `[plan-stale]` with the `--force` or `--allow-deletes` hint, instead of having no code. Error codes otherwise stay as they were; scripts that matched the old message text need updating.
- **`logs errors` shows why a JavaScript Writer failed a message** ([#66](https://github.com/MichaelLeeHobbs/channelvault/issues/66)). A JavaScript Writer that returns `new Response(ERROR, …)` doesn't throw, so its processing, postprocessor and response error text are all empty, and `logs errors` (and the MCP `logs_errors` tool) showed `status: ERROR` with no reason. Mirth keeps the destination's response as one serialized object holding the status, the response data, the error and the status message (`connectorMessage.response.content`, seen on 4.5.2). Each connector now has `statusMessage`, the response's status message, which is where `new Response(ERROR, data, 'reason')` keeps `reason` and where Mirth puts a one-line summary of a thrown error; it is null when there is none, and HL7 in it is withheld as error text is. The two-argument `new Response(ERROR, 'reason')` keeps `reason` as the response data instead, which is message content (an HTTP Sender's error body, say). So for a connector that errored with no other text, `responseData` is `[response data withheld, since it can hold message content; a person can show it with: channelvault profile set <profile> --log-ack]` and `withheld` holds `responseData`; a profile with `logAck` shows the response data itself. The rest of the response is never read. A destination that throws is unchanged apart from the new `statusMessage`.

## [0.3.0-rc.13] — 2026-12-04

Release candidate, published under the npm `next` tag.

### Fixed

- **A Mirth restart no longer reorders code templates' contexts and the data pruner's settings** ([#62](https://github.com/MichaelLeeHobbs/channelvault/issues/62)). Mirth holds a code template's context types (`contextSet.delegate.contextType`) in a set and each plugin's properties in a `java.util.Properties`, so after a restart it can list them in another order with nothing changed (seen on 4.5.2). `pull` rewrote every affected `library.json` and `server/configuration.json`, and the files churned from one restart to the next. channelvault now sorts these by name wherever it reads them: the server configuration, the single code template read that push's "changed on the server during the push" check makes, and an XML backup that `explode` reads. Only these fields are sorted, the context types and the Data Pruner's properties (by `@name`); ordered lists such as destinations, steps and a library's templates keep their order. Mirth accepts the sorted lists on push, and `implode` of an exploded backup writes them in name order. A context or property added or removed still shows. A `{{env:…}}` placeholder inside a plugin property is now addressed by the property's name rather than its position, so it stays on its property when the list is reordered; an entry for such a property in `channelvault.allow.json` needs its location updated to the one the next pull prints. The first pull after upgrading reorders these lists once; after that a restart changes no file.

## [0.3.0-rc.12] — 2026-12-04

Release candidate, published under the npm `next` tag.

### Fixed

- **`logs errors` withholds a receiver's acknowledgment by default** ([#59](https://github.com/MichaelLeeHobbs/channelvault/issues/59)). For a NACK, Mirth's stored error text is its summary line, the receiver's free text and the receiver's whole HL7 ACK, which can hold patient data, and the MCP `logs_errors` tool passed it to agents. Now any processing, postprocessor or response error text that mentions `NACK sent from receiver` or holds HL7 segments (segment lines, including `\r`-joined or JSON-escaped ones, an `MSH` header anywhere, or HL7 v2 as XML) keeps only Mirth's summary line (when it is exactly that) and shows `[receiver acknowledgment withheld; a person can show it with: channelvault profile set <profile> --log-ack]` in place of the rest. Other error text, such as script exceptions and connection errors, is unchanged. In `--json`, each connector has `withheld` (the texts that were replaced) and the document has `logAck`. A person can show acknowledgments for one server with `profile set <name> --log-ack` at a terminal (`--no-log-ack` to undo); it is stored as `logAck` in `profiles.json` and shown by `profile list`. No flag, environment variable or MCP argument turns it on. `docs/agents.md` also notes that `logs server` returns whatever channel scripts write with `logger.*`, which can include patient fields.
- **A Mirth restart no longer reads as every channel losing its tags and dependency links** ([#56](https://github.com/MichaelLeeHobbs/channelvault/issues/56)). Mirth's configuration export includes a channel's own copy of its tags and dependency links (`exportData.channelTags`, `dependentIds` and `dependencyIds` in `channel.json`) only for channels it has read one at a time since it started (seen on 4.5.2). After a restart, every channel exports without them until the Administrator or a push reads it again. So `diff` reported every tagged or linked channel as changed, and successive pulls removed and restored those blocks in every `channel.json`, while the tags and dependencies themselves, in the server-level lists in `server/configuration.json`, never changed. channelvault now rebuilds each channel's copies from the server-level `channelTags` and `channelDependencies` lists whenever it reads the server's configuration, in the shape and order a full export has: `null` when there are none, a lone tag or id on its own, and dependency ids in the order Mirth writes them. A change to the tags or dependencies themselves (a tag added, removed, renamed or recolored, a channel added to or taken out of one, or a dependency added or removed) still shows in `server/configuration.json` and in the channels it touches. The first pull after upgrading adds these blocks to any `channel.json` that was pulled while they were missing, and corrects any copy Mirth had kept from before the server-level list last changed.

## [0.3.0-rc.11] — 2026-12-02

Release candidate, published under the npm `next` tag.

### Added

- **`pull --commit` and `explode --commit`** commit what the command changed in the tree, for scheduled drift jobs ([#40](https://github.com/MichaelLeeHobbs/channelvault/issues/40)). Only the tree's own paths are staged and committed (`server/`, `channels/`, `codeTemplates/`, `channelGroups/`, `channelvault.json`, `.gitignore`); other changes in the repository, staged or not, stay out of the commit. The message names the profile (or host and port), the UTC time and what changed, with the changed channels in the body; `--message` replaces it. Nothing changed means no commit and exit 0. Refused before anything is fetched or written to the tree: without git 2.25 or later (`[git-too-old]`) or git itself (`[git-missing]`), outside a git work tree (`[not-a-repo]`), with uncommitted changes under those paths (`[tree-dirty]`), when git ignores the tree or part of it (`[tree-ignored]`), or when git would commit the env file or `.secrets/` to this repository (`[env-not-ignored]`); the env file and `.secrets/` are never staged. It uses your git identity, hooks and signing; a failing hook is `[commit-failed]` with git's message, and the pulled files stay. No push, branch or merge.
- **`pull --json` and `explode --json`**: one document with the counts, the secrets extracted and stored, notes, and `commit` (the commit's id, or null).
- **`push --deploy-new` and `push --deploy-all`** ([#38](https://github.com/MichaelLeeHobbs/channelvault/issues/38)). `--deploy-new` also deploys the channels the push creates, which plain `--deploy` never did (a new channel isn't deployed when the push is planned). `--deploy-all` redeploys every enabled channel that is deployed now, for a server-wide change such as global scripts; undeployed channels stay down, and so do channels `--pause` holds that the push doesn't change. Both imply `--deploy`, work with `--pause`, and keep its safety model: a status read right before each redeploy, per-channel failures, exit 1 if any deploy failed. Neither combines with `--whole-server` (`[flag-conflict]`). When there is nothing to push, nothing is deployed.
- **`init-vscode <dir>`** writes `.vscode/tasks.json` with VS Code tasks for pull, diff, status, push (plan only), push, push and deploy (`--deploy-new`) and backup ([#39](https://github.com/MichaelLeeHobbs/channelvault/issues/39)). Every task but status asks for the profile, from a list of the saved profiles (preselecting the tree's own when exactly one profile owns it) or as typed text when none is saved. The push tasks never pass `--yes`: they run in their own focused terminal and ask there. A problem matcher puts the first line of `error: [reason] …` and `warning:` messages in the Problems panel. The tasks run `npx --no channelvault` when the nearest `package.json` at or above the workspace depends on channelvault, otherwise `channelvault` (the `.cmd` shims on Windows, which PowerShell's default execution policy allows). `--workspace` puts `.vscode` in a folder above the tree (`[tree-outside-workspace]` when the tree isn't inside it). An existing `tasks.json` is replaced only with `--force` (`[file-exists]`); a `.vscode/settings.json` hiding `.secrets/` is written only when there is none. `--json` reports what was written.
- **Plan hash and `--expect-plan`** on `push` and `channel <action>`, the CLI half of the MCP server ([#41](https://github.com/MichaelLeeHobbs/channelvault/issues/41)). `--plan-only` prints the plan's hash (`planHash` in `--json`); a write given `--expect-plan <hash>` plans again after logging in and refuses `[plan-stale]`, changing nothing, unless the plan still has that hash. For push it covers the plan, the tree's and the server's copy of each resource it writes (all of both with `--whole-server`), the installation and the flags that change the outcome; for `channel`, each channel's current state. The hash is keyed with a per-machine random key (`~/.channelvault/plan-hash.key`, owner-only), since what it covers holds secret values and the hash is printed; a damaged key file is `[plan-key-invalid]`. A malformed hash is `[bad-plan-hash]`. It makes "applied = shown", not "a person approved", and Mirth's lack of a conditional save still leaves a gap after push's last check.
- **`--json` results for real writes**: `push --yes --json` (what was applied, the backup and its undo command, deploy results, the refreshed baseline files, `--pause` outcome), `channel <action> --yes --json` (done, failed, unverified, undo commands) and `backup --json` (the file, never its contents). Under a write's `--json`, the lines for people move to stderr so stdout holds only the document.
- **`channelvault mcp [root]`, an MCP server** for AI agents ([#41](https://github.com/MichaelLeeHobbs/channelvault/issues/41)). Read tools (`status`, `diff`, `push_plan`, `channel_plan`, `profile_list`, `tree_channels`, `tree_libraries`, `logs_server`, `logs_connections`, `logs_events`, `logs_errors`) and three write tools (`push`, `channel_state`, `backup`), each running the CLI's `--json` form. `push` and `channel_state` need the `planHash` their plan tool returned and refuse `[plan-stale]` if the plan changed; every write needs `profile` named explicitly; write tools are annotated destructive and reads read-only. Every `dir` must be inside the root (`[dir-outside-root]`). Results are fenced as data, errors carry the CLI's reason code, and results are scrubbed a second time with saved passwords, `MIRTH_PASS` and env-file values. A read stops after 10 minutes or when the client cancels it; a write always runs to the end, so a push can't stop with channels left paused. `restore` and profile changes stay CLI-only. The README's "MCP server" section has client set-up for Claude Code and Claude Desktop.
- **`docs/agents.md`, a guide for AI agents** working in a configuration repository ([#42](https://github.com/MichaelLeeHobbs/channelvault/issues/42)): the tree and what not to hand-edit, `{{env:NAME}}` placeholders and the files never to read, which commands are safe and which are a person's, the edit, diff, plan, approve loop with the plan hash, the MCP server versus the shell, output and exit codes, logs and patient data, and a table of every reason code with what it means, what to do and whether the agent or a person fixes it. The table is generated from `src/reasons.ts` (`pnpm docs:reasons`); a reason code is now a typed value, so one thrown without a table row doesn't compile, and a test checks the doc against the registry and the registry against what the source throws. An MCP error whose bracketed word is not a known code now keeps it in `message`, with `code: "command-failed"`.
- **`init-agents <dir>`** adds a channelvault section to the repository's `AGENTS.md` (`--file` for another, such as `CLAUDE.md`): the essentials of the guide and a link to it for the installed version, naming the tree and the command to run (`npx --no channelvault` for a local install, as for `init-vscode`). A new file is created and an existing one gets the section appended between `<!-- channelvault:begin … -->` and `<!-- channelvault:end -->` markers; nothing else in the file changes. A file with the section is refused (`[file-exists]`) unless `--force`, which replaces only the section; damaged markers are refused (`[section-markers]`). It also writes `.claude/settings.json` with Claude Code rules denying reads of `.env` and `.env.*` files, `.secrets/`, `.backup/`, the credentials file and `~/.channelvault/backups/`, and the person-only `profile` commands, `restore` and `adopt`, and asking before the MCP write tools, only when there is no settings file (`--no-claude-settings` skips it; the rules to merge are printed otherwise). Markers inside fenced code blocks don't count, the file is replaced atomically (through a link if it is one), and `--file` must stay inside the workspace (`[file-outside-workspace]`). `--workspace` and `--json` work as for `init-vscode`.
- **A disabled channel is never deployed** by any deploy flag. It is checked as it will be after the push when planning, and checked again in the configuration the server reports after the save, and listed in the plan as `not deployed (disabled)`.

### Changed

- **The README's "Using channelvault with an AI agent" section is a pointer** to `docs/agents.md` and `init-agents`, instead of a snippet to copy and adjust.
- **`push --plan-only --json`: `notRedeployed` lists `{ name, reason }` objects** instead of bare names, where `reason` is `not-deployed`, `disabled` or `paused`. `redeploy` also lists the new channels `--deploy-new` would deploy.
- **Tree markers can only name files in the tree's resource folders** (`server/`, `channels/`, `codeTemplates/`, `channelGroups/`). A `{"@file": …}` or `{"@ref": …}` naming the env file, `.secrets/` or `.git` used to be read into the configuration that `push` sends and `diff` compares. `@ref` markers that form a cycle now fail instead of recursing without end.
- **`push --json` and `channel <action> --json` without `--plan-only`** now need `--yes` and print the write's result, instead of failing with `--json needs --plan-only`; without `--yes` they fail with `[flag-conflict]`.

## [0.3.0-rc.10] — 2026-12-01

Release candidate, published under the npm `next` tag.

### Added

- **`logs server|connections|events|errors [dir]`** read the server log, the dashboard connection log, the audit event log, and channels' errored messages, so a push or deploy can be checked without the Administrator ([#45](https://github.com/MichaelLeeHobbs/channelvault/issues/45)). They only read: no typed profile is needed, but the installation check and certificate pinning apply, and `[dir]` only selects the tree's profile. Filters: `--level` (a minimum) and `--grep` for the server log, `--channel` (exact name or id, repeatable) for connections and errors, `--since` (`30m`, `1h`, `2d` or an ISO date-time), `--name` and `--outcome` for events. `logs errors` counts errored messages per channel (default the last 24 hours) and shows each errored connector's error text, never message content. `server` and `connections` take `--follow` (poll every `--interval` seconds, at least 2, until Ctrl+C). Every kind takes `--json` (one document; with `--follow`, one object per line) and `--limit` (default 100, at most 1000, `[bad-limit]`). A missing or disabled log extension is `[log-unavailable]`. Verified against Mirth 3.12.0 and 4.5.2.
- **Log output is redacted**: the connection password whatever its length, the env file's values, credentials in known formats, and credential-named fields and configuration-map values in Mirth's event text (its settings event prints the SMTP password and its configuration-restore event the whole map, in plain text). PHI in log or exception text can't be fully redacted; the README says to review output before sharing it.

## [0.3.0-rc.9] — 2026-11-30

Release candidate, published under the npm `next` tag.

### Added

- **`--help` shows examples for every command** ([#43](https://github.com/MichaelLeeHobbs/channelvault/issues/43)). After the options, each command and subcommand lists two to four real invocations (the common case, a scoped one, and `--plan-only`/`--json` where the command has them), the exit codes where they mean more than success or failure (`diff`: 0 same, 1 differ, 2 error; `channel` actions and `push`: 1 when a channel didn't move or couldn't be resumed; `profile check`: 1 when a profile fails), and a link to the README section. No example shows `--pass` or `--yes`, and a test parses every example against the real commands, so an example can't name a removed flag.

## [0.3.0-rc.8] — 2026-11-30

Release candidate, published under the npm `next` tag.

### Fixed

- **Fewer false-positive secrets on `pull` and `explode`** ([#36](https://github.com/MichaelLeeHobbs/channelvault/issues/36)). The name-based rules (`password = '…'`, `setPassword('…')`) no longer match inside script comments, JSDoc `@example`s and commented-out code included (so `diff` no longer redacts a password in a commented-out line), and skip literals that don't look like a credential: sample values such as `changeit`, `changeme`, `password`, `xxxx` or `<password>`, values with no letter or digit, and values made mostly of whitespace and escapes, such as a `'\n     =>'` log separator. The format rules (private keys, AWS keys, JWTs, GitHub and Slack tokens, URL credentials, `Authorization` headers) still match in comments. A false positive extracted by an earlier version stays in the tree; the README says how to undo one.
- **"also appears in plain text" warnings cover credentials only, one line each.** They are checked for credential variables (named like a password, pass, token, key or credential, optionally followed by a number or an environment such as `_PROD`, including configuration-map keys named that way), not every configuration-map value, so a host or IP used in a hundred channels no longer warns. Repeats collapse to one line per variable with a count and the first three places.

### Added

- `channelvault.allow.json` takes an `echo` list, `{ "echo": [{ "name": "CONFIG_MAP__…", "note": "why" }] }`, that silences the plain-text warning for those variables. An entry without a `name`, or an allow file that is not a JSON object, is refused with `[allow-invalid]`.

## [0.3.0-rc.7] — 2026-11-30

Release candidate, published under the npm `next` tag.

### Added

- **`channel pause|resume|stop|start <dir> <channel...>`** change channels' runtime state on the server ([#34](https://github.com/MichaelLeeHobbs/channelvault/issues/34)). Channels are named by exact name or id; a name matching no channel or several is refused (`[channel-unknown]`, `[channel-ambiguous]`). They follow push's safety model: the tree's installation binding, a typed `--profile`, and a prompt unless `--yes`. Channels already in the target state, not deployed, or needing another action are skipped and listed; one in transition is refused (`[channel-busy]`). The state is read back afterwards, since Mirth answers success even when it changed nothing, and an undo command reverses exactly what changed. `--plan-only` (with `--json`) lists each channel's current and target state.
- **`push --pause <channel>`** (repeatable) pauses the named channels right before the push writes, and resumes them after the push and any redeploy, also when the push fails. It refuses a channel the push redeploys, and `--whole-server --deploy`, since a redeploy starts the channel again at once. A channel it can't resume is reported with the command that resumes it, and the push exits 1. With `--plan-only` it shows what it would pause (`pause` in `--json`).

## [0.3.0-rc.6] — 2026-11-27

Release candidate, published under the npm `next` tag.

### Security

- **Configuration-map values that Mirth returns as booleans or numbers are now secrets too** ([#30](https://github.com/MichaelLeeHobbs/channelvault/issues/30)). Mirth's JSON answers a stored value such as `true` or `1234` as a JSON boolean or number, and `pull` used to write those into `server/configuration.json` as literals, so a numeric PIN or password landed in git. A key Mirth answers as a number or boolean (`8443`) had the same problem for its value, whatever that value's type, and could not be named in `push --config-map-key`. They now become `{{env:CONFIG_MAP__…}}` placeholders with the value in the env file, `diff` redacts them, and a key push followed by `diff` is clean without a re-pull. Re-pull a tree pulled before this change to move such values out of it, and check your git history for any that were committed.

### Added

- **`profile set <name>`** changes a saved profile's `--dotenv`, `--user` or `--port` without hand-editing `profiles.json` ([#29](https://github.com/MichaelLeeHobbs/channelvault/issues/29)). It runs only at a terminal, checks the env file as `profile add` does, logs in before saving a new user (asking for its password) or port, and never changes `serverId` or the TLS pin.
- **`profile remove <name>`** removes a profile and its line in the credentials file after you confirm, at a terminal. The profile's env file is kept.

### Changed

- `profile add` and `profile set` refuse a `--dotenv` that git would commit (inside a repository and not ignored, including in a folder that doesn't exist yet) or that is a folder; `[profile-invalid]`.
- The `[profile-exists]` hint names `profile set` and `profile remove` instead of editing `profiles.json`. `diff`'s `[env-missing]`/`[env-incomplete]` hint names `profile set <name> --dotenv`, and a `pull` with a profile that has no `dotenv` into a tree with no `.env` says so and names the same command.

## [0.3.0-rc.5] — 2026-11-27

Release candidate, published under the npm `next` tag.

### Added

- **`push --config-map-key <name>`** (repeatable) pushes named configuration-map keys without `--whole-server` ([#24](https://github.com/MichaelLeeHobbs/channelvault/issues/24)). Alone it pushes only those keys; with `--channel`, `--library` or `--global-scripts` it pushes them too. The plan lists each key, never its value. The push backs up first (the undo includes `--overwrite-config-map`), reads the server's map again right before the save, keeps every other key as the server holds it, saves the keys before any channel, and checks the map afterwards. A named key edited, created or deleted on the server since the last pull is refused unless `--force`; removing a key needs `--allow-deletes`.
- `pull`, `adopt` and `push --whole-server --overwrite-config-map` record a hash of each configuration-map key per installation in `~/.channelvault/config-map-baselines/` (owner-only, outside the tree; never the value). Without one on this machine a key push is refused until a pull or adopt (or `--force`).

### Changed

- `diff` and a plain scoped `push` compare the configuration map by key: Mirth returns it in its own order, so a key added anywhere but last no longer reads as a difference after it is pushed.

### Fixed

- **`diff` no longer reports every secret as drifted when the checkout has no env file.** When a placeholder compared with the server can't be filled from the env file or the environment, `diff` exits 2 (was 1): `[env-missing]` names the env file it looked for, `[env-incomplete]` names the variables an existing env file lacks, and both suggest `--dotenv` or a profile `dotenv`. Placeholders used only by resources the server doesn't have yet are named in a note and don't stop the diff. A scheduled drift check now reads "can't compare secrets" instead of "differences found" ([#26](https://github.com/MichaelLeeHobbs/channelvault/issues/26)).

## [0.3.0-rc.4] — 2026-11-27

Release candidate, published under the npm `next` tag.

### Added

- **Connection profiles.** `~/.channelvault/profiles.json` names each server's host, port, user, TLS pin, installation and env file, with no secrets; `~/.channelvault/credentials` holds the passwords, owner-only. A command takes its connection from exactly one source, in order: `--profile`, the login flags, `MIRTH_PROFILE`, `MIRTH_HOST`, then the profile whose installation matches the tree. So any checkout or worktree, and an agent's fresh shell, reaches the right server without flags, and two servers are told apart by their installation ID. See the README's "Connection profiles".
- `profile list`, `profile add`, `profile set-password`, `profile check` and `profile repin`. `add`, `set-password` and `repin` run only at a terminal; passwords need 8 characters and are never echoed.
- **TLS certificate pinning.** A profile pins its server certificate's SHA-256 fingerprint, checked during the handshake: on a mismatch the connection closes before anything (including the login) is sent. `--tls-fingerprint` / `MIRTH_TLS_FINGERPRINT` do the same without a profile. When a certificate is untrusted, the hint now prints the fingerprint it presents and suggests pinning it before `--insecure`.
- Live commands print one `connection:` line on stderr after verifying the server: the profile, URL, user, installation, how the connection was chosen, where the password came from, the TLS mode and the env file. `diff --json` and `push --plan-only --json` gain `serverId` and `connection`; `status --json` gains `serverId` and, without connecting, which profile a read would use and whether its password is configured.
- Errors carry a reason code, as `error: [reason] message`.
- A profile's `dotenv` serves every checkout of its trees when a tree has no `.env` of its own; a different local `.env` is refused rather than guessed between.
- `AGENTS.md` with the repository's conventions for coding agents.

### Changed

- **Real writes need a typed profile.** `push` (without `--plan-only`), `restore` and `adopt` refuse a profile chosen by the tree's installation; `MIRTH_PROFILE` selects one only when the write is confirmed at a terminal. Printed undo commands use `--profile <name>`.
- **`adopt` (without `--plan-only`) needs `--profile` or `--host` typed**, since it rebinds the tree; `MIRTH_*` alone is refused with `[connection-not-typed]`. Scripts that adopted with only `MIRTH_*` set must add `--host`.
- `--port`, `--user` or `--pass` typed without `--host` count as the `MIRTH_HOST` source, with its checks; without `MIRTH_HOST` they are refused.
- **A typed `--host` no longer borrows `MIRTH_PORT`, `MIRTH_USER` or `MIRTH_PASS` exported for a different `MIRTH_HOST`**: the command stops with `[env-conflict]` instead of sending one server's password to another. Type the matching login flags, or use a profile.
- `MIRTH_HOST` is refused when the tree, or the server that answers, belongs to a profile, which catches a stale shell variable.
- `insecure` and plain http are refused in a profile for any host but loopback, and a typed `--insecure` beside a pin is refused.
- An empty `MIRTH_*` variable counts as unset.

### Fixed

- `pull` refused nothing when the server was another installation than the tree's: a stale `MIRTH_HOST` could rewrite one server's tree as another's, and its next push would then pass the installation check. It now refuses (`[installation-mismatch]`), whichever way the connection was chosen.
- `diff` against another installation printed a whole-server difference; it now refuses with exit 2.
- The connection password was never redacted from output. It is now removed from error text, and when it has 8 or more characters, from every line on stdout and stderr.
- Recovering an interrupted pull whose env file is a profile's no longer needs the original `--dotenv`, and a pull locks a profile env file outside the tree so two worktrees cannot write it at once. Other commands refuse to read that file while a pull elsewhere is replacing it (`[env-busy]`).

## [0.3.0-rc.3] — 2026-11-27

Release candidate, published under the npm `next` tag.

### Changed

- **Backups default to `~/.channelvault/backups`** (or `$CHANNELVAULT_CONFIG_DIR/backups`), shared by every checkout and worktree, instead of `./.backup` in the current directory. A push run from a git worktree used to leave its undo file in that worktree, where it disappeared with the worktree, and one server's backups ended up scattered across checkouts. The manifest still keeps servers apart. `--backup-dir` still overrides the folder. When the new folder has no backup of the server and `./.backup` does, restore says so. The newest 10 backups per server are now kept across all checkouts together. CI, or anything else with a throwaway or read-only home folder, should pass `--backup-dir` or set `CHANNELVAULT_CONFIG_DIR`. Two pushes that back up the same folder at the same moment can race on its manifest.

### Added

- `restore --export-broken`, for a server that cannot export its configuration (HTTP 500, as after a pushed template held U+FFFE on Mirth 4.5.0). It restores a backup taken from this installation without a preview, an undo backup or a version check, after you type the installation ID (or pass `--yes`). It verifies the result once the export works again, and refuses to run unless the export answers HTTP 500 (a working export, a proxy timeout or a dropped connection all refuse). A plain restore that cannot read the current configuration now names this flag, and so does the message after a push whose read-back failed. It has not yet been tried against a real server with a broken export.
- After a push, channelvault names the tree files to commit with the change (the refreshed revisions and `channelvault.json`).

### Fixed

- `diff`'s note about newer revisions on the server names `adopt` as well as `pull`, since adopt refreshes the baseline when the content already matches.
- The client never follows an HTTP redirect. A server (or anything answering on its address) that redirected the login would get the username and password re-sent to wherever it pointed, even over plain http. A redirect is now an error naming only the target's origin.
- README: the promotion steps no longer say the destination's login comes from `--dotenv`. The env file only fills the tree's placeholders; the login comes from `MIRTH_*` or the connection flags.

## [0.3.0-rc.2] — 2026-11-27

Release candidate, published under the npm `next` tag.

### Fixed

- `push` and `restore` refuse a configuration holding a character XML 1.0 forbids (C0 controls other than tab and line breaks, U+FFFE, U+FFFF, unpaired surrogates) before the backup and before any save, naming the resource, the line and column, and the tree file. Mirth saves such a character, but then cannot export its configuration (HTTP 500), so every later pull, diff, push and restore fails until the resource is fixed in the Administrator. `push --plan-only` lists it under what would stop the push, `diff` and `status` warn about it, and `status --json` lists it as `xmlForbiddenChars`.
- A scoped `push --deploy` redeploys the channels it saved even when refreshing the local sync baseline afterwards fails, then reports that failure. When the server cannot export its configuration, each saved channel and code template is read back on its own first, and one changed again on the server is not redeployed; saved libraries and global scripts cannot be read singly and are reported as unchecked. When it does not redeploy (a save failed, or a pushed resource changed again on the server), it names the channels it did not redeploy. When the server cannot export its configuration after a push, the message says that restore and the printed undo command fail too until the server is fixed.

## [0.3.0-rc.1] — 2026-11-27

Release candidate, published under the npm `next` tag.

### Changed

- **A tree is bound to the server installation it was pulled from.** `pull` records Mirth's installation ID, and `push` refuses a tree from a different or unknown installation, even with `--force`: revision numbers from another server say nothing about this one. A tree pulled with an earlier version has no installation ID, so it needs a fresh pull (with a merge) or `adopt` before its next push. The ID is taken as Mirth gives it: a generated UUID, or any one-line name an admin set in `appdata/server.id` (such as `mirth-prod`), up to 255 characters. A pull whose installation changes while it reads the server is refused.
- Configuration-map entries are addressed by key, not position (see Fixed). An entry in `channelvault.allow.json` that allowed a finding in a configuration-map field (such as an entry's comment) no longer matches and must be added again.
- A scoped push reports the channels it redeployed, skipped and failed to redeploy separately, and refuses a redeploy whose deployment status it cannot read.
- Tree commands hold a lock on the tree, so two commands cannot change it at once.

### Added

- `adopt <dir>`: makes a reviewed tree the baseline for another server (promotion) without writing to that server. It keeps the tree's content and placeholders, takes the destination's revisions, leaves destination-only resources alone, and has `--plan-only` and a confirmation.
- `implode` and `push` pick up new channel, library and channel-group directories without a hand-edit to `server/configuration.json`, including renamed directories. Incomplete new resources and copied ids are refused.
- README: a short procedure for the first production use.

### Fixed

- `pull` and `explode` keep the previous tree until its replacement is complete, and an interrupted run is recovered (from a journal) before the next command reads the tree.
- `push` and `restore` recheck each resource just before writing or deleting it, and recheck the whole server after taking the backup, so edits made on the server meanwhile are refused instead of overwritten. A scoped push rechecks each channel's deployment just before redeploying it, so a channel an operator undeployed stays undeployed.
- Saving the code template library list no longer unassigns templates created on the server since the pull; deleting a library that holds such templates is refused.
- A live configuration that is empty or not shaped like one (an HTTP 200 carrying an error) is refused instead of replacing a healthy tree or feeding a push plan.
- The printed undo command after a push or restore is complete: it keeps the connection and TLS options and the backup directory, repeats `--overwrite-config-map` when it was used, and quotes arguments for the shell. `--overwrite-config-map` is refused on a scoped push.
- `diff` and the push plan compare a code template's context types as a set (Mirth lists them in a different order on each server), and treat a channel's tags and dependency links as the same whether null or absent. A tree pulled from one server no longer shows every library and channel as modified against another.
- A re-pull no longer gives configuration-map entries each other's placeholders after an earlier entry is removed from the server. Entries were addressed by position, so each one after the removed entry inherited its neighbour's placeholder name (the values in the env file stayed with the right entry). Entries are now addressed by key. A tree pulled with an affected version keeps the wrong names on re-pull: pull it into a fresh directory to regenerate them.

## [0.2.1] — 2026-09-29

### Fixed

- `diff` compares content: revision numbers and timestamps, which Mirth bumps on any save or restore, no longer count as differences; `diff --json` lists them as `staleRevisions`.
- Channels whose names collide once made into directory names (`Lab Feed`, `LAB FEED`) keep their directories when the server lists them in another order, as it does after a restore.
- `push` no longer refuses to update one of two channels that already share a name on the server (Mirth allows `Lab Feed` beside `LAB FEED`); only a new name or a rename is checked.

### Added

- Tests on a production-shaped synthetic mesh (on real Mirth 4.5.2 too) and on 36 public exports from Mirth 3.0 to OIE 4.6.

## [0.2.0] — 2026-09-29

### Added

- `--json` for `status`, `diff` and `push --plan-only`: one JSON document on stdout for scripts, CI and AI agents.
- `push --plan-only`: the plan and what would stop it, without a prompt, a backup or any change.
- README: a copy-paste guide for using channelvault with an AI agent.

## [0.1.0] — 2026-09-25

First release. Tested against Mirth Connect 4.5.2; the offline round trip is also tested on Mirth 3.8 and 4.0.1 exports.

### Added

- `explode` / `implode`: a Mirth backup XML to a git-friendly tree and back, losslessly. Channel config is stored as JSON; every transformer, filter, connector and code-template script is its own `.js` file.
- `pull`, `push`, `diff`, `status` against a live server over its REST API.
- Scoped `push`: only the channels, code templates, libraries and global scripts that changed, one resource at a time, after a preview and confirmation. Conflicts with server-side edits, deletions and duplicate ids are refused unless you opt in; `--deploy` redeploys only channels that are deployed now. `--whole-server` replaces the entire configuration.
- Secrets: credentials and configuration-map values become `{{env:NAME}}` placeholders with their values in a git-ignored `.env`. Secrets inside values (URLs, connection strings, headers, scripts, keys, tokens) block `pull`/`explode` until they are extracted (`--extract-secrets`) or allowed.
- `backup` / `restore`: the server's own configuration XML saved as `.backup/<server>-<UTC time>.xml`, identified by Mirth's server ID, restored with a preview, an undo backup and a version check. `push` backs up first unless `--no-backup`.
- `diff` exits 0 when the tree matches the server, 1 when it differs, 2 on error.

[1.0.0]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v1.0.0
[0.3.0-rc.15]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.15
[0.3.0-rc.14]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.14
[0.3.0-rc.13]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.13
[0.3.0-rc.12]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.12
[0.3.0-rc.11]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.11
[0.3.0-rc.10]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.10
[0.3.0-rc.9]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.9
[0.3.0-rc.8]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.8
[0.3.0-rc.7]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.7
[0.3.0-rc.6]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.6
[0.3.0-rc.5]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.5
[0.3.0-rc.4]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.4
[0.3.0-rc.3]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.3
[0.3.0-rc.2]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.2
[0.3.0-rc.1]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.3.0-rc.1
[0.2.1]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.2.1
[0.2.0]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.2.0
[0.1.0]: https://github.com/MichaelLeeHobbs/channelvault/releases/tag/v0.1.0
