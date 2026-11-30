import { describe, expect, it } from 'vitest';
import { ChannelNameError, planStateChange, resolveChannels, undoSteps, type StateRow } from '../src/channelState.js';

const server = new Map([['c1', 'ADT Router'], ['c2', 'Lab Feed'], ['c3', 'Dup'], ['c4', 'Dup']]);
const refs = [{ id: 'c1', name: 'ADT Router' }, { id: 'c2', name: 'Lab Feed' }];

describe('resolveChannels', () => {
  it('matches exact ids and exact names, collapsing repeats', () => {
    expect(resolveChannels(['ADT Router', 'c2', 'c1'], server)).toEqual(refs);
  });

  it('refuses a name two channels share, so a pause never lands on the wrong one', () => {
    expect(() => resolveChannels(['Dup'], server)).toThrow(ChannelNameError);
    try { resolveChannels(['Dup'], server); } catch (err) { expect((err as ChannelNameError).reason).toBe('channel-ambiguous'); }
    expect(resolveChannels(['c3'], server)).toEqual([{ id: 'c3', name: 'Dup' }]);
  });

  it('refuses a name that differs only in case, naming the near match', () => {
    expect(() => resolveChannels(['adt router'], server)).toThrow(/no channel .*"adt router".*did you mean "ADT Router"/);
  });
});

describe('planStateChange', () => {
  const states = new Map([['c1', 'STARTED'], ['c2', 'PAUSED'], ['c3', 'STOPPED']]);
  const all = [...refs, { id: 'c3', name: 'Stopped' }, { id: 'c5', name: 'Gone' }];

  it('pauses only started channels and says why it skips the rest', () => {
    const plan = planStateChange('pause', all, states);
    expect(plan.busy).toEqual([]);
    expect(plan.rows.map(r => [r.name, r.state, r.change, r.note])).toEqual([
      ['ADT Router', 'STARTED', true, undefined],
      ['Lab Feed', 'PAUSED', false, 'already PAUSED'],
      ['Stopped', 'STOPPED', false, 'stopped, so not reading messages'],
      ['Gone', 'UNDEPLOYED', false, 'not deployed'],
    ]);
  });

  it('stops started and paused channels; starts only stopped ones; resumes only paused ones', () => {
    const changing = (action: 'stop' | 'start' | 'resume') => planStateChange(action, all, states).rows.filter(r => r.change).map(r => r.id);
    expect(changing('stop')).toEqual(['c1', 'c2']);
    expect(changing('start')).toEqual(['c3']);
    expect(changing('resume')).toEqual(['c2']);
    expect(planStateChange('start', all, states).rows[1]!.note).toBe('paused; resume it instead');
  });

  it('refuses a channel in transition rather than racing Mirth', () => {
    const plan = planStateChange('pause', refs, new Map([['c1', 'STARTING'], ['c2', 'STARTED']]));
    expect(plan.busy).toEqual(['ADT Router is STARTING']);
    expect(plan.rows[0]!.change).toBe(false);
  });
});

describe('undoSteps', () => {
  const row = (id: string, state: string): StateRow => ({ id, name: id, state, target: '', change: true });

  it('reverses each action', () => {
    expect(undoSteps('pause', [row('a', 'STARTED')])).toEqual([{ action: 'resume', ids: ['a'] }]);
    expect(undoSteps('resume', [row('a', 'PAUSED')])).toEqual([{ action: 'pause', ids: ['a'] }]);
    expect(undoSteps('start', [row('a', 'STOPPED')])).toEqual([{ action: 'stop', ids: ['a'] }]);
    expect(undoSteps('pause', [])).toEqual([]);
  });

  it('pauses again a channel that was paused before it was stopped', () => {
    expect(undoSteps('stop', [row('a', 'STARTED'), row('b', 'PAUSED')])).toEqual([
      { action: 'start', ids: ['a', 'b'] },
      { action: 'pause', ids: ['b'] },
    ]);
  });
});
