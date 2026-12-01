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
 */
export function redactServerText(text: string, secrets: Iterable<string>): string {
  return redactSecretsInText(scrub(text, secrets))
    .replace(/(ConfigurationProperty\[value=)[\s\S]*?(, comment=)/g, '$1<redacted>$2')
    .replace(/([\w.-]+)=([^,\]\r\n]+)/g, (whole, name: string) => (isSecretKey(name) ? `${name}=<redacted>` : whole));
}
