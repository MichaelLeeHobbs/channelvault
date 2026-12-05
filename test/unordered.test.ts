import { describe, expect, it } from 'vitest';

import type { CanonicalConfig, Json } from '../src/types.js';
import { withSortedContexts, withSortedSets } from '../src/unordered.js';

type Obj = Record<string, Json>;

const CONTEXTS = ['SOURCE_RECEIVER', 'DESTINATION_FILTER_TRANSFORMER', 'DESTINATION_DISPATCHER', 'GLOBAL_DEPLOY'];
const SORTED = ['DESTINATION_DISPATCHER', 'DESTINATION_FILTER_TRANSFORMER', 'GLOBAL_DEPLOY', 'SOURCE_RECEIVER'];
const PRUNER = ['enabled', 'archiverOptions', 'archiveEnabled', 'includeAttachments'];

const template = (id: string, contexts: Json): Obj => ({ id, name: id, contextSet: { delegate: { contextType: contexts } }, properties: { type: 'FUNCTION', code: '' } });
const property = (name: string): Obj => ({ '@name': name, $: `${name}-value` });

function config(contexts: string[], pruner: string[]): CanonicalConfig {
  return {
    '@version': '4.5.2',
    channels: { channel: [{
      id: 'c1', name: 'A',
      destinationConnectors: { connector: [{ name: 'Second', metaDataId: 2 }, { name: 'First', metaDataId: 1 }] },
      sourceConnector: { transformer: { elements: { 'com.mirth.connect.plugins.javascriptstep.JavaScriptStep': [{ name: 'z' }, { name: 'a' }] } } },
    }] },
    codeTemplateLibraries: { codeTemplateLibrary: [
      { id: 'l1', name: 'Lib', codeTemplates: { codeTemplate: [template('zeta', contexts), template('alpha', contexts)] } },
      { id: 'l2', name: 'Lone', codeTemplates: { codeTemplate: template('only', contexts) } },
    ] },
    pluginProperties: { entry: [
      { string: 'Data Pruner', properties: { property: pruner.map(property) } },
      { string: 'Other Plugin', properties: { property: ['b', 'a'].map(property) } },
    ] },
  };
}

const templatesIn = (c: CanonicalConfig, lib: number): Json => ((c['codeTemplateLibraries'] as { codeTemplateLibrary: Obj[] }).codeTemplateLibrary[lib]!['codeTemplates'] as Obj)['codeTemplate']!;
const contextsOf = (t: Json): Json => ((t as Obj)['contextSet'] as { delegate: Obj }).delegate['contextType']!;
const propertyNames = (c: CanonicalConfig, entry: number): string[] =>
  ((((c['pluginProperties'] as { entry: Obj[] }).entry[entry]!['properties'] as Obj)['property']) as Obj[]).map((p) => String(p['@name'] ?? p['@_name']));

describe('withSortedSets', () => {
  it('gives two reads that differ only in the order of the unordered fields the same config, byte for byte', () => {
    const a = withSortedSets(config(CONTEXTS, PRUNER));
    const b = withSortedSets(config([...CONTEXTS].reverse(), [...PRUNER].reverse()));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(contextsOf((templatesIn(a, 0) as Obj[])[0]!)).toEqual(SORTED);
    expect(contextsOf(templatesIn(a, 1))).toEqual(SORTED);
    expect(propertyNames(a, 0)).toEqual(['archiveEnabled', 'archiverOptions', 'enabled', 'includeAttachments']);
  });

  it('still tells apart a context or a property added or removed', () => {
    const base = JSON.stringify(withSortedSets(config(CONTEXTS, PRUNER)));
    expect(JSON.stringify(withSortedSets(config(CONTEXTS.slice(1), PRUNER)))).not.toBe(base);
    expect(JSON.stringify(withSortedSets(config([...CONTEXTS, 'CHANNEL_PREPROCESSOR'], PRUNER)))).not.toBe(base);
    expect(JSON.stringify(withSortedSets(config(CONTEXTS, PRUNER.slice(1))))).not.toBe(base);
    expect(JSON.stringify(withSortedSets(config(CONTEXTS, [...PRUNER, 'pruneEvents'])))).not.toBe(base);
  });

  it('never reorders an ordered list: destinations, steps, a library\'s templates, other plugins\' properties', () => {
    const input = config(CONTEXTS, PRUNER);
    const out = withSortedSets(input);
    expect(out['channels']).toEqual(input['channels']);
    expect((templatesIn(out, 0) as Obj[]).map((t) => t['id'])).toEqual(['zeta', 'alpha']);
    expect(propertyNames(out, 1)).toEqual(['b', 'a']);
  });

  it('sorts an XML backup\'s shape the same way', () => {
    const xmlShaped: CanonicalConfig = {
      '@_version': '4.5.2',
      codeTemplateLibraries: { codeTemplateLibrary: [{ id: ['l1'], codeTemplates: { codeTemplate: [template('t', CONTEXTS)] } }] },
      pluginProperties: { entry: [{ string: ['Data Pruner'], properties: { property: PRUNER.map((name) => ({ '#text': name, '@_name': name })) } }] },
    };
    const out = withSortedSets(xmlShaped);
    expect(contextsOf((templatesIn(out, 0) as Obj[])[0]!)).toEqual(SORTED);
    expect(propertyNames(out, 0)).toEqual(['archiveEnabled', 'archiverOptions', 'enabled', 'includeAttachments']);
  });

  it('leaves the input untouched, and a config without these fields as it is', () => {
    const input = config(CONTEXTS, PRUNER);
    const copy = structuredClone(input);
    withSortedSets(input);
    expect(input).toEqual(copy);
    const bare: CanonicalConfig = { '@version': '4.5.2', channels: null, codeTemplateLibraries: null, pluginProperties: '' };
    expect(withSortedSets(bare)).toEqual(bare);
  });
});

describe('withSortedContexts', () => {
  it('sorts by code unit, the same on every locale and ICU version', () => {
    expect(contextsOf(withSortedContexts(template('t', ['b_x', 'B', 'a', 'A'])))).toEqual(['A', 'B', 'a', 'b_x']);
  });

  it('leaves a lone context and a template without contexts as they are', () => {
    expect(withSortedContexts(template('t', 'SOURCE_RECEIVER'))).toEqual(template('t', 'SOURCE_RECEIVER'));
    expect(withSortedContexts({ id: 't' })).toEqual({ id: 't' });
  });
});
