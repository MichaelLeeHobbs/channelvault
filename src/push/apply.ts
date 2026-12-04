/**
 * Carry out a push plan against a server, and afterwards copy the server's new
 * revision numbers back into the tree so the next push compares like with like.
 */
import { readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

import type { MirthClientExt } from '../client/index.js';
import { readJson } from '../json.js';
import type { CanonicalConfig, Json } from '../types.js';
import {
  ASSOCIATIONS,
  changedSince,
  findChannel,
  findTemplate,
  librariesInSync,
  librariesOf,
  librariesToSend,
  list,
  planPush,
  resourceChanged,
  type Change,
  type Plan,
  type Scope,
  channelEnabled,
} from './index.js';

type Obj = Record<string, Json>;

export interface ApplyResult {
  applied: Change[];
  /** The change that failed, if any; nothing after it was attempted. */
  failed?: { change: Change; error: string };
  /** Ids whose revision the server now holds (for refreshing the tree). */
  touchedIds: Set<string>;
  /** Actual membership payload, including retained server-only templates. */
  sentLibraries?: Obj[];
}

/** Order matters: templates exist before a library lists them, and leave a library before deletion. */
const ORDER: Array<[Change['kind'], Change['op'][]]> = [
  ['codeTemplate', ['create', 'update']],
  ['library', ['create', 'update', 'delete']],
  ['codeTemplate', ['delete']],
  ['channel', ['create', 'update']],
  ['channel', ['delete']],
  ['globalScripts', ['update']],
];

export async function applyPlan(
  client: MirthClientExt,
  plan: Plan,
  local: CanonicalConfig,
  remote: CanonicalConfig,
  scope: Scope,
  opts: { force?: boolean } = {},
): Promise<ApplyResult> {
  const applied: Change[] = [];
  const touchedIds = new Set<string>();
  let librariesSent = false;
  let sentLibraries: Obj[] | undefined;

  for (const [kind, ops] of ORDER) {
    for (const change of plan.changes.filter((c) => c.kind === kind && ops.includes(c.op))) {
      try {
        if (kind === 'library') {
          // One PUT replaces the whole list and bumps every library's revision.
          if (!librariesSent) {
            const current = await client.getServerConfiguration();
            const moved = changedSince({ ...plan, changes: plan.changes.filter(c => c.kind === 'library') }, remote, current);
            if (!opts.force && moved.length) throw new Error(`changed on the server during the push: ${moved.join(', ')}; pull and try again`);
            const inSync = librariesInSync(local, current);
            const payload = librariesToSend(local, current, scope, plan);
            await client.putCodeTemplateLibraries(payload);
            sentLibraries = payload;
            librariesSent = true;
            // Take the server's new revision only where the tree now holds what
            // was sent; a stale out-of-scope library must keep its old revision
            // so the next push still sees its conflict.
            const sentFromTree = librariesOf(local).filter(
              (l) => scope.libraries === undefined || scope.libraries.includes(String(l['name'])) || scope.libraries.includes(String(l['id'])),
            );
            for (const l of sentFromTree) touchedIds.add(String(l['id']));
            for (const id of inSync) touchedIds.add(id);
          }
        } else if (kind === 'codeTemplate' && change.op === 'delete') {
          await checkTemplate(client, change, remote, opts.force === true);
          await client.deleteCodeTemplate(change.id);
        } else if (kind === 'codeTemplate') {
          await checkTemplate(client, change, remote, opts.force === true);
          await client.putCodeTemplate(findTemplate(local, change.id)!);
        } else if (kind === 'channel' && change.op === 'delete') {
          const current = await client.getChannel(change.id);
          checkResource(change, findChannel(remote, change.id), current, opts.force === true);
          await client.deleteChannel(change.id);
        } else if (kind === 'channel') {
          const before = findChannel(remote, change.id);
          const channel = findChannel(local, change.id)!;
          if (!before || before['name'] !== channel['name']) {
            // Names introduced since planning must not be overwritten either.
            planPush(local, await client.getServerConfiguration(), scope);
          }
          await client.putChannel(
            await withServerAssociations(client, channel, change, before, opts.force === true),
          );
        } else {
          const current = await client.getServerConfiguration();
          if (!opts.force && changedSince({ ...plan, changes: [change] }, remote, current).length) {
            throw new Error('global scripts changed on the server during the push; pull and try again');
          }
          await client.putGlobalScripts(local['globalScripts']);
        }
      } catch (err) {
        return { applied, failed: { change, error: err instanceof Error ? err.message : String(err) }, touchedIds, sentLibraries };
      }
      applied.push(change);
      touchedIds.add(change.id);
    }
  }
  return { applied, touchedIds, sentLibraries };
}

function checkResource(change: Change, before: Obj | undefined, current: Record<string, unknown> | null, force: boolean): void {
  if (!force && resourceChanged(change.kind, before, (current ?? undefined) as Obj | undefined)) {
    throw new Error(`${change.label} changed on the server during the push (revision ${String(current?.['revision'] ?? 'absent')}, planned against ${String(before?.['revision'] ?? 'absent')}); pull and try again`);
  }
}

async function checkTemplate(client: MirthClientExt, change: Change, remote: CanonicalConfig, force: boolean): Promise<void> {
  checkResource(change, findTemplate(remote, change.id), await client.getCodeTemplate(change.id), force);
}

/**
 * Saving a channel replaces its tags with the payload's (Mirth ignores the
 * payload's dependency links), and the tree's copy may be older than the
 * server's tags. Carry the server's current links over; push only syncs the
 * channel itself.
 */
async function withServerAssociations(
  client: MirthClientExt,
  channel: Obj,
  change: Change,
  planned: Obj | undefined,
  force: boolean,
): Promise<Obj> {
  const server = await client.getChannel(String(channel['id']));
  // Last check before the save (Mirth itself does not reject a stale
  // revision): someone saved this channel after the plan was made.
  checkResource(change, planned, server, force);
  if (change.op !== 'update') return channel;
  const serverExport = server?.['exportData'] as Obj | undefined;
  if (!serverExport) return channel;
  const exportData: Obj = { ...((channel['exportData'] as Obj | undefined) ?? {}) };
  for (const key of ASSOCIATIONS) if (key in serverExport) exportData[key] = serverExport[key]!;
  return { ...channel, exportData };
}

export async function deployChannels(
  client: MirthClientExt,
  ids: string[],
  nameOf: (id: string) => string,
  fresh: ReadonlySet<string>,
  readChannel: (id: string) => Promise<Record<string, unknown> | null | undefined>,
): Promise<{ deployed: string[]; skipped: string[]; disabled: string[]; failures: Array<{ name: string; error: string }> }> {
  const deployed: string[] = [];
  const skipped: string[] = [];
  const disabled: string[] = [];
  const failures: Array<{ name: string; error: string }> = [];
  for (const id of ids) {
    try {
      // The preview is only a candidate list. An operator may have taken a
      // channel down while saving, or while a previous channel was deploying.
      if (!fresh.has(id) && !(await client.getDeployedChannelIds()).has(id)) {
        skipped.push(nameOf(id));
        continue;
      }
      // The plan saw the channel as it would be after the push; someone may have disabled it since.
      const channel = await readChannel(id);
      if (!channel) throw new Error('no longer on the server');
      if (!channelEnabled(channel)) {
        disabled.push(nameOf(id));
        continue;
      }
      await client.deployChannel(id);
      deployed.push(nameOf(id));
    } catch (err) {
      failures.push({ name: nameOf(id), error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { deployed, skipped, disabled, failures };
}

// --- refresh revisions in the tree ------------------------------------------

function copyVersionFields(target: Obj, source: Obj | undefined): boolean {
  if (!source) return false;
  let changed = false;
  for (const key of ['revision', 'lastModified'] as const) {
    if (key in source && JSON.stringify(target[key]) !== JSON.stringify(source[key])) {
      target[key] = source[key]!;
      changed = true;
    }
  }
  const tm = (target['exportData'] as Obj | undefined)?.['metadata'] as Obj | undefined;
  const sm = (source['exportData'] as Obj | undefined)?.['metadata'] as Obj | undefined;
  if (tm && sm && 'lastModified' in sm && JSON.stringify(tm['lastModified']) !== JSON.stringify(sm['lastModified'])) {
    tm['lastModified'] = sm['lastModified']!;
    changed = true;
  }
  return changed;
}

async function jsonFiles(dir: string, name: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name, name)).filter((f) => existsSync(f));
}

/**
 * Copy `revision`/`lastModified` from `server` into the tree's JSON for the
 * given ids. Only those fields change; files are rewritten in the format the
 * explode engine uses, so nothing else shows up in git.
 */
export async function refreshRevisions(root: string, server: CanonicalConfig, ids: Set<string>): Promise<void> {
  for (const file of await jsonFiles(path.join(root, 'channels'), 'channel.json')) {
    const json = await readJson<Obj>(file);
    if (ids.has(String(json['id'])) && copyVersionFields(json, findChannel(server, String(json['id'])))) {
      await writeFile(file, JSON.stringify(json, null, 2));
    }
  }
  const serverLibs = new Map(librariesOf(server).map((l) => [String(l['id']), l]));
  for (const file of await jsonFiles(path.join(root, 'codeTemplates'), 'library.json')) {
    const json = await readJson<Obj>(file);
    let changed = ids.has(String(json['id'])) && copyVersionFields(json, serverLibs.get(String(json['id'])));
    const container = json['codeTemplates'] as Obj | undefined;
    for (const t of list(container?.['codeTemplate'])) {
      if (ids.has(String(t['id'])) && copyVersionFields(t, findTemplate(server, String(t['id'])))) changed = true;
    }
    if (changed) await writeFile(file, JSON.stringify(json, null, 2));
  }
}

