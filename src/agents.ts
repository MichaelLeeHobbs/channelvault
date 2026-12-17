import { ReasonError } from './profiles.js';
import { MCP_REASONS, REASONS, reasonTable } from './reasons.js';
import { shellWord } from './shell.js';

export const GUIDE_PATH = 'docs/agents.md';

export function guideUrl(version: string): string {
  return `https://github.com/MichaelLeeHobbs/channelvault/blob/v${version}/${GUIDE_PATH}`;
}

const begin = (name: string) => `<!-- ${name}:begin`;
const end = (name: string) => `<!-- ${name}:end -->`;

/**
 * Where the lines between `<!-- <name>:begin ... -->` and `<!-- <name>:end -->`
 * start and stop (`from` is just past the begin line, `to` at the end line),
 * or null when the text has neither marker. Markers count only at the start
 * of a line outside a fenced code block, where a person documenting the
 * convention would quote them. A begin without its end, an end without its
 * begin, or either one twice is refused: replacing a guess could delete text
 * a person wrote.
 */
export function markedRange(text: string, name: string): { start: number; from: number; to: number; stop: number } | null {
  const lines: RegExpMatchArray[] = [];
  let fence: string | null = null;
  for (const m of text.matchAll(/^.*$/gm)) {
    const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(m[0]);
    const open = fenceLine?.[1];
    if (fence !== null) {
      // A closing fence carries nothing but whitespace after its delimiters; "~~~example" is content.
      if (open && open[0] === fence[0] && open.length >= fence.length && fenceLine![2]!.trim() === '') fence = null;
    } else if (open) {
      fence = open;
    } else {
      lines.push(m);
    }
  }
  // An editor may add a byte-order mark before a marker on the first line.
  const at = (marker: string) => lines.filter(m => m[0].replace(/^\uFEFF/, '').trimEnd().startsWith(marker));
  const begins = at(begin(name));
  const ends = at(end(name));
  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length !== 1 || ends.length !== 1 || ends[0]!.index! < begins[0]!.index!) {
    throw new ReasonError(`the "${begin(name)} … -->" and "${end(name)}" markers must each appear once, in that order, outside code blocks; fix them by hand`, 'section-markers');
  }
  const b = begins[0]!, e = ends[0]!;
  const lineEnd = (m: RegExpMatchArray) => {
    const after = m.index! + m[0].length;
    return text.startsWith('\r\n', after) ? after + 2 : text.startsWith('\n', after) ? after + 1 : after;
  };
  return { start: b.index! + (b[0].startsWith('\uFEFF') ? 1 : 0), from: lineEnd(b), to: e.index!, stop: lineEnd(e) };
}

export type SectionAction = 'created' | 'appended' | 'replaced';

/**
 * `existing` (null: no file) with `section` (marker lines included, `\n`
 * line ends) put in: appended when the file has no section, replaced only
 * with `force`. Text outside the markers is kept byte for byte, and the
 * section takes the file's line ending.
 */
export function mergeSection(existing: string | null, section: string, name: string, force: boolean, file: string): { text: string; action: SectionAction } {
  if (existing === null) return { text: section, action: 'created' };
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const body = section.replaceAll('\n', eol);
  const range = markedRange(existing, name);
  if (range) {
    if (!force) throw new ReasonError(`${file} already has a channelvault section; nothing was written. Pass --force to replace that section, edits inside it included (the rest of the file is kept)`, 'file-exists');
    return { text: existing.slice(0, range.start) + body + existing.slice(range.stop), action: 'replaced' };
  }
  const gap = existing === '' ? '' : existing.endsWith(`${eol}${eol}`) ? '' : existing.endsWith(eol) ? eol : eol + eol;
  return { text: existing + gap + body, action: 'appended' };
}

/** `text` with the lines between `name`'s markers replaced by `content`, which ends without a line break. */
export function replaceMarked(text: string, name: string, content: string): string {
  const range = markedRange(text, name);
  if (!range) throw new ReasonError(`no "${begin(name)} … -->" marker`, 'section-markers');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text.slice(0, range.from) + content.replaceAll('\n', eol) + eol + text.slice(range.to);
}

/** The guide's text with both reason-code tables rendered from the registry. */
export function reasonGuide(guide: string): string {
  return replaceMarked(replaceMarked(guide, 'reason-codes', reasonTable(REASONS)), 'mcp-codes', reasonTable(MCP_REASONS));
}

export const AGENTS_SECTION = 'channelvault';

export interface SectionInput {
  /** The tree's path from the workspace, `/`-separated, or `.`. */
  tree: string;
  /** The program and leading arguments, from `cliCommand`. */
  command: string[];
  version: string;
}

export function agentsSection({ tree, command, version }: SectionInput): string {
  const cv = command.join(' ');
  const t = tree;
  const arg = shellWord(t);
  const inTree = (p: string) => (t === '.' ? p : `${t}/${p}`);
  const local = command[0] === 'npx' ? ` (also in \`node_modules/@ubercode/channelvault/${GUIDE_PATH}\`)` : '';
  return [
    `${begin(AGENTS_SECTION)} (written by \`channelvault init-agents\`; edit it freely, or rerun with --force to replace it) -->`,
    '## Mirth configuration (channelvault)',
    '',
    `\`${t === '.' ? '.' : `${t}/`}\` is a channelvault tree of a Mirth Connect server. Run channelvault as \`${cv}\`. The full guide, with every reason code and what to do about it: ${guideUrl(version)}${local}.`,
    '',
    `- **Edit** the \`.js\` and \`channel.json\` files under \`${inTree('channels/<channel>/')}\` and the templates under \`${inTree('codeTemplates/<library>/')}\`. Leave \`id\`, \`revision\`, \`channelvault.json\` and the \`{"@file": …}\` / \`{"@ref": …}\` markers alone. A new channel or template needs a new UUID for \`id\`; a copied folder keeps the old one.`,
    '- Mirth runs these scripts in **Rhino, not Node**: no `async`/`await`, optional chaining (`?.`), classes, `require`, `import` or shorthand object properties (write `{ status: status }`). `let`, `const` and arrow functions work.',
    '- **Secrets.** `{{env:NAME}}` is a placeholder for a value kept outside git. Never replace one with a real value, and never read, print or copy `.env`, `.secrets/`, `.backup/`, a profile\'s env file, `~/.channelvault/credentials` or `~/.channelvault/backups/`.',
    '- **Connection.** channelvault picks the server itself: the tree\'s `channelvault.json` names its installation and the matching profile supplies the login. Don\'t pass `--host`, `--port`, `--user`, `--pass`, `--insecure` or `--tls-fingerprint`, and don\'t set `MIRTH_*` variables.',
    `- **Check your work** (reads only): \`${cv} diff ${arg} --json\` (exit 0: matches the server, 1: differs, 2: error) and \`${cv} push ${arg} --plan-only --json\`, which lists what a push would change, what would stop it (\`wouldStop\`) and its \`planHash\`.`,
    `- **Push when the person tells you to, and only then.** Plan first with the profile the person named (ask if they named none), then apply that plan with its \`planHash\`: \`${cv} push ${arg} --profile <name> --expect-plan <planHash> --yes --json\`, with the same options as the plan. Ask before pushing if the plan holds anything they didn't ask for, or \`wouldStop\` isn't empty. If the plan changed since, the push refuses \`[plan-stale]\` and changes nothing: plan again. \`channel pause|resume|stop|start\` works the same way.`,
    '- **Only when the person asks for exactly that:** `pull` (it replaces the tree, uncommitted edits included), `backup`, `--force`, `--allow-deletes`, `--ignore-origin`, `--no-backup`, `--whole-server` and `--overwrite-config-map`.',
    '- **Leave to the person:** `restore`, `adopt`, `implode` and every `profile` command but `list` and `check`.',
    '- **MCP.** When the `channelvault` MCP server is connected, use its tools rather than the shell: `status`, `diff`, `push_plan`, `channel_plan`, `stats` and the `logs_*` tools read. `push` and `channel_state` follow the same rule as above, with the `planHash` and the `profile` the person named; `backup` takes only `profile`.',
    `- **After a deploy**, check with \`${cv} logs errors ${arg} --since 30m --json\` and \`${cv} logs server ${arg} --level WARN --json\`. A channel in the \`unknown\` list of \`logs errors\` has a count that can't be trusted, so it may or may not have errors: run it again. Log and error text can quote patient data: summarise what failed, and don't copy the text into files, commits or messages.`,
    '- **Errors** read `error: [code] message`. When the guide\'s table says a person fixes that code, stop and tell them, quoting the message.',
    end(AGENTS_SECTION),
    '',
  ].join('\n');
}

const PERSON_ONLY = ['profile add', 'profile set', 'profile set-password', 'profile remove', 'profile repin', 'restore', 'adopt'];

/**
 * Claude Code permission rules for a configuration repository. A rule can't
 * tell a command's `--plan-only` form, which agents need, from the write, so
 * `push` and `channel` are left to the instructions; their writes also need a
 * typed profile and `--yes` without a terminal.
 */
export function claudeSettings(command: string[]): { permissions: { deny: string[]; ask: string[] } } {
  const local = command[0] === 'npx' ? ['npx channelvault', 'npx --no channelvault', 'pnpm exec channelvault'] : [];
  const prefixes = ['channelvault', ...local];
  return {
    permissions: {
      deny: [
        'Read(**/.env)',
        'Read(**/.env.*)',
        'Read(**/.secrets/**)',
        'Read(**/.backup/**)',
        'Read(~/.channelvault/credentials)',
        'Read(~/.channelvault/backups/**)',
        'Edit(~/.channelvault/**)',
        ...prefixes.flatMap(p => PERSON_ONLY.map(c => `Bash(${p} ${c}:*)`)),
      ],
      ask: ['mcp__channelvault__push', 'mcp__channelvault__channel_state', 'mcp__channelvault__backup'],
    },
  };
}
