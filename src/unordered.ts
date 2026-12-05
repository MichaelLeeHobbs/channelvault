/**
 * Fields Mirth holds in unordered Java collections, so their order changes
 * from one read to the next (after a restart, seen on 4.5.2) while the
 * content does not. Each is sorted where it is read, so the tree and every
 * comparison see one order. Only the fields listed here: most of Mirth's
 * lists (destinations, steps, a library's templates) are ordered.
 *
 * Works on both shapes: the live API's (`@name`) and an XML backup's (`@_name`).
 */
import { elementsOf } from './client/shape.js';
import type { CanonicalConfig, Json } from './types.js';

type Obj = Record<string, Json>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Code-unit order: written to files, so it must not depend on the locale or ICU version. */
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `template` with `contextSet.delegate.contextType` (a Set<ContextType>) sorted by name. */
export function withSortedContexts<T extends Record<string, unknown>>(template: T): T {
  const set = template['contextSet'];
  const delegate = isObj(set) ? set['delegate'] : undefined;
  const types = isObj(delegate) ? delegate['contextType'] : undefined;
  if (!isObj(set) || !isObj(delegate) || !Array.isArray(types)) return template;
  const sorted = [...types].sort((a, b) => byText(String(a), String(b)));
  return { ...template, contextSet: { ...set, delegate: { ...delegate, contextType: sorted } } };
}

const DATA_PRUNER = 'Data Pruner';

const propertyName = (p: Json): string => {
  const name = isObj(p) ? (p['@name'] ?? p['@_name']) : undefined;
  return typeof name === 'string' ? name : '';
};

/** A plugin's entry in `pluginProperties` (a Map<String, Properties>) with its properties sorted by name. */
function withSortedProperties(entry: Obj): Obj {
  const properties = entry['properties'];
  const items = isObj(properties) ? properties['property'] : undefined;
  if (!isObj(properties) || !Array.isArray(items)) return entry;
  return { ...entry, properties: { ...properties, property: [...items].sort((a, b) => byText(propertyName(a), propertyName(b))) } };
}

/**
 * `config` with every listed unordered field sorted: each code template's
 * context types, and the Data Pruner's plugin properties (a
 * java.util.Properties, which is a Hashtable).
 */
export function withSortedSets(config: CanonicalConfig): CanonicalConfig {
  const out: CanonicalConfig = { ...config };
  const libraries = config['codeTemplateLibraries'];
  if (isObj(libraries) && libraries['codeTemplateLibrary'] != null) {
    const sortLibrary = (lib: Json): Json => {
      if (!isObj(lib) || !isObj(lib['codeTemplates'])) return lib;
      const holder = lib['codeTemplates'];
      const templates = holder['codeTemplate'];
      if (templates == null) return lib;
      const sorted = Array.isArray(templates)
        ? templates.map((t) => (isObj(t) ? withSortedContexts(t) : t))
        : isObj(templates) ? withSortedContexts(templates) : templates;
      return { ...lib, codeTemplates: { ...holder, codeTemplate: sorted } };
    };
    const list = libraries['codeTemplateLibrary'];
    out['codeTemplateLibraries'] = { ...libraries, codeTemplateLibrary: Array.isArray(list) ? list.map(sortLibrary) : sortLibrary(list) };
  }
  const plugins = config['pluginProperties'];
  if (isObj(plugins) && plugins['entry'] != null) {
    const sortEntry = (e: Json): Json => (isObj(e) && elementsOf(e['string']).includes(DATA_PRUNER) ? withSortedProperties(e) : e);
    const entries = plugins['entry'];
    out['pluginProperties'] = { ...plugins, entry: Array.isArray(entries) ? entries.map(sortEntry) : sortEntry(entries) };
  }
  return out;
}
