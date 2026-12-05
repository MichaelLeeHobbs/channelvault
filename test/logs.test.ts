import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { ACK_WITHHELD, connectionLogItemsOf, countOf, erroredMessagesOf, eventsOf, RESPONSE_DATA_WITHHELD, serverLogItemsOf, withholdAck } from '../src/client/logs.js';
import { mirthDate } from '../src/client/index.js';
import { atLeast, eventLevels, mapLimit, MAX_LIMIT, parseInterval, parseLimit, parseSince, redactDeep } from '../src/logs.js';
import { redactServerText, scrub, serverTextSecrets } from '../src/secrets/scrub.js';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/logs/${name}`, import.meta.url), 'utf8'));

describe('server log responses', () => {
  it.each(['serverlog.4.5.2.json', 'serverlog.3.12.0.json'])('%s parses oldest first, though Mirth sends newest first', (file) => {
    const items = serverLogItemsOf(fixture(file));
    expect(items.map(i => i.id)).toEqual([...items.map(i => i.id)].sort((a, b) => a - b));
    expect(items[0]).toMatchObject({ level: expect.any(String), date: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} UTC$/), category: expect.any(String) });
  });

  it('an empty buffer is {"list": null}', () => {
    expect(serverLogItemsOf({ list: null })).toEqual([]);
  });

  it('a body without the wrapper is refused rather than read as empty', () => {
    expect(() => serverLogItemsOf({ error: 'x' })).toThrow(/invalid server log response/);
  });
});

describe('connection log responses', () => {
  it('reads the 4.5.2 list, a lone item sent as an object, and an empty "linked-list"', () => {
    const items = connectionLogItemsOf(fixture('connectionlogs.4.5.2.json'));
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ channelName: expect.any(String), connector: expect.stringMatching(/^(Source|Destination):/), event: expect.any(String) });
    expect(connectionLogItemsOf(fixture('connectionlogs.single.4.5.2.json'))).toHaveLength(1);
    expect(connectionLogItemsOf({ 'linked-list': null })).toEqual([]);
  });
});

describe('event responses', () => {
  it.each(['events.4.5.2.json', 'events.3.12.0.json'])('%s: ISO dates, attributes without Mirth\'s trailing newline', (file) => {
    const events = eventsOf(fixture(file));
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.date).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
      for (const v of Object.values(e.attributes)) expect(v ?? '').not.toMatch(/\n$/);
    }
    expect(events.find(e => e.name === 'Login')?.attributes).toEqual({ username: 'admin' });
  });
});

describe('errored messages', () => {
  it('keeps each errored connector\'s error text and drops the message content, which is PHI', () => {
    const json = fixture('messages.error.4.5.2.json') as { list: { message: Array<{ connectorMessages: { entry: { connectorMessage: Record<string, unknown> } } }> } };
    const cm = json.list.message[0]!.connectorMessages.entry.connectorMessage;
    cm.raw = { content: 'PID|1||PHI-MARKER-123^^^MRN||DOE^JANE' };
    cm.sourceMapContent = { content: { entry: { string: ['mrn', 'PHI-MARKER-123'] } } };
    const messages = erroredMessagesOf(json);
    expect(JSON.stringify(messages)).not.toContain('PHI-MARKER');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.receivedDate).toMatch(/Z$/);
    expect(messages[0]!.connectors).toEqual([expect.objectContaining({
      metaDataId: 0, name: 'Source', status: 'ERROR',
      processing: expect.stringContaining('Preprocessor Script error'), postProcessor: expect.stringContaining('Postprocessor Script error'), response: null,
    })]);
  });

  it('reads the older plain-string error fields', () => {
    const json = { list: { message: { messageId: 7, connectorMessages: { entry: { int: 1, connectorMessage: { metaDataId: 1, connectorName: 'To DB', status: 'ERROR', processingError: 'boom' } } } } } };
    expect(erroredMessagesOf(json)[0]!.connectors[0]!.processing).toBe('boom');
  });

  it('marks nothing withheld when no text holds an acknowledgment', () => {
    const json = { list: { message: { messageId: 7, connectorMessages: { entry: { int: 1, connectorMessage: { metaDataId: 1, connectorName: 'To DB', status: 'ERROR', processingError: 'boom' } } } } } };
    expect(erroredMessagesOf(json)[0]!.connectors[0]!.withheld).toEqual([]);
  });

  it('counts are {"long": n}', () => {
    expect(countOf({ long: 4488 }, 'count')).toBe(4488);
    expect(() => countOf({}, 'count')).toThrow(/no count/);
  });
});

describe("a receiver's acknowledgment in error text", () => {
  const FREE_TEXT = 'patient DOE^JOHN DOB 19700101 not found';
  const MSH = 'MSH|^~\\&|RECV-APP|RECV-FAC|SEND-APP|SEND-FAC|20260101000000||ACK^R01|0000000000|P|2.3';
  const MSA = `MSA|AE|0000000000|${FREE_TEXT}`;
  const ERR = `ERR|||207^Application internal error|E||||${FREE_TEXT}`;
  const nack = (join: string) => `NACK sent from receiver. (Error)\n${FREE_TEXT}\n\n${[MSH, MSA, ERR].join(join)}`;
  const messagesWith = (errors: Record<string, string>) => ({ list: { message: { messageId: 1, connectorMessages: { entry: { int: 1, connectorMessage: {
    metaDataId: 1, connectorName: 'To PACS', status: 'ERROR',
    ...Object.fromEntries(Object.entries(errors).map(([kind, text]) => [`${kind}ErrorContent`, { content: text }])),
  } } } } } });
  const leaks = (value: unknown) => /DOE|19700101|MSH|MSA|ERR\||RECV-/.test(JSON.stringify(value));

  it.each(['processing', 'postProcessor', 'response'] as const)('withholds it from %s text by default, keeping Mirth\'s summary line', (kind) => {
    const [connector] = erroredMessagesOf(messagesWith({ [kind]: nack('\n') }))[0]!.connectors;
    expect(connector![kind]).toBe(`NACK sent from receiver. (Error)\n${ACK_WITHHELD}`);
    expect(connector!.withheld).toEqual([kind]);
    expect(leaks(connector)).toBe(false);
  });

  it('withholds segments joined by \\r, with or without the summary line', () => {
    const [connector] = erroredMessagesOf(messagesWith({
      processing: nack('\r'),
      response: [MSH, MSA].join('\r'),
      postProcessor: `Response: ${[MSH, MSA].join('\r')}`,
    }))[0]!.connectors;
    expect(connector).toMatchObject({ processing: `NACK sent from receiver. (Error)\n${ACK_WITHHELD}`, response: ACK_WITHHELD, postProcessor: ACK_WITHHELD });
    expect(connector!.withheld).toEqual(['processing', 'postProcessor', 'response']);
    expect(leaks(connector)).toBe(false);
  });

  it('withholds every line after a summary that carries receiver text on its own line', () => {
    expect(withholdAck(`NACK sent from receiver. (Error) ${FREE_TEXT}`)).toEqual({ text: ACK_WITHHELD, withheld: true });
    expect(withholdAck(`NACK sent from receiver. (Rejected)\r\n${FREE_TEXT}`)).toEqual({ text: `NACK sent from receiver. (Rejected)\n${ACK_WITHHELD}`, withheld: true });
    expect(withholdAck('NACK sent from receiver. (Error)')).toEqual({ text: 'NACK sent from receiver. (Error)', withheld: false });
  });

  it.each([
    ['MSH with another field separator, mid-line', `Error: MSH#^~\\&#RECV#FAC\rPID#1##${FREE_TEXT}`],
    ['a JSON-escaped ACK', `Error sending: {"ack":"MSH|^~\\\\&|RECV|FAC|SEND|FAC|2026||ACK|1|P|2.3\\rMSA|AE|1|${FREE_TEXT}"}`],
    ['an MSH with the v2.7 truncation character, on one line', `Can't parse message beginning MSH|^~\\&#|RECV|FAC|SEND|FAC|2026|${FREE_TEXT}`],
    ['HL7 v2 as XML', `Response: <ACK><MSA><MSA.3>${FREE_TEXT}</MSA.3></MSA></ACK>`],
    ['XML-escaped HL7 v2 as XML', `Response: &lt;MSA.3&gt;${FREE_TEXT}&lt;/MSA.3&gt;`],
    ['a NACK summary wrapped in an exception', `ResponseValidationException: NACK sent from receiver. (Error)\n${FREE_TEXT}`],
    ['a lower-case NACK summary', `nack sent from receiver. (error)\n${FREE_TEXT}`],
    ['a summary whose parenthesis is not an ACK code', `NACK sent from receiver. (${FREE_TEXT})`],
    ['a segment after a form feed', `Response:\fMSA|AE|1|${FREE_TEXT}`],
  ])('withholds all of %s', (_, text) => {
    expect(withholdAck(text)).toEqual({ text: ACK_WITHHELD, withheld: true });
  });

  it.each([
    ["a JavaScript exception", "TypeError: Cannot read property 'length' of undefined (Transformer#3)\n    at Line 12"],
    ['a connection error', 'java.net.ConnectException: Connection refused (Connection refused)\n\tat java.base/sun.nio.ch.Net.connect0(Native Method)'],
    ['a script error that names a segment field', "Error evaluating filter: msg['PID']['PID.5'] is undefined"],
    ['a script error quoting source that reads MSH', "LINE NUMBER: 100\nvar type = msg['MSH']['MSH.9']['MSH.9.1'].toString();"],
  ])('leaves %s as it is', (_, text) => {
    expect(withholdAck(text)).toEqual({ text, withheld: false });
    expect(erroredMessagesOf(messagesWith({ processing: text }))[0]!.connectors[0]).toMatchObject({ processing: text, withheld: [] });
  });

  it('keeps the whole text when the profile opts in', () => {
    const [connector] = erroredMessagesOf(messagesWith({ processing: nack('\r'), response: MSA }), { showAck: true })[0]!.connectors;
    expect(connector).toMatchObject({ processing: nack('\r'), response: MSA, withheld: [] });
  });
});

describe("a destination's response (captured from JavaScript Writers on 4.5.2)", () => {
  type Cm = Record<string, unknown> & { metaDataId: number };
  const captured = () => fixture('messages.jsresponse.4.5.2.json') as { list: { message: { connectorMessages: { entry: Array<{ connectorMessage: Cm }> } } } };
  const byId = (json: unknown, showAck = false) => new Map(erroredMessagesOf(json, { showAck })[0]!.connectors.map(c => [c.metaDataId, c]));
  const responseXml = (message: string, statusMessage = '') =>
    `<response>\n  <status>ERROR</status>\n  <message>${message}</message>\n  <error></error>\n  <statusMessage>${statusMessage}</statusMessage>\n</response>`;
  const withResponse = (content: string, extra: Record<string, unknown> = {}) => ({ list: { message: { messageId: 1, connectorMessages: { entry: { int: 1, connectorMessage: {
    metaDataId: 1, connectorName: 'To API', status: 'ERROR', response: { contentType: 'RESPONSE', content }, ...extra,
  } } } } } });

  it("shows the status message of new Response(ERROR, data, 'reason'), and never its response data", () => {
    const c = byId(captured()).get(2)!;
    expect(c).toMatchObject({ status: 'ERROR', statusMessage: 'status two', responseData: null, processing: null, withheld: [] });
    expect(JSON.stringify(c)).not.toContain('data two');
  });

  it("withholds the reason of new Response(ERROR, 'reason'), which Mirth keeps as response data, unless the profile opts in", () => {
    const withheld = byId(captured()).get(1)!;
    expect(withheld).toMatchObject({ statusMessage: null, responseData: RESPONSE_DATA_WITHHELD, withheld: ['responseData'] });
    expect(JSON.stringify(withheld)).not.toContain('reason one');
    expect(byId(captured(), true).get(1)).toMatchObject({ statusMessage: null, responseData: 'reason one', withheld: [] });
  });

  it('withholds a status message holding HL7 by default, and shows it when the profile opts in', () => {
    const hl7 = 'MSH|^~\\&|RCV|FAC|||20261205||ACK|1|P|2.5\rMSA|AE|1|PATIENT DOE JANE';
    const withheld = byId(captured()).get(4)!;
    expect(withheld).toMatchObject({ statusMessage: ACK_WITHHELD, responseData: null, withheld: ['statusMessage'] });
    expect(JSON.stringify(withheld)).not.toMatch(/DOE|MSA|data four/);
    expect(byId(captured(), true).get(4)).toMatchObject({ statusMessage: hl7, responseData: null, withheld: [] });
  });

  it('never shows response data holding HL7 when there is a status message, even with the profile opted in', () => {
    for (const showAck of [false, true]) {
      const c = byId(captured(), showAck).get(3)!;
      expect(c).toMatchObject({ statusMessage: 'status three', responseData: null });
      expect(JSON.stringify(c)).not.toMatch(/DOE|MSA/);
    }
  });

  it('leaves a destination that throws as it was, with Mirth\'s one-line summary as its status message', () => {
    const c = byId(captured()).get(6)!;
    expect(c.processing).toContain('Error: thrown six');
    expect(c).toMatchObject({ responseData: null, withheld: [] });
    expect(c.statusMessage).toMatch(/^Error evaluating JavaScript Writer \[JavaScriptException: Error: thrown six/);
  });

  it('never copies the message content, the response data or the response error beside the status message', () => {
    const json = captured();
    const text = JSON.stringify(erroredMessagesOf(json));
    expect(text).not.toMatch(/DOE\^JANE|123\^\^\^MRN|data two|data five|<response>|<message>/);
    expect(byId(json).get(5)).toMatchObject({ processing: 'error five', statusMessage: 'status five', responseData: null });
  });

  it("never shows an HTTP-style error body by default, only that it was withheld", () => {
    const body = '{&quot;error&quot;:&quot;patient DOE^JOHN MRN 0042 not found&quot;}';
    const [c] = erroredMessagesOf(withResponse(responseXml(body)))[0]!.connectors;
    expect(c).toMatchObject({ statusMessage: null, responseData: RESPONSE_DATA_WITHHELD, withheld: ['responseData'] });
    expect(JSON.stringify(c)).not.toMatch(/DOE|0042/);
  });

  it('treats an empty error text as none, so the withheld response data still shows', () => {
    const [c] = erroredMessagesOf(withResponse(responseXml('BODY-MARKER'), { responseErrorContent: { content: '' } }))[0]!.connectors;
    expect(c).toMatchObject({ responseData: RESPONSE_DATA_WITHHELD, withheld: ['responseData'] });
  });

  it('reads no response data from a connector with error text, or one that did not error', () => {
    expect(erroredMessagesOf(withResponse(responseXml('BODY-MARKER'), { processingErrorContent: { content: 'boom' } }), { showAck: true })[0]!.connectors[0])
      .toMatchObject({ processing: 'boom', responseData: null });
    expect(erroredMessagesOf(withResponse(responseXml('BODY-MARKER'), { status: 'SENT', processingErrorContent: { content: 'boom' } }), { showAck: true })[0]!.connectors[0])
      .toMatchObject({ responseData: null });
  });

  it.each([
    ['no response at all', undefined],
    ['an empty response', responseXml('', '')],
    ['a blank status message', responseXml('', '   ')],
    ['content that is not a serialized response', 'PID|1||REAL-CONTENT'],
    ['malformed XML', '<response><statusMessage>x</response'],
  ])('gives statusMessage null for %s, and never the raw content', (_, content) => {
    const json = content === undefined
      ? { list: { message: { messageId: 1, connectorMessages: { entry: { int: 1, connectorMessage: { metaDataId: 1, connectorName: 'D', status: 'ERROR' } } } } } }
      : withResponse(content);
    const [c] = erroredMessagesOf(json, { showAck: true })[0]!.connectors;
    expect(c).toMatchObject({ statusMessage: null, responseData: null, withheld: [] });
    expect(JSON.stringify(c)).not.toContain('REAL-CONTENT');
  });
});

describe('options', () => {
  it(`--limit is 1 to ${MAX_LIMIT}, so an agent can't pull a whole buffer into its context`, () => {
    expect(parseLimit(undefined)).toBe(100);
    expect(parseLimit('1000')).toBe(1000);
    for (const bad of ['0', '1001', '-5', '2.5', 'ten']) expect(() => parseLimit(bad)).toThrow(expect.objectContaining({ reason: 'bad-limit' }));
  });

  it('--interval has a 2 s floor', () => {
    expect(parseInterval(undefined)).toBe(5);
    expect(parseInterval('2')).toBe(2);
    expect(() => parseInterval('1.5')).toThrow(expect.objectContaining({ reason: 'bad-interval' }));
    // Node clamps a longer timer to 1 ms, which would poll flat out.
    expect(() => parseInterval('2147484')).toThrow(expect.objectContaining({ reason: 'bad-interval' }));
  });

  it('--since takes a duration or an ISO date, never a future one', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    expect(parseSince('90m', now).toISOString()).toBe('2026-12-01T10:30:00.000Z');
    expect(parseSince('2d', now).toISOString()).toBe('2026-11-29T12:00:00.000Z');
    expect(parseSince('2026-12-01T08:00:00Z', now).toISOString()).toBe('2026-12-01T08:00:00.000Z');
    expect(parseSince('2026-11-30', now).getTime()).toBe(new Date(2026, 10, 30).getTime());
    for (const bad of ['yesterday', '1w', '2026-13-45', '2027-01-01', '999999999d']) expect(() => parseSince(bad, now)).toThrow(expect.objectContaining({ reason: 'bad-since' }));
  });

  it('dates go to Mirth as yyyy-MM-ddTHH:mm:ss.SSS+0000, the only form 3.12 and 4.5.2 accept', () => {
    expect(mirthDate(new Date('2026-12-01T10:30:00Z'))).toBe('2026-12-01T10:30:00.000+0000');
  });

  it('--level is a minimum, and an unknown server level is shown rather than hidden', () => {
    expect(['ERROR', 'WARN', 'INFO', 'DEBUG'].filter(l => atLeast(l, 'WARN'))).toEqual(['ERROR', 'WARN']);
    expect(atLeast('SEVERE', 'ERROR')).toBe(true);
    expect(eventLevels('WARN')).toEqual(['WARNING', 'ERROR']);
    expect(eventLevels('INFO')).toBeUndefined();
  });
});

describe('redacting server text', () => {
  it('scrubs the password whatever its length, and env values of 3 or more characters', () => {
    const secrets = serverTextSecrets('pw', { A: 'x1', B: 'true', C: 'db-secret', D: 'abc' });
    expect([...secrets].sort()).toEqual(['abc', 'db-secret', 'pw']);
  });

  it('scrubs a known value however the text quotes it', () => {
    const secret = 'p&w"d<1>';
    const text = `raw ${secret} json ${JSON.stringify(secret)} xml p&amp;w&quot;d&lt;1&gt; url ${encodeURIComponent(secret)}`;
    expect(scrub(text, [secret])).not.toMatch(/p&w|p&amp;w|p%26w|p\\?"?&?w/);
  });

  it('applies the credential format rules to text no value matches', () => {
    expect(redactServerText('connect failed jdbc:postgresql://svc:Hunter2pw@db/x', [])).not.toContain('Hunter2pw');
  });

  it("redacts configuration-map values in Mirth's restore event, which lists the whole map", () => {
    const text = 'configurationMap={api.token=com.mirth.connect.util.ConfigurationProperty[value=tok-123, comment=], db.url=com.mirth.connect.util.ConfigurationProperty[value=x, comment=the db]}';
    const out = redactServerText(text, []);
    expect(out).not.toContain('tok-123');
    expect(out).toContain('api.token=<redacted>, comment=]');
    expect(out).toContain('[value=<redacted>, comment=the db]');
  });

  it('redacts every string in an item, attribute names and nested connectors included', () => {
    const item = { id: 1, attributes: { 'key s3cret-v': 's3cret-v here' }, connectors: [{ processing: 'with s3cret-v' }] };
    expect(JSON.stringify(redactDeep(item, new Set(['s3cret-v'])))).not.toContain('s3cret-v');
  });

  it("never renames the output's fields or rewrites Mirth's levels and dates when an env value is a common word", () => {
    const item = { id: 1, level: 'ERROR', date: '2026-12-01 10:00:00.000 UTC', status: 'ERROR', message: 'status ERROR in UTC', attributes: { status: 'x' } };
    const out = redactDeep(item, new Set(['status', 'ERROR', 'UTC']));
    expect(Object.keys(out)).toEqual(['id', 'level', 'date', 'status', 'message', 'attributes']);
    expect(out).toMatchObject({ level: 'ERROR', date: '2026-12-01 10:00:00.000 UTC', status: 'ERROR', message: '<redacted> <redacted> in <redacted>' });
    expect(Object.keys(out.attributes)).toEqual(['<redacted>']);
  });

  it("redacts credential-named fields in Java's Type[name=value] form, as Mirth's settings event prints them", () => {
    const text = 'ServerSettings[smtpHost=smtp.example.org,smtpPassword=SmtpPw-Probe-77,smtpPort=,smtpUsername=u]';
    const out = redactServerText(text, []);
    expect(out).not.toContain('SmtpPw-Probe-77');
    expect(out).toBe('ServerSettings[smtpHost=smtp.example.org,smtpPassword=<redacted>,smtpPort=,smtpUsername=u]');
  });

  it('a credential value holding commas is redacted up to the next field, since Java does not escape them', () => {
    expect(redactServerText('S[smtpPassword=first,second,smtpUsername=u]', [])).toBe('S[smtpPassword=<redacted>,smtpUsername=u]');
    expect(redactServerText('S[smtpPassword=a, b]', [])).toBe('S[smtpPassword=<redacted>]');
  });

  it('a harmless field before a credential field does not hide it', () => {
    expect(redactServerText('user=x password=hunter-22', [])).not.toContain('hunter-22');
  });

  it('a short password cannot break the field name the credential rules need', () => {
    const out = redactServerText('S[smtpPassword=SmtpPw-Probe-77]', ['a']);
    expect(out).not.toContain('SmtpPw-Probe-77');
  });
});

describe('mapLimit', () => {
  it('keeps input order and never runs more than the limit at once', async () => {
    let running = 0, peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 0, 6], 3, async (n) => {
      peak = Math.max(peak, ++running);
      await new Promise(r => setTimeout(r, n));
      running--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 0, 60]);
    expect(peak).toBe(3);
  });
});
