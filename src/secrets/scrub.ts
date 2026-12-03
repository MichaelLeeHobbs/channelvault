import { redactSecretsInText } from './detect.js';
import { isSecretKey } from './index.js';

/**
 * `text` with every value in `secrets` replaced, longest first. Error bodies
 * reach here decoded (see `readableBody`); the encoded forms cover text that
 * quotes a secret some other way.
 */
export function scrub(text: string, secrets: Iterable<string>): string {
  const forms = [...secrets].flatMap((s) => [
    s,
    JSON.stringify(s).slice(1, -1),
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;'),
    encodeURIComponent(s),
  ]);
  return [...new Set(forms)].filter(s => s !== '').sort((a, b) => b.length - a.length).reduce((t, s) => t.split(s).join('<redacted>'), text);
}

/**
 * `scrub` over every string value in a parsed JSON document; keys are left
 * alone, so the shape survives. `keep` names top-level fields passed through
 * whole: a short secret can occur inside a hash, id or path by chance, and
 * scrubbing one would break what reads it back. Only the top level, so a nested
 * field the server named the same way is still scrubbed. Keys under
 * `attributes` are scrubbed too: there the server chooses the names (as in
 * `redactDeep`).
 */
export function scrubDeep<T>(value: T, secrets: ReadonlySet<string>, keep: ReadonlySet<string> = new Set(), scrubKeys = false): T {
  if (secrets.size === 0) return value;
  if (typeof value === 'string') return scrub(value, secrets) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => scrubDeep(v, secrets)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [
      scrubKeys ? scrub(k, secrets) : k,
      keep.has(k) ? v : scrubDeep(v, secrets, new Set(), !scrubKeys && k === 'attributes'),
    ])) as T;
  }
  return value;
}

/**
 * Values to scrub from text the server wrote itself (logs, exceptions), where
 * any known value can turn up. The password has no length floor; env values
 * shorter than 3 characters and booleans are skipped, since they would redact
 * ordinary digits and words on every line (an id, a "true" flag).
 */
export function serverTextSecrets(password: string | undefined, env: Readonly<Record<string, string | undefined>>): Set<string> {
  const secrets = new Set<string>();
  if (password) secrets.add(password);
  for (const value of Object.values(env)) {
    if (value !== undefined && value.length >= 3 && !/^(true|false)$/i.test(value)) secrets.add(value);
  }
  return secrets;
}

/**
 * Known values first, then the credential format rules (URL credentials, keys,
 * tokens). Mirth's audit events print objects in Java's `Type[name=value,…]`
 * form, plain text included (seen on 4.5.2): the settings event has
 * `smtpPassword=…`, and the configuration-restore event lists the whole
 * configuration map as `ConfigurationProperty[value=…, comment=…]`. So
 * credential-named fields and every configuration-map value are redacted.
 *
 * The format rules run before the known values: scrubbing a short password
 * first could break the field name a rule needs (`smtpP<redacted>ssword=`).
 * Java's form doesn't escape commas in a value, so a credential-named field
 * runs to the next `, name=`, the closing `]` or the end of the line.
 */
export function redactServerText(text: string, secrets: Iterable<string>): string {
  const ruled = redactSecretsInText(text).replace(/(ConfigurationProperty\[value=)[\s\S]*?(, comment=)/g, '$1<redacted>$2');
  return scrub(redactNamedFields(ruled), secrets);
}

function redactNamedFields(text: string): string {
  const name = /([\w.-]+)=/g;
  const valueEnd = /,\s?[\w.-]+=|\](?:[,\s]|$)|\r?\n/g;
  let out = '';
  let at = 0;
  for (let m = name.exec(text); m; m = name.exec(text)) {
    if (!isSecretKey(m[1]!)) continue;
    const start = m.index + m[0].length;
    valueEnd.lastIndex = start;
    const end = valueEnd.exec(text)?.index ?? text.length;
    if (end === start) continue;
    out += `${text.slice(at, start)}<redacted>`;
    at = end;
    name.lastIndex = end;
  }
  return out + text.slice(at);
}
