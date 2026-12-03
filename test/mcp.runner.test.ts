import { describe, expect, it } from 'vitest';

import { ToolError } from '../src/mcp/result.js';
import { interpret, runCli, type CliCommand } from '../src/mcp/runner.js';

const secrets = new Set(['s3cret']);
const hash = 'ab'.repeat(32);

function thrown(fn: () => unknown): ToolError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ToolError) return error;
    throw error;
  }
  throw new Error('expected a ToolError');
}

describe('runCli', () => {
  const sleeper: CliCommand = { execPath: process.execPath, prefix: ['-e', 'setTimeout(() => process.stdout.write("done"), 500)'] };

  it('stops a read when the client cancels it', async () => {
    const run = await runCli(sleeper, [], { cwd: process.cwd(), signal: AbortSignal.abort(), stoppable: true });
    expect(run.stdout).toBe('');
  });

  it('lets a write finish when the client cancels it, since a push stopped part-way leaves channels paused', async () => {
    const run = await runCli(sleeper, [], { cwd: process.cwd(), signal: AbortSignal.timeout(50), stoppable: false });
    expect(run).toMatchObject({ status: 0, stdout: 'done' });
  });
});

describe('interpret', () => {
  it('returns the JSON document scrubbed, with no exitCode when the CLI succeeded', () => {
    expect(interpret({ status: 0, stdout: '{"note":"pass s3cret"}', stderr: '' }, secrets)).toEqual({ note: 'pass <redacted>' });
  });

  it('keeps exitCode and the scrubbed stderr lines when a JSON document came with a failing exit', () => {
    const result = interpret({ status: 2, stdout: '{"ok":false}', stderr: 'redeploy failed with s3cret\n\n' }, secrets);
    expect(result).toEqual({ ok: false, exitCode: 2, messages: ['redeploy failed with <redacted>'] });
  });

  it('keeps planHash and serverId whole even when a secret happens to appear inside them', () => {
    const shortSecret = new Set(['ab']);
    const result = interpret({ status: 0, stdout: JSON.stringify({ planHash: hash, serverId: 'xab', other: 'ab' }), stderr: '' }, shortSecret);
    expect(result).toMatchObject({ planHash: hash, serverId: 'xab' });
    expect((result as { other: string }).other).not.toContain('ab');
  });

  it('keeps the paths and undo commands it reads back whole, but scrubs a nested field the server named the same way', () => {
    const doc = { backup: { file: '/b/s3cret-1.xml', undo: 'channelvault restore /b/s3cret-1.xml' }, events: [{ serverId: 's3cret' }] };
    expect(interpret({ status: 0, stdout: JSON.stringify(doc), stderr: '' }, secrets)).toEqual({ ...doc, events: [{ serverId: '<redacted>' }] });
  });

  it('scrubs the free-form text in connection, and attribute names the server chose', () => {
    const doc = { connection: { problem: 'unknown field s3cret in profile' }, events: [{ attributes: { 's3cret-key': 'v' }, level: 'INFO' }] };
    expect(interpret({ status: 0, stdout: JSON.stringify(doc), stderr: '' }, secrets)).toEqual({
      connection: { problem: 'unknown field <redacted> in profile' },
      events: [{ attributes: { '<redacted>-key': 'v' }, level: 'INFO' }],
    });
  });

  it('reads the reason code before scrubbing, so a secret that is a word in a code cannot break routing', () => {
    const error = thrown(() => interpret({ status: 1, stdout: '', stderr: 'error: [channel-unknown] no channel named channel X\n' }, new Set(['channel'])));
    expect(error.code).toBe('channel-unknown');
    expect(error.message).toBe('no <redacted> named <redacted> X');
  });

  it('wraps a JSON array or scalar under result', () => {
    expect(interpret({ status: 0, stdout: '[1,2]', stderr: '' }, secrets)).toEqual({ result: [1, 2] });
  });

  it('turns the error line into a ToolError with its reason code, hint and earlier lines', () => {
    const error = thrown(() => interpret({
      status: 1,
      stdout: '',
      stderr: 'checking server\nerror: [plan-stale] the plan changed for s3cret\nhint: plan again\n',
    }, secrets));
    expect(error.code).toBe('plan-stale');
    expect(error.message).toBe('the plan changed for <redacted>');
    expect(error.detail).toEqual({ hint: 'plan again', messages: ['checking server'] });
  });

  it('uses command-failed for an error line without a reason, and when nothing was printed', () => {
    expect(thrown(() => interpret({ status: 1, stdout: '', stderr: 'error: something broke' }, secrets)).code).toBe('command-failed');
    expect(thrown(() => interpret({ status: null, stdout: '', stderr: '' }, secrets)).code).toBe('command-failed');
  });

  it('keeps a bracketed word that is no reason code in the message, so an agent never routes on a code the guide lacks', () => {
    const error = thrown(() => interpret({ status: 1, stdout: '', stderr: 'error: [not-a-code] something broke' }, secrets));
    expect(error.code).toBe('command-failed');
    expect(error.message).toBe('[not-a-code] something broke');
  });

  it('refuses stdout that is not one JSON document, without echoing a secret in it', () => {
    const error = thrown(() => interpret({ status: 0, stdout: 'Password: s3cret', stderr: '' }, secrets));
    expect(error.code).toBe('bad-output');
    expect(JSON.stringify(error.detail)).not.toContain('s3cret');
  });
});
