import { describe, expect, it, vi } from "vitest";

import { casesByProduct } from "../../../test/redaction-corpus/cases/index.js";
import { flatten } from "../../../test/redaction-corpus/evaluate.js";
import { buildInput, PRODUCTS } from "../../../test/redaction-corpus/schema.js";
import { createRedactionContext, DEFAULT_MARKER } from "../index.js";
import type { Span } from "../render.js";
import { decodedView } from "../rules/escapes.js";
import { fieldRules, keyFindings, type Finding } from "../rules/keys.js";
import { Work } from "../work.js";

/*
 * An authorization header is read twice (`secondReading` in `rules/keys.ts`), and the second reading may only add:
 * what the first one remembers stays remembered, and what it hides stays hidden, in the text and in a later echo.
 * Each text here is read with the first reading alone and with both. A marker may look like a hidden word, so what is
 * hidden is compared by its place in the text, not in the output.
 */
const engine = vi.hoisted(() => ({ twice: true, hidden: [] as Span[] }));

vi.mock("../rules/keys.js", async (load) => {
  const keys = await load<typeof import("../rules/keys.js")>();
  const read: typeof keys.keyFindings = (view, fields, work, mode, marker) => keys.keyFindings(view, fields, work, mode, marker, engine.twice);
  return { ...keys, keyFindings: read };
});

vi.mock("../render.js", async (load) => {
  const rendering = await load<typeof import("../render.js")>();
  const mergeSpans: typeof rendering.mergeSpans = (spans) => (engine.hidden = rendering.mergeSpans(spans));
  return { ...rendering, mergeSpans, render: (text: string, spans: readonly Span[], marker: string) => rendering.render(text, mergeSpans(spans), marker) };
});

function reading<T>(twice: boolean, read: () => T): T {
  engine.twice = twice;
  try {
    return read();
  } finally {
    engine.twice = true;
  }
}

/** Everything found in a text, each part by all that is recorded about it. */
function findings(text: string, marker: string, twice: boolean): Map<string, Finding> {
  const work = new Work(Number.MAX_SAFE_INTEGER);
  const view = decodedView(text, work);
  const fields = fieldRules([], []);
  const found = reading(twice, () => [...keyFindings(view, fields, work, "hide", marker), ...keyFindings(view, fields, work, "learn")]);
  return new Map(found.map((finding) => [JSON.stringify(finding), finding]));
}

/** The values among them that are remembered for later texts, as written and decoded. */
const remembered = (text: string, found: Map<string, Finding>): string[] =>
  [...found.values()].filter(({ capture }) => capture).flatMap(({ span, decoded = [] }) => [text.slice(span[0], span[1])].concat(decoded));

/** The parts of a text that `first` hides and `both` does not, blanks aside. */
function shown(text: string, first: readonly Span[], both: readonly Span[]): string[] {
  const parts: string[] = [];
  for (const [start, end] of first) {
    let from = start;
    for (const [hiddenFrom, hiddenTo] of both) {
      if (hiddenTo <= from || hiddenFrom >= end) continue;
      parts.push(text.slice(from, Math.max(from, hiddenFrom)));
      from = hiddenTo;
    }
    parts.push(text.slice(from, Math.max(from, end)));
  }
  return parts.filter((part) => part.trim() !== "");
}

const words = (text: string): string[] => text.split(/[\s"'\\,]+/).filter((word) => /\w/.test(word));

/**
 * What the first reading alone remembers or hides and both together do not: in the text, and in a later text that
 * holds what was remembered, each word of the text and each of `others` on a line of its own.
 */
function takenAway(text: string, marker: string, others: readonly string[] = []): string[] {
  const first = findings(text, marker, false);
  const both = findings(text, marker, true);
  const lost = [...first.keys()].filter((finding) => !both.has(finding)).map((finding) => `not found: ${finding}`);
  // The same findings hide and remember the same, so most of the corpus needs no more than this.
  if (lost.length === 0 && both.size === first.size) return [];
  const values = new Set([...remembered(text, first), ...words(text), ...others]);
  const echo = [...values].map((value) => `echo ${value} end`).join("\n");
  const [alone, together] = [false, true].map((twice) => reading(twice, () => {
    const context = createRedactionContext({ marker });
    return [text, echo].map((later) => {
      context.clean(later);
      return engine.hidden;
    });
  }));
  for (const part of shown(text, alone[0], together[0])) lost.push(`shown: ${JSON.stringify(part)}`);
  for (const part of shown(echo, alone[1], together[1])) lost.push(`shown on echo: ${JSON.stringify(part)}`);
  return lost.map((what) => `${JSON.stringify(marker)}, ${JSON.stringify(text.slice(0, 200))}: ${what}`);
}

describe("a second reading of an authorization header only adds to the first (SEC-75)", () => {
  it("compares the first reading alone with both", () => {
    const line = `Authorization: Basic ${DEFAULT_MARKER} test-cred-1`;
    const values = [false, true].map((twice) => remembered(line, findings(line, DEFAULT_MARKER, twice)).includes("test-cred-1"));
    expect(values).toEqual([false, true]);
  });

  it.each(PRODUCTS)("keeps what the first reading finds in every corpus text of %s", (product) => {
    const texts = new Set(casesByProduct[product].flatMap((testCase) => flatten(buildInput(testCase), { stacks: false }).split("\n\u0000\n")));
    expect(texts.size).toBeGreaterThan(0);
    expect([...texts].flatMap((text) => takenAway(text, DEFAULT_MARKER))).toEqual([]);
  }, 60_000);

  const credential = "test-cred-1";
  const raw = String.raw;
  // Markers that spell a scheme or a credential, or hold a blank, a bracket, a quote or a written escape.
  it.each([
    DEFAULT_MARKER, "Digest", "Digest ", " Basic", "<not shown>", "[not shown] Basic", "(x)y)", "]test-prefix", "test-prefix] Digest",
    `'${credential}'`, `"${credential}"`, "'test-prefix", "test'cred", `${credential}"`, raw`\"${credential}\"`,
    raw`~\x78~`, raw`[\x78]y]`, raw`[\x78] Basic`, raw`\x5btest]`, raw`\133test]`, raw`\u0074est-cred-1`, raw`Dig\x65st`,
    raw`test\u002dcred-1`, raw`test\055cred-1`, raw`test-prefix\u00e9`, raw`test-prefix\135`, raw`${credential}\u0022`,
  ])("keeps what the first reading finds in headers with the marker %j", (marker) => {
    const starts = ["", "Basic ", "Custom ", `${marker} `, `${marker} Basic `, "[not shown] Digest ", "Bearer\n ", "Bearer\n Custom ", "string\n ", "string | null\n Negotiate\n "];
    const values = [credential, "negotiate", "test-cred=part", "test'cred", marker, `"${credential}"`, `'${credential}'`, 'username="test-user", response="test-resp"'];
    const lines = starts.flatMap((start) => values.flatMap((value) => ["", " rejected", "\n Host: test"].map((tail) => `Authorization: ${start}${value}${tail}`)));
    const wrapped = lines.flatMap((line) => [line, `{'raw': '${line}', 'status': 401}`, JSON.stringify(line)]);
    const spelled = words(`${marker} ${decodedView(marker, new Work(1_000)).text}`);
    expect(wrapped.flatMap((text) => takenAway(text, marker, spelled))).toEqual([]);
  }, 20_000);
});
