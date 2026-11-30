import { describe, expect, it } from 'vitest';
import { channelStatesOf, idsAndNamesOf } from '../src/client/index.js';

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
