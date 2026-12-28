export type RangePlan =
  | { status: 200 }
  | { status: 206; start: number; endInclusive: number }
  | { status: 416 };

const BYTE_RANGE = /^[ \t]*bytes=[ \t]*([0-9]*)-([0-9]*)[ \t]*$/i;
const STRONG_ETAG = /^[ \t]*("[\x21\x23-\x7e\x80-\xff]*")[ \t]*$/;

function rangeIsReversed(first: string, last: string): boolean {
  // Compare the decimals before conversion, since large offsets can round to the same number.
  const start = first.replace(/^0+/, '');
  const end = last.replace(/^0+/, '');
  return start.length === end.length ? start > end : start.length > end.length;
}

/** Resolves one byte range for a GET. Pass a non-negative safe integer size and a quoted ETag, or an empty tag if absent. */
export function resolveDownloadRange(input: {
  range: string | null;
  ifRange: string | null;
  etag: string;
  size: number;
}): RangePlan {
  const { range, ifRange, etag, size } = input;
  if (range === null || !Number.isSafeInteger(size) || size < 0) return { status: 200 };
  if (ifRange !== null && STRONG_ETAG.exec(ifRange)?.[1] !== etag) return { status: 200 };

  const match = BYTE_RANGE.exec(range);
  if (!match) return { status: 200 };
  const [, first, last] = match;
  if (!first && !last) return { status: 200 };

  if (!first) {
    const suffix = Number(last);
    if (suffix === 0) return { status: 416 };
    // A positive suffix is satisfiable even on an empty entity, which can be sent whole.
    if (size === 0) return { status: 200 };
    return { status: 206, start: Math.max(0, size - suffix), endInclusive: size - 1 };
  }

  if (last && rangeIsReversed(first, last)) return { status: 200 };
  const start = Number(first);
  if (start >= size) return { status: 416 };
  const endInclusive = last ? Math.min(Number(last), size - 1) : size - 1;
  return { status: 206, start, endInclusive };
}

/** Range headers for a download response. Apply these after the whole-file headers. */
export function buildDownloadRangeHeaders(plan: RangePlan, size: number): Record<string, string> {
  const headers = { 'Accept-Ranges': 'bytes' };
  switch (plan.status) {
    case 200:
      return { ...headers, 'Content-Length': String(size) };
    case 206:
      return {
        ...headers,
        'Content-Range': `bytes ${plan.start}-${plan.endInclusive}/${size}`,
        'Content-Length': String(plan.endInclusive - plan.start + 1),
      };
    case 416:
      return { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': '0' };
  }
}
