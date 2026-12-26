/** The longest value, in characters, that a parameter with a `pattern` accepts. */
export const MAX_PATTERN_VALUE_LENGTH = 1000;

/** The longest pattern, which bounds the work at creation. */
const MAX_PATTERN_LENGTH = 1000;
/** The most match steps an accepted pattern may need on a value of that length: a few milliseconds of work. */
const MAX_STEPS = 5_000_000;
const TOO_SLOW = "can take too long on a long value; anchor it with ^ or shorten it";
/**
 * A class with more characters than LONG_CLASS can split into as many ranges as a Unicode property set, and
 * counts as one for every LONG_CLASS characters. Characters beyond U+FFFF split a class much sooner, so every
 * ASTRAL_CLASS of them count as one.
 */
const LONG_CLASS = 100;
const ASTRAL_CLASS = 8;
/**
 * Steps charged for one such set, which engines compile during the first matches. Without a
 * leading ^ they also build a search table from several sets at once, which costs far more.
 */
const LARGE_SET_STEPS = 80_000;
const UNANCHORED_LARGE_SET_STEPS = 2_400_000;
/** The most items copied while one pattern is expanded, which bounds the work at creation. */
const MAX_EXPANSION = 200_000;
/** The largest character class that can count as the required character between two repetitions. */
const MAX_MEMBERS = 100;

/**
 * One character position. `cost` is its share of the step limit: engines test Unicode property sets and long
 * classes far more slowly than one character. `largeSets` counts those sets. `members` lists every character
 * it matches, when that is a short, known list.
 */
interface Atom {
  matcher: RegExp;
  cost: number;
  largeSets: number;
  members?: readonly string[];
}

/** Atoms repeated a variable number of times, taking up to `longest` characters and saving `captures` each time. */
interface Repetition {
  repeated: readonly Atom[];
  captures: number;
  longest: number;
}

/** "(" marks a capture group, whose position the engine saves and restores. */
type Item = Atom | Repetition | "^" | "$" | "(";

const ESCAPE =
  /\\(?:[dDwWsS]|[pP]\{[^}]+\}|[tnvfr0]|c[A-Za-z]|x[\da-fA-F]{2}|u[\da-fA-F]{4}|u\{[\da-fA-F]+\}|[\^$\\.*+?()[\]{}|/-])/uy;
const QUANTIFIER = /[*+?]|\{(\d+)(?:(,)(\d*))?\}/uy;
const CONTROL_ESCAPES: Record<string, string> = { t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", "0": "\0" };

function charactersBetween(first: string, last: string): string[] | undefined {
  const start = first.codePointAt(0)!;
  const size = last.codePointAt(0)! - start + 1;
  return size > MAX_MEMBERS ? undefined : Array.from({ length: size }, (_, index) => String.fromCodePoint(start + index));
}

const DIGITS = charactersBetween("0", "9")!;
const SHORT_CLASSES: Record<string, readonly string[]> = {
  d: DIGITS,
  w: [...DIGITS, ...charactersBetween("A", "Z")!, ...charactersBetween("a", "z")!, "_"],
  s: [..."\t\n\v\f\r \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff", ...charactersBetween("\u2000", "\u200a")!],
};

/** The characters an escape matches, or undefined when they are too many to list. */
function escapeMembers(escape: string): readonly string[] | undefined {
  const kind = escape[1]!;
  if (/[dws]/.test(kind)) return SHORT_CLASSES[kind];
  if (/[DWSpP]/.test(kind)) return undefined;
  if (kind === "c") return [String.fromCharCode(escape.charCodeAt(2) % 32)];
  if (kind === "x" || kind === "u") {
    const code = Number.parseInt(escape.slice(2).replace(/[{}]/g, ""), 16);
    // Two surrogate escapes in a row are one character, which this reader does not join.
    if (code >= 0xd800 && code <= 0xdfff) throw new Error("uses a surrogate escape; write \\u{…} or the character itself");
    return [String.fromCodePoint(code)];
  }
  return [CONTROL_ESCAPES[kind] ?? kind];
}

/** Reads a valid Unicode-mode pattern into the sequences its alternatives expand to. Throws on any other syntax. */
function readSequences(source: string): Item[][] {
  let at = 0;
  let expansion = 0;
  const expand = (items: number) => {
    expansion += items;
    if (expansion > MAX_EXPANSION) throw new Error("is too long or combines too many alternatives");
  };
  const eat = (text: string) => {
    if (!source.startsWith(text, at)) return false;
    at += text.length;
    return true;
  };
  const eatMatch = (expression: RegExp) => {
    expression.lastIndex = at;
    const match = expression.exec(source);
    if (match) at += match[0].length;
    return match;
  };
  /** Reads one literal or escape. */
  const readMember = (): readonly string[] | undefined => {
    if (source[at] === "\\") {
      const escape = eatMatch(ESCAPE);
      if (!escape) throw new Error("uses an escape other than a character or character class, such as a backreference");
      return escapeMembers(escape[0]);
    }
    const literal = String.fromCodePoint(source.codePointAt(at)!);
    at += literal.length;
    return [literal];
  };
  /** Reads a character class after its `[`. */
  const readClass = (): string[] | undefined => {
    let members: string[] | undefined = eat("^") ? undefined : [];
    while (!eat("]")) {
      let next = readMember();
      if (next?.length === 1 && source[at] === "-" && source[at + 1] !== "]") {
        at += 1;
        next = charactersBetween(next[0]!, readMember()![0]!);
      }
      members = members && next && members.length + next.length <= MAX_MEMBERS ? [...members, ...next] : undefined;
    }
    return members;
  };
  const readTerm = (): Item[][] => {
    if (eat("^")) return [["^"]];
    if (eat("$")) return [["$"]];
    if (eat("(")) {
      const captures = source[at] !== "?";
      if (!captures && !eat("?:")) throw new Error("uses a lookahead, lookbehind, named group or inline flag");
      const group = readAlternatives();
      at += 1;
      return captures ? group.map((sequence): Item[] => ["(", ...sequence]) : group;
    }
    const start = at;
    const members = eat("[") ? readClass() : eat(".") ? undefined : readMember();
    const text = source.slice(start, at);
    const properties = text.match(/\\p\{/gi)?.length ?? 0;
    const cost = 1 + 10 * properties + Math.floor(text.length / 20);
    const astral = text.match(/[\u{10000}-\u{10ffff}]|\\u\{/gu)?.length ?? 0;
    const largeSets = Math.max(
      properties,
      text.length > LONG_CLASS ? Math.ceil(text.length / LONG_CLASS) : 0,
      text.startsWith("[") ? astral / ASTRAL_CLASS : 0,
    );
    return [[{ matcher: new RegExp(`^${text}$`, "u"), cost, largeSets, members }]];
  };
  const readQuantified = (): Item[][] => {
    const term = readTerm();
    const quantifier = eatMatch(QUANTIFIER);
    if (!quantifier) return term;
    if (source[at] === "?") throw new Error("uses a lazy repetition");
    if (term.length > 1) throw new Error("repeats a group that holds alternatives");
    const items = term[0]!;
    const atoms = items.filter((item): item is Atom => typeof item === "object" && "matcher" in item);
    const captures = items.filter((item) => item === "(").length;
    if (atoms.length + captures < items.length) throw new Error("repeats a group that holds a variable repetition or an anchor");
    if (atoms.length === 0) throw new Error("repeats an empty group");

    const [symbol, least, comma, most] = quantifier;
    if (least !== undefined && (comma === undefined || Number(least) === Number(most || Infinity))) {
      if (atoms.length * Number(least) > MAX_PATTERN_VALUE_LENGTH) {
        throw new Error(`needs a value longer than ${MAX_PATTERN_VALUE_LENGTH} characters`);
      }
      expand(items.length * Number(least));
      return [Array.from({ length: Number(least) }, () => items).flat()];
    }
    const times = symbol === "?" ? 1 : Number(most || Infinity);
    return [[{ repeated: atoms, captures, longest: Math.min(atoms.length * times, MAX_PATTERN_VALUE_LENGTH) }]];
  };
  const readAlternatives = (): Item[][] => {
    const alternatives: Item[][] = [];
    do {
      let sequences: Item[][] = [[]];
      while (at < source.length && source[at] !== "|" && source[at] !== ")") {
        const next = readQuantified();
        for (const head of sequences) for (const tail of next) expand(1 + head.length + tail.length);
        sequences = sequences.flatMap((head) => next.map((tail) => [...head, ...tail]));
      }
      expand(sequences.length);
      for (const sequence of sequences) alternatives.push(sequence);
    } while (eat("|"));
    return alternatives;
  };
  return readAlternatives();
}

/**
 * The most steps one sequence takes on a value of the longest accepted length. After a repetition, every
 * length it can take is tried until a character that neither it nor anything since can match; from there only
 * one of those lengths is left, so the steps of two repetitions add up instead of multiplying. The
 * comparisons this check itself needs at creation count too.
 */
function countSteps(sequence: readonly Item[], anchored: boolean, budget: number): number {
  let steps = 1;
  let comparisons = 0;
  let largeSets = 0;
  let open: { lengths: number; passed: Set<Atom> } | undefined;
  for (const item of sequence) {
    if (typeof item === "string") {
      steps += open ? open.lengths : 1;
      continue;
    }
    if ("repeated" in item) {
      if (open) {
        throw new Error("has two variable repetitions without a required character between them that the first cannot match");
      }
      open = { lengths: item.longest + 1, passed: new Set(item.repeated) };
      // Each character is matched once and given back once.
      steps += 2 * item.longest * (item.captures + Math.max(...item.repeated.map(({ cost }) => cost)));
      // Engines write out up to three rounds of a repetition before its loop, so its sets are compiled four times.
      for (const atom of item.repeated) largeSets += 4 * atom.largeSets;
      continue;
    }
    steps += item.cost * (open ? open.lengths : 1);
    largeSets += item.largeSets;
    if (!open) continue;
    const passed = [...open.passed];
    comparisons += passed.length * (item.members?.length ?? 0);
    if (comparisons > budget) throw new Error(TOO_SLOW);
    if (item.members?.every((character) => !passed.some(({ matcher }) => matcher.test(character)))) open = undefined;
    else open.passed.add(item);
  }
  // Without a leading ^, the search starts again at every character.
  return (
    comparisons +
    steps * (anchored ? 1 : MAX_PATTERN_VALUE_LENGTH) +
    largeSets * (anchored ? LARGE_SET_STEPS : UNANCHORED_LARGE_SET_STEPS)
  );
}

/**
 * Compiles a contract `pattern` whose matching time is bounded for every value of up to
 * MAX_PATTERN_VALUE_LENGTH characters. This is a conservative rule, not a general analysis: a pattern it
 * cannot place in the accepted syntax is refused. Throws an Error whose message continues "pattern '…'".
 */
export function compileBoundedPattern(source: string): RegExp {
  if (source.length > MAX_PATTERN_LENGTH) throw new Error(`is longer than ${MAX_PATTERN_LENGTH} characters`);
  let pattern: RegExp;
  try {
    pattern = new RegExp(source, "u");
  } catch {
    throw new Error("is not a valid Unicode regular expression");
  }
  let steps = 0;
  const sequences = readSequences(source);
  // Engines treat a pattern as anchored only when every alternative is.
  const anchored = sequences.every((sequence) => sequence.find((item) => item !== "(") === "^");
  for (const sequence of sequences) {
    steps += countSteps(sequence, anchored, MAX_STEPS - steps);
    if (steps > MAX_STEPS) throw new Error(TOO_SLOW);
  }
  return pattern;
}
