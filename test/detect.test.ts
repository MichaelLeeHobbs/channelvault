import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findEchoes, formatEchoes, scanSecrets, type SecretKind } from '../src/secrets/detect.js';
import { backupEnvFile, ENV_BACKUPS_KEPT, formatValue, parseEnv, readEnvFile, updateEnvFile } from '../src/secrets/envfile.js';
import { render, templatize } from '../src/secrets/index.js';
import { withSortedSets } from '../src/unordered.js';
import { XmlConfigAdapter } from '../src/xml/index.js';
import type { CanonicalConfig, Json } from '../src/types.js';

type Obj = Record<string, Json>;

/** One channel whose deploy script is `script`. */
const withScript = (script: string): CanonicalConfig => ({
  channels: { channel: [{ id: 'c1', name: 'Lab Feed', deployScript: script }] },
});
const scriptOf = (c: CanonicalConfig): string => (((c['channels'] as Obj)['channel'] as Obj[])[0]!['deployScript'] as string);

describe('scanSecrets', () => {
  // Each sample is built at runtime so no token-shaped literal sits in the repo.
  const aws = 'AKIA' + 'Q'.repeat(16);
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTYifQ', 'c2lnbmF0dXJlLXBhcnQ'].join('.');
  const github = 'ghp_' + 'a1'.repeat(15);
  const slack = 'xoxb-' + '1234567890-abcdef';
  const key = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEpAIBAAKCAQEA', '-----END RSA PRIVATE KEY-----'].join('\n');

  it.each<[SecretKind, string, string]>([
    ['url-credentials', 'var u = "sftp://svc:s3cretPw@files.example.org/in";', 's3cretPw'],
    ['connection-string', 'var c = "jdbc:sqlserver://db;user=svc;password=s3cretPw;encrypt=true";', 's3cretPw'],
    ['authorization-header', "headers.put('Authorization', 'Basic c3ZjOnMzY3JldFB3');", 'c3ZjOnMzY3JldFB3'],
    ['assignment', "var password = 's3cretPw';", 's3cretPw'],
    ['assignment', '{"apiKey": "k-12345678"}', 'k-12345678'],
    ['assignment', "var pass = 's3cretPw';", 's3cretPw'],
    ['assignment', "var dbPass = 's3cretPw';", 's3cretPw'],
    ['assignment', "var DB_PASS = 's3cretPw';", 's3cretPw'],
    ['assignment', "var password = 'correct horse 42';", 'correct horse 42'],
    ['setter-call', "conn.setPassword('s3cretPw');", 's3cretPw'],
    ['connection-string', 'var url = "jdbc:sqlserver://db;password = s3cret Pw;encrypt=true";', 's3cret Pw'],
    ['connection-string', '// jdbc:sqlserver://db;password=s3cretPw', 's3cretPw'],
    ['db-connection-call', "var db = DatabaseConnectionFactory.createDatabaseConnection(driver, url, 'svc', 's3cretPw');", 's3cretPw'],
    ['aws-access-key', `var k = '${aws}';`, aws],
    ['jwt', `var t = "${jwt}";`, jwt],
    ['github-token', `var g = '${github}';`, github],
    ['slack-token', `var s = '${slack}';`, slack],
    ['private-key', `var pem = \`${key}\`;`, key],
  ])('finds %s and extracts only the secret', (kind, script, secret) => {
    const found = scanSecrets(withScript(script), { mode: 'find' });
    expect(found.findings.map((f) => f.kind)).toContain(kind);
    expect(scriptOf(found.config)).toBe(script); // find mode changes nothing

    const extracted = scanSecrets(withScript(script), { mode: 'extract' });
    const out = scriptOf(extracted.config);
    expect(out).not.toContain(secret);
    expect(out).toMatch(/\{\{env:LAB_FEED__DEPLOYSCRIPT__[A-Z_]+\}\}/);
    expect(Object.values(extracted.envUpdates)).toContain(secret);
    // Filling the placeholder back in restores the original exactly.
    expect(scriptOf(render(extracted.config, extracted.envUpdates))).toBe(script);
  });

  it.each([
    ['a Mirth variable in a URL', 'var u = "sftp://svc:${sftpPassword}@files.example.org";'],
    ['a Mirth variable in a connection string', 'var c = "jdbc:x;password=${dbPassword}";'],
    ['a placeholder', "var password = '{{env:DB_PASSWORD}}';"],
    ['a password read from config', "var password = $cfg('db.password');"],
    ['an empty assignment', "var password = '';"],
    ['a word that merely contains token', "var tokenizer = 'whitespace';"],
    ['a word that merely ends in pass', "var bypass = 'always'; var compass = 'north';"],
    ['a comparison with pass', "if (pass == 'none') return;"],
    ['a word ending in Pass that is not a password', "var byPass = 'enabled'; var firstPass = 'true';"],
    ['prose assigned to a secret-named variable', "var secret = 'Not configured yet';"],
    ['a script that starts by assigning a call', "password = getPass(); pwd = $('x');"],
    ['compact script code that assigns a call', "var pwd;pwd=$('db.password');"],
    ['a password taken from a variable', 'var password = getPassword(); conn.setPassword(password);'],
  ])('ignores %s', (_label, script) => {
    expect(scanSecrets(withScript(script), { mode: 'find' }).findings).toEqual([]);
  });

  // In a config field (not a script) the whole value is the connection string.
  it.each([
    ['jdbc:sqlserver://localhost;password=fixture-925;encrypt=true', 'fixture-925'],
    ['jdbc:sqlserver://localhost;password =fixture-925;encrypt=true', 'fixture-925'],
    ['jdbc:sqlserver://localhost;password= fixture-925;encrypt=true', 'fixture-925'],
    ['jdbc:sqlserver://localhost;password = fixture-925;encrypt=true', 'fixture-925'],
    ['jdbc:sqlserver://localhost;password=fixture(s3cret);encrypt=true', 'fixture(s3cret)'],
    ['jdbc:sqlserver://db;password=fixture()s3cret;encrypt=true', 'fixture()s3cret'],
    ['jdbc:sqlserver://db;password=fixture-s3cret(;encrypt=true', 'fixture-s3cret('],
    ['Password=s3cretPw;Server=db.internal;User Id=svc', 's3cretPw'],
    ['Server=db.internal; Password=s3cretPw; User Id=svc', 's3cretPw'],
  ])('finds the password in a connection-string field: %s', (url, secret) => {
    const cfg: CanonicalConfig = { channels: { channel: [{ id: 'c1', name: 'Lab Feed', sourceConnector: { properties: { url } } }] } };
    const extracted = scanSecrets(cfg, { mode: 'extract' });
    expect(extracted.findings.map((f) => f.kind)).toEqual(['connection-string']);
    expect(Object.values(extracted.envUpdates)).toEqual([secret]);
    expect(render(extracted.config, extracted.envUpdates)).toEqual(cfg);
  });

  it('honours the allow list by location, kind and context', () => {
    const script = "var password = 'not-a-secret-in-tests';";
    const { findings } = scanSecrets(withScript(script), { mode: 'find' });
    expect(findings).toHaveLength(1);
    const allow = [{ location: findings[0]!.location, kind: findings[0]!.kind, context: findings[0]!.context }];
    expect(scanSecrets(withScript(script), { mode: 'find', allow }).findings).toEqual([]);
  });

  it('reports where a finding is, never its value', () => {
    const { findings } = scanSecrets(withScript("var password = 's3cretPw';"), { mode: 'find' });
    expect(findings[0]).toMatchObject({ location: 'channels/channel[c1]/deployScript', kind: 'assignment', where: 'Lab Feed › deployScript' });
    expect(JSON.stringify(findings)).not.toContain('s3cretPw');
  });

  it('redacts for display', () => {
    const { config } = scanSecrets(withScript("var password = 's3cretPw';"), { mode: 'redact' });
    expect(scriptOf(config)).toBe("var password = '<redacted assignment>';");
  });

  it('does not reuse an env name that already holds a different value', () => {
    const { envUpdates, config } = scanSecrets(withScript("var password = 'newpw1';  var pwd = 'otherpw';"), {
      mode: 'extract',
      env: { LAB_FEED__DEPLOYSCRIPT__PASSWORD: 'existing' },
    });
    expect(Object.keys(envUpdates).sort()).toEqual(['LAB_FEED__DEPLOYSCRIPT__PASSWORD_2', 'LAB_FEED__DEPLOYSCRIPT__PASSWORD_3']);
    expect(scriptOf(render(config, { ...envUpdates }))).toBe("var password = 'newpw1';  var pwd = 'otherpw';");
  });

  it.each([
    "var dbPassword = 'Hunter22!';",
    "var db_password = 'Hunter22!';",
    "var DB_PASSWORD = 'Hunter22!';",
    "var authToken = 'Hunter22!';",
    "var sftpPwd = 'Hunter22!';",
  ])('finds a compound name: %s', (script) => {
    expect(scanSecrets(withScript(script), { mode: 'find' }).findings.map((f) => f.kind)).toEqual(['assignment']);
  });

  it.each([
    ['a comparison', "if (password == 'abcd1234') {}"],
    ['prose after Basic', '// Basic authentication required by the endpoint'],
    ['an Azure JDBC URL with user@server', 'var u = "jdbc:sqlserver://srv.database.windows.net:1433;database=db;user=svc@srv;password=${pw}";'],
  ])('does not flag %s', (_label, script) => {
    expect(scanSecrets(withScript(script), { mode: 'find' }).findings).toEqual([]);
  });

  it('finds the password in createDatabaseConnection even when earlier arguments are calls', () => {
    const script = "var db = DatabaseConnectionFactory.createDatabaseConnection($('drv'), $cfg('db.url'), 'svc', 'Hunter22!');";
    const { findings, config, envUpdates } = scanSecrets(withScript(script), { mode: 'extract' });
    expect(findings.map((f) => f.kind)).toEqual(['db-connection-call']);
    expect(scriptOf(config)).toContain("'svc', '{{env:LAB_FEED__DEPLOYSCRIPT__DB_PASSWORD}}')");
    expect(scriptOf(render(config, envUpdates))).toBe(script);
  });

  it('reports one secret once when rules overlap', () => {
    const github = 'ghp_' + 'b2'.repeat(15);
    const { findings } = scanSecrets(withScript(`var token = '${github}';`), { mode: 'find' });
    expect(findings.map((f) => f.kind)).toEqual(['github-token']);
  });

  it('stops honouring an allow entry when the text at that location changes', () => {
    const before = scanSecrets(withScript("var password = 'placeholder-text';"), { mode: 'find' }).findings[0]!;
    const allow = [{ location: before.location, kind: before.kind, context: before.context }];
    // A different script now at the same location (e.g. steps reordered).
    const after = scanSecrets(withScript("var x = 1;\nvar password = 'RealSecret9';"), { mode: 'find', allow });
    expect(after.findings.map((f) => f.kind)).toEqual(['assignment']);
  });

  it('does not write a value the environment already holds', () => {
    const { envUpdates, config } = scanSecrets(withScript("var password = 'Hunter22!';"), {
      mode: 'extract',
      env: { LAB_FEED__DEPLOYSCRIPT__PASSWORD: 'Hunter22!' }, // e.g. supplied by CI
    });
    expect(envUpdates).toEqual({});
    expect(scriptOf(config)).toBe("var password = '{{env:LAB_FEED__DEPLOYSCRIPT__PASSWORD}}';");
  });
});

describe('re-pull of a script holding extracted secrets', () => {
  const tree = withScript("var a = 1;\nvar password = '{{env:P}}';");
  const env = { P: 'OldSecret1' };

  it('takes a rotated value under the same name', () => {
    const { config, envUpdates } = templatize(withScript("var a = 1;\nvar password = 'NewSecret2';"), tree, env);
    expect(scriptOf(config)).toBe("var a = 1;\nvar password = '{{env:P}}';");
    expect(envUpdates).toEqual({ P: 'NewSecret2' });
  });

  it('keeps the placeholder when other lines changed on the server', () => {
    const server = withScript("var a = 2; // edited\nvar password = 'OldSecret1';");
    const { config, envUpdates } = templatize(server, tree, env);
    expect(scriptOf(config)).toBe("var a = 2; // edited\nvar password = '{{env:P}}';");
    expect(envUpdates).toEqual({});
    expect(scriptOf(render(config, env))).toBe(scriptOf(server));
  });
});

describe('backupEnvFile', () => {
  let dir: string;
  const bdir = () => path.join(dir, '.secrets');
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'channelvault-backup-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('keeps a copy only when an existing value is about to change', async () => {
    const file = path.join(dir, '.env');
    await writeFile(file, 'A=1\n');
    expect(await backupEnvFile(file, { B: 'new' }, bdir())).toBeNull(); // adding loses nothing
    expect(await backupEnvFile(file, { A: '1' }, bdir())).toBeNull(); // unchanged
    const backup = await backupEnvFile(file, { A: '2' }, bdir());
    expect(backup).toMatch(/[\\/]\.secrets[\\/]\.env-\d{8}T\d{6}\.\d{3}Z(-\d{2})?$/);
    expect(await readFile(backup!, 'utf8')).toBe('A=1\n');
  });

  it(`keeps only the newest ${ENV_BACKUPS_KEPT}`, async () => {
    const file = path.join(dir, '.env');
    await writeFile(file, 'A=0\n');
    for (let i = 1; i <= ENV_BACKUPS_KEPT + 2; i += 1) {
      await backupEnvFile(file, { A: String(i) }, bdir());
      await writeFile(file, `A=${i}\n`);
    }
    const kept = (await readdir(path.join(dir, '.secrets'))).sort();
    expect(kept).toHaveLength(ENV_BACKUPS_KEPT);
    // The oldest two (A=0, A=1) were removed and the newest (A=6) kept.
    const contents = await Promise.all(kept.map((f) => readFile(path.join(dir, '.secrets', f), 'utf8')));
    expect(contents).toEqual(['A=2\n', 'A=3\n', 'A=4\n', 'A=5\n', 'A=6\n']);
  });

  it('does nothing without an env file', async () => {
    expect(await backupEnvFile(path.join(dir, '.env'), { A: '1' }, bdir())).toBeNull();
    expect(existsSync(path.join(dir, '.secrets'))).toBe(false);
  });
});

describe('CLI: explode with secrets inside values', () => {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const fixture = path.join(repo, 'test', 'fixtures', 'serverConfiguration.sample.xml');
  let dir: string;
  let backupXml: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'channelvault-detect-cli-'));
    // The fixture plus one channel script with a hard-coded password.
    const adapter = new XmlConfigAdapter();
    const cfg = adapter.parse(await readFile(fixture, 'utf8'));
    const ch = ((cfg['channels'] as Obj)['channel'] as Obj[])[0]!;
    ch['deployScript'] = "var conn = DatabaseConnectionFactory.createDatabaseConnection(driver, url, 'svc', 'Hunter22!');\nvar password = 'Hunter22!';";
    backupXml = path.join(dir, 'backup.xml');
    await writeFile(backupXml, adapter.build(cfg));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', path.join(repo, 'src', 'cli.ts'), ...args], { cwd: repo, encoding: 'utf8' });

  it('refuses and writes nothing', () => {
    const tree = path.join(dir, 'tree');
    const r = cli('explode', backupXml, tree);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/found 2 possible secret\(s\).*nothing was written/);
    expect(r.stderr).toContain('assignment');
    expect(r.stderr).toContain('db-connection-call');
    expect(r.stderr).not.toContain('Hunter22!');
    expect(existsSync(tree)).toBe(false);
  });

  it('extracts with --extract-secrets and round-trips on implode', async () => {
    const tree = path.join(dir, 'tree');
    const r = cli('explode', backupXml, tree, '--extract-secrets');
    expect(r.status, r.stderr).toBe(0);
    const deploy = await readFile(path.join(tree, 'channels', 'ADT-Inbound-Router', 'scripts', 'deploy.js'), 'utf8');
    expect(deploy).not.toContain('Hunter22!');
    expect(deploy).toContain("var password = '{{env:ADT_INBOUND_ROUTER__DEPLOYSCRIPT__PASSWORD}}';");

    const out = path.join(dir, 'out.xml');
    expect(cli('implode', tree, out).status).toBe(0);
    const adapter = new XmlConfigAdapter();
    expect(adapter.parse(await readFile(out, 'utf8'))).toEqual(withSortedSets(adapter.parse(await readFile(backupXml, 'utf8'))));
  });

  it('accepts a false positive listed in channelvault.allow.json', async () => {
    const tree = path.join(dir, 'tree');
    const refused = cli('explode', backupXml, tree);
    const ignore = [...refused.stderr.matchAll(/^ {2}(\S+) +.+\n +at (\S+) {2}context (\w+)$/gm)].map((m) => ({
      kind: m[1],
      location: m[2],
      context: m[3],
      note: 'test',
    }));
    expect(ignore.map((i) => i.kind).sort()).toEqual(['assignment', 'db-connection-call']);
    await mkdir(tree, { recursive: true });
    await writeFile(path.join(tree, 'channelvault.allow.json'), JSON.stringify({ ignore }));
    const r = cli('explode', backupXml, tree);
    expect(r.status, r.stderr).toBe(0);
  });
});

describe('env values dotenv cannot carry', () => {
  it('stores a CRLF value with quotes base64-encoded and reads it back exactly', async () => {
    const value = '{\r\n  "alerts": ["a", "b"]\r\n}';
    const formatted = formatValue(value);
    expect(formatted).toMatch(/^cv-base64:/);
    expect(parseEnv(`K=${formatted}`)['K']).toBe(value);
    const dir = await mkdtemp(path.join(tmpdir(), 'channelvault-b64-'));
    try {
      const file = path.join(dir, '.env');
      await updateEnvFile(file, { K: value, PLAIN: 'abc' });
      expect(await readEnvFile(file)).toEqual({ K: value, PLAIN: 'abc' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps plain values readable', () => {
    expect(formatValue('abc123')).toBe('abc123');
    expect(formatValue('has space')).toBe("'has space'");
  });
});

describe('CLI safety', () => {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const fixture = path.join(repo, 'test', 'fixtures', 'serverConfiguration.sample.xml');
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', path.join(repo, 'src', 'cli.ts'), ...args], { cwd: repo, encoding: 'utf8' });

  it('leaves the tree untouched when the env file cannot be written', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'channelvault-order-'));
    try {
      const tree = path.join(dir, 'tree');
      const envIsADirectory = path.join(dir, 'env-dir');
      await mkdir(envIsADirectory);
      const r = cli('explode', fixture, tree, '--dotenv', envIsADirectory);
      expect(r.status).toBe(1);
      expect(existsSync(path.join(tree, 'channels'))).toBe(false);
      expect(existsSync(path.join(tree, 'server'))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('refuses to replace directories in a folder that is not a channelvault tree', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'channelvault-foreign-'));
    try {
      await mkdir(path.join(dir, 'server'));
      await writeFile(path.join(dir, 'server', 'index.ts'), 'app code');
      const r = cli('explode', fixture, dir, '--extract-secrets');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('not a channelvault tree');
      expect(await readFile(path.join(dir, 'server', 'index.ts'), 'utf8')).toBe('app code');
      expect(existsSync(path.join(dir, '.env'))).toBe(false);
      expect(existsSync(path.join(dir, 'channels'))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('refuses such a folder for pull before connecting to the server', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'channelvault-foreign-pull-'));
    try {
      await mkdir(path.join(dir, 'channels'));
      // Port 1 is never a Mirth server: reaching it would fail with "cannot reach".
      const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(repo, 'src', 'cli.ts'), 'pull', dir], {
        cwd: repo, encoding: 'utf8', env: { ...process.env, MIRTH_HOST: '127.0.0.1', MIRTH_PORT: '1', MIRTH_USER: 'u', MIRTH_PASS: 'p' },
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('not a channelvault tree');
      expect(r.stderr).not.toContain('cannot reach');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('warns when git would commit an env file kept outside the tree', async () => {
    const repoDir = await mkdtemp(path.join(tmpdir(), 'channelvault-gitignore-'));
    try {
      expect(spawnSync('git', ['init', '-q'], { cwd: repoDir }).status).toBe(0);
      const outside = path.join(repoDir, 'secrets.destination');
      const r = cli('explode', fixture, path.join(repoDir, 'tree'), '--extract-secrets', '--dotenv', outside);
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(`git does not ignore ${outside}`);

      // The default env file sits in the tree, whose .gitignore covers it.
      const inside = cli('explode', fixture, path.join(repoDir, 'tree2'), '--extract-secrets');
      expect(inside.status).toBe(0);
      expect(inside.stderr).not.toContain('git does not ignore');
    } finally {
      await rm(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('reports the version in package.json', async () => {
    const { version } = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8')) as { version: string };
    expect(cli('--version').stdout.trim()).toBe(version);
  });

  it('rejects an argument it would otherwise drop, such as a flag after a literal --', () => {
    const r = cli('status', 'tree', '--', '--extract-secrets');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('too many arguments');
  });
});

describe('repeats of a known secret', () => {
  it('finds the default-value idiom', () => {
    const script = "apiKey = apiKey || 'k-1234567890abcdef';";
    const { findings, config, envUpdates } = scanSecrets(withScript(script), { mode: 'extract' });
    expect(findings.map((f) => f.kind)).toEqual(['assignment']);
    expect(scriptOf(config)).toBe("apiKey = apiKey || '{{env:LAB_FEED__DEPLOYSCRIPT__PASSWORD}}';");
    expect(scriptOf(render(config, envUpdates))).toBe(script);
    expect(scanSecrets(withScript("token = opts.token ?? 'Hunter22!';"), { mode: 'find' }).findings).toHaveLength(1);
  });

  it('reports a known value still in plain text somewhere no rule matched', () => {
    const cfg = withScript("callApi('https://x.example.org', 'k-1234567890abcdef');");
    expect(findEchoes(cfg, { API_KEY: 'k-1234567890abcdef', SHORT: 'callApi' })).toEqual([
      { name: 'API_KEY', where: 'Lab Feed › deployScript' },
    ]);
  });

  const channels = (n: number, script: (i: number) => string): CanonicalConfig => ({
    channels: { channel: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, name: `Feed ${i}`, deployScript: script(i) })) },
  });

  it.each(['CONFIG_MAP__BYPASS', 'CONFIG_MAP__TOKEN_URL', 'CONFIG_MAP__SFTP_HOST'])('does not treat %s as a credential name', (name) => {
    expect(findEchoes(withScript("login('Hunter22!x');"), { [name]: 'Hunter22!x' })).toEqual([]);
  });

  it('counts a site once when two leaves share its labels', () => {
    expect(formatEchoes([{ name: 'A_TOKEN', where: 'F › s' }, { name: 'A_TOKEN', where: 'F › s' }])).toEqual([
      'warning: the value of A_TOKEN also appears in plain text at F › s',
    ]);
  });

  it('ignores a configuration-map setting used in many places, such as an IP (#36)', () => {
    const cfg = channels(110, () => "var remoteAddress = '10.20.30.40';");
    expect(findEchoes(cfg, { CONFIG_MAP__XRANMIP: '10.20.30.40' })).toEqual([]);
  });

  it('ignores a configuration-map login name that appears in comments (#36)', () => {
    const cfg = withScript("// user, e.g. hanford_sftp_svc\nvar user = $cfg('hanfordSftpUsername');");
    expect(findEchoes(cfg, { CONFIG_MAP__HANFORDSFTPUSERNAME: 'hanford_sftp_svc' })).toEqual([]);
  });

  it.each([
    'CONFIG_MAP__SFTP_PASSWORD',
    'CONFIG_MAP__APIKEY',
    'LAB_FEED__DEPLOYSCRIPT__PASSWORD_2',
    'CONFIG_MAP__DB_PASSWORD2',
    'CONFIG_MAP__SFTP_PASS',
    'CONFIG_MAP__DBPASS',
    'CONFIG_MAP__SFTP_PASSWORD_PROD',
    'CONFIG_MAP__LDAP_CREDENTIAL',
  ])(
    'still reports a credential name: %s',
    (name) => {
      expect(findEchoes(withScript("login('Hunter22!x');"), { [name]: 'Hunter22!x' })).toEqual([{ name, where: 'Lab Feed › deployScript' }]);
    },
  );

  it('collapses repeats to one line per name with a count and the first sites', () => {
    const echoes = findEchoes(channels(5, () => "login('Hunter22!x');"), { SFTP_PASSWORD: 'Hunter22!x', API_TOKEN: 'only-in-feed-0' });
    expect(formatEchoes(echoes)).toEqual([
      'warning: the value of SFTP_PASSWORD also appears in plain text in 5 places: ' +
        'Feed 0 › deployScript; Feed 1 › deployScript; Feed 2 › deployScript; and 2 more',
    ]);
    expect(formatEchoes([{ name: 'X_TOKEN', where: 'A › b' }])).toEqual(['warning: the value of X_TOKEN also appears in plain text at A › b']);
  });
});

describe('false positives from a real pull (#36)', () => {
  const none = (script: string) => expect(scanSecrets(withScript(script), { mode: 'find' }).findings).toEqual([]);

  it('ignores a log separator assigned to a variable named token', () => {
    none("var token = '\\n     =>';\nlogger.info(route + token + dest);");
  });

  it('ignores a password in a JSDoc @example', () => {
    none([
      '/**',
      ' * Fetch a URL.',
      ' * @example',
      " * fetch('https://x.example.org', { user: 'svc', password: 'Hunter22!' });",
      " * conn.setPassword('Hunter22!');",
      ' */',
      'function fetch(url, options) { return http(url, options); }',
    ].join('\n'));
  });

  it.each(['// var password = "Hunter22!";', "var a = 1; // apiKey: 'k-12345678'", "/* dbPass = 'Hunter22!' */ var b = 2;"])(
    'ignores a name-based match in a comment: %s',
    (script) => none(script),
  );

  it.each(['changeit', 'CHANGEME', 'Password', 'secret', 'example', 'xxxx', 'XXXXXXXX', '****', '<password>', '<your token here>'])(
    'ignores the sample value %s',
    (sample) => {
      none(`var password = '${sample}';`);
      none(`conn.setPassword('${sample}');`);
      none(`var opts = { password: "${sample}" };`);
    },
  );

  it.each(["var token = '=>=>=>';", "var password = '----';", "var secret = '\\t\\t\\t\\t';", "var pwd = '  ab  ';"])(
    'ignores a value that is mostly punctuation or whitespace: %s',
    (script) => none(script),
  );

  it.each([
    ['a regex holding /*', "var base = url.replace(/\\/*$/, '');\nvar password = 'Hunter22!prod';"],
    ['a regex holding //', "if (/^https?:\\/\\//.test(u)) { var password = 'Hunter22!prod'; }"],
    ['an E4X URL', "var u = <url>http://h</url>; var password = 'Hunter22!prod';"],
  ])('still finds a credential in code after %s', (_label, script) => {
    expect(scanSecrets(withScript(script), { mode: 'find' }).findings.map((f) => f.kind)).toEqual(['assignment']);
  });

  it.each(["var password = 'p@$$';", "var password = '#$%!@^&1';"])('still finds a password made mostly of symbols: %s', (script) => {
    expect(scanSecrets(withScript(script), { mode: 'find' }).findings.map((f) => f.kind)).toEqual(['assignment']);
  });

  it('still finds a credential assigned in code next to a comment', () => {
    const script = "// the password below is rotated monthly\nvar password = 'P@$$w0rd!'; // TODO: move";
    expect(scanSecrets(withScript(script), { mode: 'find' }).findings.map((f) => f.kind)).toEqual(['assignment']);
  });

  it('still finds a real token pasted into a comment, by its format', () => {
    const github = 'ghp_' + 'c3'.repeat(15);
    const aws = 'AKIA' + 'Z'.repeat(16);
    const script = `/**\n * @example\n * var token = '${github}';\n * var key = '${aws}';\n */\n// Authorization: Basic c3ZjOnMzY3JldFB3\nvar x = 1;`;
    const { findings, config, envUpdates } = scanSecrets(withScript(script), { mode: 'extract' });
    expect(findings.map((f) => f.kind).sort()).toEqual(['authorization-header', 'aws-access-key', 'github-token']);
    expect(scriptOf(config)).not.toContain(github);
    expect(scriptOf(render(config, envUpdates))).toBe(script);
  });
});
