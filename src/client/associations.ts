/**
 * Each channel's copy of its tags (`exportData.channelTags`) in GET
 * /server/configuration follows Mirth's cache, not the tags: Mirth includes it
 * only for channels read one at a time since it started, so after a restart
 * every tagged channel exports as untagged, and the copies come back once the
 * Administrator or a push reads the channels again (seen on 4.5.2). The
 * server-level `channelTags` list is complete either way, so the copies are
 * rebuilt from it in the shape and order Mirth writes them.
 */
import type { CanonicalConfig, Json } from '../types.js';
import { elementsOf } from './shape.js';

type Obj = Record<string, Json>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Mirth's order for a channel's links, after its metadata. */
const LINKS = ['dependentIds', 'dependencyIds', 'channelTags'] as const;

/** Holds nothing but `@` attributes, if it is an object at all. */
const isEmpty = (v: Json | undefined): boolean => v == null || v === '' || (isObj(v) && Object.keys(v).every((k) => k.startsWith('@')));

/**
 * `config` with every channel's tag copy taken from the server-level list.
 * When the server holds no channel dependencies, each channel's dependency
 * links are `null`, as a full export writes them; real dependency links are
 * left as exported.
 */
export function withDerivedChannelTags(config: CanonicalConfig): CanonicalConfig {
  // A Mirth version without channel tags.
  if (!('channelTags' in config)) return config;
  const tags = elementsOf(isObj(config['channelTags']) ? config['channelTags']['channelTag'] : undefined).filter(isObj);
  const noDependencies = 'channelDependencies' in config && isEmpty(config['channelDependencies']);
  const out = structuredClone(config);
  const channels = isObj(out['channels']) ? elementsOf(out['channels']['channel']).filter(isObj) : [];
  for (const channel of channels) {
    const exportData = channel['exportData'];
    if (!isObj(exportData)) continue;
    const mine = tags.filter((t) => elementsOf(isObj(t['channelIds']) ? t['channelIds']['string'] : undefined).includes(channel['id']));
    const links: Partial<Record<(typeof LINKS)[number], Json>> = {};
    for (const key of LINKS) if (key in exportData) links[key] = exportData[key]!;
    if (noDependencies) {
      links.dependentIds = null;
      links.dependencyIds = null;
    }
    links.channelTags = mine.length === 0 ? null : { channelTag: structuredClone(mine.length === 1 ? mine[0]! : mine) };
    const rebuilt: Obj = Object.fromEntries(Object.entries(exportData).filter(([k]) => !(LINKS as readonly string[]).includes(k)));
    for (const key of LINKS) if (key in links) rebuilt[key] = links[key]!;
    channel['exportData'] = rebuilt;
  }
  return out;
}
