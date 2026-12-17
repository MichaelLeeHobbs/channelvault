/**
 * `channelvault mcp` as a client starts it: a real process speaking MCP over
 * stdin and stdout. test/mcp.test.ts uses an in-memory transport, so only this
 * file would catch a banner or log line on stdout, which breaks the client's parser.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startCli } from './helpers/cli.js';

type Running = ReturnType<typeof startCli>;

let root: string;
let running: Running | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'channelvault-stdio-'));
});

afterEach(async () => {
  const server = running;
  running = undefined;
  if (server && server.child.exitCode === null && server.child.signalCode === null) {
    server.child.kill();
    await server.finished;
  }
  await rm(root, { recursive: true, force: true });
});

describe('channelvault mcp over stdio', () => {
  it('answers initialize, and writes nothing but JSON-RPC to stdout', async () => {
    running = startCli(['mcp', root]);
    running.child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'channelvault-stdio-test', version: '1.0.0' } },
    })}\n`);
    await running.waitFor('"id":1');
    running.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    running.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    await running.waitFor('"id":2');
    running.child.stdin.end();
    const result = await running.finished;

    const lines = result.stdout.split(/\r?\n/).filter((line) => line !== '');
    const messages = lines.map((line) => JSON.parse(line) as { jsonrpc?: string; id?: number; result?: Record<string, unknown> });
    expect(messages.every((m) => m.jsonrpc === '2.0'), result.stdout).toBe(true);

    const initialized = messages.find((m) => m.id === 1)?.result;
    expect(initialized?.['protocolVersion'], result.stdout).toEqual(expect.any(String));
    expect(initialized?.['serverInfo'], result.stdout).toMatchObject({ name: expect.any(String) });
    expect(messages.find((m) => m.id === 2)?.result?.['tools'], result.stdout).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'status' })]));
    expect(result.stderr).toContain('MCP server');
  });
});
