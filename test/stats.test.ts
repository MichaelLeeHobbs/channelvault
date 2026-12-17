import { describe, expect, it } from 'vitest';

import type { ChannelStatistics } from '../src/client/index.js';
import { formatStats, formatZeroOnly, statsRow, storageModeOf, windowCount, type WindowCount, type WindowEvidence } from '../src/stats.js';

const DAY = 86_400_000;
const now = new Date('2026-12-16T12:00:00Z');
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);

/**
 * Answers the given counts in turn, then repeats the last; a count without
 * `maxMessageId` includes what has arrived. `stored` is how many
 * days ago each stored message was received, the highest id first; `arriving`
 * is how many more arrive with each count.
 */
function evidence(counts: Array<number | null>, over: Partial<Omit<WindowEvidence, 'count' | 'stored' | 'storageMode'>> & { stored?: number[]; arriving?: number; mode?: string | null } = {}) {
  const { stored = [], arriving = 0, mode = 'PRODUCTION', ...rest } = over;
  const asked = { count: 0, stored: 0, mode: 0 };
  const messages = stored.map((days, i) => ({ messageId: stored.length - i, received: daysAgo(days) }));
  const e: WindowEvidence = {
    count: async (maxMessageId) => {
      for (let i = 0; i < arriving; i++) messages.unshift({ messageId: messages.length + 1, received: now });
      const counted = counts[Math.min(asked.count++, counts.length - 1)]!;
      return counted !== null && maxMessageId === undefined ? counted + messages.length - stored.length : counted;
    },
    stored: async ({ offset, limit, maxMessageId = Infinity }) => { asked.stored++; return messages.filter(m => m.messageId <= maxMessageId).slice(offset, offset + limit); },
    storageMode: async () => { asked.mode++; return mode; },
    since: daysAgo(7), now, deployed: true, revisionDelta: 0, pruneMetaDataDays: null, lifetimeReceived: 0, ...rest,
  };
  return { e, asked };
}

const proven = (receivedInWindow: number, neverDeployed = false): WindowCount => ({ receivedInWindow, unknownReason: null, neverDeployed });
const unknown = (unknownReason: WindowCount['unknownReason']): WindowCount => ({ receivedInWindow: null, unknownReason, neverDeployed: false });

describe('windowCount', () => {
  const cases: Array<[string, Parameters<typeof evidence>, WindowCount]> = [
    ['messages in the window are a number, whatever the settings say', [[4], { stored: [1, 2, 3, 4], mode: 'DISABLED', pruneMetaDataDays: 1, revisionDelta: 3 }], proven(4)],
    ['a channel never deployed is a proven zero', [[null], { mode: 'DISABLED', pruneMetaDataDays: 1 }], proven(0, true)],
    ['nothing stored, with storage on, is a proven zero', [[0]], proven(0)],
    ['a newest message older than the window is a proven zero', [[0], { stored: [8] }], proven(0)],
    ['an undeployed channel with storage on is a proven zero, whatever its revision says', [[0], { deployed: false, revisionDelta: null }], proven(0)],
    ['storage disabled', [[0], { mode: 'DISABLED' }], unknown('storage-disabled')],
    ['a storage mode that could not be read', [[0], { mode: null }], unknown('storage-unknown')],
    ['a storage mode this version does not know', [[0], { mode: 'SOMETHING_NEW' }], unknown('storage-unknown')],
    ['a saved revision that is not deployed yet', [[0], { revisionDelta: 1 }], unknown('not-redeployed')],
    ['a server that does not say whether the saved revision is deployed', [[0], { revisionDelta: null }], unknown('not-redeployed')],
    ['metadata pruned a day sooner than the window starts', [[0], { pruneMetaDataDays: 6 }], unknown('pruned-in-window')],
    ['metadata pruned exactly where the window starts', [[0], { pruneMetaDataDays: 7 }], proven(0)],
    ['an empty store though the channel has received messages and is never pruned', [[0], { lifetimeReceived: 5 }], unknown('store-emptied')],
    ['an empty store and no lifetime count from the server', [[0], { lifetimeReceived: null }], unknown('store-emptied')],
    ['an empty store that pruning can have emptied, from before the window', [[0], { lifetimeReceived: 5, pruneMetaDataDays: 30 }], proven(0)],
    ['a store that still holds an older message, whatever the lifetime count', [[0], { lifetimeReceived: 5, stored: [8] }], proven(0)],
    ['a zero the newest message contradicts, then a real count', [[0, 0, 3], { stored: [1, 2, 3, 9] }], proven(3)],
    ['a message exactly at the window start', [[0, 1], { stored: [7, 8] }], proven(1)],
    ['a zero the newest message always contradicts', [[0], { stored: [1] }], unknown('count-contradicted')],
    ['a count of old messages for a channel that received nothing in the window, then a real zero', [[2, 0], { stored: [8, 9] }], proven(0)],
    ['a count of old messages every time, for a channel that received nothing in the window', [[2], { stored: [8, 9] }], unknown('count-contradicted')],
    ['a count too high by one, then a real count', [[3, 2], { stored: [1, 2, 8, 9] }], proven(2)],
    ['a count too low by one, then a real count', [[1, 2], { stored: [1, 2, 8, 9] }], proven(2)],
    ['a count of more messages than are stored, then a real count', [[5, 2], { stored: [1, 2] }], proven(2)],
    ['counts that are wrong in different ways', [[3, 1, 4, 3, 1], { stored: [1, 2, 8, 9] }], unknown('count-contradicted')],
    ['messages that keep arriving', [[2], { stored: [1, 2, 8], arriving: 3 }], proven(2)],
    ['the same count of old messages every time, though not of every message', [[2], { stored: [8, 9, 40] }], unknown('count-contradicted')],
    ['the same count every time, too low', [[1], { stored: [1, 2, 3, 40] }], unknown('count-contradicted')],
    ['a right count that can\'t be checked, because imported messages have the newest ids and older dates', [[2], { stored: [20, 21, 1, 2, 8] }], unknown('count-contradicted')],
    ['messages imported before the window, under the ids received in it', [[2], { stored: [1, 2, 20, 8] }], proven(2)],
  ];
  for (const [name, args, expected] of cases) {
    it(name, async () => expect(await windowCount(evidence(...args).e)).toEqual(expected));
  }

  it('asks again when a count fails as an overlapping request makes it fail, and not for another failure', async () => {
    const failing = (status: number, times: number) => {
      const { e, asked } = evidence([4], { stored: [1, 2, 3, 4] });
      return { asked, result: windowCount({ ...e, count: () => (asked.count < times ? (asked.count++, Promise.reject(Object.assign(new Error('failed'), { status }))) : e.count()) }) };
    };
    for (const status of [404, 500]) expect(await failing(status, 4).result).toEqual(proven(4));
    const lasting = failing(500, Infinity), refused = failing(403, 1);
    await expect(lasting.result).rejects.toMatchObject({ status: 500 });
    await expect(refused.result).rejects.toMatchObject({ status: 403 });
    expect([lasting.asked.count, refused.asked.count]).toEqual([5, 1]);
  });

  it('checks a count with at most two reads, a repeated count only once, and reads the storage mode only for a zero', async () => {
    const busy = evidence([2], { stored: [1, 2] }), never = evidence([null]), quiet = evidence([0]), imported = evidence([1], { stored: [20, 1, 8] });
    for (const { e } of [busy, never, quiet, imported]) await windowCount(e);
    expect([busy.asked, never.asked, quiet.asked, imported.asked]).toEqual([
      { count: 1, stored: 2, mode: 0 }, { count: 1, stored: 1, mode: 0 }, { count: 1, stored: 1, mode: 1 }, { count: 5, stored: 2, mode: 0 },
    ]);
  });
});

describe('storageModeOf', () => {
  it('reads the mode, and answers null for a missing channel or properties', () => {
    expect(storageModeOf({ properties: { messageStorageMode: 'RAW' } })).toBe('RAW');
    for (const channel of [null, {}, { properties: null }, { properties: { messageStorageMode: 3 } }]) expect(storageModeOf(channel)).toBeNull();
  });
});

describe('the text output', () => {
  const status: ChannelStatistics = {
    channelId: 'c1', channelName: 'ADT Router', state: 'STARTED', revisionDelta: 0, queued: 2, connectors: [],
    current: { received: 5, filtered: 1, sent: 4, errored: null }, lifetime: { received: 120, filtered: 20, sent: 99, errored: 3 },
  };

  it('labels the counts since the last clear and the lifetime ones, and a count the server left out as unknown', () => {
    expect(formatStats(statsRow(status, { enabled: false, pruneMetaDataDays: null }, null))).toBe([
      'ADT Router (STARTED, disabled)',
      '  since statistics were last cleared: 5 received, 1 filtered, 4 sent, unknown errored; 2 queued now',
      '  lifetime: 120 received, 20 filtered, 99 sent, 3 errored',
    ].join('\n'));
  });

  it('says a window zero is about stored messages, and gives the reason for an unknown', () => {
    const line = (w: WindowCount) => formatStats(statsRow(status, undefined, w)).split('\n').at(-1)!.trim();
    expect(line(proven(3))).toBe('3 message(s) received in the window');
    expect(line(proven(0))).toBe('no stored messages received in the window');
    expect(line(proven(0, true))).toBe('never deployed, so it has received nothing');
    expect(line(unknown('storage-disabled'))).toMatch(/^unknown: .*storage is disabled/);
  });

  it('lists the unknown channels apart from the zeros', () => {
    const row = (channelName: string, w: WindowCount) => statsRow({ ...status, channelName }, undefined, w);
    const text = formatZeroOnly([row('Quiet', proven(0)), row('New', proven(0, true))], [row('Dark', unknown('storage-disabled'))], 9, daysAgo(7)).split('\n');
    expect(text[0]).toBe('no stored messages received since 2026-12-09T12:00:00.000Z: 2 of 9 channel(s)');
    expect(text.slice(1, 3)).toEqual(['  Quiet (STARTED): 120 received in its lifetime', '  New (STARTED): never deployed, so it has received nothing']);
    expect(text[3]).toMatch(/^unknown.*: 1 channel\(s\)$/);
    expect(text[4]).toMatch(/^ {2}Dark \(STARTED\): .*storage is disabled/);
  });
});
