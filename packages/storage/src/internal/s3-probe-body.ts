export type ProbeBody = Uint8Array | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

// An S3 error has a few fields, including a key of up to 1,024 bytes before
// XML escaping. Do not buffer an arbitrary response from an endpoint or proxy.
const MAX_PROBE_ERROR_BYTES = 16 * 1024;

/** Collect a small S3 error document within one deadline for the whole body. */
async function readS3ProbeBody(body: ProbeBody): Promise<Uint8Array | undefined> {
  if (body instanceof Uint8Array) return body.byteLength <= MAX_PROBE_ERROR_BYTES ? body : undefined;
  const stream = 'stream' in body ? body.stream() : body;
  const source = 'getReader' in stream ? stream.getReader() : stream[Symbol.asyncIterator]();
  const next = 'read' in source ? () => source.read() : () => source.next();
  async function collect() {
    const bytes = new Uint8Array(MAX_PROBE_ERROR_BYTES);
    let size = 0;
    while (true) {
      const { done, value } = await next();
      if (done) return bytes.subarray(0, size);
      if (value.byteLength > bytes.byteLength - size) return undefined;
      bytes.set(value, size);
      size += value.byteLength;
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: Uint8Array | undefined;
  try {
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), 5000);
    });
    result = await Promise.race([collect(), deadline]);
    return result;
  } finally {
    clearTimeout(timer);
    if ('cancel' in source) {
      // A tee branch can wait for its sibling to be canceled too.
      if (!result) void source.cancel().catch(() => undefined);
      source.releaseLock();
    } else if (!result) {
      if ('destroy' in stream && typeof stream.destroy === 'function') stream.destroy();
      else void source.return?.().catch(() => undefined);
    }
  }
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const XML_REFERENCE = /&(#(?:[xX][0-9a-fA-F]+|\d+)|amp|lt|gt|quot|apos);/g;

export function decodeXml(value: string): string {
  return value.replace(XML_REFERENCE, (match, entity: string) => {
    if (entity.startsWith('#')) {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const codePoint = hex ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    }
    return XML_ENTITIES[entity] ?? match;
  });
}

/** Skip white space and comments. A comment without an end gives no clear answer. */
function skipXmlSpace(xml: string, at: number): number {
  while (at < xml.length) {
    if (xml.startsWith('<!--', at)) {
      const end = xml.indexOf('-->', at + 4);
      if (end < 0) throw new Error('Unterminated XML comment');
      at = end + 3;
    } else if (/\s/.test(xml[at])) at += 1;
    else break;
  }
  return at;
}

export async function isMissingObjectResponse(bodyStream: ProbeBody, bucket: string, key: string, allowMissingKey = false): Promise<boolean> {
  const bytes = await readS3ProbeBody(bodyStream);
  if (!bytes) return false;
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const declaration = /<\?xml\s[^?]*\?>/y;
  let offset = declaration.lastIndex = skipXmlSpace(xml, 0);
  while (declaration.test(xml)) offset = declaration.lastIndex = skipXmlSpace(xml, declaration.lastIndex);
  const envelope = /^<((?:[A-Za-z_][\w.-]*:)?Error)>([\s\S]*)<\/\1\s*>\s*$/.exec(xml.slice(offset));
  if (!envelope) return false;

  // NoSuchKey has flat fields. Read them in order so a nested tag or a
  // comment cannot impersonate a Code or Key field of the Error element.
  const body = envelope[2];
  const field = /<((?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*))>([^<]*)<\/\1\s*>/y;
  let code: string | undefined;
  let reportedKey: string | undefined;
  let reportedBucket: string | undefined;
  while ((field.lastIndex = skipXmlSpace(body, field.lastIndex)) < body.length) {
    const match = field.exec(body);
    if (!match || match[3].replace(XML_REFERENCE, '').includes('&')) return false;
    if (match[2] === 'Code') {
      if (code !== undefined) return false;
      code = decodeXml(match[3]);
    } else if (match[2] === 'Key') {
      if (reportedKey !== undefined) return false;
      reportedKey = decodeXml(match[3]);
    } else if (match[2] === 'Bucket' || match[2] === 'BucketName') {
      if (reportedBucket !== undefined) return false;
      reportedBucket = decodeXml(match[3]);
    }
  }
  return code === 'NoSuchKey' &&
    (reportedKey === key || (allowMissingKey && reportedKey === undefined)) &&
    (reportedBucket === undefined || reportedBucket === bucket);
}
