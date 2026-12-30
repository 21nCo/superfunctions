/**
 * Known-value matcher: an Aho-Corasick automaton that finds every registered value in one pass over a text, a short
 * or numeric value only as a whole word. Ported from ApiFn's run registry (`apifn/core/src/redact-automaton.ts`); the
 * repeated trie build is recorded in `.jscpd.json`, so this subpath stays dependency-free and browser-safe.
 */

import type { Span } from "./render.js";
import type { Work } from "./work.js";

export interface Automaton {
  edges: Map<number, number>;
  fail: Int32Array;
  /** The longest value ending at a node that matches anywhere. */
  long: Int32Array;
  /** A node's own whole-word-only value length. */
  bounded: Int32Array;
  /** The nearest fail-chain node with a whole-word-only value. */
  boundedLink: Int32Array;
}

/** A letter, digit or underscore: a word character for whole-word matching. */
export const isWordCode = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

/** Builds the automaton over values; `true` marks a value that matches only as a whole word. */
export function buildAutomaton(values: ReadonlyMap<string, boolean>): Automaton {
  const edges = new Map<number, number>();
  const ownLong: number[] = [0];
  const ownBounded: number[] = [0];
  for (const [value, bounded] of values) {
    let node = 0;
    for (let i = 0; i < value.length; i += 1) {
      const key = node * 65_536 + value.charCodeAt(i);
      let next = edges.get(key);
      if (next === undefined) {
        next = ownLong.length;
        ownLong.push(0);
        ownBounded.push(0);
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
  // Children in compact typed arrays (each node's run of child codes and nodes, located by `first`), not one array per
  // node: at the registry's size cap the automaton has about two million nodes.
  const first = new Int32Array(size + 1);
  for (const key of edges.keys()) first[Math.floor(key / 65_536) + 1] += 1;
  for (let node = 0; node < size; node += 1) first[node + 1] += first[node];
  const childCode = new Uint16Array(edges.size);
  const childNode = new Int32Array(edges.size);
  const filled = first.slice(0, size);
  for (const [key, child] of edges) {
    const at = filled[Math.floor(key / 65_536)]++;
    childCode[at] = key % 65_536;
    childNode[at] = child;
  }
  // Breadth-first: every node but the root is queued once, so the queue is a typed array too.
  const queue = new Int32Array(size);
  let tail = 0;
  for (let k = first[0]; k < first[1]; k += 1) queue[tail++] = childNode[k];
  for (let head = 0; head < tail; head += 1) {
    const node = queue[head];
    for (let k = first[node]; k < first[node + 1]; k += 1) {
      const code = childCode[k];
      const child = childNode[k];
      let f = fail[node];
      let target = edges.get(f * 65_536 + code);
      while (target === undefined && f !== 0) {
        f = fail[f];
        target = edges.get(f * 65_536 + code);
      }
      fail[child] = target !== undefined && target !== child ? target : 0;
      long[child] = Math.max(long[child], long[fail[child]]);
      boundedLink[child] = bounded[fail[child]] > 0 ? fail[child] : boundedLink[fail[child]];
      queue[tail++] = child;
    }
  }
  return { edges, fail, long, bounded, boundedLink };
}

/**
 * The merged [start, end) ranges of the automaton's values in text. The fail walk is amortized over the text and a
 * whole-word chain is walked only where a word ends, so the work is linear in the text for a fixed value set.
 */
export function spansOf(text: string, automaton: Automaton, work: Work): Span[] {
  const intervals: Span[] = [];
  let state = 0;
  for (let i = 0; i < text.length; i += 1) {
    work.step();
    const code = text.charCodeAt(i);
    let next = automaton.edges.get(state * 65_536 + code);
    while (next === undefined && state !== 0) {
      work.step();
      state = automaton.fail[state];
      next = automaton.edges.get(state * 65_536 + code);
    }
    state = next ?? 0;
    let start = automaton.long[state] > 0 ? i - automaton.long[state] + 1 : i + 1;
    const atWordEnd = !isWordCode(text.charCodeAt(i + 1));
    for (let node = !atWordEnd ? 0 : automaton.bounded[state] > 0 ? state : automaton.boundedLink[state]; node > 0; node = automaton.boundedLink[node]) {
      work.step();
      const from = i - automaton.bounded[node] + 1;
      if (from < start && !isWordCode(text.charCodeAt(from - 1))) start = from;
    }
    if (start > i) continue;
    let end = i + 1;
    while (intervals.length > 0 && intervals[intervals.length - 1][1] >= start) {
      const last = intervals.pop()!;
      start = Math.min(start, last[0]);
      end = Math.max(end, last[1]);
    }
    intervals.push([start, end]);
  }
  return intervals;
}

/** The merged ranges of one long value in text (Knuth-Morris-Pratt), in work linear in both and without an automaton. */
export function occurrencesOf(text: string, value: string, work: Work): Span[] {
  const spans: Span[] = [];
  if (value.length === 0 || value.length > text.length) return spans;
  work.step(2 * (value.length + text.length));
  // For each prefix of the value, the length of the longest shorter prefix it ends with.
  const borders = new Int32Array(value.length);
  for (let i = 1, matched = 0; i < value.length; i += 1) {
    while (matched > 0 && value[i] !== value[matched]) matched = borders[matched - 1];
    if (value[i] === value[matched]) matched += 1;
    borders[i] = matched;
  }
  for (let i = 0, matched = 0; i < text.length; i += 1) {
    while (matched > 0 && (matched === value.length || text[i] !== value[matched])) matched = borders[matched - 1];
    if (text[i] === value[matched]) matched += 1;
    if (matched < value.length) continue;
    const start = i + 1 - value.length;
    const last = spans[spans.length - 1];
    if (last && start <= last[1]) last[1] = i + 1;
    else spans.push([start, i + 1]);
  }
  return spans;
}
