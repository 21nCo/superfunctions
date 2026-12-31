/**
 * The ApiFn redact-families suite, lines 3197 to 4621 (SEC-89, part 3 of 3): PR #553 review rounds 1 to 5,
 * delta review, and form-body-media-type-parameter-match (111 test blocks at 93b96d34b).
 */
import { runInNewContext } from "node:vm";

import { TOO_LARGE, WITHHELD } from "../../../../../apifn/core/src/redact-text.js";
import { createCredentialRegistry, headerValue, redactBody, type CredentialRegistry } from "../../../../../apifn/core/src/redact.js";
import { fake, type HiddenSpec, type RedactionCase } from "../schema.js";
import {
  ACCESS, AUTH, FORM, GET, H, JSON_TYPE, MARK, SECRET,
  captured, collected, echoOf, encode, row, word,
  type Exchange,
} from "./apifn-families.js";

const PASS = ["pass", "word"].join("");
const PLAIN = "text/plain";
const JSON_CT = "application/json";
type Loose = Record<string, unknown>;

const regOf = (...values: string[]): CredentialRegistry => {
  const r = createCredentialRegistry();
  for (const v of values) r.add(v);
  return r;
};
const ex = (text: string): HiddenSpec => ({ text, exact: true });
const both = (make: () => Loose, echo: string): Exchange[] => [{ request: make(), echo }, { response: make(), echo }];
const sparse = (length: number, item: unknown): unknown[] => {
  const list: unknown[] = [];
  list.length = length;
  list[0] = item;
  return list;
};
const lengths = (reads: number[], list: unknown[]): unknown[] => {
  let read = 0;
  return new Proxy(list, {
    get: (target, key, receiver) => (key === "length" ? reads[Math.min((read += 1) - 1, reads.length - 1)] : Reflect.get(target, key, receiver)),
  });
};
const userinfo = (secret: string, host = "h.example.test", path = "/x") => ["https://test-user:", secret, `@${host}${path}`].join("");
const inherited = (slots: Record<number, unknown>): object => Object.assign(Object.create(Array.prototype) as object, slots);

// PR #553 review round 1 (lines 3197 to 3436; 16 blocks).
function pr553Round1(): RedactionCase[] {
  const hidden = word("test", "hidden", "value");
  const other = word("test", "other", "value");
  const third = word("test", "third", "value");
  const suffix = `${MARK} (2)`;
  let cachedWide: Record<string, number> | undefined;
  const wideObj = (): Record<string, number> => {
    if (!cachedWide) {
      cachedWide = {};
      for (let i = 0; i < 1_000_000; i += 1) cachedWide[i] = i;
      cachedWide.k1000000 = 1_000_000;
    }
    return cachedWide;
  };
  let r3282 = [0, 0];
  let ran3282 = [0, 0];
  let meas3298 = [0, 0, 0];

  class OnlyForEach {
    forEach(visit: (v: unknown, k: unknown) => void): void { visit(`Bearer ${hidden}`, AUTH); }
  }
  class OneArg {
    forEach(visit: (v: unknown) => void): void { visit(`Bearer ${hidden}`); }
    get(): undefined { return undefined; }
    append(): void {}
  }
  const badHeaders = (): unknown[] => [
    new Set([AUTH, `Bearer ${hidden}`]),
    runInNewContext('new Set(["authorization", "Bearer " + v])', { v: hidden }),
    new OnlyForEach(),
    new OneArg(),
    new WeakMap(),
    Object.assign(new Set([AUTH, `Bearer ${hidden}`]), { get: () => undefined, append: () => undefined }),
  ];
  const goodHeaders = (): unknown[] => [
    new Map([["x-a", "1"], [AUTH, `Bearer ${hidden}`]]),
    runInNewContext('new Map([["x-a", "1"], ["authorization", "Bearer " + v]])', { v: hidden }),
    Object.assign(new Map([["x-a", "1"], [AUTH, `Bearer ${hidden}`]]), { forEach: (visit: (v: string, k: string) => void) => visit("2", "x-a") }),
    new Headers([["x-a", "1"], [AUTH, `Bearer ${hidden}`]]),
    ...(["Map", "Headers"] as const).flatMap((kind) => (["get", "append", "forEach"] as const).map((member) =>
      Object.defineProperty(
        kind === "Map" ? new Map([["x-a", "1"], [AUTH, `Bearer ${hidden}`]]) : new Headers([["x-a", "1"], [AUTH, `Bearer ${hidden}`]]),
        member,
        { get: () => { throw new Error("unreadable member"); } },
      ))),
  ];
  const collisionRows: Array<[Array<[string, string]>, Record<string, string>]> = [
    [[[hidden, "safe-one"], [other, "safe-two"]], {}],
    [[[hidden, "safe-one"], [other, "safe-two"], [suffix, "safe-three"]], { [suffix]: "safe-three" }],
    [[[suffix, "safe-three"], [hidden, "safe-one"], [other, "safe-two"]], { [suffix]: "safe-three" }],
    [[[hidden, "safe-one"], [suffix, "safe-three"], [other, "safe-two"]], { [suffix]: "safe-three" }],
    [[[hidden, "safe-one"], [MARK, "safe-two"]], { [MARK]: "safe-two" }],
    [[[MARK, "safe-two"], [hidden, "safe-one"]], { [MARK]: "safe-two" }],
  ];
  const collisionCheck = (outputs: unknown[], parsed: boolean) => outputs.every((raw, idx) => {
    const out = (parsed ? JSON.parse(raw as string) : raw) as Loose;
    const [members, written] = collisionRows[idx % collisionRows.length]!;
    const extra = idx >= collisionRows.length ? [" (2)"] : [];
    const valsOk = JSON.stringify(Object.values(out).sort()) === JSON.stringify(members.map(([, v]) => v).sort());
    const lenOk = Object.keys(out).length === members.length;
    const writtenOk = Object.entries(written).every(([k, v]) => extra.some((p) => k.includes(p)) || out[k] === v);
    const keysText = Object.keys(out).join("\n");
    const absentOk = [hidden, other, ...extra].every((v) => !keysText.includes(v));
    return valsOk && lenOk && writtenOk && absentOk;
  });

  return [
    row(3221, "sparse-array-withheld", "PR #553 r1: sparse array 2^32-1 withheld in all four placements", "apifn.redactJsonValue", {
      build: () => [
        sparse(2 ** 32 - 1, hidden),
        { list: sparse(2 ** 32 - 1, hidden) },
        [1, sparse(2 ** 32 - 1, hidden)],
        { [SECRET]: sparse(2 ** 32 - 1, hidden) },
      ],
    }, [ex(hidden)], {
      options: { batchJson: true, walkCapture: { unparsed: true } },
      verify: (outs) => outs[0] === TOO_LARGE && (outs[1] as Loose).list === TOO_LARGE && (outs[2] as unknown[])[1] === TOO_LARGE
        && !JSON.stringify(outs).includes(hidden),
    }),
    row(3235, "sparse-without-capture", "PR #553 r1: redactJsonValue marks sparse member as too many values", "apifn.redactJsonValue", {
      build: () => ({ list: sparse(2 ** 32 - 1, hidden), ok: 1 }),
    }, [ex(hidden)], { options: { expected: [JSON.stringify({ list: TOO_LARGE, ok: 1 })] }, safe: ["ok"] }),
    row(3239, "wide-object-withheld", "PR #553 r1: object with more own keys than budget is withheld", "apifn.redactJsonValue", {
      build: () => ({ wide: wideObj(), ok: 1 }),
    }, [ex("k1000000")], { options: { walkCapture: { unparsed: true }, expected: [JSON.stringify({ wide: TOO_LARGE, ok: 1 })] }, safe: [{ path: "ok" }] }),
    row(3247, "per-walk-budget", "PR #553 r1: per-walk budget withholds containers past it", "apifn.redactJsonValue", {
      build: () => Array.from({ length: 12 }, () => new Array<number>(100_000).fill(0)),
    }, [], {
      safe: [{ path: "0.0" }],
      options: { walkCapture: { unparsed: true } },
      verify: ([out]) => {
        const list = out as unknown[];
        const kept = list.filter((item) => Array.isArray(item));
        return kept.length < 12 && list.filter((item) => item === TOO_LARGE).length === 12 - kept.length;
      },
    }),
    row(3257, "getter-grown-container", "PR #553 r1: container grown by getter emits admitted slots only", "apifn.redactJsonValue", {
      build: () => {
        const grown: Loose = { y: 1 };
        return { grown, trigger: { get x() { grown.extra = hidden; return 1; } } };
      },
    }, [ex(hidden)], { options: { walkCapture: {}, expected: [JSON.stringify({ grown: { y: 1 }, trigger: { x: 1 } })] } }),
    row(3270, "length-drift-array", "PR #553 r1: array with drifting length is incomplete, admitted slots captured", "apifn.collectThenScrub", {
      build: () => [[2, 2, 1], [2, 1], [2, 3]].map((reads): Exchange => ({
        response: { body: [{ list: lengths([...reads], [1, { [SECRET]: hidden }]) }] },
        echo: echoOf(hidden),
      })),
    }, [ex(hidden)], { options: { complete: false, echoed: Array(3).fill(`echo ${MARK}`) } }),
    row(3270, "length-drift-array-json", "PR #553 r1: array with drifting length never emits credential in redactJsonValue", "apifn.redactJsonValue", {
      build: () => [[2, 2, 1], [2, 1], [2, 3]].map((reads) => [{ list: lengths([...reads], [1, { [SECRET]: hidden }]) }]),
    }, [ex(hidden)], { options: { batchJson: true } }),
    row(3282, "key-read-adds-getter", "PR #553 r1: object whose 2nd or 3rd ownKeys adds a getter never runs it", "apifn.redactJsonValue", {
      build: () => {
        r3282 = [0, 0];
        ran3282 = [0, 0];
        return [2, 3].map((from, i) => {
          const target: Loose = { a: 1 };
          Object.defineProperty(target, "extra", { get: () => ((ran3282[i] += 1), hidden), enumerable: false, configurable: true });
          const shifting = new Proxy(target, {
            ownKeys: () => ((r3282[i] += 1) >= from ? ["a", "extra"] : ["a"]),
            getOwnPropertyDescriptor: (t, key) => (key === "extra"
              ? { get: () => ((ran3282[i] += 1), hidden), enumerable: true, configurable: true }
              : Reflect.getOwnPropertyDescriptor(t, key)),
          });
          return { shifting };
        });
      },
    }, [ex(hidden)], {
      options: { batchJson: true, walkCapture: { unparsed: true } },
      verify: () => ran3282[0] === 0 && ran3282[1] === 0 && r3282[0] === 2 && r3282[1] === 3,
    }),
    row(3298, "oversized-shared-measured-once", "PR #553 r1: oversized container referenced three times is measured once", "apifn.redactJsonValue", {
      build: () => {
        meas3298 = [0, 0, 0];
        const wide = wideObj();
        const wraps: Array<(s: object) => unknown> = [
          (s) => [s, s, s],
          (s) => ({ a: s, b: s, c: s }),
          (s) => ({ [SECRET]: s, [ACCESS]: s, other: s }),
        ];
        return wraps.map((wrap, i) => wrap(new Proxy(wide, { ownKeys: (t) => ((meas3298[i] += 1), Reflect.ownKeys(t)) })));
      },
    }, [ex("k1000000")], {
      options: { batchJson: true, walkCapture: { unparsed: true } },
      verify: () => meas3298.every((n) => n === 1),
    }),
    row(3313, "invalid-length-withheld", "PR #553 r1: invalid array lengths are withheld and budget holds for sparse sibling", "apifn.redactJsonValue", {
      build: () => [Number.NaN, -1_000_000, 1.5, "3", Number.POSITIVE_INFINITY].map((len) => [lengths([len as number], [1]), sparse(1_000_001, hidden)]),
    }, [ex(hidden)], { options: { batchJson: true, walkCapture: { unparsed: true }, expected: Array(5).fill(JSON.stringify([TOO_LARGE, TOO_LARGE])) } }),
    row(3322, "unreadable-keys-sibling-json", "PR #553 r1: child with throwing ownKeys withheld, credential sibling masked", "apifn.redactJsonValue", {
      build: () => ({ broken: new Proxy({}, { ownKeys: () => { throw new Error("unreadable keys"); } }), [SECRET]: hidden, ok: 1 }),
    }, [ex(hidden)], { options: { expected: [JSON.stringify({ broken: TOO_LARGE, [SECRET]: MARK, ok: 1 })] }, safe: ["ok"] }),
    row(3322, "unreadable-keys-sibling-collect", "PR #553 r1: child with throwing ownKeys leaves credential sibling captured", "apifn.collectThenScrub", {
      build: () => ({
        response: { body: [{ broken: new Proxy({}, { ownKeys: () => { throw new Error("unreadable keys"); } }), [SECRET]: hidden, ok: 1 }] },
        echo: echoOf(hidden),
      }),
    }, [ex(hidden)], { options: { complete: false, echoed: [`echo ${MARK}`] } }),
    row(3330, "dense-within-budget", "PR #553 r1: dense containers within budget are walked whole, capture complete", "apifn.redactJsonValue", {
      list: Array.from({ length: 1000 }, (_, i) => i), nested: { a: [1, { b: 2 }] },
    }, [], {
      safe: ["nested"],
      options: { walkCapture: { unparsed: false } },
      verify: ([out]) => Array.isArray((out as Loose).list) && ((out as Loose).list as unknown[]).length === 1000
        && JSON.stringify((out as Loose).nested) === JSON.stringify({ a: [1, { b: 2 }] }),
    }),
    row(3354, "unsupported-header-collections", "PR #553 r1: non-Map/Headers collection shapes are incomplete and withheld", "apifn.redactHeaders", {
      build: badHeaders,
    }, [ex(hidden)], { options: { headerMapCheck: Array(6).fill({ complete: false, absent: [hidden] }) } }),
    row(3354, "unsupported-header-collections-report", "PR #553 r1: unsupported header collections withhold report echo", "apifn.collectThenScrub", {
      build: () => badHeaders().map((headers): Exchange => ({
        name: "r", status: "error", error: echoOf(hidden), request: { url: GET, headers: {} }, response: { headers, body: "" },
      })),
    }, [ex(hidden)], { options: { report: true, complete: false, absent: [hidden], withheld: ["error"] } }),
    row(3370, "branded-header-collections", "PR #553 r1: Map and Headers brands read complete through intrinsic entries", "apifn.redactHeaders", {
      build: goodHeaders,
    }, [ex(hidden)], {
      options: {
        headerMapCheck: Array(10).fill({ complete: true, sortedHeaders: [[AUTH, `Bearer ${hidden}`], ["x-a", "1"]] }),
        keeps: Array(10).fill("1"),
      },
    }),
    captured(3370, "branded-header-collections-collect", "PR #553 r1: Map and Headers brands captured by both collectors", hidden,
      goodHeaders().flatMap((headers): Exchange[] => [{ request: { url: GET, headers } }, { response: { url: GET, headers } }]),
      { hidden: [ex(hidden)], options: { complete: true } }),
    row(3397, "masked-key-collisions-json", "PR #553 r1: colliding masked keys all kept in redactJsonValue", "apifn.redactJsonValue", {
      build: () => [...collisionRows, ...collisionRows].map(([members]) => Object.fromEntries(members)),
    }, [ex(hidden), ex(other)], {
      options: {
        batchJson: true,
        registers: [...Array(6).fill([hidden, other]), ...Array(6).fill([hidden, other, " (2)"])],
      },
      verify: (outs) => collisionCheck(outs, false),
    }),
    row(3397, "masked-key-collisions-body", "PR #553 r1: colliding masked keys all kept in redactBody JSON", "apifn.redactBody",
      [...collisionRows, ...collisionRows].map(([members]) => JSON.stringify(Object.fromEntries(members))),
      [ex(hidden), ex(other)], {
        options: {
          contentType: JSON_CT,
          registers: [...Array(6).fill([hidden, other]), ...Array(6).fill([hidden, other, " (2)"])],
        },
        verify: (outs) => collisionCheck(outs, true),
      }),
    row(3418, "masked-key-linear-work", "PR #553 r1: masked-key collision suffixes named in linear work", "apifn.redactJsonValue",
      { [`g0!${hidden}`]: "safe-0-0", [`g0!${other}`]: "safe-0-1", [`g0!${third}`]: "safe-0-2" }, [ex(hidden), ex(other), ex(third)], {
        work: [40, 320], workMode: "scrub-calls", workMaxRatio: 16,
        register: [hidden, other, third],
        workAt: (groups: number) => {
          const registry = regOf(hidden, other, third, ...Array.from({ length: groups + 2 }, (_, n) => ` (${n + 2})`));
          const body = Object.fromEntries(Array.from({ length: groups }, (_, g) => [hidden, other, third].map((v, k) => [`g${g}!${v}`, `safe-${g}-${k}`])).flat());
          return { body, registry, expectedKeys: groups * 3 };
        },
      }),
    row(3432, "untouched-keys-kept", "PR #553 r1: guard keys untouched by registry keep their names", "apifn.redactJsonValue",
      { a: 1, b: { c: 2 } }, [], { register: [hidden], safe: ["a", "b", "c"], options: { expected: [JSON.stringify({ a: 1, b: { c: 2 } })] } }),
  ];
}

// PR #553 review round 2 (lines 3438 to 3680; 19 blocks).
function pr553Round2(): RedactionCase[] {
  const hidden = word("test", "hidden", "value");
  const other = word("test", "other", "value");
  const third = word("test", "third", "value");
  const arrLen = (len: string[]): unknown[] => new Proxy([hidden], {
    get: (target, key, receiver) => (key === "length" ? len : Reflect.get(target, key, receiver)),
  });
  const delObj = (): Loose => {
    const value = Object.create({ note: hidden }) as Loose;
    Object.defineProperty(value, "first", { enumerable: true, get: () => (delete value.note, 1) });
    value.note = "safe-note";
    return value;
  };
  const delArr = (): unknown[] => {
    const list: unknown[] = Object.setPrototypeOf([0, "safe"], Object.assign(Object.create(Array.prototype), { 1: hidden }));
    Object.defineProperty(list, 0, { enumerable: true, get: () => (delete list[1], 1) });
    return list;
  };
  const nonEnumPair = (): unknown[] => Object.defineProperty([SECRET, other], 0, { enumerable: false });
  const badDesc = (): Loose => new Proxy({ broken: "safe", [SECRET]: other, ok: 1 }, {
    getOwnPropertyDescriptor: (target, key) => {
      if (key === "broken") throw new Error("unreadable slot");
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const digitKeys = Array.from({ length: 120 }, (_, i) => word("test", "key", String(i)));
  const digits = Array.from({ length: 60 }, (_, i) => String(1000 + i));
  const paddedDigits = Array.from({ length: 120 }, (_, i) => String(i + 2).padStart(4, "0"));
  const digitBody = Object.fromEntries(digitKeys.map((k, i) => [k, `safe-${i}`]));
  const digitSafeSorted = JSON.stringify(digitKeys.map((_, i) => `safe-${i}`).sort());
  const checkDigitOut = (out: Loose): boolean => {
    const keysText = Object.keys(out).join("\n");
    return Object.keys(out).length === digitKeys.length
      && JSON.stringify(Object.values(out).sort()) === digitSafeSorted
      && digits.every((d) => !keysText.includes(`(${d})`));
  };
  const replacedIterHeaders = (): Headers => {
    const h = new Headers([["x-a", "1"], [AUTH, `Bearer ${hidden}`]]);
    Object.defineProperty(h, Symbol.iterator, { value: function* () {} });
    return h;
  };
  const numDigits = "123456789";
  const nestedPos = (name: string): Exchange[] => [
    { request: { url: `${H}/cb?${name}=${numDigits}` } },
    { request: { url: `${H}/cb#${name}=${numDigits}` } },
    { response: { headers: JSON_TYPE, body: JSON.stringify({ [name]: Number(numDigits) }) } },
  ];
  const formBody = `a=1&next=${encode(userinfo(hidden))}&ok=1`;

  return [
    row(3456, "array-list-length-withheld", "PR #553 r2: array whose length reads as a list is withheld", "apifn.redactJsonValue", {
      build: () => [[], ["0"]].map((len) => [arrLen([...len]), { [SECRET]: other }]),
    }, [ex(hidden), ex(other)], {
      options: { batchJson: true, walkCapture: { unparsed: true }, expected: Array(2).fill(JSON.stringify([TOO_LARGE, { [SECRET]: MARK }])) },
    }),
    row(3456, "array-list-length-collect", "PR #553 r2: array whose length reads as a list still captures sibling", "apifn.collectThenScrub", {
      build: () => [[], ["0"]].map((len): Exchange => ({ response: { body: [arrLen([...len]), { [SECRET]: other }] }, echo: echoOf(other) })),
    }, [ex(other)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`) } }),
    row(3465, "getter-deletes-later-key", "PR #553 r2: earlier getter deleting later key leaks no inherited value", "apifn.redactJsonValue", {
      build: delObj,
    }, [ex(hidden)], { options: { walkCapture: { unparsed: true }, expected: [JSON.stringify({ first: 1, note: "safe-note" })] }, safe: ["safe-note"] }),
    row(3465, "getter-deletes-later-key-public", "PR #553 r2: public redactJsonValue leaks no inherited value when getter deletes later key", "apifn.redactJsonValue", {
      build: () => ({ list: [delObj()] }),
    }, [ex(hidden)]),
    row(3478, "getter-deletes-array-index", "PR #553 r2: earlier getter deleting later array index leaks no inherited value", "apifn.redactJsonValue", {
      build: () => ({ list: delArr() }),
    }, [ex(hidden)], { options: { walkCapture: { unparsed: true }, expected: [JSON.stringify({ list: [1, "safe"] })] }, safe: ["safe"] }),
    row(3478, "getter-deletes-array-index-public", "PR #553 r2: public redactJsonValue leaks no inherited value when getter deletes array index", "apifn.redactJsonValue", {
      build: () => ({ list: delArr() }),
    }, [ex(hidden)], { safe: ["safe"] }),
    row(3490, "non-enumerable-array-index", "PR #553 r2: non-enumerable own array index credential pair is masked and captured", "apifn.redactJsonValue", {
      build: () => [nonEnumPair(), { nested: [nonEnumPair()] }],
    }, [ex(other)], {
      options: { batchJson: true, expected: [JSON.stringify([SECRET, MARK]), JSON.stringify({ nested: [[SECRET, MARK]] })] },
    }),
    captured(3490, "non-enumerable-array-index-collect", "PR #553 r2: non-enumerable own array index pair captured by both collectors", other,
      both(() => ({ url: GET, body: [nonEnumPair()] }), echoOf(other)), { hidden: [ex(other)], options: { complete: true } }),
    row(3502, "throwing-descriptor-slot", "PR #553 r2: slot whose descriptor throws withholds container and masks sibling", "apifn.redactJsonValue", {
      build: () => ({ data: badDesc(), sibling: { [SECRET]: other } }),
    }, [ex(other)], { options: { walkCapture: { unparsed: true }, expected: [JSON.stringify({ data: TOO_LARGE, sibling: { [SECRET]: MARK } })] } }),
    row(3502, "throwing-descriptor-slot-collect", "PR #553 r2: slot whose descriptor throws still captures sibling in both collectors", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, body: [badDesc(), { [SECRET]: other }] }), echoOf(other)),
    }, [ex(other)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`) } }),
    row(3525, "duplicate-key-marker-collision", "PR #553 r2: duplicate access_token then registered key beside literal marker key", "apifn.redactBody",
      [`{"${ACCESS}":"${hidden}","${ACCESS}":"${other}","data":{"${hidden}":"keep-one","${MARK}":"keep-two"}}`],
      [ex(hidden), ex(other)], {
        options: { contentType: JSON_CT, parses: true },
        verify: ([raw]) => {
          const out = JSON.parse(raw as string) as { [k: string]: unknown; data: Record<string, string> };
          return out[ACCESS] === MARK && JSON.stringify(Object.values(out.data).sort()) === JSON.stringify(["keep-one", "keep-two"]) && out.data[MARK] === "keep-two";
        },
      }),
    row(3534, "sibling-containers-shared-suffix", "PR #553 r2: sibling containers draw colliding suffixes from one count per walk", "apifn.redactJsonValue",
      Array.from({ length: 200 }, (_, g) => ({ [hidden]: `a${g}`, [other]: `b${g}`, [third]: `c${g}` })),
      [ex(hidden), ex(other), ex(third)], {
        register: [hidden, other, third],
        verify: ([out]) => {
          const list = out as Loose[];
          const suffixes = list.flatMap((m) => Object.keys(m).filter((k) => k !== MARK).map((k) => Number(/\((\d+)\)$/.exec(k)![1])));
          return list.every((m) => Object.keys(m).length === 3)
            && suffixes.sort((a, b) => a - b).every((v, i) => v === i + 2) && suffixes.length === 400;
        },
      }),
    row(3544, "digit-like-registry-keys", "PR #553 r2: registry of digit-like values ends with distinct names and no registered digit", "apifn.redactJsonValue",
      [digitBody, digitBody], [ex(digitKeys[0]!), ex(digitKeys[119]!)], {
        options: { batchJson: true, registers: [[...digitKeys, ...paddedDigits], [...digitKeys, ...digits]] },
        verify: (outs) => outs.every((raw) => checkDigitOut(raw as Loose)),
      }),
    row(3544, "digit-like-registry-keys-body", "PR #553 r2: digit-like registry keys in redactBody JSON", "apifn.redactBody",
      [JSON.stringify(digitBody), JSON.stringify(digitBody)], [ex(digitKeys[0]!), ex(digitKeys[119]!)], {
        options: { contentType: JSON_CT, parses: true, registers: [[...digitKeys, ...paddedDigits], [...digitKeys, ...digits]] },
        verify: (outs) => outs.every((raw) => checkDigitOut(JSON.parse(raw as string) as Loose)),
      }),
    row(3564, "headers-replaced-iterator", "PR #553 r2: native Headers with replaced Symbol.iterator yields real pairs", "apifn.redactHeaders", {
      build: () => [replacedIterHeaders()],
    }, [ex(hidden)], {
      options: { headerMapCheck: [{ complete: true, sortedHeaders: [[AUTH, `Bearer ${hidden}`], ["x-a", "1"]] }] },
    }),
    captured(3564, "headers-replaced-iterator-collect", "PR #553 r2: native Headers with replaced iterator captured by collectResponse", hidden,
      [{ response: { headers: replacedIterHeaders() } }], { hidden: [ex(hidden)], options: { complete: true } }),
    row(3582, "redact-header-map-throwing-getter", "PR #553 r2: redactHeaderMap reports header whose getter throws as unparsed", "apifn.redactHeaders", {
      build: () => [Object.defineProperty({ [AUTH]: `Bearer ${hidden}` }, "x-b", { enumerable: true, get: () => { throw new Error("unreadable header"); } })],
    }, [ex(hidden)], { options: { headerMapCheck: [{ complete: false, unparsed: true }] } }),
    row(3590, "object-literal-headers-adapter", "PR #553 r2: object-literal adapter with forEach/get/append is incomplete and withheld", "apifn.redactHeaders", {
      build: () => [{ forEach: (visit: (v: string, k: string) => void) => visit(`Bearer ${hidden}`, AUTH), get: () => undefined, append: () => undefined }],
    }, [ex(hidden)], { options: { headerMapCheck: [{ complete: false, absent: [hidden] }] } }),
    captured(3601, "nested-configured-capture", "PR #553 r2: nested return?custom-count registers its number across query, fragment and JSON", numDigits,
      nestedPos("return?custom-count"), { options: { redactHeaders: ["custom-count"], complete: true } }),
    row(3601, "nested-unconfigured-not-captured", "PR #553 r2: nested unconfigured rate-limit count does not register", "apifn.collectThenScrub",
      collected(numDigits, nestedPos("return?x-ratelimit-remaining")), [], { safe: [numDigits], options: { complete: true, echoed: Array(3).fill(echoOf(numDigits)) } }),
    row(3614, "nested-configured-json-emitter", "PR #553 r2: JSON emitter masks nested configured count and keeps unconfigured", "apifn.redactJsonValue",
      { "return?custom-count": 1234, "return?x-auth-token-count": 5678 }, [ex("1234")], {
        safe: ["5678"],
        options: { redactHeaders: ["custom-count"], expected: [JSON.stringify({ "return?custom-count": MARK, "return?x-auth-token-count": 5678 })] },
      }),
    row(3621, "text-plain-form-param", "PR #553 r2: text/plain with form-like parameter runs text scanner", "apifn.redactBody",
      [`note: Authorization: Bearer ${hidden}`, `see ${userinfo(hidden)} and more`, `${SECRET}: ${hidden}`],
      [ex(hidden)], {
        options: { contentType: `${PLAIN}; profile=${FORM}` },
        verify: (outs) => outs.every((out, i) => out === redactBody(
          [`note: Authorization: Bearer ${hidden}`, `see ${userinfo(hidden)} and more`, `${SECRET}: ${hidden}`][i]!,
          { contentType: PLAIN },
        )),
      }),
    row(3633, "two-form-headers-joined", "PR #553 r2: two form Content-Type fields select form pass and mask userinfo", "apifn.redactBody",
      [formBody], [ex(hidden)], { options: { contentType: `${FORM}, ${FORM}`, matches: ["^a=1&next=.*&ok=1$"] } }),
    captured(3633, "two-form-headers-joined-collect", "PR #553 r2: two form Content-Type fields capture userinfo in both collectors", hidden,
      both(() => ({ url: GET, headers: new Headers([["content-type", FORM], ["content-type", FORM]]), body: formBody }), echoOf(hidden)),
      { hidden: [ex(hidden)], options: { complete: true } }),
    row(3644, "mixed-form-and-other-ambiguous", "PR #553 r2: list mixing form with another type withholds body", "apifn.redactBody",
      [formBody, formBody], [ex(hidden)], {
        options: { contentTypes: [`${PLAIN}, ${FORM}`, `${FORM}; charset=utf-8, ${JSON_CT}`], absent: [hidden, "ok=1"] },
      }),
    row(3644, "mixed-form-and-other-collect", "PR #553 r2: list mixing form with another type makes collection incomplete", "apifn.collectThenScrub",
      [`${PLAIN}, ${FORM}`, `${FORM}; charset=utf-8, ${JSON_CT}`].map((ct): Exchange => ({ request: { url: GET, headers: { "content-type": ct }, body: formBody } })),
      [ex(hidden)], { options: { complete: false } }),
    row(3653, "form-with-charset", "PR #553 r2: form body with charset parameter splits by key", "apifn.redactBody",
      [`a=1&${ACCESS}=${hidden}&b=2`], [ex(hidden)], {
        safe: ["a=1", "b=2"],
        options: { contentType: "Application/X-WWW-Form-Urlencoded; charset=utf-8", expected: [`a=1&${ACCESS}=${MARK}&b=2`] },
      }),
    row(3660, "json-escaped-quotes-linear", "PR #553 r2: JSON with long escaped-quote runs scanned in linear time", "apifn.redactBody",
      (n: number) => [JSON.stringify({ a: '"\\'.repeat(n), b: 1234 })], [], {
        safe: ["1234"], register: ["98765432"], options: { contentType: JSON_CT },
        work: [50_000, 400_000], workPublic: true, workMinBaseMs: 1,
      }),
    row(3675, "json-number-beside-escaped-quotes", "PR #553 r2: registered number masked beside escaped-quote strings", "apifn.redactBody",
      [JSON.stringify({ text: 'a \\" 98765432 \\"', n: 98765432 })], [ex("98765432")], {
        register: ["98765432"],
        options: { contentType: JSON_CT, parses: true, jsonFields: { text: `a \\" ${MARK} \\"`, n: MARK } },
      }),
  ];
}

// PR #553 review round 3 (lines 3682 to 3983; 17 blocks).
function pr553Round3(): RedactionCase[] {
  const hidden = word("test", "hidden", "value");
  const bearer = `Bearer ${hidden}`;
  const ok: [string, string] = ["x-ok", "1"];
  const delPair = (): unknown[] => {
    const pair: unknown[] = [undefined, hidden];
    Object.defineProperty(pair, 0, { enumerable: true, configurable: true, get: () => (delete pair[1], SECRET) });
    return pair;
  };
  const delMember = (proto: object): Loose => {
    const value = Object.create(proto) as Loose;
    Object.defineProperty(value, "first", { enumerable: true, get: () => (delete value[SECRET], 1) });
    value[SECRET] = hidden;
    return value;
  };
  const decoyCall = (): string => "test-decoy-value";
  const callMember = (): unknown => ({ data: Object.defineProperty({}, SECRET, { enumerable: true, get: Object.assign(() => hidden, { call: decoyCall }) }) });
  const callPair = (): unknown => ({ data: Object.defineProperty([SECRET, "x"], 1, { enumerable: true, get: Object.assign(() => hidden, { call: decoyCall }) }) });
  const growPair = (): unknown[] => {
    let reads = 0;
    return new Proxy([SECRET, hidden], {
      get: (target, key, receiver) => (key === "length" ? ((reads += 1) === 1 ? 1 : 2) : Reflect.get(target, key, receiver)),
    });
  };
  const flipEnum = (): object => {
    let flipped = false;
    return new Proxy({ [SECRET]: hidden, ok: 1 }, {
      getOwnPropertyDescriptor: (target, key) => {
        const slot = Reflect.getOwnPropertyDescriptor(target, key);
        if (key === "ok") flipped = true;
        return key === SECRET && slot ? { ...slot, enumerable: flipped } : slot;
      },
    });
  };
  const trapCounts = new Map<string, number>();
  const pairWith = (own: unknown[], slots: Record<number, unknown>): unknown[] => {
    const pair: unknown[] = Object.setPrototypeOf(own, inherited(slots));
    pair.length = 2;
    return pair;
  };
  const holeHeaders = (): unknown[] => [
    // eslint-disable-next-line no-sparse-arrays
    Object.setPrototypeOf([, ok], inherited({ 0: [AUTH, bearer] })),
    [pairWith([], { 0: AUTH }), ok],
    [pairWith([AUTH], { 1: bearer }), ok],
    // eslint-disable-next-line no-sparse-arrays
    [, ok],
  ];
  const shrinkHeaders = (): unknown[] => [
    [["x-ok", "1"], [AUTH, bearer]],
    Object.assign(Object.create(null) as object, { "x-ok": "1", [AUTH]: bearer }),
  ].map((base) => {
    let reads = 0;
    return new Proxy(base as object, {
      get: (target, key, receiver) => (key === "length" && (reads += 1) === 1 ? 1 : Reflect.get(target, key, receiver)),
      ownKeys: (target) => ((reads += 1) === 1 ? ["x-ok"] : Reflect.ownKeys(target)),
    });
  });
  const delHeaderRecord = (): Loose => {
    const rec: Loose = {};
    Object.defineProperty(rec, "x-a", { enumerable: true, configurable: true, get: () => (delete rec[AUTH], "1") });
    rec[AUTH] = bearer;
    return rec;
  };
  const body = `safe=1&${SECRET}=${hidden}&ok=2`;
  const quotedCommas = [`${FORM}; profile="a,b"`, `${FORM}; profile="a\\",b"`, `${FORM}; note="x;y,z"; charset=utf-8`, `${FORM}; profile="a,b", ${FORM}`];
  const badQuotes = [
    `${FORM}; profile="a,b`, `${PLAIN}; profile="unfinished, ${FORM}`, `${PLAIN}; p="unfinished, ${FORM}; profile="`,
    `${PLAIN}; p=a"b, ${FORM}; q="c"`, `${FORM}; p=a"b, ${PLAIN}; q="c"`, `${FORM}; profile="a,b", ${PLAIN}`,
  ];
  const encodedBody = `a=1&next=${encode(userinfo(hidden))}`;
  const spanningHeaders = (): Headers => new Headers([["content-type", `${PLAIN}; p="unfinished`], ["content-type", `${FORM}; profile="`]]);
  const crossFieldPairs: Array<Array<[string, string]>> = [
    [["content-type", `${PLAIN}; profile="unfinished`], ["content-type", FORM]],
    [["content-type", `${FORM}; p="x`], ["content-type", `${PLAIN}"`]],
  ];
  const mixedPairs: Array<Array<[string, string]>> = [
    [["content-type", PLAIN], ["content-type", FORM]],
    [["content-type", FORM], ["Content-Type", PLAIN]],
  ];

  return [
    row(3700, "pair-getter-deletes-index1", "PR #553 r3: pair index-0 getter deleting index 1 still masks and captures", "apifn.redactJsonValue", {
      build: delPair,
    }, [ex(hidden)], { options: { walkCapture: { unparsed: true, found: [hidden] }, expected: [JSON.stringify([SECRET, MARK])] } }),
    row(3700, "pair-getter-deletes-index1-collect", "PR #553 r3: pair index-0 getter deleting index 1 throws incomplete and captures", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, body: { data: delPair() } }), echoOf(hidden)),
    }, [ex(hidden)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`) } }),
    row(3717, "object-member-deleted-by-getter", "PR #553 r3: object member deleted by getter masks admitted value, never inherited", "apifn.redactJsonValue", {
      build: () => [{ data: delMember({}) }, { data: delMember({ [SECRET]: "test-inherited-value" }) }],
    }, [ex(hidden), ex("test-inherited-value")], {
      options: { batchJson: true, walkCapture: { found: [hidden] }, expected: Array(2).fill(JSON.stringify({ data: { first: 1, [SECRET]: MARK } })) },
    }),
    row(3734, "getter-with-own-call-member", "PR #553 r3: getter with own call member runs admitted getter and captures", "apifn.collectThenScrub", {
      build: () => [callMember, callPair].flatMap((make) => both(() => ({ url: GET, body: make() }), echoOf(hidden))),
    }, [ex(hidden)], { options: { complete: false, echoed: Array(4).fill(`echo ${MARK}`) } }),
    row(3734, "getter-with-own-call-member-json", "PR #553 r3: getter with own call member masks value in redactJsonValue", "apifn.redactJsonValue", {
      build: () => [callMember(), callPair()],
    }, [ex(hidden)], { options: { batchJson: true } }),
    row(3748, "proxy-pair-length-grows", "PR #553 r3: Proxy pair length 1 then 2 reports capture incomplete", "apifn.redactJsonValue", {
      build: () => ({ data: growPair() }),
    }, [ex(hidden)], { options: { walkCapture: { unparsed: true } } }),
    row(3748, "proxy-pair-length-grows-collect", "PR #553 r3: Proxy pair length 1 then 2 throws incomplete in both collectors", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, body: { data: growPair() } }), "safe"),
    }, [], { safe: ["safe"], options: { complete: false } }),
    row(3762, "proxy-member-turns-enumerable", "PR #553 r3: record Proxy turning credential enumerable reports incomplete", "apifn.redactJsonValue", {
      build: () => ({ data: flipEnum() }),
    }, [ex(hidden)], { options: { walkCapture: { unparsed: true } } }),
    row(3762, "proxy-member-turns-enumerable-collect", "PR #553 r3: record Proxy turning credential enumerable throws in both collectors", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, body: { data: flipEnum() } }), "safe"),
    }, [], { safe: ["safe"], options: { complete: false } }),
    row(3782, "sparse-at-admission-complete", "PR #553 r3: sparse-at-admission array reports complete and keeps positions", "apifn.redactJsonValue", {
      // eslint-disable-next-line no-sparse-arrays
      build: () => ({ list: ["a", , "b"] }),
    }, [], {
      safe: ["a", "b"],
      options: { walkCapture: { unparsed: false } },
      verify: ([out]) => {
        const list = (out as { list: unknown[] }).list;
        return list.length === 3 && list[0] === "a" && list[1] === undefined && list[2] === "b";
      },
    }),
    row(3789, "prototype-backed-hole", "PR #553 r3: prototype-backed hole never read, incomplete, siblings kept", "apifn.redactJsonValue", {
      build: () => {
        const list: unknown[] = Object.setPrototypeOf([SECRET], inherited({ 1: hidden }));
        list.length = 2;
        return { list, ok: [SECRET, "test-other-value"] };
      },
    }, [ex(hidden), ex("test-other-value")], {
      options: { walkCapture: { unparsed: true } },
      verify: ([out]) => JSON.stringify((out as Loose).ok) === JSON.stringify([SECRET, MARK]),
    }),
    row(3799, "proxy-array-traps-once", "PR #553 r3: Proxy array traps run at most once per slot (length read 3x)", "apifn.redactJsonValue", {
      build: () => {
        trapCounts.clear();
        const inc = (k: string) => void trapCounts.set(k, (trapCounts.get(k) ?? 0) + 1);
        return [new Proxy([SECRET, hidden], {
          getOwnPropertyDescriptor: (t, k) => (inc(`descriptor ${String(k)}`), Reflect.getOwnPropertyDescriptor(t, k)),
          get: (t, k, r) => (inc(`get ${String(k)}`), Reflect.get(t, k, r)),
          has: (t, k) => (inc(`has ${String(k)}`), Reflect.has(t, k)),
        })];
      },
    }, [ex(hidden)], {
      options: { walkCapture: { found: [hidden] }, expected: [JSON.stringify([[SECRET, MARK]])] },
      verify: () => trapCounts.size > 0 && [...trapCounts].every(([k, n]) => n === (k === "get length" ? 3 : 1)),
    }),
    row(3822, "header-own-slots-only", "PR #553 r3: header lists read own slots only, incomplete, siblings read", "apifn.redactHeaders", {
      build: holeHeaders,
    }, [ex(hidden)], {
      options: { headerMapCheck: Array(4).fill({ complete: false, headers: [ok], unparsed: true }), keeps: Array(4).fill("1") },
    }),
    row(3822, "header-own-slots-only-collect", "PR #553 r3: header list holes throw incomplete in collectRequest", "apifn.collectThenScrub", {
      build: () => holeHeaders().map((headers): Exchange => ({ request: { url: GET, headers } })),
    }, [ex(hidden)], { options: { complete: false } }),
    row(3841, "header-proxy-shrinks", "PR #553 r3: shrinking header Proxy is incomplete, readable header kept", "apifn.redactHeaders", {
      build: shrinkHeaders,
    }, [ex(hidden)], {
      options: { headerMapCheck: Array(2).fill({ complete: false, headers: [ok], unparsed: true }) },
    }),
    row(3841, "header-proxy-shrinks-collect", "PR #553 r3: shrinking header Proxy throws incomplete in both collectors", "apifn.collectThenScrub", {
      build: () => [
        ...shrinkHeaders().map((headers): Exchange => ({ request: { url: GET, headers } })),
        ...shrinkHeaders().map((headers): Exchange => ({ response: { url: GET, headers } })),
      ],
    }, [ex(hidden)], { options: { complete: false } }),
    row(3863, "header-record-getter-deletes-key", "PR #553 r3: record getter deleting later key still masks and reports incomplete", "apifn.redactHeaders", {
      build: () => [delHeaderRecord()],
    }, [ex(hidden)], {
      options: { headerMapCheck: [{ complete: false, headers: [["x-a", "1"], [AUTH, bearer]] }] },
    }),
    row(3863, "header-record-getter-deletes-key-collect", "PR #553 r3: record getter deleting later key captures and throws", "apifn.collectThenScrub", {
      build: () => ({ request: { url: GET, headers: delHeaderRecord() }, echo: echoOf(hidden) }),
    }, [ex(hidden)], { options: { complete: false, echoed: [`echo ${MARK}`] } }),
    row(3881, "form-quoted-comma", "PR #553 r3: comma inside quoted parameter selects form pass", "apifn.redactBody",
      Array(4).fill(body), [ex(hidden)], {
        options: { internalEmitter: true, bodyCapture: { unparsed: false }, contentTypes: quotedCommas, expected: Array(4).fill(`safe=1&${SECRET}=${MARK}&ok=2`) },
      }),
    captured(3881, "form-quoted-comma-collect", "PR #553 r3: comma inside quoted parameter completes capture in both collectors", hidden,
      quotedCommas.flatMap((ct) => both(() => ({ url: GET, headers: { "content-type": ct }, body }), echoOf(hidden))),
      { hidden: [ex(hidden)], options: { complete: true } }),
    row(3897, "form-unterminated-or-stray-quote", "PR #553 r3: unterminated or stray quote in Content-Type withholds body", "apifn.redactBody",
      Array(6).fill(body), [ex(hidden)], {
        options: { internalEmitter: true, bodyCapture: { unparsed: true }, contentTypes: badQuotes, absent: ["safe=1", hidden] },
      }),
    row(3910, "headers-coalesced-quote-encoded", "PR #553 r3: coalesced Headers spanning quote withholds encoded userinfo", "apifn.redactBody",
      [encodedBody], [ex(hidden)], { options: { contentType: spanningHeaders().get("content-type")! } }),
    row(3910, "headers-coalesced-quote-encoded-collect", "PR #553 r3: coalesced Headers spanning quote throws in both collectors", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, headers: spanningHeaders(), body: encodedBody }), "safe"),
    }, [], { safe: ["safe"], options: { complete: false } }),
    row(3920, "quote-never-closes-across-fields", "PR #553 r3: quote opened in one Content-Type field never closes in next", "apifn.redactBody",
      [encodedBody, encodedBody], [ex(hidden)], {
        options: { contentTypes: crossFieldPairs.map((pairs) => headerValue(pairs, "content-type")) },
      }),
    row(3920, "quote-never-closes-across-fields-collect", "PR #553 r3: quote across separate Content-Type fields throws in both collectors", "apifn.collectThenScrub",
      crossFieldPairs.flatMap((headers) => both(() => ({ url: GET, headers, body: encodedBody }), "safe")),
      [], { safe: ["safe"], options: { complete: false } }),
    row(3931, "every-content-type-field-read", "PR #553 r3: form field followed by text/plain withholds in both collectors", "apifn.collectThenScrub",
      mixedPairs.flatMap((headers) => both(() => ({ url: GET, headers, body }), "safe")),
      [], {
        safe: ["safe"],
        options: { complete: false },
        verify: () => headerValue([["Content-Type", FORM], ["x-a", "1"], ["content-type", PLAIN]], "content-type") === `${FORM},\n${PLAIN}`,
      }),
    row(3968, "naming-work-linear-scrub-chars", "PR #553 r3: characters scrubbed across walkJson and dropped-member pass grow linearly", "apifn.redactBody",
      [`{"s0":{"${word("test", "reg", "0")}":"safe-0","${ACCESS}":"${word("test", "first", "0")}","${ACCESS}":"${word("test", "second", "0")}"}}`],
      [ex(word("test", "reg", "0"))], {
        work: [40, 320], workMode: "scrub-chars", register: [word("test", "reg", "0")], options: { contentType: JSON_CT },
        workAt: (n: number) => {
          const pad = "k".repeat(200);
          const values = Array.from({ length: n }, (_, i) => word("test", "reg", String(i)));
          const member = (k: string, v: string) => `${JSON.stringify(k)}:${JSON.stringify(v)}`;
          const object = (g: number) => `{${[
            ...values.map((v, i) => member(`${pad}${v}`, `safe-${i}`)),
            ...values.map((_, k) => member(`${pad}${MARK} (${k + 2})`, `literal-${k}`)),
            member(ACCESS, word("test", "first", String(g))),
            member(ACCESS, word("test", "second", String(g))),
          ].join(",")}}`;
          return {
            body: `{${Array.from({ length: 4 }, (_, g) => `"s${g}":${object(g)}`).join(",")}}`,
            registry: regOf(...values),
            expectedKeys: 2 * n + 1,
            absent: word("test", "reg"),
          };
        },
      }),
  ];
}

// PR #553 review round 4 (lines 3985 to 4213; 19 blocks).
function pr553Round4(): RedactionCase[] {
  const hidden = word("test", "hidden", "value");
  const replacement = word("test", "replacement", "value");
  const h1Pair = (): unknown[] => {
    const pair: unknown[] = [undefined, "1"];
    Object.defineProperty(pair, 0, { enumerable: true, configurable: true, get: () => (pair.push("extra"), "x-a") });
    return pair;
  };
  const h1Proxy = (): unknown[] => new Proxy(["x-a", "1"], {
    getOwnPropertyDescriptor: (t, k) => ((k === "1" && t.push("extra")), Reflect.getOwnPropertyDescriptor(t, k)),
  });
  const h3Record = (): Loose => {
    const rec: Loose = {};
    Object.defineProperty(rec, "x-a", { enumerable: true, configurable: true, get: () => ((rec[AUTH] = `Bearer ${replacement}`), "1") });
    rec[AUTH] = `Bearer ${hidden}`;
    return rec;
  };
  const shrink3 = (): unknown[] => new Proxy([AUTH, `Bearer ${hidden}`, "x"], {
    getOwnPropertyDescriptor: (t, k) => {
      const slot = Reflect.getOwnPropertyDescriptor(t, k);
      if (k === "1") (t[1] = `Bearer ${replacement}`), (t.length = 2);
      return slot;
    },
  });
  const w1Pair = (): unknown[] => {
    let reads = 0;
    return new Proxy([SECRET, hidden], {
      get: (t, k, r) => (k === "length" ? ((reads += 1) === 1 ? 3 : 2) : Reflect.get(t, k, r)),
    });
  };
  const w2Obj = (): Loose => {
    const val: Loose = {};
    Object.defineProperty(val, "a", { enumerable: true, configurable: true, get: () => ((val[SECRET] = replacement), "1") });
    val[SECRET] = hidden;
    return val;
  };
  const w3Getter = (swap: boolean): Loose => {
    const x: Loose = { [SECRET]: hidden };
    const z: Loose = {};
    Object.defineProperty(z, "g", { enumerable: true, get: () => ((x[ACCESS] = replacement), "1") });
    return swap ? { z, x } : { x, z };
  };
  let calls4108 = 0;
  const ctrlPairs: Array<[string, string]> = [["x-ok", "1"], [AUTH, `Bearer ${hidden}`]];
  const body = `safe=1&${SECRET}=${hidden}&ok=2`;
  const r4Quoted = [`${FORM}; note="text/plain, text/html"`, `${FORM}; profile="a, text/plain;b"`];
  const r4Coalesced: Array<[string, string]> = [[`${FORM}; p="unfinished`, `${PLAIN}; q="`], [`${PLAIN}; p="unfinished`, `${FORM}; q="`]];
  const r4Both: Array<[string, string | undefined]> = [
    [`${FORM}; note="text/plain, text/html"`, undefined],
    [`${FORM}; p="unfinished`, `${PLAIN}"`],
    [`${FORM}; p="unfinished`, `${PLAIN}; q=x"`],
  ];
  const makeHdr = (a: string, b?: string): Headers => {
    const h = new Headers();
    h.append("content-type", a);
    if (b) h.append("content-type", b);
    return h;
  };
  const marked4157 = `safe=1&note=<${SECRET}>${hidden}</${SECRET}>`;
  const marked4170 = `safe=1&note=<${SECRET}>${hidden}</${SECRET}>&${SECRET}=${replacement}`;
  const stray4202 = [
    `${FORM}; p=a"b, ${PLAIN}; q=c"`, `${FORM}; p="x"y, ${PLAIN}`, `${FORM}; p=a="x, ${PLAIN};y"`, `${FORM}; ="x, ${PLAIN};y"`,
  ];

  return [
    row(3998, "h1-pair-getter-appends", "PR #553 r4 H1: pair name getter appending 3rd slot is incomplete, sibling read", "apifn.redactHeaders", {
      build: () => [[h1Pair(), ["x-ok", "1"]]],
    }, [], { safe: ["x-ok"], options: { headerMapCheck: [{ complete: false, containsHeaders: [["x-ok", "1"]] }] } }),
    row(4004, "h1-proxy-pair-descriptor-appends", "PR #553 r4 H1: Proxy pair descriptor appending 3rd slot is incomplete", "apifn.redactHeaders", {
      build: () => [[h1Proxy(), ["x-ok", "1"]], [["x-a", "1", "extra"], ["x-ok", "1"]]],
    }, [], {
      safe: ["x-ok"],
      options: { headerMapCheck: [{ complete: false, headers: [["x-a", "1"], ["x-ok", "1"]] }, { complete: false, headers: [["x-ok", "1"]] }] },
    }),
    row(4010, "h2-non-text-name-undefined", "PR #553 r4 H2: non-text name with undefined is incomplete; text name with undefined stays complete", "apifn.redactHeaders", {
      build: () => [[[42, undefined], ["x-ok", "1"]], [["x-ok", undefined], ["x-b", "1"]], new Map<unknown, unknown>([[42, undefined]])],
    }, [], {
      safe: ["x-ok", "x-b"],
      options: { headerMapCheck: [{ complete: false, headers: [["x-ok", "1"]] }, { complete: true, headers: [["x-b", "1"]] }, { complete: false, headers: [] }] },
    }),
    row(4016, "h3-record-getter-overwrites", "PR #553 r4 H3: record getter overwriting later admitted member is incomplete, replacement never raw", "apifn.redactHeaders", {
      build: () => [h3Record()],
    }, [ex(hidden), ex(replacement)], {
      options: { headerMapCheck: [{ complete: false, headers: [["x-a", "1"], [AUTH, `Bearer ${hidden}`]] }] },
    }),
    row(4016, "h3-record-getter-overwrites-collect", "PR #553 r4 H3: record getter overwriting later admitted member throws in both collectors", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, headers: h3Record(), body: echoOf(replacement) }), "safe"),
    }, [], { safe: ["safe"], options: { complete: false } }),
    row(4032, "three-slot-pair-shrinks", "PR #553 r4: three-slot pair whose descriptor installs replacement and shrinks to two is incomplete", "apifn.redactHeaders", {
      build: () => [[shrink3(), ["x-ok", "1"]]],
    }, [ex(hidden), ex(replacement)], {
      options: { headerMapCheck: [{ complete: false, containsHeaders: [["x-ok", "1"]] }] },
    }),
    row(4032, "three-slot-pair-shrinks-collect", "PR #553 r4: shrinking three-slot pair throws in both collectors", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, headers: [shrink3(), ["x-ok", "1"]], body: echoOf(replacement) }), "safe"),
    }, [], { safe: ["safe"], options: { complete: false } }),
    row(4047, "proxy-pair-length-list", "PR #553 r4: Proxy pair whose length reads [0, 1] is incomplete", "apifn.redactHeaders", {
      build: () => [[new Proxy(["x-a", "1"], { get: (t, k, r) => (k === "length" ? [0, 1] : Reflect.get(t, k, r)) }), ["x-ok", "1"]]],
    }, [], { safe: ["x-ok"], options: { headerMapCheck: [{ complete: false, headers: [["x-ok", "1"]] }] } }),
    row(4052, "header-controls-complete", "PR #553 r4 controls: plain record, pair list, Map, Headers stay complete", "apifn.redactHeaders", {
      build: () => [Object.fromEntries(ctrlPairs), ctrlPairs, new Map(ctrlPairs), new Headers(ctrlPairs)],
    }, [ex(hidden)], { options: { headerMapCheck: Array(4).fill({ complete: true }) } }),
    row(4059, "w1-shrinking-proxy-pair", "PR #553 r4 W1: Proxy pair admitted at width 3 reading 2 afterwards is withheld without a capture", "apifn.redactJsonValue", {
      build: () => ({ pair: w1Pair(), ok: 1 }),
    }, [ex(hidden)], { safe: ["ok"], verify: ([out]) => (out as Loose).ok === 1 }),
    row(4059, "w1-shrinking-proxy-pair-walk", "PR #553 r4 W1: walkJson reports shrinking Proxy pair incomplete and masks secret", "apifn.redactJsonValue", {
      build: () => ({ pair: w1Pair() }),
    }, [ex(hidden)], { options: { walkCapture: { unparsed: true } } }),
    row(4071, "w2-getter-overwrites-member", "PR #553 r4 W2: getter overwriting later admitted member reports walk incomplete, admitted masked", "apifn.redactJsonValue", {
      build: w2Obj,
    }, [ex(hidden), ex(replacement)], { options: { walkCapture: { unparsed: true }, expected: [JSON.stringify({ a: "1", [SECRET]: MARK })] } }),
    row(4071, "w2-getter-overwrites-member-collect", "PR #553 r4 W2: getter overwriting later member throws in both collectors", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, body: { data: w2Obj() } }), "safe"),
    }, [], { safe: ["safe"], options: { complete: false } }),
    row(4087, "w3-sibling-getter-reshapes", "PR #553 r4 W3: object reshaped by sibling getter in either order is incomplete, leaf captured", "apifn.redactJsonValue", {
      build: () => [w3Getter(false), w3Getter(true)],
    }, [ex(hidden)], { options: { batchJson: true, walkCapture: { unparsed: true, found: [hidden] } } }),
    row(4100, "w3-proxy-ownkeys-reshapes", "PR #553 r4 W3: object reshaped by later Proxy ownKeys is rechecked at end of walk", "apifn.redactJsonValue", {
      build: () => {
        const x: Loose = { [SECRET]: hidden };
        const trap = new Proxy({ ok: 1 }, { ownKeys: (t) => ((x[ACCESS] = replacement), Reflect.ownKeys(t)) });
        return { x, trap };
      },
    }, [ex(hidden)], { options: { walkCapture: { unparsed: true } } }),
    row(4108, "w3-second-ownkeys-recheck", "PR #553 r4 W3: sibling ownKeys reshaping admitted object on 2nd call caught at end", "apifn.redactJsonValue", {
      build: () => {
        calls4108 = 0;
        const x: Loose = { [SECRET]: hidden };
        const trap = new Proxy({ ok: 1 }, { ownKeys: (t) => (((calls4108 += 1) === 2 && (x[ACCESS] = replacement)), Reflect.ownKeys(t)) });
        return { x, trap };
      },
    }, [ex(hidden)], { options: { walkCapture: { unparsed: true, found: [hidden] } }, verify: () => calls4108 >= 2 }),
    row(4119, "drifted-root-withheld", "PR #553 r4: drifted root withheld from output, admitted slots still captured", "apifn.redactJsonValue", {
      build: () => {
        let reads = 0;
        return new Proxy([1, { [SECRET]: hidden }], {
          get: (t, k, r) => (k === "length" ? ((reads += 1) === 1 ? 2 : 1) : Reflect.get(t, k, r)),
        });
      },
    }, [ex(hidden)], { options: { walkCapture: { unparsed: true, found: [hidden] }, expected: [TOO_LARGE] } }),
    row(4128, "json-controls-complete", "PR #553 r4 controls: data-only containers and sparse-at-admission hole stay complete", "apifn.redactJsonValue", {
      // eslint-disable-next-line no-sparse-arrays
      build: () => ({ a: [1, , 3], b: { [SECRET]: hidden, c: [[ACCESS, hidden]] } }),
    }, [ex(hidden)], {
      options: { walkCapture: { unparsed: false } },
      verify: ([out]) => {
        const rec = out as { a: unknown[]; b: Loose };
        return rec.a.length === 3 && rec.a[0] === 1 && rec.a[1] === undefined && rec.a[2] === 3
          && JSON.stringify(rec.b) === JSON.stringify({ [SECRET]: MARK, c: [[ACCESS, MARK]] });
      },
    }),
    row(4139, "quoted-text-plain-both-passes", "PR #553 r4: quoted text/plain parameter runs both passes, prefix kept", "apifn.redactBody",
      [body, body], [ex(hidden)], { options: { internalEmitter: true, bodyCapture: { unparsed: false, found: [hidden] }, contentTypes: r4Quoted, matches: Array(2).fill(`^safe=1&${SECRET}=\\[REDACTED\\]`) } }),
    captured(4139, "quoted-text-plain-both-passes-collect", "PR #553 r4: quoted text/plain parameter completes capture in both collectors", hidden,
      r4Quoted.flatMap((ct) => both(() => ({ url: GET, headers: { "content-type": ct }, body }), echoOf(hidden))),
      { hidden: [ex(hidden)], options: { complete: true } }),
    row(4157, "coalesced-quoted-span-withholds", "PR #553 r4: coalesced native Headers quoted span withholds body", "apifn.redactBody",
      [marked4157, marked4157], [ex(hidden)], { options: { contentTypes: r4Coalesced.map(([a, b]) => makeHdr(a, b).get("content-type")!) } }),
    row(4157, "coalesced-quoted-span-withholds-collect", "PR #553 r4: coalesced native Headers quoted span throws in both collectors", "apifn.collectThenScrub", {
      build: () => r4Coalesced.flatMap(([a, b]) => both(() => ({ url: GET, headers: makeHdr(a, b), body: marked4157 }), "safe")),
    }, [], { safe: ["safe"], options: { complete: false } }),
    row(4170, "form-quoted-bare-type-both", "PR #553 r4: form type with quoted bare type runs both passes", "apifn.redactBody",
      Array(3).fill(marked4170), [ex(hidden), ex(replacement)], {
        options: { internalEmitter: true, bodyCapture: { found: [hidden, replacement] }, contentTypes: r4Both.map(([a, b]) => makeHdr(a, b).get("content-type")!), keeps: Array(3).fill("safe=1") },
      }),
    captured(4170, "form-quoted-bare-type-both-collect", "PR #553 r4: form type with quoted bare type captures in both collectors", replacement,
      r4Both.flatMap(([a, b]) => both(() => ({ url: GET, headers: makeHdr(a, b), body: marked4170 }), echoOf(replacement))),
      { hidden: [ex(replacement)], options: { complete: true } }),
    row(4192, "text-plain-quoted-form-stays-text", "PR #553 r4: text/plain with quoted form mention stays text, complete", "apifn.redactBody",
      [body], [ex(hidden)], { options: { internalEmitter: true, bodyCapture: { unparsed: false }, contentType: `${PLAIN}; note="examples, ${FORM}"`, keeps: ["safe=1"] } }),
    row(4192, "text-plain-quoted-form-stays-text-collect", "PR #553 r4: text/plain with quoted form mention completes in both collectors", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, headers: new Headers({ "content-type": `${PLAIN}; note="examples, ${FORM}"` }), body }), "safe"),
    }, [], { safe: ["safe"], options: { complete: true } }),
    row(4202, "stray-quotes-ambiguous", "PR #553 r4: stray quotes in parameter are ambiguous and withhold body", "apifn.redactBody",
      Array(4).fill(body), [ex(hidden)], { options: { internalEmitter: true, bodyCapture: { unparsed: true }, contentTypes: stray4202, absent: ["safe=1", hidden] } }),
  ];
}

// PR #553 review round 5 + delta review + form-body-media-type-parameter-match (lines 4215 to 4621; 40 blocks).
function pr553Round5AndForm(): RedactionCase[] {
  const hidden = word("test", "hidden", "value");
  const sibling = word("test", "sibling", "value");
  const value = word("test", "fixture", "value");
  const authTok = fake("test-", "hidden-123");
  const basic = Buffer.from(`test-user:${authTok}`).toString("base64");
  const f1aNotes = ["examples, text/plain; charset=utf-8", "text/plain, text/html"];
  const f1aBody = `safe=1&${SECRET}=${hidden}&ok=2`;
  const f1bTypes = [`${FORM}; p="text/plain"`, `${FORM}; note="examples, text/plain; charset=utf-8"`, `${FORM}; p="unfinished, text/plain"`];
  const f1bBody = `token=<${PASS}>&x=${hidden}</${PASS}>`;
  const classTable: Array<[string, boolean | "both" | undefined]> = [
    [FORM, true], [`${FORM}; charset=utf-8`, true], ["Application/X-WWW-Form-Urlencoded ; charset = utf-8", true],
    [`${FORM}; p= "a, b"; q=1`, true], [`${FORM}; profile="a,b", ${FORM}`, true], [`${FORM},\n${FORM}; q="x;y"`, true],
    [`${PLAIN}; charset=utf-8`, false], [`${PLAIN}; profile=${FORM}`, false], [`${PLAIN}, ${FORM}`, undefined],
    [`${FORM}; p="a,b`, undefined], [`${FORM}; p="a\nb"`, undefined], [`${FORM}; p=a"b`, undefined], ['"', undefined], ["", false],
  ];
  const spaces = ["\u00a0", "\u2003", "\ufeff"];
  const throwing = (target: Loose, counter: { reads: number }): Loose =>
    Object.defineProperty(target, "a", { enumerable: true, get: () => { counter.reads += 1; throw new Error("unreadable"); } });
  let c4337 = [0, 0];
  const makeHdr = (a: string, b?: string): Headers => {
    const h = new Headers();
    h.append("content-type", a);
    if (b) h.append("content-type", b);
    return h;
  };
  const [prefix, inner, tail] = [word("test", "prefix"), word("test", "inner", "value"), word("test", "tail")];
  const host = `${word("test", "host", "value")}.example.test`;
  const hostRows = [
    ["Test-Host-Value.Example.Test"],
    ["Test-Host-Value.Example.Test", "\u0130 "],
    ["\uff34est-Host-Value.Example.Test"],
    ["%54est-Host-Value.Example.Test"],
    ["test-host-value\u3002example.test"],
  ] as const;
  const hostBodies = hostRows.map(([spelling, prefix = ""]) => `a=1&note=${prefix}see https://${spelling}/x for more&ok=2`);
  const hostSpans = hostRows.map(([spelling], index): HiddenSpec => index === 0
    ? ex(spelling)
    : { text: spelling, exact: true, path: String(index), scoped: true });
  const bothCT = `${FORM}; p="a, text/plain"`;
  const coalescedCT = makeHdr(`${FORM}; p="unfinished`, `${PLAIN}; q=x"`).get("content-type")!;
  const controls = ["\r", "\u0000", "\u007f"];
  const nonTokenCTs = [
    `${FORM}; p=a(b)`, `${FORM}; p="a"\r`, `${FORM}; p=a\nb`, `${FORM}; p=///`, `${FORM}; p=a/b/c`,
  ];
  const sharedGetterReceivers = (): Loose => {
    const bad: Loose = {};
    const good: Loose = {};
    const read = function (this: object) {
      if (this === bad) throw new Error("unreadable");
      return sibling;
    };
    for (const r of [bad, good]) Object.defineProperty(r, PASS, { enumerable: true, get: read });
    return { bad, good, note: "safe note" };
  };

  return [
    // Round 5 (lines 4227 to 4337; 12 blocks).
    row(4227, "f1a-quoted-type-mention", "PR #553 r5 F1a: quoted type mention keeps safe prefix", "apifn.redactBody",
      [f1aBody, f1aBody], [ex(hidden)], {
        options: { internalEmitter: true, bodyCapture: { unparsed: false, found: [hidden] }, contentTypes: f1aNotes.map((note) => `${FORM}; note="${note}"`), expected: Array(2).fill(`safe=1&${SECRET}=${MARK}`) },
      }),
    captured(4227, "f1a-quoted-type-mention-collect", "PR #553 r5 F1a: quoted type mention completes collection in both collectors", hidden,
      f1aNotes.flatMap((note) => both(() => ({ url: GET, headers: { "content-type": `${FORM}; note="${note}"` }, body: f1aBody }), echoOf(hidden))),
      { hidden: [ex(hidden)], options: { complete: true } }),
    row(4241, "f1b-opening-xml-tag", "PR #553 r5 F1b: opening XML tag masked under both readings without form cutting it", "apifn.redactBody",
      Array(3).fill(f1bBody), [ex(hidden)], { options: { contentTypes: f1bTypes } }),
    row(4241, "f1b-opening-xml-tag-internal", "PR #553 r5 F1b: redactBodyIn handles opening XML tag", "apifn.redactBody",
      Array(3).fill(f1bBody), [ex(hidden)], { options: { internalEmitter: true, contentTypes: f1bTypes } }),
    row(4241, "f1b-opening-xml-tag-collect", "PR #553 r5 F1b: both collectors complete on opening XML tag across all three media types", "apifn.collectThenScrub",
      f1bTypes.flatMap((ct) => both(() => ({ url: GET, headers: { "content-type": ct }, body: f1bBody }), "safe")),
      [ex(hidden)], { safe: ["safe"], options: { complete: true } }),
    row(4252, "form-classification-table", "PR #553 r5: RFC 9110 Content-Type form classification table", "apifn.redactBody",
      Array(classTable.length).fill("a=1"), [], {
        safe: ["a=1"],
        options: { contentTypes: classTable.map(([ct]) => ct), formClass: classTable.map(([, expected]) => expected) },
      }),
    row(4271, "non-ascii-whitespace-quoted-type", "PR #553 r5: non-ASCII whitespace before quoted media type classifies both/withholds", "apifn.redactBody",
      Array(6).fill("page=1&limit=2"), [], {
        safe: ["page=1"],
        options: {
          internalEmitter: true,
          bodyCapture: [
            { unparsed: false }, { unparsed: false }, { unparsed: false },
            { unparsed: true }, { unparsed: true }, { unparsed: true },
          ],
          contentTypes: [
            ...spaces.map((s) => `${PLAIN}; note="example,${s}${FORM}; q=x"`),
            ...spaces.map((s) => `${PLAIN}; note="example,${s}${FORM}; q="`),
          ],
          formClass: ["both", "both", "both", undefined, undefined, undefined],
          expected: ["page=1&limit=2", "page=1&limit=2", "page=1&limit=2", MARK, MARK, MARK],
        },
      }),
    row(4271, "non-ascii-whitespace-quoted-type-collect", "PR #553 r5: non-ASCII whitespace ambiguous metadata throws in both collectors", "apifn.collectThenScrub",
      spaces.flatMap((s) => both(() => ({ url: GET, headers: { "content-type": `${PLAIN}; note="example,${s}${FORM}; q="` }, body: "page=1&limit=2" }), "safe")),
      [], { safe: ["safe"], options: { complete: false } }),
    row(4289, "api80-todo-auth-scheme-case", "PR #553 r5 (API-80): synthetic credential after bEaReR or bAsIc masked and captured", "apifn.redactText",
      [`sent bEaReR ${authTok} upstream`, `sent bAsIc ${basic} upstream`, "basic instructions and bearer of ordinary news"],
      [ex(authTok), basic], {
        safe: ["basic instructions and bearer of ordinary news"],
        options: { expected: [`sent bEaReR ${MARK} upstream`, `sent bAsIc ${MARK} upstream`, "basic instructions and bearer of ordinary news"] },
      }),
    captured(4289, "api80-todo-auth-scheme-case-collect", "PR #553 r5 (API-80): bEaReR and bAsIc captured by both collectors", authTok,
      [
        ...both(() => ({ headers: { "content-type": PLAIN }, body: `sent bEaReR ${authTok} upstream` }), echoOf(authTok)),
        ...both(() => ({ headers: { "content-type": PLAIN }, body: `sent bAsIc ${basic} upstream` }), echoOf(authTok)),
      ], { hidden: [ex(authTok)], options: { complete: true } }),
    row(4290, "api80-todo-adjacent-scheme-label", "PR #553 r5 (API-80): rejected candidate leaves adjacent scheme label to be read", "apifn.redactText",
      [`Bearer Basic ${basic}`, `Basic bEaReR ${authTok}`], [basic, ex(authTok)], {
        options: { expected: [`Bearer Basic ${MARK}`, `Basic bEaReR ${MARK}`] },
      }),
    row(4306, "content-type-scan-linear", "PR #553 r5: Content-Type scan does linear reads across sizes", "apifn.redactBody",
      ["a=1&safe=4306"], [], {
        safe: ["safe=4306"], work: [1_000, 10_000, 100_000], workMode: "form-proxy-reads",
        options: { contentType: PLAIN },
        workAt: (n: number) => [
          { contentType: `"${'\\"'.repeat(n)}`, expected: undefined },
          { contentType: `${FORM}; p="${'\\"'.repeat(n)}`, expected: undefined },
          { contentType: `${FORM}; p="${"a,".repeat(n)}"`, expected: true },
          { contentType: `${FORM}; p="${"x, text/plain; q=1".repeat(n)}"`, expected: "both" as const },
        ],
      }),
    row(4320, "ordinary-body-unchanged", "PR #553 r5: ordinary form body splits by key and text body is scanned", "apifn.redactBody",
      [`a=1&${ACCESS}=${hidden}&b=2`, `note: ${SECRET}=${hidden}`], [ex(hidden)], {
        options: { contentTypes: [`${FORM}; charset=utf-8`, PLAIN], keeps: [`a=1&${ACCESS}=${MARK}&b=2`, "note: "] },
      }),
    row(4334, "api80-todo-sibling-beside-throwing-getter", "PR #553 r5 (API-80): sibling beside throwing getter captured, collector throws, getter once", "apifn.collectThenScrub", {
      build: () => (["request", "response"] as const).map((side): Exchange => {
        let reads = 0;
        const body = Object.assign(
          Object.defineProperty({}, "bad", { enumerable: true, get: () => { reads += 1; throw new Error("unreadable"); } }),
          { [SECRET]: sibling },
        );
        return { [side]: { url: GET, headers: JSON_TYPE, body }, echo: echoOf(sibling), verify: () => reads === 1 };
      }),
    }, [ex(sibling)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`), verified: true } }),
    row(4335, "api80-todo-nested-sibling-throwing-getter", "PR #553 r5 (API-80): sibling nested beside throwing getter captured", "apifn.collectThenScrub", {
      build: () => both(() => ({
        url: GET, headers: JSON_TYPE,
        body: Object.defineProperty({ nested: { [SECRET]: sibling } }, "bad", { enumerable: true, get: () => { throw new Error("unreadable"); } }),
      }), echoOf(sibling)),
    }, [ex(sibling)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`) } }),
    row(4336, "api80-todo-shared-container-throwing-getter", "PR #553 r5 (API-80): container shared under two credential owners beside throwing getter captures sibling", "apifn.collectThenScrub", {
      build: () => both(() => {
        const shared = Object.defineProperty({ plain: sibling }, "bad", { enumerable: true, get: () => { throw new Error("unreadable"); } });
        return { url: GET, headers: JSON_TYPE, body: { auth: shared, [SECRET]: shared } };
      }, echoOf(sibling)),
    }, [ex(sibling)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`) } }),
    row(4337, "f3-throwing-getter-queued-sibling", "PR #553 r5 F3: sibling container queued beside throwing getter captured, getter runs once", "apifn.collectThenScrub", {
      build: () => {
        c4337 = [0, 0];
        return (["request", "response"] as const).map((side, i): Exchange => {
          const counter = { reads: 0 };
          const body = { first: throwing({}, counter), later: { [SECRET]: sibling } };
          return {
            [side]: { url: GET, headers: JSON_TYPE, body },
            echo: echoOf(sibling),
            verify: () => ((c4337[i] = counter.reads), counter.reads === 1),
          };
        });
      },
    }, [ex(sibling)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`), verified: true } }),
    row(4337, "f3-throwing-getter-walk", "PR #553 r5 F3: walkJson throws on unreadable getter while capturing queued sibling", "apifn.redactJsonValue", {
      build: () => ({ first: throwing({}, { reads: 0 }), later: { [SECRET]: sibling } }),
    }, [ex(sibling)], { options: { walkCapture: { throws: "unreadable", found: [sibling], unparsed: true } } }),
    row(4337, "f3-throwing-getter-json", "PR #553 r5 F3: public redactJsonValue withholds throwing container and masks queued sibling", "apifn.redactJsonValue", {
      build: () => ({ first: throwing({}, { reads: 0 }), later: { [SECRET]: sibling } }),
    }, [ex(sibling)], { options: { expected: [JSON.stringify({ first: WITHHELD, later: { [SECRET]: MARK } })] } }),

    // Round 5 delta review (lines 4363 to 4500; 14 blocks).
    row(4363, "both-configured-form-key-masked", "PR #553 r5 delta: configured form key also masked by registry keeps following field", "apifn.redactBody",
      [`safe=1&control%2Dflag=${value}&ok=2`], [ex(value)], {
        register: ["control%2Dflag"],
        options: { contentType: `${FORM}; profile="examples, text/plain"`, redactHeaders: ["control-flag"], matches: ["^safe=1&.*&ok=2$"] },
      }),
    row(4371, "both-configured-value-partial-known", "PR #553 r5 delta 2: configured form value partially known is masked whole", "apifn.redactBody",
      Array(2).fill(`safe=1&control%2Dflag=${prefix}-${inner}-${tail}&ok=2`), [ex(prefix), ex(inner), ex(tail)], {
        register: ["control%2Dflag", inner],
        options: {
          contentTypes: [`${FORM}; profile="examples, text/plain"`, coalescedCT],
          redactHeaders: ["control-flag"],
          matches: Array(2).fill("^safe=1&.*&ok=2$"),
        },
      }),
    row(4384, "coalesced-headers-element-body", "PR #553 r5 delta 2: redactBody masks element value for both coalesced Headers Content-Type pairs", "apifn.redactBody",
      Array(2).fill(`safe=1&note=<${SECRET}>${value}</${SECRET}>&ok=2`), [ex(value)], {
        options: {
          contentTypes: [
            makeHdr(`${FORM}; p="unfinished`, `${PLAIN}; q=x"`).get("content-type")!,
            makeHdr(`${PLAIN}; p="unfinished`, `${FORM}; q=x"`).get("content-type")!,
          ],
        },
      }),
    row(4384, "coalesced-headers-element-echo", "PR #553 r5 delta 2: coalesced Headers element value either reading masks is captured or incomplete", "apifn.collectThenScrub", {
      build: () => [
        [`${FORM}; p="unfinished`, `${PLAIN}; q=x"`],
        [`${PLAIN}; p="unfinished`, `${FORM}; q=x"`],
      ].flatMap(([a, b]) => both(() => ({ url: GET, headers: makeHdr(a, b), body: `safe=1&note=<${SECRET}>${value}</${SECRET}>&ok=2` }), echoOf(value))),
    }, [ex(value)], { options: { eitherCompleteOrEchoed: true } }),
    row(4399, "short-text-value-withholds-form-captured", "PR #553 r5 delta 3: short unretainable text value withholds body", "apifn.redactBody",
      Array(2).fill(`control%2Dflag=${value}&note=<${PASS}>${fake("a", "b", "c")}</${PASS}>`), [ex(value)], {
        options: {
          contentTypes: [`${FORM}; p="text/plain"`, coalescedCT],
          redactHeaders: ["control-flag"],
          expected: [MARK, MARK],
        },
      }),
    row(4399, "short-text-value-withholds-collect", "PR #553 r5 delta 3: short unretainable text value throws incomplete yet captures form value", "apifn.collectThenScrub", {
      build: () => [
        [`${FORM}; p="text/plain"`, undefined],
        [`${FORM}; p="unfinished`, `${PLAIN}; q=x"`],
      ].flatMap(([a, b]) => both(() => ({
        url: GET, headers: makeHdr(a!, b), body: `control%2Dflag=${value}&note=<${PASS}>${fake("a", "b", "c")}</${PASS}>`,
      }), echoOf(value))),
    }, [ex(value)], { options: { redactHeaders: ["control-flag"], complete: false, echoed: Array(4).fill(`echo ${MARK}`) } }),
    row(4414, "both-registered-hostname-variants", "PR #553 r5 delta 4-6: registered hostname variants in prose masked under both readings", "apifn.redactBody",
      hostBodies, hostSpans, {
        register: [host],
        options: { contentType: bothCT, matches: Array(5).fill("^a=1&note=.*see .*&ok=2$") },
        verify: (outs) => outs.every((out) => !(out as string).normalize("NFKC").toLowerCase().includes(host)),
      }),
    row(4427, "idn-host-unicode-and-plain-kept", "PR #553 r5 delta 6: punycode host masked in Unicode prose, plain field other-case kept", "apifn.redactBody",
      ["a=1&note=see https://b\u00fccher.example.test/x for more&ok=2", "a=1&host=Test-Host-Value.Example.Test&ok=2"],
      [ex("b\u00fccher")], {
        safe: ["Test-Host-Value.Example.Test"],
        options: {
          contentType: bothCT,
          registers: [["xn--bcher-kva.example.test"], [host]],
          keeps: ["ok=2", "a=1&host=Test-Host-Value.Example.Test&ok=2"],
        },
      }),
    row(4437, "text-url-edit-no-copy-back", "PR #553 r5 delta 7: text-pass URL edit starting at form mask never copies masked bytes back", "apifn.redactBody",
      [`a=1&control%2Dflag=https://h.example.test/private-credential-path?${ACCESS}=test-credential&ok=2`],
      [ex("private-credential-path"), ex("test-credential")], {
        options: { contentType: bothCT, redactHeaders: ["control-flag"], matches: ["^a=1&"] },
      }),
    row(4444, "malformed-list-quote-ambiguous", "PR #553 r5 delta 6: malformed list holding a quote is ambiguous", "apifn.redactBody",
      Array(3).fill(`safe=1&control%2Dflag=${value}&ok=2`), [ex(value)], {
        options: {
          contentTypes: [`${PLAIN}; p=a"b`, `${PLAIN}, "unfinished`, `${PLAIN}; bad; p="unfinished`],
          redactHeaders: ["control-flag"],
          formClass: [undefined, undefined, undefined],
          expected: [MARK, MARK, MARK],
        },
      }),
    row(4449, "unterminated-quote-any-type", "PR #553 r5 delta 5: unterminated quote is ambiguous whatever the type", "apifn.redactBody",
      [`a=1&control%2Dflag=${value}&ok=2`], [ex(value)], {
        options: { contentType: `${PLAIN}; p="unfinished`, redactHeaders: ["control-flag"], formClass: [undefined], expected: [MARK] },
      }),
    row(4449, "unterminated-quote-any-type-collect", "PR #553 r5 delta 5: unterminated quote on text/plain throws in both collectors", "apifn.collectThenScrub",
      both(() => ({ url: GET, headers: { "content-type": `${PLAIN}; p="unfinished` }, body: `a=1&control%2Dflag=${value}&ok=2` }), "safe"),
      [], { safe: ["safe"], options: { redactHeaders: ["control-flag"], complete: false } }),
    row(4459, "quoted-piece-media-type-table", "PR #553 r5 delta: only quoted piece starting with media type counts", "apifn.redactBody",
      Array(4).fill("a=1"), [], {
        safe: ["a=1"],
        options: {
          contentTypes: [`${FORM}; profile="https://example.test/schema"`, `${FORM}; profile="a/b; x="`, `${FORM}; p=", a/b; x="`, `${PLAIN}; profile="https://example.test/${FORM}"`],
          formClass: [true, "both", undefined, false],
        },
      }),
    row(4468, "quoted-url-profile-keeps-form", "PR #553 r5 delta: quoted URL profile keeps form pass and safe fields", "apifn.redactBody",
      [`safe=1&${SECRET}=${value}&ok=2`], [ex(value)], {
        safe: ["safe=1", "ok=2"],
        options: { contentType: `${FORM}; profile="https://example.test/schema"`, expected: [`safe=1&${SECRET}=${MARK}&ok=2`] },
      }),
    captured(4468, "quoted-url-profile-keeps-form-collect", "PR #553 r5 delta: quoted URL profile completes capture in both collectors", value,
      both(() => ({ url: GET, headers: { "content-type": `${FORM}; profile="https://example.test/schema"` }, body: `safe=1&${SECRET}=${value}&ok=2` }), echoOf(value)),
      { hidden: [ex(value)], options: { complete: true } }),
    row(4478, "many-form-elements-linear", "PR #553 r5 delta: many form elements with quoted media types keep linear list work", "apifn.redactBody",
      ["a=1&safe=4478"], [], {
        safe: ["safe=4478"], work: [100, 1_000, 10_000], workMode: "form-array-visits", options: { contentType: PLAIN },
        workAt: (n: number) => Array.from({ length: n }, () => `${FORM}; p="a/b"`).join(", "),
      }),
    row(4499, "api80-todo-shared-getter-receivers", "PR #553 r5 (API-80): shared getter across receivers loses throwing slot and captures good receiver", "apifn.redactJsonValue", {
      build: sharedGetterReceivers,
    }, [ex(sibling)], { safe: ["safe note"], options: { expected: [JSON.stringify({ bad: WITHHELD, good: { [PASS]: MARK }, note: "safe note" })] } }),
    row(4499, "api80-todo-shared-getter-receivers-collect", "PR #553 r5 (API-80): shared getter across receivers captures good receiver in both collectors", "apifn.collectThenScrub", {
      build: () => both(() => ({ url: GET, headers: JSON_TYPE, body: sharedGetterReceivers() }), echoOf(sibling)),
    }, [ex(sibling)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`) } }),
    row(4500, "api80-todo-code-exchange-throwing-getter", "PR #553 r5 (API-80): code exchange beside throwing getter settles deferred code capture", "apifn.collectThenScrub", {
      build: () => [true, false].map((codeFirst): Exchange => {
        const fields = codeFirst ? { code: sibling, grant_type: "authorization_code" } : { grant_type: "authorization_code", code: sibling };
        return {
          request: { body: { ...fields, item: Object.defineProperty({}, "bad", { enumerable: true, get: () => { throw new Error("unreadable"); } }) } },
          echo: echoOf(sibling),
        };
      }),
    }, [ex(sibling)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`) } }),

    // form-body-media-type-parameter-match (lines 4503 to 4621; 14 blocks).
    row(4519, "url-field-reaching-across-fields", "form-body: URL field reaching across safe fields keeps exact output", "apifn.redactBody", [
      `safe=1&next=https://h.example.test/cb?x=1&ok=2&${ACCESS}=${value}&tail=3`,
      `a=1&u=https://h.example.test/p&q=https://h.example.test/?${ACCESS}=${value}&ok=2`,
    ], [ex(value)], {
      options: {
        contentType: bothCT, formClass: ["both", "both"],
        expected: [
          `safe=1&next=https://h.example.test/cb?x=1&ok=2&${ACCESS}=${MARK}&tail=3`,
          `a=1&u=https://h.example.test/p&q=${MARK}&ok=2`,
        ],
      },
    }),
    captured(4519, "url-field-reaching-across-fields-collect", "form-body: URL field reaching across safe fields captured by both collectors", value,
      [
        `safe=1&next=https://h.example.test/cb?x=1&ok=2&${ACCESS}=${value}&tail=3`,
        `a=1&u=https://h.example.test/p&q=https://h.example.test/?${ACCESS}=${value}&ok=2`,
      ].flatMap((b) => both(() => ({ url: GET, headers: { "content-type": bothCT }, body: b }), echoOf(value))),
      { hidden: [ex(value)], options: { complete: true } }),
    row(4528, "url-field-userinfo-reaching-across", "form-body: URL field with userinfo reaching across fields masks only its value", "apifn.redactBody",
      [`a=1&next=${userinfo(value, "h.example.test", "/x?y=1&ok=2&tail=3")}`], [ex(value)], {
        options: { contentType: bothCT, matches: ["^a=1&next=(?:\\[REDACTED\\])+&ok=2&tail=3$"] },
      }),
    captured(4528, "url-field-userinfo-reaching-across-collect", "form-body: URL field with userinfo reaching across fields captured by both collectors", value,
      both(() => ({ url: GET, headers: { "content-type": bothCT }, body: `a=1&next=${userinfo(value, "h.example.test", "/x?y=1&ok=2&tail=3")}` }), echoOf(value)),
      { hidden: [ex(value)], options: { complete: true } }),
    row(4536, "url-field-case-only-kept", "form-body: URL field whose serialization only changes host case is kept", "apifn.redactBody",
      [`next=https://EXAMPLE.test/cb?x=1&${ACCESS}=${value}&ok=2`], [ex(value)], {
        safe: ["https://EXAMPLE.test/cb?x=1", "ok=2"],
        options: { contentType: bothCT, expected: [`next=https://EXAMPLE.test/cb?x=1&${ACCESS}=${MARK}&ok=2`] },
      }),
    captured(4536, "url-field-case-only-kept-collect", "form-body: URL field whose serialization only changes host case captured by both collectors", value,
      both(() => ({ url: GET, headers: { "content-type": bothCT }, body: `next=https://EXAMPLE.test/cb?x=1&${ACCESS}=${value}&ok=2` }), echoOf(value)),
      { hidden: [ex(value)], options: { complete: true } }),
    row(4542, "masked-element-echo-in-later-field", "form-body: value captured inside masked element is masked in later field", "apifn.redactBody",
      [`note=<${PASS}>prefix ${value} suffix</${PASS}>&echo=${value}`], [ex(value)], {
        options: { contentType: bothCT, expected: [`note=<${PASS}>${MARK}</${PASS}>&echo=${MARK}`] },
      }),
    captured(4542, "masked-element-echo-in-later-field-collect", "form-body: masked element value captured by both collectors", value,
      both(() => ({ url: GET, headers: { "content-type": bothCT }, body: `note=<${PASS}>prefix ${value} suffix</${PASS}>&echo=${value}` }), echoOf(value)),
      { hidden: [ex(value)], options: { complete: true } }),
    row(4548, "control-char-in-quoted-param", "form-body: control character inside quoted parameter leaves Content-Type ambiguous", "apifn.redactBody",
      Array(3).fill(`note=<${PASS}>${value}</${PASS}>`), [ex(value)], {
        options: {
          contentTypes: controls.map((c) => `${FORM}; p="a${c},b"`),
          formClass: [undefined, undefined, undefined],
          expected: [MARK, MARK, MARK],
        },
      }),
    row(4548, "control-char-in-quoted-param-collect", "form-body: control character inside quoted parameter throws in both collectors", "apifn.collectThenScrub",
      controls.flatMap((c) => both(() => ({ url: GET, headers: { "content-type": `${FORM}; p="a${c},b"` }, body: `note=<${PASS}>${value}</${PASS}>` }), "safe")),
      [], { safe: ["safe"], options: { complete: false } }),
    row(4559, "url-field-default-port-kept", "form-body: URL field whose serialization only drops default port is kept", "apifn.redactBody",
      [`next=https://example.test:443/cb?x=1&${ACCESS}=${value}&ok=2`], [ex(value)], {
        safe: ["https://example.test:443/cb?x=1", "ok=2"],
        options: { contentType: bothCT, expected: [`next=https://example.test:443/cb?x=1&${ACCESS}=${MARK}&ok=2`] },
      }),
    captured(4559, "url-field-default-port-kept-collect", "form-body: URL field whose serialization only drops default port captured by both collectors", value,
      both(() => ({ url: GET, headers: { "content-type": bothCT }, body: `next=https://example.test:443/cb?x=1&${ACCESS}=${value}&ok=2` }), echoOf(value)),
      { hidden: [ex(value)], options: { complete: true } }),
    row(4565, "non-token-or-crlf-ambiguous", "form-body: non-token parameter or stray CR/LF leaves form Content-Type ambiguous", "apifn.redactBody",
      Array(5).fill(`note=<${PASS}>${value}</${PASS}>`), [ex(value)], {
        options: { contentTypes: nonTokenCTs, formClass: Array(5).fill(undefined), expected: Array(5).fill(MARK) },
      }),
    row(4565, "non-token-or-crlf-ambiguous-collect", "form-body: non-token parameter or stray CR/LF throws in both collectors", "apifn.collectThenScrub",
      nonTokenCTs.flatMap((ct) => both(() => ({ url: GET, headers: { "content-type": ct }, body: `note=<${PASS}>${value}</${PASS}>` }), "safe")),
      [], { safe: ["safe"], options: { complete: false } }),
    row(4581, "url-field-apostrophe-kept", "form-body: safe field URL serializer percent-encodes keeps written spelling", "apifn.redactBody",
      [`next=https://example.test/cb?x=1&${ACCESS}=${value}&ok=don't`], [ex(value)], {
        safe: ["ok=don't"],
        options: { contentType: bothCT, expected: [`next=https://example.test/cb?x=1&${ACCESS}=${MARK}&ok=don't`] },
      }),
    captured(4581, "url-field-apostrophe-kept-collect", "form-body: URL field with apostrophe captured by both collectors", value,
      both(() => ({ url: GET, headers: { "content-type": bothCT }, body: `next=https://example.test/cb?x=1&${ACCESS}=${value}&ok=don't` }), echoOf(value)),
      { hidden: [ex(value)], options: { complete: true } }),
    row(4587, "unquoted-media-type-param-stays-text", "form-body: unquoted media type parameter value keeps text/plain as text", "apifn.redactBody",
      ["a=1&safe=4587"], [], { safe: ["safe=4587"], options: { contentType: `${PLAIN}; profile=${FORM}`, formClass: [false] } }),
    row(4591, "comma-lf-two-form-fields", "form-body: comma-LF field separator lists two form fields", "apifn.redactBody",
      ["a=1&safe=4591"], [], { safe: ["safe=4591"], options: { contentType: `${FORM},\n${FORM}; charset=utf-8`, formClass: [true] } }),
    row(4595, "registry-value-after-cutting-userinfo", "form-body: registry value produced by cutting userinfo masked in emitted form body", "apifn.redactBody",
      Array(2).fill(`a=1&next=${encode(userinfo(value, "example.test", "/path"))}&ok=2`),
      [ex(value), ex(encode("https://example.test/path"))], {
        register: ["https://example.test/path"],
        options: { contentTypes: [bothCT, FORM], matches: Array(2).fill("^a=1&next=.*&ok=2$") },
      }),
    row(4605, "tab-in-quoted-param-runs-form", "form-body: tab inside quoted parameter is quoted-string text and runs form pass", "apifn.redactBody",
      ["a=1&safe=4605"], [], { safe: ["safe=4605"], options: { contentType: `${FORM}; p="a\tb"`, formClass: [true] } }),
    row(4609, "opening-xml-tag-form-value", "form-body: opening XML tag as form value masked to close tag without form edit hiding it", "apifn.redactBody",
      [`token=<${PASS}>&x=${value}</${PASS}>&ok=2`], [ex(value)], { options: { contentType: bothCT } }),
    row(4609, "opening-xml-tag-form-value-collect", "form-body: opening XML tag as form value throws incomplete and captures value", "apifn.collectThenScrub",
      both(() => ({ url: GET, headers: { "content-type": bothCT }, body: `token=<${PASS}>&x=${value}</${PASS}>&ok=2` }), echoOf(value)),
      [ex(value)], { options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`) } }),
    row(4616, "keyword-past-next-form-field", "form-body: keyword value text reading marks past next form field is masked", "apifn.redactBody",
      [`note=see ${SECRET}: ${value} here&ok=2`], [ex(value)], {
        options: { contentType: bothCT, expected: [`note=see ${SECRET}: ${MARK}`] },
      }),
    captured(4616, "keyword-past-next-form-field-collect", "form-body: keyword value past next form field captured by both collectors", value,
      both(() => ({ url: GET, headers: { "content-type": bothCT }, body: `note=see ${SECRET}: ${value} here&ok=2` }), echoOf(value)),
      { hidden: [ex(value)], options: { complete: true } }),
  ];
}

export const apifnFamilyPart3Cases: RedactionCase[] = [
  ...pr553Round1(),
  ...pr553Round2(),
  ...pr553Round3(),
  ...pr553Round4(),
  ...pr553Round5AndForm(),
];
