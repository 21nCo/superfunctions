import { describe, expect, it } from 'vitest';
import { createR2StorageAdapter, R2RequestError } from './index.js';

function adapterAnswering(body: string, status = 404) {
  return createR2StorageAdapter({
    accountId: 'test-account-id',
    bucket: 'test-bucket',
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
    retry: { baseDelayMs: 0 },
    fetch: async () => new Response(body, { status }),
  });
}

async function abortError(body: string, status?: number): Promise<R2RequestError> {
  const error = await adapterAnswering(body, status).abortMultipartUpload!({ key: 'test-key', uploadId: 'test-upload' })
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(R2RequestError);
  return error as R2RequestError;
}

/** `null`: not certain. `undefined`: not named, which a code in CDATA leaves uncertain too. */
const identifierCases: Array<{ label: string; fields: string; UploadId?: string | null; Key?: string | null; end?: string }> = [
  { label: 'nothing', fields: '' },
  { label: 'both', fields: '<Key>a&amp;b/test.txt</Key><UploadId>test-upload</UploadId>', Key: 'a&b/test.txt', UploadId: 'test-upload' },
  { label: 'values in CDATA', fields: '<Key><![CDATA[a&amp;<b>]]></Key><UploadId>test-<![CDATA[upload]]></UploadId>', Key: 'a&amp;<b>', UploadId: 'test-upload' },
  { label: 'a value around a comment', fields: '<UploadId>test-<!-- <x> -->upload</UploadId>', UploadId: 'test-upload' },
  { label: 'a prefixed tag', fields: '<s3:UploadId>test-upload</s3:UploadId>', Key: null, UploadId: null },
  { label: 'an attribute with ">" in double quotes', fields: '<UploadId note="a>b">test-upload</UploadId>', UploadId: 'test-upload' },
  { label: 'an attribute with ">" in single quotes', fields: `<UploadId note='a>"b'>test-upload</UploadId>`, UploadId: 'test-upload' },
  ...['a & b', 'a&AMP;b', '&nbsp;', '&#X41;', '&#0;', 'a\uFFFDb'].flatMap((value) => [
    { label: `a Key with the unreadable attribute ${JSON.stringify(value)}`, fields: `<Key note="${value}">test-key</Key><UploadId>test-upload</UploadId>`, Key: null, UploadId: 'test-upload' },
    { label: `an UploadId with the unreadable attribute ${JSON.stringify(value)}`, fields: `<Key>test-key</Key><UploadId ok="1" note='${value}'>test-upload</UploadId>`, Key: 'test-key', UploadId: null },
  ]),
  { label: 'attributes with known references', fields: `<Key note="a&amp;b&#38;&#x41;">test-key</Key><UploadId\r\nnote='&lt;]]>&quot;'>test-upload</UploadId>`, Key: 'test-key', UploadId: 'test-upload' },
  { label: 'an unreadable attribute of another field', fields: '<Message note="a & b">test</Message><Key>test-key</Key>', Key: 'test-key' },
  { label: 'the same value twice', fields: '<UploadId>test-upload</UploadId><UploadId>test-upload</UploadId>', UploadId: 'test-upload' },
  { label: 'different values', fields: '<UploadId>test-upload</UploadId><UploadId>test-other</UploadId>', UploadId: null },
  { label: 'a value and an empty one', fields: '<UploadId>test-upload</UploadId><UploadId/>', UploadId: null },
  { label: 'an empty element', fields: '<Key></Key><UploadId/>', Key: null, UploadId: null },
  { label: 'known references', fields: '<Key>&lt;&#38;&#x41;&gt;</Key>', Key: '<&A>' },
  { label: 'an unknown reference', fields: '<Key>a&AMP;b</Key><UploadId>a&nbsp;b</UploadId>', Key: null, UploadId: null },
  { label: 'a bare "&" before a known reference', fields: '<Key>a & b &amp; c</Key>', Key: null },
  { label: 'a reference no character has', fields: '<Key>a&#x110000;b</Key>', Key: null },
  { label: 'a reference split by a comment', fields: '<Key>a&am<!-- -->p;b</Key>', Key: null },
  { label: 'an unreadable value beside a clear one', fields: '<Key>a&AMP;b</Key><Key>a&amp;AMP;b</Key>', Key: null },
  { label: 'text that only looks like a reference', fields: '<Key>a&amp;AMP;b</Key><UploadId><![CDATA[a&AMP;b]]></UploadId>', Key: 'a&AMP;b', UploadId: 'a&AMP;b' },
  { label: 'a replaced character', fields: '<Key>a\uFFFDb</Key><UploadId><![CDATA[a\uFFFDb]]></UploadId>', Key: null, UploadId: null },
  { label: 'a hexadecimal reference with an upper-case X', fields: '<Key>a&#X41;b</Key><UploadId>test&#X2D;upload</UploadId>', Key: null, UploadId: null },
  ...['&#0;', '&#1;', '&#x1F;', '&#xD800;', '&#xFFFE;', '&#65535;'].map((reference) => (
    { label: `${reference}, a character XML does not allow`, fields: `<Key>a${reference}b</Key>`, Key: null }
  )),
  { label: 'written-out characters XML does not allow', fields: '<Key>a\u0001b</Key><UploadId><![CDATA[a\uFFFEb]]></UploadId>', Key: null, UploadId: null },
  { label: 'the first and last characters XML allows', fields: '<Key>&#9;&#10;&#x20;&#xD7FF;&#xE000;&#xFFFD;&#x10000;&#x10FFFF;\t\n\u{1F600}</Key>', Key: '\t\n \uD7FF\uE000\uFFFD\u{10000}\u{10FFFF}\t\n\u{1F600}' },
  ...[['a carriage return', '\r'], ['a carriage return and line feed', '\r\n']].map(([label, end]) => (
    { label: `${label} in text and in CDATA`, fields: `<Key>a${end}b</Key><UploadId><![CDATA[a${end}b]]></UploadId>`, Key: null, UploadId: null }
  )),
  { label: 'a carriage return as a reference', fields: '<Key>a&#13;b</Key><UploadId>a&#xD;\nb</UploadId>', Key: 'a\rb', UploadId: 'a\r\nb' },
  { label: 'a carriage return outside the names', fields: '\r\n<Key>test-key</Key>\r\n', Key: 'test-key' },
  { label: 'a written-out "]]>"', fields: '<Key>a]]>b</Key><UploadId><![CDATA[a]]>]]></UploadId>', Key: null, UploadId: null },
  { label: 'a written-out "]]>" after CDATA', fields: '<Key><![CDATA[a]]>]]>b</Key>', Key: null },
  { label: 'an allowed form of "]]>"', fields: '<Key>a]]&gt;b>c]]</Key><UploadId>a]]<!-- -->>b</UploadId>', Key: 'a]]>b>c]]', UploadId: 'a]]>b' },
  { label: 'an instruction inside the value', fields: '<Key>a<?test-note x?>b</Key>', Key: 'ab' },
  ...['<!-- a -- b -->', '<!-- a --->', '<!-- \u0001 -->', '<?xml version="1.0"?>', '<? note?>', '<!DOCTYPE a>'].map((markup) => (
    { label: `${JSON.stringify(markup)}, which XML does not allow inside the value`, fields: `<Key>a${markup}b</Key>`, Key: null }
  )),
  { label: 'an unknown reference in another field', fields: '<Message>a&AMP;b</Message><Key>test-key</Key>', Key: 'test-key' },
  ...['Bucket', 'BucketName'].flatMap((tag) => [
    { label: `this bucket in ${tag}`, fields: `<${tag}>test-bucket</${tag}><Key>test-key</Key>`, Key: 'test-key' },
    { label: `another bucket in ${tag}`, fields: `<${tag}>test-other</${tag}><Key>test-key</Key>`, Key: null, UploadId: null },
    { label: `a malformed reference to this bucket in ${tag}`, fields: `<${tag}>test&#X2D;bucket</${tag}><Key>test-key</Key>`, Key: null, UploadId: null },
    { label: `an unreadable bucket in ${tag}`, fields: `<${tag}/><Key>test-key</Key>`, Key: null, UploadId: null },
  ]),
  { label: 'two different buckets', fields: '<Bucket>test-bucket</Bucket><BucketName>test-other</BucketName>', Key: null, UploadId: null },
  { label: 'markup inside the value', fields: '<UploadId>test-upload<b/></UploadId>', UploadId: null },
  { label: 'a nested match before another upload', fields: '<Details><UploadId>test-upload</UploadId></Details><UploadId>test-other</UploadId>', UploadId: 'test-other' },
  { label: 'a nested error before another upload', fields: '<Error><UploadId>test-upload</UploadId></Error><UploadId>test-other</UploadId>', UploadId: 'test-other' },
  { label: 'only commented identifiers', fields: '<!--<Key>test-other</Key><UploadId>test-other</UploadId>-->' },
  { label: 'an identifier only in a nested error', fields: '<Error><UploadId>test-other</UploadId></Error>', UploadId: null },
  { label: 'an identifier only in a nested element', fields: '<Details><Key>test-other</Key></Details>', Key: null },
  { label: 'an empty identifier only in a nested element', fields: '<Details><UploadId/></Details>', UploadId: null },
  { label: 'no closing tag', fields: '<UploadId>test-other', Key: null, UploadId: null },
  { label: 'a closing tag with another prefix', fields: '<UploadId>test-other</s3:UploadId>', Key: null, UploadId: null },
  { label: 'an unclosed double quote', fields: '<UploadId note="a>test-other</UploadId>', Key: null, UploadId: null },
  { label: 'an unclosed quote that a later attribute closes', fields: '<UploadId note="a>test-other</UploadId><Details note="b"/>', Key: null, UploadId: null },
  { label: 'an unclosed single quote', fields: `<UploadId note='a>test-other</UploadId>`, Key: null, UploadId: null },
  { label: 'an unclosed quote in another tag', fields: '<Details note="a><UploadId>test-other</UploadId>', Key: null, UploadId: null },
  { label: 'an unfinished comment', fields: '<!-- <UploadId>test-other</UploadId>', Key: null, UploadId: null },
  { label: 'a value cut off', fields: '<UploadId>test-upl', end: '', Key: null, UploadId: null },
  { label: 'a second error after the first', fields: '', end: '</Error><Error><UploadId>test-other</UploadId></Error>', Key: null, UploadId: null },
  { label: 'a second root after a value', fields: '<UploadId>test-upload</UploadId>', end: '</Error><Details/>', Key: null, UploadId: null },
  { label: 'text after the root', fields: '<UploadId>test-upload</UploadId>', end: '</Error>test-other', Key: null, UploadId: null },
  { label: 'CDATA after the root', fields: '', end: '</Error><![CDATA[test-other]]>', Key: null, UploadId: null },
  { label: 'a comment and white space after the root', fields: '<UploadId>test-upload</UploadId>', end: '</Error>\n<!-- end -->\n', UploadId: 'test-upload' },
  { label: 'an answer cut off after a value', fields: '<UploadId>test-upload</UploadId>', end: '', Key: null, UploadId: null },
];

const codes = [['plain', 'NoSuchUpload'], ['CDATA', '<![CDATA[NoSuchUpload]]>']] as const;

describe.each(codes)('identifiers of an S3 error with a %s code', (kind, code) => {
  it.each(identifierCases)('reads $label', async ({ fields, UploadId, Key, end = '</Error>' }) => {
    const error = await abortError(`<?xml version="1.0"?>\n<Error><Code>${code}</Code>${fields}${end}`);
    expect(error.name).toBe('NoSuchUpload');
    const missing = kind === 'CDATA' ? null : undefined;
    expect([error.Key, error.UploadId]).toStrictEqual([Key === undefined ? missing : Key, UploadId === undefined ? missing : UploadId]);
  });

  it('confirms only what it names when the first code is not the plain one', async () => {
    const own = `<Code>${code}</Code><UploadId>test-upload</UploadId>`;
    for (const fields of [`<!--<Code>test-other</Code>-->${own}`, `<Details><Code>test-other</Code></Details>${own}`, `<Code note="a>b">${code}</Code><UploadId>test-upload</UploadId>`]) {
      expect(await abortError(`<Error>${fields}</Error>`), fields).toMatchObject({ name: 'NoSuchUpload', Key: null, UploadId: 'test-upload' });
    }
  });
});

describe.each([
  ['CDATA and a malformed reference', '<![CDATA[NoSuch]]>&#X55;pload'],
  ['a malformed reference in plain text', 'NoSuch&#X55;pload'],
])('identifiers of an S3 error whose code is %s', (_kind, code) => {
  it.each([
    '<Key>test-key</Key>',
    '<UploadId>test-upload</UploadId>',
    '<Key>test-key</Key><UploadId>test-upload</UploadId>',
    '<Bucket>test-bucket</Bucket>',
    '<BucketName>test-bucket</BucketName>',
  ])('names nothing for certain with %s', async (fields) => {
    expect(await abortError(`<Error><Code>${code}</Code>${fields}</Error>`))
      .toMatchObject({ name: 'NoSuchUpload', Key: null, UploadId: null });
  });
});

it('still counts a malformed plain code when the answer names nothing', async () => {
  const error = await abortError('<Error><Code>NoSuch&#X55;pload</Code></Error>');
  expect([error.name, error.Key, error.UploadId]).toStrictEqual(['NoSuchUpload', undefined, undefined]);
});

describe('S3 error fields', () => {
  it('reads the Error element of a wrapped document', async () => {
    const wrapped = await abortError(
      '<Response><UploadId>test-upload</UploadId><Error><Code>NoSuchUpload</Code><UploadId>test-other</UploadId></Error><RequestId>test-request</RequestId></Response>'
    );
    expect(wrapped).toMatchObject({ name: 'NoSuchUpload', UploadId: 'test-other', $metadata: { requestId: 'test-request' } });
  });

  it('names nothing for certain when only an element around the Error holds an identifier', async () => {
    expect(await abortError('<Response><UploadId>test-other</UploadId><Error><Code>NoSuchUpload</Code></Error></Response>'))
      .toMatchObject({ name: 'NoSuchUpload', Key: undefined, UploadId: null });
  });

  it.each(codes)('names nothing for certain without an Error element, with a %s code', async (_kind, code) => {
    expect(await abortError(`<Response><Code>${code}</Code><Key>test-key</Key><UploadId>test-upload</UploadId></Response>`))
      .toMatchObject({ name: 'NoSuchUpload', Key: null, UploadId: null });
    expect(await abortError(`<Response><Code>${code}</Code></Response>`)).toMatchObject({ Key: null, UploadId: null });
  });

  it.each(codes)('never takes the code of an Error from another element, with a %s code', async (_kind, code) => {
    const nested = `<Code>${code}</Code><UploadId>test-other</UploadId>`;
    for (const body of [
      `<Error><Code/><Details>${nested}</Details></Error>`,
      `<Error><Code><![CDATA[]]></Code><Details>${nested}</Details></Error>`,
      `<Error><Details>${nested}</Details></Error>`,
      `<Error><Error>${nested}</Error></Error>`,
      `<Response>${nested}<Error><Code/></Error></Response>`,
    ]) {
      expect((await abortError(body)).name, body).toBe('R2RequestError');
    }
  });

  it.each([
    ['two errors in one root', '<Response><Error><Code>NoSuchUpload</Code></Error><Error><UploadId>test-other</UploadId></Error></Response>'],
    ['another root before the error', '<Details/><Error><Code>NoSuchUpload</Code><UploadId>test-upload</UploadId></Error>'],
  ])('keeps the code but no identifier for %s', async (_label, body) => {
    expect(await abortError(body)).toMatchObject({ name: 'NoSuchUpload', Key: null, UploadId: null });
  });

  it.each(['<Code/><Message/><RequestId/>', '<Code></Code><Message></Message><RequestId></RequestId>'])(
    'treats empty fields as missing: %s',
    async (fields) => {
      const error = await abortError(`<Error>${fields}</Error>`);
      expect(error.name).toBe('R2RequestError');
      expect(error.message).toBe('R2 AbortMultipartUpload failed with HTTP 404');
      expect(error.$metadata).toEqual({ httpStatusCode: 404, requestId: undefined });
    }
  );

  it.each(['<Code/>', '<Code></Code>', '<Code><![CDATA[]]></Code>'])('keeps readable identifiers beside the empty code %s', async (code) => {
    expect(await abortError(`<Error>${code}<Key>test-key</Key><UploadId>test-upload</UploadId></Error>`))
      .toMatchObject({ name: 'R2RequestError', Key: 'test-key', UploadId: 'test-upload' });
  });

  it.each(['', 'not found', '<!doctype html><html><br>Not found</html>'])('gives no code for an answer that is not S3 XML: %j', async (body) => {
    expect((await abortError(body)).name).toBe('R2RequestError');
  });

  it('reports the identifiers of an error inside a 200 completion', async () => {
    const adapter = adapterAnswering('<Error><Code>NoSuchUpload</Code><Key>test-key</Key><UploadId>test-other</UploadId></Error>', 200);
    await expect(
      adapter.completeMultipartUpload!({ key: 'test-key', uploadId: 'test-upload', parts: [{ partNumber: 1, etag: 'test-etag' }] })
    ).rejects.toMatchObject({ name: 'NoSuchUpload', statusCode: 200, Key: 'test-key', UploadId: 'test-other' });
  });

  it.each(['<UploadId>', '<UploadId ', '<UploadId a="', '<UploadId a="b" ', '<!--', '<![CDATA[', '</UploadId '])(
    'reads repeated unfinished %j in linear time',
    async (unfinished) => {
      const fastest = async (bytes: number) => {
        const body = '<Error><Code>NoSuchUpload</Code>' + unfinished.repeat(bytes / unfinished.length);
        let best = Infinity;
        for (let run = 0; run < 5; run += 1) {
          const started = performance.now();
          await abortError(body);
          best = Math.min(best, performance.now() - started);
        }
        return best;
      };
      await fastest(100_000);
      // Eight times the input: about 8x when linear, 64x when quadratic. The
      // added 5 ms keeps timer noise on very fast reads out of the ratio.
      expect(await fastest(1_600_000)).toBeLessThan(24 * (await fastest(200_000)) + 5);
    }
  );
});

describe('S3 answers that are certain only in part', () => {
  const named = '<Key>test-key</Key><UploadId>test-upload</UploadId>';
  const fields = `<Code>NoSuchUpload</Code>${named}`;
  const uncertain = { name: 'NoSuchUpload', Key: null, UploadId: null };
  const certain = { name: 'NoSuchUpload', Key: 'test-key', UploadId: 'test-upload' };

  it.each([
    `<Error xmlns:proxy="urn:proxy"><proxy:Code><![CDATA[NoSuchUpload]]></proxy:Code>${named}</Error>`,
    `<Error xmlns:proxy="urn:proxy">${fields}<proxy:Note/></Error>`,
    `<s3:Error xmlns:s3="urn:s3">${fields}</s3:Error>`,
  ])('names nothing for certain when a field has another prefix than its Error: %s', async (body) => {
    expect(await abortError(body)).toMatchObject(uncertain);
  });

  it.each(['encoding="ISO-8859-1"', "encoding='utf-16'", 'ENCODING = "US-ASCII"', 'encoding="UTF-8-test"', 'encoding=\n"latin1" standalone="yes"'])(
    'names nothing for certain when the declaration says %s',
    async (encoding) => {
      expect(await abortError(`<?xml version="1.0" ${encoding}?>\n<Error>${fields}</Error>`)).toMatchObject(uncertain);
    }
  );

  it.each(['note="&unknown;"', "note='a & b'", 'note="a\uFFFDb"'])('names nothing for certain when the Error tag has the unreadable attribute %s', async (attribute) => {
    expect(await abortError(`<Error ${attribute}>${fields}</Error>`)).toMatchObject(uncertain);
  });

  it('still confirms the ordinary answers of R2 and S3', async () => {
    const r2 = '<Error><Code>NoSuchUpload</Code><Message>The specified multipart upload does not exist.</Message></Error>';
    const s3 = `<Error xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${fields}<RequestId>test-request</RequestId><HostId>test-host</HostId></Error>`;
    for (const declaration of ['', '<?xml version="1.0"?>', '<?xml version="1.0" encoding="UTF-8"?>', "<?xml version='1.0' encoding = 'utf-8' standalone='yes'?>\n"]) {
      const plain = await abortError(declaration + r2);
      expect([plain.name, plain.Key, plain.UploadId], declaration).toStrictEqual(['NoSuchUpload', undefined, undefined]);
      expect(await abortError(declaration + s3), declaration).toMatchObject(certain);
    }
    expect(await abortError(`<s3:Error xmlns:s3="urn:s3">${fields.replace(/<(\/?)/g, '<$1s3:')}</s3:Error>`)).toMatchObject(certain);
  });
});
