export type ProbeBody = Uint8Array | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

// An S3 error has a few fields, including a key of up to 1,024 bytes before
// XML escaping. Do not buffer an arbitrary response from an endpoint or proxy.
const MAX_PROBE_ERROR_BYTES = 16 * 1024;

async function* readWebStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) return;
      yield result.value;
    }
  } finally {
    // A tee branch can wait for its sibling to be canceled too.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Collect a small S3 error document, closing the body if it exceeds the limit. */
async function readS3ProbeBody(body: ProbeBody): Promise<Uint8Array | undefined> {
  if (body instanceof Uint8Array) return body.byteLength <= MAX_PROBE_ERROR_BYTES ? body : undefined;
  const stream = 'stream' in body ? body.stream() : body;
  const chunks = 'getReader' in stream ? readWebStream(stream) : stream;
  const bytes = new Uint8Array(MAX_PROBE_ERROR_BYTES);
  let size = 0;
  for await (const chunk of chunks) {
    if (chunk.byteLength > bytes.byteLength - size) return undefined;
    bytes.set(chunk, size);
    size += chunk.byteLength;
  }
  return bytes.subarray(0, size);
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    if (entity.startsWith('#')) {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const codePoint = hex ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    }
    return XML_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

export async function isMissingObjectResponse(bodyStream: ProbeBody, bucket: string, key: string, allowMissingKey = false): Promise<boolean> {
  const bytes = await readS3ProbeBody(bodyStream);
  if (!bytes) return false;
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  // Consume each prolog item once. A repeated comment regex can backtrack
  // across multiple possible closing delimiters.
  const prolog = /(?:\s+|<\?xml\s[^?]*\?>|<!--[\s\S]*?-->)/y;
  let offset = 0;
  while (prolog.exec(xml)) offset = prolog.lastIndex;
  const envelope = /^<((?:[A-Za-z_][\w.-]*:)?Error)>([\s\S]*)<\/\1\s*>\s*$/.exec(xml.slice(offset));
  if (!envelope) return false;

  // NoSuchKey has flat fields. Read them in order so a nested tag or a
  // comment cannot impersonate a Code or Key field of the Error element.
  const body = envelope[2].trim();
  const field = /\s*(?:<!--[\s\S]*?-->|<((?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*))>([^<]*)<\/\1\s*>)/y;
  let code: string | undefined;
  let reportedKey: string | undefined;
  let reportedBucket: string | undefined;
  while (field.lastIndex < body.length) {
    const match = field.exec(body);
    if (!match) return false;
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
