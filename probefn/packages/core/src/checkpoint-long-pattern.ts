import { appendRedaction, type RedactionRange } from '@probefn/storage';

type ReadCodeUnit = (index: number) => number;

// Store one index entry per chunk and regenerate escaped chunks on demand.
// JSON escapes are matched literally, including at partial escape boundaries
// in the surrounding text, without decoding or rewriting the snapshot.
const CHUNK_SIZE = 1024;

export function compileLiteralCheckpointPattern(value: string) {
  return compileTwoWayPattern(value.length, () => index => value.charCodeAt(index),
    (text, start) => text.startsWith(value, start));
}

export function compileEscapedCheckpointPattern(value: string) {
  const chunks: Array<{ start: number; end: number; offset: number }> = [];
  const buckets: number[] = [];
  let length = 0;
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + CHUNK_SIZE, value.length);
    // JSON.stringify treats paired and lone surrogates differently.
    if (value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff
      && value.charCodeAt(end) >= 0xdc00 && value.charCodeAt(end) <= 0xdfff) end++;
    chunks.push({ start, end, offset: length });
    length += JSON.stringify(value.slice(start, end)).length - 2;
    while (buckets.length * CHUNK_SIZE < length) buckets.push(chunks.length - 1);
    start = end;
  }
  if (length === value.length) return undefined;

  const makeReader = (): ReadCodeUnit => {
    // A search can restart at the same split after inspecting one unit in
    // the neighboring chunk. Keep both so those short attempts reuse them.
    const empty = { offset: -1, end: -1, escaped: '' };
    let current = empty;
    let previous = empty;
    return (index) => {
      if (index < current.offset || index >= current.end) {
        const last = current;
        if (index >= previous.offset && index < previous.end) {
          current = previous;
        } else {
          // A bucket intersects at most two chunks because each nonfinal
          // chunk contributes at least CHUNK_SIZE escaped code units.
          let chunkIndex = buckets[Math.floor(index / CHUNK_SIZE)]!;
          const next = chunks[chunkIndex + 1];
          if (next && next.offset <= index) chunkIndex++;
          const { start, end, offset } = chunks[chunkIndex]!;
          const escaped = JSON.stringify(value.slice(start, end));
          current = { offset, end: offset + escaped.length - 2, escaped };
        }
        previous = last;
      }
      return current.escaped.charCodeAt(index - current.offset + 1);
    };
  };

  return compileTwoWayPattern(length, makeReader, (text, start) => {
    for (const chunk of chunks) {
      const escaped = JSON.stringify(value.slice(chunk.start, chunk.end)).slice(1, -1);
      if (!text.startsWith(escaped, start + chunk.offset)) return false;
    }
    return true;
  });
}

// The two-way search uses a critical factorization of the pattern. Its two
// halves determine safe shifts and let periodic matches reuse a known prefix.
function maximalSuffix(length: number, makeReader: () => ReadCodeUnit, order: number) {
  const left = makeReader();
  const right = makeReader();
  let suffix = -1;
  let candidate = 0;
  let offset = 1;
  let period = 1;
  while (candidate + offset < length) {
    const difference = order * (right(candidate + offset) - left(suffix + offset));
    if (difference < 0) {
      candidate += offset;
      offset = 1;
      period = candidate - suffix;
    } else if (difference > 0) {
      suffix = candidate++;
      offset = period = 1;
    } else if (offset === period) {
      candidate += period;
      offset = 1;
    } else offset++;
  }
  return { split: suffix + 1, period };
}

function compileTwoWayPattern(
  length: number,
  makeReader: () => ReadCodeUnit,
  matchesAt: (text: string, start: number) => boolean,
) {
  const left = makeReader();
  const right = makeReader();
  const anchor = String.fromCharCode(...Array.from({ length: Math.min(length, 32) }, (_, index) => left(index)));
  const tail = String.fromCharCode(...Array.from({ length: anchor.length }, (_, index) => right(length - anchor.length + index)));
  let factorization: { split: number; shift: number; knownPrefix: number } | undefined;
  return (text: string, from: number, to: number, matches: RedactionRange[]) => {
    const last = to - length;
    if (from > last) return;
    const first = text.slice(from, last + anchor.length).indexOf(anchor);
    if (first === -1) return;
    let start = from + first;
    if (last - start <= 16) {
      // A bounded number of possible starts needs no factorization.
      for (; start <= last; start++) {
        if (text.startsWith(anchor, start) && text.startsWith(tail, start + length - tail.length)
          && matchesAt(text, start)) appendRedaction(matches, { start, end: start + length });
      }
      return;
    }
    if (!factorization) {
      const ascending = maximalSuffix(length, makeReader, 1);
      const descending = maximalSuffix(length, makeReader, -1);
      const { split, period } = ascending.split >= descending.split ? ascending : descending;
      const shifted = makeReader();
      let common = 0;
      while (common < split && left(common) === shifted(period + common)) common++;
      factorization = common === split
        ? { split, shift: period, knownPrefix: length - period }
        : { split, shift: Math.max(split - 1, length - split) + 1, knownPrefix: 0 };
    }
    const { split, shift, knownPrefix } = factorization;
    let known = 0;
    while (start <= last) {
      let index = Math.max(split, known);
      while (index < length && right(index) === text.charCodeAt(start + index)) index++;
      if (index < length) {
        start += index - split + 1;
        known = 0;
      } else {
        index = split;
        while (index > known && left(index - 1) === text.charCodeAt(start + index - 1)) index--;
        if (index <= known) appendRedaction(matches, { start, end: start + length });
        start += shift;
        known = knownPrefix;
      }
    }
  };
}
