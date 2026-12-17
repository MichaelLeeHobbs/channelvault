/**
 * A minimal fake Mirth REST server (plain HTTP) for CLI tests: login, the
 * server configuration, and a record of every write it receives.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { CanonicalConfig, Json } from '../../src/types.js';
import { XmlConfigAdapter } from '../../src/xml/index.js';
import { librariesOf, templatesOf } from '../../src/push/index.js';

const xml = new XmlConfigAdapter();

/** A JSON-shaped config in the XML adapter's shape: Jackson's `@version` and `$` (element text) as `@_version` and `#text`. */
export function asXmlShape(value: Json): Json {
  if (Array.isArray(value)) return value.map(asXmlShape);
  if (value === null || typeof value !== 'object') return value;
  const key = (k: string): string => (k === '$' ? '#text' : k.startsWith('@') && !k.startsWith('@_') ? `@_${k.slice(1)}` : k);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [key(k), asXmlShape(v)]));
}

/** From-state to to-state for each action. Anything else changes nothing and still answers 204, as Mirth 4.5.2 does. */
const STATE_MOVES: Record<string, Record<string, string>> = {
  pause: { STARTED: 'PAUSED', PAUSED: 'PAUSED' },
  resume: { PAUSED: 'STARTED', STARTED: 'STARTED' },
  stop: { STARTED: 'STOPPED', PAUSED: 'STOPPED', STOPPED: 'STOPPED' },
  start: { STOPPED: 'STARTED', STARTED: 'STARTED' },
};

function channelsIn(config: CanonicalConfig): Obj[] {
  const raw = (config['channels'] as Obj | undefined)?.['channel'];
  return (Array.isArray(raw) ? raw : raw ? [raw] : []) as Obj[];
}

export interface FakeRequest { method: string; path: string; body: string; query: Record<string, string>; /** Every value of a repeated parameter, which `query` collapses to the last. */ queryAll: Record<string, string[]> }
/** `body` is sent as JSON; `raw` is sent as-is (plain text, XML). */
export interface FakeResponse { status: number; body?: unknown; raw?: string }
type Obj = Record<string, Json>;

/** A message as Mirth's JSON holds it. One without a `receivedDate` was received just now. */
export interface FakeMessage { messageId: number; receivedDate?: { time: number; timezone: string }; connectorMessages?: unknown }

/**
 * Answers the message reads and counts of one channel as Mirth 4.5.2 does: by
 * id, highest first, whatever the received dates say. `readDateAs` replaces the
 * date in a request, for a server that misreads it.
 */
export function messageStore(channelId: string, messages: FakeMessage[], readDateAs: (sent: number, request: FakeRequest) => number = sent => sent): (request: FakeRequest) => FakeResponse | undefined {
  const all = messages.map(m => ({ ...m, receivedDate: m.receivedDate ?? { time: Date.now(), timezone: 'UTC' } })).sort((a, b) => b.messageId - a.messageId);
  return (r) => {
    const path = `/api/channels/${channelId}/messages`;
    if (r.path !== path && r.path !== `${path}/count`) return undefined;
    const { startDate, maxMessageId = Infinity, offset = 0, limit = 20 } = r.query;
    const from = startDate === undefined ? -Infinity : readDateAs(Date.parse(startDate), r);
    const found = all.filter(m => m.receivedDate.time >= from && m.messageId <= Number(maxMessageId));
    if (r.path !== path) return { status: 200, body: { long: found.length } };
    const page = found.slice(Number(offset), Number(offset) + Number(limit));
    return { status: 200, body: { list: page.length === 0 ? null : { message: page.length === 1 ? page[0] : page } } };
  };
}

export interface FakeMirth {
  port: number;
  /** Current server configuration (what GET returns). */
  config: CanonicalConfig;
  /** Method and path of every non-GET request after login. */
  writes: FakeRequest[];
  requests: FakeRequest[];
  deployed: Set<string>;
  /** Runtime state of deployed channels; a deployed channel missing here is STARTED. */
  states: Map<string, string>;
  /** What GET /server/id returns: fixed per installation, untouched by a configuration restore. */
  serverId: string;
  onRequest?: (request: FakeRequest) => FakeResponse | void | Promise<FakeResponse | void>;
  close(): Promise<void>;
}

export async function startFakeMirth(config: CanonicalConfig): Promise<FakeMirth> {
  const state: FakeMirth = { port: 0, config: structuredClone(config), writes: [], requests: [], deployed: new Set(), states: new Map(), serverId: randomUUID(), close: async () => undefined };
  const standaloneTemplates = new Map<string, Obj>();
  const rememberTemplates = () => {
    for (const t of librariesOf(state.config).flatMap(templatesOf)) standaloneTemplates.set(String(t.id), t);
  };
  rememberTemplates();
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => { void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      const request = { method: req.method ?? '', path: url.pathname, body, query: Object.fromEntries(url.searchParams), queryAll: Object.fromEntries([...new Set(url.searchParams.keys())].map(k => [k, url.searchParams.getAll(k)])) };
      state.requests.push(request);
      if (url.pathname === '/api/users/_login') {
        res.setHeader('Set-Cookie', 'JSESSIONID=fake; Path=/');
        return json(200, { 'com.mirth.connect.model.LoginStatus': { status: 'SUCCESS', message: null } });
      }
      if (url.pathname === '/api/users/_logout') return json(200, {});
      if (req.method !== 'GET') state.writes.push(request);
      const intercepted = await state.onRequest?.(request);
      if (intercepted?.raw !== undefined) {
        res.writeHead(intercepted.status, { 'Content-Type': 'text/plain' });
        return res.end(intercepted.raw);
      }
      if (intercepted) return json(intercepted.status, intercepted.body ?? {});
      // XML when asked for it, as Mirth does (the backup/restore form).
      const wantsXml = (req.headers.accept ?? '').includes('application/xml');
      const sendsXml = (req.headers['content-type'] ?? '').includes('application/xml');
      if (req.method === 'GET' && url.pathname === '/api/server/id') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(state.serverId);
      }
      if (req.method === 'GET' && url.pathname === '/api/server/configuration') {
        rememberTemplates();
        if (wantsXml) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          return res.end(xml.build(asXmlShape(state.config) as CanonicalConfig));
        }
        return json(200, { serverConfiguration: state.config });
      }
      if (req.method === 'PUT' && url.pathname === '/api/server/configuration') {
        const incoming = sendsXml ? xml.parse(body) : (JSON.parse(body) as { serverConfiguration: CanonicalConfig }).serverConfiguration;
        if (url.searchParams.get('overwriteConfigMap') !== 'true') {
          if ('configurationMap' in state.config) incoming.configurationMap = state.config.configurationMap!;
          else delete incoming.configurationMap;
        }
        state.config = incoming;
        return json(200, {});
      }
      if (req.method === 'PUT' && url.pathname === '/api/server/configurationMap') {
        state.config['configurationMap'] = (JSON.parse(body) as { map: Json }).map;
        return json(200, {});
      }
      if (req.method === 'PUT' && url.pathname === '/api/server/globalScripts') {
        state.config['globalScripts'] = (JSON.parse(body) as { map: Json }).map;
        return json(200, { boolean: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/channels/statuses') {
        const statuses = [...state.deployed].map(channelId => ({ channelId, name: channelsIn(state.config).find(c => c['id'] === channelId)?.['name'] ?? channelId, state: state.states.get(channelId) ?? 'STARTED' }));
        // Mirth sends a lone element as an object, and no elements as an empty string.
        return json(200, { list: statuses.length === 0 ? '' : { dashboardStatus: statuses.length === 1 ? statuses[0] : statuses } });
      }
      if (req.method === 'GET' && url.pathname === '/api/channels/idsAndNames') {
        const entries = channelsIn(state.config).map(c => ({ string: [c['id'], c['name']] }));
        return json(200, { map: entries.length === 0 ? '' : { entry: entries.length === 1 ? entries[0] : entries } });
      }
      const stateMatch = /^\/api\/channels\/([^/]+)\/_(pause|resume|stop|start)$/.exec(url.pathname);
      if (stateMatch && req.method === 'POST') {
        const id = decodeURIComponent(stateMatch[1]!);
        const next = state.deployed.has(id) ? STATE_MOVES[stateMatch[2]!]![state.states.get(id) ?? 'STARTED'] : undefined;
        if (next) state.states.set(id, next);
        res.writeHead(204);
        return res.end();
      }
      const templateMatch = /^\/api\/codeTemplates\/([^/]+)$/.exec(url.pathname);
      if (templateMatch) {
        rememberTemplates();
        const id = decodeURIComponent(templateMatch[1]!);
        if (req.method === 'GET') return json(200, { codeTemplate: standaloneTemplates.get(id) ?? null });
        if (req.method === 'PUT') {
          const t = (JSON.parse(body) as { codeTemplate: Obj }).codeTemplate;
          t.revision = Number(standaloneTemplates.get(id)?.revision ?? 0) + 1;
          standaloneTemplates.set(id, t);
          for (const lib of librariesOf(state.config)) {
            const members = templatesOf(lib);
            if (members.some(m => m.id === id)) lib.codeTemplates = { codeTemplate: members.map(m => m.id === id ? t : m) };
          }
          return json(200, { boolean: true });
        }
        if (req.method === 'DELETE') {
          standaloneTemplates.delete(id);
          for (const lib of librariesOf(state.config)) lib.codeTemplates = { codeTemplate: templatesOf(lib).filter(t => t.id !== id) };
          return json(200, {});
        }
      }
      if (req.method === 'PUT' && url.pathname === '/api/codeTemplateLibraries') {
        rememberTemplates();
        const before = new Map(librariesOf(state.config).map(l => [String(l.id), l]));
        const libs = (JSON.parse(body) as { list: { codeTemplateLibrary: Obj[] } }).list.codeTemplateLibrary;
        for (const lib of libs) {
          lib.revision = Number(before.get(String(lib.id))?.revision ?? 0) + 1;
          lib.codeTemplates = { codeTemplate: templatesOf(lib).map(t => standaloneTemplates.get(String(t.id)) ?? t) };
        }
        state.config.codeTemplateLibraries = { codeTemplateLibrary: libs };
        return json(200, { boolean: true });
      }
      const match = /^\/api\/channels\/([^/]+)(\/_deploy)?$/.exec(url.pathname);
      if (match) {
        const id = decodeURIComponent(match[1]!);
        const container = state.config['channels'] as Obj;
        const raw = container?.['channel'];
        const channels = (Array.isArray(raw) ? raw : raw ? [raw] : []) as Obj[];
        const index = channels.findIndex(c => c['id'] === id);
        if (match[2] && req.method === 'POST') {
          if (index < 0) return json(404, { error: 'No such channel' });
          state.deployed.add(id);
          state.states.set(id, 'STARTED');
          return json(200, {});
        }
        if (req.method === 'GET') return json(200, { channel: channels[index] ?? null });
        if (req.method === 'PUT') {
          const channel = (JSON.parse(body) as { channel: Obj }).channel;
          channel['revision'] = Number(channels[index]?.['revision'] ?? 0) + 1;
          if (index < 0) channels.push(channel);
          else channels[index] = channel;
          state.config['channels'] = { channel: channels };
          return json(200, { boolean: true });
        }
        if (req.method === 'DELETE') {
          state.config['channels'] = { channel: channels.filter(c => c['id'] !== id) };
          state.deployed.delete(id);
          return json(200, {});
        }
      }
      return json(404, { error: `Unhandled fake endpoint: ${request.method} ${request.path}` });
    })().catch(error => {
      res.writeHead(500);
      res.end(String(error));
    }); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.port = (server.address() as AddressInfo).port;
  state.close = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  return state;
}
