import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from './helpers/cli.js';
import { messageStore, startFakeMirth, type FakeMirth } from './helpers/fakeMirth.js';

const NOT_DEPLOYED = readFileSync(new URL('./fixtures/logs/count.notdeployed.3.12.0.xml', import.meta.url), 'utf8');
const DAY = 86_400_000;

/** A lone item as Mirth 4.5.2 sends it: the item itself, not a list of one. */
const lone = <T>(items: T[]): T | T[] => (items.length === 1 ? items[0]! : items);

const statistics = ([received, filtered, sent, errored]: number[]) => ({
  '@class': 'linked-hash-map',
  entry: Object.entries({ RECEIVED: received, FILTERED: filtered, SENT: sent, ERROR: errored }).map(([status, long]) => ({ 'com.mirth.connect.donkey.model.message.Status': status, long })),
});

interface Channel {
  id: string;
  name: string;
  state?: string;
  current?: number[];
  lifetime?: number[];
  enabled?: boolean;
  pruneDays?: number;
  storage?: string;
  revisionDelta?: number;
  /** When each stored message was received, oldest first; 'never' for a channel never deployed. */
  stored?: number[] | 'never';
}

const ago = (days: number) => Date.now() - days * DAY;

const CHANNELS: Channel[] = [
  { id: 'busy', name: 'Busy', current: [5, 1, 4, 2], lifetime: [50, 10, 40, 20], stored: [ago(9), ago(2), ago(1)] },
  { id: 'cleared', name: 'Cleared', current: [0, 0, 0, 0], lifetime: [5, 0, 5, 0], stored: [ago(1)] },
  { id: 'quiet', name: 'Quiet', current: [3, 0, 3, 0], lifetime: [3, 0, 3, 0], stored: [ago(30)] },
  { id: 'off', name: 'Undeployed', state: 'UNDEPLOYED', current: [7, 0, 7, 0], lifetime: [9, 0, 9, 0], stored: [ago(30)] },
  { id: 'disabled', name: 'Disabled', state: 'UNDEPLOYED', enabled: false, current: [8, 0, 8, 0], lifetime: [8, 0, 8, 0], stored: [ago(1)] },
  { id: 'never', name: 'Never', state: 'UNDEPLOYED', stored: 'never' },
  { id: 'dark', name: 'Storage Off', storage: 'DISABLED', current: [6, 0, 6, 0], lifetime: [6, 0, 6, 0] },
  { id: 'pruned', name: 'Pruned', pruneDays: 3, current: [4, 0, 4, 0], lifetime: [4, 0, 4, 0] },
  { id: 'stale', name: 'Stale', revisionDelta: 1, current: [2, 0, 2, 0], lifetime: [2, 0, 2, 0] },
  { id: 'emptied', name: 'Emptied', current: [0, 0, 0, 0], lifetime: [3, 0, 3, 0] },
];

let dir: string, mirth: FakeMirth, env: NodeJS.ProcessEnv, channels: Channel[];
let overlapped: boolean;
/** What Mirth reads the date of the next counts as, one after the other; it reads the rest right. */
let misread: number[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'channelvault-stats-'));
  mirth = await startFakeMirth({});
  channels = CHANNELS;
  overlapped = false;
  misread = [];
  let counting = 0;
  mirth.onRequest = async (r) => {
    if (r.path === '/api/channels/statuses' && r.query.includeUndeployed === 'true') {
      const dashboardStatus = channels.map(c => {
        const { state = 'STARTED', current = [0, 0, 0, 0], lifetime = [0, 0, 0, 0] } = c;
        const of = { state, statistics: statistics(current), lifetimeStatistics: statistics(lifetime), queued: 1 };
        return { channelId: c.id, name: c.name, deployedRevisionDelta: c.revisionDelta ?? 0, ...of, childStatuses: { dashboardStatus: { channelId: c.id, name: 'Source', metaDataId: 0, ...of, childStatuses: null } } };
      });
      return { status: 200, body: { list: { dashboardStatus: lone(dashboardStatus) } } };
    }
    if (r.path === '/api/server/channelMetadata') {
      const entry = channels.filter(c => c.id !== 'busy').map(c => ({ string: c.id, 'com.mirth.connect.model.ChannelMetadata': { enabled: c.enabled ?? true, pruningSettings: { ...(c.pruneDays === undefined ? {} : { pruneMetaDataDays: c.pruneDays }), archiveEnabled: true } } }));
      return { status: 200, body: { map: entry.length ? { entry: lone(entry) } : null } };
    }
    const [, id, what] = /^\/api\/channels\/([^/]+)(\/messages(?:\/count)?)?$/.exec(r.path) ?? [];
    const channel = channels.find(c => c.id === id);
    if (!channel) return undefined;
    const { stored = [] } = channel;
    if (what === undefined) return { status: 200, body: { channel: { id, name: channel.name, properties: { messageStorageMode: channel.storage ?? 'PRODUCTION' } } } };
    if (stored === 'never') return { status: 500, raw: NOT_DEPLOYED };
    if (r.query.startDate !== undefined) {
      if (++counting > 1) overlapped = true;
      await delay(20);
      counting--;
    }
    const messages = stored.map((time, i) => ({ messageId: i + 1, receivedDate: { time, timezone: 'UTC' }, connectorMessages: { entry: { int: 0, connectorMessage: { raw: { content: 'PHI-MARKER' } } } } }));
    return messageStore(id!, messages, sent => misread.shift() ?? sent)(r);
  };
  env = { MIRTH_HOST: '127.0.0.1', MIRTH_PORT: String(mirth.port), MIRTH_USER: 'u', MIRTH_PASS: 'Sup3r-Secret-Pw', MIRTH_PROFILE: '' };
});
afterEach(async () => {
  await mirth?.close();
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

interface Doc { kind: string; serverId: string; since: string | null; checked: number; channels: Array<Record<string, unknown>>; unknown: Array<Record<string, unknown>> | null }
const run = (...args: string[]) => runCli(['stats', ...args, '--no-https'], env);
async function json(...args: string[]): Promise<Doc> {
  const r = await run(...args, '--json');
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).not.toContain('PHI-MARKER');
  return JSON.parse(r.stdout) as Doc;
}
const requested = (suffix: RegExp) => mirth.requests.filter(r => suffix.test(r.path)).map(r => r.path.split('/')[3]);

describe('stats', () => {
  it('shows stored counts for undeployed, disabled and cleared channels, with one request for all of them', async () => {
    const doc = await json();
    expect(doc).toMatchObject({ kind: 'stats', serverId: mirth.serverId, since: null, checked: CHANNELS.length, unknown: null, target: `http://127.0.0.1:${mirth.port}`, connection: { source: 'env' } });
    const row = (name: string) => doc.channels.find(c => c.channelName === name);
    expect(row('Busy')).toEqual({
      channelId: 'busy', channelName: 'Busy', state: 'STARTED', deployed: true, enabled: true,
      received: 5, filtered: 1, sent: 4, errored: 2, queued: 1, lifetime: { received: 50, filtered: 10, sent: 40, errored: 20 },
      connectors: [{ metaDataId: 0, name: 'Source', state: 'STARTED', received: 5, filtered: 1, sent: 4, errored: 2, queued: 1, lifetime: { received: 50, filtered: 10, sent: 40, errored: 20 } }],
    });
    expect(row('Undeployed')).toMatchObject({ state: 'UNDEPLOYED', deployed: false, enabled: true, received: 7, lifetime: { received: 9 } });
    expect(row('Disabled')).toMatchObject({ deployed: false, enabled: false, received: 8 });
    expect(row('Cleared')).toMatchObject({ received: 0, lifetime: { received: 5 } });
    expect(mirth.requests.filter(r => r.method === 'GET' && r.path !== '/api/server/id').map(r => r.path)).toEqual(['/api/channels/statuses', '/api/server/channelMetadata']);
  });

  it('with --since, gives a number only where the server can prove it, one count at a time', async () => {
    const doc = await json('--since', '7d');
    expect(Object.fromEntries(doc.channels.map(c => [c.channelName, c.receivedInWindow ?? c.unknownReason]))).toEqual({
      Busy: 2, Cleared: 1, Quiet: 0, Undeployed: 0, Disabled: 1, Never: 0, 'Storage Off': 'storage-disabled', Pruned: 'pruned-in-window', Stale: 'not-redeployed', Emptied: 'store-emptied',
    });
    expect(doc.channels.filter(c => c.neverDeployed).map(c => c.channelName)).toEqual(['Never']);
    expect(overlapped, 'overlapping counts make Mirth 4.5.2 answer 0 for channels that have messages').toBe(false);
    const counts = mirth.requests.filter(r => r.path.endsWith('/messages/count'));
    expect(counts.every(r => r.query.status === undefined && r.query.startDate === doc.since!.replace('Z', '+0000'))).toBe(true);
    const reads = mirth.requests.filter(r => r.path.endsWith('/messages'));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(r => r.query.includeContent === 'false' && Number(r.query.limit) <= 2 && r.query.startDate === undefined), 'asks for two messages at most, and never their content or a date').toBe(true);
    expect(requested(/^\/api\/channels\/(?!statuses)[^/]+$/).sort(), 'channels whose storage mode was read').toEqual(['dark', 'emptied', 'off', 'pruned', 'quiet']);
  });

  it('counts again when Mirth misreads the date and counts too few messages or too many', async () => {
    misread = [Date.now(), 0, ago(1.5)];
    const doc = await json('--since', '7d', '--channel', 'Busy');
    expect(doc.channels).toEqual([expect.objectContaining({ channelName: 'Busy', receivedInWindow: 2 })]);
    expect(misread).toEqual([]);
  });

  it('--zero-only lists a channel that received nothing, though Mirth first counts messages from before the window', async () => {
    misread = [0];
    const doc = await json('--since', '7d', '--zero-only', '--channel', 'Quiet');
    expect(doc).toMatchObject({ channels: [{ channelName: 'Quiet', receivedInWindow: 0 }], unknown: [] });
  });

  it('--zero-only lists a channel as unknown when every count has messages from before the window', async () => {
    misread = Array<number>(5).fill(0);
    const doc = await json('--since', '7d', '--zero-only', '--channel', 'Quiet');
    expect(doc).toMatchObject({ channels: [], unknown: [{ channelName: 'Quiet', receivedInWindow: null, unknownReason: 'count-contradicted' }] });
  });

  it('--zero-only lists the proven zeros, and the unknown ones apart, in JSON and in text', async () => {
    const doc = await json('--since', '7d', '--zero-only');
    expect(doc.channels.map(c => c.channelName)).toEqual(['Never', 'Quiet', 'Undeployed']);
    expect(doc.unknown!.map(c => [c.channelName, c.receivedInWindow])).toEqual([['Emptied', null], ['Pruned', null], ['Stale', null], ['Storage Off', null]]);
    const text = await run('--since', '7d', '--zero-only');
    expect(text.stdout).toMatch(/^no stored messages received since .*: 3 of 10 channel\(s\)\n {2}Never .*\n {2}Quiet .*\n {2}Undeployed .*\nunknown.*\n {2}Emptied .*\n {2}Pruned .*\n {2}Stale .*\n {2}Storage Off /);
  });

  it('labels the counts since the last clear, the lifetime counts and the window in text', async () => {
    expect((await run('--since', '7d', '--channel', 'Busy')).stdout).toMatch(
      /^window: since .* \(7d\)\nBusy \(STARTED\)\n {2}since statistics were last cleared: 5 received, .*\n {2}lifetime: 50 received, .*\n {2}2 message\(s\) received in the window\n$/);
  });

  it('refuses --zero-only without --since, before connecting', async () => {
    const r = await run('--zero-only');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[flag-conflict]');
    expect(mirth.requests).toEqual([]);
  });

  it('reads a server with exactly one channel, which Mirth sends as an object and not a list', async () => {
    channels = [CHANNELS.find(c => c.id === 'disabled')!];
    expect((await json('--since', '7d')).channels).toEqual([expect.objectContaining({ channelName: 'Disabled', enabled: false, receivedInWindow: 1 })]);
  });

  it('--channel counts only the named channels and refuses an unknown name', async () => {
    const doc = await json('--since', '7d', '--channel', 'Quiet', '--channel', 'busy');
    expect(doc.channels.map(c => c.channelId).sort()).toEqual(['busy', 'quiet']);
    expect([...new Set(requested(/\/messages\/count$/))].sort()).toEqual(['busy', 'quiet']);
    expect((await run('--channel', 'Nope')).stderr).toContain('[channel-unknown]');
  });

  it("redacts a secret in a channel's or connector's name, and leaves a state that happens to equal one", async () => {
    const envFile = path.join(dir, '.env');
    await writeFile(envFile, 'A=db-pass-from-env\nB=STARTED\nC=Source\n');
    channels = [{ id: 'x', name: 'Feed db-pass-from-env' }];
    const doc = await json('--dotenv', envFile);
    expect(doc.channels[0]).toMatchObject({ state: 'STARTED', deployed: true });
    expect(doc.channels[0]!.channelName).not.toContain('db-pass-from-env');
    expect((doc.channels[0]!.connectors as { name: string }[])[0]!.name).not.toContain('Source');
  });
});
