import { describe, expect, it } from 'vitest';
import { channelSettingsOf, channelStatesOf, channelStatisticsOf, idsAndNamesOf } from '../src/client/index.js';
import { storedMessagesOf } from '../src/client/logs.js';

// Shapes as Mirth 4.5.2 answers them.
describe('channelStatesOf', () => {
  it('reads an empty list, a lone status sent as an object, and a list', () => {
    expect(channelStatesOf({ list: null })).toEqual(new Map());
    expect(channelStatesOf({ list: '' })).toEqual(new Map());
    expect(channelStatesOf({ list: { dashboardStatus: { channelId: 'a', name: 'A', state: 'PAUSED' } } })).toEqual(new Map([['a', 'PAUSED']]));
    expect(channelStatesOf({ list: { dashboardStatus: [{ channelId: 'a', state: 'STARTED' }, { channelId: 'b', state: 'STOPPED' }] } }))
      .toEqual(new Map([['a', 'STARTED'], ['b', 'STOPPED']]));
  });

  it("takes the channel's state, not its connectors' (they nest under childStatuses with the same channelId)", () => {
    const status = { channelId: 'a', state: 'PAUSED', childStatuses: { dashboardStatus: [{ channelId: 'a', name: 'Source', state: 'STOPPED' }] } };
    expect(channelStatesOf({ list: { dashboardStatus: status } })).toEqual(new Map([['a', 'PAUSED']]));
  });

  it('refuses a body that is not a status list, rather than reading it as nothing deployed', () => {
    expect(() => channelStatesOf({})).toThrow('invalid channel statuses response');
    expect(() => channelStatesOf(null)).toThrow('invalid channel statuses response');
    expect(() => channelStatesOf({ list: { dashboardStatus: { state: 'STARTED' } } })).toThrow('no channelId');
  });
});

describe('channelStatisticsOf', () => {
  const counts = (...pairs: Array<[string, number]>) => ({ '@class': 'linked-hash-map', entry: pairs.map(([status, long]) => ({ 'com.mirth.connect.donkey.model.message.Status': status, long })) });
  const none = { received: null, filtered: null, sent: null, errored: null };

  it('reads a list of channels, each with a list of connectors', () => {
    const source = { channelId: 'a', name: 'Source', state: 'STARTED', metaDataId: 0, queued: 0, statistics: counts(['RECEIVED', 5]), lifetimeStatistics: counts(['RECEIVED', 9]), childStatuses: null };
    const a = { ...source, name: 'A', queued: 2, deployedRevisionDelta: 1, statistics: counts(['ERROR', 1], ['SENT', 3], ['FILTERED', 2], ['RECEIVED', 5]), childStatuses: { dashboardStatus: [source, { ...source, name: 'D1', metaDataId: 1 }] } };
    const [first, second] = channelStatisticsOf({ list: { dashboardStatus: [a, { channelId: 'b', name: 'B', state: 'UNDEPLOYED' }] } });
    expect(first).toMatchObject({ channelId: 'a', channelName: 'A', revisionDelta: 1, queued: 2, current: { received: 5, filtered: 2, sent: 3, errored: 1 }, lifetime: { ...none, received: 9 } });
    expect(first!.connectors.map(c => [c.metaDataId, c.name, c.current.received])).toEqual([[0, 'Source', 5], [1, 'D1', 5]]);
    expect(second, 'a count the server left out is null, not 0').toEqual({ channelId: 'b', channelName: 'B', state: 'UNDEPLOYED', revisionDelta: null, queued: null, current: none, lifetime: none, connectors: [] });
  });

  it('refuses a status with no channelId', () => {
    expect(() => channelStatisticsOf({ list: { dashboardStatus: { state: 'STARTED' } } })).toThrow('no channelId');
  });
});

describe('channelSettingsOf', () => {
  const entry = (metadata: unknown) => ({ map: { entry: { string: 'a', 'com.mirth.connect.model.ChannelMetadata': metadata } } });

  it('reads the enabled flag and the pruning days, which are null when messages are kept for good', () => {
    expect(channelSettingsOf({ map: null })).toEqual(new Map());
    expect(channelSettingsOf(entry({ enabled: false, pruningSettings: { pruneMetaDataDays: 30 } }))).toEqual(new Map([['a', { enabled: false, pruneMetaDataDays: 30 }]]));
    for (const pruningSettings of [undefined, null, {}, { pruneMetaDataDays: null }]) {
      expect(channelSettingsOf(entry({ enabled: true, pruningSettings }))).toEqual(new Map([['a', { enabled: true, pruneMetaDataDays: null }]]));
    }
  });

  it('refuses an entry it cannot read, rather than taking it as never pruned', () => {
    for (const metadata of [undefined, {}, { enabled: true, pruningSettings: { pruneMetaDataDays: 'soon' } }]) {
      expect(() => channelSettingsOf(entry(metadata))).toThrow('invalid channel metadata response');
    }
  });
});

describe('storedMessagesOf', () => {
  it('reads a list, a lone message and none, and refuses a message without a date or an id', () => {
    const receivedDate = { time: 1_797_480_348_939, timezone: 'UTC' }, received = new Date(1_797_480_348_939);
    expect(storedMessagesOf({ list: { message: [{ messageId: 4, receivedDate }, { messageId: 3, receivedDate, connectorMessages: {} }] } })).toEqual([{ messageId: 4, received }, { messageId: 3, received }]);
    expect(storedMessagesOf({ list: { message: { messageId: 3, receivedDate } } })).toEqual([{ messageId: 3, received }]);
    expect(storedMessagesOf({ list: null })).toEqual([]);
    expect(() => storedMessagesOf({ list: { message: { messageId: 3 } } })).toThrow('no received date');
    expect(() => storedMessagesOf({ list: { message: { receivedDate } } })).toThrow('no messageId');
  });
});

describe('idsAndNamesOf', () => {
  it('reads the entry list, a lone entry, and an empty map', () => {
    expect(idsAndNamesOf({ map: { entry: [{ string: ['a', 'A'] }, { string: ['b', 'B'] }] } })).toEqual(new Map([['a', 'A'], ['b', 'B']]));
    expect(idsAndNamesOf({ map: { entry: { string: ['a', 'A'] } } })).toEqual(new Map([['a', 'A']]));
    expect(idsAndNamesOf({ map: null })).toEqual(new Map());
  });

  it('refuses an entry that is not an id and a name', () => {
    expect(() => idsAndNamesOf({ map: { entry: { string: ['a'] } } })).toThrow('not an id and a name');
    expect(() => idsAndNamesOf([])).toThrow('invalid channel names response');
  });
});
