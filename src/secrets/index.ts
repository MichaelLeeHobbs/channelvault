/**
 * Keep secrets and per-environment values out of the working tree.
 *
 * A string in the tree may contain `{{env:NAME}}` placeholders. `render`
 * replaces them from an environment (a `.env` file plus `process.env`) before
 * anything is sent to Mirth or written as XML. `templatize` goes the other way
 * on `pull`/`explode`: it swaps credential values for placeholders, returning
 * the values so the caller can store them in `.env`.
 *
 * The syntax is not Mirth's `${...}`, which connector fields already use for
 * Velocity variables (`${message.encodedData}`).
 */
import type { CanonicalConfig, Json } from '../types.js';

export type Env = Readonly<Record<string, string | undefined>>;

const PLACEHOLDER = /\{\{env:([A-Za-z_][A-Za-z0-9_]*)\}\}/g;

/**
 * Credential-bearing keys: `password`, `smtpPassword`, `passPhrase`, `apiToken`,
 * and the DICOM connector's `passcode`, `keyPW`, `keyStorePW`, `trustStorePW`.
 */
const SECRET_KEY = /(password|passwd|passphrase|passcode|secret|token|pw|pwd|(?:api|access|secret|private)[_-]?key)$/i;

/** Mirth's configuration-map entry value holder (XML and live shapes). */
export const CONFIG_PROPERTY = 'com.mirth.connect.util.ConfigurationProperty';

export function placeholder(name: string): string {
  return `{{env:${name}}}`;
}

export function hasPlaceholder(value: string): boolean {
  PLACEHOLDER.lastIndex = 0;
  return PLACEHOLDER.test(value);
}

export function placeholderNames(config: CanonicalConfig): Set<string> {
  const names = new Set<string>();
  mapLeaves(config, (value) => {
    for (const m of value.matchAll(PLACEHOLDER)) names.add(m[1]!);
    return value;
  });
  return names;
}

/**
 * Placeholder names split by whether `server` holds a value at the same
 * location. Only `compared` names take part in a comparison with the server;
 * the rest belong to resources the server doesn't have yet.
 */
export function placeholderUse(tree: CanonicalConfig, server: CanonicalConfig): { compared: Set<string>; treeOnly: Set<string> } {
  const onServer = new Set<string>();
  mapLeaves(server, (value, leaf) => {
    onServer.add(leaf.location);
    return value;
  });
  const compared = new Set<string>();
  const treeOnly = new Set<string>();
  mapLeaves(tree, (value, leaf) => {
    for (const m of value.matchAll(PLACEHOLDER)) (onServer.has(leaf.location) ? compared : treeOnly).add(m[1]!);
    return value;
  });
  for (const name of compared) treeOnly.delete(name);
  return { compared, treeOnly };
}

/** Fill every placeholder in `value`; names with no value are collected in `missing`. */
function fill(value: string, env: Env, missing: Set<string>): string {
  return value.replace(PLACEHOLDER, (whole, name: string) => {
    const v = env[name];
    if (v === undefined) {
      missing.add(name);
      return whole;
    }
    return v;
  });
}

/**
 * Replace every placeholder in the config. Throws, naming every missing
 * variable, rather than sending a literal `{{env:…}}` to a server.
 */
export function render(config: CanonicalConfig, env: Env): CanonicalConfig {
  const missing = new Set<string>();
  const walk = (node: Json): Json => {
    if (typeof node === 'string') return fill(node, env, missing);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out: Record<string, Json> = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  const out = walk(config) as CanonicalConfig;
  if (missing.size > 0) {
    throw new Error(
      `missing values for ${[...missing].sort().join(', ')} (set them in the env file or the environment)`,
    );
  }
  return out;
}

// --- locations -------------------------------------------------------------

type Segment = string;

/**
 * A stable address for a value: array elements are identified by `id` or
 * `metaDataId` when they have one, a java.util.Properties entry by its name,
 * and configuration-map entries by their key, so removing, reordering or
 * adding elements does not move an existing placeholder to a different value.
 */
function elementSegment(el: Json, index: number): Segment {
  if (el && typeof el === 'object' && !Array.isArray(el)) {
    const id = el['id'] ?? el['metaDataId'];
    if (typeof id === 'string' || typeof id === 'number') return `[${String(id)}]`;
    const name = el['@name'] ?? el['@_name'];
    if (typeof name === 'string') return `[${name}]`;
    const mapKey = CONFIG_PROPERTY in el ? configMapKeyOf(el) : undefined;
    if (mapKey !== undefined) return `[${mapKey}]`;
  }
  return `[${index}]`;
}

/** Mirth's JSON answers a key such as `8443` or `true` as a number or boolean, like a value. */
export function configMapKeyOf(entry: Record<string, Json>): string | undefined {
  const raw = entry['string'];
  const key = Array.isArray(raw) ? raw[0] : raw;
  return typeof key === 'string' || typeof key === 'number' || typeof key === 'boolean' ? String(key) : undefined;
}

export interface Leaf {
  location: string;
  key: string;
  /** `name`s of enclosing objects (channel, connector), outermost first. */
  labels: string[];
  /** Top-level section the leaf lives in (`serverSettings`, `channels`, …). */
  section: string;
  /** The configuration-map key when this leaf is a map entry's value. */
  configMapKey?: string;
}

/**
 * Visit every string leaf, allowing the visitor to replace it. A
 * configuration-map entry's value is visited as a string whatever its JSON
 * type: Mirth stores it as text but its JSON answers `true` or `1234` as a
 * boolean or number. Such a value keeps its type unless the visitor changes it.
 */
export function mapLeaves(config: CanonicalConfig, visit: (value: string, leaf: Leaf) => string): CanonicalConfig {
  const walk = (node: Json, key: string, path: Segment[], labels: string[], section: string, cmKey?: string): Json => {
    if (typeof node === 'string') {
      return visit(node, { location: path.join('/'), key, labels, section, configMapKey: cmKey });
    }
    if ((typeof node === 'number' || typeof node === 'boolean') && cmKey !== undefined && key === 'value') {
      const text = String(node);
      const out = visit(text, { location: path.join('/'), key, labels, section, configMapKey: cmKey });
      return out === text ? node : out;
    }
    if (Array.isArray(node)) {
      return node.map((el, i) => walk(el, key, [...path.slice(0, -1), `${path[path.length - 1]}${elementSegment(el, i)}`], labels, section, cmKey));
    }
    if (node && typeof node === 'object') {
      const name = node['name'];
      const inner = typeof name === 'string' && name.trim() !== '' ? [...labels, name] : labels;
      // A configuration-map entry: { string: key | [key], ConfigurationProperty: { value, comment } }.
      const mapKey = section === 'configurationMap' && CONFIG_PROPERTY in node ? configMapKeyOf(node) : cmKey;
      const out: Record<string, Json> = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = walk(v, k, [...path, k], inner, section || k, mapKey);
      }
      return out;
    }
    return node;
  };
  return walk(config, '', [], [], '') as CanonicalConfig;
}

/** A field name that holds a credential (see {@link SECRET_KEY}). */
export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

/**
 * An env variable name that holds a credential: one `templatize` or the value
 * rules derived from a credential (`…__PASSWORD`, `…__TOKEN_2`), or a
 * configuration-map key named like one, also when an environment qualifier or
 * number follows (`SFTP_PASSWORD_PROD`, `PASSWORD2`). `PASS` and `CREDENTIAL`
 * count too, as the assignment rules treat `dbPass` and `DB_PASS`. Other
 * configuration-map values are per-environment settings such as hosts and IPs.
 */
export function isCredentialName(name: string): boolean {
  const base = name.replace(/_?\d+$/, '').replace(/_(?:PROD|PRODUCTION|DEV|TEST|QA|UAT|STAGING|STAGE|OLD|NEW|PRIMARY|SECONDARY|BACKUP)$/i, '');
  if (SECRET_KEY.test(base) || /CREDENTIALS?$/i.test(base)) return true;
  return /PASS$/i.test(base) && !/(?:^|_)(?:BY|COM|SUR|OVER|UNDER|FIRST|SECOND|THIRD|LAST|NEXT|ONE|SINGLE|MULTI|EVERY)PASS$/i.test(base);
}

function isSecret(leaf: Leaf): boolean {
  if (leaf.section === 'configurationMap') return leaf.configMapKey !== undefined && leaf.key === 'value';
  return SECRET_KEY.test(leaf.key);
}

export function envName(parts: string[]): string {
  return parts
    .map((p) => p.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, ''))
    .filter(Boolean)
    .join('__')
    .replace(/^(?=[0-9])/, '_');
}

export function derivedName(leaf: Leaf): string {
  if (leaf.configMapKey !== undefined) return envName(['CONFIG_MAP', leaf.configMapKey]);
  const context = leaf.labels.length > 0 ? leaf.labels : [leaf.section];
  return envName([...context, leaf.key]);
}

/**
 * Replace every literal credential (by field name, as `templatize` finds them)
 * with a marker, for display. `diff` uses it so a password typed into the
 * tree by hand is never printed.
 */
export function redactKnownSecrets(config: CanonicalConfig): CanonicalConfig {
  return mapLeaves(config, (value, leaf) => (isSecret(leaf) && value !== '' && !hasPlaceholder(value) ? '<redacted>' : value));
}

// --- templatize ------------------------------------------------------------

export interface TemplatizeResult {
  config: CanonicalConfig;
  /** Values to write to the env file (new or changed on the server). Never print these. */
  envUpdates: Record<string, string>;
  /** Human-readable notes: placeholders dropped, secrets updated from the server. */
  notes: string[];
}

/** Placeholder-bearing strings in a previously pulled (un-rendered) tree, by location. */
function templatesOf(config: CanonicalConfig | null): Map<string, string> {
  const out = new Map<string, string>();
  if (config) {
    mapLeaves(config, (value, leaf) => {
      if (hasPlaceholder(value)) out.set(leaf.location, value);
      return value;
    });
  }
  return out;
}

/**
 * Read `value` as `template` with its placeholders filled in: returns each
 * placeholder's value, or null if the text around them differs. A name used
 * twice must match the same text both times.
 */
function matchTemplate(template: string, value: string): Map<string, string> | null {
  const names: string[] = [];
  let pattern = '^';
  let at = 0;
  for (const m of template.matchAll(PLACEHOLDER)) {
    pattern += template.slice(at, m.index).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const seen = names.indexOf(m[1]!);
    if (seen >= 0) {
      pattern += `\\${seen + 1}`;
    } else {
      names.push(m[1]!);
      pattern += '([\\s\\S]*?)';
    }
    at = m.index + m[0].length;
  }
  pattern += `${template.slice(at).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
  const match = new RegExp(pattern).exec(value);
  return match ? new Map(names.map((n, i) => [n, match[i + 1]!])) : null;
}

/**
 * Replace credentials in a freshly fetched config with placeholders.
 *
 * `previous` is the existing tree (un-rendered), so placeholders the user
 * added by hand survive a re-pull as long as they still render to what the
 * server holds. `env` is what they render with.
 */
export function templatize(remote: CanonicalConfig, previous: CanonicalConfig | null, env: Env): TemplatizeResult {
  const templates = templatesOf(previous);
  const envUpdates: Record<string, string> = {};
  const notes: string[] = [];
  const assigned = new Map<string, string>(); // name -> value, this run
  const reserved = new Set<string>();
  for (const t of templates.values()) {
    for (const m of t.matchAll(PLACEHOLDER)) reserved.add(m[1]!);
  }

  /** A name no location uses yet, bound to `value`. Placeholders are never shared between locations. */
  const fresh = (base: string, value: string): string => {
    let name = base;
    for (let n = 2; assigned.has(name) || reserved.has(name); n += 1) name = `${base}_${n}`;
    assigned.set(name, value);
    if (env[name] !== value) envUpdates[name] = value;
    return name;
  };

  /**
   * Bind this location's placeholder values. A name another location already
   * holds with a different value (a shared placeholder whose credentials have
   * diverged) is split off under a new name, so rotating one credential never
   * changes another.
   */
  const bind = (template: string, values: Map<string, string>, rotated: boolean): string => {
    let out = template;
    for (const [name, value] of values) {
      const bound = assigned.get(name);
      if (bound !== undefined && bound !== value) {
        reserved.delete(name);
        const renamed = fresh(name, value);
        out = out.split(placeholder(name)).join(placeholder(renamed));
        notes.push(`${renamed}: split from ${name}, which another location holds with a different value`);
        continue;
      }
      assigned.set(name, value);
      if (env[name] !== value) {
        envUpdates[name] = value;
        if (rotated) notes.push(`${name}: server value differs from the env file; env file updated`);
      }
    }
    return out;
  };
  const envValues = (template: string): Map<string, string> =>
    new Map([...template.matchAll(PLACEHOLDER)].map((m) => [m[1]!, env[m[1]!]!] as const));

  const config = mapLeaves(remote, (value, leaf) => {
    const template = templates.get(leaf.location);
    if (template !== undefined) {
      const missing = new Set<string>();
      if (fill(template, env, missing) === value && missing.size === 0) return bind(template, envValues(template), false);
      // Same text around the placeholders, new values (a rotated secret):
      // keep the template and take the new values.
      const captured = matchTemplate(template, value);
      if (captured) return bind(template, captured, true);
      // Text edited elsewhere, secrets unchanged: put the placeholders back
      // where their values still appear. Lossless, since rendering restores
      // exactly this text.
      let restored = value;
      for (const m of template.matchAll(PLACEHOLDER)) {
        const v = env[m[1]!];
        if (v !== undefined && v.length >= 4) restored = restored.split(v).join(placeholder(m[1]!));
      }
      if (restored !== value) return bind(restored, envValues(restored), false);
      notes.push(`${leaf.location}: placeholder no longer matches the server; replaced with the server value`);
      return value;
    }
    if (isSecret(leaf) && value !== '' && !hasPlaceholder(value)) {
      return placeholder(fresh(derivedName(leaf), value));
    }
    return value;
  });

  return { config, envUpdates, notes };
}
