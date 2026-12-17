import type { ChannelStatistics, ChannelSettings, StatusCounts } from './client/index.js';
import type { ApiError } from './types.js';

export type UnknownReason = 'count-contradicted' | 'storage-disabled' | 'storage-unknown' | 'not-redeployed' | 'pruned-in-window' | 'store-emptied';

const UNKNOWN_TEXT: Record<UnknownReason, string> = {
  'count-contradicted': 'the server counted no messages, but its newest stored message was received in the window; run it again',
  'storage-disabled': "the channel's message storage is disabled, so Mirth keeps no messages to count",
  'storage-unknown': "the channel's message storage mode could not be read",
  'not-redeployed': 'the saved channel may not be the revision that is running, so the storage mode it runs with can\'t be read; redeploy it',
  'pruned-in-window': "the channel's message metadata is pruned sooner than the window starts",
  'store-emptied': "the channel's message store is empty though its lifetime count isn't 0 and nothing is pruned, so its messages were removed or never stored",
};

/** The storage modes that keep a row per message, which is what a count needs; a mode not listed proves nothing. */
const COUNTABLE_MODES: ReadonlySet<string> = new Set(['DEVELOPMENT', 'PRODUCTION', 'RAW', 'METADATA']);

const DAY_MS = 86_400_000;
/** How often a dated request is sent before an answer that `checkedCount` distrusts is believed. */
export const DATED_ATTEMPTS = 5;

export interface WindowCount {
  /** Null when Mirth can't prove that nothing was received. */
  receivedInWindow: number | null;
  unknownReason: UnknownReason | null;
  neverDeployed: boolean;
}

/** The counts at the top level are since the statistics were last cleared. */
interface Counted extends StatusCounts {
  state: string;
  queued: number | null;
  lifetime: StatusCounts;
}

export interface StatsRow extends Counted, Partial<WindowCount> {
  channelId: string;
  channelName: string;
  deployed: boolean;
  enabled: boolean;
  connectors: (Counted & { metaDataId: number | null; name: string })[];
}

export interface WindowEvidence {
  /** The channel's messages received since `since`; null when it has never been deployed. */
  count: () => Promise<number | null>;
  /** When the newest message still stored was received; null when none is. Asked only when the count is 0. */
  newestReceived: () => Promise<Date | null>;
  since: Date;
  now: Date;
  deployed: boolean;
  revisionDelta: number | null;
  pruneMetaDataDays: number | null;
  lifetimeReceived: number | null;
  /** Asked only when the count is 0; null when the channel or its mode can't be read. */
  storageMode: () => Promise<string | null>;
}

async function unprovenZero(e: WindowEvidence, newest: Date | null): Promise<UnknownReason | null> {
  // Verified on 4.5.2: a deployed channel keeps its old storage mode until it is redeployed, while GET /channels/{id} answers with the saved one.
  if (e.deployed && e.revisionDelta !== 0) return 'not-redeployed';
  const mode = await e.storageMode();
  if (mode === 'DISABLED') return 'storage-disabled';
  if (mode === null || !COUNTABLE_MODES.has(mode)) return 'storage-unknown';
  if (e.pruneMetaDataDays !== null && e.now.getTime() - e.pruneMetaDataDays * DAY_MS > e.since.getTime()) return 'pruned-in-window';
  // With pruning on, an empty store is what a channel idle for longer than the prune period looks like, so it proves no removal.
  if (newest === null && e.pruneMetaDataDays === null && e.lifetimeReceived !== 0) return 'store-emptied';
  return null;
}

/**
 * Overlapping requests can also make Mirth answer a dated one with a 404 or a
 * 500 (see `checkedCount`). Its body says only "Not Found" or "Request
 * failed.", as for a lasting fault, so ask again before failing.
 */
export async function askDated<T>(ask: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await ask();
    } catch (err) {
      const { status } = err as Partial<ApiError>;
      if (attempt === DATED_ATTEMPTS || (status !== 404 && status !== 500)) throw err;
    }
  }
}

/** `newest` is what a zero was checked against; null when nothing is stored, and not read for any other count. */
export type CheckedCount = { contradicted: true } | { contradicted: false; count: number | null; newest: Date | null };

/**
 * Mirth 4.5.2 parses every request's dates with one shared SimpleDateFormat,
 * which isn't thread-safe: when requests overlap, from any client, it can
 * answer 0 for a channel with messages. So a zero also has to agree with the
 * newest message the count covers, which is read without a date. Never overlap
 * two calls.
 */
export async function checkedCount({ count, newestReceived, since }: Pick<WindowEvidence, 'count' | 'newestReceived' | 'since'>): Promise<CheckedCount> {
  for (let attempt = 0; attempt < DATED_ATTEMPTS; attempt++) {
    const counted = await askDated(count);
    if (counted !== 0) return { contradicted: false, count: counted, newest: null };
    const newest = await newestReceived();
    if (newest === null || newest < since) return { contradicted: false, count: 0, newest };
  }
  return { contradicted: true };
}

export async function windowCount(e: WindowEvidence): Promise<WindowCount> {
  const unknown = (unknownReason: UnknownReason): WindowCount => ({ receivedInWindow: null, unknownReason, neverDeployed: false });
  const checked = await checkedCount(e);
  if (checked.contradicted) return unknown('count-contradicted');
  const { count, newest } = checked;
  if (count === null) return { receivedInWindow: 0, unknownReason: null, neverDeployed: true };
  const reason = count === 0 ? await unprovenZero(e, newest) : null;
  return reason ? unknown(reason) : { receivedInWindow: count, unknownReason: null, neverDeployed: false };
}

/** `properties.messageStorageMode` of a channel from GET /channels/{id}. */
export function storageModeOf(channel: Record<string, unknown> | null): string | null {
  const mode = (channel?.properties as { messageStorageMode?: unknown } | null | undefined)?.messageStorageMode;
  return typeof mode === 'string' ? mode : null;
}

export function statsRow(status: ChannelStatistics, settings: ChannelSettings | undefined, window: WindowCount | null): StatsRow {
  return {
    channelId: status.channelId,
    channelName: status.channelName,
    state: status.state,
    deployed: isDeployed(status),
    // Mirth's own default: a channel with no metadata entry is enabled.
    enabled: settings?.enabled ?? true,
    ...status.current,
    queued: status.queued,
    ...window,
    lifetime: status.lifetime,
    connectors: status.connectors.map(({ current, ...c }) => ({ ...c, ...current })),
  };
}

export const isDeployed = (status: ChannelStatistics): boolean => status.state !== 'UNDEPLOYED';

const count = (n: number | null): string => (n === null ? 'unknown' : String(n));
const countsText = (c: StatusCounts): string => `${count(c.received)} received, ${count(c.filtered)} filtered, ${count(c.sent)} sent, ${count(c.errored)} errored`;
const title = (row: StatsRow): string => `${row.channelName} (${row.state}${row.enabled ? '' : ', disabled'})`;

function windowText(row: StatsRow): string {
  if (row.neverDeployed) return 'never deployed, so it has received nothing';
  if (row.unknownReason) return `unknown: ${UNKNOWN_TEXT[row.unknownReason]}`;
  return row.receivedInWindow === 0 ? 'no stored messages received in the window' : `${row.receivedInWindow} message(s) received in the window`;
}

export function formatStats(row: StatsRow): string {
  return [
    title(row),
    `  since statistics were last cleared: ${countsText(row)}; ${count(row.queued)} queued now`,
    `  lifetime: ${countsText(row.lifetime)}`,
    ...(row.receivedInWindow === undefined ? [] : [`  ${windowText(row)}`]),
  ].join('\n');
}

export function formatZeroOnly(zeros: StatsRow[], unknown: StatsRow[], checked: number, since: Date): string {
  const line = (row: StatsRow, note: string) => `  ${title(row)}: ${note}`;
  return [
    `no stored messages received since ${since.toISOString()}: ${zeros.length} of ${checked} channel(s)`,
    ...zeros.map(r => line(r, r.neverDeployed ? windowText(r) : `${count(r.lifetime.received)} received in its lifetime`)),
    ...(unknown.length ? [`unknown, so check these another way: ${unknown.length} channel(s)`, ...unknown.map(r => line(r, UNKNOWN_TEXT[r.unknownReason!]))] : []),
  ].join('\n');
}
