import * as path from 'node:path';

import { McpServer, type Transport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

import { canonical, isWithin } from '../paths.js';
import { loadProfiles, readCredentials } from '../profiles.js';
import { readEnvFile } from '../secrets/envfile.js';
import { scrub, scrubDeep, serverTextSecrets } from '../secrets/scrub.js';
import { DATA_NOTE, dataResult, errorResult, ToolError } from './result.js';
import { interpret, runCli, type CliCommand } from './runner.js';
import { advertised, TOOL_NAMES, TOOLS, toolAnnotations, TREE_OPTIONAL, type ToolDef, type ToolName } from './tools.js';
import { treeChannels, treeLibraries } from './tree.js';

const INSTRUCTIONS = [
  'channelvault: a Mirth Connect server configuration kept as a git tree. Tools read the tree, compare it with the server, read logs, and write to the server.',
  'Write only when the user tells you to, and plan first, with the profile they named (ask if they named none): push_plan (or channel_plan) returns a planHash. Tell the user what the plan changes, and ask if it holds anything they did not ask for. Then call push (or channel_state) with the same arguments, the planHash and that profile. A plan that changed since is refused [plan-stale]: plan again.',
  'Errors carry a code (the CLI\'s reason code, such as plan-stale or installation-mismatch), a message saying what happened, and a fix saying what to do.',
  DATA_NOTE,
].join('\n');

export interface McpOptions {
  /** The launch folder: every `dir` resolves inside it. */
  root: string;
  version: string;
  cli: CliCommand;
}

/**
 * Env-file values shorter than this are left to the CLI's own pass: this pass
 * covers every profile at once, and a short value from some other profile's env
 * file ("prod", "east") would corrupt ordinary words and ids in every result.
 * Passwords have no floor, since the tree tools have no CLI pass.
 */
const ENV_VALUE_MIN = 6;

/**
 * Every value a tool's result could echo: saved profile passwords, MIRTH_PASS,
 * and the values in the tree's env file and every profile's. The CLI scrubs
 * its own output; this is the second pass, over what reaches the model.
 */
async function knownSecrets(root: string | undefined): Promise<Set<string>> {
  const secrets = new Set<string>();
  const credentials = await readCredentials().catch(() => ({} as Record<string, string>));
  const profiles = await loadProfiles().catch(() => ({}));
  for (const password of [...Object.values(credentials), process.env['MIRTH_PASS']]) {
    for (const v of serverTextSecrets(password, {})) secrets.add(v);
  }
  const envFiles = [...(root ? [path.join(root, '.env')] : []), ...Object.values(profiles).flatMap((p) => (p.dotenv ? [p.dotenv] : []))];
  for (const file of envFiles) {
    for (const v of serverTextSecrets(undefined, await readEnvFile(file).catch(() => ({})))) if (v.length >= ENV_VALUE_MIN) secrets.add(v);
  }
  return secrets;
}

async function resolveDir(root: string, dir: string | undefined, optional: boolean): Promise<string | undefined> {
  if (dir === undefined && optional) return undefined;
  const abs = path.resolve(root, dir ?? '.');
  const [real, realRoot] = await Promise.all([canonical(abs), canonical(root)]);
  if (!isWithin(real, realRoot)) {
    throw new ToolError('dir-outside-root', `${dir} is outside ${root}, the folder this MCP server was started in; start the server in a folder that holds every tree it should reach`);
  }
  return abs;
}

function scrubError(error: unknown, secrets: ReadonlySet<string>): ToolError {
  if (error instanceof ToolError) return new ToolError(error.code, scrub(error.message, secrets), scrubDeep(error.detail, secrets));
  return new ToolError('internal-error', scrub(error instanceof Error ? error.message : String(error), secrets));
}

async function call(name: ToolName, def: ToolDef, raw: unknown, options: McpOptions, signal: AbortSignal): Promise<unknown> {
  const parsed = def.input.safeParse(raw ?? {});
  if (!parsed.success) throw new ToolError('input-invalid', z.prettifyError(parsed.error));
  const input = parsed.data as { dir?: string };
  const dir = await resolveDir(options.root, input.dir, TREE_OPTIONAL.has(name) || !('dir' in (def.input as z.ZodObject).shape));
  const secrets = await knownSecrets(dir);
  try {
    if (def.args === null) return scrubDeep(name === 'tree_channels' ? await treeChannels(dir!, signal) : await treeLibraries(dir!, signal), secrets);
    return interpret(await runCli(options.cli, def.args(input, dir), { cwd: options.root, signal, stoppable: def.policy === 'read' }), secrets);
  } catch (error) {
    throw scrubError(error, secrets);
  }
}

export function createMcpServer(options: McpOptions): McpServer {
  const server = new McpServer({ name: 'channelvault', version: options.version }, { instructions: INSTRUCTIONS, capabilities: { tools: {} } });
  for (const name of TOOL_NAMES) {
    const def: ToolDef = TOOLS[name];
    server.registerTool(
      name,
      { description: `${def.summary} ${DATA_NOTE}`, inputSchema: advertised(def.input), annotations: toolAnnotations(def) },
      async (args, ctx) => {
        try {
          return dataResult(name, await call(name, def, args, options, ctx.mcpReq.signal));
        } catch (error) {
          return errorResult(name, error instanceof ToolError ? error : scrubError(error, new Set()));
        }
      },
    );
  }
  return server;
}

/** Serves on stdin and stdout until the client disconnects. Nothing else may write to stdout: it is the protocol channel. */
export async function serveMcp(options: McpOptions & { transport?: Transport; onError?: (error: Error) => void }): Promise<void> {
  await new Promise<void>((resolve) => {
    serveStdio(
      () => {
        const server = createMcpServer(options);
        server.server.onclose = () => resolve();
        return server;
      },
      {
        ...(options.transport ? { transport: options.transport } : {}),
        ...(options.onError ? { onerror: options.onError } : {}),
      },
    );
  });
}
