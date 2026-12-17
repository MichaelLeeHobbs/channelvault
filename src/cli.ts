#!/usr/bin/env node
/**
 * channelvault CLI — git-style pull/push/diff for Mirth Connect.
 *
 *   channelvault explode <backup.xml> <dir>   XML  -> tree
 *   channelvault implode <dir> <backup.xml>   tree -> XML
 *   channelvault pull <dir>                    live server -> tree
 *   channelvault push <dir>                    tree -> live server
 *   channelvault diff <dir>                    tree vs live server
 *   channelvault status <dir>                  summary of the working tree
 */

import { spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { Command, CommanderError, Option } from 'commander';

import { createExplodeEngine } from './explode/index.js';
import { withSortedSets } from './unordered.js';
import { XmlConfigAdapter } from './xml/index.js';
import type { MirthClientExt } from './client/index.js';
import type { ErroredMessage, ServerLogItem } from './client/logs.js';
import {
  atLeast, DEFAULT_ERRORS_SINCE, ERRORS_PAGE, DEFAULT_INTERVAL_S, eventLevels, formatChannelErrors, formatConnectionItem, formatEvent, formatServerItem, formatUnknownErrors, LEVELS,
  matchesGrep, MAX_INTERVAL_S, MAX_LIMIT, MIN_INTERVAL_S, OUTCOMES, parseInterval, parseLimit, parseSince, redactDeep, DEFAULT_LIMIT, type ChannelErrors, type Level, type UnknownErrors,
} from './logs.js';
import { askDated, checkedCount, DATED_ATTEMPTS, formatStats, formatZeroOnly, isDeployed, statsRow, storageModeOf, windowCount, type StatsRow } from './stats.js';
import { connectionJson, describeConnection, profileOwning, profilesFor, resolveConnection, urlOf, type Connection, type ConnectionFlags } from './connection.js';
import {
  credentialsFile, formatFingerprint, isLoopback, loadProfiles, normalizeFingerprint, PROFILE_NAME, profileProblems, profilesFile,
  readCredentials, ReasonError, removeCredential, saveProfiles, setCredential, type Profile, type Profiles,
} from './profiles.js';
import { changedPaths, commitPaths, committable, describeTreeChange, gitVersion, gitWouldCommit, ignoredPaths, MIN_GIT, nearestExisting, workTree } from './git.js';
import { canonical, isWithin, resolvedPath, samePath } from './paths.js';
import {
  adoptTarget,
  changedSince,
  channelsOf,
  knownAfterPush,
  librariesOf,
  savedChangeMatches,
  knownFrom,
  newerOnServer,
  normalizeEolDeep,
  withoutVolatile,
  planDeploys,
  planPush,
  resourceIds,
  sameServerConfig,
  type Change,
  type DeployPlan,
  type Known,
  type NotDeployedReason,
  type Plan,
  type Scope,
} from './push/index.js';
import { applyPlan, deployChannels, refreshRevisions } from './push/apply.js';
import { PLAN_HASH, planHash, planHashKey, scopedResources, wholeServerResources } from './push/planHash.js';
import {
  baselineAfterPush,
  configMapBaseline,
  configMapMoved,
  configMapOf,
  mergeConfigMap,
  otherDifferingKeys,
  planConfigMap,
  sameEntry,
  UnknownConfigMapKey,
  withSortedConfigMap,
  type ConfigMapBaseline,
  type ConfigMapChange,
  type ConfigMapPlan,
} from './push/configMap.js';
import { readConfigMapBaseline, writeConfigMapBaseline } from './configMapBaselines.js';
import {
  ChannelNameError, isSettled, planStateChange, resolveChannels, STATE_ACTIONS, UNDEPLOYED, undoSteps, type ChannelRef, type StateAction, type StatePlan, type StateRow,
} from './channelState.js';
import { configMapKeyOf, placeholderNames, placeholderUse, redactKnownSecrets, render, templatize } from './secrets/index.js';
import { backupEnvFile, ensureEnvIgnored, readEnvFile, updateEnvFile } from './secrets/envfile.js';
import { findEchoes, formatEchoes, formatFindings, scanSecrets, type AllowEntry } from './secrets/detect.js';
import { scrub, serverTextSecrets } from './secrets/scrub.js';
import { backupName, backupsOf, compareVersions, configuredName, DEFAULT_KEEP, defaultBackupDir, LEGACY_BACKUP_DIR, MANIFEST, numericVersion, originOf, originsIn, saveBackup, writePrivate } from './backup/index.js';
import { addExamples } from './helpExamples.js';
import { readJson } from './json.js';
import type { ReasonCode } from './reasons.js';
import { shellArgument } from './shell.js';
import { AGENTS_SECTION, agentsSection, claudeSettings, guideUrl, mergeSection } from './agents.js';
import { cliCommand, initFolders, relativeTree, writeJsonIfAbsent } from './init.js';
import { treeArg, VSCODE_SETTINGS, vscodeTasks } from './vscode.js';
import { forbiddenXmlChars, xmlSafetyProblem } from './xml/chars.js';
import type { ApiError, CanonicalConfig, ClientConfig, Json } from './types.js';
import { JOURNAL, lockTree, MANAGED_DIRS, pendingEnvFile, recoverTree, replaceTree, STAGING_DIR, treeFiles } from './tree/transaction.js';

const engine = createExplodeEngine();
const xml = new XmlConfigAdapter();

/** From package.json, one level up from both src/cli.ts and dist/cli.js. */
const VERSION = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

// --- helpers --------------------------------------------------------------

/** A user-facing error: printed without a stack trace, with its reason code when it has one. */
class CliError extends ReasonError {}

/**
 * Abort the command. Throws rather than calling process.exit so open
 * connections close first; exiting while undici sockets are closing crashes
 * Node on Windows with a libuv assertion.
 */
function fail(message: string, reason?: ReasonCode, hint?: string): never {
  throw new CliError(message, reason, hint);
}

/** Exit status for an error. `diff` uses 2, because its 1 means "differences found". */
let errorExitCode = 1;

/**
 * Recursive-remove options. `maxRetries` is essential on Windows, where a
 * recursive delete can transiently fail with EBUSY/ENOTEMPTY/EPERM while the OS
 * releases just-closed handles; `fs.rm` retries those specific errors.
 */
const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;

function addConnectionFlags(cmd: Command): Command {
  return cmd
    .option('--profile <name>', 'saved connection profile (env MIRTH_PROFILE); see `channelvault profile list`')
    .option('--host <host>', 'Mirth server host (env MIRTH_HOST)')
    .option('--port <port>', 'Mirth server port (env MIRTH_PORT)')
    .option('--user <user>', 'username (env MIRTH_USER)')
    .option('--pass <pass>', 'password (env MIRTH_PASS)')
    .option('--tls-fingerprint <sha256>', 'accept only the server certificate with this SHA-256 fingerprint (env MIRTH_TLS_FINGERPRINT)')
    .option('--insecure', 'turn TLS certificate verification off (prefer --tls-fingerprint)', false)
    .option('--no-https', 'use http instead of https');
}

function clientConfigOf(conn: Connection): ClientConfig {
  return {
    host: conn.host,
    port: conn.port,
    username: conn.user,
    password: conn.password,
    https: conn.https,
    disableTlsCheck: conn.insecure,
    ...(conn.tlsFingerprint ? { tlsFingerprint: conn.tlsFingerprint } : {}),
    // Opt-in: error bodies can echo credentials (see `scrub`, applied to all output).
    includeResponseBodies: Boolean(process.env.CHANNELVAULT_DEBUG),
  };
}

/** The connection in use, for the error hints printed after a failure. */
let activeConnection: Connection | undefined;
let loadedProfiles: Profiles = {};

/**
 * Resolve this command's connection once, before anything connects. `root`
 * is the tree whose committed serverId can select a profile and must match an
 * explicit one; `write` applies the typed-profile rule for real writes.
 */
async function selectConnection(root: string | undefined, flags: ConnectionFlags & { yes?: boolean }, opts: { write?: boolean; explicit?: boolean } = {}): Promise<Connection> {
  loadedProfiles = await loadProfiles();
  const meta = root ? await readMeta(root) : null;
  const conn = resolveConnection({
    flags,
    env: process.env,
    profiles: loadedProfiles,
    credentials: await readCredentials(),
    ...(meta?.serverId ? { treeServerId: meta.serverId } : {}),
    write: opts.write === true,
    yes: flags.yes === true,
    explicit: opts.explicit === true,
  });
  rememberSecret(conn.password, { stdout: true });
  activeConnection = conn;
  return conn;
}

/** For people: the URL, and the profile when one was used. */
function targetOf(conn: Connection): string {
  return conn.profile ? `${urlOf(conn)} (profile ${conn.profile})` : urlOf(conn);
}

// Loaded on first use: undici and tough-cookie are most of what a command that never talks to a server would load (issue #87).
const mirthClient = () => import('./client/index.js');

/**
 * Log in, verify which installation answered, and print where the command is
 * going (stderr; under --json it goes into the document instead).
 */
async function withClient<T>(
  conn: Connection,
  fn: (client: MirthClientExt, serverId: string) => Promise<T>,
  opts: { envFile?: string; quiet?: boolean } = {},
): Promise<T> {
  const client = (await mirthClient()).createMirthClient(clientConfigOf(conn));
  try {
    await client.login();
    const serverId = await client.getServerId();
    if (conn.serverId && serverId !== conn.serverId) {
      fail(`profile ${conn.profile} is installation ${conn.serverId}, but ${urlOf(conn)} answered as installation ${serverId}; nothing was done. ` +
        'If the server was reinstalled, check it with the administrator and update the profile', 'server-mismatch');
    }
    const owner = conn.source === 'env' ? profileOwning(loadedProfiles, serverId) : undefined;
    if (owner) fail(`MIRTH_HOST reaches installation ${serverId}, which is profile ${owner}; nothing was done`, 'env-shadowed', `use --profile ${owner}, or unset MIRTH_HOST`);
    if (!opts.quiet) process.stderr.write(`${describeConnection(conn, serverId, opts.envFile)}\n`);
    return await fn(client, serverId);
  } finally {
    await client.logout().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}

// --- JSON output --------------------------------------------------------------

interface JsonFlags {
  json?: boolean;
}

/**
 * `--json`: one JSON document on stdout, for scripts and agents. Errors still
 * go to stderr with the command's exit code; notes move into the document.
 */
function addJsonFlag(cmd: Command): Command {
  return cmd.option('--json', 'print the result as one JSON document on stdout', false);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** Under a write's --json, stdout carries only the document, so the lines people read move to stderr. */
let humanOut: NodeJS.WritableStream = process.stdout;

function say(text: string): void {
  humanOut.write(text);
}

/** A write's --json and --expect-plan, checked before anything connects. `command` is `push` or `channel <action>`. */
function writeJsonFlags(flags: JsonFlags & { planOnly?: boolean; yes?: boolean; expectPlan?: string }, command: string): void {
  if (flags.json && !flags.planOnly && !flags.yes) fail(`--json needs --plan-only, or --yes for the write: a prompt would mix with the document`, 'flag-conflict');
  if (flags.expectPlan !== undefined) {
    if (flags.planOnly) fail('--expect-plan is for the write; --plan-only prints the plan hash to pass it', 'flag-conflict');
    if (!PLAN_HASH.test(flags.expectPlan)) fail('the plan hash is not a 64-character planHash; nothing was changed', 'bad-plan-hash', `pass the planHash that \`${command} --plan-only\` prints as --expect-plan, unchanged`);
  }
  if (flags.json && !flags.planOnly) humanOut = process.stderr;
}

/** Refuse a write whose plan is not the one reviewed. */
function assertExpectedPlan(expected: string | undefined, actual: string, command: string): void {
  if (expected === undefined || expected === actual) return;
  fail(`the plan is not the one reviewed (expected ${expected}, now ${actual}); nothing was changed. The tree, the server or the options changed since, or it was planned on another machine`, 'plan-stale',
    `run the same ${command} command with --plan-only in place of --expect-plan (the same flags and connection), review it, and pass its new planHash`);
}

// --- backups ------------------------------------------------------------------

interface BackupFlags {
  backupDir?: string;
  keep?: string;
  /** false with --no-backup (push). */
  backup?: boolean;
}

function addBackupDirFlags(cmd: Command): Command {
  return cmd
    .option('--backup-dir <dir>', 'where backups are kept (default ~/.channelvault/backups, shared by every checkout)')
    .option('--keep <n>', `backups kept per server (default ${DEFAULT_KEEP})`);
}

function backupDirOf(flags: BackupFlags): string {
  return path.resolve(flags.backupDir ?? defaultBackupDir());
}

function keepOf(flags: BackupFlags): number {
  if (flags.keep === undefined) return DEFAULT_KEEP;
  const n = Number(flags.keep);
  if (!Number.isInteger(n) || n < 1) fail(`--keep must be a whole number of at least 1, not ${flags.keep}`);
  return n;
}

/** The name a server's backups are filed under; the host and port when it has no configured name. */
function serverNameOf(config: CanonicalConfig, conn: Connection): string {
  return backupName(config, `${conn.host}-${conn.port}`);
}

/** Parse backup XML, naming the file in the error. */
function parseBackup(text: string, where: string): CanonicalConfig {
  try {
    return xml.parse(text);
  } catch (err) {
    fail(`${where}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Save the server's configuration `text` as its newest backup and say where. */
async function saveServerBackup(
  client: MirthClientExt,
  text: string,
  conn: Connection,
  flags: BackupFlags,
  protect?: string,
): Promise<string> {
  const config = parseBackup(text, 'the server configuration');
  const origin = { serverId: await client.getServerId(), host: hostOf(conn) };
  const file = await saveBackup(backupDirOf(flags), serverNameOf(config, conn), text, { keep: keepOf(flags), origin, protect });
  if (gitWouldCommit(file)) {
    process.stderr.write(`warning: git does not ignore ${file}, which holds credentials in plain text; add it to .gitignore\n`);
  }
  return file;
}

interface UndoBackup { file: string; undo: string }

/** Before a push changes anything: a backup to undo it with, unless --no-backup. */
async function backupBeforePush(client: MirthClientExt, conn: Connection, flags: BackupFlags & { overwriteConfigMap?: boolean; deploy?: boolean }): Promise<UndoBackup | null> {
  if (flags.backup === false) return null;
  const file = await saveServerBackup(client, await client.getServerConfigurationXml(), conn, flags);
  const undo = undoCommand(file, conn, flags);
  say(`backed up the server to ${file} (undo with: ${undo})\n`);
  printUndoLimits(conn, flags);
  return { file, undo };
}

/** The options that reach `conn` again, shell-quoted; never the password. */
function connectionArgs(conn: Connection): string[] {
  if (conn.profile) return ['--profile', shellArgument(conn.profile)];
  const args = ['--host', shellArgument(conn.host), '--port', String(conn.port), '--user', shellArgument(conn.user)];
  if (!conn.https) args.push('--no-https');
  if (conn.tlsFingerprint) args.push('--tls-fingerprint', conn.tlsFingerprint);
  else if (conn.insecure) args.push('--insecure');
  return args;
}

/** Never `--yes`: an undo is a whole-server replace and gets its own review. */
function undoCommand(file: string, conn: Connection, flags: BackupFlags & { overwriteConfigMap?: boolean }): string {
  const args = ['channelvault', 'restore', shellArgument(file), ...connectionArgs(conn)];
  args.push('--backup-dir', shellArgument(backupDirOf(flags)));
  if (flags.overwriteConfigMap) args.push('--overwrite-config-map');
  return args.join(' ');
}

function printUndoLimits(conn: Connection, flags: { deploy?: boolean }): void {
  if (conn.passwordSource === '--pass') say('undo authentication: supply this server\'s password through MIRTH_PASS; it is omitted from the command\n');
  if (flags.deploy) say('the undo restores saved configuration; runtime deployment state is not in the backup. Review targeted redeployment separately\n');
}

/** `host:port`, for telling people which server a backup came from. */
function hostOf(conn: Connection): string {
  return `${conn.host}:${conn.port}`;
}

/** With `secret`, nothing typed is echoed. */
async function ask(question: string, opts: { secret?: boolean } = {}): Promise<string> {
  let output: NodeJS.WritableStream = process.stdout;
  if (opts.secret) {
    process.stdout.write(question);
    output = new Writable({ write: (_chunk, _enc, done) => done() });
  }
  const rl = createInterface({ input: process.stdin, output, terminal: opts.secret ? Boolean(process.stdin.isTTY) : undefined });
  const controller = new AbortController();
  rl.once('close', () => controller.abort());
  rl.once('SIGINT', () => controller.abort());
  try {
    const answer = await rl.question(opts.secret ? '' : question, { signal: controller.signal });
    if (opts.secret) process.stdout.write('\n');
    return opts.secret ? answer : answer.trim();
  } catch (err) {
    if (controller.signal.aborted) fail('confirmation interrupted; nothing was changed');
    throw err;
  } finally {
    rl.close();
  }
}

async function confirm(question: string): Promise<boolean> {
  const answer = (await ask(`${question} [y/N] `)).toLowerCase();
  return answer === 'y' || answer === 'yes';
}

/** Walk a canonical config and tally headline resource counts for `status`. */
function summarize(config: CanonicalConfig): Record<string, number> {
  const asArray = (v: Json | undefined): Json[] => (Array.isArray(v) ? v : v == null ? [] : [v]);
  const channels = asArray((config.channels as Record<string, Json> | undefined)?.channel);
  const libraries = asArray(
    (config.codeTemplateLibraries as Record<string, Json> | undefined)?.codeTemplateLibrary,
  );
  const groups = asArray((config.channelGroups as Record<string, Json> | undefined)?.channelGroup);

  let codeTemplates = 0;
  for (const lib of libraries) {
    if (lib && typeof lib === 'object' && !Array.isArray(lib)) {
      const cts = (lib.codeTemplates as Record<string, Json> | undefined)?.codeTemplate;
      codeTemplates += asArray(cts).length;
    }
  }

  return {
    channels: channels.length,
    channelGroups: groups.length,
    codeTemplateLibraries: libraries.length,
    codeTemplates,
  };
}

interface SyncMeta {
  tool: string;
  version: string;
  source: string;
  pulledAt: string;
  engineVersion: string | null;
  /** Resource ids the tree held at pull time (see Known in src/push). Absent in older trees. */
  resources?: Known;
  /** Revision histories belong to this installation, independently of its URL or name. */
  serverId?: string;
}

/**
 * Record the server's map for later key pushes. A pull or adopt has done its
 * job without it (a read-only home, say), so a failure is a note: key pushes
 * then refuse for want of a baseline.
 */
async function recordConfigMapBaseline(serverId: string | undefined, baseline: ConfigMapBaseline): Promise<void> {
  if (!serverId) return;
  try {
    await writeConfigMapBaseline(serverId, baseline);
  } catch (err) {
    process.stderr.write(`note: could not record the configuration-map baseline (${err instanceof Error ? err.message : String(err)}); pushing configuration-map keys will need a pull that can\n`);
  }
}

/** The tree's channelvault.json; null when it has none. */
async function readMeta(root: string): Promise<SyncMeta | null> {
  const metaPath = path.join(root, 'channelvault.json');
  if (!existsSync(metaPath)) return null;
  let meta: unknown;
  try {
    meta = await readJson(metaPath);
  } catch (err) {
    meta = err;
  }
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta) || meta instanceof Error || typeof (meta as SyncMeta).source !== 'string') {
    fail(
      `${metaPath} is unreadable or not channelvault metadata${meta instanceof Error ? ` (${meta.message})` : ''}; nothing was written. ` +
        'Restore it (for example `git checkout -- channelvault.json`) and retry.',
    );
  }
  return meta as SyncMeta;
}

async function writeMeta(root: string, source: string, config: CanonicalConfig, previous: SyncMeta | null, serverId?: string, resources = resourceIds(config)): Promise<void> {
  const meta: SyncMeta = {
    tool: 'channelvault',
    version: VERSION,
    source,
    pulledAt: new Date().toISOString(),
    // XML adapter yields `@_version`; the live JSON API yields `@version` (Jackson).
    engineVersion:
      typeof config['@_version'] === 'string'
        ? (config['@_version'] as string)
        : typeof config['@version'] === 'string'
          ? (config['@version'] as string)
          : null,
    resources,
    serverId,
  };
  // A pull that changed nothing else must not leave a timestamp-only change
  // for git to show.
  const file = path.join(root, 'channelvault.json');
  if (previous && JSON.stringify({ ...previous, pulledAt: '' }) === JSON.stringify({ ...meta, pulledAt: '' })) meta.pulledAt = previous.pulledAt;
  await writeFile(file, JSON.stringify(meta, null, 2) + '\n', 'utf8');
}

// --- secrets / env ----------------------------------------------------------

interface EnvFlags {
  dotenv?: string;
  extractSecrets?: boolean;
}

/**
 * The env file holding the tree's placeholder values: --dotenv, else the
 * connection profile's `dotenv` when `<dir>/.env` is absent or is that same
 * file, else `<dir>/.env`. Two different candidates are refused rather than
 * guessed between.
 */
async function envFileFor(root: string, flags: EnvFlags, conn?: Connection): Promise<string> {
  if (flags.dotenv) return path.resolve(flags.dotenv);
  const local = path.join(root, '.env');
  if (!conn?.dotenv) return local;
  if (!existsSync(local) || samePath(await canonical(local), await canonical(conn.dotenv))) {
    await assertNoSwapPending(conn.dotenv);
    return conn.dotenv;
  }
  fail(`both ${local} and profile ${conn.profile}'s env file ${conn.dotenv} exist, and it is unclear which holds the secrets; nothing was done`, 'env-ambiguous', 'pass --dotenv to choose one, or remove the one that is stale');
}

/**
 * A pull in another checkout replaces a profile's env file by renaming copies
 * beside it (`<file>.channelvault-<id>.next` / `.previous`); while they exist the
 * file may be absent or about to change.
 */
async function assertNoSwapPending(file: string): Promise<void> {
  const dir = path.dirname(file);
  if (!existsSync(dir)) return;
  const prefix = `${path.basename(file)}.channelvault-`;
  const pending = (await readdir(dir)).filter(n => n.startsWith(prefix) && /\.(next|previous)$/.test(n));
  if (pending.length > 0) {
    fail(`${file} is being replaced by a pull in another checkout (${pending.join(', ')} beside it); retry when it finishes, or rerun that checkout's command to finish an interrupted one`, 'env-busy');
  }
}

/** Every env file an interrupted replacement in `root` may legitimately name. */
async function recoveryCandidates(root: string, flags: EnvFlags): Promise<string[]> {
  if (flags.dotenv) return [path.resolve(flags.dotenv)];
  const dotenvs = Object.values(await loadProfiles()).flatMap(p => (p.dotenv ? [p.dotenv] : []));
  return [path.join(root, '.env'), ...dotenvs];
}

/** The env file overlaid with the process environment (which wins, as in CI). */
async function loadEnv(file: string): Promise<Record<string, string | undefined>> {
  return { ...(await readEnvFile(file)), ...process.env };
}

function addEnvFlag(cmd: Command): Command {
  // Not --env-file: Node scans the whole command line for that name and parses
  // the file itself (it fails on a directory and honours NODE_OPTIONS in it).
  return cmd.option('--dotenv <path>', 'env file holding the tree\'s placeholder values, not the login (default <dir>/.env)');
}

function addExtractFlag(cmd: Command): Command {
  return cmd.option('--extract-secrets', 'move secrets found inside values (URLs, scripts, headers) to the env file', false);
}

/** The tree as stored, placeholders unresolved; null if there is no tree yet. */
async function existingTree(root: string): Promise<CanonicalConfig | null> {
  return existsSync(path.join(root, 'server', 'configuration.json')) ? engine.implode({ root }) : null;
}

/** The tree with placeholders filled from the env file; fails listing any missing names. */
async function renderedTree(root: string, envFile: string): Promise<CanonicalConfig> {
  const tree = await engine.implode({ root });
  const env = await loadEnv(envFile);
  rememberSecrets(tree, env);
  return render(tree, env);
}

/**
 * The values behind the tree's placeholders, and the connection password. A
 * server's error can echo what was sent, so everything printed about a failure
 * goes through `scrubKnown`; the connection password is scrubbed from every line.
 */
const knownSecrets = new Set<string>();
const everywhereSecrets = new Set<string>();

function rememberSecret(value: string | undefined, opts: { stdout?: boolean } = {}): void {
  // Shorter values (a short port) and the flags a configuration map holds
  // would redact ordinary words in error text; on every line, so would a short
  // password ("admin" in "administrator").
  if (value === undefined || value.length < 4 || /^(true|false)$/i.test(value)) return;
  knownSecrets.add(value);
  if (opts.stdout && value.length >= 8) everywhereSecrets.add(value);
}

function rememberSecrets(tree: CanonicalConfig, env: Record<string, string | undefined>): void {
  for (const name of placeholderNames(tree)) rememberSecret(env[name]);
}

/**
 * Fail when a placeholder compared with the server has no value. Without it
 * the secret would compare as changed, which reads as drift rather than as a
 * checkout that can't compare secrets. Returns the names that have no value
 * yet but are used only by resources the server doesn't have.
 */
function assertEnvComplete(tree: CanonicalConfig, server: CanonicalConfig, env: Record<string, string | undefined>, envFile: string, conn: Connection): string[] {
  const { compared, treeOnly } = placeholderUse(tree, server);
  const unset = (names: Set<string>) => [...names].filter((name) => env[name] === undefined).sort();
  const missing = unset(compared);
  if (missing.length > 0) {
    const fix = conn.dotenv && samePath(envFile, conn.dotenv)
      ? `set them in profile ${conn.profile}'s env file, or pass --dotenv <file>`
      : conn.dotenv
        ? `drop --dotenv to use profile ${conn.profile}'s env file ${conn.dotenv}`
        : `pass --dotenv <file>, or ${conn.profile ? `give profile ${conn.profile} one at a terminal with \`channelvault profile set ${conn.profile} --dotenv <absolute path>\`` : 'use a connection profile with a dotenv'}`;
    const what = `no value for ${missing.join(', ')}, so those secrets can't be compared`;
    if (!existsSync(envFile)) fail(`there is no env file at ${envFile}: ${what}`, 'env-missing', fix);
    fail(`${envFile} has ${what}`, 'env-incomplete', `add them, or ${fix}`);
  }
  return unset(treeOnly);
}

for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (everywhereSecrets.size === 0) return write(chunk, ...rest);
    if (typeof chunk === 'string') return write(scrub(chunk, everywhereSecrets), ...rest);
    if (Buffer.isBuffer(chunk)) return write(Buffer.from(scrub(chunk.toString('utf8'), everywhereSecrets), 'utf8'), ...rest);
    return write(chunk, ...rest);
  }) as typeof stream.write;
}

const scrubKnown = (text: string): string => scrub(text, knownSecrets);

const ALLOW_FILE = 'channelvault.allow.json';

interface AllowFile {
  ignore: AllowEntry[];
  /** Env variable names whose plain-text repeats are not warned about. */
  echo: Set<string>;
}

/**
 * Known false positives, committed with the tree:
 * `{ "ignore": [{ "location", "kind", "context", "note"? }], "echo": [{ "name", "note"? }] }`.
 */
async function readAllow(root: string): Promise<AllowFile> {
  const file = path.join(root, ALLOW_FILE);
  if (!existsSync(file)) return { ignore: [], echo: new Set() };
  const parsed = await readJson<{ ignore?: AllowEntry[]; echo?: Array<{ name?: unknown }> } | null>(file);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    fail(`${file} must be a JSON object: { "ignore": [...], "echo": [...] }`, 'allow-invalid');
  }
  const echo = parsed.echo ?? [];
  if (!Array.isArray(echo) || echo.some((e) => typeof e?.name !== 'string')) {
    fail(`${file}: "echo" must be a list of { "name": "<env variable>", "note": "why" } entries`, 'allow-invalid');
  }
  return { ignore: parsed.ignore ?? [], echo: new Set(echo.map((e) => e.name as string)) };
}

interface TreeWrite {
  extracted: number;
  secretsStored: number;
  envBackup: string | null;
  /** Lines for stderr, each starting `note:` or `warning:`. */
  notes: string[];
}

/**
 * Write a fetched config into the tree with credentials swapped for
 * placeholders; their values go to the env file, never to the tree. Anything
 * that still looks like a secret stops the write unless --extract-secrets.
 */
async function writeTree(root: string, fetched: CanonicalConfig, source: string, flags: EnvFlags, envFile: string, serverId?: string): Promise<TreeWrite> {
  const previousMeta = await preflightTree(root, envFile);
  const env = await loadEnv(envFile);
  const templated = templatize(fetched, await existingTree(root), env);
  const allow = await readAllow(root);
  const scan = scanSecrets(templated.config, {
    mode: flags.extractSecrets ? 'extract' : 'find',
    allow: allow.ignore,
    env: { ...env, ...templated.envUpdates },
  });
  if (scan.findings.length > 0 && !flags.extractSecrets) {
    fail(
      `found ${scan.findings.length} possible secret(s) that would be stored in plain text; nothing was written:\n` +
        `${formatFindings(scan.findings)}\n` +
        `Rerun with --extract-secrets to move them to ${envFile}, or list false positives in ${ALLOW_FILE}.`,
    );
  }
  const config = scan.config;
  const envUpdates = { ...templated.envUpdates, ...scan.envUpdates };
  rememberSecrets(config, { ...env, ...envUpdates });
  // A known secret repeated somewhere no rule recognised is still in plain
  // text; say where (the env file's own values only, not all of process.env).
  const echoes = findEchoes(config, { ...(await readEnvFile(envFile)), ...envUpdates }).filter((e) => !allow.echo.has(e.name));

  const rel = path.relative(root, envFile);
  const envInTree = !rel.startsWith('..') && !path.isAbsolute(rel);
  let backup: string | null = null;
  await replaceTree(root, envFile, async next => {
    await engine.explode(config, { root: next });
    await writeMeta(next, source, fetched, previousMeta, serverId);
    if (Object.keys(envUpdates).length > 0) {
      const history = path.join(root, '.secrets');
      if (existsSync(history)) {
        if ((await lstat(history)).isSymbolicLink()) fail(`refusing a linked secret history directory: ${history}`);
        await cp(history, path.join(next, '.secrets'), { recursive: true });
      }
      const stagedBackup = await backupEnvFile(envFile, envUpdates, path.join(next, '.secrets'));
      if (stagedBackup) backup = path.join(root, '.secrets', path.basename(stagedBackup));
      if (backup || envInTree) {
        const ignore = path.join(root, '.gitignore');
        if (existsSync(ignore)) await writeFile(path.join(next, '.gitignore'), await readFile(ignore));
        await ensureEnvIgnored(next, envInTree ? envFile : undefined, root);
      }
      const stagedEnv = path.join(next, '.env');
      if (existsSync(envFile)) await writeFile(stagedEnv, await readFile(envFile), { mode: 0o600 });
      await updateEnvFile(stagedEnv, envUpdates);
    }
  });
  // Only a live pull knows the installation; an XML backup's map may be long stale.
  await recordConfigMapBaseline(serverId, configMapBaseline(fetched));
  const notes = [...templated.notes.map((n) => `note: ${n}`), ...formatEchoes(echoes)];
  if (existsSync(envFile) && gitWouldCommit(envFile)) {
    notes.push(`warning: git does not ignore ${envFile}, so its secret values could be committed; add it to .gitignore`);
  }
  return { extracted: scan.findings.length, secretsStored: Object.keys(envUpdates).length, envBackup: backup, notes };
}

/**
 * What `pull`/`explode` print after writing, then --commit's result; under
 * --json, one document with `extra` first. The write is reported even when
 * the commit fails, since the tree has changed either way.
 */
function finishTreeWrite(done: TreeWrite, opts: { envFile: string; root: string; verb: string; config: CanonicalConfig; flags: JsonFlags & CommitFlags; extra: Record<string, unknown> }, commit: () => TreeCommit | null): void {
  const { envFile, root, verb, flags } = opts;
  const s = summarize(opts.config);
  if (flags.json) {
    let made: TreeCommit | null;
    try { made = flags.commit ? commit() : null; }
    catch (err) {
      for (const line of done.notes) process.stderr.write(`${line}\n`);
      throw err;
    }
    writeJson({ ...opts.extra, root, channels: s.channels, codeTemplates: s.codeTemplates, extracted: done.extracted, secretsStored: done.secretsStored, envBackup: done.envBackup, notes: done.notes, commit: made?.id ?? null });
    return;
  }
  if (done.extracted > 0) process.stdout.write(`extracted ${done.extracted} secret(s) found in values\n`);
  if (done.secretsStored > 0) process.stdout.write(`stored ${done.secretsStored} secret value(s) in ${envFile}\n`);
  if (done.envBackup) process.stdout.write(`previous env file kept as ${done.envBackup}\n`);
  for (const line of done.notes) process.stderr.write(`${line}\n`);
  process.stdout.write(`${verb} ${s.channels} channels, ${s.codeTemplates} code templates -> ${root}\n`);
  if (!flags.commit) return;
  const made = commit();
  process.stdout.write(made ? `committed ${made.id.slice(0, 12)}: ${made.subject}\n` : 'nothing changed in the tree; no commit\n');
}

// --- pull/explode --commit -------------------------------------------------------

interface CommitFlags {
  commit?: boolean;
  message?: string;
}

interface TreeCommit { id: string; subject: string }

/** Everything `pull` and `explode` may write inside the tree that belongs in git; never the env file or `.secrets/`. */
const COMMITTED_WRITES = [...MANAGED_DIRS, 'channelvault.json', '.gitignore'];

function addCommitFlags(cmd: Command): Command {
  return cmd
    .option('--commit', 'commit exactly what this changed in the tree to git (never the env file or .secrets/)', false)
    .option('-m, --message <text>', 'the --commit message (default: the source, the UTC time and what changed)');
}

const listed = (items: string[]) => (items.length > 10 ? [...items.slice(0, 10), `and ${items.length - 10} more`] : items).join(', ');

/** --commit's checks that must pass before anything is fetched or written. */
function commitPreflight(root: string, flags: CommitFlags): void {
  if (flags.message !== undefined && !flags.commit) fail('--message needs --commit', 'flag-conflict');
  if (!flags.commit) return;
  const version = gitVersion();
  if (version && (version[0] < MIN_GIT[0] || (version[0] === MIN_GIT[0] && version[1] < MIN_GIT[1]))) {
    fail(`--commit needs git ${MIN_GIT.join('.')} or later; this is git ${version.join('.')}. Nothing was written`, 'git-too-old');
  }
  if (!workTreeOf(root)) fail(`${root} is not inside a git work tree; --commit creates no repository: run \`git init\` first, or drop --commit`, 'not-a-repo');
  const cwd = nearestExisting(root);
  const specs = COMMITTED_WRITES.map((item) => path.relative(cwd, path.join(root, item)).split(path.sep).join('/'));
  const dirty = changedPaths(cwd, specs) ?? fail(`git status failed in ${cwd}`, 'not-a-repo');
  if (dirty.length > 0) {
    fail(`uncommitted changes where this command writes, which --commit would put in its commit (paths from the repository root): ${listed(dirty)}; ` +
      'commit, stash or discard them first. Nothing was written', 'tree-dirty');
  }
  const targets = COMMITTED_WRITES.map((item) => path.join(root, item));
  const wouldCommit = new Set(committable(cwd, targets));
  const ignored = [...ignoredPaths(cwd, specs), ...targets.filter((target) => !wouldCommit.has(target))];
  if (ignored.length > 0) assertNotIgnored(ignored, false);
}

const workTrees = new Map<string, ReturnType<typeof workTree>>();

/** `workTree`, asked once per folder: nothing a command does moves a work tree, and each answer costs a git process (issue #86). */
function workTreeOf(dir: string): ReturnType<typeof workTree> {
  const key = path.resolve(dir);
  let found = workTrees.get(key);
  if (found === undefined) {
    found = workTree(key);
    workTrees.set(key, found);
  }
  return found;
}

/** An ignored tree path would never be committed, so drift there would go unrecorded while the job reports no change. */
function assertNotIgnored(ignored: string[], after: boolean): never {
  fail(`git ignores ${listed([...new Set(ignored)])}, so --commit would never commit changes there; change the ignore rules (\`git check-ignore -v <path>\` names the rule). ` +
    (after ? 'The tree was written but not committed' : 'Nothing was written'), 'tree-ignored');
}

/** The env file and secret history, where git would commit them to the tree's repository. */
function committableSecrets(root: string, envFile: string): string[] {
  const out: string[] = [];
  const top = workTreeOf(root)?.top;
  const envTop = existsSync(envFile) ? workTreeOf(path.dirname(envFile))?.top : undefined;
  const envInTree = top !== undefined && envTop !== undefined && samePath(path.resolve(top), path.resolve(envTop));
  const history = path.join(root, '.secrets');
  const secretFiles = !existsSync(history) ? [] : statSync(history).isDirectory() ? readdirSync(history).map((name) => path.join(history, name)) : [history];
  // Not git's `top`: its spelling of the folder (long names, `/`) can differ from these paths', so a path relative to it can leave the repository.
  const wouldCommit = new Set(committable(nearestExisting(root), [...(envInTree ? [envFile] : []), ...secretFiles]));
  if (wouldCommit.has(envFile)) out.push(envFile);
  if (secretFiles.some((file) => wouldCommit.has(file))) out.push(`${history}${path.sep}`);
  return out;
}

function assertSecretsIgnored(root: string, envFile: string, after: boolean): void {
  const exposed = committableSecrets(root, envFile);
  if (exposed.length === 0) return;
  fail(`git does not ignore ${exposed.join(' or ')}, which hold secret values; add them to .gitignore (and \`git rm --cached\` any already committed) before using --commit. ` +
    (after ? 'The tree was written but not committed' : 'Nothing was written'), 'env-not-ignored');
}

/** Commit the tree's changed paths; null when nothing changed. A hook or signing failure leaves the files written and staged. */
function commitTree(root: string, envFile: string, flags: CommitFlags, verb: string, source: string): TreeCommit | null {
  assertSecretsIgnored(root, envFile, true);
  const repo = workTreeOf(root) ?? fail(`${root} is not inside a git work tree; the tree was written but not committed`, 'not-a-repo');
  const ignored = ignoredPaths(root, COMMITTED_WRITES);
  if (ignored.length > 0) assertNotIgnored(ignored, true);
  const paths = changedPaths(root, COMMITTED_WRITES) ?? fail('git status failed; the tree was written but not committed', 'commit-failed');
  if (paths.length === 0) return null;
  const change = describeTreeChange(paths, repo.prefix);
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const subject = flags.message ?? `${verb}: ${source} ${at} (${change.summary})`;
  const message = flags.message ?? (change.channels.length > 0 ? `${subject}\n\nChannels: ${change.channels.join(', ')}\n` : subject);
  try {
    return { id: commitPaths(repo.top, paths, message), subject: subject.split(/\r?\n/)[0]! };
  } catch (err) {
    if (err instanceof ReasonError) fail(`${err.message}\nThe tree was written and its changes staged, but not committed`, err.reason);
    throw err;
  }
}

/**
 * Everything that can stop `pull`/`explode` must be checked before either
 * writes: they update the env file, then replace the managed directories,
 * then rewrite `channelvault.json`. Returns the existing metadata, if any.
 */
async function preflightTree(root: string, envFile: string): Promise<SyncMeta | null> {
  // The swap deletes these, so the env file must not live in one: neither by
  // the path given (a link inside one is removed with it) nor by where links
  // lead.
  const [realRoot, realEnv] = await Promise.all([resolvedPath(root), resolvedPath(envFile)]);
  const doomed = [...MANAGED_DIRS, STAGING_DIR, JOURNAL, 'channelvault.json', '.gitignore', '.secrets'].find(
    (d) => isWithin(path.resolve(envFile), path.resolve(root, d)) || isWithin(realEnv, path.join(realRoot, d)),
  );
  if (doomed) fail(`the env file ${envFile} is inside ${doomed}/, which this command replaces; keep it elsewhere`);

  const meta = await readMeta(root);
  if (meta) return meta;
  // The managed directories must be ones channelvault wrote.
  const foreign = MANAGED_DIRS.filter((d) => existsSync(path.join(root, d)));
  if (foreign.length > 0) {
    fail(
      `${root} is not a channelvault tree (no channelvault.json) but has ${foreign.map((d) => `${d}/`).join(', ')}, ` +
        'which this command would replace; nothing was written. Use a new or empty directory ' +
        '(or, if an earlier pull or explode into it was interrupted, delete those directories).',
    );
  }
  return null;
}

function assertTreeInstallation(treeServerId: string | undefined, serverId: string, conn: Connection): void {
  if (treeServerId && treeServerId !== serverId) {
    fail(`this tree belongs to installation ${treeServerId}, but ${urlOf(conn)} is installation ${serverId}; choose the server this tree was pulled from`, 'installation-mismatch');
  }
}

function assertTree(root: string): void {
  if (!existsSync(path.join(root, 'server', 'configuration.json'))) {
    fail(`${root} is not a channelvault tree (missing server/configuration.json). Pull or explode into it first.`, 'not-a-tree');
  }
}

/**
 * Which transport a working tree came from. The XML adapter and the live REST
 * API produce structurally DIFFERENT canonical configs (fast-xml-parser
 * `@_version`/`#text`/all-strings vs Jackson `@version`/native types), and the
 * normalization bridge between them is not implemented yet. So an XML-exploded
 * tree cannot be `push`ed to a live server, and a live-pulled tree cannot be
 * `implode`d to XML, without silent corruption. These helpers detect the origin
 * so those cross-path operations can be refused.
 */
type TreeOrigin = 'xml' | 'live' | 'unknown';

/** Read the recorded origin from `channelvault.json` (`source` field). */
async function readTreeOrigin(root: string): Promise<TreeOrigin> {
  try {
    const meta = await readMeta(root);
    if (typeof meta?.source === 'string') {
      if (meta.source.startsWith('file:')) return 'xml';
      if (/^https?:\/\//i.test(meta.source)) return 'live';
    }
  } catch {
    /* unreadable meta -> fall back to shape detection */
  }
  return 'unknown';
}

/** Infer origin from the config's attribute-key convention when meta is absent. */
function detectConfigShape(config: CanonicalConfig): TreeOrigin {
  if ('@_version' in config) return 'xml';
  if ('@version' in config) return 'live';
  return 'unknown';
}

/**
 * Resolve a tree's transport, preferring recorded provenance and falling back
 * to the imploded config's shape. Refuses the operation when the tree's origin
 * is incompatible with `wants` (unless `force`).
 */
async function assertCompatibleOrigin(
  root: string,
  config: CanonicalConfig,
  wants: 'xml' | 'live',
  force: boolean,
): Promise<void> {
  if (force) return;
  const origin = await readTreeOrigin(root);
  const effective = origin !== 'unknown' ? origin : detectConfigShape(config);
  if (effective === 'unknown' || effective === wants) return;

  const msg =
    wants === 'live'
      ? `this working tree was exploded from an XML backup, but 'push' sends to a live server. ` +
        `The two transports use different config shapes and the normalization bridge is not implemented yet, ` +
        `so pushing would upload a config the Mirth API cannot parse. Seed the tree with 'pull' instead.`
      : `this working tree was pulled from a live server, but 'implode' writes a backup XML. ` +
        `The two transports use different config shapes and the normalization bridge is not implemented yet, ` +
        `so imploding would produce malformed XML. Re-create the tree with 'explode' from a backup.`;
  fail(msg, undefined, wants === 'live' ? 'pass --ignore-origin to override' : 'pass --force to override');
}

/** Commander collector for a repeatable option; undefined until first used. */
function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

// --- push ---------------------------------------------------------------------

async function bindingProblems(root: string, serverId: string): Promise<string[]> {
  const meta = await readMeta(root);
  if (meta?.serverId === serverId) return [];
  return [`this tree's baseline belongs to ${meta?.serverId ? `installation ${meta.serverId}` : 'an unknown installation'}, not the target (${serverId}); pull the target and merge your edits, or review an adopt plan and adopt the tree to establish its baseline; forcing the push does not bypass installation binding`];
}

const BINDING_HINT = "to rebind the tree, review with 'adopt <dir> --plan-only' and run 'adopt <dir>'";

async function xmlProblems(root: string, config: CanonicalConfig): Promise<string[]> {
  const problem = await xmlSafetyProblem(config, root);
  return problem ? [problem] : [];
}

async function assertBinding(client: MirthClientExt, root: string): Promise<void> {
  const problems = await bindingProblems(root, await client.getServerId());
  if (problems.length) fail(problems.join('\n'), undefined, BINDING_HINT);
}

/** Resource ids recorded at the last pull, if this tree has them. */
async function readKnown(root: string): Promise<Known | undefined> {
  const meta = await readMeta(root);
  return meta ? knownFrom(meta.resources) : undefined;
}

async function writeKnown(root: string, known: Known): Promise<void> {
  const meta = await readMeta(root);
  if (!meta?.resources) return; // no metadata, or an older tree: leave it to the next pull
  meta.resources = known;
  await writeFile(path.join(root, 'channelvault.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
}

/**
 * A whole replace carries the server and environment name along; say so, or
 * the server silently starts calling itself by another's name.
 */
function printNameChange(incoming: CanonicalConfig, current: CanonicalConfig): void {
  const [to, from] = [configuredName(incoming), configuredName(current)];
  if (to !== from) say(`server name changes: ${from || '(none)'} -> ${to || '(none)'}\n`);
}

/** A plan as shown and reported: resource changes plus configuration-map keys. */
type ShownPlan = Omit<Plan, 'changes'> & { changes: Array<Change | ConfigMapChange> };

function withConfigMap(plan: Plan, map: ConfigMapPlan): ShownPlan {
  return { ...plan, changes: [...map.changes, ...plan.changes], conflicts: [...map.conflicts, ...plan.conflicts] };
}

function printChanges(plan: ShownPlan): void {
  const kindLabel: Record<ShownPlan['changes'][number]['kind'], string> = {
    channel: 'channel', library: 'library', codeTemplate: 'code template', globalScripts: '', configMapKey: 'configuration-map key',
  };
  for (const c of plan.changes) say(`  ${c.op.padEnd(6)}  ${`${kindLabel[c.kind]} ${c.label}`.trim()}\n`);
}

/** Refuse conflicts and deletions unless the user opted in. */
function planProblems(plan: ShownPlan, flags: { allowDeletes?: boolean; force?: boolean }): string[] {
  const problems: string[] = [];
  if (plan.conflicts.length > 0 && !flags.force) {
    problems.push(
      `changed on the server since the last pull:\n  ${plan.conflicts.join('\n  ')}\n` +
        `pull (and merge) first, or force the push to overwrite the server's version`,
    );
  }
  const deletes = plan.changes.filter((c) => c.op === 'delete').length;
  if (deletes > 0 && !flags.allowDeletes) {
    problems.push(`the plan deletes ${deletes} resource(s) from the server; allow deletes, or narrow the push`);
  }
  return problems;
}

/** The flags behind planProblems' and wholeServerProblems' wording, for the CLI's hint line. */
function problemsHint(plan: { conflicts: string[]; changes: Array<{ op: string }>; serverOnly?: string[] }, flags: { allowDeletes?: boolean; force?: boolean }): string | undefined {
  const serverOnly = plan.serverOnly?.length ?? 0;
  const options = [
    ...((plan.conflicts.length > 0 || serverOnly > 0) && !flags.force ? ['pass --force to overwrite what changed on the server'] : []),
    ...((serverOnly > 0 || plan.changes.some((c) => c.op === 'delete')) && !flags.allowDeletes ? ['pass --allow-deletes to delete'] : []),
  ];
  return options.length ? `after review, if a person agrees: ${options.join('; ')}` : undefined;
}

/** What stops a whole-server replace: the scoped checks, plus resources the tree never had (deleted by a replace). */
function wholeServerProblems(plan: Plan, flags: { allowDeletes?: boolean; force?: boolean }): string[] {
  const problems: string[] = [];
  if (plan.serverOnly.length > 0 && !flags.force) {
    problems.push('the replace would delete resources created on the server since the last pull; pull first, or force the push (and allow deletes)');
  }
  const deletions = plan.changes.filter((c) => c.op === 'delete').length + plan.serverOnly.length;
  if (deletions > 0 && !flags.allowDeletes) problems.push(`the replace deletes ${deletions} resource(s) from the server; allow deletes to go ahead`);
  if (plan.conflicts.length > 0 && !flags.force) problems.push(...planProblems({ ...plan, changes: [] }, flags));
  return problems;
}

/** `push --plan-only`: report the plan and what would stop it, change nothing. */
function reportPlanOnly(
  flags: PushFlags,
  plan: ShownPlan,
  problems: string[],
  live: Live,
  extra: { target: string; mode: 'scoped' | 'whole-server' | 'adopt'; planHash?: string; hint?: string | undefined; redeploy?: string[]; notRedeployed?: Array<{ name: string; reason: NotDeployedReason }> },
): void {
  if (flags.json) {
    writeJson({
      target: extra.target,
      mode: extra.mode,
      serverId: live.serverId,
      connection: connectionJson(live.conn, live.serverId, live.envFile),
      ...(extra.planHash ? { planHash: extra.planHash } : {}),
      changes: plan.changes,
      conflicts: plan.conflicts,
      serverOnly: plan.serverOnly,
      notPushed: plan.notPushed,
      ...(extra.redeploy ? { redeploy: extra.redeploy, notRedeployed: extra.notRedeployed ?? [] } : {}),
      ...(live.pause ? { pause: live.pause.rows } : {}),
      wouldStop: problems,
    });
    return;
  }
  for (const p of problems) process.stdout.write(`a push would stop: ${p}\n`);
  if (problems.length && extra.hint) process.stdout.write(`hint: ${extra.hint}\n`);
  if (extra.planHash) process.stdout.write(`plan hash: ${extra.planHash} (pass it as --expect-plan to push exactly this plan)\n`);
  process.stdout.write('plan only: nothing was changed\n');
}

/** Where a live command is connected: the resolved connection, the installation that answered, the env file in use. */
interface Live {
  conn: Connection;
  serverId: string;
  envFile?: string;
  /** push --pause: the channels paused around the writes. */
  pause?: PauseDuringPush;
}

interface PushFlags extends ConnectionFlags, BackupFlags, JsonFlags {
  /** --plan-only: report the plan and what would stop it; change nothing. */
  planOnly?: boolean;
  expectPlan?: string;
  channel?: string[];
  library?: string[];
  globalScripts?: boolean;
  wholeServer?: boolean;
  ignoreOrigin?: boolean;
  allowDeletes?: boolean;
  deploy?: boolean;
  deployNew?: boolean;
  deployAll?: boolean;
  force?: boolean;
  yes?: boolean;
  overwriteConfigMap?: boolean;
  configMapKey?: string[];
  pause?: string[];
}

/** The flags that change what a push does, as they go into its plan hash. */
function pushDecisionFlags(flags: PushFlags): Json {
  return {
    channel: flags.channel ?? null,
    library: flags.library ?? null,
    globalScripts: flags.globalScripts === true,
    configMapKey: flags.configMapKey ?? null,
    wholeServer: flags.wholeServer === true,
    overwriteConfigMap: flags.overwriteConfigMap === true,
    allowDeletes: flags.allowDeletes === true,
    deploy: flags.deploy === true,
    deployNew: flags.deployNew === true,
    deployAll: flags.deployAll === true,
    force: flags.force === true,
    ignoreOrigin: flags.ignoreOrigin === true,
    backup: flags.backup !== false,
    pause: flags.pause ?? null,
  };
}

/** What a real `push --json` reports, after the connection and plan hash. */
interface PushResult {
  mode: 'scoped' | 'whole-server';
  planHash: string;
  pushed: number;
  changes: Array<Change | ConfigMapChange>;
  backup: UndoBackup | null;
  /** Scoped push with --deploy; null otherwise. */
  deploy: { deployed: string[]; notDeployed: Array<{ name: string; reason: NotDeployedReason }>; failed: Array<{ name: string; error: string }> } | null;
  /** Whole-server push: resources the tree never had, which the replace deleted. */
  deleted?: string[];
  /** Whole-server push: the top-level sections it replaced besides channels, libraries and templates. */
  replaced?: string[];
  /** Whole-server push: true with --deploy, where Mirth redeploys every channel as part of the replace. */
  redeployAll?: boolean;
  /** Tree files the push refreshed, to commit with the change (paths from the repository root). */
  baselineFiles: string[];
}


const mapKeyLabel = (key: string): string => `configuration-map key "${key}"`;

/**
 * Save the named keys: read the map again right before the save, so the other
 * keys go back as the server holds them and a named key edited since `planned`
 * is caught, then check what was saved. Mirth offers no conditional save, so
 * an edit landing between that read and the save can't be caught here.
 */
async function pushConfigMapKeys(
  client: MirthClientExt,
  local: CanonicalConfig,
  planned: CanonicalConfig,
  named: string[],
  changed: string[],
  baseline: ConfigMapBaseline | undefined,
  serverId: string,
  flags: PushFlags,
): Promise<void> {
  const current = await client.getServerConfiguration();
  const moved = configMapMoved(named, planned, current);
  if (moved.length > 0 && !flags.force) {
    fail(`changed on the server just before saving the configuration map: ${moved.map(mapKeyLabel).join(', ')}; nothing was saved`, 'plan-stale', 'pull and try again, or pass --force');
  }
  try {
    await client.putConfigurationMap(mergeConfigMap(current, local, changed));
  } catch (err) {
    fail(`saving the configuration map failed; nothing else was pushed: ${err instanceof Error ? err.message : String(err)}`);
  }
  let after: CanonicalConfig;
  try {
    after = await client.getServerConfiguration();
  } catch (err) {
    fail(`saved the configuration map, but could not read it back to check it: ${err instanceof Error ? err.message : String(err)}. Nothing else was pushed. ${exportBrokenHint(flags)}`);
  }
  const tree = new Map(configMapOf(local).map((e) => [configMapKeyOf(e), e] as const));
  const saved = new Map(configMapOf(after).map((e) => [configMapKeyOf(e), e] as const));
  const wrong = changed.filter((k) => !sameEntry(tree.get(k), saved.get(k)));
  if (wrong.length > 0) {
    fail(`saved the configuration map, but these keys do not read back as the tree has them: ${wrong.join(', ')}. Nothing else was pushed. Review the server; the undo command above restores the whole server as it was before this push`);
  }
  // Most likely someone saving the map at the same time: undoing would discard their edit too.
  const others = otherDifferingKeys(current, after, changed);
  if (others.length > 0) {
    fail(`saved the named configuration-map keys, but other keys changed at the same time (probably a concurrent edit): ${others.join(', ')}. Nothing else was pushed. Review them on the server before pushing again`);
  }
  const next = baselineAfterPush(baseline, after, changed);
  if (next) await recordConfigMapBaseline(serverId, next);
  say(`saved ${changed.length} configuration-map key(s): ${changed.join(', ')}\n`);
}

async function scopedPush(
  client: MirthClientExt,
  root: string,
  local: CanonicalConfig,
  scope: Scope,
  target: string,
  flags: PushFlags,
  live: Live,
): Promise<PushResult | undefined> {
  const remote = await client.getServerConfiguration();
  const known = await readKnown(root);
  const plan = planPush(local, remote, scope, known);
  const mapKeys = flags.configMapKey ?? [];
  const mapBaseline = mapKeys.length > 0 ? await readConfigMapBaseline(live.serverId) : undefined;
  let mapPlan: ConfigMapPlan = { changes: [], conflicts: [], unchanged: [] };
  try {
    if (mapKeys.length > 0) mapPlan = planConfigMap(local, remote, mapKeys, mapBaseline);
  } catch (err) {
    if (err instanceof UnknownConfigMapKey) fail(err.message, 'config-map-key-unknown');
    throw err;
  }
  const mapChanged = mapPlan.changes.map((c) => c.id);
  const shown = withConfigMap(plan, mapPlan);
  const binding = await bindingProblems(root, live.serverId);
  const problems = [...binding, ...planProblems(shown, flags), ...await xmlProblems(root, local), ...live.pause?.problems ?? []];
  const hint = binding.length ? BINDING_HINT : problemsHint({ conflicts: shown.conflicts, changes: shown.changes }, flags);
  const names = new Map(
    [...channelsOf(remote), ...channelsOf(local)].map((c) => [String(c['id']), String(c['name'])] as const),
  );
  const nameOf = (id: string): string => names.get(id) ?? id;

  // Nothing is deployed when nothing is pushed, --deploy-all included.
  const paused = new Set((live.pause?.rows ?? []).filter((r) => r.change).map((r) => r.id));
  const deploys: DeployPlan = flags.deploy && shown.changes.length > 0
    ? planDeploys(plan, await client.getDeployedChannelIds(), flags, paused)
    : { deploy: [], fresh: [], skipped: [] };
  const toDeploy = deploys.deploy;
  const createdIds = new Set(deploys.fresh);
  const skippedFor = (reason: NotDeployedReason): string[] => deploys.skipped.filter((s) => s.reason === reason).map((s) => nameOf(s.id));
  // A redeploy starts the channel again at once, so pausing it would protect nothing.
  const pausedAndRedeployed = (live.pause?.rows ?? []).filter((r) => r.change && toDeploy.includes(r.id)).map((r) => r.name);
  if (pausedAndRedeployed.length) {
    problems.push(`the channels to pause include ones this push redeploys, which restarts them mid-push: ${pausedAndRedeployed.join(', ')}; pause only the channels upstream of what you push, or push these separately`);
  }
  const notRedeployedPlan = deploys.skipped.map((s) => ({ name: nameOf(s.id), reason: s.reason }));
  const hash = planHash(await planHashKey(), {
    v: 1,
    command: 'push',
    mode: 'scoped',
    serverId: live.serverId,
    flags: pushDecisionFlags(flags),
    changes: shown.changes as unknown as Json,
    conflicts: shown.conflicts,
    serverOnly: shown.serverOnly,
    notPushed: shown.notPushed,
    deploy: { deploy: toDeploy, fresh: deploys.fresh, skipped: deploys.skipped },
    pause: (live.pause?.rows ?? null) as unknown as Json,
    wouldStop: problems,
    resources: scopedResources(shown.changes, local, remote),
  });

  if (flags.planOnly && flags.json) {
    const redeploy = flags.deploy ? { redeploy: toDeploy.map(nameOf), notRedeployed: notRedeployedPlan } : {};
    reportPlanOnly(flags, shown, problems, live, { target, mode: 'scoped', planHash: hash, hint, ...redeploy });
    return undefined;
  }
  if (shown.changes.length === 0) {
    say(`nothing to push: ${target} already matches the tree\n`);
  } else {
    say(`Push to ${target}:\n`);
    printChanges(shown);
    const created = toDeploy.filter((id) => createdIds.has(id));
    const redeployed = toDeploy.filter((id) => !createdIds.has(id));
    if (created.length > 0) say(`then deploy (new): ${created.map(nameOf).join(', ')}\n`);
    if (redeployed.length > 0) say(`then redeploy: ${redeployed.map(nameOf).join(', ')}\n`);
    const notDeployed = skippedFor('not-deployed');
    if (notDeployed.length > 0) say(`not redeployed (not deployed on the server now): ${notDeployed.join(', ')}\n`);
    const disabled = skippedFor('disabled');
    if (disabled.length > 0) say(`not deployed (disabled): ${disabled.join(', ')}\n`);
    const pausedOnly = skippedFor('paused');
    if (pausedOnly.length > 0) say(`not redeployed (paused by --pause, not changed): ${pausedOnly.join(', ')}\n`);
  }
  if (plan.notPushed.length > 0) {
    const mapHint = plan.notPushed.includes('configurationMap') ? ', or --config-map-key for named configuration-map keys' : '';
    say(`not pushed (differs; use --whole-server${mapHint}): ${plan.notPushed.join(', ')}\n`);
  }
  if (mapPlan.unchanged.length > 0) say(`configuration-map keys already as in the tree: ${mapPlan.unchanged.join(', ')}\n`);
  if (mapKeys.length > 0) {
    const others = otherDifferingKeys(local, remote, mapKeys);
    if (others.length > 0) say(`other configuration-map keys differ (not pushed): ${others.join(', ')}\n`);
  }
  if (plan.serverOnly.length > 0) {
    say(`left alone (created on the server since the last pull; pull to get them): ${plan.serverOnly.join(', ')}\n`);
  }
  if (flags.planOnly) {
    reportPlanOnly(flags, shown, problems, live, { target, mode: 'scoped', planHash: hash, hint });
    return undefined;
  }
  assertExpectedPlan(flags.expectPlan, hash, 'push');
  if (problems.length > 0) fail(problems.join('\n'), undefined, hint);
  const result: PushResult = {
    mode: 'scoped', planHash: hash, pushed: 0, changes: [], backup: null,
    deploy: flags.deploy ? { deployed: [], notDeployed: notRedeployedPlan, failed: [] } : null,
    baselineFiles: [],
  };
  if (shown.changes.length === 0) return result;
  if (!flags.yes && !(await confirm('Continue?'))) {
    process.stdout.write('aborted.\n');
    return undefined;
  }

  // The prompt may have been open for a while: re-check that nothing in the
  // plan changed on the server meanwhile. Each channel save re-checks its own
  // revision once more; the gap after that last check can't be closed from
  // here, because Mirth accepts a stale revision.
  const fresh = await client.getServerConfiguration();
  const moved = [...configMapMoved(mapKeys, remote, fresh).map(mapKeyLabel), ...changedSince(plan, remote, fresh)];
  if (moved.length > 0 && !flags.force) {
    fail(`changed on the server while this push was being confirmed:\n  ${moved.join('\n  ')}\nnothing was changed`, 'plan-stale', 'pull and try again, or pass --force');
  }
  // Apply against the fresh snapshot, so whatever is sent for resources
  // outside the plan (the rest of the library list) is the server's latest.
  // The undo has to put the map back too.
  result.backup = await backupBeforePush(client, live.conn, { ...flags, overwriteConfigMap: mapChanged.length > 0 });
  const afterBackup = await client.getServerConfiguration();
  const changedDuringBackup = [...configMapMoved(mapKeys, fresh, afterBackup).map(mapKeyLabel), ...changedSince(plan, fresh, afterBackup)];
  if (!flags.force && changedDuringBackup.length) {
    fail(`changed on the server during backup: ${changedDuringBackup.join(', ')}; nothing was pushed`, 'plan-stale', 'pull and try again');
  }
  await assertBinding(client, root);
  await live.pause?.pause();
  // Before the resources: a channel saved or redeployed by this push may read the new key.
  if (mapChanged.length > 0) await pushConfigMapKeys(client, local, afterBackup, mapKeys, mapChanged, mapBaseline, live.serverId, flags);
  const applied = await applyPlan(client, plan, local, afterBackup, scope, { force: flags.force === true });
  // Record the server's new revisions even after a partial failure, so the
  // resources that did go through don't read as conflicts next time. The
  // baseline is local bookkeeping: failing to refresh it does not stop the
  // redeploy of changes that are saved.
  let baselineError: string | undefined;
  let changedAgain: string[] = [];
  let unverified: string[] = [];
  let after: CanonicalConfig | undefined;
  try {
    after = await client.getServerConfiguration();
  } catch (err) {
    baselineError = `could not read the server configuration back: ${err instanceof Error ? err.message : String(err)}. ${exportBrokenHint(flags)}`;
    ({ changed: changedAgain, unverified } = await changedAgainSingly(client, applied.applied, local));
  }
  if (after) {
    try {
      const refreshedLibraries: Change[] = librariesOf(local)
        .filter(l => applied.touchedIds.has(String(l['id'])))
        .map(l => ({ kind: 'library', op: 'update', id: String(l['id']), label: String(l['name']) }));
      const membershipSent = applied.sentLibraries
        ? { ...local, codeTemplateLibraries: { codeTemplateLibrary: applied.sentLibraries } }
        : local;
      const saved = after;
      changedAgain = [...new Set([...applied.applied, ...refreshedLibraries]
        .filter(c => !savedChangeMatches(c, c.kind === 'library' ? membershipSent : local, saved))
        .map(c => c.label))];
      if (changedAgain.length === 0) {
        if (applied.touchedIds.size > 0) await refreshRevisions(root, after, applied.touchedIds);
        if (known) await writeKnown(root, knownAfterPush(known, applied.applied, applied.touchedIds, after));
      }
    } catch (err) {
      baselineError = err instanceof Error ? err.message : String(err);
    }
  }
  const notRedeployed = toDeploy.length > 0
    ? `\n${toDeploy.length} channel(s) NOT redeployed: ${toDeploy.map(nameOf).join(', ')}; redeploy them from the Administrator once the server is as intended`
    : '';
  const againNote = changedAgain.length > 0 ? `\nchanged again after saving (pull and review before retrying): ${changedAgain.join(', ')}` : '';
  if (applied.failed) {
    if (baselineError) process.stderr.write(`warning: could not refresh the local sync baseline: ${scrubKnown(baselineError)}\n`);
    const { change, error } = applied.failed;
    fail(`applied ${applied.applied.length + mapChanged.length} of ${shown.changes.length}; ${change.op} ${change.label} failed: ${error}${againNote}${notRedeployed}`);
  }
  // Someone else's edit landed on a pushed resource; a redeploy would put it live unreviewed.
  if (changedAgain.length > 0) {
    fail(`applied ${applied.applied.length + mapChanged.length} change(s), but these changed again after saving: ${changedAgain.join(', ')}; pull and review before retrying${notRedeployed}${baselineError ? `\n${baselineError}` : ''}`);
  }
  result.pushed = applied.applied.length + mapChanged.length;
  result.changes = [...mapPlan.changes, ...applied.applied];
  say(`pushed ${result.pushed} change(s)\n`);

  if (toDeploy.length > 0 && result.deploy) {
    // A single GET /channels/{id} makes Mirth add the channel's tags to its later
    // configuration exports (seen on 4.5.2), so the next pull would differ: read
    // the export taken after the save, and single channels only without one.
    const saved = after ? new Map(channelsOf(after).map((c) => [String(c['id']), c] as const)) : undefined;
    const readChannel = async (id: string) => (saved ? saved.get(id) : client.getChannel(id));
    const { deployed, skipped, disabled, failures } = await deployChannels(client, toDeploy, nameOf, createdIds, readChannel);
    const failed = failures.map((f) => ({ name: f.name, error: scrubKnown(f.error) }));
    result.deploy.deployed = deployed;
    result.deploy.notDeployed.push(...disabled.map((name) => ({ name, reason: 'disabled' as const })), ...skipped.map((name) => ({ name, reason: 'not-deployed' as const })));
    result.deploy.failed = failed;
    say(`deployed ${deployed.length} of ${toDeploy.length} channel(s)\n`);
    if (disabled.length) say(`deploy skipped (disabled on the server now): ${disabled.join(', ')}\n`);
    if (skipped.length) say(`redeploy skipped (no longer deployed): ${skipped.join(', ')}\n`);
    for (const f of failed) process.stderr.write(`deploy failed: ${f.name}: ${f.error}\n`);
    if (failures.length > 0) process.exitCode = 1;
  }
  if (baselineError) {
    const note = unverified.length > 0 ? `\nnot checked after saving (these cannot be read one at a time): ${unverified.join(', ')}` : '';
    fail(`pushed ${result.pushed} change(s), but could not refresh the local sync baseline: ${baselineError}${note}`);
  }
  result.baselineFiles = printCommitHint(root);
  return result;
}

/** After a push the tree's revisions and channelvault.json change; name them, since they belong in the same commit. */
function printCommitHint(root: string): string[] {
  let files: string[] | null;
  try { files = changedPaths(root); }
  catch { return []; }
  if (!files?.length) return [];
  const shown = files.length > 10 ? [...files.slice(0, 10), `and ${files.length - 10} more`] : files;
  say(`commit the refreshed baseline with your change (paths from the repository root): ${shown.join(', ')}\n`);
  return files;
}

function exportBrokenHint(flags: BackupFlags): string {
  const undo = flags.backup === false
    ? ''
    : ' (including the undo command above, unless you add --export-broken to it, which restores without a preview or an undo backup)';
  return `If the server cannot export its configuration, pull, diff, push and restore${undo} fail until the resource that broke it is fixed in the Administrator; then pull or adopt to refresh the baseline`;
}

/**
 * The redeploy guard when the server export fails: Mirth still serves
 * channels and code templates one at a time. Libraries and global scripts
 * have no such endpoint here, so they are reported as unchecked.
 */
async function changedAgainSingly(
  client: MirthClientExt,
  applied: Change[],
  local: CanonicalConfig,
): Promise<{ changed: string[]; unverified: string[] }> {
  const changed: string[] = [];
  const unverified: string[] = [];
  for (const c of applied) {
    if (c.kind !== 'channel' && c.kind !== 'codeTemplate') {
      unverified.push(c.label);
      continue;
    }
    try {
      const current = (c.kind === 'channel' ? await client.getChannel(c.id) : await client.getCodeTemplate(c.id)) as Record<string, Json> | null;
      const held = current ? [current] : [];
      const server = (c.kind === 'channel'
        ? { channels: { channel: held } }
        : { codeTemplateLibraries: { codeTemplateLibrary: [{ codeTemplates: { codeTemplate: held } }] } }) as CanonicalConfig;
      if (!savedChangeMatches(c, local, server)) changed.push(c.label);
    } catch {
      changed.push(`${c.label} (could not be read)`);
    }
  }
  return { changed, unverified };
}

/** The full replace, gated like a scoped push: it lists and guards deletions and conflicts too. */
async function wholeServerPush(
  client: MirthClientExt,
  root: string,
  local: CanonicalConfig,
  target: string,
  flags: PushFlags,
  live: Live,
): Promise<PushResult | undefined> {
  const remote = await client.getServerConfiguration();
  const known = await readKnown(root);
  const plan = planPush(local, remote, {}, known, { wholeReplace: true });
  const binding = await bindingProblems(root, live.serverId);
  const problems = [...binding, ...wholeServerProblems(plan, flags), ...await xmlProblems(root, local), ...live.pause?.problems ?? []];
  const hint = binding.length ? BINDING_HINT : problemsHint(plan, flags);
  const hash = planHash(await planHashKey(), {
    v: 1,
    command: 'push',
    mode: 'whole-server',
    serverId: live.serverId,
    flags: pushDecisionFlags(flags),
    changes: plan.changes as unknown as Json,
    conflicts: plan.conflicts,
    serverOnly: plan.serverOnly,
    notPushed: plan.notPushed,
    pause: (live.pause?.rows ?? null) as unknown as Json,
    wouldStop: problems,
    resources: wholeServerResources(local, remote),
  });
  if (flags.planOnly && flags.json) {
    reportPlanOnly(flags, plan, problems, live, { target, mode: 'whole-server', planHash: hash, hint });
    return undefined;
  }
  const s = summarize(local);
  say(
    `Replace the ENTIRE server configuration at ${target} (${s.channels} channels, ${s.codeTemplates} code templates` +
      `${flags.deploy ? ', then redeploy all channels' : ''}).\n`,
  );
  printNameChange(local, remote);
  if (plan.changes.length > 0) {
    say('Channel, library and template changes:\n');
    printChanges(plan);
  }
  // A full replace also deletes what the server has and the tree never had
  // (created since the pull). That is both a deletion and someone else's
  // work: it needs --allow-deletes and --force, and the preview names it.
  for (const r of plan.serverOnly) say(`  delete  ${r} (created on the server since the last pull)\n`);
  // Mirth keeps its own configuration map unless told to overwrite it.
  const keptMap = plan.notPushed.includes('configurationMap') && !flags.overwriteConfigMap;
  const replaced = plan.notPushed.filter((k) => !(keptMap && k === 'configurationMap'));
  if (replaced.length > 0) say(`also replaced: ${replaced.join(', ')}\n`);
  if (keptMap) say('configuration map differs but is kept (--overwrite-config-map replaces it)\n');
  if (flags.planOnly) {
    reportPlanOnly(flags, plan, problems, live, { target, mode: 'whole-server', planHash: hash, hint });
    return undefined;
  }
  assertExpectedPlan(flags.expectPlan, hash, 'push');
  if (problems.length > 0) fail(problems.join('\n'), undefined, hint);
  if (!flags.yes && !(await confirm('Continue?'))) {
    process.stdout.write('aborted.\n');
    return undefined;
  }
  // The preview was made from `remote`; anything changed since would be
  // overwritten without having been shown.
  const fresh = await client.getServerConfiguration();
  if (!sameServerConfig(remote, fresh) && !flags.force) {
    fail('the server changed while this push was being confirmed; nothing was changed', 'plan-stale', 'pull and try again, or pass --force');
  }
  // Force permits concurrent edits, but never grants deletion consent.
  const freshPlan = planPush(local, fresh, {}, known, { wholeReplace: true });
  if (!flags.allowDeletes && (freshPlan.serverOnly.length > 0 || freshPlan.changes.some(c => c.op === 'delete'))) {
    fail('the replace now deletes resources from the server, which the plan did not allow; nothing was changed', 'plan-stale', 'review the new plan and pass --allow-deletes');
  }
  const backup = await backupBeforePush(client, live.conn, flags);
  const afterBackup = await client.getServerConfiguration();
  if (!sameServerConfig(fresh, afterBackup) && !flags.force) fail('the server changed during backup; nothing was pushed', 'plan-stale', 'pull and try again');
  const finalPlan = planPush(local, afterBackup, {}, known, { wholeReplace: true });
  if (!flags.allowDeletes && (finalPlan.serverOnly.length || finalPlan.changes.some(c => c.op === 'delete'))) {
    fail('the replace now deletes resources from the server, which the plan did not allow; nothing was pushed', 'plan-stale', 'review the new plan and pass --allow-deletes');
  }
  await assertBinding(client, root);
  await live.pause?.pause();
  await client.putServerConfiguration(local, {
    deploy: flags.deploy === true,
    overwriteConfigMap: flags.overwriteConfigMap === true,
  });
  let after: CanonicalConfig;
  try {
    after = await client.getServerConfiguration();
  } catch (err) {
    fail(`replaced the configuration at ${target}${flags.deploy ? ' (Mirth redeploys as part of the replace)' : ''}, but could not read it back: ${err instanceof Error ? err.message : String(err)}. ` +
      `The tree's baseline was not refreshed. ${exportBrokenHint(flags)}`);
  }
  if (planPush(local, after, {}, undefined, { wholeReplace: true }).changes.length > 0) {
    fail('applied the whole-server replacement, but resources changed again after saving; pull and review before retrying');
  }
  const ids = resourceIds(local);
  await refreshRevisions(root, after, new Set([...Object.keys(ids.channels), ...Object.keys(ids.libraries), ...Object.keys(ids.codeTemplates)]));
  if (known) await writeKnown(root, resourceIds(after));
  if (flags.overwriteConfigMap) await recordConfigMapBaseline(live.serverId, configMapBaseline(after));
  say(`pushed ${root} -> ${target}\n`);
  return {
    mode: 'whole-server',
    planHash: hash,
    pushed: finalPlan.changes.length + finalPlan.serverOnly.length,
    changes: finalPlan.changes,
    deleted: finalPlan.serverOnly,
    replaced: finalPlan.notPushed.filter((k) => flags.overwriteConfigMap || k !== 'configurationMap'),
    backup,
    deploy: null,
    redeployAll: flags.deploy === true,
    baselineFiles: printCommitHint(root),
  };
}

// --- channel state --------------------------------------------------------------

const PAST: Record<StateAction, string> = { pause: 'paused', resume: 'resumed', stop: 'stopped', start: 'started' };

const errorText = (err: unknown): string => scrubKnown(err instanceof Error ? err.message : String(err));

async function channelsOnServer(client: MirthClientExt, names: string[], idsAndNames?: Map<string, string>): Promise<ChannelRef[]> {
  try {
    return resolveChannels(names, idsAndNames ?? await client.getChannelIdsAndNames());
  } catch (err) {
    if (err instanceof ChannelNameError) fail(err.message, err.reason);
    throw err;
  }
}

/** Resolve `names` on the server and plan `action` for them. */
async function planOnServer(client: MirthClientExt, action: StateAction, names: string[]): Promise<StatePlan> {
  return planStateChange(action, await channelsOnServer(client, names), await client.getChannelStates());
}

const busyProblem = (plan: StatePlan): string[] =>
  plan.busy.length ? [`channels in transition: ${plan.busy.join(', ')}; wait for them to settle and try again`] : [];

function printStateRows(action: StateAction, rows: StateRow[]): void {
  for (const r of rows) say(`  ${(r.change ? action : 'skip').padEnd(6)}  ${r.name} (${r.change ? `${r.state} -> ${r.target}` : r.note})\n`);
}

/** Never `--yes`, like the push undo: a person reviews it first. */
function stateCommandLine(action: StateAction, root: string, ids: string[], conn: Connection): string {
  return ['channelvault', 'channel', action, shellArgument(root), ...ids.map(shellArgument), ...connectionArgs(conn)].join(' ');
}

/**
 * Fail unless every planned change still starts from the state the plan
 * showed: a prompt may have been open while someone used the Administrator.
 */
async function assertStatesUnchanged(client: MirthClientExt, action: StateAction, planned: StateRow[], what: string): Promise<void> {
  const fresh = planStateChange(action, planned, await client.getChannelStates()).rows;
  const moved = fresh.flatMap((r, i) => (r.state === planned[i]!.state ? [] : [`${r.name} (${planned[i]!.state} -> ${r.state})`]));
  if (moved.length) fail(`changed on the server while this was being confirmed: ${moved.join(', ')}; ${what}. Run it again to review the new state`, 'channel-state-changed');
}

interface StateFlags extends ConnectionFlags, JsonFlags {
  planOnly?: boolean;
  expectPlan?: string;
  yes?: boolean;
}

async function changeChannelState(action: StateAction, dir: string, names: string[], flags: StateFlags): Promise<void> {
  const root = path.resolve(dir);
  assertTree(root);
  const review = `channel ${action}`;
  writeJsonFlags(flags, review);
  if (!flags.yes && !flags.planOnly && !process.stdin.isTTY) fail(`no terminal to confirm on; review with \`channel ${action} --plan-only\`, and pass --yes`);
  const conn = await selectConnection(root, flags, { write: !flags.planOnly });
  const target = targetOf(conn);
  await withClient(conn, async (client, serverId) => {
    const plan = await planOnServer(client, action, names);
    const binding = await bindingProblems(root, serverId);
    const busy = busyProblem(plan);
    const hash = planHash(await planHashKey(), { v: 1, command: 'channel', action, serverId, channels: plan.rows as unknown as Json, wouldStop: [...binding, ...busy] });
    const header = { action, target, serverId, connection: connectionJson(conn, serverId), planHash: hash };
    if (flags.json && flags.planOnly) {
      writeJson({ ...header, channels: plan.rows, wouldStop: [...binding, ...busy] });
      return;
    }
    say(`${action[0]!.toUpperCase()}${action.slice(1)} on ${target}:\n`);
    printStateRows(action, plan.rows);
    if (flags.planOnly) {
      for (const p of [...binding, ...busy]) process.stdout.write(`would stop: ${p}\n`);
      if (binding.length) process.stdout.write(`hint: ${BINDING_HINT}\n`);
      process.stdout.write(`plan hash: ${hash} (pass it as --expect-plan to apply exactly this plan)\n`);
      process.stdout.write('plan only: nothing was changed\n');
      return;
    }
    assertExpectedPlan(flags.expectPlan, hash, review);
    if (binding.length) fail(binding.join('\n'), undefined, BINDING_HINT);
    if (busy.length) fail(busy.join('\n'), 'channel-busy');
    const changes = plan.rows.filter(r => r.change);
    const report = (applied: Applied, undo: string[]) => {
      if (!flags.json) return;
      writeJson({
        ...header,
        channels: plan.rows,
        done: applied.done.map(r => r.name),
        failed: applied.failed.map(f => ({ name: f.row.name, error: f.error })),
        unverified: applied.unverified,
        undo,
      });
    };
    if (changes.length === 0) {
      say(`nothing to ${action}\n`);
      report({ done: [], failed: [], unverified: false }, []);
      return;
    }
    if (!flags.yes && !(await confirm('Continue?'))) {
      process.stdout.write('aborted.\n');
      return;
    }
    await assertStatesUnchanged(client, action, changes, 'nothing was changed');
    await assertBinding(client, root);
    const applied = await applyState(client, action, changes);
    const { done, failed, unverified } = applied;
    say(`${PAST[action]} ${done.length} of ${changes.length} channel(s)${done.length ? `: ${done.map(r => r.name).join(', ')}` : ''}\n`);
    for (const f of failed) process.stderr.write(`${action} failed: ${f.row.name}: ${f.error}\n`);
    if (unverified) process.stderr.write(`warning: could not read the channel states back, so the ${action} is not confirmed; check the dashboard\n`);
    const undo = undoSteps(action, done).map(s => stateCommandLine(s.action, root, s.ids, conn));
    const [first, ...rest] = undo;
    if (first) {
      say(`undo with: ${first}\n`);
      for (const step of rest) say(`then: ${step}\n`);
      printUndoLimits(conn, {});
    }
    report(applied, undo);
    if (failed.length > 0 || unverified) process.exitCode = 1;
  }, { quiet: flags.json });
}

/** Each channel's state once `ids` have settled, waiting out a short transition (STARTING, PAUSING, ...). */
async function settledStates(client: MirthClientExt, ids: string[]): Promise<Map<string, string>> {
  let states = await client.getChannelStates();
  for (let i = 0; i < 20 && !ids.every(id => isSettled(states.get(id) ?? UNDEPLOYED)); i++) {
    await delay(250);
    states = await client.getChannelStates();
  }
  return states;
}

interface Applied {
  done: StateRow[];
  failed: Array<{ row: StateRow; error: string }>;
  /** The states could not be read back: `done` holds every request Mirth accepted. */
  unverified: boolean;
}

/**
 * Ask Mirth to move each row to its target, then read the states back. Mirth
 * answers 204 even when it did nothing (pausing a stopped channel, an unknown
 * id; seen on 4.5.2), so only the state afterwards says whether it worked.
 */
async function applyState(client: MirthClientExt, action: StateAction, rows: StateRow[]): Promise<Applied> {
  const sent: StateRow[] = [];
  const failed: Applied['failed'] = [];
  for (const row of rows) {
    try {
      await client.setChannelState(row.id, action);
      sent.push(row);
    } catch (err) {
      failed.push({ row, error: errorText(err) });
    }
  }
  if (sent.length === 0) return { done: [], failed, unverified: false };
  let states: Map<string, string>;
  try {
    states = await settledStates(client, sent.map(r => r.id));
  } catch {
    return { done: sent, failed, unverified: true };
  }
  const done: StateRow[] = [];
  for (const row of sent) {
    const now = states.get(row.id) ?? UNDEPLOYED;
    if (now === row.target) done.push(row);
    else failed.push({ row, error: `Mirth accepted the request, but the channel is ${now}` });
  }
  return { done, failed, unverified: false };
}

interface PauseDuringPush {
  rows: StateRow[];
  /** What stops the push: channels in transition. */
  problems: string[];
  /** Channel names, for push --json; `stillPaused` may still be paused after resume(). */
  outcome: { paused: string[]; resumed: string[]; stillPaused: string[] };
  /** Right before the push writes; throws unless every planned channel is paused (resume() puts back the ones that were). */
  pause(): Promise<void>;
  /** Resumes what pause() paused; reports failures instead of throwing, so the push's own error stands. */
  resume(): Promise<void>;
}

async function pauseDuringPush(client: MirthClientExt, root: string, conn: Connection, names: string[]): Promise<PauseDuringPush> {
  const plan = await planOnServer(client, 'pause', names);
  const changes = plan.rows.filter(r => r.change);
  let paused: StateRow[] = [];
  const outcome: PauseDuringPush['outcome'] = { paused: [], resumed: [], stillPaused: [] };
  return {
    rows: plan.rows,
    problems: busyProblem(plan),
    outcome,
    async pause() {
      if (changes.length === 0) return;
      await assertStatesUnchanged(client, 'pause', changes, 'nothing was paused or pushed');
      const { done, failed, unverified } = await applyState(client, 'pause', changes);
      // Unconfirmed ones too: resume() reads the state before touching any.
      paused = [...done, ...failed.map(f => f.row)];
      outcome.paused = done.map(r => r.name);
      if (unverified) fail('paused the channels, but could not read their states back to confirm it; nothing was pushed');
      if (failed.length) fail(`could not pause ${failed.map(f => `${f.row.name} (${f.error})`).join(', ')}; nothing was pushed`);
      say(`paused ${done.length} channel(s): ${done.map(r => r.name).join(', ')}\n`);
    },
    async resume() {
      if (paused.length === 0) return;
      const rows = paused.map(r => ({ ...r, state: 'PAUSED', target: 'STARTED' }));
      // A redeploy restarts a channel; one running again needs nothing, and one that never paused must not be touched.
      let toResume = rows;
      const left: string[] = [];
      const busy: StateRow[] = [];
      try {
        const states = await settledStates(client, rows.map(r => r.id));
        toResume = [];
        for (const r of rows) {
          const state = states.get(r.id) ?? UNDEPLOYED;
          if (state === 'PAUSED') toResume.push(r);
          else if (isSettled(state)) left.push(`${r.name} (${state === UNDEPLOYED ? 'not deployed' : state})`);
          else busy.push(r);
        }
      } catch {
        // Unknown states: ask Mirth to resume them all, which is harmless for a running channel.
      }
      const { done, failed, unverified } = toResume.length ? await applyState(client, 'resume', toResume) : { done: [], failed: [], unverified: false };
      if (done.length) say(`${unverified ? 'asked Mirth to resume' : 'resumed'} ${done.length} channel(s): ${done.map(r => r.name).join(', ')}\n`);
      if (left.length) say(`not paused now, left as they are: ${left.join(', ')}\n`);
      for (const r of busy) process.stderr.write(`resume skipped: ${r.name} is still changing state\n`);
      for (const f of failed) process.stderr.write(`resume failed: ${f.row.name}: ${f.error}\n`);
      const stuck = [...busy, ...failed.map(f => f.row), ...unverified ? done : []];
      outcome.resumed = (unverified ? [] : done).map(r => r.name);
      outcome.stillPaused = stuck.map(r => r.name);
      if (stuck.length) {
        process.stderr.write(`${stuck.length} channel(s) may still be paused${unverified ? ' (their states could not be read back)' : ''}: ${stuck.map(r => r.name).join(', ')}; ` +
          `resume them with: ${stateCommandLine('resume', root, stuck.map(r => r.id), conn)}\n`);
        if (conn.passwordSource === '--pass') process.stderr.write('supply this server\'s password through MIRTH_PASS; it is omitted from the command\n');
        process.exitCode = 1;
      }
    },
  };
}

// --- commands -------------------------------------------------------------

const program = new Command();
program
  .name('channelvault')
  .description('Git-style pull/push/diff for Mirth Connect')
  .version(VERSION)
  // An unused argument is almost always a flag lost in transit (e.g. a script
  // runner passing a literal `--`); fail rather than silently drop it.
  // Subcommands defined below inherit this.
  .allowExcessArguments(false);

addJsonFlag(addCommitFlags(addExtractFlag(addEnvFlag(
  program
    .command('explode')
    .description('Explode a Mirth backup XML into a working tree')
    .argument('<backup.xml>', 'path to a Mirth backup config XML file')
    .argument('<dir>', 'output working-tree directory'),
)))).action(async (backupPath: string, dir: string, flags: EnvFlags & CommitFlags & JsonFlags) => {
  const root = path.resolve(dir);
  commitPreflight(root, flags);
  const envFile = await envFileFor(root, flags);
  if (flags.commit) assertSecretsIgnored(root, envFile, false);
  const config = withSortedSets(xml.parse(await readFile(backupPath, 'utf8')));
  const source = `file:${path.resolve(backupPath)}`;
  const done = await writeTree(root, config, source, flags, envFile);
  finishTreeWrite(done, { envFile, root, verb: 'exploded', config, flags, extra: { source } }, () => commitTree(root, envFile, flags, 'explode', path.basename(backupPath)));
});

addEnvFlag(
  program
    .command('implode')
    .description('Reassemble a working tree into a Mirth backup XML')
    .argument('<dir>', 'working-tree directory')
    .argument('<backup.xml>', 'output XML path')
    .option('--force', 'implode even if the tree was pulled from a live server', false),
).action(async (dir: string, outPath: string, flags: EnvFlags & { force?: boolean }) => {
    const root = path.resolve(dir);
    assertTree(root);
    const config = await renderedTree(root, await envFileFor(root, flags));
    await assertCompatibleOrigin(root, config, 'xml', flags.force === true);
    const xmlStr = xml.build(config);
    await writeFile(outPath, xmlStr, 'utf8');
    process.stdout.write(`imploded ${root} -> ${path.resolve(outPath)}\n`);
  });

addJsonFlag(addCommitFlags(addExtractFlag(addEnvFlag(addConnectionFlags(
  program
    .command('pull')
    .description('Pull the live server configuration into a working tree')
    .argument('<dir>', 'working-tree directory'),
))))).action(async (dir: string, flags: ConnectionFlags & EnvFlags & CommitFlags & JsonFlags) => {
  const root = path.resolve(dir);
  commitPreflight(root, flags);
  const conn = await selectConnection(root, flags);
  const envFile = await envFileFor(root, flags, conn);
  if (flags.commit) assertSecretsIgnored(root, envFile, false);
  // Another worktree's pull may be writing the same profile env file.
  if (!isWithin(path.resolve(envFile), root)) await lockAlso(envFile);
  const previous = await preflightTree(root, envFile); // before fetching a whole server for nothing
  const { config, serverId } = await withClient(conn, async (client, serverId) => {
    if (previous?.serverId && previous.serverId !== serverId) {
      fail(`this tree belongs to installation ${previous.serverId}, but ${urlOf(conn)} is installation ${serverId}; nothing was written. ` +
        "Pull into another directory, or rebind this tree deliberately with 'adopt <dir> --plan-only' and 'adopt <dir>'", 'installation-mismatch');
    }
    const config = await client.getServerConfiguration();
    if (await client.getServerId() !== serverId) fail('the installation changed while pulling; nothing was written');
    return { config, serverId };
  }, { envFile, quiet: flags.json });
  const envFileExisted = existsSync(envFile);
  const done = await writeTree(root, config, urlOf(conn), flags, envFile, serverId);
  if (conn.profile && !conn.dotenv && !flags.dotenv && !envFileExisted && existsSync(envFile)) {
    done.notes.push(`note: profile ${conn.profile} has no env file of its own, so these values are only in ${envFile}, in this checkout; ` +
      `other checkouts and worktrees of this tree won't have them. To keep them in one place, run \`channelvault profile set ${conn.profile} --dotenv <absolute path>\` ` +
      `at a terminal, then move ${envFile} to that path`);
  }
  finishTreeWrite(done, { envFile, root, verb: 'pulled', config, flags, extra: { serverId, connection: connectionJson(conn, serverId, envFile) } },
    () => commitTree(root, envFile, flags, 'pull', conn.profile ?? `${conn.host}:${conn.port}`));
});

addJsonFlag(addEnvFlag(addConnectionFlags(
  program.command('adopt')
    .description('Review and capture this installation as the tree baseline, preserving local content; writes no server resources')
    .argument('<dir>', 'working-tree directory')
    .option('--plan-only', 'preview the resulting push plan without changing the tree', false)
    .option('-y, --yes', 'accept the reviewed destination baseline without a prompt', false),
))).action(async (dir: string, flags: ConnectionFlags & EnvFlags & JsonFlags & { planOnly?: boolean; yes?: boolean }) => {
  const root = path.resolve(dir);
  assertTree(root);
  if (flags.json && !flags.planOnly) fail('--json needs --plan-only');
  if (!flags.yes && !flags.planOnly && !process.stdin.isTTY) fail('no terminal to confirm on; review with `adopt --plan-only` and pass --yes');
  // Adopting rebinds the tree, so its current serverId neither selects nor has to match the profile.
  const conn = await selectConnection(undefined, flags, { write: !flags.planOnly, explicit: true });
  const envFile = await envFileFor(root, flags, conn);
  const previous = await preflightTree(root, envFile);
  const stored = await engine.implode({ root });
  const local = await renderedTree(root, envFile);
  await assertCompatibleOrigin(root, local, 'live', false);
  const target = urlOf(conn);
  await withClient(conn, async (client, serverId) => {
    const remote = await client.getServerConfiguration();
    const adopted = adoptTarget(local, remote);
    const plan = planPush(adopted.config, remote, {}, adopted.known);
    if (!flags.json) {
      process.stdout.write(`Adopt ${targetOf(conn)} (installation ${serverId}) as this tree's baseline.\nLocal content is preserved; the following differences become reviewed edits for a subsequent push:\n`);
      printChanges(plan);
      if (plan.serverOnly.length) process.stdout.write(`left alone: ${plan.serverOnly.join(', ')}\n`);
      if (plan.notPushed.length) process.stdout.write(`not pushed by scoped push: ${plan.notPushed.join(', ')}\n`);
    }
    if (flags.planOnly) {
      reportPlanOnly(flags, plan, planProblems(plan, {}), { conn, serverId, envFile }, { target, mode: 'adopt', hint: problemsHint(plan, {}) });
      return;
    }
    if (!flags.yes && !(await confirm('Accept this baseline?'))) {
      process.stdout.write('aborted.\n');
      return;
    }
    if (await client.getServerId() !== serverId || !sameServerConfig(remote, await client.getServerConfiguration())) {
      fail('the target changed while adopting; nothing was written. Review the new baseline and try again');
    }
    if (!sameServerConfig(stored, await engine.implode({ root }))) fail('the local tree changed while adopting; nothing was written');
    await replaceTree(root, envFile, async next => {
      const rebased = adoptTarget(stored, remote);
      await engine.explode(rebased.config, { root: next });
      await writeMeta(next, target, rebased.config, previous, serverId, adopted.known);
    });
    await recordConfigMapBaseline(serverId, configMapBaseline(remote));
    process.stdout.write(`adopted installation ${serverId}; review with push --plan-only before writing the server\n`);
  }, { envFile, quiet: flags.json });
});

addBackupDirFlags(addEnvFlag(addConnectionFlags(
  program
    .command('push')
    .description('Push changed channels, code templates and global scripts to the live server')
    .argument('<dir>', 'working-tree directory')
    .option('--channel <name>', 'only this channel (name or id); repeatable', collect)
    .option('--library <name>', 'only this code template library (name or id); repeatable', collect)
    .option('--global-scripts', 'with --channel/--library: also push global scripts')
    .option('--config-map-key <name>', 'push this configuration-map key (alone: only the named keys); repeatable', collect)
    .option('--allow-deletes', 'delete server resources that are missing from the tree', false)
    .option('--deploy', 'redeploy the changed channels and the channels using changed code templates (deployed ones only; never a disabled channel)', false)
    .option('--deploy-new', 'also deploy the channels this push creates; implies --deploy', false)
    .option('--deploy-all', 'after the push, redeploy every enabled channel that is deployed now; implies --deploy', false)
    .option('--force', "push even if the server changed since the last pull (overwrites the server's version)", false)
    .option('--ignore-origin', 'push a tree that was exploded from an XML backup (normally refused)', false)
    .option('--whole-server', 'replace the entire server configuration instead (settings, config map, groups too)', false)
    .option('--overwrite-config-map', 'with --whole-server: also overwrite the configuration map', false)
    .option('--no-backup', 'skip the backup of the server taken before anything changes')
    .option('--pause <channel>', 'pause this channel (name or id) while pushing and deploying, then resume it; repeatable', collect)
    .option('--plan-only', 'show what would be pushed, what would stop it and the plan hash; change nothing (no prompt)', false)
    .option('--expect-plan <hash>', 'push only if the plan still has this hash (from --plan-only, made with the same flags); otherwise change nothing')
    .option('--json', 'print the plan (with --plan-only) or the result (with --yes) as one JSON document', false)
    .option('-y, --yes', 'skip the confirmation prompt', false),
))).action(
  async (dir: string, flags: PushFlags & EnvFlags) => {
    if (flags.wholeServer && (flags.channel || flags.library || flags.globalScripts || flags.configMapKey)) {
      fail('a whole-server push replaces everything, so it cannot be limited to channels, libraries, the global scripts or configuration-map keys', 'flag-conflict',
        'drop --whole-server, or --channel, --library, --global-scripts and --config-map-key');
    }
    if (flags.overwriteConfigMap && !flags.wholeServer) fail('overwriting the configuration map is part of a whole-server push only', 'flag-conflict', 'add --whole-server, or drop --overwrite-config-map');
    if (flags.wholeServer && (flags.deployNew || flags.deployAll)) {
      fail(`a whole-server push cannot also deploy ${flags.deployNew ? 'new' : 'all'} channels: deploying with it, Mirth redeploys every channel as part of the replace`, 'flag-conflict',
        `drop ${flags.deployNew ? '--deploy-new' : '--deploy-all'} (--deploy is enough)`);
    }
    if (flags.deployNew || flags.deployAll) flags.deploy = true;
    if (flags.pause && flags.wholeServer && flags.deploy) {
      fail('pausing channels cannot be combined with a whole-server push that deploys: Mirth redeploys every channel, the paused ones too, which starts them again mid-push', 'flag-conflict',
        'drop --pause, or --deploy');
    }
    const root = path.resolve(dir);
    assertTree(root);
    writeJsonFlags(flags, 'push');
    if (!flags.yes && !flags.planOnly && !process.stdin.isTTY) {
      fail('no terminal to confirm on; review with `push --plan-only` or `diff`, and pass --yes');
    }
    const conn = await selectConnection(root, flags, { write: !flags.planOnly });
    const envFile = await envFileFor(root, flags, conn);
    const config = await renderedTree(root, envFile);
    await assertCompatibleOrigin(root, config, 'live', flags.ignoreOrigin === true);
    const target = targetOf(conn);
    const quiet = flags.json === true;
    const keysOnly = flags.configMapKey !== undefined && !flags.channel && !flags.library && !flags.globalScripts;
    const scope: Scope = keysOnly
      ? { channels: [], libraries: [] }
      : { channels: flags.channel, libraries: flags.library, globalScripts: flags.globalScripts };
    await withClient(conn, async (client, serverId) => {
      const pause = flags.pause ? await pauseDuringPush(client, root, conn, flags.pause) : undefined;
      if (pause && !(flags.json && flags.planOnly)) {
        say('Pause during the push, then resume:\n');
        printStateRows('pause', pause.rows);
      }
      const live: Live = { conn, serverId, envFile, ...(pause ? { pause } : {}) };
      let result: PushResult | undefined;
      try {
        result = flags.wholeServer
          ? await wholeServerPush(client, root, config, target, flags, live)
          : await scopedPush(client, root, config, scope, target, flags, live);
      } finally {
        await pause?.resume();
      }
      if (result && flags.json) {
        const { mode, planHash: hash, ...rest } = result;
        writeJson({ target, mode, serverId, connection: connectionJson(conn, serverId, envFile), planHash: hash, ...rest, pause: pause ? pause.outcome : null });
      }
    }, { envFile, quiet });
  },
);

addJsonFlag(addBackupDirFlags(addConnectionFlags(
  program
    .command('backup')
    .description('Save the server configuration as <server>-<UTC time>.xml in ~/.channelvault/backups (holds credentials in plain text)')
    .option('--out <file>', 'write to this file instead (no rotation)'),
))).action(async (flags: ConnectionFlags & BackupFlags & JsonFlags & { out?: string }) => {
  const conn = await selectConnection(undefined, flags);
  const target = targetOf(conn);
  const { file, serverId } = await withClient(conn, async (client, serverId) => {
    const text = await client.getServerConfigurationXml();
    if (!flags.out) return { file: await saveServerBackup(client, text, conn, flags), serverId };
    const out = path.resolve(flags.out);
    parseBackup(text, 'the server configuration');
    if (existsSync(out)) fail(`${out} already exists; choose another name`);
    await mkdir(path.dirname(out), { recursive: true });
    await writePrivate(out, text);
    if (gitWouldCommit(out)) {
      process.stderr.write(`warning: git does not ignore ${out}, which holds credentials in plain text; add it to .gitignore\n`);
    }
    return { file: out, serverId };
  }, { quiet: flags.json });
  if (flags.json) writeJson({ target, serverId, connection: connectionJson(conn, serverId), file });
  else process.stdout.write(`backed up ${target} to ${file}\n`);
});

interface RestoreFlags extends ConnectionFlags, BackupFlags {
  deploy?: boolean;
  overwriteConfigMap?: boolean;
  yes?: boolean;
  force?: boolean;
  exportBroken?: boolean;
}

/** The backup named, else the newest taken from this server (by server ID: the name in the file name travels with the configuration). */
async function chooseBackup(dir: string, file: string | undefined, serverId: string, target: string): Promise<string> {
  if (file) {
    const chosen = path.resolve(file);
    if (!existsSync(chosen)) fail(`${chosen} does not exist`);
    return chosen;
  }
  const mine = await backupsOf(dir, serverId);
  if (mine.length === 0) {
    const others = (await originsIn(dir)).map((o) => o.host);
    const legacy = path.resolve(LEGACY_BACKUP_DIR);
    const inLegacy = legacy !== dir && (await backupsOf(legacy, serverId)).length > 0;
    fail(`no backups of ${target} in ${dir}${others.length ? ` (it has backups of: ${others.join(', ')})` : ''}` +
      (inLegacy ? `; ${legacy} has backups of this server (the default before 0.3.0-rc.3): pass --backup-dir ${shellArgument(legacy)}` : ''));
  }
  return mine[mine.length - 1]!.file;
}

/**
 * Restore without reading the current configuration, for a server whose
 * export fails (HTTP 500 after a resource holding a character XML forbids was
 * saved, seen on 4.5.0): no preview, no undo backup, no name or version check.
 */
async function restoreWithBrokenExport(client: MirthClientExt, serverId: string, file: string | undefined, flags: RestoreFlags, target: string): Promise<void> {
  try {
    await client.getServerConfigurationXml();
    fail('the server can export its configuration; run restore without --export-broken, which shows a preview and saves an undo backup first');
  } catch (err) {
    if (err instanceof CliError) throw err;
    // A proxy timeout or a dropped connection on a healthy server must not unlock a restore without preview or undo.
    if ((err as Partial<ApiError>).status !== 500) {
      fail(`cannot tell whether the export is broken: ${err instanceof Error ? err.message : String(err)}; --export-broken only proceeds when the server answers its export with HTTP 500`);
    }
  }
  const dir = backupDirOf(flags);
  const chosen = await chooseBackup(dir, file, serverId, target);
  const text = await readFile(chosen, 'utf8');
  const backup = parseBackup(text, chosen);
  const unsafe = await xmlSafetyProblem(backup);
  if (unsafe) fail(`${chosen} holds ${unsafe}`);
  const origin = await originOf(dir, chosen);
  if (!origin && !flags.force) {
    fail(`${chosen} is not in ${path.join(dir, MANIFEST)}, and without the server's export its name cannot be compared either; pass --force to restore it anyway`);
  }
  if (origin && origin.serverId !== serverId && !flags.force) {
    fail(`${chosen} was taken from ${origin.host} (server ID ${origin.serverId}), not this server (${serverId}); pass --force to restore it here anyway`);
  }
  process.stdout.write(
    `Restore ${chosen}\nto ${target} (installation ${serverId}), replacing its ENTIRE configuration${flags.deploy ? ', then redeploy all channels' : ''}.\n` +
      'The server cannot export its configuration, so there is no preview, no undo backup and no version check.\n',
  );
  if (!flags.yes && (await ask(`Type the installation ID (${serverId}) to continue: `)) !== serverId) {
    process.stdout.write('aborted.\n');
    return;
  }
  await client.putServerConfigurationXml(text, { deploy: flags.deploy === true, overwriteConfigMap: flags.overwriteConfigMap === true });
  let afterText: string;
  try {
    afterText = await client.getServerConfigurationXml();
  } catch (err) {
    fail(`sent ${chosen} to ${target}, but the server still cannot export its configuration: ${err instanceof Error ? err.message : String(err)}; inspect it in the Administrator`);
  }
  const differ = planPush(backup, parseBackup(afterText, 'the server configuration'), {}, undefined, { wholeReplace: true }).changes;
  if (differ.length > 0) {
    fail(`restored, but these differ from the backup afterwards: ${differ.map((c) => c.label).join(', ')}; inspect the server`);
  }
  process.stdout.write(`restored ${chosen} to ${target}; the server exports its configuration again\n`);
}

addBackupDirFlags(addConnectionFlags(
  program
    .command('restore')
    .description('Replace the entire server configuration with a backup (default: the newest backup of this server)')
    .argument('[file]', 'backup XML to restore')
    .option('--deploy', 'redeploy all channels afterwards', false)
    .option('--overwrite-config-map', 'also replace the configuration map', false)
    .option('--force', 'restore a backup taken from another server', false)
    .option('--export-broken', 'the server cannot export its configuration (HTTP 500): restore without a preview, undo backup or version check', false)
    .option('-y, --yes', 'skip the confirmation prompt', false),
)).action(async (file: string | undefined, flags: RestoreFlags) => {
  if (!flags.yes && !process.stdin.isTTY) fail('no terminal to confirm on; pass --yes');
  const conn = await selectConnection(undefined, flags, { write: true });
  const target = targetOf(conn);
  const dir = backupDirOf(flags);
  await withClient(conn, async (client, serverId) => {
    if (flags.exportBroken) {
      await restoreWithBrokenExport(client, serverId, file, flags, target);
      return;
    }
    let currentText: string;
    try {
      currentText = await client.getServerConfigurationXml();
    } catch (err) {
      fail(`cannot read the server's current configuration: ${err instanceof Error ? err.message : String(err)}. ` +
        'If its export is broken (for example HTTP 500), restore with --export-broken, which skips the preview and the undo backup');
    }
    const current = parseBackup(currentText, 'the server configuration');
    const chosen = await chooseBackup(dir, file, serverId, target);
    const text = await readFile(chosen, 'utf8');
    const backup = parseBackup(text, chosen);
    const unsafe = await xmlSafetyProblem(backup);
    if (unsafe) fail(`${chosen} holds ${unsafe}`);

    // A backup of another server would replace this one's configuration with it.
    const origin = await originOf(dir, chosen);
    if (origin) {
      if (origin.serverId !== serverId && !flags.force) {
        fail(`${chosen} was taken from ${origin.host} (server ID ${origin.serverId}), not this server (${serverId}); pass --force to restore it here anyway`);
      }
    } else {
      // Not one of this directory's backups: only the names can be compared.
      const [fromContent, fromServer] = [configuredName(backup), configuredName(current)];
      if (fromContent !== '' && fromServer !== '' && fromContent !== fromServer && !flags.force) {
        fail(`${chosen} is a backup of ${fromContent}, not ${fromServer}; pass --force to restore it here anyway`);
      }
      process.stderr.write(`warning: ${chosen} is not in ${path.join(dir, MANIFEST)}, so which server it came from cannot be checked\n`);
    }

    // Older servers cannot read a newer configuration; Mirth converts older ones.
    const [bv, sv] = [backup['@_version'], current['@_version']];
    if (typeof bv === 'string' && typeof sv === 'string' && numericVersion(bv) && numericVersion(sv)) {
      if (compareVersions(bv, sv) > 0) fail(`${chosen} is from Mirth ${bv}, newer than this server (${sv}); it cannot be restored here`);
      if (compareVersions(bv, sv) < 0) process.stderr.write(`note: ${chosen} is from Mirth ${bv}; the server (${sv}) will convert it\n`);
    } else {
      process.stderr.write(`warning: cannot compare the backup's Mirth version (${String(bv ?? 'none')}) with the server's (${String(sv ?? 'none')})\n`);
    }

    const plan = planPush(backup, current, {}, undefined, { wholeReplace: true });
    process.stdout.write(`Restore ${chosen}\nto ${target}, replacing its ENTIRE configuration${flags.deploy ? ', then redeploy all channels' : ''}.\n`);
    printNameChange(backup, current);
    if (plan.changes.length > 0) {
      process.stdout.write('Channel, library and template changes:\n');
      printChanges(plan);
    }
    const keptMap = plan.notPushed.includes('configurationMap') && !flags.overwriteConfigMap;
    const replaced = plan.notPushed.filter((k) => !(keptMap && k === 'configurationMap'));
    if (replaced.length > 0) process.stdout.write(`also replaced: ${replaced.join(', ')}\n`);
    if (keptMap) process.stdout.write('configuration map differs but is kept (--overwrite-config-map replaces it)\n');
    if (!flags.yes && !(await confirm('Continue?'))) {
      process.stdout.write('aborted.\n');
      return;
    }

    // What the preview showed must still be what gets replaced; --force does
    // not cover this (it is about which server the backup is from).
    const freshText = await client.getServerConfigurationXml();
    if (!sameServerConfig(parseBackup(freshText, 'the server configuration'), current)) {
      fail('the server changed while this restore was being confirmed; nothing was restored. Run it again to review the new state');
    }
    // The undo: the configuration about to be replaced. The backup being
    // restored is protected from rotation.
    const undo = await saveServerBackup(client, freshText, conn, flags, chosen);
    process.stdout.write(`saved the current configuration to ${undo} (undo with: ${undoCommand(undo, conn, flags)})\n`);
    printUndoLimits(conn, flags);

    const afterBackup = parseBackup(await client.getServerConfigurationXml(), 'the server configuration');
    if (!sameServerConfig(parseBackup(freshText, 'the server configuration'), afterBackup)) {
      fail('the server changed during the undo backup; nothing was restored. Run it again to review the new state');
    }

    await client.putServerConfigurationXml(text, { deploy: flags.deploy === true, overwriteConfigMap: flags.overwriteConfigMap === true });
    const after = parseBackup(await client.getServerConfigurationXml(), 'the server configuration');
    const differ = planPush(backup, after, {}, undefined, { wholeReplace: true }).changes;
    if (differ.length > 0) {
      fail(`restored, but these differ from the backup afterwards: ${differ.map((c) => c.label).join(', ')}; inspect the server`);
    }
    process.stdout.write(`restored ${chosen} to ${target}\n`);
  });
});

const channelCommand = program.command('channel').description("Change channels' runtime state on the server (pause, resume, stop, start)");
const STATE_HELP: Record<StateAction, string> = {
  pause: 'Pause channels: their source stops reading, so messages wait upstream, while queued messages keep flowing',
  resume: 'Resume paused channels',
  stop: 'Stop channels',
  start: 'Start stopped channels',
};
for (const action of STATE_ACTIONS) {
  addConnectionFlags(
    channelCommand.command(action)
      .description(STATE_HELP[action])
      .argument('<dir>', "working-tree directory (selects the server and checks it is this tree's installation)")
      .argument('<channels...>', 'channel names or ids on the server, matched exactly')
      .option('--plan-only', "list each channel's current and target state and the plan hash; change nothing (no prompt)", false)
      .option('--expect-plan <hash>', 'act only if the plan still has this hash (from --plan-only); otherwise change nothing')
      .option('--json', 'print the plan (with --plan-only) or the result (with --yes) as one JSON document', false)
      .option('-y, --yes', 'skip the confirmation prompt', false),
  ).action((dir: string, names: string[], flags: StateFlags) => changeChannelState(action, dir, names, flags));
}

// --- logs -----------------------------------------------------------------------

interface LogFlags extends ConnectionFlags, JsonFlags {
  dotenv?: string;
  limit?: string;
  follow?: boolean;
  interval?: string;
  level?: Level;
  grep?: string;
  channel?: string[];
  since?: string;
  name?: string;
  outcome?: 'SUCCESS' | 'FAILURE';
}

interface LogSession {
  client: MirthClientExt;
  serverId: string;
  /** For `--json`: who answered and how the connection was chosen. */
  header: Record<string, unknown>;
  redact: <T>(value: T) => T;
  showAck: boolean;
}

/**
 * Connect for a logs command. `dir` only selects the tree's profile and is
 * checked to be that installation, as for `diff`. Everything printed is
 * redacted with the password and the env file's values, plus the tree's
 * placeholder values from the environment.
 */
async function withLogSession(dir: string | undefined, flags: LogFlags, fn: (session: LogSession) => Promise<void>): Promise<void> {
  const root = dir === undefined ? undefined : path.resolve(dir);
  if (root) assertTree(root);
  const conn = await selectConnection(root, flags);
  const envFile = root ? await envFileFor(root, flags, conn) : flags.dotenv ? path.resolve(flags.dotenv) : conn.dotenv;
  const fileEnv = envFile ? await readEnvFile(envFile) : {};
  // Both the file's value and an environment override of it: old log lines can quote either.
  const values = Object.values(fileEnv);
  if (root) {
    const overlaid = await loadEnv(envFile!);
    for (const name of placeholderNames(await engine.implode({ root }))) values.push(overlaid[name] ?? '');
  }
  const secrets = serverTextSecrets(conn.password, Object.fromEntries(values.map((v, i) => [String(i), v])));
  // Errors and warnings printed outside the log items go through scrubKnown.
  for (const value of values) rememberSecret(value);
  const redact = <T>(value: T): T => redactDeep(value, secrets);
  const treeServerId = root ? (await readMeta(root))?.serverId : undefined;
  await withClient(conn, async (client, serverId) => {
    assertTreeInstallation(treeServerId, serverId, conn);
    if (!flags.json) process.stderr.write(`${redact(describeConnection(conn, serverId, envFile))}\n`);
    await fn({
      client,
      serverId,
      header: redact({ target: targetOf(conn), serverId, connection: connectionJson(conn, serverId, envFile) }),
      redact,
      showAck: conn.logAck === true,
    });
  }, { quiet: true });
}

function printLogLine(flags: LogFlags, kind: string, item: object, text: string): void {
  process.stdout.write(flags.json && flags.follow ? `${JSON.stringify({ kind, ...item })}\n` : `${text}\n`);
}

/**
 * Poll every `interval` seconds until Ctrl+C. A failed poll is reported and
 * retried, so a brief outage doesn't end the tail; five in a row do. Ctrl+C
 * during a poll a stalled server never answers ends the loop at once; a
 * second Ctrl+C gets Node's default exit, since the handlers are `once`.
 */
async function followLoop(intervalS: number, poll: () => Promise<void>, redact: (text: string) => string): Promise<void> {
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const stopped = new Promise<'stopped'>((resolve) => stop.signal.addEventListener('abort', () => resolve('stopped'), { once: true }));
  let failures = 0;
  try {
    while (!stop.signal.aborted) {
      await delay(intervalS * 1000, undefined, { signal: stop.signal }).catch(() => undefined);
      if (stop.signal.aborted) break;
      try {
        const polled = poll();
        polled.catch(() => undefined);
        if (await Promise.race([polled, stopped]) === 'stopped') break;
        failures = 0;
      } catch (err) {
        if (err instanceof ReasonError || ++failures >= 5) throw err;
        process.stderr.write(`warning: poll failed, retrying: ${redact(errorText(err))}\n`);
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/**
 * The last id to follow from after a poll found nothing new. Both buffers are
 * in memory and their ids start again at 1 when Mirth restarts; without this,
 * every line until the ids pass the old ones would be dropped silently.
 */
async function idAfterQuietPoll(newest: () => Promise<number | undefined>, last: number, what: string): Promise<number> {
  const top = await newest();
  if (last === 0 || (top !== undefined && top >= last)) return last;
  process.stderr.write(`note: the ${what} started again (Mirth restarted?); following it from the start\n`);
  return 0;
}

function assertIntervalNeedsFollow(flags: LogFlags): void {
  if (flags.interval !== undefined && !flags.follow) fail('--interval needs --follow', 'flag-conflict');
}

async function logsServer(dir: string | undefined, flags: LogFlags): Promise<void> {
  const limit = parseLimit(flags.limit);
  const interval = parseInterval(flags.interval);
  assertIntervalNeedsFollow(flags);
  const filtered = Boolean(flags.level || flags.grep);
  await withLogSession(dir, flags, async ({ client, header, redact }) => {
    // Filtering happens here, not on the server, so read the whole window and keep the newest matches.
    // --grep sees only redacted text, so a match can't confirm a redacted value.
    const keep = (items: ServerLogItem[]) => redact(items.filter(i => atLeast(i.level, flags.level))).filter(i => matchesGrep(i, flags.grep));
    const fetched = await client.getServerLogs(filtered ? MAX_LIMIT : limit);
    const items = keep(fetched).slice(-limit);
    if (flags.json && !flags.follow) {
      writeJson({ kind: 'server', ...header, items });
      return;
    }
    for (const item of items) printLogLine(flags, 'server', item, formatServerItem(item));
    if (!flags.follow) return;
    let last = fetched.at(-1)?.id ?? 0;
    await followLoop(interval, async () => {
      const fresh = (await client.getServerLogs(MAX_LIMIT, last)).filter(i => i.id > last);
      if (fresh.length === 0) {
        last = await idAfterQuietPoll(async () => (await client.getServerLogs(1)).at(-1)?.id, last, 'server log');
        return;
      }
      if (fresh.length === MAX_LIMIT && fresh[0]!.id > last + 1) process.stderr.write(`warning: more than ${MAX_LIMIT} lines arrived between polls; ${fresh[0]!.id - last - 1} were skipped\n`);
      for (const item of keep(fresh)) printLogLine(flags, 'server', item, formatServerItem(item));
      last = fresh.at(-1)?.id ?? last;
    }, redact);
  });
}

async function logsConnections(dir: string | undefined, flags: LogFlags): Promise<void> {
  const limit = parseLimit(flags.limit);
  const interval = parseInterval(flags.interval);
  assertIntervalNeedsFollow(flags);
  await withLogSession(dir, flags, async ({ client, header, redact }) => {
    const channels = flags.channel?.length ? await channelsOnServer(client, flags.channel) : null;
    const fetched = channels
      ? (await Promise.all(channels.map(c => client.getConnectionLogs(limit, { channelId: c.id })))).flat().sort((a, b) => a.id - b.id)
      : await client.getConnectionLogs(limit);
    const items = redact(fetched.slice(-limit));
    if (flags.json && !flags.follow) {
      writeJson({ kind: 'connections', ...header, channels: redact(channels), items });
      return;
    }
    for (const item of items) printLogLine(flags, 'connections', item, formatConnectionItem(item));
    if (!flags.follow) return;
    const wanted = channels ? new Set(channels.map(c => c.id)) : null;
    let last = fetched.at(-1)?.id ?? 0;
    if (last === 0) last = (await client.getConnectionLogs(1)).at(-1)?.id ?? 0;
    await followLoop(interval, async () => {
      const fresh = (await client.getConnectionLogs(MAX_LIMIT, { lastLogId: last })).filter(i => i.id > last);
      if (fresh.length === 0) {
        last = await idAfterQuietPoll(async () => (await client.getConnectionLogs(1)).at(-1)?.id, last, 'connection log');
        return;
      }
      for (const item of redact(fresh.filter(i => !wanted || wanted.has(i.channelId)))) printLogLine(flags, 'connections', item, formatConnectionItem(item));
      last = fresh.at(-1)?.id ?? last;
    }, redact);
  });
}

async function logsEvents(dir: string | undefined, flags: LogFlags): Promise<void> {
  const limit = parseLimit(flags.limit);
  const since = flags.since === undefined ? undefined : parseSince(flags.since);
  await withLogSession(dir, flags, async ({ client, header, redact }) => {
    const levels = eventLevels(flags.level);
    const items = redact(await client.getEvents({
      limit, ...(since ? { since } : {}), ...(levels ? { levels } : {}), ...(flags.name ? { name: flags.name } : {}), ...(flags.outcome ? { outcome: flags.outcome } : {}),
    }));
    if (flags.json) {
      writeJson({ kind: 'events', ...header, since: since?.toISOString() ?? null, items });
      return;
    }
    for (const event of items) process.stdout.write(`${formatEvent(event)}\n`);
  });
}

async function logsErrors(dir: string | undefined, flags: LogFlags): Promise<void> {
  const limit = parseLimit(flags.limit);
  const since = parseSince(flags.since ?? DEFAULT_ERRORS_SINCE);
  await withLogSession(dir, flags, async ({ client, header, redact, showAck }) => {
    const idsAndNames = await client.getChannelIdsAndNames();
    const selected = flags.channel?.length
      ? await channelsOnServer(client, flags.channel, idsAndNames)
      : [...idsAndNames].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
    const neverDeployed: string[] = [];
    const unknown: UnknownErrors[] = [];
    let left = limit;
    const channels: ChannelErrors[] = [];
    // One channel at a time, and its messages after its count: overlapping dated requests can each get a wrong answer (see checkedCount).
    for (const c of selected) {
      const checked = await checkedCount({
        count: maxMessageId => client.countMessages(c.id, { status: 'ERROR', since, maxMessageId }),
        stored: page => client.getStoredMessages(c.id, { status: 'ERROR', ...page }),
        since,
      });
      if (checked.contradicted) {
        unknown.push({ id: c.id, name: redact(c.name), errored: null, unknownReason: 'count-contradicted' });
        continue;
      }
      const errored = checked.count;
      if (errored === null) neverDeployed.push(redact(c.name));
      if (!errored) continue;
      const messages: ErroredMessage[] = [];
      const seen = new Set<number>();
      // Each message arrives with its whole content (see getErroredMessages),
      // so read small pages and keep only the error text of each.
      const want = Math.min(left, errored);
      for (let offset = 0, misses = 0; messages.length < want && misses < DATED_ATTEMPTS;) {
        const size = Math.min(ERRORS_PAGE, want - messages.length), from = offset;
        const page = await askDated(() => client.getErroredMessages(c.id, size, since, from, { showAck }));
        // A misread date can reach back past the window too.
        if (page.some(m => m.receivedDate !== null && Date.parse(m.receivedDate) < since.getTime())) {
          misses++;
          continue;
        }
        offset += page.length;
        // A message erroring mid-read shifts the pages; skip the repeat.
        const added = page.filter(m => !seen.has(m.messageId));
        for (const m of added) seen.add(m.messageId);
        messages.push(...added);
        // An overlapping request can empty a page too, so ask again; but the count can also exceed what is readable (pruned messages).
        if (added.length === 0) misses++;
      }
      messages.sort((a, b) => a.messageId - b.messageId);
      left -= messages.length;
      channels.push(redact({ id: c.id, name: c.name, errored, messages }));
    }
    if (flags.json) {
      writeJson({ kind: 'errors', ...header, since: since.toISOString(), logAck: showAck, checked: selected.length, neverDeployed, channels, unknown });
      return;
    }
    const sinceText = flags.since ?? DEFAULT_ERRORS_SINCE;
    const known = selected.length - unknown.length;
    if (channels.length === 0 && (known > 0 || unknown.length === 0)) process.stdout.write(`no errored messages in ${known} channel(s) since ${since.toISOString()} (${sinceText})\n`);
    for (const c of channels) process.stdout.write(`${formatChannelErrors(c)}\n`);
    if (unknown.length) process.stdout.write(`${formatUnknownErrors(unknown)}\n`);
    if (left === 0 && channels.some(c => c.messages.length < c.errored)) process.stderr.write(`note: showing at most ${limit} message(s); raise --limit (up to ${MAX_LIMIT}) or narrow with --channel or --since\n`);
    if (neverDeployed.length) process.stderr.write(`note: never deployed, so no messages: ${neverDeployed.join(', ')}\n`);
  });
}

interface StatsFlags extends LogFlags {
  zeroOnly?: boolean;
}

async function stats(dir: string | undefined, flags: StatsFlags): Promise<void> {
  if (flags.zeroOnly && flags.since === undefined) {
    fail('listing only the channels that received nothing needs a window to check', 'flag-conflict', 'add --since, for example --since 30d');
  }
  const now = new Date();
  const since = flags.since === undefined ? null : parseSince(flags.since, now);
  await withLogSession(dir, flags, async ({ client, header, redact }) => {
    const statuses = new Map((await client.getChannelStatistics()).map(s => [s.channelId, s]));
    const settings = await client.getChannelSettings();
    const names = new Map([...statuses.values()].map(s => [s.channelId, s.channelName]));
    const selected = flags.channel?.length
      ? (await channelsOnServer(client, flags.channel, names)).map(c => statuses.get(c.id)!)
      : [...statuses.values()].sort((a, b) => a.channelName.localeCompare(b.channelName));
    const rows: StatsRow[] = [];
    // One channel at a time: overlapping counts can each get a wrong answer (see checkedCount).
    for (const status of selected) {
      const window = since && await windowCount({
        count: maxMessageId => client.countMessages(status.channelId, { since, maxMessageId }),
        stored: page => client.getStoredMessages(status.channelId, page),
        since,
        now,
        deployed: isDeployed(status),
        revisionDelta: status.revisionDelta,
        pruneMetaDataDays: settings.get(status.channelId)?.pruneMetaDataDays ?? null,
        lifetimeReceived: status.lifetime.received,
        storageMode: async () => storageModeOf(await client.getChannel(status.channelId)),
      });
      // Only the names are free text; a secret whose value is a word such as STARTED must not rewrite the rest.
      rows.push(statsRow({ ...status, channelName: redact(status.channelName), connectors: status.connectors.map(c => ({ ...c, name: redact(c.name) })) }, settings.get(status.channelId), window));
    }
    const channels = flags.zeroOnly ? rows.filter(r => r.receivedInWindow === 0) : rows;
    const unknown = flags.zeroOnly ? rows.filter(r => r.receivedInWindow === null) : null;
    if (flags.json) {
      writeJson({ kind: 'stats', ...header, since: since?.toISOString() ?? null, checked: rows.length, channels, unknown });
      return;
    }
    if (unknown) {
      process.stdout.write(`${formatZeroOnly(channels, unknown, rows.length, since!)}\n`);
      return;
    }
    if (since) process.stdout.write(`window: since ${since.toISOString()} (${flags.since})\n`);
    for (const row of rows) process.stdout.write(`${formatStats(row)}\n`);
  });
}

const logsCommand = program.command('logs').description('Read the server log, connection log, audit events and channel errors (reads only)');
const LOG_TREE_ARG = "working-tree directory (optional; selects the tree's profile and checks it is that installation)";
const LIMIT_HELP = `most items to show, 1 to ${MAX_LIMIT} (default ${DEFAULT_LIMIT})`;
const levelOption = (help: string) => new Option('--level <level>', help).choices(LEVELS);

const addRedactionFlag = (cmd: Command): Command =>
  cmd.option('--dotenv <path>', "env file whose values are redacted from the output (default: the tree's or the profile's)");

function addLogFlags(cmd: Command, follow: boolean): Command {
  addRedactionFlag(addConnectionFlags(cmd))
    .option('--limit <n>', LIMIT_HELP)
    .option('--json', follow ? 'print one JSON document; with --follow, one JSON object per line' : 'print the result as one JSON document on stdout', false);
  if (follow) {
    cmd.option('-f, --follow', 'keep polling and print new items until Ctrl+C', false)
      .option('--interval <seconds>', `with --follow: seconds between polls, ${MIN_INTERVAL_S} to ${MAX_INTERVAL_S} (default ${DEFAULT_INTERVAL_S})`);
  }
  return cmd;
}

addLogFlags(logsCommand.command('server')
  .description("The server log (the Server Log extension's in-memory buffer, not history), oldest first")
  .argument('[dir]', LOG_TREE_ARG)
  .addOption(levelOption('show only this level and above'))
  .option('--grep <text>', 'show only lines containing this text (case-insensitive; message, category and stack)'), true)
  .action((dir: string | undefined, flags: LogFlags) => logsServer(dir, flags));

addLogFlags(logsCommand.command('connections')
  .description("Connector state changes (connected, idle, error) from the dashboard's in-memory connection log, oldest first")
  .argument('[dir]', LOG_TREE_ARG)
  .option('--channel <name>', 'only this channel, by exact name or id (repeatable)', collect), true)
  .action((dir: string | undefined, flags: LogFlags) => logsConnections(dir, flags));

addLogFlags(logsCommand.command('events')
  .description('Audit events from the database (deploys, logins, setting changes), oldest first')
  .argument('[dir]', LOG_TREE_ARG)
  .option('--since <when>', 'only events since a duration ago (30m, 1h, 2d) or an ISO 8601 date-time')
  .addOption(levelOption('show only this level and above (INFO is every event)'))
  .option('--name <text>', 'only events whose name contains this text')
  .addOption(new Option('--outcome <outcome>', 'only events with this outcome').choices(OUTCOMES)), false)
  .action((dir: string | undefined, flags: LogFlags) => logsEvents(dir, flags));

addLogFlags(logsCommand.command('errors')
  .description("Per channel, the count of errored messages in the window and each one's error text, never its content")
  .argument('[dir]', LOG_TREE_ARG)
  .option('--channel <name>', 'only this channel, by exact name or id (repeatable)', collect)
  .option('--since <when>', `window start: a duration ago (30m, 1h, 2d) or an ISO 8601 date-time (default ${DEFAULT_ERRORS_SINCE})`), false)
  .action((dir: string | undefined, flags: LogFlags) => logsErrors(dir, flags));

addJsonFlag(addRedactionFlag(addConnectionFlags(program.command('stats')
  .description('Per channel, what it received, filtered, sent and errored, and with --since whether it received anything in that window (reads only)')
  .argument('[dir]', LOG_TREE_ARG)
  .option('--since <when>', 'also count the messages received since a duration ago (30m, 1h, 30d) or an ISO 8601 date-time')
  .option('--channel <name>', 'only this channel, by exact name or id (repeatable)', collect)
  .option('--zero-only', 'with --since: list only the channels that received nothing, and separately those Mirth can\'t tell', false))))
  .action((dir: string | undefined, flags: StatsFlags) => stats(dir, flags));

addJsonFlag(addEnvFlag(addConnectionFlags(
  program
    .command('diff')
    .description('Diff a working tree against the live server configuration (exit 0 = same, 1 = differences, 2 = error)')
    .argument('<dir>', 'working-tree directory')
    // Usage errors must not read as "differences found" either.
    .exitOverride((err) => {
      process.exitCode = err.exitCode === 0 ? 0 : 2;
      throw err;
    }),
))).action(async (dir: string, flags: ConnectionFlags & EnvFlags & JsonFlags) => {
  errorExitCode = 2;
  const root = path.resolve(dir);
  assertTree(root);

  const conn = await selectConnection(root, flags);
  const envFile = await envFileFor(root, flags, conn);
  const treeServerId = (await readMeta(root))?.serverId;
  const { fetched, serverId } = await withClient(conn, async (client, serverId) => {
    // Against another installation every resource would read as a difference.
    assertTreeInstallation(treeServerId, serverId, conn);
    return { fetched: await client.getServerConfiguration(), serverId };
  }, { envFile, quiet: flags.json });
  const tree = await engine.implode({ root });
  const env = await loadEnv(envFile);
  const unsetTreeOnly = assertEnvComplete(tree, fetched, env, envFile, conn);
  // Compare like with like: the server's credentials become the placeholders
  // the tree holds. Values that differ from the env file are named, never shown.
  const { config: templatedRemote, envUpdates, notes } = templatize(fetched, tree, env);
  const messages: string[] = [
    ...Object.keys(envUpdates).map((name) => `${name} differs between the server and the env file`),
    ...notes,
    ...(unsetTreeOnly.length > 0 ? [`no value yet for ${unsetTreeOnly.join(', ')}, used only by resources the server doesn't have`] : []),
    ...await xmlProblems(root, tree),
  ];
  // Redact both sides the same way, so neither can print a secret and a raw
  // secret held on both sides doesn't read as a difference.
  const allow = (await readAllow(root)).ignore;
  // Line endings are normalised too: push ignores them because Mirth rewrites them on save.
  // So are revisions and timestamps, which Mirth bumps on any save or restore:
  // compare content, and report newer revisions separately.
  const staleRevisions = newerOnServer(tree, templatedRemote);
  if (staleRevisions.length > 0) {
    messages.push(`${staleRevisions.length} resource(s) have a newer revision on the server; pull to update the tree's baseline, or adopt it when the content already matches`);
  }
  const treeView = scanSecrets(redactKnownSecrets(normalizeEolDeep(withSortedConfigMap(withoutVolatile(tree)))), { mode: 'redact', allow });
  const serverView = scanSecrets(redactKnownSecrets(normalizeEolDeep(withSortedConfigMap(withoutVolatile(templatedRemote)))), { mode: 'redact', allow });
  if (treeView.findings.length > 0) {
    messages.push(`the tree holds ${treeView.findings.length} unextracted secret(s), redacted below; pull --extract-secrets`);
  }
  if (serverView.findings.length > 0) messages.push(`${serverView.findings.length} possible secret(s) on the server are redacted below`);
  if (!flags.json) for (const m of messages) process.stderr.write(`note: ${m}\n`);

  const tmp = await mkdtemp(path.join(tmpdir(), 'channelvault-diff-'));
  try {
    // Both sides are exploded fresh from their configs, into tmp/tree and
    // tmp/server, and compared from tmp so paths print as tree/… and server/….
    await engine.explode(treeView.config, { root: path.join(tmp, 'tree') });
    await engine.explode(serverView.config, { root: path.join(tmp, 'server') });
    await mkdir(path.join(tmp, '.empty'));
    const chunks: string[] = [];
    // Only what explode owns; per directory, because git diff --no-index takes two paths.
    for (const d of MANAGED_DIRS) {
      const local = existsSync(path.join(tmp, 'tree', d)) ? `tree/${d}` : '.empty';
      const server = existsSync(path.join(tmp, 'server', d)) ? `server/${d}` : '.empty';
      if (local === '.empty' && server === '.empty') continue;
      // Pin line-ending handling so the answer doesn't depend on the user's git
      // config, and match push, which ignores CR-only differences.
      const result = spawnSync(
        'git',
        ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-color', '--ignore-cr-at-eol', local, server],
        { encoding: 'utf8', cwd: tmp },
      );
      // spawnSync does NOT throw when the binary is missing or the spawn fails --
      // it returns { error, status: null }. Treating an empty stdout as "no diff"
      // would print a confident false-clean on the exact gate users run before a
      // destructive push, so inspect the outcome explicitly.
      //   git diff --no-index exits 0 when identical, 1 when differences exist;
      //   any other code (or a spawn error) is a real failure.
      if (result.error) {
        fail(`failed to run git (is it installed and on PATH?): ${result.error.message}`);
      }
      if (result.status !== 0 && result.status !== 1) {
        const stderr = (result.stderr ?? '').trim();
        fail(`git diff failed (exit ${result.status ?? 'null'})${stderr ? `: ${stderr}` : ''}`);
      }
      const chunk = (result.stdout ?? '').trim();
      if (chunk !== '') chunks.push(chunk);
    }
    const out = chunks.join('\n');
    // A secret changed on the server is drift too, even though both sides show
    // the same placeholder; name it, never its value.
    const secretDrift = Object.keys(envUpdates);
    const clean = out === '' && secretDrift.length === 0;
    if (!clean) process.exitCode = 1;
    if (flags.json) {
      const files = await changedFiles(path.join(tmp, 'tree'), path.join(tmp, 'server'));
      writeJson({ clean, serverId, connection: connectionJson(conn, serverId, envFile), files, secretDrift, staleRevisions, notes: messages, patch: out });
    } else if (clean) {
      process.stdout.write('no differences — working tree matches the server.\n');
    } else {
      if (out !== '') process.stdout.write(out + '\n');
      if (secretDrift.length > 0) {
        process.stdout.write(`secret values differ between the server and the env file: ${secretDrift.join(', ')}\n`);
      }
    }
  } finally {
    await rm(tmp, RM_OPTS);
  }
});

/**
 * Files that differ between two exploded trees, by path relative to the
 * working tree. Both sides were normalised to LF before exploding, so a byte
 * comparison agrees with the patch.
 */
async function changedFiles(treeDir: string, serverDir: string): Promise<Array<{ path: string; change: 'modified' | 'only-in-tree' | 'only-on-server' }>> {
  const [local, remote] = await Promise.all([treeFiles(treeDir), treeFiles(serverDir)]);
  const remoteSet = new Set(remote);
  const files: Array<{ path: string; change: 'modified' | 'only-in-tree' | 'only-on-server' }> = [];
  for (const p of local) {
    if (!remoteSet.has(p)) files.push({ path: p, change: 'only-in-tree' });
    else if ((await readFile(path.join(treeDir, p), 'utf8')) !== (await readFile(path.join(serverDir, p), 'utf8'))) files.push({ path: p, change: 'modified' });
  }
  const localSet = new Set(local);
  for (const p of remote) if (!localSet.has(p)) files.push({ path: p, change: 'only-on-server' });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

addJsonFlag(addEnvFlag(
  program
    .command('status')
    .description('Summarize a working tree, and say which connection profile live commands would use')
    .argument('<dir>', 'working-tree directory'),
)).action(async (dir: string, flags: JsonFlags & EnvFlags) => {
  const root = path.resolve(dir);
  assertTree(root);
  const config = await engine.implode({ root });
  const s = summarize(config);
  const meta = await readMeta(root);
  const connection = await offlineConnection(meta?.serverId);
  if (flags.json) {
    writeJson({
      root, source: meta?.source ?? null, pulledAt: meta?.pulledAt ?? null, engineVersion: meta?.engineVersion ?? null,
      serverId: meta?.serverId ?? null, connection, counts: s,
      xmlForbiddenChars: forbiddenXmlChars(config),
    });
    return;
  }
  for (const p of await xmlProblems(root, config)) process.stderr.write(`warning: ${p}\n`);
  if (meta) {
    process.stdout.write(`source:  ${meta.source}\n`);
    process.stdout.write(`pulled:  ${meta.pulledAt}\n`);
    process.stdout.write(`engine:  ${meta.engineVersion ?? 'unknown'}\n`);
    if (meta.serverId) process.stdout.write(`server:  installation ${meta.serverId}\n`);
  }
  process.stdout.write(`connect: ${'problem' in connection
    ? connection.problem
    : `${connection.profile ? `profile ${connection.profile}` : 'no profile'}, ${connection.url} as ${connection.user}, chosen by ${connection.source}` +
      `${connection.passwordConfigured ? '' : ' (no password configured)'}`}\n`);
  process.stdout.write(
    `channels:               ${s.channels}\n` +
      `channel groups:         ${s.channelGroups}\n` +
      `code template libs:     ${s.codeTemplateLibraries}\n` +
      `code templates:         ${s.codeTemplates}\n`,
  );
});

/** Which connection a read of this tree would use, without connecting or needing its password. */
async function offlineConnection(treeServerId: string | undefined): Promise<
  { profile: string | null; url: string; user: string; source: string; passwordConfigured: boolean } | { problem: string }
> {
  try {
    const profiles = await loadProfiles();
    const credentials = await readCredentials();
    const conn = resolveConnection({
      flags: {},
      env: process.env,
      profiles,
      // Resolve as if every password were set, then report the real state.
      credentials: Object.fromEntries(Object.keys(profiles).map(n => [n, ''])),
      ...(treeServerId ? { treeServerId } : {}),
    });
    const passwordConfigured = conn.profile ? Object.prototype.hasOwnProperty.call(credentials, conn.profile) : true;
    return { profile: conn.profile ?? null, url: urlOf(conn), user: conn.user, source: conn.source, passwordConfigured };
  } catch (err) {
    if (!(err instanceof ReasonError)) throw err;
    return { problem: `${err.reason ? `[${err.reason}] ` : ''}${err.message}` };
  }
}

// --- profiles -----------------------------------------------------------------

function needTerminal(what: string): void {
  if (!process.stdin.isTTY) fail(`${what} asks at a terminal; run it yourself in a terminal (agents cannot)`, 'no-terminal');
}

async function askPassword(prompt: string): Promise<string> {
  const password = await ask(prompt, { secret: true });
  if (password.length < 8) fail('a profile password needs at least 8 characters; nothing was saved', 'weak-password');
  return password;
}

function connectionOfProfile(name: string, profile: Profile, password: string): Connection {
  return {
    host: profile.host,
    port: profile.port,
    user: profile.user,
    password,
    https: profile.https !== false,
    insecure: profile.insecure === true,
    ...(profile.tlsFingerprint ? { tlsFingerprint: profile.tlsFingerprint } : {}),
    source: 'profile-flag',
    passwordSource: 'credentials',
    profile: name,
    ...(profile.serverId ? { serverId: profile.serverId } : {}),
  };
}

/** Log in as the profile and return the installation that answered. */
async function loginCheck(conn: Connection): Promise<string> {
  rememberSecret(conn.password, { stdout: true });
  activeConnection = conn;
  return withClient(conn, async (_client, serverId) => serverId, { quiet: true });
}

function existingProfile(profiles: Profiles, name: string): Profile {
  const profile = Object.hasOwn(profiles, name) ? profiles[name] : undefined;
  if (!profile) fail(`no profile named ${name} (${Object.keys(profiles).join(', ') || 'none saved'})`, 'profile-unknown');
  return profile;
}

/** The checks `profile add` and `profile set` make before saving `profile` as `name` among `profiles`. */
function assertProfileValid(profiles: Profiles, name: string, profile: Profile): void {
  const problems = profileProblems({ ...profiles, [name]: profile });
  if (profile.dotenv && existsSync(profile.dotenv) && statSync(profile.dotenv).isDirectory()) {
    problems.push(`profile ${name}: dotenv ${profile.dotenv} is a folder; name the env file inside it`);
  } else if (profile.dotenv && gitWouldCommit(profile.dotenv)) {
    problems.push(`profile ${name}: git does not ignore ${profile.dotenv}, which will hold secret values; add it to .gitignore, or choose a file outside every repository`);
  }
  if (problems.length > 0) fail(problems.join('\n'), 'profile-invalid');
}

/** Fail unless the saved profile is still `expected`: another process may have changed it while this one waited at a prompt. */
async function profilesUnchanged(name: string, expected: Profile): Promise<Profiles> {
  const latest = await loadProfiles();
  if (!isDeepStrictEqual(Object.hasOwn(latest, name) ? latest[name] : undefined, expected)) fail(`profile ${name} was changed meanwhile; nothing was saved`, 'profile-changed');
  return latest;
}

addJsonFlag(
  program
    .command('init-vscode')
    .description('Write .vscode/tasks.json with tasks for pull, diff, status, push and backup (and .vscode/settings.json when there is none)')
    .argument('<dir>', 'working-tree directory (need not exist yet)')
    .option('--workspace <folder>', 'the folder you open in VS Code, when it is above the tree (default: <dir>)')
    .option('--force', 'replace an existing .vscode/tasks.json (an existing settings.json is never replaced)', false),
).action(async (dir: string, flags: JsonFlags & { workspace?: string; force?: boolean }) => {
  const { root, workspace } = initFolders(dir, flags.workspace, 'tasks can only name a tree in the folder VS Code opens');
  const folder = path.join(workspace, '.vscode');
  const tasksFile = path.join(folder, 'tasks.json');
  const settingsFile = path.join(folder, 'settings.json');
  if (!flags.force && existsSync(tasksFile)) fail(`${tasksFile} already exists; nothing was written. Pass --force to replace it`, 'file-exists');
  const profiles = await loadProfiles();
  const names = Object.keys(profiles).sort();
  const serverId = existsSync(path.join(root, 'channelvault.json')) ? (await readMeta(root))?.serverId : undefined;
  const owners = serverId ? profilesFor(profiles, serverId) : [];
  // Two owners is [profile-ambiguous] to the CLI itself, so neither is preselected.
  const owner = owners.length === 1 ? owners[0] : undefined;
  const command = await cliCommand(workspace);
  const tasks = vscodeTasks({ tree: treeArg(workspace, root), command, profiles: names, ...(owner ? { defaultProfile: owner } : {}) });
  await mkdir(folder, { recursive: true });
  await writeFile(tasksFile, `${JSON.stringify(tasks, null, 2)}\n`, { encoding: 'utf8', flag: flags.force ? 'w' : 'wx' });
  const settingsWritten = await writeJsonIfAbsent(settingsFile, VSCODE_SETTINGS);
  if (flags.json) {
    writeJson({ tasksFile, settingsFile, settingsWritten, command: command.join(' '), profiles: names, defaultProfile: owner ?? null });
    return;
  }
  process.stdout.write(`wrote ${tasksFile} (runs \`${command.join(' ')}\`; Terminal > Run Task)\n`);
  if (settingsWritten) process.stdout.write(`wrote ${settingsFile}\n`);
  else process.stdout.write(`left ${settingsFile} as it is; to hide .secrets/ add ${JSON.stringify(VSCODE_SETTINGS)}\n`);
  if (names.length === 0) process.stdout.write('note: no saved profiles, so the tasks ask for a profile name; add one with `channelvault profile add`, then rerun with --force to pick from a list\n');
  else process.stdout.write(`the tasks offer the profiles saved now (${names.join(', ')}); after adding one, rerun with --force\n`);
});

addJsonFlag(
  program
    .command('init-agents')
    .description('Add a channelvault section to AGENTS.md (created, or appended to; never overwritten) and write Claude Code deny rules to .claude/settings.json when there is none')
    .argument('<dir>', 'working-tree directory (need not exist yet)')
    .option('--workspace <folder>', 'the repository folder agents start in, when it is above the tree (default: <dir>)')
    .option('--file <name>', 'the instructions file, relative to the workspace', 'AGENTS.md')
    .option('--no-claude-settings', 'skip .claude/settings.json')
    .option('--force', 'replace the file\'s existing channelvault section (the rest of the file is kept; an existing settings.json is never replaced)', false),
).action(async (dir: string, flags: JsonFlags & { workspace?: string; file: string; claudeSettings: boolean; force?: boolean }) => {
  const { root, workspace } = initFolders(dir, flags.workspace, 'the instructions can only name a tree in the repository agents start in');
  const agentsFile = path.resolve(workspace, flags.file);
  // Written through a link (CLAUDE.md -> AGENTS.md is common), so the link stays a link; checked after following it.
  const target = await canonical(agentsFile);
  const realWorkspace = await canonical(workspace);
  if (!isWithin(target, realWorkspace) || samePath(target, realWorkspace)) fail(`--file ${flags.file} is not a file inside the workspace ${workspace} (links followed)`, 'file-outside-workspace');
  if (existsSync(target) && statSync(target).isDirectory()) fail(`${agentsFile} is a folder; --file names the instructions file`, 'file-outside-workspace');
  const command = await cliCommand(workspace);
  const section = agentsSection({ tree: relativeTree(workspace, root), command, version: VERSION });
  const existing = existsSync(target) ? await readFile(target, 'utf8') : null;
  const merged = mergeSection(existing, section, AGENTS_SECTION, flags.force === true, agentsFile);
  const settingsFile = flags.claudeSettings ? path.join(workspace, '.claude', 'settings.json') : null;
  const settings = claudeSettings(command);
  // Settings first: once the section is written a plain rerun is [file-exists], so a failure must come before it.
  const settingsWritten = settingsFile ? await writeJsonIfAbsent(settingsFile, settings) : false;
  await mkdir(path.dirname(target), { recursive: true });
  await writePrivate(target, merged.text, existing === null ? 0o666 : statSync(target).mode & 0o777);
  const guide = guideUrl(VERSION);
  if (flags.json) {
    writeJson({
      agentsFile, section: merged.action, settingsFile, settingsWritten,
      ...(settingsFile && !settingsWritten ? { permissionsToMerge: settings.permissions } : {}),
      command: command.join(' '), guide,
    });
    return;
  }
  process.stdout.write(`${merged.action === 'created' ? 'wrote' : merged.action === 'appended' ? 'added a channelvault section to' : 'replaced the channelvault section in'} ${agentsFile}\n`);
  if (settingsFile && settingsWritten) process.stdout.write(`wrote ${settingsFile} (deny rules for secrets and person-only commands; MCP writes ask first)\n`);
  else if (settingsFile) process.stdout.write(`left ${settingsFile} as it is; merge these rules into its "permissions" yourself:\n${JSON.stringify(settings.permissions, null, 2)}\n`);
  if (path.basename(agentsFile) === 'AGENTS.md' && !existsSync(path.join(workspace, 'CLAUDE.md'))) {
    process.stdout.write('note: Claude Code reads CLAUDE.md; create one holding the line @AGENTS.md, or rerun with --file CLAUDE.md\n');
  }
  process.stdout.write(`the full guide: ${guide}\n`);
});

program
  .command('mcp [root]')
  .description('Serve channelvault to an AI agent over MCP on stdin and stdout: read tools, and writes that need a plan hash and a named profile. Every tree a tool reaches must be inside [root] (default: the current folder)')
  .action(async (rootArg: string | undefined) => {
    // Loaded here so the SDK costs nothing to every other command.
    const { serveMcp } = await import('./mcp/server.js');
    const root = path.resolve(rootArg ?? '.');
    if (!existsSync(root)) fail(`${root} does not exist`, 'root-missing');
    process.stderr.write(`channelvault ${VERSION} MCP server; trees must be inside ${root}\n`);
    // Each tool runs this same CLI as a child; a debugger flag would make the child fight over the port.
    const execArgv = process.execArgv.filter((a) => !a.startsWith('--inspect'));
    await serveMcp({ root, version: VERSION, cli: { execPath: process.execPath, prefix: [...execArgv, process.argv[1]!] } });
  });

const profileCommand = program.command('profile').description(`Manage connection profiles (${path.join('~', '.channelvault', 'profiles.json')}; passwords in its credentials file)`);

addJsonFlag(profileCommand.command('list').description('List the saved profiles (never their passwords)')).action(async (flags: JsonFlags) => {
  const profiles = await loadProfiles();
  const credentials = await readCredentials();
  const rows = Object.entries(profiles).map(([name, p]) => ({
    name,
    url: urlOf({ https: p.https !== false, host: p.host, port: p.port }),
    user: p.user,
    serverId: p.serverId ?? null,
    tlsFingerprint: p.tlsFingerprint ?? null,
    insecure: p.insecure === true,
    dotenv: p.dotenv ?? null,
    logAck: p.logAck === true,
    passwordConfigured: Object.prototype.hasOwnProperty.call(credentials, name),
  }));
  if (flags.json) {
    writeJson({ profilesFile: profilesFile(), profiles: rows });
    return;
  }
  if (rows.length === 0) {
    process.stdout.write(`no profiles in ${profilesFile()}; add one at a terminal with: channelvault profile add <name> --host <host> --port <port> --user <user>\n`);
    return;
  }
  for (const r of rows) {
    const tls = r.tlsFingerprint ? `pinned ${formatFingerprint(r.tlsFingerprint).slice(0, 11)}…` : r.insecure ? 'certificate not checked' : r.url.startsWith('https') ? 'CA-verified' : 'plain http';
    process.stdout.write(`${r.name}  ${r.url} as ${r.user}  installation ${r.serverId ?? '(not recorded)'}  ${tls}` +
      `${r.dotenv ? `  env file ${r.dotenv}` : ''}${r.logAck ? '  logs show acknowledgments' : ''}${r.passwordConfigured ? '' : '  (no password: run profile set-password)'}\n`);
  }
});

profileCommand.command('add')
  .description('Add a profile at a terminal: confirm the server and its certificate, enter the password, record its installation')
  .argument('<name>', 'profile name (letters, digits, ".", "_", "-")')
  .requiredOption('--host <host>', 'Mirth server host')
  .requiredOption('--port <port>', 'Mirth server port')
  .requiredOption('--user <user>', 'username')
  .option('--dotenv <path>', "env file for this server's trees, used when a tree has no .env of its own")
  .option('--tls-fingerprint <sha256>', "the certificate's SHA-256 fingerprint, when you have it from the administrator")
  .option('--insecure', 'turn certificate verification off (loopback hosts only)', false)
  .option('--no-https', 'use http (loopback hosts only)')
  .action(async (name: string, flags: { host: string; port: string; user: string; dotenv?: string; tlsFingerprint?: string; insecure?: boolean; https?: boolean }) => {
    needTerminal('profile add');
    if (!PROFILE_NAME.test(name)) fail(`profile names are letters, digits, '.', '_' and '-', starting with a letter or digit: ${name}`, 'profile-invalid');
    const profiles = await loadProfiles();
    if (Object.hasOwn(profiles, name)) {
      fail(`profile ${name} already exists; change it with \`channelvault profile set ${name}\` (env file, user, port) or \`channelvault profile set-password ${name}\`, ` +
        `or remove it with \`channelvault profile remove ${name}\``, 'profile-exists');
    }
    const port = Number(flags.port);
    const profile: Profile = { host: flags.host, port, user: flags.user };
    if (flags.https === false) profile.https = false;
    if (flags.insecure) profile.insecure = true;
    if (flags.dotenv) profile.dotenv = path.resolve(flags.dotenv);
    if (flags.tlsFingerprint !== undefined) {
      const pin = normalizeFingerprint(flags.tlsFingerprint);
      if (!pin) fail('--tls-fingerprint must be a SHA-256 certificate fingerprint: 64 hex digits, colons allowed', 'bad-fingerprint');
      profile.tlsFingerprint = pin;
    }
    assertProfileValid(profiles, name, profile);
    const conn = connectionOfProfile(name, profile, '');
    process.stdout.write(`Add profile ${name}: ${urlOf(conn)} as ${profile.user}\n`);
    if (conn.https && !conn.insecure) {
      const presented = await (await mirthClient()).presentedFingerprint(profile.host, port);
      if (profile.tlsFingerprint && presented !== profile.tlsFingerprint) {
        fail(`the server presents certificate SHA-256 ${formatFingerprint(presented)}, not the --tls-fingerprint given; nothing was saved`, 'tls-pin-mismatch');
      }
      profile.tlsFingerprint = presented;
      process.stdout.write(`certificate SHA-256 ${formatFingerprint(presented)}\n` +
        'channelvault will accept only this certificate from this server. Compare it with the one the server administrator gave you.\n');
    }
    if (!(await confirm('Is this the right server?'))) {
      process.stdout.write('aborted.\n');
      return;
    }
    const password = await askPassword(`Password for ${profile.user}: `);
    profile.serverId = await loginCheck(connectionOfProfile(name, profile, password));
    // Another process may have saved profiles while this one was waiting at the prompts.
    const latest = await loadProfiles();
    if (Object.hasOwn(latest, name)) fail(`profile ${name} was added meanwhile; nothing was saved`, 'profile-exists');
    await saveProfiles({ ...latest, [name]: profile });
    await setCredential(name, password);
    process.stdout.write(`added profile ${name} (installation ${profile.serverId}); password stored in ${credentialsFile()}\n`);
  });

profileCommand.command('set-password')
  .description("Change a profile's stored password at a terminal; it is checked by logging in first")
  .argument('<name>', 'profile name')
  .action(async (name: string) => {
    needTerminal('profile set-password');
    const profile = existingProfile(await loadProfiles(), name);
    process.stdout.write(`Profile ${name}: ${urlOf(connectionOfProfile(name, profile, ''))} as ${profile.user}\n`);
    const password = await askPassword(`New password for ${profile.user}: `);
    await loginCheck(connectionOfProfile(name, profile, password));
    await setCredential(name, password);
    process.stdout.write(`stored the password for profile ${name}\n`);
  });

profileCommand.command('set')
  .description("Change a profile's env file, user, port or log-ack setting at a terminal; never its installation or certificate pin")
  .argument('<name>', 'profile name')
  .option('--dotenv <path>', "env file for this server's trees, used when a tree has no .env of its own")
  .option('--user <user>', "username; asks for that user's password and logs in before saving")
  .option('--port <port>', 'Mirth server port; logs in before saving, so it must reach the same installation and certificate')
  .option('--log-ack', "logs errors (and the MCP logs_errors tool) show a receiver's whole acknowledgment and a failed JavaScript Writer's response data, which can hold patient data")
  .option('--no-log-ack', "withhold a receiver's acknowledgment and response data from error text again (the default)")
  .action(async (name: string, flags: { dotenv?: string; user?: string; port?: string; logAck?: boolean }) => {
    needTerminal('profile set');
    const profiles = await loadProfiles();
    const profile = existingProfile(profiles, name);
    if (flags.dotenv === undefined && flags.user === undefined && flags.port === undefined && flags.logAck === undefined) {
      fail('nothing to change: pass --dotenv, --user, --port, --log-ack or --no-log-ack', 'profile-invalid');
    }
    const updated: Profile = { ...profile };
    if (flags.dotenv !== undefined) updated.dotenv = path.resolve(flags.dotenv);
    if (flags.user !== undefined) updated.user = flags.user;
    if (flags.port !== undefined) updated.port = Number(flags.port);
    if (flags.logAck === true) updated.logAck = true;
    if (flags.logAck === false) delete updated.logAck;
    assertProfileValid(profiles, name, updated);
    const onOff = (value: boolean | undefined) => (value ? 'on' : 'off');
    const changes = [
      ...(['dotenv', 'user', 'port'] as const)
        .filter(field => updated[field] !== profile[field])
        .map(field => `${field} ${profile[field] ?? '(none)'} -> ${updated[field]}`),
      ...(onOff(updated.logAck) !== onOff(profile.logAck) ? [`logAck ${onOff(profile.logAck)} -> ${onOff(updated.logAck)}`] : []),
    ];
    if (changes.length === 0) {
      process.stdout.write(`profile ${name} already has those settings\n`);
      return;
    }
    process.stdout.write(`Profile ${name}: ${changes.join(', ')}\n`);
    const loginNeeded = updated.user !== profile.user || updated.port !== profile.port;
    if (loginNeeded && !profile.serverId) {
      fail(`profile ${name} has no recorded installation to check a new user or port against; remove it and add it again`, 'profile-invalid');
    }
    // Without certificate checks, anything listening on the new port would receive the stored password.
    const verifiesServer = updated.https !== false && !updated.insecure;
    let newPassword: string | undefined;
    if (updated.user !== profile.user || (updated.port !== profile.port && !verifiesServer)) {
      newPassword = await askPassword(`Password for ${updated.user}: `);
      await loginCheck(connectionOfProfile(name, updated, newPassword));
    } else if (updated.port !== profile.port) {
      const password = (await readCredentials())[name];
      if (password === undefined) fail(`profile ${name} has no password yet; run \`channelvault profile set-password ${name}\` first`, 'no-password');
      await loginCheck(connectionOfProfile(name, updated, password));
    }
    const latest = await profilesUnchanged(name, profile);
    assertProfileValid(latest, name, updated);
    await saveProfiles({ ...latest, [name]: updated });
    if (newPassword !== undefined) {
      try {
        await setCredential(name, newPassword);
      } catch (err) {
        await saveProfiles({ ...latest, [name]: profile });
        throw err;
      }
    }
    process.stdout.write(`updated profile ${name}: ${changes.join(', ')}\n` +
      (flags.dotenv !== undefined ? `values already in another env file are not moved; move them to ${updated.dotenv} yourself\n` : '') +
      (updated.logAck && !profile.logAck ? 'logs errors now shows receivers\' acknowledgments and JavaScript Writers\' response data, which can hold patient data, to you and to any agent using this profile\n' : ''));
  });

profileCommand.command('remove')
  .description('Remove a profile and its stored password, at a terminal, after confirming')
  .argument('<name>', 'profile name')
  .action(async (name: string) => {
    needTerminal('profile remove');
    const profile = existingProfile(await loadProfiles(), name);
    process.stdout.write(`Profile ${name}: ${urlOf(connectionOfProfile(name, profile, ''))} as ${profile.user}, installation ${profile.serverId ?? '(not recorded)'}\n` +
      (profile.dotenv ? `Its env file ${profile.dotenv} is kept.\n` : ''));
    if (!(await confirm(`Remove profile ${name} and its stored password?`))) {
      process.stdout.write('aborted.\n');
      return;
    }
    const latest = await profilesUnchanged(name, profile);
    const rest = Object.fromEntries(Object.entries(latest).filter(([n]) => n !== name));
    const hadPassword = Object.hasOwn(await readCredentials(), name);
    // The password first: a profile left without one shows in `profile list`; a password left without a profile shows nowhere.
    await removeCredential(name);
    await saveProfiles(rest);
    process.stdout.write(`removed profile ${name}${hadPassword ? ` and its password from ${credentialsFile()}` : ''}\n`);
  });

addJsonFlag(profileCommand.command('check')
  .description('Log in with each profile (or the one named) and verify its certificate and installation')
  .argument('[name]', 'profile name')).action(async (name: string | undefined, flags: JsonFlags) => {
  const profiles = await loadProfiles();
  const credentials = await readCredentials();
  if (name) existingProfile(profiles, name);
  const names = name ? [name] : Object.keys(profiles);
  if (names.length === 0) fail(`no profiles in ${profilesFile()}`, 'no-connection');
  const results: Array<{ name: string; ok: boolean; serverId: string | null; problem: string | null }> = [];
  for (const n of names) {
    const password = credentials[n];
    if (password === undefined) {
      results.push({ name: n, ok: false, serverId: null, problem: `[no-password] run \`channelvault profile set-password ${n}\` at a terminal` });
      continue;
    }
    try {
      results.push({ name: n, ok: true, serverId: await loginCheck(connectionOfProfile(n, profiles[n]!, password)), problem: null });
    } catch (err) {
      results.push({ name: n, ok: false, serverId: null, problem: scrubKnown(describeError(err)) });
    }
  }
  if (results.some(r => !r.ok)) process.exitCode = 1;
  if (flags.json) {
    writeJson({ profiles: results });
    return;
  }
  for (const r of results) process.stdout.write(r.ok ? `${r.name}: ok, installation ${r.serverId}\n` : `${r.name}: FAILED ${r.problem}\n`);
});

profileCommand.command('repin')
  .description("Pin a profile's server certificate again after it was replaced, at a terminal")
  .argument('<name>', 'profile name')
  .action(async (name: string) => {
    needTerminal('profile repin');
    const profiles = await loadProfiles();
    const profile = existingProfile(profiles, name);
    if (profile.https === false || profile.insecure) fail(`profile ${name} does not check certificates, so there is nothing to pin`, 'profile-invalid');
    const password = (await readCredentials())[name];
    if (password === undefined) fail(`profile ${name} has no password yet; run \`channelvault profile set-password ${name}\` first`, 'no-password');
    const presented = await (await mirthClient()).presentedFingerprint(profile.host, profile.port);
    if (presented === profile.tlsFingerprint) {
      process.stdout.write(`profile ${name} already pins the certificate ${profile.host}:${profile.port} presents\n`);
      return;
    }
    process.stdout.write(`Profile ${name}: ${profile.host}:${profile.port}\n` +
      `pinned:    ${profile.tlsFingerprint ? formatFingerprint(profile.tlsFingerprint) : '(none)'}\n` +
      `presented: ${formatFingerprint(presented)}\n` +
      'Accept the new certificate only if the administrator replaced it and gave you this fingerprint; otherwise someone may be impersonating the server.\n');
    if (!(await confirm('Pin the presented certificate?'))) {
      process.stdout.write('aborted.\n');
      return;
    }
    const repinned = { ...profile, tlsFingerprint: presented };
    await loginCheck(connectionOfProfile(name, repinned, password));
    const latest = await loadProfiles();
    await saveProfiles({ ...latest, [name]: { ...existingProfile(latest, name), tlsFingerprint: presented } });
    process.stdout.write(`profile ${name} now pins ${formatFingerprint(presented)}\n`);
  });

// --- locks, recovery, errors -------------------------------------------------------

const unlocks: Array<() => Promise<void>> = [];
const locked: string[] = [];

/** Lock an env file outside the tree, the same way the tree is locked; once per file, since recovery may already hold it. */
async function lockAlso(file: string): Promise<void> {
  const key = await canonical(file);
  if (locked.some(l => samePath(l, key))) return;
  unlocks.push(await lockTree(path.resolve(file)));
  locked.push(key);
}

program.hook('preAction', async (_program, command) => {
  const name = command.name();
  if (!['explode', 'pull', 'adopt', 'push', 'implode', 'diff', 'status'].includes(name) || command.parent !== program) return;
  if (name === 'diff') errorExitCode = 2;
  const root = path.resolve(String(command.processedArgs[name === 'explode' ? 1 : 0]));
  unlocks.push(await lockTree(root));
  // Recovery runs before the connection is chosen, so it accepts any env file this tree could have used.
  const pending = await pendingEnvFile(root);
  if (pending === null) return;
  if (!isWithin(pending, await resolvedPath(root))) await lockAlso(pending);
  await recoverTree(root, await recoveryCandidates(root, command.opts<EnvFlags>()));
});

/** The message with its reason code, as printed after `error:`. */
function describeError(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  const reason = err instanceof ReasonError ? err.reason : code === 'TLS_PIN_MISMATCH' ? 'tls-pin-mismatch' : undefined;
  return `${reason ? `[${reason}] ` : ''}${err instanceof Error ? err.message : String(err)}`;
}

/** What to do about a certificate the client refused. */
async function certificateHint(code: string): Promise<string | undefined> {
  const conn = activeConnection;
  if (code === 'TLS_PIN_MISMATCH') {
    return conn?.profile
      ? `if the administrator replaced the certificate, check its new fingerprint with them and run \`channelvault profile repin ${conn.profile}\` at a terminal`
      : 'if the administrator replaced the certificate, check its new fingerprint with them and update --tls-fingerprint (or MIRTH_TLS_FINGERPRINT)';
  }
  if (!(await mirthClient()).UNTRUSTED_CERT_CODES.has(code)) return undefined;
  const presented = conn ? await (await mirthClient()).presentedFingerprint(conn.host, conn.port, 5_000).catch(() => undefined) : undefined;
  const pin = presented ? ` It presents SHA-256 ${formatFingerprint(presented)}.` : '';
  const loopback = conn ? isLoopback(conn.host) : false;
  return `the server's TLS certificate is not trusted (Mirth's default certificate is self-signed).${pin} ` +
    'Confirm that fingerprint with the server administrator, then save a profile at a terminal with ' +
    '`channelvault profile add <name> --host <host> --port <port> --user <user>`, which pins it' +
    `${presented ? `, or pass --tls-fingerprint ${presented} (or set MIRTH_TLS_FINGERPRINT)` : ', or pass --tls-fingerprint'}` +
    `${loopback ? '. For this loopback test server, --insecure turns verification off' : ''}.`;
}

addExamples(program);

program.parseAsync().catch(async (err: unknown) => {
  // Commander has already printed it and set the exit code.
  if (err instanceof CommanderError) return;
  process.stderr.write(`error: ${scrubKnown(describeError(err))}\n`);
  const code = (err as { code?: unknown } | null)?.code;
  const hint = err instanceof ReasonError && err.hint ? scrubKnown(err.hint) : typeof code === 'string' ? await certificateHint(code) : undefined;
  if (hint) process.stderr.write(`hint: ${hint}\n`);
  if (!(err instanceof ReasonError) && err instanceof Error && process.env.CHANNELVAULT_DEBUG) {
    process.stderr.write(`${scrubKnown(err.stack ?? '')}\n`);
  }
  process.exitCode = errorExitCode;
}).finally(async () => {
  for (const unlock of unlocks.reverse()) {
    try { await unlock(); }
    catch (err) {
      process.stderr.write(`error: could not release a lock: ${scrubKnown(err instanceof Error ? err.message : String(err))}\n`);
      process.exitCode = errorExitCode;
    }
  }
});
