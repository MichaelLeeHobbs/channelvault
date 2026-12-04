/**
 * Scoped push: work out which channels, code templates, libraries and global
 * scripts differ between the working tree and the server, and send only
 * those, one resource at a time. Everything else in the server configuration
 * (settings, configuration map, groups, alerts) is left alone and reported if
 * it differs.
 *
 * Both configs are in the live (Jackson JSON) shape, and the local one has its
 * `{{env:…}}` placeholders already rendered.
 */
import { createHash } from 'node:crypto';

import type { CanonicalConfig, Json } from '../types.js';
import { sameConfigMap } from './configMap.js';

type Obj = Record<string, Json>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Jackson writes a one-element list as a bare object; normalize to an array. */
export function list(v: Json | undefined): Obj[] {
  if (v == null || v === '') return [];
  return (Array.isArray(v) ? v : [v]).filter(isObj);
}

export function channelsOf(c: CanonicalConfig): Obj[] {
  return isObj(c['channels']) ? list(c['channels']['channel']) : [];
}

export function librariesOf(c: CanonicalConfig): Obj[] {
  return isObj(c['codeTemplateLibraries']) ? list(c['codeTemplateLibraries']['codeTemplateLibrary']) : [];
}

export function templatesOf(library: Obj): Obj[] {
  return isObj(library['codeTemplates']) ? list(library['codeTemplates']['codeTemplate']) : [];
}

const idOf = (o: Obj): string => String(o['id']);
const nameOf = (o: Obj): string => String(o['name'] ?? o['id']);
const revisionOf = (o: Obj): number => Number(o['revision'] ?? 0);

/**
 * Mirth rewrites every line ending (CRLF, and a lone CR too) as LF when it
 * saves a channel (seen on 4.5.2), so a line-ending-only difference can never
 * be pushed and would otherwise re-appear on every run.
 */
export function normalizeEol(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

/** `normalizeEol` applied to every string in a config (for display, e.g. `diff`). */
export function normalizeEolDeep<T extends Json>(value: T): T {
  if (typeof value === 'string') return normalizeEol(value) as T;
  if (Array.isArray(value)) return value.map((v) => normalizeEolDeep(v)) as T;
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeEolDeep(v)])) as T;
  return value;
}

/** Key-order-insensitive structural equality, ignoring line-ending style. */
function same(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (typeof a === 'string' && typeof b === 'string') return normalizeEol(a) === normalizeEol(b);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && same(a[k], b[k]));
  }
  return false;
}

/**
 * A channel's tag and dependency links. Saving a channel replaces its tags
 * with whatever the payload carries, so push carries the server's over.
 */
export const ASSOCIATIONS = ['channelTags', 'dependentIds', 'dependencyIds'];

/**
 * Mirth holds a code template's context types in a Java set, so two servers
 * list the same contexts in different orders (seen on 4.5.0).
 */
function withSortedContexts(o: Obj): Obj {
  const set = o['contextSet'];
  const delegate = isObj(set) ? set['delegate'] : undefined;
  const types = isObj(delegate) ? delegate['contextType'] : undefined;
  if (!isObj(set) || !isObj(delegate) || !Array.isArray(types)) return o;
  const sorted = [...types].sort((a, b) => String(a).localeCompare(String(b), 'en'));
  return { ...o, contextSet: { ...set, delegate: { ...delegate, contextType: sorted } } };
}

/** Drop the fields Mirth changes on every save, so they never count as a change. */
function stripVolatile(o: Obj): Obj {
  const out: Obj = withSortedContexts({ ...o });
  delete out['revision'];
  delete out['lastModified'];
  // Of exportData, compare only the channel's own metadata. Its tags and
  // dependency links are carried over from the server on push, and Mirth
  // flips them between absent and null in GET /server/configuration after
  // unrelated saves (seen on 4.5.2).
  const exportData = out['exportData'];
  if (isObj(exportData)) {
    const metadata = isObj(exportData['metadata']) ? { ...exportData['metadata'] } : undefined;
    if (metadata) {
      delete metadata['lastModified'];
      delete metadata['userId'];
    }
    out['exportData'] = metadata ? { metadata } : {};
  }
  return out;
}

const groupsOf = (c: CanonicalConfig): Obj[] => (isObj(c['channelGroups']) ? list(c['channelGroups']['channelGroup']) : []);

/**
 * `c` without the fields Mirth changes on every save (revisions, timestamps),
 * so a comparison sees content only. Mirth bumps them on a restore, and on a
 * save in the Administrator even when nothing changed.
 */
export function withoutVolatile(c: CanonicalConfig): CanonicalConfig {
  const out = structuredClone(c);
  const strip = (o: Obj): void => {
    delete o['revision'];
    delete o['lastModified'];
    const exportData = o['exportData'];
    const md = isObj(exportData) ? exportData['metadata'] : undefined;
    if (isObj(md)) {
      delete md['lastModified'];
      delete md['userId'];
    }
    // Null and absent are the same to Mirth (see stripVolatile).
    if (isObj(exportData)) for (const key of ASSOCIATIONS) if (exportData[key] === null) delete exportData[key];
    if (isObj(o['contextSet'])) o['contextSet'] = withSortedContexts(o)['contextSet']!;
  };
  for (const ch of channelsOf(out)) strip(ch);
  for (const lib of librariesOf(out)) {
    strip(lib);
    for (const t of templatesOf(lib)) strip(t);
  }
  for (const g of groupsOf(out)) {
    strip(g);
    // A group lists its channels with their revisions too.
    for (const member of isObj(g['channels']) ? list(g['channels']['channel']) : []) delete member['revision'];
  }
  return out;
}

/** Resources the server holds at a newer revision than `tree` (a pull would update their baseline). */
export function newerOnServer(tree: CanonicalConfig, server: CanonicalConfig): string[] {
  const out: string[] = [];
  const compare = (kind: string, local: Obj[], remote: Obj[]) => {
    const mine = new Map(local.map((o) => [idOf(o), revisionOf(o)]));
    for (const r of remote) {
      const rev = mine.get(idOf(r));
      if (rev !== undefined && revisionOf(r) > rev) out.push(`${kind} "${nameOf(r)}"`);
    }
  };
  compare('channel', channelsOf(tree), channelsOf(server));
  compare('library', librariesOf(tree), librariesOf(server));
  compare('code template', librariesOf(tree).flatMap(templatesOf), librariesOf(server).flatMap(templatesOf));
  compare('channel group', groupsOf(tree), groupsOf(server));
  return out;
}

/** A library's own settings and membership, without its templates' contents. */
function libraryShape(lib: Obj): Obj {
  const out = stripVolatile(lib);
  out['codeTemplates'] = templatesOf(lib).map(idOf);
  return out;
}

/** Missing unfamiliar templates retain their server membership, including on a forced push. */
function withRetainedMembers(local: Obj, remote: Obj, localIds: Set<string>, deletedIds: Set<string>): Obj {
  const retained = templatesOf(remote).filter(t => !localIds.has(idOf(t)) && !deletedIds.has(idOf(t)));
  if (!retained.length) return local;
  return { ...local, codeTemplates: {
    ...(isObj(local['codeTemplates']) ? local['codeTemplates'] : {}),
    codeTemplate: [...templatesOf(local), ...retained],
  } };
}

// --- plan -------------------------------------------------------------------

export type Op = 'create' | 'update' | 'delete';

export interface Change {
  kind: 'channel' | 'library' | 'codeTemplate' | 'globalScripts';
  op: Op;
  id: string;
  /** Display name: channel name, `library/template`, or `global scripts`. */
  label: string;
}

export interface Plan {
  changes: Change[];
  /** Resources the server changed since the tree was pulled. */
  conflicts: string[];
  /** Server resources the tree never had (created since the last pull): left alone, not deleted. */
  serverOnly: string[];
  /** Top-level sections that differ but that scoped push does not send. */
  notPushed: string[];
  /** Channels to redeploy with --deploy: changed ones and users of changed libraries, if enabled. */
  deployIds: string[];
  /** Channels --deploy would redeploy but that are disabled after the push. */
  deployDisabledIds: string[];
  /** Every channel that exists after the push. */
  channelIds: string[];
  /** Of those, the disabled ones. */
  disabledIds: string[];
}

export function channelEnabled(channel: Record<string, unknown>): boolean {
  const md = isObj(channel['exportData']) ? channel['exportData']['metadata'] : undefined;
  return !(isObj(md) && md['enabled'] === false);
}

export type NotDeployedReason = 'disabled' | 'not-deployed' | 'paused';

export interface DeployPlan {
  /** Channels to deploy, in order. */
  deploy: string[];
  /** Of `deploy`, the channels this push creates: deployed without the "still deployed" check. */
  fresh: string[];
  skipped: Array<{ id: string; reason: NotDeployedReason }>;
}

export interface DeployFlags {
  deploy?: boolean;
  deployNew?: boolean;
  deployAll?: boolean;
}

/**
 * Which channels a push deploys. A disabled channel is never deployed, and an
 * existing channel only if it is deployed now: an undeployed one may have been
 * taken down on purpose. `--deploy-new` adds the channels the push creates,
 * `--deploy-all` every channel, except the `paused` ones (`--pause`) the push
 * doesn't change: a redeploy would restart them mid-push.
 */
export function planDeploys(plan: Plan, deployed: ReadonlySet<string>, flags: DeployFlags, paused: ReadonlySet<string> = new Set()): DeployPlan {
  const created = new Set(plan.changes.filter((c) => c.kind === 'channel' && c.op === 'create').map((c) => c.id));
  const disabled = new Set(plan.disabledIds);
  const affected = new Set([...plan.deployIds, ...plan.deployDisabledIds, ...(flags.deployNew ? created : [])]);
  const candidates = flags.deployAll ? plan.channelIds : plan.channelIds.filter((id) => affected.has(id));
  const result: DeployPlan = { deploy: [], fresh: [], skipped: [] };
  for (const id of candidates) {
    if (disabled.has(id)) {
      result.skipped.push({ id, reason: 'disabled' });
    } else if (flags.deployNew && created.has(id)) {
      result.deploy.push(id);
      result.fresh.push(id);
    } else if (paused.has(id) && !affected.has(id)) {
      result.skipped.push({ id, reason: 'paused' });
    } else if (deployed.has(id)) {
      result.deploy.push(id);
    } else {
      result.skipped.push({ id, reason: 'not-deployed' });
    }
  }
  return result;
}

export interface Scope {
  /** Channel names or ids; undefined = all. */
  channels?: string[];
  /** Library names or ids; undefined = all. */
  libraries?: string[];
  globalScripts?: boolean;
}

/**
 * Resource ids the tree held when it was last pulled. A server resource the
 * tree lacks is a local deletion only if the tree once had it; otherwise it
 * was created on the server since the pull, and deleting it would destroy
 * someone else's work.
 */
export interface Known {
  /** id -> revision when last synced (null: unknown, from an older tree). */
  channels: Record<string, number | null>;
  libraries: Record<string, number | null>;
  codeTemplates: Record<string, number | null>;
  /** Hash of the global scripts when last synced; they carry no revision. */
  globalScripts?: string;
}

export function hashGlobalScripts(c: CanonicalConfig): string {
  return createHash('sha256').update(JSON.stringify(normalizeEolDeep((c['globalScripts'] ?? null) as Json))).digest('hex');
}

/** The sync baseline for a config: every resource's revision, plus the global scripts' hash. */
export function resourceIds(c: CanonicalConfig): Known {
  const libs = librariesOf(c);
  const revs = (items: Obj[]) => Object.fromEntries(items.map((o) => [idOf(o), revisionOf(o)]));
  return {
    channels: revs(channelsOf(c)),
    libraries: revs(libs),
    codeTemplates: revs(libs.flatMap(templatesOf)),
    globalScripts: hashGlobalScripts(c),
  };
}

/** A reviewed destination baseline: use its revisions, without claiming unfamiliar resources. */
export function adoptTarget(local: CanonicalConfig, target: CanonicalConfig): { config: CanonicalConfig; known: Known } {
  const config = structuredClone(local);
  const mine = resourceIds(local);
  const theirs = resourceIds(target);
  const intersect = (key: 'channels' | 'libraries' | 'codeTemplates') =>
    Object.fromEntries(Object.entries(theirs[key]).filter(([id]) => id in mine[key]));
  const known: Known = {
    channels: intersect('channels'), libraries: intersect('libraries'), codeTemplates: intersect('codeTemplates'),
    globalScripts: theirs.globalScripts,
  };
  const rebase = (items: Obj[], revisions: Known['channels']) => {
    for (const item of items) item['revision'] = revisions[idOf(item)] ?? 0;
  };
  rebase(channelsOf(config), theirs.channels);
  rebase(librariesOf(config), theirs.libraries);
  rebase(librariesOf(config).flatMap(templatesOf), theirs.codeTemplates);
  return { config, known };
}

/** Accept the older id-list form of the baseline (no revisions). */
export function knownFrom(raw: unknown): Known | undefined {
  if (!isObj(raw as Json)) return undefined;
  const r = raw as Record<string, unknown>;
  const map = (v: unknown): Record<string, number | null> =>
    Array.isArray(v) ? Object.fromEntries(v.map((id) => [String(id), null])) : ((v ?? {}) as Record<string, number | null>);
  return {
    channels: map(r['channels']),
    libraries: map(r['libraries']),
    codeTemplates: map(r['codeTemplates']),
    globalScripts: typeof r['globalScripts'] === 'string' ? r['globalScripts'] : undefined,
  };
}

/**
 * The baseline after a push: resources the push wrote take the server's new
 * revision, created ones join, deleted ones leave; everything else keeps its
 * old baseline, so a colleague's unpulled change still reads as a conflict.
 */
export function knownAfterPush(known: Known, applied: Change[], touched: Set<string>, fresh: CanonicalConfig): Known {
  const now = resourceIds(fresh);
  const next: Known = {
    channels: { ...known.channels },
    libraries: { ...known.libraries },
    codeTemplates: { ...known.codeTemplates },
    globalScripts: known.globalScripts,
  };
  const key = { channel: 'channels', library: 'libraries', codeTemplate: 'codeTemplates' } as const;
  for (const c of applied) {
    if (c.kind === 'globalScripts') {
      next.globalScripts = now.globalScripts;
    } else if (c.op === 'delete') {
      delete next[key[c.kind]][c.id];
    }
  }
  for (const k of ['channels', 'libraries', 'codeTemplates'] as const) {
    for (const id of touched) if (id in now[k]) next[k][id] = now[k][id]!;
  }
  return next;
}

/** The server-configuration sections scoped push handles. */
const HANDLED = new Set(['channels', 'codeTemplateLibraries', 'globalScripts', 'date']);

function selectedBy(names: string[] | undefined, what: string, local: Obj[], remote: Obj[]): (o: Obj) => boolean {
  if (names === undefined) return () => true;
  const known = [...local, ...remote];
  for (const n of names) {
    if (!known.some((o) => nameOf(o) === n || idOf(o) === n)) throw new Error(`no ${what} named "${n}" in the tree or on the server`);
  }
  return (o) => names.includes(nameOf(o)) || names.includes(idOf(o));
}

/**
 * With --library, the library list sent mixes the tree's in-scope libraries
 * with the server's others, so a template moved across that boundary would end
 * up in two libraries or in none. Refuse instead.
 */
function assertNoMovesAcrossScope(ll: Obj[], rl: Obj[], inScope: (o: Obj) => boolean): void {
  const owner = (libs: Obj[]) => new Map(libs.flatMap((l) => templatesOf(l).map((t) => [idOf(t), l] as const)));
  const localOwner = owner(ll);
  for (const [id, r] of owner(rl)) {
    const l = localOwner.get(id);
    if (l && idOf(l) !== idOf(r) && inScope(l) !== inScope(r)) {
      throw new Error(
        `code template "${nameOf(templatesOf(l).find((t) => idOf(t) === id)!)}" moved from "${nameOf(r)}" to "${nameOf(l)}"; include both with --library`,
      );
    }
  }
}

/**
 * Libraries whose tree copy matched the server before a push. The library-list
 * PUT bumps every library's revision; copying the new revision into these is
 * safe, but copying it into a stale library would hide a real conflict.
 */
export function librariesInSync(local: CanonicalConfig, remote: CanonicalConfig): string[] {
  const rl = new Map(librariesOf(remote).map((l) => [idOf(l), l]));
  return librariesOf(local)
    .filter((l) => {
      const r = rl.get(idOf(l));
      return r !== undefined && revisionOf(r) === revisionOf(l) && same(libraryShape(l), libraryShape(r));
    })
    .map(idOf);
}

/** Channels a library's code is available to, per its include/enable/disable settings. */
export function channelsUsing(lib: Obj, allChannelIds: string[]): string[] {
  const ids = (v: Json | undefined): string[] =>
    isObj(v) ? (Array.isArray(v['string']) ? v['string'] : v['string'] != null ? [v['string']] : []).map(String) : [];
  if (lib['includeNewChannels'] === true) {
    const disabled = new Set(ids(lib['disabledChannelIds']));
    return allChannelIds.filter((id) => !disabled.has(id));
  }
  const enabled = new Set(ids(lib['enabledChannelIds']));
  return allChannelIds.filter((id) => enabled.has(id));
}

/** Groups of `items` sharing a key, for the keys held more than once. */
function duplicates(items: Obj[], key: (o: Obj) => string): Array<[string, Obj[]]> {
  const groups = new Map<string, Obj[]>();
  for (const o of items) groups.set(key(o), [...(groups.get(key(o)) ?? []), o]);
  return [...groups].filter(([, group]) => group.length > 1);
}

/**
 * A copied channel or library directory keeps its source's id, and every save
 * addresses resources by id, so pushing it would overwrite the original.
 */
function assertUniqueIds(local: CanonicalConfig): void {
  const libs = librariesOf(local);
  const problems = [
    ...duplicates(channelsOf(local), idOf).map(([id, g]) => `channels ${g.map((o) => `"${nameOf(o)}"`).join(', ')} share id ${id}`),
    ...duplicates(libs, idOf).map(([id, g]) => `libraries ${g.map((o) => `"${nameOf(o)}"`).join(', ')} share id ${id}`),
    ...duplicates(libs.flatMap(templatesOf), idOf).map(([id, g]) => `code templates ${g.map((o) => `"${nameOf(o)}"`).join(', ')} share id ${id}`),
  ];
  if (problems.length > 0) {
    throw new Error(`the tree holds duplicate ids (a copied directory keeps its source's id):\n  ${problems.join('\n  ')}\ngive each copy a new id (a UUID) before pushing`);
  }
}

/**
 * `wholeReplace`: the plan is for one PUT of the whole configuration
 * (`--whole-server`, `restore`), not a sequence of per-resource saves.
 */
export function planPush(
  local: CanonicalConfig,
  remote: CanonicalConfig,
  scope: Scope = {},
  known?: Known,
  opts: { wholeReplace?: boolean } = {},
): Plan {
  assertUniqueIds(local);
  const everything = scope.channels === undefined && scope.libraries === undefined && scope.globalScripts === undefined;
  const channelScope = everything || scope.channels !== undefined;
  const libraryScope = everything || scope.libraries !== undefined;
  const changes: Change[] = [];
  const conflicts: string[] = [];
  const deploy = new Set<string>();
  const serverOnly: string[] = [];
  /** A server resource missing from the tree: a planned delete, unless the tree never had it. */
  const missingLocally = (
    kind: 'channel' | 'library' | 'codeTemplate',
    r: Obj,
    label: string,
    baseline?: Record<string, number | null>,
  ): void => {
    const what = `${kind === 'codeTemplate' ? 'code template' : kind} "${label}"`;
    if (baseline && !(idOf(r) in baseline)) {
      serverOnly.push(what);
      return;
    }
    // Deleted locally, but edited on the server since the last pull: the
    // delete would discard someone else's work, so it is a conflict too.
    const pulled = baseline?.[idOf(r)];
    if (pulled != null && revisionOf(r) > pulled) {
      conflicts.push(`${what} changed on the server since the last pull (revision ${revisionOf(r)}, pulled ${pulled}); deleting it would discard that`);
    }
    changes.push({ kind, op: 'delete', id: idOf(r), label });
  };

  // Channels
  if (channelScope) {
    const lc = channelsOf(local);
    const rc = channelsOf(remote);
    const inScope = selectedBy(scope.channels, 'channel', lc, rc);
    const remoteById = new Map(rc.map((c) => [idOf(c), c]));
    const localIds = new Set(lc.map(idOf));
    for (const c of lc.filter(inScope)) {
      const r = remoteById.get(idOf(c));
      if (!r) {
        changes.push({ kind: 'channel', op: 'create', id: idOf(c), label: nameOf(c) });
      } else if (!same(stripVolatile(c), stripVolatile(r))) {
        changes.push({ kind: 'channel', op: 'update', id: idOf(c), label: nameOf(c) });
        if (revisionOf(r) > revisionOf(c)) conflicts.push(`channel "${nameOf(c)}" (server revision ${revisionOf(r)}, tree ${revisionOf(c)})`);
      } else {
        continue;
      }
      deploy.add(idOf(c));
    }
    for (const r of rc.filter(inScope)) {
      if (!localIds.has(idOf(r))) missingLocally('channel', r, nameOf(r), known?.channels);
    }
  }

  // The channels as they will be after this push: the server's, minus planned
  // deletes, with the tree's copy where the push writes one. Redeploys are
  // computed from these, so a channel created on the server since the pull,
  // or outside --channel, still gets a changed library's new code.
  const deletedChannels = new Set(changes.filter((c) => c.kind === 'channel' && c.op === 'delete').map((c) => c.id));
  const writtenChannels = new Set(changes.filter((c) => c.kind === 'channel' && c.op !== 'delete').map((c) => c.id));
  const effective = new Map<string, Obj>();
  for (const r of channelsOf(remote)) if (!deletedChannels.has(idOf(r))) effective.set(idOf(r), r);
  for (const l of channelsOf(local)) if (writtenChannels.has(idOf(l))) effective.set(idOf(l), l);
  // A saved channel may not take a name another channel holds, on the server
  // now or after the push (a tree channel beside a same-named server channel
  // with another id, as when servers were set up separately). Saves run before
  // deletes and one at a time, so a name freed by a delete or rename in the
  // same push is still taken when the save runs. Case-insensitive, to be safe.
  // A whole replace lands at once, so only the result must be free of clashes.
  // Only a save that introduces a name (a new channel or a rename) is checked:
  // two channels that already share a name on the server (Mirth allows
  // "Lab Feed" beside "LAB FEED") can still each be updated.
  const nameKey = (c: Obj) => nameOf(c).toLowerCase();
  const remoteNames = new Map(channelsOf(remote).map((c) => [idOf(c), nameKey(c)]));
  const introducesName = (c: Obj) => writtenChannels.has(idOf(c)) && remoteNames.get(idOf(c)) !== nameKey(c);
  const during = opts.wholeReplace ? [] : channelsOf(remote);
  const holders = [...new Map([...during, ...effective.values()].map((c) => [`${idOf(c)}\n${nameKey(c)}`, c])).values()];
  const clashes = duplicates(holders, nameKey).filter(([, g]) => g.some(introducesName));
  if (clashes.length > 0) {
    throw new Error(
      `the push would save a channel under a name another channel holds:\n  ` +
        clashes.map(([, g]) => `"${nameOf(g[0]!)}": ids ${[...new Set(g.map(idOf))].join(', ')}`).join('\n  ') +
        `\nrename one of them, or delete or rename the other in a push of its own first`,
    );
  }

  // Code templates and libraries
  if (libraryScope) {
    const ll = librariesOf(local);
    const rl = librariesOf(remote);
    const inScope = selectedBy(scope.libraries, 'library', ll, rl);
    if (scope.libraries !== undefined) assertNoMovesAcrossScope(ll, rl, inScope);
    const remoteLibById = new Map(rl.map((l) => [idOf(l), l]));
    const remoteTemplates = new Map(rl.flatMap((l) => templatesOf(l).map((t) => [idOf(t), t] as const)));
    const localTemplateIds = new Set(ll.flatMap((l) => templatesOf(l).map(idOf)));
    const deletedTemplateIds = new Set([...remoteTemplates.keys()].filter(id =>
      !localTemplateIds.has(id) && (!known || id in known.codeTemplates)));
    const allChannelIds = [...effective.keys()];

    for (const lib of ll.filter(inScope)) {
      const r = remoteLibById.get(idOf(lib));
      let touched = false;
      const effectiveLib = r && !opts.wholeReplace ? withRetainedMembers(lib, r, localTemplateIds, deletedTemplateIds) : lib;
      if (!r || !same(libraryShape(effectiveLib), libraryShape(r))) {
        changes.push({ kind: 'library', op: r ? 'update' : 'create', id: idOf(lib), label: nameOf(lib) });
        touched = true;
        if (r && revisionOf(r) > revisionOf(lib)) conflicts.push(`library "${nameOf(lib)}" (server revision ${revisionOf(r)}, tree ${revisionOf(lib)})`);
      }
      for (const t of templatesOf(lib)) {
        const rt = remoteTemplates.get(idOf(t));
        const label = `${nameOf(lib)}/${nameOf(t)}`;
        if (!rt) {
          changes.push({ kind: 'codeTemplate', op: 'create', id: idOf(t), label });
        } else if (!same(stripVolatile(t), stripVolatile(rt))) {
          changes.push({ kind: 'codeTemplate', op: 'update', id: idOf(t), label });
          if (revisionOf(rt) > revisionOf(t)) conflicts.push(`code template "${label}" (server revision ${revisionOf(rt)}, tree ${revisionOf(t)})`);
        } else {
          continue;
        }
        touched = true;
      }
      // Channels using it before or after the push both need a redeploy: one
      // losing access to the library must stop running its old code too.
      if (touched) {
        for (const id of channelsUsing(lib, allChannelIds)) deploy.add(id);
        if (r) for (const id of channelsUsing(r, allChannelIds)) deploy.add(id);
      }
    }
    for (const r of rl.filter(inScope)) {
      if (!ll.some((l) => idOf(l) === idOf(r))) {
        if (!opts.wholeReplace && known && idOf(r) in known.libraries && templatesOf(r).some(t => !localTemplateIds.has(idOf(t)) && !(idOf(t) in known.codeTemplates))) {
          throw new Error(`cannot delete library "${nameOf(r)}": it contains server-only code templates; pull and review their membership first`);
        }
        const before = changes.length;
        missingLocally('library', r, nameOf(r), known?.libraries);
        if (changes.length > before) for (const id of channelsUsing(r, allChannelIds)) deploy.add(id);
      }
      for (const t of templatesOf(r)) {
        if (!localTemplateIds.has(idOf(t))) missingLocally('codeTemplate', t, `${nameOf(r)}/${nameOf(t)}`, known?.codeTemplates);
      }
    }
  }

  // Global scripts
  if ((everything || scope.globalScripts === true) && !same(local['globalScripts'], remote['globalScripts'])) {
    changes.push({ kind: 'globalScripts', op: 'update', id: 'globalScripts', label: 'global scripts' });
    // No revision to compare, so compare against the hash taken at the last sync.
    if (known?.globalScripts && hashGlobalScripts(remote) !== known.globalScripts) {
      conflicts.push('global scripts changed on the server since the last pull');
    }
  }

  const notPushed = everything
    ? [...new Set([...Object.keys(local), ...Object.keys(remote)])]
        .filter((k) => !HANDLED.has(k) && !k.startsWith('@') && !(k === 'configurationMap' ? sameConfigMap(local, remote) : same(local[k], remote[k])))
        .sort()
    : [];

  // Only channels that will exist after the push can be deployed.
  const disabledIds = [...effective.values()].filter((c) => !channelEnabled(c)).map(idOf);
  const disabled = new Set(disabledIds);
  const existing = [...deploy].filter((id) => effective.has(id));

  return {
    changes,
    conflicts,
    serverOnly,
    notPushed,
    deployIds: existing.filter((id) => !disabled.has(id)),
    deployDisabledIds: existing.filter((id) => disabled.has(id)),
    channelIds: [...effective.keys()],
    disabledIds,
  };
}

/**
 * The full library list to send when the plan has library changes (Mirth only
 * replaces the whole list): the tree's version of each library in scope and the
 * server's version of the rest, so a scoped push never touches other libraries.
 */
export function librariesToSend(local: CanonicalConfig, remote: CanonicalConfig, scope: Scope, plan: Plan): Obj[] {
  const ll = librariesOf(local);
  const rl = librariesOf(remote);
  const inScope =
    scope.libraries === undefined ? () => true : (o: Obj) => scope.libraries!.includes(nameOf(o)) || scope.libraries!.includes(idOf(o));
  // Start from the server's list: a library leaves it only through a planned
  // (and approved) delete, so one created on the server since the pull survives.
  const deleted = new Set(plan.changes.filter((c) => c.kind === 'library' && c.op === 'delete').map((c) => c.id));
  const deletedTemplates = new Set(plan.changes.filter(c => c.kind === 'codeTemplate' && c.op === 'delete').map(c => c.id));
  const localTemplateIds = new Set(ll.flatMap(templatesOf).map(idOf));
  const localById = new Map(ll.map((l) => [idOf(l), l]));
  const out: Obj[] = [];
  for (const r of rl) {
    if (deleted.has(idOf(r))) {
      if (templatesOf(r).some(t => !localTemplateIds.has(idOf(t)) && !deletedTemplates.has(idOf(t)))) {
        throw new Error(`cannot delete library "${nameOf(r)}": it contains server-only code templates; pull and review their membership first`);
      }
      continue;
    }
    const l = localById.get(idOf(r));
    out.push(l && inScope(l) ? withRetainedMembers(l, r, localTemplateIds, deletedTemplates) : r);
  }
  for (const l of ll) if (inScope(l) && !rl.some((r) => idOf(r) === idOf(l))) out.push(l);
  return out;
}

/**
 * Planned resources whose server copy changed between `before` (what the plan
 * was made from) and `after`. Run after the confirmation prompt: an edit made
 * in the Administrator while it was open must not be overwritten.
 */
export function changedSince(plan: Plan, before: CanonicalConfig, after: CanonicalConfig): string[] {
  const out: string[] = [];
  const libs = (c: CanonicalConfig) => new Map(librariesOf(c).map((l) => [idOf(l), l]));
  const [lb, la] = [libs(before), libs(after)];
  for (const c of plan.changes) {
    let a: Obj | undefined;
    let b: Obj | undefined;
    if (c.kind === 'channel') [b, a] = [findChannel(before, c.id), findChannel(after, c.id)];
    else if (c.kind === 'codeTemplate') [b, a] = [findTemplate(before, c.id), findTemplate(after, c.id)];
    else if (c.kind === 'library') [b, a] = [lb.get(c.id), la.get(c.id)];
    else if (!same(before['globalScripts'], after['globalScripts'])) out.push('global scripts');
    if (c.kind === 'globalScripts') continue;
    if (resourceChanged(c.kind, b, a)) out.push(`${c.kind} "${c.label}"`);
  }
  // The library-list save replaces every library, not just the planned ones:
  // any library added, removed or changed meanwhile would be reverted.
  if (plan.changes.some((c) => c.kind === 'library')) {
    if (lb.size !== la.size || [...lb].some(([id, l]) => resourceChanged('library', l, la.get(id)))) {
      out.push('code template libraries (the library list is saved as a whole)');
    }
  }
  return [...new Set(out)];
}

/** A revision can reset or stay unchanged, so compare the content too. */
export function resourceChanged(kind: Change['kind'], before: Obj | undefined, after: Obj | undefined): boolean {
  if (!before || !after) return before !== after;
  const shape = kind === 'library' ? libraryShape : stripVolatile;
  return revisionOf(before) !== revisionOf(after) || !same(shape(before), shape(after));
}

/** What `resourceChanged` compares: the revision and the content without its volatile fields. */
export function resourceState(kind: Change['kind'], o: Obj | undefined): Json {
  if (!o) return null;
  return { revision: revisionOf(o), content: (kind === 'library' ? libraryShape : stripVolatile)(o) };
}

/** Two server configurations hold the same data (ignoring the export `date`, which every GET changes). */
export function sameServerConfig(a: CanonicalConfig, b: CanonicalConfig): boolean {
  const { date: _a, ...ra } = a;
  const { date: _b, ...rb } = b;
  return same(ra as Json, rb as Json);
}

/** Only adopt a save's revision while the server still holds the content sent. */
export function savedChangeMatches(change: Change, local: CanonicalConfig, remote: CanonicalConfig): boolean {
  if (change.kind === 'globalScripts') return same(local['globalScripts'], remote['globalScripts']);
  const find = (config: CanonicalConfig): Obj | undefined => change.kind === 'channel'
    ? findChannel(config, change.id)
    : change.kind === 'codeTemplate'
      ? findTemplate(config, change.id)
      : librariesOf(config).find(l => idOf(l) === change.id);
  const after = find(remote);
  if (change.op === 'delete') return after === undefined;
  const sent = find(local);
  if (!sent || !after) return false;
  const shape = change.kind === 'library' ? libraryShape : stripVolatile;
  return same(shape(sent), shape(after));
}

/** Find a code template by id in a config. */
export function findTemplate(c: CanonicalConfig, id: string): Obj | undefined {
  for (const lib of librariesOf(c)) for (const t of templatesOf(lib)) if (idOf(t) === id) return t;
  return undefined;
}

/** Find a channel by id in a config. */
export function findChannel(c: CanonicalConfig, id: string): Obj | undefined {
  return channelsOf(c).find((ch) => idOf(ch) === id);
}
