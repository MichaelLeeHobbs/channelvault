import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ACK_WITHHELD, RESPONSE_DATA_WITHHELD } from '../src/client/logs.js';
import type { CanonicalConfig } from '../src/types.js';
import { messageStore, startFakeMirth, type FakeMirth, type FakeRequest, type FakeResponse } from './helpers/fakeMirth.js';
import { runCli, startCli } from './helpers/cli.js';

const fixtureText = (name: string): string => readFileSync(new URL(`./fixtures/logs/${name}`, import.meta.url), 'utf8');
const fixture = (name: string): Record<string, unknown> => JSON.parse(fixtureText(name)) as Record<string, unknown>;

const PASSWORD = 'Sup3r-Secret-Pw';
const ENV_SECRET = 'db-pass-from-env';

function config(): CanonicalConfig {
  return {
    '@version': '4.5.2',
    channels: { channel: [
      { id: 'c1', name: 'ADT Router', revision: 1, exportData: { metadata: { enabled: true } } },
      { id: 'c2', name: 'Lab Feed', revision: 1, exportData: { metadata: { enabled: true } } },
      { id: 'c3', name: 'Never Deployed', revision: 1, exportData: { metadata: { enabled: true } } },
    ] },
  };
}

function serverLog(items: Array<{ id: number; level?: string; message: string; throwable?: string }>): FakeResponse {
  const list = items.map(i => ({ id: i.id, level: i.level ?? 'INFO', date: `2026-12-01 10:00:0${i.id % 10}.000 UTC`, threadName: 't', category: 'com.example.Cat', lineNumber: 1, message: i.message, throwableInformation: i.throwable ?? null }))
    .sort((a, b) => b.id - a.id);
  return { status: 200, body: { list: list.length ? { 'com.mirth.connect.plugins.serverlog.ServerLogItem': list } : null } };
}

type Reply = FakeResponse | undefined;
let dir: string, mirth: FakeMirth, env: NodeJS.ProcessEnv, handlers: Array<(r: FakeRequest) => Reply | Promise<Reply>>;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'channelvault-logs-'));
  mirth = await startFakeMirth(config());
  handlers = [];
  mirth.onRequest = async (r) => { for (const h of handlers) { const res = await h(r); if (res) return res; } };
  env = { MIRTH_HOST: '127.0.0.1', MIRTH_PORT: String(mirth.port), MIRTH_USER: 'u', MIRTH_PASS: PASSWORD, MIRTH_PROFILE: '' };
});
afterEach(async () => {
  await mirth?.close();
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const run = (...args: string[]) => runCli([...args, '--no-https'], env);
const on = (path: string, respond: (r: FakeRequest) => FakeResponse) => handlers.push(r => (r.path === `/api${path}` ? respond(r) : undefined));

describe('logs server', () => {
  it('prints the 4.5.2 buffer oldest first, and --json gives one document with the connection', async () => {
    on('/extensions/serverlog', () => ({ status: 200, body: fixture('serverlog.4.5.2.json') }));
    const text = await run('logs', 'server');
    expect(text.status, text.stderr).toBe(0);
    const lines = text.stdout.split('\n').filter(l => /^\d{4}-/.test(l));
    expect(lines.length).toBe(3);
    expect(lines).toEqual([...lines].sort());
    const json = await run('logs', 'server', '--json');
    expect(json.status, json.stderr).toBe(0);
    const doc = JSON.parse(json.stdout) as { kind: string; serverId: string; items: Array<{ id: number }>; connection: { url: string } };
    expect(doc).toMatchObject({ kind: 'server', serverId: mirth.serverId, connection: { url: `http://127.0.0.1:${mirth.port}` } });
    expect(doc.items.map(i => i.id)).toEqual([3, 4, 5]);
    expect(json.stderr).toBe('');
  });

  it('asks Mirth for --limit lines, and for the most it allows when filtering, then keeps the newest matches', async () => {
    const asked: string[] = [];
    on('/extensions/serverlog', (r) => {
      asked.push(r.query.fetchSize!);
      return serverLog([
        { id: 1, level: 'ERROR', message: 'old error' }, { id: 2, level: 'INFO', message: 'chatter' },
        { id: 3, level: 'WARN', message: 'Disk low' }, { id: 4, level: 'ERROR', message: 'new error' },
      ]);
    });
    expect((await run('logs', 'server', '--limit', '2')).status).toBe(0);
    const r = await run('logs', 'server', '--level', 'WARN', '--grep', 'ERROR', '--limit', '1', '--json');
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as { items: Array<{ message: string }> }).items.map(i => i.message)).toEqual(['new error']);
    expect(asked).toEqual(['2', '1000']);
  });

  it('redacts the password, env-file values and URL credentials from every line, before --grep sees it', async () => {
    const envFile = path.join(dir, 'prod.env');
    await writeFile(envFile, `DB_PASS=${ENV_SECRET}\nFLAG=1\n`);
    on('/extensions/serverlog', () => serverLog([
      { id: 1, level: 'ERROR', message: `login failed for u/${PASSWORD}`, throwable: `java.sql.SQLException: auth ${ENV_SECRET}\tat x.y(Z.java:1)` },
      { id: 2, level: 'ERROR', message: 'connect jdbc:postgresql://svc:Hunter2pw@db/x failed' },
    ]));
    const r = await run('logs', 'server', '--dotenv', envFile);
    expect(r.status, r.stderr).toBe(0);
    for (const secret of [PASSWORD, ENV_SECRET, 'Hunter2pw']) expect(r.stdout + r.stderr).not.toContain(secret);
    expect(r.stdout).toContain('login failed for u/<redacted>');
    const grep = await run('logs', 'server', '--dotenv', envFile, '--grep', ENV_SECRET, '--json');
    expect((JSON.parse(grep.stdout) as { items: unknown[] }).items).toEqual([]);
  });

  it('--follow prints only items newer than the last id seen, one JSON object per line', async () => {
    let polls = 0;
    on('/extensions/serverlog', (r) => {
      if (r.query.lastLogId === undefined) return serverLog([{ id: 1, message: 'first' }, { id: 2, message: 'second' }]);
      polls++;
      // The first poll repeats id 2, which must not print twice.
      return serverLog(Number(r.query.lastLogId) < 3 ? [{ id: 2, message: 'second' }, { id: 3, message: 'third' }] : polls === 2 ? [{ id: 4, message: 'fourth' }] : []);
    });
    const cli = startCli(['logs', 'server', '--follow', '--interval', '2', '--json', '--no-https'], env);
    await cli.waitFor('"fourth"');
    cli.child.kill('SIGINT');
    const result = await cli.finished;
    const ids = result.stdout.trim().split('\n').map(l => (JSON.parse(l) as { kind: string; id: number }));
    expect(ids.map(i => i.id)).toEqual([1, 2, 3, 4]);
    expect(ids.every(i => i.kind === 'server')).toBe(true);
    const lastLogIds = mirth.requests.filter(q => q.path.endsWith('/serverlog')).map(q => q.query.lastLogId);
    expect(lastLogIds.slice(0, 3)).toEqual([undefined, '2', '3']);
    // Windows has no catchable SIGINT for a child; elsewhere Ctrl+C ends the tail cleanly.
    if (process.platform !== 'win32') expect(result.status, result.stderr).toBe(0);
  });

  it('--follow notices the buffer starting again at id 1 after a Mirth restart, instead of dropping lines silently', async () => {
    let restarted = false;
    on('/extensions/serverlog', (r) => {
      if (!restarted) {
        if (r.query.lastLogId !== undefined) restarted = true;
        return r.query.lastLogId === undefined ? serverLog([{ id: 41, message: 'before' }, { id: 42, message: 'before 2' }]) : serverLog([]);
      }
      const after = [{ id: 1, message: 'after restart' }, { id: 2, message: 'after 2' }];
      return serverLog(after.filter(i => i.id > Number(r.query.lastLogId ?? 0)));
    });
    const cli = startCli(['logs', 'server', '--follow', '--interval', '2', '--no-https'], env);
    await cli.waitFor('after 2');
    cli.child.kill('SIGINT');
    const result = await cli.finished;
    expect(result.stderr).toContain('note: the server log started again');
    expect(result.stdout).toContain('after restart');
  });

  it('--level filters on the real level even when an env value is a level name', async () => {
    const envFile = path.join(dir, 'odd.env');
    await writeFile(envFile, 'LOG_LEVEL=ERROR\n');
    on('/extensions/serverlog', () => serverLog([{ id: 1, level: 'INFO', message: 'chatter' }, { id: 2, level: 'ERROR', message: 'bad' }]));
    const r = await run('logs', 'server', '--dotenv', envFile, '--level', 'ERROR', '--json');
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as { items: Array<{ id: number; level: string }> }).items).toEqual([expect.objectContaining({ id: 2, level: 'ERROR' })]);
  });

  it('with a tree, also redacts placeholder values that come from the environment, as in CI', async () => {
    const tree = path.join(dir, 'tree');
    mirth.config.configurationMap = { entry: [{ string: 'db.password', 'com.mirth.connect.util.ConfigurationProperty': { value: 'ci-only-secret-9', comment: '' } }] } as never;
    expect((await run('pull', tree)).status).toBe(0);
    const placeholderEnv = readFileSync(path.join(tree, '.env'), 'utf8').split('\n')[0]!.split('=')[0]!;
    await writeFile(path.join(tree, '.env'), '');
    on('/extensions/serverlog', () => serverLog([{ id: 1, level: 'ERROR', message: 'login failed with ci-only-secret-9' }]));
    const r = await runCli(['logs', 'server', tree, '--no-https'], { ...env, [placeholderEnv]: 'ci-only-secret-9' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('login failed with <redacted>');
  });

  it('redacts the env file\'s value even when the environment overrides it, since old lines quote the old value', async () => {
    const tree = path.join(dir, 'tree');
    mirth.config.configurationMap = { entry: [{ string: 'db.password', 'com.mirth.connect.util.ConfigurationProperty': { value: 'old-file-secret', comment: '' } }] } as never;
    expect((await run('pull', tree)).status).toBe(0);
    const name = readFileSync(path.join(tree, '.env'), 'utf8').split('\n')[0]!.split('=')[0]!;
    on('/extensions/serverlog', () => serverLog([{ id: 1, level: 'ERROR', message: 'old-file-secret then new-env-secret' }]));
    const r = await runCli(['logs', 'server', tree, '--no-https'], { ...env, [name]: 'new-env-secret' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('<redacted> then <redacted>');
  });

  it('a short password is redacted from the connection banner and the JSON header too', async () => {
    on('/extensions/serverlog', () => serverLog([]));
    const shortEnv = { ...env, MIRTH_USER: 'admin', MIRTH_PASS: 'admin' };
    const text = await runCli(['logs', 'server', '--no-https'], shortEnv);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stderr).toMatch(/^connection: /);
    expect(text.stderr).not.toContain('admin');
    const json = await runCli(['logs', 'server', '--json', '--no-https'], shortEnv);
    expect(json.stdout).not.toContain('admin');
  });

  it('a missing or disabled Server Log extension is [log-unavailable], not a raw 404', async () => {
    const r = await run('logs', 'server');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/error: \[log-unavailable\] server logs are unavailable: the Server Log extension/);
  });

  it(`refuses a --limit over the hard maximum, and --interval without --follow`, async () => {
    const r = await run('logs', 'server', '--limit', '5000');
    expect(r.stderr).toContain('[bad-limit]');
    expect(r.status).toBe(1);
    expect((await run('logs', 'server', '--interval', '3')).stderr).toContain('[flag-conflict]');
    expect(mirth.requests).toEqual([]);
  });
});

describe('logs connections', () => {
  it('--channel resolves by exact name or id and reads each channel\'s log', async () => {
    on('/extensions/dashboardstatus/connectionLogs/c2', () => ({ status: 200, body: fixture('connectionlogs.single.4.5.2.json') }));
    const r = await run('logs', 'connections', '--channel', 'Lab Feed', '--json');
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout) as { kind: string; channels: unknown; items: Array<{ event: string; connector: string }> };
    expect(doc.kind).toBe('connections');
    expect(doc.channels).toEqual([{ id: 'c2', name: 'Lab Feed' }]);
    expect(doc.items).toEqual([expect.objectContaining({ event: 'Idle', connector: 'Source: Channel Reader  (JSON -> JSON)' })]);
  });

  it('an unknown channel is refused with the channel command\'s reason code', async () => {
    const r = await run('logs', 'connections', '--channel', 'Nope');
    expect(r.stderr).toContain('[channel-unknown]');
    expect(r.status).toBe(1);
  });

  it('--follow with --channel prints only that channel\'s new items, redacted', async () => {
    const item = (logId: number, channelId: string, channelName: string, information: string | null) =>
      ({ logId, channelId, metadataId: 0, dateAdded: `2026-12-01 10:00:0${logId}.000`, channelName, connectorType: 'Source: TCP Listener', eventState: 'Idle', information });
    on('/extensions/dashboardstatus/connectionLogs/c1', () => ({ status: 200, body: { 'linked-list': { x: item(1, 'c1', 'ADT Router', null) } } }));
    on('/extensions/dashboardstatus/connectionLogs', (r) => ({ status: 200, body: { 'linked-list': Number(r.query.lastLogId) >= 1
      ? { x: [item(3, 'c1', 'ADT Router', `auth ${PASSWORD} failed`), item(2, 'c2', 'Lab Feed', 'other channel')] }
      : null } }));
    const cli = startCli(['logs', 'connections', '--channel', 'ADT Router', '--follow', '--interval', '2', '--no-https'], env);
    await cli.waitFor('failed');
    cli.child.kill('SIGINT');
    const result = await cli.finished;
    expect(result.stdout).toContain('auth <redacted> failed');
    expect(result.stdout).not.toContain(PASSWORD);
    expect(result.stdout).not.toContain('Lab Feed');
  });

  it('a missing Dashboard Connector Status Monitor extension is [log-unavailable]', async () => {
    const r = await run('logs', 'connections');
    expect(r.stderr).toMatch(/\[log-unavailable\] connection logs are unavailable: the Dashboard Connector Status Monitor extension/);
  });

  it('every channel by default, as text', async () => {
    on('/extensions/dashboardstatus/connectionLogs', () => ({ status: 200, body: fixture('connectionlogs.4.5.2.json') }));
    const r = await run('logs', 'connections');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split('\n')).toHaveLength(3);
    expect(r.stdout).toMatch(/\| (Source|Destination): .+: \w+/);
  });
});

describe('logs events', () => {
  it('passes the filters to Mirth in the forms it accepts', async () => {
    on('/events', () => ({ status: 200, body: fixture('events.3.12.0.json') }));
    const r = await run('logs', 'events', '--since', '2026-11-30T00:00:00Z', '--level', 'WARN', '--name', 'login', '--outcome', 'FAILURE', '--limit', '5', '--json');
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout) as { kind: string; since: string; items: Array<{ name: string }> };
    expect(doc).toMatchObject({ kind: 'events', since: '2026-11-30T00:00:00.000Z' });
    expect(doc.items.length).toBeGreaterThan(0);
    const url = mirth.requests.find(q => q.path === '/api/events')!;
    expect(url.query).toEqual({ limit: '5', offset: '0', level: 'ERROR', name: 'login', outcome: 'FAILURE' });
    // Mirth's level filter is an exact set, so a minimum of WARN is both levels.
    expect(url.queryAll.level).toEqual(['WARNING', 'ERROR']);
  });

  it('INFO and no --level send no level filter: every event', async () => {
    on('/events', () => ({ status: 200, body: { list: null } }));
    expect((await run('logs', 'events', '--level', 'INFO')).status).toBe(0);
    expect((await run('logs', 'events')).status).toBe(0);
    expect(mirth.requests.filter(q => q.path === '/api/events').map(q => q.queryAll.level)).toEqual([undefined, undefined]);
  });

  it("redacts credentials in event attributes, such as the SMTP password Mirth's settings event prints", async () => {
    on('/events', () => ({ status: 200, body: { list: { event: {
      id: 9, eventTime: { time: 1796140806798, timezone: 'Etc/UTC' }, level: 'INFORMATION', name: 'Update server settings', outcome: 'SUCCESS', userId: 1, ipAddress: '192.0.2.10',
      attributes: { entry: { string: ['settings', 'ServerSettings[smtpHost=smtp.example.org,smtpPassword=SmtpPw-Probe-77,smtpUsername=u]\n'] } },
    } } } }));
    const r = await run('logs', 'events', '--json');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('SmtpPw-Probe-77');
    expect((JSON.parse(r.stdout) as { items: Array<{ attributes: Record<string, string> }> }).items[0]!.attributes.settings).toContain('smtpPassword=<redacted>');
  });

  describe('--since, when Mirth misreads the date of a request that overlaps another', () => {
    const SINCE = Date.parse('2026-12-01T10:00:00.000Z');
    const MINUTE = 60_000;
    /** When each event happened, by id from 1. */
    let stored: number[];
    let misread: 'as a later date' | 'as an earlier date' | 'with an HTTP 500';
    beforeEach(() => {
      on('/events', (r) => {
        let events = stored.map((time, i) => ({ id: i + 1, eventTime: { time, timezone: 'Etc/UTC' }, level: 'INFORMATION', name: 'Login', outcome: 'SUCCESS' }));
        if (r.query.startDate !== undefined) {
          if (misread === 'with an HTTP 500') return { status: 500, body: { message: 'Request failed.' } };
          const from = Date.parse(r.query.startDate) + (misread === 'as a later date' ? 1 : -1) * 90 * MINUTE;
          events = events.filter(e => e.eventTime.time >= from);
        }
        const event = events.reverse().slice(0, Number(r.query.limit));
        return { status: 200, body: { list: event.length ? { event } : null } };
      });
    });
    async function ids(...args: string[]): Promise<number[]> {
      const r = await run('logs', 'events', '--since', new Date(SINCE).toISOString(), '--json', ...args);
      expect(r.status, r.stderr).toBe(0);
      return (JSON.parse(r.stdout) as { items: Array<{ id: number }> }).items.map(i => i.id);
    }

    it('lists the events when Mirth would fail the dated request', async () => {
      misread = 'with an HTTP 500';
      stored = [SINCE - MINUTE, SINCE + MINUTE];
      expect(await ids()).toEqual([2]);
    });

    it('lists the events when Mirth would answer with none', async () => {
      misread = 'as a later date';
      stored = [SINCE - MINUTE, SINCE + MINUTE, SINCE + 2 * MINUTE];
      expect(await ids()).toEqual([2, 3]);
    });

    it('lists every event when Mirth would leave some out', async () => {
      misread = 'as a later date';
      stored = [SINCE + MINUTE, SINCE + 100 * MINUTE];
      expect(await ids()).toEqual([1, 2]);
    });

    it('lists no event from before the window, and one from its first millisecond', async () => {
      misread = 'as an earlier date';
      stored = [SINCE - 1, SINCE];
      expect(await ids()).toEqual([2]);
    });

    it('lists nothing when every event is older than the window', async () => {
      misread = 'as an earlier date';
      stored = [SINCE - 2 * MINUTE, SINCE - MINUTE];
      expect(await ids()).toEqual([]);
    });

    it('lists an event whose date is missing, since it may be in the window', async () => {
      on('/events', () => ({ status: 200, body: { list: { event: { id: 7, level: 'INFORMATION', name: 'Login', outcome: 'SUCCESS' } } } }));
      handlers.reverse();
      expect(await ids()).toEqual([7]);
    });

    it('keeps the newest --limit events of a window with more', async () => {
      misread = 'as a later date';
      stored = [SINCE - MINUTE, SINCE + MINUTE, SINCE + 2 * MINUTE, SINCE + 3 * MINUTE];
      expect(await ids('--limit', '2')).toEqual([3, 4]);
    });
  });

  it('refuses a --since it cannot read', async () => {
    const r = await run('logs', 'events', '--since', 'last tuesday');
    expect(r.stderr).toContain('[bad-since]');
  });
});

describe('logs errors', () => {
  beforeEach(() => {
    const { list } = fixture('messages.error.4.5.2.json') as { list: { message: Array<{ messageId: number; connectorMessages: { entry: { connectorMessage: Record<string, unknown> } } }> } };
    const cm = list.message[0]!.connectorMessages.entry.connectorMessage;
    cm.raw = { content: 'PID|1||PHI-MARKER-123^^^MRN||DOE^JANE' };
    cm.encoded = { content: 'PHI-MARKER-123' };
    const { messageId, connectorMessages } = list.message[0]!;
    handlers.push(messageStore('c1', [{ messageId, connectorMessages }, { messageId: messageId - 1, connectorMessages }]), messageStore('c2', []));
    const notDeployed = () => ({ status: 500, raw: fixtureText('count.notdeployed.3.12.0.xml') });
    on('/channels/c3/messages', notDeployed);
    on('/channels/c3/messages/count', notDeployed);
  });

  it('counts errored messages per channel and shows error text, never message content', async () => {
    const r = await run('logs', 'errors', '--since', '1h', '--json');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('PHI-MARKER');
    const doc = JSON.parse(r.stdout) as { kind: string; checked: number; neverDeployed: string[]; channels: Array<{ name: string; errored: number; messages: Array<{ connectors: Array<{ processing: string }> }> }> };
    expect(doc).toMatchObject({ kind: 'errors', checked: 3, neverDeployed: ['Never Deployed'] });
    expect(doc.channels.map(c => [c.name, c.errored])).toEqual([['ADT Router', 2]]);
    expect(doc.channels[0]!.messages[0]!.connectors[0]!.processing).toContain('Preprocessor Script error');
    const asked = mirth.requests.find(q => q.path === '/api/channels/c1/messages' && q.query.includeContent === 'true')!;
    expect(asked.query).toMatchObject({ status: 'ERROR', includeContent: 'true', limit: '2' });
    expect(asked.query.startDate).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}\+0000$/);
  });

  it('reads errored messages in pages of 50 and redacts their error text', async () => {
    handlers.unshift(messageStore('c1', Array.from({ length: 120 }, (_, i) => ({ messageId: 1000 - i, connectorMessages: { entry: { int: 0, connectorMessage: {
      metaDataId: 0, connectorName: 'Source', status: 'ERROR', processingErrorContent: { content: `failed with ${PASSWORD}` } } } } }))));
    const r = await run('logs', 'errors', '--channel', 'ADT Router', '--limit', '120', '--json');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain(PASSWORD);
    const pages = mirth.requests.filter(q => q.path === '/api/channels/c1/messages' && q.query.includeContent === 'true').map(q => [q.query.offset, q.query.limit]);
    expect(pages).toEqual([['0', '50'], ['50', '50'], ['100', '20']]);
    const ids = (JSON.parse(r.stdout) as { channels: Array<{ messages: Array<{ messageId: number }> }> }).channels[0]!.messages.map(m => m.messageId);
    expect(ids).toHaveLength(120);
    expect(new Set(ids).size).toBe(120);
  });

  it('redacts channel names wherever they are printed: --channel echoes, errored and never-deployed channels', async () => {
    const envFile = path.join(dir, 'names.env');
    await writeFile(envFile, 'SECRET_WORD=Router\nOTHER=Deployed\n');
    const errors = await run('logs', 'errors', '--dotenv', envFile, '--json');
    expect(errors.status, errors.stderr).toBe(0);
    const doc = JSON.parse(errors.stdout) as { channels: Array<{ name: string }>; neverDeployed: string[] };
    expect(doc.channels.map(c => c.name)).toEqual(['ADT <redacted>']);
    expect(doc.neverDeployed).toEqual(['Never <redacted>']);
    const text = await run('logs', 'errors', '--dotenv', envFile);
    expect(text.stdout + text.stderr).not.toMatch(/Router|Deployed/);
    on('/extensions/dashboardstatus/connectionLogs/c1', () => ({ status: 200, body: { 'linked-list': null } }));
    const conns = await run('logs', 'connections', '--channel', 'ADT Router', '--dotenv', envFile, '--json');
    expect((JSON.parse(conns.stdout) as { channels: Array<{ name: string }> }).channels).toEqual([{ id: 'c1', name: 'ADT <redacted>' }]);
  });

  describe('when Mirth misreads the date of an overlapping request', () => {
    type Doc = { checked: number; neverDeployed: string[]; channels: Array<{ name: string; errored: number; messages: Array<{ messageId: number }> }>; unknown: unknown[] };
    const HOUR = 3_600_000;
    /** When each channel's errored messages were received, oldest first. */
    let stored: Record<string, number[]>;
    /** What Mirth reads the date of the next counts as, one after the other; it reads the rest right. `misreadPages` is the same for pages. */
    let misread: number[], misreadPages: number[];
    let emptyPages: number, failures: number, failedPages: number, overlapped: boolean;
    beforeEach(() => {
      stored = { c1: [Date.now() - 2 * HOUR, Date.now() - HOUR], c2: [Date.now() - 48 * HOUR], c3: [] };
      misread = [];
      misreadPages = [];
      emptyPages = failures = failedPages = 0;
      overlapped = false;
      let dated = 0;
      handlers.unshift(async (r) => {
        const [, id, count] = /^\/api\/channels\/(c\d)\/messages(\/count)?$/.exec(r.path) ?? [];
        if (id === undefined) return undefined;
        if (r.query.startDate !== undefined) {
          if (++dated > 1) overlapped = true;
          await delay(20);
          dated--;
          if (failures-- > 0) return { status: failures % 2 ? 404 : 500, body: { message: 'Request failed.' } };
        }
        if (!count && r.query.startDate !== undefined && failedPages-- > 0) return { status: 500, body: { message: 'Request failed.' } };
        if (!count && r.query.startDate !== undefined && emptyPages-- > 0) return { status: 200, body: { list: null } };
        const messages = stored[id]!.map((time, i) => ({ messageId: i + 1, receivedDate: { time, timezone: 'UTC' }, connectorMessages: { entry: { int: 0, connectorMessage: { metaDataId: 0, connectorName: 'Source', status: 'ERROR', processingErrorContent: { content: 'it failed' } } } } }));
        return messageStore(id, messages, sent => (count ? misread : misreadPages).shift() ?? sent)(r);
      });
    });
    async function errors(...args: string[]): Promise<Doc> {
      const r = await run('logs', 'errors', '--json', ...args);
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout) as Doc;
    }
    const shown = (doc: Doc) => doc.channels.map(c => [c.name, c.errored, c.messages.map(m => m.messageId)]);

    it('never overlaps its own dated requests', async () => {
      stored = { c1: stored.c1!, c2: stored.c1!, c3: stored.c1! };
      const doc = await errors();
      expect(shown(doc)).toEqual([['ADT Router', 2, [1, 2]], ['Lab Feed', 2, [1, 2]], ['Never Deployed', 2, [1, 2]]]);
      expect(overlapped, 'overlapping counts make Mirth 4.5.2 answer 0 for channels that have errors').toBe(false);
    });

    it('counts again when Mirth misreads the date and counts too few errored messages or too many', async () => {
      stored.c1!.unshift(Date.now() - 48 * HOUR);
      misread = [Date.now(), 0, Date.now() - 1.5 * HOUR];
      const doc = await errors('--channel', 'ADT Router');
      expect(shown(doc)).toEqual([['ADT Router', 2, [2, 3]]]);
      expect(doc.unknown).toEqual([]);
      expect(misread).toEqual([]);
      const caps = mirth.requests.filter(r => r.path.startsWith('/api/channels/c1/messages')).map(r => r.query.maxMessageId);
      expect(caps, 'every count and the read that checks it stop at the newest message read first, so arrivals change neither').toEqual([undefined, ...Array<string>(7).fill('3'), undefined]);
    });

    it('never reports errors from before the window, though Mirth first counts them', async () => {
      misread = [0];
      expect(await errors('--channel', 'Lab Feed')).toMatchObject({ checked: 1, channels: [], unknown: [] });
      misread = Array<number>(5).fill(0);
      expect(await errors('--channel', 'Lab Feed')).toMatchObject({ channels: [], unknown: [{ name: 'Lab Feed', unknownReason: 'count-contradicted' }] });
    });

    it('asks again for a page that holds errors from before the window', async () => {
      const recent = Date.now() - HOUR, imported = Date.now() - 72 * HOUR;
      stored.c1 = [recent, imported, recent, imported, recent];
      misreadPages = [0];
      expect(shown(await errors('--channel', 'ADT Router'))).toEqual([['ADT Router', 3, [1, 3, 5]]]);
      expect(misreadPages).toEqual([]);
    });

    it('accepts a zero when the newest errored message is older than the window, reading only its date', async () => {
      const doc = await errors('--channel', 'Lab Feed');
      expect(doc).toMatchObject({ checked: 1, channels: [], unknown: [] });
      const reads = mirth.requests.filter(r => r.path === '/api/channels/c2/messages').map(r => r.query);
      expect(reads).toEqual([{ status: 'ERROR', limit: '1', offset: '0', includeContent: 'false' }]);
    });

    it('lists a channel as unknown, not as free of errors, when every count is contradicted', async () => {
      misread = Array<number>(99).fill(Date.now() + HOUR);
      const envFile = path.join(dir, 'names.env');
      await writeFile(envFile, 'SECRET_WORD=Router\nOTHER=contradicted\n');
      const doc = await errors('--dotenv', envFile);
      expect(doc).toMatchObject({ checked: 3, channels: [], neverDeployed: [] });
      expect(doc.unknown).toEqual([{ id: 'c1', name: 'ADT <redacted>', errored: null, unknownReason: 'count-contradicted' }]);
      const text = await run('logs', 'errors');
      expect(text.status, text.stderr).toBe(0);
      expect(text.stdout).toMatch(/^no errored messages in 2 channel\(s\) since .*\nunknown: 1 channel\(s\)\n {2}ADT Router: .*run it again .*\n$/);
      const alone = await run('logs', 'errors', '--channel', 'ADT Router');
      expect(alone.stdout).not.toContain('no errored messages in');
    });

    it('asks again when a dated request fails with a 404 or 500, and fails when it keeps failing', async () => {
      failures = 2;
      expect(shown(await errors('--channel', 'ADT Router'))).toEqual([['ADT Router', 2, [1, 2]]]);
      failures = Infinity;
      const r = await run('logs', 'errors', '--channel', 'ADT Router');
      expect(r.status).toBe(1);
      expect(r.stdout).not.toContain('no errored messages');
    });

    it('asks again for a page of errored messages that comes back empty or fails', async () => {
      emptyPages = 2;
      failedPages = 2;
      expect(shown(await errors('--channel', 'ADT Router'))).toEqual([['ADT Router', 2, [1, 2]]]);
    });
  });

  describe("a receiver's acknowledgment", () => {
    const NACK = 'NACK sent from receiver. (Error)\nACC-RECEIVER-TEXT\n\nMSH|^~\\&|RECV-APP|RECV-FAC|SEND|FAC|20260101000000||ACK^R01|1|P|2.3\rMSA|AE|1|ACC-RECEIVER-TEXT';
    type ErrorsDoc = { logAck: boolean; channels: Array<{ messages: Array<{ connectors: Array<{ response: string; withheld: string[] }> }> }> };
    let config: string;
    beforeEach(async () => {
      const connectorMessage = { metaDataId: 1, connectorName: 'To PACS', status: 'ERROR', responseErrorContent: { content: NACK } };
      handlers.unshift(messageStore('c1', [{ messageId: 5, connectorMessages: { entry: { int: 1, connectorMessage } } }]));
      config = path.join(dir, 'config');
      await mkdir(config);
      await writeFile(path.join(config, 'credentials'), `on=${PASSWORD}\noff=${PASSWORD}\n`);
      const profile = { host: '127.0.0.1', port: mirth.port, user: 'u', https: false };
      await writeFile(path.join(config, 'profiles.json'), JSON.stringify({ profiles: { on: { ...profile, logAck: true }, off: profile } }));
    });
    const runAs = (profile: string, ...args: string[]) => runCli(['logs', 'errors', '--channel', 'ADT Router', '--profile', profile, ...args], {
      CHANNELVAULT_CONFIG_DIR: config, MIRTH_HOST: '', MIRTH_PORT: '', MIRTH_USER: '', MIRTH_PASS: '', MIRTH_PROFILE: '',
    });

    it('is withheld by default, as text and as JSON, and marked in JSON', async () => {
      for (const r of [await run('logs', 'errors', '--channel', 'ADT Router', '--json'), await runAs('off', '--json')]) {
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).not.toMatch(/ACC-RECEIVER-TEXT|MSH|MSA/);
        const doc = JSON.parse(r.stdout) as ErrorsDoc;
        expect(doc.logAck).toBe(false);
        expect(doc.channels[0]!.messages[0]!.connectors[0]).toMatchObject({ response: `NACK sent from receiver. (Error)\n${ACK_WITHHELD}`, withheld: ['response'] });
      }
      const text = await run('logs', 'errors', '--channel', 'ADT Router');
      expect(text.status, text.stderr).toBe(0);
      expect(text.stdout).toContain(ACK_WITHHELD);
      expect(text.stdout).not.toMatch(/ACC-RECEIVER-TEXT|MSH|MSA/);
    });

    it("is shown only for a profile a person set to show it, and no flag widens it", async () => {
      const r = await runAs('on', '--json');
      expect(r.status, r.stderr).toBe(0);
      const doc = JSON.parse(r.stdout) as ErrorsDoc;
      expect(doc.logAck).toBe(true);
      expect(doc.channels[0]!.messages[0]!.connectors[0]).toMatchObject({ response: NACK, withheld: [] });
      for (const flag of ['--log-ack', '--show-ack']) {
        const widened = await run('logs', 'errors', '--channel', 'ADT Router', flag);
        expect(widened.status).not.toBe(0);
        expect(widened.stdout).not.toContain('ACC-RECEIVER-TEXT');
      }
    });
  });

  it("as text, shows a JavaScript Writer's status message, and that its response data was withheld", async () => {
    const response = (message: string, statusMessage: string) => ({ content: `<response><status>ERROR</status><message>${message}</message><error></error><statusMessage>${statusMessage}</statusMessage></response>` });
    const entry = [
      { int: 1, connectorMessage: { metaDataId: 1, connectorName: 'To Script', status: 'ERROR', response: response('ACC-REASON-ONE', '') } },
      { int: 2, connectorMessage: { metaDataId: 2, connectorName: 'To Other', status: 'ERROR', response: response('ACC-DATA-TWO', 'lookup failed') } },
      { int: 3, connectorMessage: { metaDataId: 3, connectorName: 'To Login', status: 'ERROR', response: response('', `login with ${PASSWORD} refused`) } },
    ];
    handlers.unshift(messageStore('c1', [{ messageId: 5, connectorMessages: { entry } }]));
    const r = await run('logs', 'errors', '--channel', 'ADT Router');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`To Script [response data]:\n      ${RESPONSE_DATA_WITHHELD}`);
    expect(r.stdout).toContain('To Other [status message]:\n      lookup failed');
    expect(r.stdout).not.toMatch(/ACC-REASON-ONE|ACC-DATA-TWO/);
    expect(r.stdout).toContain('To Login [status message]:');
    expect(r.stdout).not.toContain(PASSWORD);
  });

  it('as text, names the channel, the count and each connector\'s error', async () => {
    const r = await run('logs', 'errors', '--channel', 'ADT Router', '--limit', '1');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('ADT Router: 2 errored message(s), newest 1 shown');
    expect(r.stdout).toContain('Source [processing]:');
    expect(r.stdout).not.toContain('PHI-MARKER');
    expect(r.stderr).toContain('note: showing at most 1 message(s)');
  });
});

describe('logs with a tree', () => {
  it("refuses a tree from another installation, as diff does", async () => {
    const tree = path.join(dir, 'tree');
    expect((await run('pull', tree)).status).toBe(0);
    const other = await startFakeMirth(config());
    try {
      const r = await runCli(['logs', 'events', tree, '--no-https'], { ...env, MIRTH_PORT: String(other.port) });
      expect(r.stderr).toContain('[installation-mismatch]');
      expect(r.status).toBe(1);
    } finally {
      await other.close();
    }
  });
});
