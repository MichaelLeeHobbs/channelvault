import { spawn } from 'node:child_process';

import { isReasonCode } from '../reasons.js';
import { scrub, scrubDeep } from '../secrets/scrub.js';
import { ToolError } from './result.js';

/** How to start this channelvault's CLI: the Node binary, then its arguments before the command (loader flags, the script). */
export interface CliCommand {
  execPath: string;
  prefix: string[];
}

export interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Pushes take seconds to a minute; a call this long has hung on a server that stopped answering. */
const TIMEOUT_MS = 10 * 60_000;

/**
 * Top-level fields the CLI builds itself and has already redacted, passed
 * through whole: the agent reads them back (a hash, a backup path, an undo
 * command), and a value that happens to contain a secret would break them.
 */
const KEEP = new Set(['planHash', 'serverId', 'target', 'root', 'backup', 'file', 'undo', 'baselineFiles']);

/**
 * `stoppable: false` for writes: the CLI has no handler for being killed, so
 * stopping a push part-way skips resuming the channels it paused and returns no
 * backup or undo command.
 */
export function runCli(cli: CliCommand, args: string[], opts: { cwd: string; signal?: AbortSignal; stoppable: boolean }): Promise<CliRun> {
  const env = { ...process.env };
  // It adds Mirth's response bodies to errors, and those can echo credentials.
  delete env['CHANNELVAULT_DEBUG'];
  return new Promise((resolve, reject) => {
    // No shell and no terminal: arguments reach the CLI as given, and a prompt fails instead of waiting.
    const child = spawn(cli.execPath, [...cli.prefix, ...args], { cwd: opts.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
    const kill = () => child.kill();
    const timer = opts.stoppable ? setTimeout(kill, TIMEOUT_MS) : undefined;
    if (opts.stoppable && opts.signal?.aborted) kill();
    else if (opts.stoppable) opts.signal?.addEventListener('abort', kill, { once: true });
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      resolve({ status, stdout, stderr });
    });
  });
}

const lines = (text: string): string[] => text.split(/\r?\n/).filter((l) => l.trim() !== '');

/**
 * The CLI's JSON document, scrubbed of `secrets`; a document printed with a
 * non-zero exit (a failed redeploy, a channel that didn't move, `diff`'s
 * "differs") keeps its `exitCode`. Without one, the `error: [reason] …` the
 * CLI printed becomes a ToolError with that reason as its code. The CLI's
 * `hint:` lines are dropped: they say what to type at the CLI, and the tool
 * result carries the reason's MCP fix instead.
 */
export function interpret(run: CliRun, secrets: ReadonlySet<string>): unknown {
  const clean = (text: string) => scrub(text, secrets);
  const raw = lines(run.stderr);
  const messages = raw.map(clean);
  if (run.stdout.trim() !== '') {
    let doc: unknown;
    try {
      doc = JSON.parse(run.stdout);
    } catch {
      throw new ToolError('bad-output', 'the CLI printed something other than one JSON document', { messages: [...lines(clean(run.stdout)), ...messages] });
    }
    const extra = { ...(run.status === 0 ? {} : { exitCode: run.status }), ...(messages.length ? { messages } : {}) };
    const scrubbed = scrubDeep(doc, secrets, KEEP);
    return scrubbed !== null && typeof scrubbed === 'object' && !Array.isArray(scrubbed) ? { ...scrubbed, ...extra } : { result: scrubbed, ...extra };
  }
  // Line positions and the reason code come from the raw text: a secret that happens to be a word in a code ("channel") must not break routing.
  const at = raw.findIndex((l) => l.startsWith('error: '));
  if (at < 0) throw new ToolError('command-failed', `the CLI exited with ${run.status ?? 'a signal'} and printed no error`, { messages });
  const hintAt = raw.findIndex((l, i) => i > at && l.startsWith('hint: '));
  const rawBody = raw.slice(at, hintAt < 0 ? undefined : hintAt).join('\n').slice('error: '.length);
  const match = /^\[([a-z0-9-]+)\] /.exec(rawBody);
  const reason = match && isReasonCode(match[1]!) ? { code: match[1], prefix: match[0] } : undefined;
  const before = messages.slice(0, at);
  throw new ToolError(reason?.code ?? 'command-failed', clean(reason ? rawBody.slice(reason.prefix.length) : rawBody), {
    ...(before.length ? { messages: before } : {}),
  });
}
