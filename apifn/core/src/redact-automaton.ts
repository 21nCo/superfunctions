/**
 * The Aho-Corasick automaton behind the ApiFn run registry (API-41): one pass over a text finds every known
 * credential value, a short or numeric value only as a whole word. Split from redact.ts, which owns the engine.
 */

export interface Automaton {
  edges: Map<number, number>;
  fail: Int32Array;
  long: Int32Array;
  bounded: Int32Array;
  boundedLink: Int32Array;
  /** Each trie node's length from the root. */
  depth: Int32Array;
}

/** A letter, digit or underscore (a word character for whole-word matching). */
export const isWordCode = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

/** Aho-Corasick automaton: long[] is the longest unbounded match at a node, bounded[] its own whole-word-only length. */
export function buildAutomaton(values: Map<string, boolean>): Automaton {
  const edges = new Map<number, number>();
  const ownLong: number[] = [0];
  const ownBounded: number[] = [0];
  const depth: number[] = [0];
  for (const [value, bounded] of values) {
    let node = 0;
    for (let i = 0; i < value.length; i += 1) {
      const key = node * 65_536 + value.charCodeAt(i);
      let next = edges.get(key);
      if (next === undefined) {
        next = ownLong.length;
        ownLong.push(0);
        ownBounded.push(0);
        depth.push(i + 1);
        edges.set(key, next);
      }
      node = next;
    }
    if (bounded) ownBounded[node] = value.length;
    else ownLong[node] = value.length;
  }
  const size = ownLong.length;
  const fail = new Int32Array(size);
  const long = Int32Array.from(ownLong);
  const bounded = Int32Array.from(ownBounded);
  const boundedLink = new Int32Array(size);
  const children: number[][] = Array.from({ length: size }, () => []);
  for (const [key, child] of edges) children[Math.floor(key / 65_536)].push(key % 65_536, child);
  const queue: number[] = [];
  for (let k = 0; k < children[0].length; k += 2) queue.push(children[0][k + 1]);
  for (let head = 0; head < queue.length; head += 1) {
    const node = queue[head];
    const list = children[node];
    for (let k = 0; k < list.length; k += 2) {
      const code = list[k];
      const child = list[k + 1];
      let f = fail[node];
      let target = edges.get(f * 65_536 + code);
      while (target === undefined && f !== 0) {
        f = fail[f];
        target = edges.get(f * 65_536 + code);
      }
      fail[child] = target !== undefined && target !== child ? target : 0;
      long[child] = Math.max(long[child], long[fail[child]]);
      boundedLink[child] = bounded[fail[child]] > 0 ? fail[child] : boundedLink[fail[child]];
      queue.push(child);
    }
  }
  return { edges, fail, long, bounded, boundedLink, depth: Int32Array.from(depth) };
}
