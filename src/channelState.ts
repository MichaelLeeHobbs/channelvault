/**
 * Planning for runtime state changes (pause, resume, stop, start): which
 * channels a command names, what each would move to, and the commands that
 * undo what was done. Pure, so the rules are tested without a server.
 */

export type StateAction = 'pause' | 'resume' | 'stop' | 'start';

export const STATE_ACTIONS: readonly StateAction[] = ['pause', 'resume', 'stop', 'start'];

/** A channel with no status entry is not deployed. */
export const UNDEPLOYED = 'UNDEPLOYED';

export interface ChannelRef { id: string; name: string }

export interface StateRow extends ChannelRef {
  /** Mirth's deployed state (STARTED, PAUSED, STOPPED, ...), or UNDEPLOYED. */
  state: string;
  /** The state the action would leave it in. */
  target: string;
  change: boolean;
  /** Why it is skipped or refused. */
  note?: string;
}

export interface StatePlan {
  rows: StateRow[];
  /** Channels in a transitional state; acting on them is refused. */
  busy: string[];
}

const TARGET: Record<StateAction, string> = { pause: 'PAUSED', resume: 'STARTED', stop: 'STOPPED', start: 'STARTED' };

/** States each action moves a channel out of; the rest are skipped or refused. */
const FROM: Record<StateAction, readonly string[]> = {
  pause: ['STARTED'],
  resume: ['PAUSED'],
  stop: ['STARTED', 'PAUSED'],
  start: ['STOPPED'],
};

/** Settled states: anything else (STARTING, PAUSING, DEPLOYING, ...) is mid-transition. */
const SETTLED = new Set(['STARTED', 'PAUSED', 'STOPPED', UNDEPLOYED]);

export function isSettled(state: string): boolean {
  return SETTLED.has(state);
}

export class ChannelNameError extends Error {
  constructor(message: string, readonly reason: 'channel-unknown' | 'channel-ambiguous') {
    super(message);
  }
}

/**
 * The channels `names` refer to, by exact id or exact name; each must match one
 * channel. Duplicates collapse, keeping the first order.
 */
export function resolveChannels(names: readonly string[], server: ReadonlyMap<string, string>): ChannelRef[] {
  const resolved = new Map<string, ChannelRef>();
  for (const wanted of names) {
    if (server.has(wanted)) {
      resolved.set(wanted, { id: wanted, name: server.get(wanted)! });
      continue;
    }
    const byName = [...server].filter(([, name]) => name === wanted);
    if (byName.length > 1) {
      throw new ChannelNameError(`${byName.length} channels are named ${JSON.stringify(wanted)} (${byName.map(([id]) => id).join(', ')}); name one by its id`, 'channel-ambiguous');
    }
    if (byName.length === 0) {
      const near = [...server].filter(([, name]) => name.toLowerCase() === wanted.toLowerCase()).map(([, name]) => JSON.stringify(name));
      throw new ChannelNameError(`no channel on the server has the id or name ${JSON.stringify(wanted)}${near.length ? ` (did you mean ${near.join(' or ')}? names are matched exactly)` : ''}`, 'channel-unknown');
    }
    const [id, name] = byName[0]!;
    resolved.set(id, { id, name });
  }
  return [...resolved.values()];
}

export function planStateChange(action: StateAction, channels: readonly ChannelRef[], states: ReadonlyMap<string, string>): StatePlan {
  const target = TARGET[action];
  const busy: string[] = [];
  const rows = channels.map((c): StateRow => {
    const state = states.get(c.id) ?? UNDEPLOYED;
    if (!isSettled(state)) {
      busy.push(`${c.name} is ${state}`);
      return { ...c, state, target, change: false, note: `${state.toLowerCase()}; wait for it to settle` };
    }
    if (FROM[action].includes(state)) return { ...c, state, target, change: true };
    return { ...c, state, target, change: false, note: skipNote(action, state) };
  });
  return { rows, busy };
}

function skipNote(action: StateAction, state: string): string {
  if (state === UNDEPLOYED) return 'not deployed';
  if (state === TARGET[action]) return `already ${state}`;
  if (state === 'STOPPED') return action === 'pause' ? 'stopped, so not reading messages' : 'stopped; start it instead';
  if (action === 'start' && state === 'PAUSED') return 'paused; resume it instead';
  return `${state.toLowerCase()}; nothing to do`;
}

export interface UndoStep { action: StateAction; ids: string[] }

/**
 * Commands that put back what `done` changed, in order. A channel stopped
 * from PAUSED has to be started and then paused again.
 */
export function undoSteps(action: StateAction, done: readonly StateRow[]): UndoStep[] {
  const ids = (rows: readonly StateRow[]) => rows.map(r => r.id);
  const steps: UndoStep[] = [];
  const add = (a: StateAction, rows: readonly StateRow[]) => { if (rows.length) steps.push({ action: a, ids: ids(rows) }); };
  switch (action) {
    case 'pause': add('resume', done); break;
    case 'resume': add('pause', done); break;
    case 'start': add('stop', done); break;
    case 'stop':
      add('start', done);
      add('pause', done.filter(r => r.state === 'PAUSED'));
      break;
  }
  return steps;
}
