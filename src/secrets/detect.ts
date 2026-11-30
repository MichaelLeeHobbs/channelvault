/**
 * Find secrets that the key-name rules in `templatize` miss: credentials
 * embedded in URLs and connection strings, authorization headers, password
 * assignments in scripts, private keys and well-known token formats.
 *
 * Findings are reported by location and kind only; a secret value is never
 * printed. `extract` replaces just the secret part of each string with an
 * `{{env:NAME}}` placeholder, so the surrounding script or URL stays readable.
 */
import { createHash } from 'node:crypto';

import { CHANNEL_SCRIPT_KEYS, CODE_KEYS, type CanonicalConfig } from '../types.js';
import { derivedName, hasPlaceholder, isCredentialName, isSecretKey, mapLeaves, placeholder, type Env, type Leaf } from './index.js';

export type SecretKind =
  | 'private-key'
  | 'url-credentials'
  | 'connection-string'
  | 'authorization-header'
  | 'db-connection-call'
  | 'assignment'
  | 'setter-call'
  | 'aws-access-key'
  | 'jwt'
  | 'github-token'
  | 'slack-token';

/** A secret's position in a string. */
interface Span {
  start: number;
  end: number;
}

interface Rule {
  kind: SecretKind;
  /** Suffix for the env variable name. */
  suffix: string;
  /** `script`: the value is JavaScript (a step, template or channel script). */
  spans(value: string, script: boolean): Span[];
}

/** Spans of capture group `group` (0 = whole match) of every match of `re`. */
function regexSpans(re: RegExp, group: number): (value: string) => Span[] {
  return (value) => {
    const out: Span[] = [];
    for (const m of value.matchAll(re)) {
      const secret = m[group];
      if (secret === undefined) continue;
      // The secret is the last occurrence of its text within the match.
      const start = m.index + m[0].lastIndexOf(secret);
      out.push({ start, end: start + secret.length });
    }
    return out;
  };
}

/**
 * The fourth argument of `createDatabaseConnection(driver, url, user, password)`
 * when it is a string literal. Arguments are split at top-level commas, so
 * calls like `$('driver')` in earlier arguments don't throw it off.
 */
function dbConnectionSpans(value: string): Span[] {
  const out: Span[] = [];
  for (const m of value.matchAll(/createDatabaseConnection\s*\(/g)) {
    let depth = 0;
    let quote: string | null = null;
    let argStart = m.index + m[0].length;
    const args: Span[] = [];
    for (let i = argStart; i < value.length; i += 1) {
      const c = value[i]!;
      if (quote) {
        if (c === '\\') i += 1;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === '(' || c === '[' || c === '{') depth += 1;
      else if ((c === ')' || c === ']' || c === '}') && depth > 0) depth -= 1;
      else if ((c === ',' && depth === 0) || c === ')') {
        args.push({ start: argStart, end: i });
        argStart = i + 1;
        if (c === ')') break;
      }
    }
    const pw = args[3];
    if (!pw) continue;
    const literal = /^\s*(["'])(.+)\1\s*$/s.exec(value.slice(pw.start, pw.end));
    if (literal) {
      const start = value.indexOf(literal[2]!, pw.start);
      out.push({ start, end: start + literal[2]!.length });
    }
  }
  return out;
}

/**
 * The tail of `name = 'literal'` / `name: "literal"`: an optional default-value
 * prefix (`name || `, `name ?? `), then a quoted literal of 4+ characters on one
 * line. Braces are excluded so `${var}` templates and placeholders don't match. A
 * literal with spaces must also hold a digit or symbol, so prose such as
 * `secret = 'Not configured yet'` is not a secret.
 */
const ASSIGNED = String.raw`["']?\s*[:=]\s*(?:[\w$.[\]'"]+\s*(?:\|\||\?\?)\s*)?(["'])((?=\S)(?:[^"'{}\s]{4,}|(?=[^"'{}\n]*[0-9@#$%^&*+=~|\\/<>_])[^"'{}\n]{4,}))\1`;

/** A connection-string value: up to the next delimiter, without surrounding spaces. */
const CONN_VALUE = String.raw`([^;&'"\s](?:[^;&'"\n]*[^;&'"\s])?)`;

interface TextSpan extends Span {
  comment: boolean;
}

/**
 * String literals and comments of a script: where a connection string can
 * appear as text. Regex literals are not recognised, so a quote inside one
 * can shift what counts as a literal.
 */
function textSpans(code: string, strictComments = false): TextSpan[] {
  const out: TextSpan[] = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i]!;
    const next = code[i + 1];
    if (c === '/' && (next === '/' || next === '*') && (!strictComments || i === 0 || /[\s;{}(),]/.test(code[i - 1]!))) {
      const close = next === '/' ? code.indexOf('\n', i) : code.indexOf('*/', i + 2);
      const end = close < 0 ? code.length : close;
      out.push({ start: i + 2, end, comment: true });
      i = end + 2;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== c && (c === '`' || code[j] !== '\n')) j += code[j] === '\\' ? 2 : 1;
      out.push({ start: i + 1, end: Math.min(j, code.length), comment: false });
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return out;
}

/** Apply `spans` to a whole data value, but only to the text parts of a script. */
function outsideCode(spans: (value: string) => Span[]): (value: string, script: boolean) => Span[] {
  return (value, script) =>
    script
      ? textSpans(value).flatMap((t) => spans(value.slice(t.start, t.end)).map((s) => ({ start: s.start + t.start, end: s.end + t.start })))
      : spans(value);
}

/**
 * Apply `spans` to a whole data value, dropping what lies in a script's
 * comments: a variable name next to a literal in a comment is documentation
 * (a JSDoc `@example`, an "e.g."), not a credential. A comment must start
 * where one can follow code (line start, whitespace, `;{}(),`), so the `/*` in
 * `/\/*$/` or the `//` in an E4X `<url>http://h</url>` doesn't hide the code after it.
 */
function outsideComments(spans: (value: string) => Span[]): (value: string, script: boolean) => Span[] {
  return (value, script) => {
    const found = spans(value);
    if (!script || found.length === 0) return found;
    const comments = textSpans(value, true).filter((t) => t.comment);
    return found.filter((s) => !comments.some((c) => s.start < c.end && c.start - 2 < s.end));
  };
}

const SAMPLE_VALUE = /^(?:changeit|changeme|password|secret|example|x{3,}|\*{3,}|<[^<>]*>)$/i;

/**
 * A literal a name-based rule found looks like a credential: not a sample
 * value, holds a letter or digit, and is not mostly whitespace and escape
 * sequences, so a log separator such as `'\n     =>'` is not one. Symbols
 * alone don't disqualify it: `p@$$` is a password.
 */
function credentialLike(secret: string): boolean {
  if (SAMPLE_VALUE.test(secret.trim())) return false;
  const escapes = secret.match(/\\./g)?.length ?? 0;
  const text = secret.replace(/\\./g, '');
  const blank = escapes + (text.match(/\s/g)?.length ?? 0);
  return /[\p{L}\p{N}]/u.test(text) && blank * 2 < text.length + escapes;
}

/** A name-based rule: matches of capture group 2 of `re` in code, that look like a credential. */
function nameRule(re: RegExp): (value: string, script: boolean) => Span[] {
  const spans = regexSpans(re, 2);
  return outsideComments((value) => spans(value).filter((s) => credentialLike(value.slice(s.start, s.end))));
}

// Earlier rules win where spans overlap: a private key block may contain text
// other rules match, and `token = 'ghp_…'` is one secret, not two.
const RULES: Rule[] = [
  {
    kind: 'private-key',
    suffix: 'PRIVATE_KEY',
    spans: regexSpans(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, 0),
  },
  { kind: 'aws-access-key', suffix: 'AWS_ACCESS_KEY', spans: regexSpans(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 0) },
  { kind: 'jwt', suffix: 'TOKEN', spans: regexSpans(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, 0) },
  { kind: 'github-token', suffix: 'TOKEN', spans: regexSpans(/\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}/g, 0) },
  { kind: 'slack-token', suffix: 'TOKEN', spans: regexSpans(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, 0) },
  // user:password@host. The user part stops at ';', '?' and '&' so a JDBC
  // parameter like `user=svc@srv` is not mistaken for credentials.
  { kind: 'url-credentials', suffix: 'PASSWORD', spans: regexSpans(/\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'";?&]+:([^\s@'"/;?&]+)@/gi, 1) },
  // Drivers trim around `=` and the value, so spaces are allowed there. In a
  // script only string literals and comments are searched: `pwd=$('x')` is code.
  {
    kind: 'connection-string',
    suffix: 'PASSWORD',
    spans: outsideCode(regexSpans(new RegExp(String.raw`[;?&]\s*(?:password|pwd)\s*=\s*${CONN_VALUE}`, 'gi'), 1)),
  },
  // Leading the whole value (`Password=…;Server=…`), when another key=value follows.
  {
    kind: 'connection-string',
    suffix: 'PASSWORD',
    spans: outsideCode(regexSpans(new RegExp(String.raw`^\s*(?:password|pwd)\s*=\s*${CONN_VALUE}(?=\s*;\s*[\w ]+=)`, 'gi'), 1)),
  },
  // Case-sensitive, and the credential must contain a digit or a base64/token
  // symbol, so prose like "Basic authentication" does not match.
  {
    kind: 'authorization-header',
    suffix: 'TOKEN',
    spans: regexSpans(/\b(?:Basic|Bearer)\s+((?=[A-Za-z0-9+/=._~-]*[0-9+/=])[A-Za-z0-9+/=._~-]{12,})/g, 1),
  },
  { kind: 'db-connection-call', suffix: 'DB_PASSWORD', spans: dbConnectionSpans },
  // name = 'literal' where the name ends in a secret word: password, dbPassword,
  // db_password, DB_PASSWORD, apiKey, authToken… (not tokenizer, not ==).
  // Also the default-value idiom: apiKey = apiKey || 'literal' (or ??).
  {
    kind: 'assignment',
    suffix: 'PASSWORD',
    spans: nameRule(new RegExp(`(?<![\\w$])[\\w$]*?(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|token)${ASSIGNED}`, 'gi')),
  },
  // `pass` as a whole name or a word boundary within one (pass, dbPass,
  // DB_PASS, sftp_pass), case-sensitive so bypass and compass don't match,
  // and not after words that make it an ordinary noun (byPass, firstPass).
  {
    kind: 'assignment',
    suffix: 'PASSWORD',
    spans: nameRule(new RegExp(`(?<![\\w$])(?:pass|PASS|[\\w$]*[a-z0-9](?<!(?:[bB]y|[fF]irst|[sS]econd|[tT]hird|[lL]ast|[nN]ext|[oO]ne|[sS]ingle|[mM]ulti|[eE]very|[cC]om|[sS]ur|[oO]ver|[uU]nder))(?:Pass|PASS)|[\\w$]*_(?:pass|PASS))${ASSIGNED}`, 'g')),
  },
  // conn.setPassword('literal'), props.setApiKey("literal")…
  {
    kind: 'setter-call',
    suffix: 'PASSWORD',
    spans: nameRule(/\bset[A-Za-z]*(?:Password|Passwd|Passphrase|Secret|Token|ApiKey)\s*\(\s*(["'])([^"'\n]{4,})\1\s*\)/g),
  },
];

/** A Mirth `${variable}` or one of our placeholders is a reference, not a secret. */
function isReference(secret: string): boolean {
  return secret.includes('${') || hasPlaceholder(secret);
}

export interface Finding {
  location: string;
  kind: SecretKind;
  /** Where it is, for people: enclosing channel/connector names and the field. */
  where: string;
  /** Identifies the surrounding text (secret removed), for allow entries. */
  context: string;
}

/**
 * A known false positive. `context` ties it to the surrounding text as well as
 * the location, so an entry for a transformer step at index 2 stops matching
 * if a different step moves into that index.
 */
export interface AllowEntry {
  location: string;
  kind: SecretKind;
  context: string;
  note?: string;
}

export type ScanMode = 'find' | 'extract' | 'redact';

export interface ScanResult {
  config: CanonicalConfig;
  findings: Finding[];
  /** extract mode: values for the env file (only ones it doesn't already hold). Never print these. */
  envUpdates: Record<string, string>;
}

interface Hit extends Span {
  rule: Rule;
}

/** Every secret span in `value`, earlier rules winning overlaps, in position order. */
function hitsIn(value: string, script = false): Hit[] {
  const taken: Hit[] = [];
  for (const rule of RULES) {
    for (const span of rule.spans(value, script)) {
      if (span.end <= span.start || isReference(value.slice(span.start, span.end))) continue;
      if (taken.some((t) => span.start < t.end && t.start < span.end)) continue;
      taken.push({ ...span, rule });
    }
  }
  return taken.sort((a, b) => a.start - b.start);
}

const SCRIPT_KEYS: ReadonlySet<string> = new Set<string>([...CODE_KEYS, ...CHANNEL_SCRIPT_KEYS]);

/** Script leaves: step, template and channel code, and the global scripts. */
function isScript(leaf: Leaf): boolean {
  return SCRIPT_KEYS.has(leaf.key) || leaf.section === 'globalScripts';
}

/** `value` with every secret a rule recognises replaced by a marker, for messages. */
export function redactSecretsInText(text: string): string {
  // Credential fields echoed as JSON ("passcode": "…") or XML (<keyPW>…</keyPW>),
  // by the field names `templatize` extracts, then the value rules.
  const value = text
    .replace(/("([\w.-]+)"\s*:\s*")((?:[^"\\]|\\.)+)"/g, (whole, head: string, key: string) => (isSecretKey(key) ? `${head}<redacted>"` : whole))
    .replace(/<([\w.:-]+)>([^<]+)<\/\1>/g, (whole, key: string) => (isSecretKey(key) ? `<${key}><redacted></${key}>` : whole));
  let out = '';
  let at = 0;
  for (const h of hitsIn(value)) {
    out += `${value.slice(at, h.start)}<redacted ${h.rule.kind}>`;
    at = h.end;
  }
  return out + value.slice(at);
}

/** Hash of the string with every secret removed: stable while its text is, and holds no secret. */
function contextOf(value: string, hits: Hit[]): string {
  let redacted = '';
  let at = 0;
  for (const h of hits) {
    redacted += `${value.slice(at, h.start)}\u0000${h.rule.kind}\u0000`;
    at = h.end;
  }
  redacted += value.slice(at);
  return createHash('sha256').update(redacted).digest('hex').slice(0, 16);
}

/**
 * Scan every string leaf. `find` reports only; `extract` swaps each secret
 * for a placeholder and returns the values; `redact` swaps it for a marker
 * (for display, e.g. in `diff`).
 */
export function scanSecrets(config: CanonicalConfig, opts: { mode: ScanMode; allow?: AllowEntry[]; env?: Env }): ScanResult {
  const allowed = new Set((opts.allow ?? []).map((a) => `${a.location}#${a.kind}#${a.context}`));
  const env = opts.env ?? {};
  const findings: Finding[] = [];
  const envUpdates: Record<string, string> = {};
  const assigned = new Map<string, string>(); // name -> value, this run

  // Names placeholders already use belong to their locations; each new
  // placeholder gets its own name, so rotating one secret never changes another.
  const inUse = new Set<string>();
  mapLeaves(config, (value) => {
    for (const m of value.matchAll(/\{\{env:([A-Za-z_][A-Za-z0-9_]*)\}\}/g)) inUse.add(m[1]!);
    return value;
  });
  const nameFor = (leaf: Leaf, rule: Rule, value: string): string => {
    const base = `${derivedName(leaf)}__${rule.suffix}`;
    for (let n = 1; ; n += 1) {
      const name = n === 1 ? base : `${base}_${n}`;
      if (assigned.has(name) || inUse.has(name)) continue;
      if (env[name] === undefined || env[name] === value) {
        assigned.set(name, value);
        // A value the environment already holds (the file, or CI's process
        // environment) is not written to the file again.
        if (env[name] !== value) envUpdates[name] = value;
        return name;
      }
    }
  };

  const out = mapLeaves(config, (value, leaf) => {
    const hits = hitsIn(value, isScript(leaf));
    if (hits.length === 0) return value;
    const context = contextOf(value, hits);
    let result = '';
    let at = 0;
    for (const h of hits) {
      if (allowed.has(`${leaf.location}#${h.rule.kind}#${context}`)) continue;
      findings.push({ location: leaf.location, kind: h.rule.kind, where: [...leaf.labels, leaf.key].join(' › '), context });
      if (opts.mode === 'find') continue;
      const secret = value.slice(h.start, h.end);
      const replacement = opts.mode === 'extract' ? placeholder(nameFor(leaf, h.rule, secret)) : `<redacted ${h.rule.kind}>`;
      result += value.slice(at, h.start) + replacement;
      at = h.end;
    }
    return opts.mode === 'find' ? value : result + value.slice(at);
  });

  return { config: out, findings, envUpdates };
}

export interface Echo {
  name: string;
  where: string;
}

/**
 * Known credential values that still appear verbatim somewhere in `config`: a
 * repeat no rule recognised (a default argument, a URL fragment). Only
 * credential names count ({@link isCredentialName}): a host or IP in the
 * configuration map is meant to be used in many places. Values shorter than 8
 * characters are skipped; short ones such as a database name reused as a
 * password match too much ordinary text.
 */
export function findEchoes(config: CanonicalConfig, secrets: Env): Echo[] {
  const values = Object.entries(secrets).filter(
    (e): e is [string, string] => typeof e[1] === 'string' && e[1].length >= 8 && isCredentialName(e[0]),
  );
  const out: Echo[] = [];
  if (values.length === 0) return out;
  mapLeaves(config, (value, leaf) => {
    for (const [name, secret] of values) {
      if (value.includes(secret)) out.push({ name, where: [...leaf.labels, leaf.key].join(' › ') });
    }
    return value;
  });
  return out;
}

/** One warning line per name, in first-seen order, listing at most `shown` sites. */
export function formatEchoes(echoes: Echo[], shown = 3): string[] {
  const byName = new Map<string, string[]>();
  for (const e of echoes) {
    const sites = byName.get(e.name) ?? [];
    if (!sites.includes(e.where)) byName.set(e.name, [...sites, e.where]);
  }
  return [...byName].map(([name, sites]) => {
    const listed = sites.slice(0, shown).join('; ');
    const where = sites.length === 1 ? `at ${listed}` : `in ${sites.length} places: ${listed}${sites.length > shown ? `; and ${sites.length - shown} more` : ''}`;
    return `warning: the value of ${name} also appears in plain text ${where}`;
  });
}

export function formatFindings(findings: Finding[]): string {
  return findings
    .map((f) => `  ${f.kind.padEnd(20)} ${f.where}\n  ${''.padEnd(20)} at ${f.location}  context ${f.context}`)
    .join('\n');
}
