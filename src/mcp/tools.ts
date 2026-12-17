import type { StandardSchemaWithJSON, ToolAnnotations } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { STATE_ACTIONS } from '../channelState.js';
import { LEVELS, MAX_LIMIT, OUTCOMES } from '../logs.js';

/**
 * `read`: changes nothing on the server (like the commands, it may take the
 * tree's lock, and push_plan creates the plan-hash key). `write`: changes the server or local
 * files, and needs a typed profile; push and channel_state also a planHash.
 */
export type Policy = 'read' | 'write';

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  summary: string;
  policy: Policy;
  /** Talks to a Mirth server (false: reads only local files). */
  live: boolean;
  input: S;
  /** The CLI arguments; null for a tool answered in-process. `dir` is already resolved inside the launch folder. */
  args: ((input: z.infer<S>, dir: string | undefined) => string[]) | null;
}

const dir = z.string().min(1).optional().describe('working-tree directory, inside the folder the server was started in (default: that folder)');
const readProfile = z.string().min(1).optional().describe("connection profile; default: the one the tree's installation selects");
const writeProfile = z.string().min(1).describe('connection profile, named explicitly: writes never take one the tree or environment picked');
// Not checked here: the CLI refuses a malformed hash as [bad-plan-hash], the code agents already route on.
const planHash = z.string().describe('the planHash from the matching *_plan call, made with the same arguments; the write refuses [plan-stale] if the plan changed');
const names = (what: string) => z.array(z.string().min(1)).min(1).describe(what);
// No bounds here: the CLI refuses an out-of-range limit as [bad-limit], the code agents already route on.
const limit = z.number().int().optional().describe(`most items, 1 to ${MAX_LIMIT} (default 100)`);
const since = z.string().min(1).optional().describe('a duration ago (30m, 1h, 2d) or an ISO 8601 date-time');

/** `--name=value`, so a value starting with "-" can never read as another option. */
const opt = (name: string, value: string | number | undefined): string[] => (value === undefined ? [] : [`--${name}=${value}`]);
const each = (name: string, values: string[] | undefined): string[] => (values ?? []).flatMap((v) => opt(name, v));
const flag = (name: string, on: boolean | undefined): string[] => (on ? [`--${name}`] : []);

const pushOptions = {
  channels: z.array(z.string().min(1)).optional().describe('only these channels (names or ids)'),
  libraries: z.array(z.string().min(1)).optional().describe('only these code template libraries (names or ids)'),
  globalScripts: z.boolean().optional().describe('with channels or libraries: also push the global scripts'),
  configMapKeys: z.array(z.string().min(1)).optional().describe('push these configuration-map keys (alone: only these keys)'),
  allowDeletes: z.boolean().optional().describe('delete server resources missing from the tree'),
  deploy: z.boolean().optional().describe('redeploy the changed channels and the channels using changed code templates (deployed, enabled ones only)'),
  deployNew: z.boolean().optional().describe('also deploy the channels the push creates; implies deploy'),
  deployAll: z.boolean().optional().describe('redeploy every enabled channel deployed now; implies deploy'),
  force: z.boolean().optional().describe("overwrite resources changed on the server since the last pull"),
  wholeServer: z.boolean().optional().describe('replace the entire server configuration instead'),
  overwriteConfigMap: z.boolean().optional().describe('with wholeServer: also overwrite the configuration map'),
  pause: z.array(z.string().min(1)).optional().describe('pause these channels while pushing, then resume them'),
};

type PushOptions = z.infer<z.ZodObject<typeof pushOptions>>;

function pushArgs(o: PushOptions): string[] {
  return [
    ...each('channel', o.channels), ...each('library', o.libraries), ...flag('global-scripts', o.globalScripts),
    ...each('config-map-key', o.configMapKeys), ...flag('allow-deletes', o.allowDeletes), ...flag('deploy', o.deploy),
    ...flag('deploy-new', o.deployNew), ...flag('deploy-all', o.deployAll), ...flag('force', o.force),
    ...flag('whole-server', o.wholeServer), ...flag('overwrite-config-map', o.overwriteConfigMap), ...each('pause', o.pause),
  ];
}

const pushPlanInput = z.object({ dir, profile: readProfile, ...pushOptions }).strict();
const pushInput = z.object({ dir, profile: writeProfile, planHash, ...pushOptions }).strict();
const channelPlanInput = z.object({ dir, profile: readProfile, action: z.enum(STATE_ACTIONS), channels: names('channel names or ids on the server, matched exactly') }).strict();
const channelStateInput = channelPlanInput.extend({ profile: writeProfile, planHash }).strict();
const logsBase = { dir, profile: readProfile, limit };

/** Every option goes before `--`, so a directory or channel name starting with "-" stays an argument. */
const positional = (...values: string[]): string[] => ['--', ...values];

/** Infers each tool's input type for its `args`. */
const tool = <S extends z.ZodType>(def: ToolDef<S>): ToolDef<S> => def;

export const TOOLS = {
  status: tool({
    summary: "Summarise a working tree: its counts, where it was pulled from, and which profile live commands would use. Reads only the tree.",
    policy: 'read', live: false,
    input: z.object({ dir }).strict(),
    args: (_i, d) => ['status', '--json', ...positional(d!)],
  }),
  diff: tool({
    summary: 'Compare the tree with the live server: changed files, secret drift and a redacted patch. exitCode 1 means they differ.',
    policy: 'read', live: true,
    input: z.object({ dir, profile: readProfile }).strict(),
    args: (i, d) => ['diff', '--json', ...opt('profile', i.profile), ...positional(d!)],
  }),
  push_plan: tool({
    summary: 'Plan a push: what it would change, deploy and pause, what would stop it (wouldStop), and the planHash that push needs. Changes nothing.',
    policy: 'read', live: true,
    input: pushPlanInput,
    args: (i, d) => ['push', '--plan-only', '--json', ...opt('profile', i.profile), ...pushArgs(i), ...positional(d!)],
  }),
  push: tool({
    summary: "Push exactly the plan push_plan returned: pass its planHash and the same arguments. Backs up the server first and returns the backup's undo command.",
    policy: 'write', live: true,
    input: pushInput,
    args: (i, d) => ['push', '--yes', '--json', ...opt('expect-plan', i.planHash), ...opt('profile', i.profile), ...pushArgs(i), ...positional(d!)],
  }),
  channel_plan: tool({
    summary: "Plan pausing, resuming, stopping or starting channels: each channel's current and target state, what would stop it, and the planHash. Changes nothing.",
    policy: 'read', live: true,
    input: channelPlanInput,
    args: (i, d) => ['channel', i.action, '--plan-only', '--json', ...opt('profile', i.profile), ...positional(d!, ...i.channels)],
  }),
  channel_state: tool({
    summary: 'Pause, resume, stop or start channels exactly as channel_plan showed: pass its planHash and the same arguments. Returns the undo commands.',
    policy: 'write', live: true,
    input: channelStateInput,
    args: (i, d) => ['channel', i.action, '--yes', '--json', ...opt('expect-plan', i.planHash), ...opt('profile', i.profile), ...positional(d!, ...i.channels)],
  }),
  backup: tool({
    summary: "Save the server's configuration as a new backup in ~/.channelvault/backups (older ones beyond the kept count are deleted). Returns the file path only.",
    policy: 'write', live: true,
    input: z.object({ profile: writeProfile }).strict(),
    args: (i) => ['backup', '--json', ...opt('profile', i.profile)],
  }),
  profile_list: tool({
    summary: 'List the saved connection profiles (never their passwords).',
    policy: 'read', live: false,
    input: z.object({}).strict(),
    args: () => ['profile', 'list', '--json'],
  }),
  tree_channels: tool({
    summary: "List the tree's channels: id, name, whether enabled, description. Reads only the tree.",
    policy: 'read', live: false,
    input: z.object({ dir }).strict(),
    args: null,
  }),
  tree_libraries: tool({
    summary: "List the tree's code template libraries with their templates and the channels each is available to. Reads only the tree.",
    policy: 'read', live: false,
    input: z.object({ dir }).strict(),
    args: null,
  }),
  logs_server: tool({
    summary: "Read the server log (the in-memory buffer), oldest first. Log text can quote patient data: summarise it, don't copy it on.",
    policy: 'read', live: true,
    input: z.object({ ...logsBase, level: z.enum(LEVELS).optional().describe('this level and above'), grep: z.string().min(1).optional().describe('lines containing this text') }).strict(),
    args: (i, d) => ['logs', 'server', '--json', ...opt('profile', i.profile), ...opt('limit', i.limit), ...opt('level', i.level), ...opt('grep', i.grep), ...(d ? positional(d) : [])],
  }),
  logs_connections: tool({
    summary: "Read the dashboard's connection log (connector state changes), oldest first.",
    policy: 'read', live: true,
    input: z.object({ ...logsBase, channels: z.array(z.string().min(1)).optional().describe('only these channels (exact names or ids)') }).strict(),
    args: (i, d) => ['logs', 'connections', '--json', ...opt('profile', i.profile), ...opt('limit', i.limit), ...each('channel', i.channels), ...(d ? positional(d) : [])],
  }),
  logs_events: tool({
    summary: 'Read audit events (deploys, logins, setting changes), oldest first.',
    policy: 'read', live: true,
    input: z.object({
      ...logsBase, since,
      level: z.enum(LEVELS).optional().describe('this level and above'),
      name: z.string().min(1).optional().describe('events whose name contains this text'),
      outcome: z.enum(OUTCOMES).optional(),
    }).strict(),
    args: (i, d) => ['logs', 'events', '--json', ...opt('profile', i.profile), ...opt('limit', i.limit), ...opt('since', i.since), ...opt('level', i.level), ...opt('name', i.name), ...opt('outcome', i.outcome), ...(d ? positional(d) : [])],
  }),
  logs_errors: tool({
    summary: "Per channel, the count of errored messages in a window (default the last 24h) and each errored connector's error text, never message content. A channel in unknown has a count that can't be trusted, so it may or may not have errors: call again.",
    policy: 'read', live: true,
    input: z.object({ ...logsBase, since, channels: z.array(z.string().min(1)).optional().describe('only these channels (exact names or ids)') }).strict(),
    args: (i, d) => ['logs', 'errors', '--json', ...opt('profile', i.profile), ...opt('limit', i.limit), ...opt('since', i.since), ...each('channel', i.channels), ...(d ? positional(d) : [])],
  }),
  stats: tool({
    summary: "Per channel: state, enabled, and the counts of received, filtered, sent, errored and queued messages. With since, receivedInWindow says whether it still gets traffic; null means Mirth can't tell, not zero. Counts only.",
    policy: 'read', live: true,
    input: z.object({
      dir, profile: readProfile, since,
      channels: z.array(z.string().min(1)).optional().describe('only these channels (exact names or ids)'),
      zeroOnly: z.boolean().optional().describe('with since: only the channels that received nothing, and separately those Mirth can\'t tell'),
    }).strict(),
    args: (i, d) => ['stats', '--json', ...opt('profile', i.profile), ...opt('since', i.since), ...each('channel', i.channels), ...flag('zero-only', i.zeroOnly), ...(d ? positional(d) : [])],
  }),
} satisfies Record<string, ToolDef>;

export type ToolName = keyof typeof TOOLS;

export const TOOL_NAMES = Object.keys(TOOLS) as ToolName[];

/** Tools whose `dir` means "no tree" when left out, instead of the root. */
export const TREE_OPTIONAL: ReadonlySet<ToolName> = new Set(['logs_server', 'logs_connections', 'logs_events', 'logs_errors', 'stats']);

// Our own parse is the validator: given the zod schema, the SDK would reject bad arguments in its own words,
// without our { code, message } shape. So it gets the JSON form to advertise and passes arguments through.
export function advertised(schema: z.ZodType): StandardSchemaWithJSON {
  return {
    '~standard': {
      version: 1,
      vendor: 'channelvault',
      validate: (value) => ({ value }),
      jsonSchema: schema['~standard'].jsonSchema,
    },
  };
}

export function toolAnnotations(def: ToolDef): ToolAnnotations {
  const reads = def.policy === 'read';
  // Writes replace server configuration or runtime state, and backup rotation deletes old files.
  return { readOnlyHint: reads, destructiveHint: !reads, idempotentHint: reads, openWorldHint: def.live };
}
