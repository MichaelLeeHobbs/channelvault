/**
 * Each channel's copy of its links (`exportData.channelTags`, `dependentIds`,
 * `dependencyIds`) in GET /server/configuration follows Mirth's channel cache,
 * not the server's lists: Mirth writes them onto the cached channel only when
 * it reads that channel through /channels (Channel.clone() shares exportData),
 * so after a restart every channel exports without them, and a full export
 * holds each channel's links as of its last read (seen on 4.5.2). The
 * server-level `channelTags` and `channelDependencies` lists are read fresh,
 * so the copies are rebuilt from them in the shape and order Mirth writes
 * them (ChannelServlet.addExportData).
 */
import type { CanonicalConfig, Json } from '../types.js';
import { elementsOf } from './shape.js';

type Obj = Record<string, Json>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Mirth's order for a channel's links, after its metadata. */
const LINKS = ['dependentIds', 'dependencyIds', 'channelTags'] as const;

type Links = Partial<Record<(typeof LINKS)[number], Json>>;

const javaStringHash = (s: string): number => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return h;
};

/**
 * `values` in the order a java.util.HashSet filled from them iterates (Java 8
 * and later): by bucket, then by insertion within a bucket. Mirth collects a
 * channel's dependency ids into one, and writes them in that order. Java
 * widens the table or builds a tree bin once 8 ids share a bucket, which this
 * does not follow; with UUID ids that does not happen in practice.
 */
export function javaHashSetOrder(values: readonly string[]): string[] {
  const unique = [...new Set(values)];
  let capacity = 16;
  while (unique.length > capacity * 0.75) capacity *= 2;
  const bucket = (s: string): number => {
    const h = javaStringHash(s);
    return (h ^ (h >>> 16)) & (capacity - 1);
  };
  return unique
    .map((value, index) => ({ value, index, bucket: bucket(value) }))
    .sort((a, b) => a.bucket - b.bucket || a.index - b.index)
    .map((x) => x.value);
}

/** A string set in Mirth's JSON: `null` when empty, a lone item bare. */
const stringSet = (ids: string[]): Json => (ids.length === 0 ? null : { string: ids.length === 1 ? ids[0]! : ids });

const listOf = (config: CanonicalConfig, key: string, item: string): Obj[] =>
  elementsOf(isObj(config[key]) ? config[key][item] : undefined).filter(isObj);

/** `config` with every channel's tag and dependency links taken from the server-level lists. */
export function withDerivedChannelLinks(config: CanonicalConfig): CanonicalConfig {
  const hasTags = 'channelTags' in config;
  const hasDependencies = 'channelDependencies' in config;
  if (!hasTags && !hasDependencies) return config;
  const tags = listOf(config, 'channelTags', 'channelTag');
  const pairs = listOf(config, 'channelDependencies', 'channelDependency').filter(
    (p) => typeof p['dependentId'] === 'string' && typeof p['dependencyId'] === 'string',
  ) as Array<Obj & { dependentId: string; dependencyId: string }>;
  const out = structuredClone(config);
  const channels = isObj(out['channels']) ? elementsOf(out['channels']['channel']).filter(isObj) : [];
  for (const channel of channels) {
    const exportData = channel['exportData'];
    if (!isObj(exportData)) continue;
    const id = channel['id'];
    const links: Links = {};
    for (const key of LINKS) if (key in exportData) links[key] = exportData[key]!;
    if (hasDependencies) {
      links.dependentIds = stringSet(javaHashSetOrder(pairs.filter((p) => p.dependencyId === id).map((p) => p.dependentId)));
      links.dependencyIds = stringSet(javaHashSetOrder(pairs.filter((p) => p.dependentId === id).map((p) => p.dependencyId)));
    }
    if (hasTags) {
      const mine = tags.filter((t) => elementsOf(isObj(t['channelIds']) ? t['channelIds']['string'] : undefined).includes(id));
      links.channelTags = mine.length === 0 ? null : { channelTag: structuredClone(mine.length === 1 ? mine[0]! : mine) };
    }
    const rebuilt: Obj = Object.fromEntries(Object.entries(exportData).filter(([k]) => !(LINKS as readonly string[]).includes(k)));
    for (const key of LINKS) if (key in links) rebuilt[key] = links[key]!;
    channel['exportData'] = rebuilt;
  }
  return out;
}
