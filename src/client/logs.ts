/**
 * Parsers for Mirth's log, event and message responses (verified on 3.12.0
 * and 4.5.2). They copy only the fields `logs` prints: a message's content
 * (PHI) is never copied, only its connectors' error text.
 */
import { elementsOf, wrapped } from './shape.js';

export interface ServerLogItem {
  id: number;
  /** As the server wrote it, e.g. `2026-12-01 15:53:54.199 UTC`. */
  date: string;
  level: string;
  category: string;
  thread: string;
  message: string;
  throwable: string | null;
}

export interface ConnectionLogItem {
  id: number;
  /** Server local time without a zone, as Mirth sends it, e.g. `2026-12-01 15:54:59.999`. */
  date: string;
  channelId: string;
  channelName: string;
  metaDataId: number;
  connector: string;
  event: string;
  information: string | null;
}

export interface EventItem {
  id: number;
  /** ISO 8601, UTC. */
  date: string;
  level: string;
  name: string;
  outcome: string;
  userId: number | null;
  ipAddress: string | null;
  attributes: Record<string, string | null>;
}

export type ErrorKind = 'processing' | 'postProcessor' | 'response';

export interface ConnectorError {
  metaDataId: number;
  name: string;
  status: string;
  processing: string | null;
  postProcessor: string | null;
  response: string | null;
  /** The texts whose receiver acknowledgment was replaced with `ACK_WITHHELD`. */
  withheld: ErrorKind[];
}

export interface ErroredMessage {
  messageId: number;
  /** ISO 8601, UTC. */
  receivedDate: string | null;
  connectors: ConnectorError[];
}

type Obj = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null);

/** A Jackson Calendar (`{ time, timezone }`) or epoch milliseconds, as ISO 8601. */
function isoOf(value: unknown): string | null {
  const time = num(value !== null && typeof value === 'object' ? (value as Obj).time : value);
  return time === null ? null : new Date(time).toISOString();
}

/** `{ <wrapper>: { <class name>: item | item[] } }`; the class key is not relied on, since it names a plugin class. */
function itemsUnder(json: unknown, key: string, what: string): Obj[] {
  const inner = wrapped(json, key, what);
  if (inner === null) return [];
  const values = Object.values(inner);
  if (values.length !== 1) throw new Error(`invalid ${what} response: expected one item list`);
  return elementsOf(values[0]).map((item) => {
    if (item === null || typeof item !== 'object') throw new Error(`invalid ${what} response: an item is not an object`);
    return item as Obj;
  });
}

function idOf(item: Obj, key: string, what: string): number {
  const id = num(item[key]);
  if (id === null) throw new Error(`invalid ${what} response: an item has no ${key}`);
  return id;
}

const byId = <T extends { id: number }>(items: T[]): T[] => items.sort((a, b) => a.id - b.id);

/** GET /extensions/serverlog, oldest first. */
export function serverLogItemsOf(json: unknown): ServerLogItem[] {
  return byId(itemsUnder(json, 'list', 'server log').map((item) => ({
    id: idOf(item, 'id', 'server log'),
    date: str(item.date) ?? isoOf(item.date) ?? '',
    level: str(item.level) ?? '',
    category: str(item.category) ?? '',
    thread: str(item.threadName) ?? '',
    message: str(item.message) ?? '',
    throwable: str(item.throwableInformation),
  })));
}

/** GET /extensions/dashboardstatus/connectionLogs[/{channelId}], oldest first. */
export function connectionLogItemsOf(json: unknown): ConnectionLogItem[] {
  return byId(itemsUnder(json, 'linked-list', 'connection log').map((item) => ({
    id: idOf(item, 'logId', 'connection log'),
    date: str(item.dateAdded) ?? '',
    channelId: str(item.channelId) ?? '',
    channelName: str(item.channelName) ?? '',
    metaDataId: num(item.metadataId) ?? 0,
    connector: str(item.connectorType) ?? '',
    event: str(item.eventState) ?? '',
    information: str(item.information),
  })));
}

/** `{ entry: { string: [key, value] } | [...] }`; Mirth appends a newline to some values. */
function attributesOf(value: unknown): Record<string, string | null> {
  const attributes: Record<string, string | null> = {};
  if (value === null || typeof value !== 'object') return attributes;
  for (const entry of elementsOf((value as Obj).entry)) {
    const pair = (entry as Obj | null)?.string;
    if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
    attributes[pair[0]] = typeof pair[1] === 'string' ? pair[1].replace(/\n$/, '') : null;
  }
  return attributes;
}

/** GET /events, oldest first. */
export function eventsOf(json: unknown): EventItem[] {
  return byId(itemsUnder(json, 'list', 'events').map((item) => ({
    id: idOf(item, 'id', 'events'),
    date: isoOf(item.eventTime) ?? '',
    level: str(item.level) ?? '',
    name: str(item.name) ?? '',
    outcome: str(item.outcome) ?? '',
    userId: num(item.userId),
    ipAddress: str(item.ipAddress),
    attributes: attributesOf(item.attributes),
  })));
}

/** GET .../count: `{ "long": n }`. */
export function countOf(json: unknown, what: string): number {
  const n = num((json as Obj | null)?.long);
  if (n === null) throw new Error(`invalid ${what} response: no count`);
  return n;
}

const ERROR_KINDS: readonly ErrorKind[] = ['processing', 'postProcessor', 'response'];

/** An error's text: 3.x and later send `<kind>ErrorContent.content`; older servers sent `<kind>Error`. */
function errorText(cm: Obj, kind: string): string | null {
  const content = cm[`${kind}ErrorContent`];
  const text = content !== null && typeof content === 'object' ? str((content as Obj).content) : null;
  return text ?? str(cm[`${kind}Error`]);
}

export const ACK_WITHHELD = '[receiver acknowledgment withheld; a person can show it with: channelvault profile set <profile> --log-ack]';

// Mirth's HL7 v2 response validator writes this line first, then the receiver's
// MSA-3 or ERR text, then the ACK itself. The parenthesis names the ACK code.
const NACK_SUMMARY = /^NACK sent from receiver\. \((?:Error|Rejected)\)$/;
const NACK_ANYWHERE = /NACK sent from receiver/i;
// A segment is a three-character id and the field separator (MSH-1, usually
// "|"). Receivers join segments with "\r", and JSON-escaped text carries it as
// a literal backslash-r. MSH-2 is four encoding characters (five from v2.7),
// doubled backslashes once escaped.
const SEGMENT_START = /(?:^|[\r\n\u2028\u2029\f\v\0]|\\[rn])[^\S\r\n]*[A-Z][A-Z0-9]{2}\|/;
const MSH_ANYWHERE = /MSH([^A-Za-z0-9\s])[^A-Za-z0-9\s]{4,8}\1/;
// HL7 v2 as XML (<MSH>, <MSA.3>), raw or XML-escaped.
const HL7_XML = /(?:<|&lt;)\/?(?:MSH|MSA|ERR)(?:\.|>|&gt;)/;

/**
 * Text holding a receiver's acknowledgment becomes Mirth's summary line (only
 * when it is exactly that) and `ACK_WITHHELD`; other text is unchanged. Every
 * other line goes, since what a receiver writes there is up to the receiver.
 */
export function withholdAck(text: string): { text: string; withheld: boolean } {
  if (![NACK_ANYWHERE, SEGMENT_START, MSH_ANYWHERE, HL7_XML].some(re => re.test(text))) return { text, withheld: false };
  const [first = '', ...rest] = text.trim().split(/\r\n|\r|\n/);
  const summary = NACK_SUMMARY.test(first.trim()) ? first.trim() : null;
  if (summary !== null && rest.join('').trim() === '') return { text, withheld: false };
  return { text: summary === null ? ACK_WITHHELD : `${summary}\n${ACK_WITHHELD}`, withheld: true };
}

export interface ErroredMessagesOptions {
  /** A profile's `logAck`, which only a person sets: keep the receiver's acknowledgment. */
  showAck?: boolean;
}

/**
 * GET /channels/{id}/messages: each message's id, received date, and the
 * connectors that errored with their error text. Everything else (raw,
 * transformed and sent content, maps) is dropped here, and so is a
 * receiver's acknowledgment unless `showAck` (see `withholdAck`).
 */
export function erroredMessagesOf(json: unknown, options: ErroredMessagesOptions = {}): ErroredMessage[] {
  const messages = elementsOf(wrapped(json, 'list', 'messages')?.message);
  return messages.map((m) => {
    const message = (m ?? {}) as Obj;
    const entries = elementsOf(((message.connectorMessages ?? {}) as Obj).entry);
    const connectors = entries.flatMap((e): ConnectorError[] => {
      const cm = ((e ?? {}) as Obj).connectorMessage;
      if (cm === null || typeof cm !== 'object') return [];
      const c = cm as Obj;
      const found: ConnectorError = {
        metaDataId: num(c.metaDataId) ?? 0,
        name: str(c.connectorName) ?? '',
        status: str(c.status) ?? '',
        processing: errorText(c, 'processing'),
        postProcessor: errorText(c, 'postProcessor'),
        response: errorText(c, 'response'),
        withheld: [],
      };
      for (const kind of options.showAck ? [] : ERROR_KINDS) {
        const text = found[kind];
        if (text === null) continue;
        const result = withholdAck(text);
        found[kind] = result.text;
        if (result.withheld) found.withheld.push(kind);
      }
      return found.status === 'ERROR' || found.processing || found.postProcessor || found.response ? [found] : [];
    }).sort((a, b) => a.metaDataId - b.metaDataId);
    return { messageId: num(message.messageId) ?? 0, receivedDate: isoOf(message.receivedDate), connectors };
  }).sort((a, b) => a.messageId - b.messageId);
}
