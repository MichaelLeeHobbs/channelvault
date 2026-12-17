/**
 * Live Mirth transport client.
 *
 * Talks to a running Mirth Connect (a.k.a. NextGen Connect / OIE / BridgeLink)
 * server over its REST API and produces/consumes the canonical config (the
 * unwrapped `serverConfiguration` document) — the same logical document the XML
 * adapter parses from a backup file.
 *
 * The transport (login, cookie jar, TLS bypass, 401 re-auth, single-flight
 * login) is ported from the proven `baseClient.ts` in the sibling
 * `integration-engine-api` project. We deliberately do NOT carry over the
 * OpenAPI-generated typing layers: payloads are opaque `CanonicalConfig` JSON.
 *
 * Wrapping behavior for the two endpoints:
 *
 *   - GET  /server/configuration returns a Jackson-style document wrapped in a
 *     single top-level key (`serverConfiguration`), with `@version` / `@class`
 *     metadata sprinkled throughout. `getServerConfiguration()` unwraps the
 *     single top-level key and returns its contents.
 *   - PUT  /server/configuration expects the same wrapper, so
 *     `putServerConfiguration()` re-wraps as `{ serverConfiguration: config }`.
 */
import { CookieJar } from 'tough-cookie';
import { isIP } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { Agent, buildConnector } from 'undici';
import { redactSecretsInText } from '../secrets/detect.js';
import { isSecretKey } from '../secrets/index.js';
import type { StateAction } from '../channelState.js';
import type { ApiError, CanonicalConfig, ClientConfig, MirthClient } from '../types.js';
import { liveConfiguration } from './validate.js';
import { withSortedContexts, withSortedSets } from '../unordered.js';
import { withDerivedChannelLinks } from './associations.js';
import { elementsOf, num, wrapped } from './shape.js';
import {
  connectionLogItemsOf, countOf, erroredMessagesOf, eventsOf, serverLogItemsOf, storedMessagesOf,
  type ConnectionLogItem, type ErroredMessage, type ErroredMessagesOptions, type EventItem, type ServerLogItem, type StoredMessage,
} from './logs.js';
import { ReasonError } from '../profiles.js';

/** TLS verification failures, typically a self-signed or privately issued server certificate. */
export const UNTRUSTED_CERT_CODES: ReadonlySet<string> = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  // Not an expired certificate or a host-name mismatch: turning verification
  // off is the wrong advice for those, and their messages already say why.
]);

/**
 * fetch reports every network failure as "fetch failed" and keeps the reason
 * (ECONNREFUSED, a certificate error) in `cause`; surface it, with its code.
 */
function connectionError(url: string, err: unknown): Error & { code?: string } {
  let cause = err instanceof Error ? (err.cause as (Error & { code?: string; errors?: unknown[] }) | undefined) : undefined;
  // Several addresses tried (IPv4 and IPv6): report the first attempt.
  if (cause instanceof AggregateError && cause.errors[0] instanceof Error) cause = cause.errors[0] as Error & { code?: string };
  const detail = cause?.message || (err instanceof Error ? err.message : String(err));
  const code = cause?.code;
  const error = new Error(
    `cannot reach ${new URL(url).origin}: ${detail}${code && !detail.includes(code) ? ` (${code})` : ''}`,
    { cause: err },
  ) as Error & { code?: string };
  error.code = code;
  return error;
}

/** The SHA-256 fingerprint a TLS socket's peer presented, as 64 lowercase hex digits. */
function fingerprintOf(socket: TLSSocket): string {
  return (socket.getPeerCertificate().fingerprint256 ?? '').replace(/:/g, '').toLowerCase();
}

/**
 * Connects without CA verification and accepts only the certificate whose
 * SHA-256 is `pin`. `checkServerIdentity` never runs when
 * `rejectUnauthorized` is false, so the check has to be here; it runs on the
 * handshake, before the request (and the login) is written.
 */
function pinnedConnector(pin: string): buildConnector.connector {
  const base = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0 });
  return (options, callback) => {
    base(options, (err, socket) => {
      if (err) return callback(err, null);
      const presented = fingerprintOf(socket as TLSSocket);
      if (presented === pin) return callback(null, socket);
      socket.destroy();
      const mismatch = new Error(
        `the server presented certificate SHA-256 ${presented || '(none)'}, but the pinned fingerprint is ${pin}; nothing was sent`,
      ) as Error & { code: string; presented: string };
      mismatch.code = 'TLS_PIN_MISMATCH';
      mismatch.presented = presented;
      callback(mismatch, null);
    });
  };
}

/**
 * The SHA-256 fingerprint of the certificate `host:port` presents, without
 * verifying it or sending anything over the connection.
 */
export function presentedFingerprint(host: string, port: number, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host, port, rejectUnauthorized: false, ...(isIP(host) ? {} : { servername: host }) });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`no TLS handshake from ${host}:${port} within ${timeoutMs / 1000} s`)));
    socket.once('secureConnect', () => {
      const fp = fingerprintOf(socket);
      socket.end();
      resolve(fp);
    });
    socket.once('error', reject);
  });
}

/** `, to <origin>` for a redirect's Location; only the origin, since a path or query can carry a token. */
function redirectTarget(url: string, response: Response): string {
  const location = response.headers.get('location');
  if (!location) return '';
  try { return `, to ${new URL(location, url).origin}`; }
  catch { return ''; }
}

/** Optional flags accepted by `putServerConfiguration` (Mirth query params). */
export interface PutServerConfigurationOptions {
  /** Redeploy all channels after applying the configuration. */
  deploy?: boolean;
  /** Overwrite the global configuration map. */
  overwriteConfigMap?: boolean;
}

/**
 * The public client type. It satisfies the declared {@link MirthClient}
 * contract but widens `putServerConfiguration` to accept the optional Mirth
 * query-param flags. The widened signature is structurally assignable to the
 * one-arg contract (the extra parameter is optional), so a `MirthClientExt`
 * is a valid `MirthClient` wherever the bare contract is expected.
 */
export interface MirthClientExt extends MirthClient {
  putServerConfiguration(config: CanonicalConfig, options?: PutServerConfigurationOptions): Promise<void>;
  /** GET /server/id: the installation's ID, which a configuration restore does not change (verified on 4.5.2). */
  getServerId(): Promise<string>;
  /** GET /server/configuration as the server's own XML (the Administrator's Backup Config document). */
  getServerConfigurationXml(): Promise<string>;
  /** PUT /server/configuration from backup XML, as the Administrator's Restore Config does. */
  putServerConfigurationXml(xml: string, options?: PutServerConfigurationOptions): Promise<void>;
  /** GET /channels/{id}, unwrapped; includes the tag and dependency data the server configuration omits. */
  getChannel(id: string): Promise<Record<string, unknown> | null>;
  /** Standalone templates remain readable after being removed from a library. */
  getCodeTemplate(id: string): Promise<Record<string, unknown> | null>;
  /** PUT /channels/{id}; creates the channel if the id is new. */
  putChannel(channel: Record<string, unknown>): Promise<void>;
  /** Release pooled connections so the process can exit promptly. */
  close(): Promise<void>;
  deleteChannel(id: string): Promise<void>;
  /** PUT /codeTemplates/{id}; creates the template if the id is new. */
  putCodeTemplate(template: Record<string, unknown>): Promise<void>;
  deleteCodeTemplate(id: string): Promise<void>;
  /** PUT /codeTemplateLibraries: replaces the whole list (membership and library settings). */
  putCodeTemplateLibraries(libraries: Record<string, unknown>[]): Promise<void>;
  /** PUT /server/globalScripts, from the `globalScripts` value of a server configuration. */
  putGlobalScripts(globalScripts: unknown): Promise<void>;
  putConfigurationMap(map: unknown): Promise<void>;
  /** POST /channels/{id}/_deploy; throws if deployment fails. */
  deployChannel(id: string): Promise<void>;
  /** Ids of the channels currently deployed (GET /channels/statuses). */
  getDeployedChannelIds(): Promise<Set<string>>;
  /** Each deployed channel's state (STARTED, PAUSED, STOPPED, STARTING, ...) by id; undeployed channels are absent. */
  getChannelStates(): Promise<Map<string, string>>;
  /** Every channel's statistics, undeployed channels included, in one request. */
  getChannelStatistics(): Promise<ChannelStatistics[]>;
  /** Each channel's enabled flag and pruning by id; a channel Mirth has no entry for is enabled and never pruned. */
  getChannelSettings(): Promise<Map<string, ChannelSettings>>;
  /** Every channel's name by id, deployed or not (GET /channels/idsAndNames). */
  getChannelIdsAndNames(): Promise<Map<string, string>>;
  /** POST /channels/{id}/_pause, _resume, _stop or _start; throws if Mirth reports an error. */
  setChannelState(id: string, action: StateAction): Promise<void>;
  /**
   * The newest `fetchSize` server-log lines after `lastLogId`, from the Server
   * Log extension's in-memory buffer. `[log-unavailable]` when the extension
   * is missing or disabled.
   */
  getServerLogs(fetchSize: number, lastLogId?: number): Promise<ServerLogItem[]>;
  /** Connector state changes, in memory; with `lastLogId` Mirth returns every newer item and ignores `fetchSize`. */
  getConnectionLogs(fetchSize: number, opts?: { lastLogId?: number; channelId?: string }): Promise<ConnectionLogItem[]>;
  /** The newest `limit` events that match, oldest first. */
  getEvents(filter: EventFilter): Promise<EventItem[]>;
  /**
   * Messages received since `since`, or with `status` only those with a connector in that status;
   * null when the channel has never been deployed, so it has no message store.
   * With `since`, never overlap two calls: see `checkedCount`.
   */
  countMessages(channelId: string, filter?: { status?: 'ERROR'; since?: Date; maxMessageId?: number }): Promise<number | null>;
  /**
   * The messages still stored, highest id first, or with `status` only those with a connector in it;
   * none when the channel has never been deployed. Only each id and received date is kept.
   */
  getStoredMessages(channelId: string, page: StoredMessagesPage): Promise<StoredMessage[]>;
  /** The newest `limit` errored messages, reduced to their error text (see `erroredMessagesOf`). */
  getErroredMessages(channelId: string, limit: number, since?: Date, offset?: number, options?: ErroredMessagesOptions): Promise<ErroredMessage[]>;
}

/** A count is null when the server sent none for that status. */
export interface StatusCounts {
  received: number | null;
  filtered: number | null;
  sent: number | null;
  errored: number | null;
}

interface StatisticsOf {
  state: string;
  /** Since the statistics were last cleared. */
  current: StatusCounts;
  lifetime: StatusCounts;
  /** Waiting now, not a running total. */
  queued: number | null;
}

export interface ChannelStatistics extends StatisticsOf {
  channelId: string;
  channelName: string;
  /** How many revisions the saved channel is ahead of the deployed one; null when the server doesn't say. */
  revisionDelta: number | null;
  connectors: (StatisticsOf & { metaDataId: number | null; name: string })[];
}

export interface ChannelSettings {
  enabled: boolean;
  /** Days a message's metadata is kept; null keeps it for good. */
  pruneMetaDataDays: number | null;
}

export interface StoredMessagesPage {
  status?: 'ERROR';
  offset: number;
  limit: number;
  maxMessageId?: number;
}

export interface EventFilter {
  limit: number;
  since?: Date;
  /** Exact levels: INFORMATION, WARNING, ERROR. */
  levels?: string[];
  /** Mirth matches it as a substring of the event name. */
  name?: string;
  outcome?: 'SUCCESS' | 'FAILURE';
}

/** The one date form Mirth's query parameters accept on 3.12 and 4.5 (ISO with `Z` or `+00:00` is a 404). */
export function mirthDate(date: Date): string {
  return date.toISOString().replace('Z', '+0000');
}

/** Internal HTTP verbs we use. */
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

/** Options for the low-level authenticated request helper. */
interface RequestOptions {
  /** Already-serialized request body. */
  body?: string;
  /** Query parameters appended to the URL. */
  query?: Record<string, unknown>;
  /** Additional headers merged over the defaults. */
  headers?: Record<string, string>;
}

/** Shape of the (unwrapped) Mirth login status payload we read. */
interface LoginStatusPayload {
  status?: string;
  message?: string | null;
}

/** The single top-level wrapper key of a Mirth backup / server config document. */
const SERVER_CONFIG_KEY = 'serverConfiguration';

/**
 * Unwrap a Jackson-style single-key wrapper. Mirth wraps many responses in a
 * single top-level namespace key. If the value has exactly one top-level key we
 * unwrap it; otherwise we return it unchanged (defensive against the wrapper
 * being named differently or absent).
 */
function unwrapSingleKey(value: Record<string, unknown>): unknown {
  const keys = Object.keys(value);
  if (keys.length === 1) {
    return value[keys[0] as string];
  }
  return value;
}

/**
 * MirthClient implementation. Created via {@link createMirthClient}.
 */
class MirthClientImpl implements MirthClientExt {
  private readonly config: ClientConfig;
  private readonly baseUrl: string;
  private readonly cookieJar: CookieJar;
  /** Our own pool (not the global one) so `close()` can release it. */
  private readonly dispatcher: Agent;

  private authenticated = false;
  /** Single in-flight login promise (concurrency guard). */
  private loginPromise: Promise<void> | null = null;

  constructor(config: ClientConfig) {
    this.config = config;
    const protocol = config.https !== false ? 'https' : 'http';
    this.baseUrl = `${protocol}://${config.host}:${config.port}/api`;
    this.cookieJar = new CookieJar();

    this.dispatcher = new Agent(config.tlsFingerprint
      ? { connect: pinnedConnector(config.tlsFingerprint) }
      : config.disableTlsCheck ? { connect: { rejectUnauthorized: false } } : {});
  }

  isAuthenticated(): boolean {
    return this.authenticated;
  }

  /**
   * Establish a session. Concurrent calls share a single in-flight login.
   */
  async login(): Promise<void> {
    if (this.loginPromise) {
      return this.loginPromise;
    }

    this.loginPromise = (async () => {
      try {
        const loginUrl = `${this.baseUrl}/users/_login`;

        const body = new URLSearchParams({
          username: this.config.username,
          password: this.config.password,
        });

        const response = await this.send(loginUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-Requested-With': 'XMLHttpRequest',
            Accept: 'application/json',
          },
          body: body.toString(),
        });

        await this.storeCookies(response, this.baseUrl);

        if (!response.ok) {
          // Not the body: a login endpoint's error page can echo the request.
          await response.body?.cancel();
          throw new Error(`Login failed: HTTP ${response.status} ${response.statusText}`.trimEnd());
        }

        const result = (await response.json()) as Record<string, unknown>;

        // Mirth wraps the result, e.g.
        // { 'com.mirth.connect.model.LoginStatus': { status: 'SUCCESS', message: null } }
        const payload = unwrapSingleKey(result) as LoginStatusPayload;

        if (payload.status !== 'SUCCESS') {
          throw new Error(`Login failed: ${payload.status} - ${payload.message ?? 'Unknown error'}`);
        }

        this.authenticated = true;
      } finally {
        this.loginPromise = null;
      }
    })();

    return this.loginPromise;
  }

  /**
   * End the session and clear local auth state + cookies.
   */
  async logout(): Promise<void> {
    if (!this.authenticated) {
      return;
    }

    try {
      const logoutUrl = `${this.baseUrl}/users/_logout`;
      const cookieString = await this.cookieJar.getCookieString(logoutUrl);
      await this.send(logoutUrl, {
        method: 'POST',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          ...(cookieString ? { Cookie: cookieString } : {}),
        },
      });
    } finally {
      this.authenticated = false;
      await this.cookieJar.removeAllCookies();
    }
  }

  /**
   * GET /server/configuration -> canonical config.
   *
   * Requests JSON and validates the envelope and core resource collections
   * before this snapshot can be used to replace a tree or plan server writes.
   */
  async getServerConfiguration(): Promise<CanonicalConfig> {
    const response = await this.request('GET', '/server/configuration', {
      headers: { Accept: 'application/json' },
    });

    let json: unknown;
    try { json = await response.json(); }
    catch { throw new Error('invalid server configuration response: expected JSON'); }
    return withSortedSets(withDerivedChannelLinks(liveConfiguration(json)));
  }

  /**
   * PUT /server/configuration <- canonical config.
   *
   * Re-wraps the canonical config as `{ serverConfiguration: config }` and
   * forwards the optional `deploy` / `overwriteConfigMap` flags as query params.
   */
  async putServerConfiguration(config: CanonicalConfig, options: PutServerConfigurationOptions = {}): Promise<void> {
    const query: Record<string, unknown> = {};
    if (options.deploy !== undefined) {
      query.deploy = options.deploy;
    }
    if (options.overwriteConfigMap !== undefined) {
      query.overwriteConfigMap = options.overwriteConfigMap;
    }

    const wrapped = { [SERVER_CONFIG_KEY]: config };

    await this.request('PUT', '/server/configuration', {
      query,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(wrapped),
    });
  }

  async getServerId(): Promise<string> {
    // JSON is refused (406); the ID comes as plain text. Mirth generates a UUID but reads it from
    // appdata/server.id, which admins can set to any name (seen on a 4.5.0 server).
    // It is only compared and printed, so accept one printable line and refuse control and
    // format characters (terminal escapes, newlines, bidi overrides).
    const response = await this.request('GET', '/server/id', { headers: { Accept: 'text/plain' } });
    const id = (await response.text()).trim();
    if (!/^[^\p{Cc}\p{Cf}]{1,255}$/u.test(id)) throw new Error('the server returned an invalid installation ID');
    return id;
  }

  async getServerConfigurationXml(): Promise<string> {
    const response = await this.request('GET', '/server/configuration', { headers: { Accept: 'application/xml' } });
    return response.text();
  }

  async putServerConfigurationXml(xml: string, options: PutServerConfigurationOptions = {}): Promise<void> {
    await this.request('PUT', '/server/configuration', {
      query: { deploy: options.deploy, overwriteConfigMap: options.overwriteConfigMap },
      headers: { 'Content-Type': 'application/xml', Accept: 'application/json' },
      body: xml,
    });
  }

  // --- per-resource ---------------------------------------------------------
  // Override is on: Mirth does not reject a stale revision anyway (verified on
  // 4.5.2), so conflict detection happens in the push planner instead.

  async getChannel(id: string): Promise<Record<string, unknown> | null> {
    return this.getResource(`/channels/${encodeURIComponent(id)}`);
  }

  async getCodeTemplate(id: string): Promise<Record<string, unknown> | null> {
    const template = await this.getResource(`/codeTemplates/${encodeURIComponent(id)}`);
    return template && withSortedContexts(template);
  }

  private async getResource(resourcePath: string): Promise<Record<string, unknown> | null> {
    const response = await this.request('GET', resourcePath, {
      headers: { Accept: 'application/json' },
    }).catch((err: Error & ApiError) => {
      if (err.status === 404) return null;
      throw err;
    });
    if (!response) return null;
    const text = await response.text();
    if (text.trim() === '') return null;
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    return parsed === null ? null : unwrapSingleKey(parsed) as Record<string, unknown> | null;
  }

  async close(): Promise<void> {
    await this.dispatcher.close();
  }

  async putChannel(channel: Record<string, unknown>): Promise<void> {
    await this.sendJson('PUT', `/channels/${encodeURIComponent(String(channel.id))}`, { channel }, { override: true });
  }

  async deleteChannel(id: string): Promise<void> {
    await this.request('DELETE', `/channels/${encodeURIComponent(id)}`);
  }

  async putCodeTemplate(template: Record<string, unknown>): Promise<void> {
    await this.sendJson('PUT', `/codeTemplates/${encodeURIComponent(String(template.id))}`, { codeTemplate: template }, { override: true });
  }

  async deleteCodeTemplate(id: string): Promise<void> {
    await this.request('DELETE', `/codeTemplates/${encodeURIComponent(id)}`);
  }

  async putCodeTemplateLibraries(libraries: Record<string, unknown>[]): Promise<void> {
    await this.sendJson('PUT', '/codeTemplateLibraries', { list: { codeTemplateLibrary: libraries } }, { override: true });
  }

  /** PUT /server/configurationMap: replaces the whole map. */
  async putConfigurationMap(map: unknown): Promise<void> {
    await this.sendJson('PUT', '/server/configurationMap', { map });
  }

  async putGlobalScripts(globalScripts: unknown): Promise<void> {
    await this.sendJson('PUT', '/server/globalScripts', { map: globalScripts });
  }

  async getDeployedChannelIds(): Promise<Set<string>> {
    return new Set((await this.getChannelStates()).keys());
  }

  async getChannelStates(): Promise<Map<string, string>> {
    const response = await this.request('GET', '/channels/statuses', { headers: { Accept: 'application/json' } });
    return channelStatesOf(await this.readJson(response, 'channel statuses'));
  }

  async getChannelStatistics(): Promise<ChannelStatistics[]> {
    const response = await this.request('GET', '/channels/statuses', { query: { includeUndeployed: true }, headers: { Accept: 'application/json' } });
    return channelStatisticsOf(await this.readJson(response, 'channel statuses'));
  }

  async getChannelSettings(): Promise<Map<string, ChannelSettings>> {
    const response = await this.request('GET', '/server/channelMetadata', { headers: { Accept: 'application/json' } });
    return channelSettingsOf(await this.readJson(response, 'channel metadata'));
  }

  async getChannelIdsAndNames(): Promise<Map<string, string>> {
    const response = await this.request('GET', '/channels/idsAndNames', { headers: { Accept: 'application/json' } });
    return idsAndNamesOf(await this.readJson(response, 'channel names'));
  }

  async deployChannel(id: string): Promise<void> {
    await this.request('POST', `/channels/${encodeURIComponent(id)}/_deploy`, { query: { returnErrors: true } });
  }

  async setChannelState(id: string, action: StateAction): Promise<void> {
    await this.request('POST', `/channels/${encodeURIComponent(id)}/_${action}`, { query: { returnErrors: true } });
  }

  async getServerLogs(fetchSize: number, lastLogId?: number): Promise<ServerLogItem[]> {
    const json = await this.extensionJson('/extensions/serverlog', { fetchSize, lastLogId }, 'Server Log', 'server log');
    return serverLogItemsOf(json);
  }

  async getConnectionLogs(fetchSize: number, opts: { lastLogId?: number; channelId?: string } = {}): Promise<ConnectionLogItem[]> {
    const where = opts.channelId ? `/${encodeURIComponent(opts.channelId)}` : '';
    const json = await this.extensionJson(`/extensions/dashboardstatus/connectionLogs${where}`, { fetchSize, lastLogId: opts.lastLogId }, 'Dashboard Connector Status Monitor', 'connection log');
    return connectionLogItemsOf(json);
  }

  async getEvents(filter: EventFilter): Promise<EventItem[]> {
    const { since } = filter;
    const response = await this.request('GET', '/events', {
      query: {
        limit: filter.limit,
        // On SQL Server and Oracle, Mirth 4.5.2 ignores a limit sent without an offset and returns every event.
        offset: 0,
        level: filter.levels,
        name: filter.name,
        outcome: filter.outcome,
      },
      headers: { Accept: 'application/json' },
    });
    const events = eventsOf(await this.readJson(response, 'events'));
    // Never send `since`: Mirth can misread a date (see `checkedCount`), and it
    // answers with the highest ids first, so these hold all it would pick by date
    // unless the server's clock was set back.
    return since ? events.filter(e => !(Date.parse(e.date) < since.getTime())) : events;
  }

  async countMessages(channelId: string, { status, since, maxMessageId }: { status?: 'ERROR'; since?: Date; maxMessageId?: number } = {}): Promise<number | null> {
    const response = await this.messageStore(channelId, '/count', { status, maxMessageId, startDate: since ? mirthDate(since) : undefined });
    return response ? countOf(await this.readJson(response, 'message count'), 'message count') : null;
  }

  async getStoredMessages(channelId: string, { status, offset, limit, maxMessageId }: StoredMessagesPage): Promise<StoredMessage[]> {
    const response = await this.messageStore(channelId, '', { status, maxMessageId, offset, limit, includeContent: false });
    return response ? storedMessagesOf(await this.readJson(response, 'messages')) : [];
  }

  /** Null for a channel never deployed, which has no message store. */
  private async messageStore(channelId: string, path: '' | '/count', query: Record<string, unknown>): Promise<Response | null> {
    return this.request('GET', `/channels/${encodeURIComponent(channelId)}/messages${path}`, { query, headers: { Accept: 'application/json' } }).catch((err: Error & ApiError) => {
      // 500 with a ChannelDoesNotExistException whose XML tag `readableBody`
      // strips, leaving its detail message (3.12, 4.5.2).
      if (err.status === 500 && /channel IDs do not exist|ChannelDoesNotExist/.test(String(err.body ?? ''))) return null;
      throw err;
    });
  }

  async getErroredMessages(channelId: string, limit: number, since?: Date, offset = 0, options: ErroredMessagesOptions = {}): Promise<ErroredMessage[]> {
    // Without includeContent the error text is left out too (verified on
    // 4.5.2), so content comes over the wire and erroredMessagesOf drops it.
    const response = await this.request('GET', `/channels/${encodeURIComponent(channelId)}/messages`, {
      query: { status: 'ERROR', limit, offset, includeContent: true, startDate: since ? mirthDate(since) : undefined },
      headers: { Accept: 'application/json' },
    });
    return erroredMessagesOf(await this.readJson(response, 'messages'), options);
  }

  private async extensionJson(path: string, query: Record<string, unknown>, extension: string, what: string): Promise<unknown> {
    const response = await this.request('GET', path, { query, headers: { Accept: 'application/json' } }).catch((err: Error & ApiError) => {
      if (err.status === 404) {
        throw new ReasonError(`${what}s are unavailable: the ${extension} extension is not installed or is disabled on this server; enable it in the Administrator's Extensions view`, 'log-unavailable');
      }
      throw err;
    });
    return this.readJson(response, what);
  }

  private async readJson(response: Response, what: string): Promise<unknown> {
    const text = await response.text();
    try { return text.trim() === '' ? null : JSON.parse(text) as unknown; }
    catch { throw new Error(`invalid ${what} response: expected JSON`); }
  }

  /** Send a JSON body; Mirth answers some updates with `{"boolean": false}` instead of an error status. */
  private async sendJson(method: HttpMethod, path: string, body: unknown, query?: Record<string, unknown>): Promise<void> {
    const response = await this.request(method, path, {
      query,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (/^\s*\{\s*"boolean"\s*:\s*false\s*\}\s*$/.test(text)) {
      throw new Error(`${method} ${path}: the server refused the update`);
    }
  }

  // --- internal transport ---------------------------------------------------

  /**
   * Make an authenticated request. Ensures login, attaches/stores cookies, and
   * on a 401 while authenticated resets auth, re-logs in once, and retries.
   * Throws an {@link ApiError}-shaped error on a non-2xx response.
   */
  private async request(method: HttpMethod, path: string, options: RequestOptions = {}, isRetry = false): Promise<Response> {
    if (!this.authenticated) {
      await this.login();
    }

    const url = this.buildUrl(path, options.query);

    const headers: Record<string, string> = {
      'X-Requested-With': 'XMLHttpRequest',
      ...options.headers,
    };

    const cookieString = await this.cookieJar.getCookieString(url);
    if (cookieString) {
      headers.Cookie = cookieString;
    }

    const response = await this.send(url, { method, headers, body: options.body });

    await this.storeCookies(response, url);

    // 401 while authenticated -> reset auth, re-login once, retry exactly once.
    if (response.status === 401 && this.authenticated && !isRetry) {
      this.authenticated = false;
      await this.login();
      return this.request(method, path, options, true);
    }

    if (!response.ok) {
      throw await this.toApiError(response);
    }

    return response;
  }

  /**
   * fetch through this client's pool, with network failures explained. Never
   * follows a redirect: fetch re-sends a 307/308 body, so a redirected login
   * would post the username and password to wherever the server points.
   */
  private async send(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        redirect: 'manual',
        // @ts-expect-error - dispatcher is a Node.js/undici specific option
        dispatcher: this.dispatcher,
      });
    } catch (err) {
      throw connectionError(url, err);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new ReasonError(`the server answered ${new URL(url).pathname} with a redirect (HTTP ${response.status}${redirectTarget(url, response)}); ` +
        'channelvault does not follow redirects, so credentials and session cookies are never sent elsewhere. Connect to the address it redirects to: check the connection\'s https setting, host and port',
        undefined, 'check https vs --no-https, --host and --port (or MIRTH_HOST/MIRTH_PORT), or the profile');
    }
    return response;
  }

  /** Build an absolute URL with an optional query string. */
  private buildUrl(path: string, query?: Record<string, unknown>): string {
    const url = `${this.baseUrl}${path}`;
    if (!query || Object.keys(query).length === 0) {
      return url;
    }

    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) {
        continue;
      }
      // Mirth reads a repeated parameter as a set (`level=WARNING&level=ERROR`).
      for (const v of Array.isArray(value) ? value : [value]) searchParams.append(key, String(v));
    }

    const qs = searchParams.toString();
    return qs ? `${url}?${qs}` : url;
  }

  /** Persist any `set-cookie` from a response into the jar. */
  private async storeCookies(response: Response, url: string): Promise<void> {
    // One entry per header: get('set-cookie') joins them with ", ", which also
    // appears inside a cookie's Expires date.
    for (const cookie of response.headers.getSetCookie()) {
      await this.cookieJar.setCookie(cookie, url);
    }
  }

  /** Build an ApiError-shaped Error from a non-2xx response. */
  private async toApiError(response: Response): Promise<Error & ApiError> {
    let body: unknown;
    try {
      body = await response.text();
    } catch {
      // ignore body read errors
    }

    // An error body can echo the payload sent, credentials included, in any
    // form (escaped, truncated, reformatted), so no redaction of it is
    // complete: it is left out unless asked for. When included it is whole and
    // unnormalized, so the caller's scrub of known values can still match.
    const text = typeof body === 'string' ? redactSecretsInText(readableBody(body)).trim() : '';
    const reason =
      text === '' ? '' : this.config.includeResponseBodies ? `: ${text}` : ' (server response withheld; it may echo credentials)';
    const message = `HTTP ${response.status}: ${response.statusText}${reason}`;
    const error = new Error(message) as Error & ApiError;
    error.status = response.status;
    error.statusText = response.statusText;
    error.message = message;
    error.body = text;
    return error;
  }
}

/** GET /channels/statuses: each top-level status's channel and state; connector statuses nest below and are ignored. */
export function channelStatesOf(json: unknown): Map<string, string> {
  const states = new Map<string, string>();
  for (const status of elementsOf(wrapped(json, 'list', 'channel statuses')?.dashboardStatus)) {
    const { channelId, state } = (status ?? {}) as { channelId?: unknown; state?: unknown };
    if (typeof channelId !== 'string' || channelId === '') throw new Error('invalid channel statuses response: a status has no channelId');
    states.set(channelId, typeof state === 'string' ? state : 'UNKNOWN');
  }
  return states;
}

/** `{ entry: [{ "<Status class>": "RECEIVED", "long": 5 }, ...] }` */
function statusCountsOf(map: unknown): StatusCounts {
  const counts = new Map<unknown, number | null>();
  for (const entry of elementsOf((map as { entry?: unknown } | null | undefined)?.entry)) {
    const e = (entry ?? {}) as Record<string, unknown>;
    counts.set(e['com.mirth.connect.donkey.model.message.Status'], num(e.long));
  }
  const of = (status: string) => counts.get(status) ?? null;
  return { received: of('RECEIVED'), filtered: of('FILTERED'), sent: of('SENT'), errored: of('ERROR') };
}

const statisticsOf = (status: Record<string, unknown>): StatisticsOf => ({
  state: typeof status.state === 'string' ? status.state : 'UNKNOWN',
  current: statusCountsOf(status.statistics),
  lifetime: statusCountsOf(status.lifetimeStatistics),
  queued: num(status.queued),
});

/** GET /channels/statuses?includeUndeployed=true, with each channel's connectors. */
export function channelStatisticsOf(json: unknown): ChannelStatistics[] {
  return elementsOf(wrapped(json, 'list', 'channel statuses')?.dashboardStatus).map((item) => {
    const status = (item ?? {}) as Record<string, unknown>;
    const { channelId, name } = status;
    if (typeof channelId !== 'string' || channelId === '') throw new Error('invalid channel statuses response: a status has no channelId');
    const children = elementsOf((status.childStatuses as { dashboardStatus?: unknown } | null | undefined)?.dashboardStatus) as (Record<string, unknown> | null)[];
    return {
      channelId,
      channelName: typeof name === 'string' ? name : channelId,
      ...statisticsOf(status),
      revisionDelta: num(status.deployedRevisionDelta),
      connectors: children.map((child) => ({
        metaDataId: num(child?.metaDataId),
        name: typeof child?.name === 'string' ? child.name : '',
        ...statisticsOf(child ?? {}),
      })),
    };
  });
}

/**
 * GET /server/channelMetadata: `{ map: { entry: [{ string: id, "<ChannelMetadata class>": {...} }] } }`.
 * An entry that can't be read is an error: reading it as "never pruned" would let a zero count pass as proof.
 */
export function channelSettingsOf(json: unknown): Map<string, ChannelSettings> {
  const settings = new Map<string, ChannelSettings>();
  for (const entry of elementsOf(wrapped(json, 'map', 'channel metadata')?.entry)) {
    const { string: id, 'com.mirth.connect.model.ChannelMetadata': metadata } = (entry ?? {}) as Record<string, unknown>;
    const { enabled, pruningSettings } = (metadata ?? {}) as { enabled?: unknown; pruningSettings?: { pruneMetaDataDays?: unknown } | null };
    const days = pruningSettings?.pruneMetaDataDays ?? null;
    if (typeof id !== 'string' || typeof enabled !== 'boolean' || (days !== null && num(days) === null)) {
      throw new Error('invalid channel metadata response: an entry has no id, enabled flag or readable pruning setting');
    }
    settings.set(id, { enabled, pruneMetaDataDays: num(days) });
  }
  return settings;
}

/** GET /channels/idsAndNames: `{ map: { entry: [{ string: [id, name] }] } }`. */
export function idsAndNamesOf(json: unknown): Map<string, string> {
  const names = new Map<string, string>();
  for (const entry of elementsOf(wrapped(json, 'map', 'channel names')?.entry)) {
    const pair = (entry as { string?: unknown } | null)?.string;
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(v => typeof v === 'string')) {
      throw new Error('invalid channel names response: an entry is not an id and a name');
    }
    names.set(pair[0] as string, pair[1] as string);
  }
  return names;
}

const XML_ENTITIES: Readonly<Record<string, string>> ={ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * An error body as the text a person reads: JSON as its decoded values, XML as
 * its decoded text. Anything that redacts by value (the CLI knows the secrets
 * sent) then sees a secret as it was sent, not escaped as `\"` or `&amp;`.
 * Credential fields are replaced while their names are still known.
 */
export function readableBody(body: string): string {
  const trimmed = body.trim();
  // Any JSON value: a bare string can carry \u escapes too.
  if (/^[[{"]/.test(trimmed)) {
    try {
      return flattenJson(JSON.parse(trimmed) as unknown);
    } catch {
      // not JSON after all
    }
  }
  if (!trimmed.startsWith('<')) return trimmed;
  // Mirth's HTML error pages say only "Request failed.", so they add nothing.
  if (/^<(!doctype|html)/i.test(trimmed)) return '';
  // A marker that survives removing the tags.
  const REDACTED = '\u0000redacted\u0000';
  return trimmed
    .replace(/<([\w.:-]+)>[^<]*<\/\1>/g, (whole, key: string) => (isSecretKey(key) ? ` ${key}: ${REDACTED} ` : whole))
    .replace(/<[^>]*>/g, ' ')
    .split(REDACTED)
    .join('<redacted>')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi, (whole, e: string) =>
      e[0] === '#'
        ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
        : (XML_ENTITIES[e.toLowerCase()] ?? whole),
    );
}

function flattenJson(value: unknown, key = ''): string {
  if (typeof value === 'string') return key !== '' && isSecretKey(key) && value !== '' ? '<redacted>' : value;
  if (Array.isArray(value)) return value.map((v) => flattenJson(v, key)).join('; ');
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).map(([k, v]) => `${k}: ${flattenJson(v, k)}`).join(', ');
  }
  return String(value);
}

/**
 * Factory for the live Mirth transport client.
 */
export function createMirthClient(config: ClientConfig): MirthClientExt {
  return new MirthClientImpl(config);
}
