import type { ConnectionLogItem, ErroredMessage, EventItem, ServerLogItem } from './client/logs.js';
import { ReasonError } from './profiles.js';
import { redactServerText } from './secrets/scrub.js';

export const DEFAULT_LIMIT = 100;
/** Also the most an MCP tool may ask for: it keeps a whole log buffer out of an agent's context. */
export const MAX_LIMIT = 1000;
export const DEFAULT_INTERVAL_S = 5;
/** Polling faster than this only loads the server; the buffers it reads hold minutes of history. */
export const MIN_INTERVAL_S = 2;
export const DEFAULT_ERRORS_SINCE = '24h';

export const LEVELS = ['ERROR', 'WARN', 'INFO'] as const;
export type Level = (typeof LEVELS)[number];
export const OUTCOMES = ['SUCCESS', 'FAILURE'] as const;

export function parseLimit(text: string | undefined): number {
  if (text === undefined) return DEFAULT_LIMIT;
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < 1 || n > MAX_LIMIT) throw new ReasonError(`--limit must be a whole number from 1 to ${MAX_LIMIT}, not ${text}`, 'bad-limit');
  return n;
}

export function parseInterval(text: string | undefined): number {
  if (text === undefined) return DEFAULT_INTERVAL_S;
  const n = Number(text);
  if (!/^\d+(\.\d+)?$/.test(text) || n < MIN_INTERVAL_S) throw new ReasonError(`--interval must be a number of seconds, at least ${MIN_INTERVAL_S}, not ${text}`, 'bad-interval');
  return n;
}

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `30m`, `1h`, `2d`, or an ISO 8601 date or date-time (local time when it has no zone). */
export function parseSince(text: string, now: Date = new Date()): Date {
  const relative = /^(\d+)([smhd])$/.exec(text);
  if (relative) return new Date(now.getTime() - Number(relative[1]) * UNIT_MS[relative[2]!]!);
  // A bare date would parse as UTC midnight but a date-time as local time; make both local.
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00` : text;
  const date = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(iso) ? new Date(iso) : new Date(NaN);
  if (Number.isNaN(date.getTime())) throw new ReasonError(`--since must be a duration such as 30m, 1h or 2d, or an ISO 8601 date-time, not ${text}`, 'bad-since');
  if (date.getTime() > now.getTime()) throw new ReasonError(`--since ${text} is in the future`, 'bad-since');
  return date;
}

const SERVER_RANK: Record<string, number> = { TRACE: 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4, FATAL: 5 };

/** `--level` is a minimum; a level the server sends that we don't know is kept rather than hidden. */
export function atLeast(level: string, min: Level | undefined): boolean {
  if (!min) return true;
  const rank = SERVER_RANK[level.toUpperCase()];
  return rank === undefined || rank >= SERVER_RANK[min]!;
}

/** Mirth's event levels for a minimum `--level`; undefined means all. */
export function eventLevels(min: Level | undefined): string[] | undefined {
  if (min === 'ERROR') return ['ERROR'];
  if (min === 'WARN') return ['WARNING', 'ERROR'];
  return undefined;
}

/** Case-insensitive, on the redacted text, so a match can't confirm a redacted value. */
export function matchesGrep(item: ServerLogItem, grep: string | undefined): boolean {
  if (!grep) return true;
  const needle = grep.toLowerCase();
  return [item.message, item.category, item.throwable ?? ''].some((text) => text.toLowerCase().includes(needle));
}

/** Every string in `value`, nested ones included, through the server-text redaction. */
export function redactDeep<T>(value: T, secrets: ReadonlySet<string>): T {
  if (typeof value === 'string') return redactServerText(value, secrets) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => redactDeep(v, secrets)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactServerText(k, secrets), redactDeep(v, secrets)])) as T;
  }
  return value;
}

const indent = (text: string, by = '    '): string => text.replace(/\r?\n$/, '').split(/\r?\n/).map((line) => `${by}${line}`).join('\n');

export function formatServerItem(item: ServerLogItem): string {
  const head = `${item.date} ${item.level.padEnd(5)} [${item.category}] ${item.message}`;
  // Mirth sends a stack with its line breaks removed, frames separated by "\tat".
  const stack = item.throwable ? `\n${indent(item.throwable.replace(/\tat /g, '\nat '))}` : '';
  return `${head}${stack}`;
}

export function formatConnectionItem(item: ConnectionLogItem): string {
  return `${item.date} ${item.channelName} | ${item.connector}: ${item.event}${item.information ? ` (${item.information})` : ''}`;
}

export function formatEvent(event: EventItem): string {
  const who = [event.userId !== null ? `user ${event.userId}` : '', event.ipAddress ?? ''].filter(Boolean).join(', ');
  const attributes = Object.entries(event.attributes)
    .filter(([, v]) => v !== null && v !== '')
    .map(([k, v]) => `\n  ${k}: ${v!.includes('\n') ? `\n${indent(v!)}` : v}`);
  return `${event.date} ${event.level} ${event.name} ${event.outcome}${who ? ` (${who})` : ''}${attributes.join('')}`;
}

export interface ChannelErrors {
  id: string;
  name: string;
  /** Errored messages in the window. */
  errored: number;
  messages: ErroredMessage[];
}

export function formatChannelErrors(channel: ChannelErrors): string {
  const lines = [`${channel.name}: ${channel.errored} errored message(s)${channel.messages.length < channel.errored ? `, newest ${channel.messages.length} shown` : ''}`];
  for (const m of channel.messages) {
    lines.push(`  message ${m.messageId}${m.receivedDate ? ` (${m.receivedDate})` : ''}`);
    for (const c of m.connectors) {
      const errors = ([['processing', c.processing], ['postprocessor', c.postProcessor], ['response', c.response]] as const).filter(([, text]) => text);
      if (errors.length === 0) lines.push(`    ${c.name} (${c.status}): no error text stored`);
      for (const [kind, text] of errors) lines.push(`    ${c.name} [${kind}]:\n${indent(text!, '      ')}`);
    }
  }
  return lines.join('\n');
}
