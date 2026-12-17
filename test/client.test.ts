import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMirthClient } from '../src/client/index.js';
import type { ClientConfig } from '../src/types.js';

const CONFIG: ClientConfig = {
  host: 'mirth.example.com',
  port: 8443,
  username: 'admin',
  password: 's3cret',
  https: true,
};

/** With response bodies in error messages (the CLI's CHANNELVAULT_DEBUG). */
const DEBUG_CONFIG: ClientConfig = { ...CONFIG, includeResponseBodies: true };

const BASE = 'https://mirth.example.com:8443/api';

/** Build a JSON Response with a default set-cookie header. */
function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers({ 'content-type': 'application/json', ...(init.headers as Record<string, string>) });
  return new Response(JSON.stringify(body), { status: 200, ...init, headers });
}

const LOGIN_SUCCESS = {
  'com.mirth.connect.model.LoginStatus': { status: 'SUCCESS', message: null },
};

/** A successful login response carrying a session cookie. */
function loginResponse(): Response {
  return jsonResponse(LOGIN_SUCCESS, { headers: { 'set-cookie': 'JSESSIONID=abc123; Path=/' } });
}

type FetchCall = [string, RequestInit & { headers: Record<string, string> }];

let fetchMock: ReturnType<typeof vi.fn>;

/** Typed accessor for a recorded fetch call (avoids noUncheckedIndexedAccess noise). */
function call(i: number): FetchCall {
  const c = fetchMock.mock.calls[i];
  if (!c) throw new Error(`no fetch call at index ${i}`);
  return c as unknown as FetchCall;
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('createMirthClient', () => {
  it.each(['', '   ', '<html>\n<body>error</body>\n</html>', 'id\u001b[2J', 'x'.repeat(256), 'mirth‮prod'])('refuses an invalid installation ID %j', async id => {
    fetchMock.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(new Response(id));
    const client = createMirthClient(CONFIG);
    try { await expect(client.getServerId()).rejects.toThrow('invalid installation ID'); }
    finally { await client.close(); }
  });
  it.each([
    ['a generated UUID', '0b6c3f0e-2a8e-4f5d-9c1a-7e2b4d6f8a10'],
    ['a name an admin set in appdata/server.id', 'mirth-prod'],
    ['a name that is not ASCII', 'café prod'],
  ])('accepts %s as the installation ID', async (_label, id) => {
    fetchMock.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(new Response(id + '\n'));
    const client = createMirthClient(CONFIG);
    try { await expect(client.getServerId()).resolves.toBe(id); }
    finally { await client.close(); }
  });
  it('reads a standalone template with its revision', async () => {
    fetchMock.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(jsonResponse({ codeTemplate: { id: 't1', revision: 2, properties: { code: 'return;' } } }));
    const client = createMirthClient(CONFIG);
    try {
      expect(await client.getCodeTemplate('t1')).toEqual({ id: 't1', revision: 2, properties: { code: 'return;' } });
      expect(call(1)[0]).toBe(`${BASE}/codeTemplates/t1`);
    } finally { await client.close(); }
  });
  // Push's "changed on the server during the push" check compares this read with the sorted configuration read.
  it('reads a standalone template with its context types in name order', async () => {
    const contextSet = (contextType: string[]) => ({ delegate: { contextType } });
    fetchMock.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(jsonResponse({ codeTemplate: { id: 't1', contextSet: contextSet(['SOURCE_RECEIVER', 'GLOBAL_DEPLOY', 'CHANNEL_PREPROCESSOR']) } }));
    const client = createMirthClient(CONFIG);
    try {
      expect(await client.getCodeTemplate('t1')).toEqual({ id: 't1', contextSet: contextSet(['CHANNEL_PREPROCESSOR', 'GLOBAL_DEPLOY', 'SOURCE_RECEIVER']) });
    } finally { await client.close(); }
  });
  it.each([null, { codeTemplate: null }])('treats an absent template response %j as missing', async body => {
    fetchMock.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(jsonResponse(body));
    const client = createMirthClient(CONFIG);
    try { expect(await client.getCodeTemplate('missing')).toBeNull(); }
    finally { await client.close(); }
  });
  it('treats a resource 404 as missing and preserves other HTTP errors', async () => {
    fetchMock.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(jsonResponse({}, { status: 404 })).mockResolvedValueOnce(jsonResponse({}, { status: 503 }));
    const client = createMirthClient(CONFIG);
    try {
      expect(await client.getCodeTemplate('missing')).toBeNull();
      await expect(client.getChannel('c1')).rejects.toMatchObject({ status: 503 });
    } finally { await client.close(); }
  });
  it('constructs with disableTlsCheck without throwing', () => {
    expect(() => createMirthClient({ ...CONFIG, disableTlsCheck: true })).not.toThrow();
  });

  describe('login()', () => {
    it('posts form-encoded creds to /api/users/_login and parses wrapped LoginStatus', async () => {
      fetchMock.mockResolvedValueOnce(loginResponse());

      const client = createMirthClient(CONFIG);
      expect(client.isAuthenticated()).toBe(false);

      await client.login();

      expect(client.isAuthenticated()).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const [url, init] = call(0);
      expect(url).toBe(`${BASE}/users/_login`);
      expect(init.method).toBe('POST');
      expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
      expect(init.headers['X-Requested-With']).toBe('XMLHttpRequest');
      expect(init.headers.Accept).toBe('application/json');

      // body is a URLSearchParams string with username + password
      const params = new URLSearchParams(init.body as string);
      expect(params.get('username')).toBe('admin');
      expect(params.get('password')).toBe('s3cret');
    });

    it('throws when status is not SUCCESS', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ 'com.mirth.connect.model.LoginStatus': { status: 'FAIL', message: 'bad creds' } }),
      );

      const client = createMirthClient(CONFIG);
      await expect(client.login()).rejects.toThrow(/bad creds/);
      expect(client.isAuthenticated()).toBe(false);
    });

    it('does not put the response body in a login failure', async () => {
      fetchMock.mockResolvedValueOnce(new Response('<echo>username=admin&password=s3cret</echo>', { status: 500, statusText: 'Server Error' }));

      const client = createMirthClient(CONFIG);
      const error = await client.login().then(() => undefined, (err: unknown) => err as Error);
      expect(error?.message).toBe('Login failed: HTTP 500 Server Error');
    });

    it('keeps every cookie when the server sets several', async () => {
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', 'JSESSIONID=abc123; Path=/; Expires=Wed, 21 Oct 2099 07:28:00 GMT');
      headers.append('set-cookie', 'ROUTEID=node2; Path=/');
      fetchMock
        .mockResolvedValueOnce(new Response(JSON.stringify(LOGIN_SUCCESS), { headers }))
        .mockResolvedValueOnce(jsonResponse({ serverConfiguration: { '@version': '4.4.0', channels: null } }));

      await createMirthClient(CONFIG).getServerConfiguration();
      expect(call(1)[1].headers.Cookie).toBe('JSESSIONID=abc123; ROUTEID=node2');
    });

    it('shares a single in-flight login promise (singleflight)', async () => {
      fetchMock.mockResolvedValueOnce(loginResponse());

      const client = createMirthClient(CONFIG);
      await Promise.all([client.login(), client.login()]);

      // both awaits resolved off a single network login
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getServerConfiguration()', () => {
    it.each([
      null, [], {}, { error: 'unavailable' }, { serverConfiguration: {} },
      { other: { '@version': '4.5.2', channels: null } },
      { serverConfiguration: { '@version': '4.5.2' } },
      { serverConfiguration: { '@version': 'invalid', channels: null } },
      { serverConfiguration: { '@version': '4.5.2', channels: [] } },
      { serverConfiguration: { '@version': '4.5.2', channels: { error: 'truncated' } } },
      { serverConfiguration: { '@version': '4.5.2', channels: { channel: [{}] } } },
      { serverConfiguration: { '@version': '4.5.2', channels: { channel: { id: 'c1', name: 'Alpha', revision: -1 } } } },
      { serverConfiguration: { '@version': '4.5.2', channels: null, codeTemplateLibraries: { codeTemplateLibrary: [null] } } },
      { serverConfiguration: { '@version': '4.5.2', channels: null, codeTemplateLibraries: { codeTemplateLibrary: { id: 'L1', name: 'Helpers', codeTemplates: 'bad' } } } },
    ])('refuses malformed snapshot %j', async payload => {
      fetchMock.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(jsonResponse(payload));
      const client = createMirthClient(CONFIG);
      try { await expect(client.getServerConfiguration()).rejects.toThrow('invalid server configuration response'); }
      finally { await client.close(); }
    });

    it.each([null, '', {}, { channel: [] }, { channel: { id: 'c1', name: 'Alpha', revision: 1 } }])('preserves valid empty/single/list collections and plugin data (%j)', async channels => {
      const config = { '@version': '4.5.2', channels, customPlugin: { nested: { enabled: true } } };
      fetchMock.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(jsonResponse({ serverConfiguration: config }));
      const client = createMirthClient(CONFIG);
      try { expect(await client.getServerConfiguration()).toEqual(config); }
      finally { await client.close(); }
    });

    it('refuses a non-JSON success response without echoing its body', async () => {
      fetchMock.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(new Response('<html>credential-fixture</html>'));
      const client = createMirthClient(CONFIG);
      try { await expect(client.getServerConfiguration()).rejects.toThrow('invalid server configuration response: expected JSON'); }
      finally { await client.close(); }
    });

    it('auto-logs in then GETs /api/server/configuration and unwraps the wrapper', async () => {
      const inner = { date: '123', channels: { channel: [] }, '@version': '4.4.0' };
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(jsonResponse({ serverConfiguration: inner }));

      const client = createMirthClient(CONFIG);
      const cfg = await client.getServerConfiguration();

      expect(cfg).toEqual(inner);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      const [loginUrl] = call(0);
      expect(loginUrl).toBe(`${BASE}/users/_login`);

      const [getUrl, getInit] = call(1);
      expect(getUrl).toBe(`${BASE}/server/configuration`);
      expect(getInit.method).toBe('GET');
      expect(getInit.headers.Accept).toBe('application/json');
      // session cookie attached from login
      expect(getInit.headers.Cookie).toContain('JSESSIONID=abc123');
    });

    it('refuses arbitrary objects without the configuration wrapper', async () => {
      const multi = { a: '1', b: '2' };
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(jsonResponse(multi));

      const client = createMirthClient(CONFIG);
      await expect(client.getServerConfiguration()).rejects.toThrow('expected the serverConfiguration wrapper');
    });
  });

  describe('putServerConfiguration()', () => {
    it('PUTs wrapped body to /api/server/configuration?deploy=true', async () => {
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      const cfg = { channels: { channel: [] }, '@version': '4.4.0' };
      const client = createMirthClient(CONFIG);
      await client.putServerConfiguration(cfg, { deploy: true });

      const [putUrl, putInit] = call(1);
      expect(putUrl).toBe(`${BASE}/server/configuration?deploy=true`);
      expect(putInit.method).toBe('PUT');
      expect(putInit.headers['Content-Type']).toBe('application/json');

      const sentBody = JSON.parse(putInit.body as string);
      expect(sentBody).toEqual({ serverConfiguration: cfg });
    });

    it('passes both deploy and overwriteConfigMap query params', async () => {
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      const client = createMirthClient(CONFIG);
      await client.putServerConfiguration({ x: '1' }, { deploy: false, overwriteConfigMap: true });

      const [putUrl] = call(1);
      const parsed = new URL(putUrl);
      expect(parsed.searchParams.get('deploy')).toBe('false');
      expect(parsed.searchParams.get('overwriteConfigMap')).toBe('true');
    });

    it('throws an ApiError-shaped error on non-2xx', async () => {
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(new Response('boom', { status: 500, statusText: 'Server Error' }));

      const client = createMirthClient(CONFIG);
      await expect(client.putServerConfiguration({ x: '1' })).rejects.toMatchObject({
        status: 500,
        statusText: 'Server Error',
        body: 'boom',
      });
    });

    it('withholds the response body by default, since it can echo credentials', async () => {
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(new Response('rejected value s3cret for DICOM', { status: 400, statusText: 'Bad Request' }));

      const error = await createMirthClient(CONFIG).deployChannel('c1').then(() => undefined, (err: unknown) => err as Error);
      expect(error?.message).toBe('HTTP 400: Bad Request (server response withheld; it may echo credentials)');
    });

    it('includes a plain-text reason whole and unnormalized when asked, but not an HTML error page', async () => {
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(new Response('Script compile error\n at line 3', { status: 500, statusText: 'Server Error' }))
        .mockResolvedValueOnce(new Response('<html><body>Request failed.</body></html>', { status: 500, statusText: 'Server Error' }));

      const client = createMirthClient(DEBUG_CONFIG);
      await expect(client.deployChannel('c1')).rejects.toThrow('HTTP 500: Server Error: Script compile error\n at line 3');
      await expect(client.deployChannel('c1')).rejects.toThrow(/^HTTP 500: Server Error$/);
    });

    it.each([
      ['JSON', '{"error":"invalid","passcode":"fixture-924","host":"pacs"}', 'error: invalid, passcode: <redacted>, host: pacs'],
      ['XML', '<error><keyStorePW>fixture-924</keyStorePW><host>pacs</host></error>', 'keyStorePW: <redacted>'],
    ])('redacts a credential field echoed in a %s error body', async (_format, body, expected) => {
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(new Response(body, { status: 400, statusText: 'Bad Request' }));

      const error = await createMirthClient(DEBUG_CONFIG).deployChannel('c1').then(() => undefined, (err: unknown) => err as Error);
      expect(error?.message).toContain(expected);
      expect(error?.message).toContain('pacs');
      expect(JSON.stringify(error)).not.toContain('fixture-924');
    });

    it('redacts a secret the error body echoes', async () => {
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(new Response('invalid url jdbc:x://db;user=svc;password=hunter22x;ssl=true', { status: 500, statusText: 'Server Error' }));

      const error = await createMirthClient(DEBUG_CONFIG).deployChannel('c1').then(() => undefined, (err: unknown) => err as Error & { body?: unknown });
      expect(error?.message).toContain('password=<redacted connection-string>;ssl=true');
      expect(JSON.stringify(error)).not.toContain('hunter22x');
    });
  });

  describe('401 re-auth', () => {
    it('triggers exactly one re-login + retry on a 401 after auth', async () => {
      const inner = { '@version': '4.4.0', channels: null };
      fetchMock
        .mockResolvedValueOnce(loginResponse()) // initial login
        .mockResolvedValueOnce(new Response(null, { status: 401 })) // GET -> 401
        .mockResolvedValueOnce(loginResponse()) // re-login
        .mockResolvedValueOnce(jsonResponse({ serverConfiguration: inner })); // retry GET

      const client = createMirthClient(CONFIG);
      const cfg = await client.getServerConfiguration();

      expect(cfg).toEqual(inner);
      // login, get(401), re-login, get(retry) = 4 calls
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(call(0)[0]).toBe(`${BASE}/users/_login`);
      expect(call(2)[0]).toBe(`${BASE}/users/_login`);
      expect(call(3)[0]).toBe(`${BASE}/server/configuration`);
      expect(client.isAuthenticated()).toBe(true);
    });
  });

  describe('logout()', () => {
    it('POSTs to /api/users/_logout and clears auth state', async () => {
      fetchMock
        .mockResolvedValueOnce(loginResponse())
        .mockResolvedValueOnce(new Response(null, { status: 200 }));

      const client = createMirthClient(CONFIG);
      await client.login();
      expect(client.isAuthenticated()).toBe(true);

      await client.logout();
      expect(client.isAuthenticated()).toBe(false);

      const [logoutUrl, logoutInit] = call(1);
      expect(logoutUrl).toBe(`${BASE}/users/_logout`);
      expect(logoutInit.method).toBe('POST');
    });

    it('is a no-op when not authenticated', async () => {
      const client = createMirthClient(CONFIG);
      await client.logout();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
