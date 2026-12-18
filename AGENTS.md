# channelvault: notes for coding agents

A Node CLI (TypeScript, ESM) that pulls, pushes, diffs, backs up and restores Mirth Connect configurations. `README.md` is the user contract; read the section for whatever you change.

## Checks

`pnpm typecheck`, `pnpm lint`, `pnpm test` (about a minute; CLI tests spawn real processes), `pnpm build`. CI runs them on Windows and Linux with Node 20.18.1, 22 and 24, so paths, line endings and file modes must work on both.

## Conventions

- **Pure JavaScript dependencies only.** No native addons, no postinstall builds: the CLI must install anywhere Node runs.
- **Reuse the shared helpers before writing one.** Check these first, and extend one with a parameter rather than writing a near-copy:
  - `src/json.ts`: `readJson(file)` (names the file in a parse error), `parseJson`.
  - `src/secrets/envfile.ts`: `readEnvFile(file)` (missing file is `{}`, never the process environment), `updateEnvFile(file, updates)` (rewrites only the lines it touches, atomic, owner-only; a null value removes the name), `formatValue`.
  - `src/secrets/scrub.ts`: `scrub(text, secrets)` (each value and its JSON-, XML- and URL-encoded forms), `serverTextSecrets(password, env)` (what to scrub from text the server wrote), `redactServerText(text, secrets)` (scrub plus the credential format rules; for logs and exception text).
  - `src/client/shape.ts`: `elementsOf` (Mirth's lone-item-as-object lists), `wrapped(json, key, what)`, `num(v)` (a number or digit string, else null). `src/client/logs.ts` parses the log, event and message responses.
  - `src/logs.ts`: `parseLimit` (default 100, max 1000), `parseSince`, `parseInterval`, `redactDeep(value, secrets)`, and the `logs` text formatters.
  - `src/stats.ts`: `askDated(ask)` (asks again after a 404 or 500), `checkedCount({ count, stored, since })` (that, and counts again when the count doesn't agree with the stored messages, read by position without a date), `windowCount(evidence)` (the same for messages received in a window, or why a zero can't be proven). Mirth 4.5.2 misreads dates when requests that carry one overlap, most often as one before every stored message, and can do so many times in a row. So send dated requests one at a time, never trust any count from `countMessages` with `since` without `checkedCount` or `windowCount`, and never take a repeated answer as proof. Where the newest items answer the question, send no date and filter what comes back, as `getEvents` does.
  - `src/reasons.ts`: `REASONS` and `MCP_REASONS` (every reason code: what it means, the fix, and whether an agent or a person acts), `ReasonCode`, `isReasonCode`. A new code needs an entry, or it doesn't compile; then run `pnpm docs:reasons` to regenerate the tables in `docs/agents.md`.
  - `src/init.ts` (for `init-*` commands): `cliCommand(workspace)` (`npx --no channelvault` for a local install), `initFolders(dir, workspace, why)`, `relativeTree`, `writeJsonIfAbsent(file, value)` (never replaces). `src/agents.ts`: `markedRange` / `mergeSection` / `replaceMarked` for a `<!-- name:begin … -->` / `<!-- name:end -->` section in a file a person owns.
  - `src/backup/index.ts`: `writePrivate(file, text)` (owner-only, atomic rename).
  - `src/unordered.ts`: `withSortedSets(config)` (sorts the listed fields Mirth holds unordered, in the live or XML shape), `withSortedContexts(template)`. Apply it to every read that is written to the tree or compared with it; add a field only when it is seen churning, with a test.
  - `src/paths.ts`: `samePath(a, b)` (case-insensitive on Windows), `isWithin(child, parent)`, `resolvedPath(p)`, `canonical(p)` (follows links, including dangling ones).
  - `src/profiles.ts`: `configDir()` (honours `CHANNELVAULT_CONFIG_DIR`), `loadProfiles`, `readCredentials`, `setCredential`, `removeCredential`, `normalizeFingerprint`, `isLoopback`.
  - `src/git.ts`: `gitWouldCommit(file)` (not ignored, or tracked), `committable(cwd, files)` (the same for many files in one git process; ask this way when there are several), `workTree(dir)` (top folder and the dir's prefix; null outside a repository), `changedPaths(cwd, pathspecs)` (porcelain `-z`, from the repository root), `commitPaths(top, paths, message)` (commits only those paths; user's hooks run), `nearestExisting(p)`. Pathspecs are literal: channel folder names can hold `[` or `*`.
  - `src/connection.ts`: `resolveConnection(input)` is the only place a connection is chosen; it is pure, so test new rules in `test/connection.select.test.ts`.
  - `src/channelState.ts`: `resolveChannels(names, idsAndNames)` (exact name or id, one match each), `planStateChange`, `undoSteps`; pure, tested in `test/channelState.test.ts`.
  - In `src/cli.ts`: `fail(message, reason?, hint?)`, `connectionArgs(conn)` (shell-quoted options for a printed command), `applyState` (acts, then reads states back: Mirth answers 204 even when it changed nothing), `readMeta(root)`, `selectConnection`, `withClient(conn, fn)`, `envFileFor(root, flags, conn)`, `workTreeOf(dir)` (`workTree`, asked once per folder per command), `rememberSecret`, `scrubKnown` (scrubs what `rememberSecret` registered), `channelsOnServer(client, names)` (resolves `--channel`-style names, failing with their reason codes), `assertTreeInstallation`.
- **Errors.** User-facing errors go through `fail(message, reason, hint?)`; a reason is a short kebab-case code printed as `error: [reason] message` that agents route on, so keep existing codes stable. MCP callers see the message too, so a refusal an MCP tool can reach names no flag in its message: put what to type at the CLI in `hint` (printed as `hint: …`, dropped by MCP), and give the reason an `mcp` fix in `src/reasons.ts` when its `fix` names a flag or CLI command. `test/mcp.test.ts` checks the reachable refusals; add a call there for a new one. Never suggest `--pass`, never echo a file's contents (a JSON parse error can quote a password), and never print the connection password: `rememberSecret` registers values that `scrubKnown` removes.
- **One connection per command.** Commands resolve their connection once with `selectConnection`, then take the `Connection` everywhere (backups, undo commands, banners); nothing rebuilds a target from flags. Writes pass `{ write: true }`.
- **Safety before convenience.** Checks that protect a server (installation binding, conflicts, deletions, the typed-profile rule for writes) run before anything is written and are not bypassed by `--force` unless the flag's help says so.
- **Comments state a reason** the code can't (an outside fact, a caller rule, a deliberate oddity), never what the code does.

## Tests

- CLI behaviour: spawn the CLI with `runCli` / `startCli` from `test/helpers/cli.ts` against `startFakeMirth` from `test/helpers/fakeMirth.ts`. `startCli(args, env, true)` passes the terminal check, so a test can answer prompts on stdin. `messageStore(channelId, messages, readDateAs?)` answers a channel's message reads and counts as Mirth does, and can misread their dates.
- To check a command line against the real program without running it (help examples, generated tasks), use `loadProgram` and `parseArgs` / `parseExample` from `test/helpers/program.ts`.
- `test/setup.ts` points `CHANNELVAULT_CONFIG_DIR` at a temporary folder for every test file, so no test touches the real `~/.channelvault`. A test that needs its own profiles passes its own `CHANNELVAULT_CONFIG_DIR` and blanks `MIRTH_*` (see `test/cli.profile.test.ts`).
- Pure logic gets pure unit tests; prefer a test whose name states the reason over a comment.

## Releases

Version in `package.json`, an entry in `CHANGELOG.md`, merge to `main`, then tag `v<version>` on the merge commit; the publish workflow releases a prerelease (`1.1.0-rc.1`) under the npm `next` tag and any other version under `latest`. Since 1.0.0 the version follows semver for the CLI's commands and flags, `--json` output, reason codes, MCP tools and the package's exports: removing or changing one is a major version. Merging and tagging need the maintainer's yes.
