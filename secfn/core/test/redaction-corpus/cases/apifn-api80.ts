/**
 * API-80 corpus cases (SEC-89): bounded JSON traversal with per-slot unreadable fields, standalone `redactJsonValue`
 * final width recheck, case-insensitive free-text Basic/Bearer with adjacent labels, joined header scrub, decoded
 * Basic password registration, and `standalone-redact-body-derived-pieces-not-registered` (all paths).
 *
 * Source: `apifn/core/__tests__/redact-api60-report-fields.test.ts` at `2971432367a` (API-80).
 * The three existing `apifn/api80/*` cases in `cases/apifn.ts` stay untouched alongside these.
 */
import { TOO_LARGE, WITHHELD } from "../../../../../apifn/core/src/redact-text.js";
import { fake, type HiddenSpec, type RedactionCase } from "../schema.js";
import {
  AUTH, FORM, MARK, SECRET,
  echoOf, makeRow,
  type Exchange,
} from "./apifn-families.js";

const ORIGIN = {
  source: "apifn:API-80",
  repository: "21nCo/superfunctions",
  ref: "2971432367a",
  file: "apifn/core/__tests__/redact-api60-report-fields.test.ts",
} as const;
const api80 = makeRow("apifn/api80", ORIGIN);
const PASS = ["pass", "word"].join("");
const PLAIN = "text/plain";
const JSON_CT = "application/json";
const AMBIGUOUS = `${FORM}; profile="example, text/plain"`;
const MARKER = fake("test-", "fixture-123");
const NEIGHBOR = fake("test-", "neighbor-value");
const PIECE = fake("test-", "fixture-12Ab3");
const BASIC = Buffer.from(`test-user:${MARKER}`).toString("base64");
type Loose = Record<string, unknown>;

const ex = (text: string): HiddenSpec => ({ text, exact: true });
const failing = <T extends object>(value: T, key: string, onRead: () => void): T =>
  Object.defineProperty(value, key, { enumerable: true, get() { onRead(); throw new Error("test unreadable"); } });
const bodyBoth = (make: () => unknown, echo: string, contentType = PLAIN): Exchange[] => [
  { request: { headers: { "content-type": contentType }, body: make() }, echo },
  { response: { headers: { "content-type": contentType }, body: make() }, echo },
];
const userinfo = (password: string, scheme = "https", rest = "/x") => [`${scheme}:/`, `/test-user:${password}`, `@example.test${rest}`].join("");

// 1. walkjson-unbounded-container-expansion + standalone redactJsonValue final width recheck.
function walkJsonCases(): RedactionCase[] {
  const slotBuilders: Array<(read: () => void) => object> = [
    (read) => Object.assign(failing({}, "bad", read), { [SECRET]: MARKER }),
    (read) => failing({ [SECRET]: MARKER }, "bad", read),
    (read) => failing({ nested: { [SECRET]: MARKER } }, "bad", read),
    (read) => { const list: unknown[] = [{ [SECRET]: MARKER }]; list.length = 3; return failing(list, "2", read); },
  ];
  let slotReads: number[] = [];
  let sharedBad = 0;
  let sharedGood = 0;
  let walkBad = 0;
  let walkGood = 0;
  let lateCalls = 0;
  let proxyReads: number[] = [];
  let proxySlots: number[] = [];
  let hdrSlots = 0;
  let fnConvert = 0;
  let overLen = 0;
  let overDesc = 0;
  let descReads = 0;
  let budReads = 0;
  let rcvOrder: string[] = [];

  const sharedMutShapes: Array<[() => object, (shared: Loose) => void, string, boolean]> = [
    [() => ({ note: NEIGHBOR }), (s) => { s.note = MARKER; }, NEIGHBOR, false],
    [() => ({ note: NEIGHBOR }), (s) => { s.late = MARKER; }, MARK, true],
    [() => [NEIGHBOR], (s) => { (s as unknown as unknown[])[0] = MARKER; }, NEIGHBOR, false],
    [() => Object.assign(new Array(2), [NEIGHBOR]), (s) => { (s as unknown as unknown[])[1] = MARKER; }, MARK, false],
    [() => [SECRET, NEIGHBOR], (s) => { (s as unknown as unknown[])[1] = MARKER; }, MARK, false],
    [() => ["display", NEIGHBOR], (s) => { (s as unknown as unknown[])[0] = SECRET; (s as unknown as unknown[])[1] = MARKER; }, NEIGHBOR, false],
    [() => new Array(600_000).fill(1), (s) => { const a = s as unknown as unknown[]; a.length = 1; a[0] = MARKER; }, NEIGHBOR, true],
  ];
  const makeMut = (make: () => object, write: (s: Loose) => void) => () => {
    const shared = make() as Loose;
    return { plain: shared, trigger: new Proxy({}, { ownKeys: () => (write(shared), []) }), [PASS]: shared };
  };
  const makeUnreadableDesc = (onRead: () => void) => {
    const item = new Proxy({ unavailable: undefined, get [PASS]() { onRead(); return MARKER; } }, {
      getOwnPropertyDescriptor: (t, k) => {
        if (k === "unavailable") throw new Error("test unreadable descriptor");
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    });
    return { before: MARKER, item, after: MARKER, note: "safe note" };
  };

  return [
    api80(32, "walkjson-unreadable-slot-siblings", "API-80 walkjson: withholds container with unreadable slot and keeps siblings", "apifn.redactJsonValue", {
      build: () => {
        slotReads = [0, 0, 0, 0];
        return slotBuilders.map((b, i) => ({ item: b(() => { slotReads[i] += 1; }), outside: { [PASS]: NEIGHBOR }, note: "safe note" }));
      },
    }, [ex(MARKER), ex(NEIGHBOR)], {
      safe: ["safe note"],
      options: { batchJson: true, expected: Array(4).fill(JSON.stringify({ item: WITHHELD, outside: { [PASS]: MARK }, note: "safe note" })) },
      verify: () => slotReads.every((n) => n === 1),
    }),
    api80(32, "walkjson-unreadable-slot-collect", "API-80 walkjson: both collectors capture readable siblings beside unreadable slot", "apifn.collectThenScrub", {
      build: () => slotBuilders.flatMap((b) => bodyBoth(() => ({ item: b(() => undefined), outside: { [PASS]: NEIGHBOR }, note: "safe note" }), `${MARKER} / ${NEIGHBOR}`, JSON_CT)),
    }, [ex(MARKER), ex(NEIGHBOR)], { options: { complete: false, echoed: Array(8).fill(`${MARK} / ${MARK}`) } }),
    api80(50, "walkjson-shared-throwing-getter", "API-80 walkjson: reads shared throwing getter and neighbor once across credential owners", "apifn.collectThenScrub", {
      build: () => {
        sharedBad = 0;
        sharedGood = 0;
        const make = () => {
          const shared = Object.defineProperty(failing({}, "bad", () => { sharedBad += 1; }), "plain", { enumerable: true, get: () => ((sharedGood += 1), NEIGHBOR) });
          return { auth: shared, [SECRET]: shared, note: "safe note" };
        };
        return bodyBoth(make, echoOf(NEIGHBOR));
      },
    }, [ex(NEIGHBOR)], {
      options: { complete: false, echoed: Array(2).fill(`echo ${MARK}`) },
      verify: () => sharedBad === 2 && sharedGood === 2,
    }),
    api80(50, "walkjson-shared-throwing-getter-walk", "API-80 walkjson: walkJson throws on shared getter while capturing neighbor under client_secret", "apifn.redactJsonValue", {
      build: () => {
        walkBad = 0;
        walkGood = 0;
        const shared = Object.defineProperty(failing({}, "bad", () => { walkBad += 1; }), "plain", { enumerable: true, get: () => ((walkGood += 1), NEIGHBOR) });
        return { auth: shared, [SECRET]: shared, note: "safe note" };
      },
    }, [ex(NEIGHBOR)], {
      options: {
        walkCapture: {
          throws: "test unreadable",
          foundCalls: [[SECRET, [NEIGHBOR], "nested"]],
          unparsed: true,
        },
      },
      verify: () => walkBad === 1 && walkGood === 1,
    }),
    api80(69, "walkjson-standalone-width-recheck-getter", "API-80 walkjson: standalone redactJsonValue withholds grown container without reading late slot", "apifn.redactJsonValue", {
      build: () => {
        lateCalls = 0;
        const child: Loose = Object.defineProperty({}, "first", {
          enumerable: true,
          get() { Object.defineProperty(child, "late", { enumerable: true, get: () => ((lateCalls += 1), MARKER) }); return "safe text"; },
        });
        return { child, note: 1 };
      },
    }, [ex(MARKER)], {
      safe: ["note"],
      options: { expected: [JSON.stringify({ child: TOO_LARGE, note: 1 })] },
      verify: () => lateCalls === 0,
    }),
    api80(79, "walkjson-standalone-width-recheck-proxy", "API-80 walkjson: standalone redactJsonValue stops at first new key when container grows", "apifn.redactJsonValue", {
      build: () => {
        proxyReads = [0, 0, 0, 0];
        proxySlots = [0, 0, 0, 0];
        return ([[1, true], [2, true], [1, false], [2, false]] as const).map(([stable, enumerable], idx) => {
          const added = Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`late${i}`, { value: NEIGHBOR, enumerable, configurable: true }]));
          const target = Object.defineProperties({ first: "safe text" }, added);
          const child = new Proxy(target, {
            ownKeys: () => ((proxyReads[idx] += 1) > stable ? Reflect.ownKeys(target) : ["first"]),
            getOwnPropertyDescriptor: (t, k) => ((proxySlots[idx] += 1), Reflect.getOwnPropertyDescriptor(t, k)),
          });
          return { child, note: 1 };
        });
      },
    }, [ex(NEIGHBOR)], {
      safe: ["note"],
      options: { batchJson: true, expected: Array(4).fill(JSON.stringify({ child: TOO_LARGE, note: 1 })) },
      verify: () => proxyReads[0] === 2 && proxyReads[1] === 3 && proxyReads[2] === 2 && proxyReads[3] === 3
        && proxySlots[0] === 1 && proxySlots[1] === 2 && proxySlots[2] === 1 && proxySlots[3] === 2,
    }),
    api80(98, "headermap-stops-at-first-new-name", "API-80 header-map: stops at first new name when a header map grows while read", "apifn.redactHeaders", {
      build: () => {
        hdrSlots = 0;
        const target = Object.fromEntries([["x-note", "safe note"], ...Array.from({ length: 1_000 }, (_, i) => [`x-late-${i}`, NEIGHBOR])]);
        let reads = 0;
        return [new Proxy(target, {
          ownKeys: () => ((reads += 1) > 1 ? Reflect.ownKeys(target) : ["x-note"]),
          getOwnPropertyDescriptor: (t, k) => ((hdrSlots += 1), Reflect.getOwnPropertyDescriptor(t, k)),
        })];
      },
    }, [ex(NEIGHBOR)], {
      options: { headerMapCheck: [{ complete: false, headers: [["x-note", "safe note"]] }] },
      verify: () => hdrSlots === 3,
    }),
    api80(109, "walkjson-sibling-writes-between-names", "API-80 walkjson: captures values a sibling writes between plain and credential names", "apifn.redactJsonValue", {
      build: () => sharedMutShapes.map(([make, write]) => makeMut(make, write)()),
    }, [ex(MARKER)], { options: { batchJson: true } }),
    api80(109, "walkjson-sibling-writes-between-names-collect", "API-80 walkjson: collectors capture sibling writes between names (complete and incomplete)", "apifn.collectThenScrub", {
      build: () => sharedMutShapes.filter(([, , , inc]) => !inc).flatMap(([make, write]) => bodyBoth(makeMut(make, write), `echo ${MARKER} / ${NEIGHBOR}`, JSON_CT)),
    }, [ex(MARKER)], {
      options: {
        complete: true,
        echoed: sharedMutShapes.filter(([, , , inc]) => !inc).flatMap(([, , first]) => [`echo ${MARK} / ${first}`, `echo ${MARK} / ${first}`]),
      },
    }),
    api80(109, "walkjson-sibling-writes-incomplete-collect", "API-80 walkjson: incomplete sibling writes still capture written secret", "apifn.collectThenScrub", {
      build: () => sharedMutShapes.filter(([, , , inc]) => inc).flatMap(([make, write]) => bodyBoth(makeMut(make, write), `echo ${MARKER} / ${NEIGHBOR}`, JSON_CT)),
    }, [ex(MARKER)], {
      options: {
        complete: false,
        echoed: sharedMutShapes.filter(([, , , inc]) => inc).flatMap(([, , first]) => [`echo ${MARK} / ${first}`, `echo ${MARK} / ${first}`]),
      },
    }),
    api80(128, "walkjson-write-during-credential-read-collect", "API-80 walkjson: collectors capture a value written in the middle of reading under a credential name", "apifn.collectThenScrub", {
      build: () => bodyBoth(() => {
        let listed = 0;
        const shared = new Proxy({ note: NEIGHBOR }, { ownKeys: (target) => ((listed += 1) === 3 && (target.note = MARKER), Reflect.ownKeys(target)) });
        return { plain: shared, [PASS]: shared };
      }, echoOf(MARKER), JSON_CT),
    }, [ex(MARKER)], { options: { complete: true, echoed: [`echo ${MARK}`, `echo ${MARK}`] } }),
    api80(137, "walkjson-masked-name-numbering-unreadable", "API-80 walkjson: masked name numbering never reveals registered number beside unreadable slot", "apifn.redactJsonValue", {
      build: () => {
        const names = Array.from({ length: 1_240 }, (_, i) => `test-name-${i + 5_000}-end`);
        const base = Object.fromEntries(names.map((n) => [n, true]));
        const inner = { [PASS]: Object.fromEntries(names.entries()) };
        return [
          { ...base, nested: failing({ ...inner }, "bad", () => undefined), note: "pin 1234" },
          {
            ...base,
            nested: new Proxy({ ...inner, bad: 1 }, {
              getOwnPropertyDescriptor: (t, k) => {
                if (k === "bad") throw new Error("test unreadable");
                return Reflect.getOwnPropertyDescriptor(t, k);
              },
            }),
            note: "pin 1234",
          },
        ];
      },
    }, [ex("1234"), ex("test-name-5000-end")], {
      register: ["1234"],
      options: { batchJson: true },
      verify: (outs) => outs.every((raw, i) => {
        const out = raw as Loose;
        const expectedNested = i === 0 ? WITHHELD : TOO_LARGE;
        return Object.keys(out).length === 1_242 && out.nested === expectedNested && out.note === `pin ${MARK}`
          && out[`${MARK} (1233)`] === true && out[`${MARK} (1235)`] === true && !/1234|test-name/.test(JSON.stringify(out));
      }),
    }),
    api80(154, "walkjson-short-password-and-function-unreadable", "API-80 walkjson: short password masked at word boundaries and function never converted beside unreadable slot", "apifn.redactJsonValue", {
      build: () => {
        fnConvert = 0;
        const fn = Object.assign(() => undefined, { toString: () => { fnConvert += 1; throw new Error("test conversion"); } });
        return [
          ...(["q7", "q", 42] as const).map((pw) => ({ item: failing({ [PASS]: pw }, "bad", () => undefined), note: `seen ${pw} again / test${pw}test` })),
          { item: failing({ [PASS]: fn }, "bad", () => undefined), note: "safe note" },
        ];
      },
    }, [ex("seen q7 again"), ex("seen q again"), ex("seen 42 again")], {
      safe: ["testq7test", "testqtest", "test42test", "safe note"],
      options: {
        batchJson: true,
        expected: [
          JSON.stringify({ item: WITHHELD, note: `seen ${MARK} again / testq7test` }),
          JSON.stringify({ item: WITHHELD, note: `seen ${MARK} again / testqtest` }),
          JSON.stringify({ item: WITHHELD, note: `seen ${MARK} again / test42test` }),
          JSON.stringify({ item: WITHHELD, note: "safe note" }),
        ],
      },
      verify: () => fnConvert === 0,
    }),
    api80(166, "walkjson-oversized-shared-array-once", "API-80 walkjson: oversized shared array measured once without reading indices", "apifn.redactJsonValue", {
      build: () => {
        overLen = 0;
        overDesc = 0;
        const arr = new Proxy([], {
          get: (_v, k) => (k === "length" ? ((overLen += 1), 1_000_001) : undefined),
          getOwnPropertyDescriptor: (t, k) => ((overDesc += 1), Reflect.getOwnPropertyDescriptor(t, k)),
        });
        return { first: arr, second: arr, tail: ["safe"] };
      },
    }, [], {
      safe: ["safe"],
      options: { expected: [JSON.stringify({ first: TOO_LARGE, second: TOO_LARGE, tail: ["safe"] })] },
      verify: () => overLen === 1 && overDesc === 0,
    }),
    api80(175, "walkjson-echoes-beside-unreadable", "API-80 walkjson: scrubs echoes beside throwing getter and unreadable descriptor", "apifn.redactJsonValue", {
      build: () => {
        descReads = 0;
        return [
          { before: MARKER, item: failing({ nested: { [PASS]: MARKER } }, "bad", () => undefined), after: MARKER, note: "safe note" },
          makeUnreadableDesc(() => { descReads += 1; }),
        ];
      },
    }, [ex(MARKER)], {
      safe: ["safe note"],
      options: {
        batchJson: true,
        expected: [
          JSON.stringify({ before: MARK, item: WITHHELD, after: MARK, note: "safe note" }),
          JSON.stringify({ before: MARK, item: TOO_LARGE, after: MARK, note: "safe note" }),
        ],
      },
      verify: () => descReads === 1,
    }),
    api80(183, "walkjson-unreadable-descriptor-collect", "API-80 walkjson: both collectors scrub echoes from readable slots when width cannot be checked", "apifn.collectThenScrub", {
      build: () => (["request", "response"] as const).map((side): Exchange => {
        let reads = 0;
        return {
          [side]: { headers: { "content-type": JSON_CT }, body: makeUnreadableDesc(() => { reads += 1; }) },
          echo: MARKER,
          verify: () => reads === 1,
        };
      }),
    }, [ex(MARKER)], {
      safe: ["safe note"],
      options: { complete: false, echoed: [MARK, MARK], verified: true },
    }),
    api80(204, "walkjson-budget-exhausted", "API-80 walkjson: withholds report when no slot budget remains to check output", "apifn.redactJsonValue", {
      build: () => {
        budReads = 0;
        const item = failing({ [PASS]: MARKER }, "bad", () => { budReads += 1; });
        const rows = [NEIGHBOR];
        rows.length = 500_001;
        return { item, rows };
      },
    }, [ex(MARKER), ex(NEIGHBOR)], {
      options: { expected: [WITHHELD] },
      verify: () => budReads === 1,
    }),
    api80(213, "walkjson-shared-array-width-per-owner", "API-80 walkjson: charges full width of shared array under each credential owner", "apifn.redactJsonValue", {
      build: () => {
        const shared = [MARKER];
        shared.length = 500_001;
        return { [PASS]: shared, auth: shared };
      },
    }, [ex(MARKER)], {
      options: {
        walkCapture: {
          unparsedCount: 1,
          foundCalls: [[PASS, [MARKER], "nested"]],
          notFoundCalls: [["auth", [MARKER], "nested"]],
        },
      },
    }),
    api80(224, "walkjson-shared-getter-receivers", "API-80 walkjson: reads shared getter independently on each receiver", "apifn.redactJsonValue", {
      build: () => {
        rcvOrder = [];
        const bad: Loose = {};
        const good: Loose = {};
        const read = function (this: object) {
          rcvOrder.push(this === bad ? "bad" : "good");
          if (this === bad) throw new Error("test unreadable");
          return MARKER;
        };
        for (const r of [bad, good]) Object.defineProperty(r, PASS, { enumerable: true, get: read });
        return { bad, good, note: "safe note" };
      },
    }, [ex(MARKER)], {
      safe: ["safe note"],
      options: { expected: [JSON.stringify({ bad: WITHHELD, good: { [PASS]: MARK }, note: "safe note" })] },
      verify: () => JSON.stringify(rcvOrder) === JSON.stringify(["good", "bad"]),
    }),
    api80(224, "walkjson-shared-getter-receivers-collect", "API-80 walkjson: both collectors read shared getter independently on each receiver", "apifn.collectThenScrub", {
      build: () => (["request", "response"] as const).map((side): Exchange => {
        const order: string[] = [];
        const bad: Loose = {};
        const good: Loose = {};
        const read = function (this: object) {
          order.push(this === bad ? "bad" : "good");
          if (this === bad) throw new Error("test unreadable");
          return MARKER;
        };
        for (const r of [bad, good]) Object.defineProperty(r, PASS, { enumerable: true, get: read });
        return {
          [side]: { headers: { "content-type": PLAIN }, body: { bad, good } },
          echo: MARKER,
          verify: () => JSON.stringify(order) === JSON.stringify(["good", "bad"]),
        };
      }),
    }, [ex(MARKER)], {
      options: { complete: false, echoed: [MARK, MARK], verified: true },
    }),
    api80(239, "walkjson-request-code-beside-unreadable", "API-80 walkjson: settles request code beside unreadable slot (code first and grant first)", "apifn.collectThenScrub", {
      build: () => [true, false].flatMap((codeFirst): Exchange[] => {
        const fields = codeFirst ? { code: NEIGHBOR, grant_type: "authorization_code" } : { grant_type: "authorization_code", code: NEIGHBOR };
        const make = () => ({ ...fields, item: failing({}, "bad", () => undefined) });
        return [
          { request: { body: make() }, echo: NEIGHBOR },
          { response: { body: make() }, echo: NEIGHBOR },
        ];
      }),
    }, [], {
      safe: [NEIGHBOR],
      options: { complete: false, echoed: [MARK, NEIGHBOR, MARK, NEIGHBOR] },
    }),
  ];
}

// 2. free-text-auth-scheme-case-sensitivity + 3. header-join + 4. basic decoded password.
function authAndHeaderCases(): RedactionCase[] {
  const caseRows: Array<[string, string]> = [
    ["bEaReR", MARKER], ["BEARER", MARKER], ["bearer", MARKER],
    ["bAsIc", BASIC], ["BASIC", BASIC], ["basic", BASIC],
  ];
  const tokenEndRows: Array<[string, string]> = [
    ["bearer prefix/Bearer", MARKER], ["Bearer prefix/Bearer", MARKER], ["Bearer prefix/bearer", MARKER],
    ["basic prefix/Bearer", MARKER], ["BEARER prefix.Basic", BASIC], ["Basic prefix/basic", BASIC],
  ];
  const tokenEndHidden = tokenEndRows.flatMap(([labels, token], index): HiddenSpec[] => {
    const path = String(index);
    const candidate = labels.slice(labels.indexOf(" ") + 1);
    return [
      { path, text: candidate, scoped: true, exact: true },
      { path, text: token, scoped: true },
      { path, text: token, scoped: true, occurrence: 1 },
    ];
  });
  const tabRows: Array<[string, string]> = [
    [`basic\t${PASS}=`, `basic\t${PASS}=${MARK}`],
    [`BASIC\t${PASS}==`, `BASIC\t${PASS}=${MARK}`],
    [`basic\t${PASS}=\t`, `basic\t${MARK}\t${MARK}`],
  ];
  const proseRows: Array<[string, string]> = [
    ["bearer", "credentials."], ["bearer", "credentials..."], ["bearer", "long-term"],
    ["Basic", "Authentication"], ["Bearer", "invalid_token"], ["Bearer", "error.not_found"], ["Bearer", "HTTP_404"],
  ];
  const genOnlyTokens = ["test_1234=", "test_1234.", "test.TEST.", "TestMarker.", "Credentials."];
  const twoDotTokens = ["test.sample.value", "test.sample1.value"];
  const capWords = [fake("Test", "Marker."), fake("Test", "fixture.")];
  const hyphenTok = "tEst-MaRkEr";
  const genTokens = [...genOnlyTokens, ...twoDotTokens, hyphenTok];
  const encodedShort = encodeURIComponent("?/=");
  const shortPwds = ["x", "xy", "xyz"];
  const shortEncoded = shortPwds.map((pw) => Buffer.from(`test-user:${pw}`).toString("base64"));
  const diagWords = ["null", "expired", "undefined", "invalid"];
  const metricsBody = "max_tokens: 100\nstatus: ok";
  const metricsProbe = { size: 100, note: "Batch size: 100" };
  const nestedMapping = "credentials:\n  service:\n    user: example";
  const fieldAndTabSources = [
    `basic my/token=${MARKER}`,
    `BEARER my/token=${MARKER}`,
    ...tabRows.map(([lead]) => `<${PASS}>x</${PASS}>${lead}${MARKER}`),
  ];
  const fieldAndTabExpected = [
    `basic my/token=${MARK}`,
    `BEARER my/token=${MARK}`,
    ...tabRows.map(([, masked]) => `<${PASS}>${MARK}</${PASS}>${masked}`),
  ];
  const tabHidden = (suffix: string): HiddenSpec[] => [
    ...tabRows.map((_, index): HiddenSpec => ({ path: `${index + 2}${suffix}`, text: "x", scoped: true })),
    { path: `4${suffix}`, text: `${PASS}=`, scoped: true, exact: true },
  ];
  const unretainable = Buffer.from("test-user:https:").toString("base64");
  const joined = "left field, right field";

  return [
    api80(252, "auth-scheme-case-variants", "API-80 free-text auth scheme: masks token after mixed-case Basic/Bearer and keeps label", "apifn.redactText",
      caseRows.map(([label, token]) => `sent ${label} ${token} upstream`), [ex(MARKER), BASIC], {
        options: { expected: caseRows.map(([label]) => `sent ${label} ${MARK} upstream`) },
      }),
    api80(252, "auth-scheme-case-variants-collect", "API-80 free-text auth scheme: both collectors capture mixed-case Basic/Bearer tokens", "apifn.collectThenScrub",
      caseRows.flatMap(([label, token]) => bodyBoth(() => `sent ${label} ${token} upstream`, `echo ${token} / ordinary`)),
      [ex(MARKER), BASIC], { safe: ["ordinary"], options: { complete: true, echoed: Array(12).fill(`echo ${MARK} / ordinary`) } }),
    api80(261, "auth-scheme-adjacent-and-prose", "API-80 free-text auth scheme: keeps adjacent labels after rejected candidate and prose control", "apifn.redactText",
      [`Bearer Basic ${BASIC}`, `Basic bEaReR ${MARKER}`, "basic instructions and bearer of ordinary news"],
      [BASIC, ex(MARKER)], {
        safe: ["basic instructions and bearer of ordinary news"],
        options: { expected: [`Bearer Basic ${MARK}`, `Basic bEaReR ${MARK}`, "basic instructions and bearer of ordinary news"] },
      }),
    api80(261, "auth-scheme-adjacent-and-prose-collect", "API-80 free-text auth scheme: adjacent labels captured and prose control kept by collectors", "apifn.collectThenScrub", [
      ...bodyBoth(() => `Bearer Basic ${BASIC}`, `echo ${BASIC}`),
      ...bodyBoth(() => `Basic bEaReR ${MARKER}`, `echo ${MARKER}`),
      ...bodyBoth(() => "basic instructions and bearer of ordinary news", "echo ordinary"),
    ], [BASIC, ex(MARKER)], { safe: ["ordinary"], options: { complete: true, echoed: [`echo ${MARK}`, `echo ${MARK}`, `echo ${MARK}`, `echo ${MARK}`, "echo ordinary", "echo ordinary"] } }),
    api80(270, "auth-scheme-label-at-token-end", "API-80 free-text auth scheme: reads label at end of masked token", "apifn.redactText",
      tokenEndRows.map(([labels, token]) => `sent ${labels} ${token} upstream\nseen ${token} again`), tokenEndHidden, {
        options: { expected: tokenEndRows.map(([labels]) => `sent ${labels.split(" ")[0]} ${MARK} ${MARK} upstream\nseen ${MARK} again`) },
      }),
    api80(270, "auth-scheme-label-at-token-end-body", "API-80 free-text auth scheme: redactBody reads label at end of masked token", "apifn.redactBody",
      tokenEndRows.map(([labels, token]) => `sent ${labels} ${token} upstream\nseen ${token} again`), tokenEndHidden, {
        options: { contentType: PLAIN, expected: tokenEndRows.map(([labels]) => `sent ${labels.split(" ")[0]} ${MARK} ${MARK} upstream\nseen ${MARK} again`) },
      }),
    api80(270, "auth-scheme-label-at-token-end-collect", "API-80 free-text auth scheme: both collectors capture token after label at masked token end", "apifn.collectThenScrub",
      tokenEndRows.flatMap(([labels, token]) => bodyBoth(() => `sent ${labels} ${token} upstream\nseen ${token} again`, `seen ${token} again`)),
      [ex(MARKER), BASIC], { options: { complete: true, echoed: Array(12).fill(`seen ${MARK} again`) } }),
    api80(281, "auth-scheme-field-before-value-and-tab", "API-80 free-text auth scheme: leaves value to field name before it and handles element+label+tab", "apifn.redactText",
      fieldAndTabSources, [ex(MARKER), ...tabHidden("")], { options: { expected: fieldAndTabExpected } }),
    api80(281, "auth-scheme-field-before-value-and-tab-json", "API-80 free-text auth scheme: redactJsonValue handles field name before value and element+label+tab", "apifn.redactJsonValue",
      fieldAndTabSources.map((note) => ({ note })), [ex(MARKER), ...tabHidden(".note")], {
        options: { batchJson: true, expected: fieldAndTabExpected.map((note) => JSON.stringify({ note })) },
      }),
    api80(281, "auth-scheme-field-before-value-and-tab-collect", "API-80 free-text auth scheme: both collectors capture value after field name and element+label+tab", "apifn.collectThenScrub",
      fieldAndTabSources.flatMap((source) => bodyBoth(() => source, `seen ${MARKER} again`)), [ex(MARKER)], {
        options: { complete: true, echoed: Array(10).fill(`seen ${MARK} again`) },
      }),
    api80(300, "auth-scheme-prose-not-registered", "API-80 free-text auth scheme: masks ordinary prose locally without registering word", "apifn.redactText",
      proseRows.map(([scheme, word]) => `Missing ${scheme} ${word}\nUnrelated note: ${word}`), [], {
        safe: proseRows.map(([, word]) => `Unrelated note: ${word}`),
        options: { expected: proseRows.map(([scheme, word]) => `Missing ${scheme} ${MARK}\nUnrelated note: ${word}`) },
      }),
    api80(300, "auth-scheme-prose-not-registered-collect", "API-80 free-text auth scheme: both collectors leave ordinary prose words unregistered", "apifn.collectThenScrub",
      proseRows.flatMap(([scheme, word]) => bodyBoth(() => `Missing ${scheme} ${word}`, `Unrelated note: ${word}`)), [], {
        safe: proseRows.map(([, word]) => `Unrelated note: ${word}`),
        options: { complete: true, echoed: proseRows.flatMap(([, word]) => Array(2).fill(`Unrelated note: ${word}`)) },
      }),
    api80(311, "auth-scheme-challenge-param-not-registered", "API-80 free-text auth scheme: leaves challenge parameter name available as diagnostic text", "apifn.redactText",
      ['Bearer resource_metadata="example"\nUnrelated note: resource_metadata='], [], {
        safe: ["Unrelated note: resource_metadata="],
        options: { expected: [`Bearer ${MARK}"example"\nUnrelated note: resource_metadata=`] },
      }),
    api80(311, "auth-scheme-challenge-param-not-registered-body", "API-80 free-text auth scheme: redactBody leaves challenge parameter name available as diagnostic text", "apifn.redactBody",
      ['Bearer resource_metadata="example"\nUnrelated note: resource_metadata='], [], {
        safe: ["Unrelated note: resource_metadata="],
        options: { contentType: PLAIN, expected: [`Bearer ${MARK}"example"\nUnrelated note: resource_metadata=`] },
      }),
    api80(311, "auth-scheme-challenge-param-not-registered-collect", "API-80 free-text auth scheme: both collectors leave challenge parameter name unregistered", "apifn.collectThenScrub",
      bodyBoth(() => 'Bearer resource_metadata="example"', "Unrelated note: resource_metadata="), [], {
        safe: ["Unrelated note: resource_metadata="],
        options: { complete: true, echoed: Array(2).fill("Unrelated note: resource_metadata=") },
      }),
    api80(320, "auth-scheme-generated-and-short-encoded", "API-80 free-text auth scheme: captures Bearer tokens that look generated only as written", "apifn.redactText",
      genOnlyTokens.map((tok) => `Bearer ${tok}\necho ${tok}`), genOnlyTokens.map(ex), {
        options: { expected: genOnlyTokens.map(() => `Bearer ${MARK}\necho ${MARK}`) },
      }),
    api80(320, "auth-scheme-generated-and-short-encoded-collect", "API-80 free-text auth scheme: both collectors capture generated Bearer, two-dot, capitalised, hyphenated and short encoded tokens", "apifn.collectThenScrub", [
      ...genOnlyTokens.flatMap((tok) => bodyBoth(() => `Bearer ${tok}`, `echo ${tok}`)),
      ...twoDotTokens.flatMap((tok) => bodyBoth(() => `sent Bearer ${tok} upstream\nseen ${tok} again`, `seen ${tok} again`)),
      ...capWords.flatMap((val) => {
        const line = `Login failed for ${PASS}: ${val} Try again.`;
        return [...bodyBoth(() => line, `rejected ${val}`), ...bodyBoth(() => `Bearer ${val} ${line}`, `rejected ${val}`)];
      }),
      { request: { headers: { [AUTH]: "Bearer ?/=" } }, echo: `left${encodeURIComponent("?/=")}right` },
      { response: { headers: { [AUTH]: "Bearer ?/=" } }, echo: `left${encodeURIComponent("?/=")}right` },
      ...bodyBoth(() => `Bearer ${hyphenTok}\necho ${hyphenTok}`, hyphenTok),
    ], [...genTokens.map(ex), ...capWords.map(ex), ex(encodeURIComponent("?/="))], {
      options: {
        complete: true,
        echoed: [
          ...genOnlyTokens.flatMap(() => Array(2).fill(`echo ${MARK}`)),
          ...twoDotTokens.flatMap(() => Array(2).fill(`seen ${MARK} again`)),
          ...capWords.flatMap(() => Array(4).fill(`rejected ${MARK}`)),
          `left${MARK}right`, `left${MARK}right`,
          MARK, MARK,
        ],
      },
    }),
    api80(320, "auth-scheme-generated-only-collect", "API-80 free-text auth scheme: both collectors capture Bearer tokens that look generated only as written", "apifn.collectThenScrub",
      genOnlyTokens.flatMap((tok) => bodyBoth(() => `Bearer ${tok}`, `echo ${tok}`)), genOnlyTokens.map(ex), {
        options: { complete: true, echoed: Array(genOnlyTokens.length * 2).fill(`echo ${MARK}`) },
      }),
    api80(326, "auth-scheme-two-dot-token", "API-80 free-text auth scheme: captures lowercase Bearer tokens with two inner dots", "apifn.redactText",
      twoDotTokens.map((tok) => `sent Bearer ${tok} upstream\nseen ${tok} again`), twoDotTokens.map(ex), {
        options: { expected: twoDotTokens.map(() => `sent Bearer ${MARK} upstream\nseen ${MARK} again`) },
      }),
    api80(326, "auth-scheme-two-dot-token-collect", "API-80 free-text auth scheme: both collectors capture lowercase Bearer tokens with two inner dots", "apifn.collectThenScrub",
      twoDotTokens.flatMap((tok) => bodyBoth(() => `sent Bearer ${tok} upstream\nseen ${tok} again`, `seen ${tok} again`)), twoDotTokens.map(ex), {
        options: { complete: true, echoed: Array(twoDotTokens.length * 2).fill(`seen ${MARK} again`) },
      }),
    api80(332, "auth-scheme-capitalised-prose", "API-80 free-text auth scheme: captures a capitalised value before a full stop in masked prose", "apifn.redactText",
      capWords.map((val) => `Login failed for ${PASS}: ${val} Try again.`), capWords.map(ex), {
        options: { expected: capWords.map(() => `Login failed for ${PASS}: ${MARK}`) },
      }),
    api80(332, "auth-scheme-capitalised-prose-collect", "API-80 free-text auth scheme: both collectors capture a capitalised value before a full stop in masked prose", "apifn.collectThenScrub",
      capWords.flatMap((val) => {
        const line = `Login failed for ${PASS}: ${val} Try again.`;
        return [...bodyBoth(() => line, `rejected ${val}`), ...bodyBoth(() => `Bearer ${val} ${line}`, `rejected ${val}`)];
      }), capWords.map(ex), {
        options: { complete: true, echoed: Array(capWords.length * 4).fill(`rejected ${MARK}`) },
      }),
    api80(339, "auth-scheme-short-encoded-collect", "API-80 free-text auth scheme: both collectors mask an encoded short credential beside word characters", "apifn.collectThenScrub", [
      { request: { headers: { [AUTH]: "Bearer ?/=" } }, echo: `left${encodedShort}right` },
      { response: { headers: { [AUTH]: "Bearer ?/=" } }, echo: `left${encodedShort}right` },
    ], [ex(encodedShort)], {
      options: { complete: true, echoed: [`left${MARK}right`, `left${MARK}right`] },
    }),
    api80(344, "auth-scheme-hyphenated-text", "API-80 free-text auth scheme: redactText captures mixed-case hyphenated Bearer credential", "apifn.redactText",
      [`Bearer ${hyphenTok}\necho ${hyphenTok}`], [ex(hyphenTok)], {
        options: { expected: [`Bearer ${MARK}\necho ${MARK}`] },
      }),
    api80(344, "auth-scheme-hyphenated-collect", "API-80 free-text auth scheme: both collectors capture mixed-case hyphenated Bearer credential", "apifn.collectThenScrub",
      bodyBoth(() => `Bearer ${hyphenTok}\necho ${hyphenTok}`, hyphenTok), [ex(hyphenTok)], {
        options: { complete: true, echoed: [MARK, MARK] },
    }),
    api80(344, "auth-scheme-hyphenated-body", "API-80 free-text auth scheme: redactBody captures mixed-case hyphenated Bearer credential", "apifn.redactBody",
      [`Bearer ${hyphenTok}\necho ${hyphenTok}`], [ex(hyphenTok)], {
        options: { contentType: PLAIN, expected: [`Bearer ${MARK}\necho ${MARK}`] },
      }),
    api80(353, "auth-scheme-confirmed-vs-prose-and-metrics", "API-80 free-text auth scheme: confirmed short values versus prose", "apifn.redactText", [
      "Unexpected token: X\necho X",
      `${PASS}: X\necho X`,
      `<${PASS}>X</${PASS}>\necho X`,
    ], [
      { path: "0", text: " X\n", scoped: true },
      ...["1", "2"].flatMap((path): HiddenSpec[] => [
        { path, text: "X", scoped: true },
        { path, text: "X", scoped: true, occurrence: 1 },
      ]),
    ], {
      safe: [{ path: "0", text: "echo X" }],
      options: {
        expected: [
          `Unexpected token: ${MARK}\necho X`,
          `${PASS}: ${MARK}\necho ${MARK}`,
          `<${PASS}>${MARK}</${PASS}>\necho ${MARK}`,
        ],
      },
    }),
    api80(353, "auth-scheme-confirmed-vs-prose-and-metrics-collect", "API-80 free-text auth scheme: both collectors confirm short values, keep metrics, diagnostic words and nested mapping unregistered", "apifn.collectThenScrub", [
      ...bodyBoth(() => "Unexpected token: X", "X"),
      ...bodyBoth(() => `${PASS}: X`, "X"),
      ...bodyBoth(() => `<${PASS}>X</${PASS}>`, "X"),
      ...bodyBoth(() => "max_tokens: 100\nstatus: ok", "Batch size: 100").map((e) => ({ ...e, emitValue: { size: 100, note: "Batch size: 100" } })),
      ...diagWords.flatMap((w) => bodyBoth(() => JSON.stringify({ note: `Unexpected token: ${w}`, status: w }), w, JSON_CT)),
      ...bodyBoth(() => "credentials:\n  service:\n    user: example", "service:"),
    ], [], {
      safe: ["Batch size: 100", "null", "expired", "undefined", "invalid", "service:"],
      options: {
        complete: true,
        echoed: [
          "X", "X", MARK, MARK, MARK, MARK,
          "Batch size: 100", "Batch size: 100",
          ...diagWords.flatMap((w) => [w, w]),
          "service:", "service:",
        ],
      },
      verify: (outs) => [6, 7].every((idx) => JSON.stringify((outs[idx] as Loose).emitted) === JSON.stringify({ size: 100, note: "Batch size: 100" })),
    }),
    api80(353, "auth-scheme-confirmed-short-values-collect", "API-80 free-text auth scheme: both collectors register short values only from confirmed fields", "apifn.collectThenScrub", [
      ...bodyBoth(() => "Unexpected token: X", "X"),
      ...bodyBoth(() => `${PASS}: X`, "X"),
      ...bodyBoth(() => `<${PASS}>X</${PASS}>`, "X"),
    ], ["2.echo", "3.echo", "4.echo", "5.echo"].map((path): HiddenSpec => ({ path, scoped: true })), {
      safe: [{ path: "0.echo" }, { path: "1.echo" }],
      options: { complete: true, echoed: ["X", "X", MARK, MARK, MARK, MARK] },
    }),
    api80(362, "auth-scheme-ordinary-metrics-text", "API-80 free-text auth scheme: masks locally while keeping ordinary metrics", "apifn.redactText",
      [`${metricsBody}\n${metricsProbe.note}`], [{ path: "0", text: " 100\n", scoped: true, exact: true }], {
        safe: [metricsProbe.note],
        options: { expected: [`max_tokens: ${MARK}\nstatus: ok\n${metricsProbe.note}`] },
      }),
    ...(["request", "response"] as const).map((side) =>
      api80(362, `auth-scheme-ordinary-metrics-after-${side}-collection`, `API-80 free-text auth scheme: public JSON redaction preserves ordinary metrics after ${side} collection`, "apifn.redactJsonValue",
        metricsProbe, [], {
          safe: [{ path: "size" }, { path: "note" }],
          options: {
            collectBefore: { method: side === "request" ? "collectRequest" : "collectResponse", body: metricsBody, contentType: PLAIN },
            expected: [JSON.stringify(metricsProbe)],
          },
        })),
    api80(373, "auth-scheme-diagnostic-words-text", "API-80 free-text auth scheme: preserves diagnostic echoes after a prose label", "apifn.redactText",
      diagWords.map((word) => `Unexpected token: ${word}\necho ${word}`),
      diagWords.map((word, index) => ({ path: String(index), text: `: ${word}\n`, scoped: true, exact: true })), {
        safe: diagWords.map((word) => `echo ${word}`),
        options: { expected: diagWords.map((word) => `Unexpected token: ${MARK}\necho ${word}`) },
      }),
    api80(373, "auth-scheme-diagnostic-words-json-body", "API-80 free-text auth scheme: redactBody preserves diagnostic words in JSON after prose label", "apifn.redactBody",
      diagWords.map((w) => JSON.stringify({ note: `Unexpected token: ${w}`, status: w })), [], {
        safe: diagWords,
        options: {
          expected: diagWords.map((w) => JSON.stringify({ note: `Unexpected token: ${MARK}`, status: w }, null, 2)),
        },
      }),
    api80(373, "auth-scheme-diagnostic-words-collect", "API-80 free-text auth scheme: both collectors leave diagnostic words unregistered", "apifn.collectThenScrub",
      diagWords.flatMap((word) => bodyBoth(() => JSON.stringify({ note: `Unexpected token: ${word}`, status: word }), word, JSON_CT)), [], {
        safe: diagWords, options: { complete: true, echoed: diagWords.flatMap((word) => [word, word]) },
      }),
    api80(382, "auth-scheme-nested-mapping-text", "API-80 free-text auth scheme: masks a nested mapping heading and preserves the user line", "apifn.redactText",
      [nestedMapping], [ex("\n  service:")], {
        safe: ["user: example"], options: { expected: [`credentials:${MARK}\n    user: example`] },
      }),
    api80(382, "auth-scheme-nested-mapping-collect", "API-80 free-text auth scheme: both collectors leave the nested heading unregistered", "apifn.collectThenScrub",
      bodyBoth(() => nestedMapping, "service:"), [], {
        safe: ["service:"], options: { complete: true, echoed: ["service:", "service:"] },
      }),
    api80(390, "header-join-same-key", "API-80 header-join: scrubs same-key joined header value after fields are read", "apifn.redactHeaders",
      [[["x-test", "left field"], ["x-test", "right field"], ["x-note", "safe note"]]], [ex(joined)], {
        register: [joined], safe: ["safe note"],
        options: { expected: [JSON.stringify({ "x-test": MARK, "x-note": "safe note" })] },
      }),
    api80(390, "header-join-same-key-collect", "API-80 header-join: both collectors pass reconstructed joined header value to scrub during collection", "apifn.collectThenScrub", {
      build: () => (["request", "response"] as const).map((side): Exchange => {
        const calls: Array<[string, string]> = [];
        return {
          [side]: { headers: [["x-test", "left field"], ["x-test", "right field"], ["x-note", "safe note"]] },
          prepare: (registry) => {
            const original = registry.scrub.bind(registry);
            registry.scrub = (text: string) => {
              const out = original(text);
              calls.push([text, out]);
              return out;
            };
            return {};
          },
          verify: () => calls.some(([arg, ret]) => arg === joined && ret === MARK),
        };
      }),
    }, [ex(joined)], { register: [joined], safe: ["safe note"], options: { complete: true, verified: true } }),
    api80(414, "basic-decoded-password-both-cases", "API-80 basic-decoded-password: keeps Basic/bAsIc visible and registers decoded password", "apifn.redactBody",
      ["Basic", "bAsIc"].map((label) => `sent ${label} ${BASIC} upstream\necho ${MARKER}`), [BASIC, ex(MARKER)], {
        options: { contentType: PLAIN, expected: ["Basic", "bAsIc"].map((label) => `sent ${label} ${MARK} upstream\necho ${MARK}`) },
      }),
    api80(414, "basic-decoded-password-collect", "API-80 basic-decoded-password: both collectors register decoded password and encoded token", "apifn.collectThenScrub",
      ["Basic", "bAsIc"].flatMap((label) => bodyBoth(() => `sent ${label} ${BASIC} upstream`, `echo ${MARKER} and ${BASIC}`)),
      [BASIC, ex(MARKER)], { options: { complete: true, echoed: Array(4).fill(`echo ${MARK} and ${MARK}`) } }),
    api80(421, "basic-short-password-word-boundaries", "API-80 basic-decoded-password: masks short Basic password only at word boundaries", "apifn.redactText",
      shortPwds.map((pw, i) => `Basic ${shortEncoded[i]}\necho ${pw} / test${pw}test`),
      [...shortEncoded, ...shortPwds.map((pw) => ex(`echo ${pw} /`))], {
        safe: ["testxtest", "testxytest", "testxyztest"],
        options: { expected: shortPwds.map((pw) => `Basic ${MARK}\necho ${MARK} / test${pw}test`) },
      }),
    api80(421, "basic-short-password-word-boundaries-collect", "API-80 basic-decoded-password: both collectors mask short Basic password only at word boundaries", "apifn.collectThenScrub",
      shortPwds.flatMap((pw, i) => bodyBoth(
        () => `Basic ${shortEncoded[i]}\necho ${pw} / test${pw}test`,
        `echo ${pw} / test${pw}test`,
      )),
      [...shortEncoded, ...shortPwds.map((pw) => ex(`echo ${pw} /`))], {
        safe: ["testxtest", "testxytest", "testxyztest"],
        options: { complete: true, echoed: shortPwds.flatMap((pw) => Array(2).fill(`echo ${MARK} / test${pw}test`)) },
      }),
    api80(429, "basic-unretainable-password", "API-80 decoded Basic - withholds source when Basic value cannot be retained", "apifn.redactText",
      [`Basic ${unretainable}\necho https:`], [unretainable], {
        options: { expected: [WITHHELD] },
      }),
    api80(429, "basic-unretainable-password-body", "API-80 decoded Basic - redactBody withholds JSON source when Basic value cannot be retained", "apifn.redactBody",
      [JSON.stringify({ diagnostic: `Basic ${unretainable}`, echo: "https:" })], [unretainable], {
        options: { expected: [MARK] },
      }),
    api80(429, "basic-unretainable-password-collect", "API-80 decoded Basic - both collectors throw incomplete and capture encoded token when password unretainable", "apifn.collectThenScrub",
      bodyBoth(() => JSON.stringify({ diagnostic: `Basic ${unretainable}`, echo: "https:" }), unretainable, PLAIN),
      [unretainable], { options: { complete: false, echoed: [MARK, MARK] } }),
  ];
}

// 5. standalone-redact-body-derived-pieces-not-registered (all paths).
function standaloneDerivedCases(): RedactionCase[] {
  const tagged = `<${PASS}>prefix ${PIECE} suffix</${PASS}>`;
  const taggedOut = `<${PASS}>${MARK}</${PASS}>`;
  const fourPaths: Array<[string, string, string]> = [
    [`ok=1&note=${tagged}&echo=${PIECE}`, AMBIGUOUS, `ok=1&note=${taggedOut}&echo=${MARK}`],
    [`echo ${PIECE}\n${tagged}\nsafe note`, PLAIN, `echo ${MARK}\n${taggedOut}\nsafe note`],
    [JSON.stringify({ note: tagged, echo: PIECE, ok: 1 }), JSON_CT, JSON.stringify({ note: taggedOut, echo: MARK, ok: 1 }, null, 2)],
    [JSON.stringify({ [PASS]: `prefix ${PIECE} suffix`, echo: PIECE, ok: 1 }), JSON_CT, JSON.stringify({ [PASS]: MARK, echo: MARK, ok: 1 }, null, 2)],
  ];
  const hostVal = "test-host-value1";
  const wordVal = "test-word";
  const written = "123.4500";
  const plainPass = "testpassphrase";
  const markupRows: Array<[string, string, string, string]> = [
    [PIECE, `<${PIECE}>`, `<${MARK}>`, `${MARK}>`],
    [PIECE, `<user:${PIECE}>`, `<user:${MARK}>`, `${MARK}>`],
    [PIECE, `<ref-${PIECE}/>`, `<ref-${MARK}/>`, `${MARK}>`],
    [PIECE, `<note ref-${PIECE}="safe"/>`, `<note ref-${MARK}="safe"/>`, `${MARK} ref-${MARK}="safe"/>`],
    [`<${PIECE}>`, `<${PIECE}>`, MARK, MARK],
  ];
  const urlElementRows: Array<[string, (u: string) => string, string, boolean]> = [
    ["pretend>hidden", (u) => `<${PASS}>${u}</${PASS}>`, taggedOut, false],
    ["test<+stub", (u) => `<${PASS}>${u}</${PASS}>`, taggedOut, false],
    ["test<b>stub", (u) => `<${PASS}>${u}</${PASS}>`, taggedOut, false],
    ["aa<stub>bb", (u) => `<${PASS}>${u}</${PASS}>`, taggedOut, false],
    ["plainpass", (u) => `${u}${tagged}`, `${MARK}${taggedOut}`, false],
    ["test<stub", (u) => `${u}${tagged}`, `${MARK}${taggedOut}`, false],
    ["test<b>stub", (u) => `${u}${tagged}`, `${MARK}${taggedOut}`, false],
    ["aa<stub>bb", (u) => `${u}${tagged}`, `${MARK}${taggedOut}`, false],
    ["testplainpass", (u) => `<${PASS}>${u}`, `<${PASS}>${MARK}`, true],
  ];
  const wraps: Array<[(u: string) => string, string]> = [
    [(u) => `<${PASS}>${u}</${PASS}>`, taggedOut],
    [(u) => `<${PASS}>see ${u} ok</${PASS}>`, taggedOut],
    [(u) => `<${PASS} href="${u}">zz</${PASS}>`, `<${PASS} href="${MARK}">${MARK}</${PASS}>`],
    [(u) => `${u}${tagged}`, `${MARK}${taggedOut}`],
  ];
  const nestedUrlShapes: Array<[string, (v: string) => string, "complete" | "incomplete" | "local"]> = [
    ["test-password", (v) => `https://example.test/cb?next=${userinfo(v)}`, "complete"],
    ["test<b>stub", (v) => `https://example.test/cb?next=${userinfo(v)}`, "complete"],
    ["test<b>stub", (v) => `https://example.test/cb#next=${userinfo(v)}`, "complete"],
    ["test<b>stub", (v) => `https://example.test/cb?a=https://b.test/?next=${userinfo(v)}`, "complete"],
    ["test<b>stub", (v) => `custom:${userinfo(v)}`, "complete"],
    ["test<b>stub", (v) => `https://example.test/cb?${SECRET}=${v}&x=1`, "complete"],
    ["test-password", (v) => `https://example.test/cb?${SECRET}=${v}<b>stub&x=1`, "complete"],
    ["test-password", (v) => userinfo("te<i>st", "https", `/cb?${SECRET}=${v}<br>x`), "complete"],
    ["te\\st<b>stub", (v) => userinfo(v), "incomplete"],
    ["te\\st<b>stub", (v) => userinfo(v, "postgres"), "complete"],
    ["te!s!t", (v) => userinfo("te<i>st", "https", `/cb?${SECRET}=${v},<b>stub`), "local"],
    ["te!s!t", (v) => userinfo("te<i>st", "https", `/cb?${SECRET}=${v},<b>stub`).replace("//", "/\t/"), "local"],
    ["te!s!t", (v) => userinfo("te<i>st", "https", `/cb?next=${userinfo(v, "https", "<br>x@y")}`), "local"],
  ];
  const urlElementExpanded = urlElementRows.map(([pw, wrap, masked, echoFirst]) => {
    const source = wrap(userinfo(pw));
    const body = echoFirst ? `echo ${pw}\n${source}` : `${source}\necho ${pw}`;
    const expected = echoFirst ? `echo ${MARK}\n${masked}` : `${masked}\necho ${MARK}`;
    const json = JSON.stringify({ note: source, echo: pw });
    const jsonExpected = JSON.stringify({ note: masked, echo: MARK }, null, 2);
    return { pw, body, expected, json, jsonExpected };
  });
  const nestedBodies = wraps.flatMap(([wrap, masked]) => nestedUrlShapes.map(([v, url, mode]) => {
    const source = wrap(url(v));
    return {
      body: `${source}\necho ${v}`,
      expected: `${masked}\necho ${MARK}`,
      json: JSON.stringify({ note: source, echo: v }),
      jsonExpected: JSON.stringify({ note: masked, echo: MARK }, null, 2),
      value: v,
      mode,
    };
  }));
  const nestedComplete = nestedBodies.filter((r) => r.mode === "complete");
  const nestedIncomplete = nestedBodies.filter((r) => r.mode === "incomplete");
  const hostBody = `https://${["test-user", "code=x"].join(":")}@token=${hostVal}/cb\nseen ${hostVal} again`;
  const markerAdjSource = `${PASS}=${MARK}${wordVal}`;
  const droppedPwdBody = `{"${PASS}":"prefix ${PIECE} suffix","${PASS}":"test-replacement","echo":"${PIECE}","ok":1}`;
  const droppedNumBody = `{"${PASS}":"prefix ${written} suffix","${PASS}":"test-replacement","echo":${written},"ok":1}`;
  const keptNumBody = `{"${PASS}":"prefix ${written} suffix","echo":${written},"ok":1}`;
  const closingTagBody = JSON.stringify({ [PASS]: `prefix </${PIECE}> suffix`, echo: PIECE });
  const explicitTextBody = `echo ${plainPass}\n${PASS}: ${plainPass}\nsafe note`;
  const explicitTextOutput = `echo ${MARK}\n${PASS}: ${MARK}\nsafe note`;
  const maskedJson = JSON.stringify({ [PASS]: MARK, echo: MARK, ok: 1 }, null, 2);
  const droppedNotes = [
    ["invalid-url", `https://[bad/?${SECRET}=${PIECE}`, MARK],
    ["url-before-tag", `<${PASS}>https://example.test/cb?${SECRET}=${PIECE}<b>stub</${PASS}>`, JSON.stringify({ note: "safe", echo: MARK }, null, 2)],
  ] as const;
  const derivedRows = [
    { line: 500, name: "dropped-json-password", body: droppedPwdBody, span: PIECE, expected: maskedJson },
    { line: 506, name: "dropped-password-numeric-echo", body: droppedNumBody, span: written, expected: maskedJson },
    { line: 506, name: "kept-password-numeric-echo", body: keptNumBody, span: written, expected: maskedJson },
    { line: 514, name: "closing-tag-part", body: closingTagBody, span: PIECE, expected: JSON.stringify({ [PASS]: MARK, echo: MARK }, null, 2) },
    { line: 520, name: "explicit-text", body: explicitTextBody, span: plainPass, expected: explicitTextOutput, contentType: PLAIN },
  ];

  return [
    api80(443, "standalone-derived-four-paths", "API-80 standalone derived pieces: locally masks derived echo across ambiguous form, plain text, JSON leaf and JSON member", "apifn.redactBody",
      fourPaths.map(([b]) => b), [ex(PIECE)], {
        options: { contentTypes: fourPaths.map(([, ct]) => ct), expected: fourPaths.map(([, , out]) => out) },
      }),
    api80(443, "standalone-derived-four-paths-collect", "API-80 standalone derived pieces: both collectors capture derived piece across all four paths", "apifn.collectThenScrub",
      fourPaths.flatMap(([b, ct]) => bodyBoth(() => b, echoOf(PIECE), ct)), [ex(PIECE)], {
        options: { complete: true, echoed: Array(8).fill(`echo ${MARK}`) },
      }),
    api80(455, "standalone-derived-hostname-behind-userinfo", "API-80 standalone derived pieces: masks hostname credential behind userinfo holding another key", "apifn.redactText",
      [hostBody], [ex(hostVal)], {
        options: { expected: [`https://token=${MARK}\nseen ${MARK} again`] },
      }),
    api80(455, "standalone-derived-hostname-behind-userinfo-collect", "API-80 standalone derived pieces: both collectors capture hostname behind userinfo", "apifn.collectThenScrub",
      bodyBoth(() => hostBody, hostVal), [ex(hostVal)], {
        options: { complete: true, echoed: [MARK, MARK] },
      }),
    api80(455, "standalone-derived-text-and-form-collect", "API-80 standalone derived pieces: both collectors capture hostname behind userinfo, marker-adjacent value, and form-decoded parts", "apifn.collectThenScrub", [
      ...bodyBoth(() => hostBody, hostVal),
      ...bodyBoth(() => markerAdjSource, wordVal),
      ...[FORM, AMBIGUOUS].flatMap((ct) => bodyBoth(() => `ok=1&${PASS}=prefix+${PIECE}+suffix&echo=${PIECE}`, PIECE, ct)),
    ], [ex(hostVal), ex(wordVal), ex(PIECE)], {
      options: { complete: true, echoed: Array(8).fill(MARK) },
    }),
    api80(462, "standalone-derived-double-equals", "API-80 standalone derived pieces: keeps first of two equals signs before masked value", "apifn.redactText",
      [`${PASS}==${PIECE}\nseen ${PIECE} again`], [ex(PIECE)], {
        options: { expected: [`${PASS}=${MARK}\nseen ${MARK} again`] },
      }),
    api80(466, "standalone-derived-marker-adjacent-text", "API-80 standalone derived pieces: masks copy of value written directly after a marker in text", "apifn.redactText",
      [`${markerAdjSource}\nseen ${wordVal} again`], [ex(wordVal)], {
        options: { expected: [`${PASS}=${MARK}\nseen${MARK} again`] },
      }),
    api80(466, "standalone-derived-marker-adjacent-body", "API-80 standalone derived pieces: masks copy of value written directly after a marker in JSON body", "apifn.redactBody",
      [JSON.stringify({ note: markerAdjSource, echo: wordVal })], [ex(wordVal)], {
        options: {
          contentType: JSON_CT,
          expected: [JSON.stringify({ note: `${PASS}=${MARK}`, echo: MARK }, null, 2)],
        },
      }),
    api80(466, "standalone-derived-marker-adjacent-collect", "API-80 standalone derived pieces: both collectors capture value written directly after a marker", "apifn.collectThenScrub",
      bodyBoth(() => markerAdjSource, wordVal), [ex(wordVal)], {
        options: { complete: true, echoed: [MARK, MARK] },
      }),
    api80(476, "standalone-derived-registry-immutable", "API-80 standalone derived pieces: derives piece in standalone text without mutating supplied registry", "apifn.redactText",
      [`${tagged}\necho ${PIECE}`], [ex(PIECE)], {
        options: { expected: [`${taggedOut}\necho ${MARK}`], registryUnmutated: [PIECE] },
      }),
    api80(482, "standalone-derived-ambiguous-refusal", "API-80 standalone derived pieces: refuses ambiguous body with masked span registry cannot hold", "apifn.redactBody",
      [`note=<${PASS}>${fake("a", "b", "c")}</${PASS}>&ok=1`], [ex(fake("a", "b", "c"))], {
        options: { contentType: AMBIGUOUS, expected: [MARK] },
      }),
    api80(486, "standalone-derived-form-decoded", "API-80 standalone derived pieces: captures form-decoded parts of masked field across form and ambiguous types", "apifn.redactBody",
      Array(2).fill(`ok=1&${PASS}=prefix+${PIECE}+suffix&echo=${PIECE}`), [ex(PIECE)], {
        options: {
          contentTypes: [FORM, AMBIGUOUS],
          expected: Array(2).fill(`ok=1&${PASS}=${MARK}&echo=${MARK}`),
        },
      }),
    api80(486, "standalone-derived-form-decoded-collect", "API-80 standalone derived pieces: both collectors capture form-decoded parts across form and ambiguous types", "apifn.collectThenScrub",
      [FORM, AMBIGUOUS].flatMap((ct) => bodyBoth(() => `ok=1&${PASS}=prefix+${PIECE}+suffix&echo=${PIECE}`, PIECE, ct)),
      [ex(PIECE)], {
        options: { complete: true, echoed: Array(4).fill(MARK) },
      }),
    api80(492, "standalone-derived-dropped-json-and-numeric-collect", "API-80 standalone derived pieces: both collectors capture dropped JSON password, written numeric echoes, closing-tag part, and explicit text assignment", "apifn.collectThenScrub", [
      ...bodyBoth(() => droppedPwdBody, PIECE, JSON_CT),
      ...bodyBoth(() => droppedNumBody, written, JSON_CT),
      ...bodyBoth(() => keptNumBody, written, JSON_CT),
      ...bodyBoth(() => closingTagBody, PIECE, JSON_CT),
      ...bodyBoth(() => explicitTextBody, plainPass, PLAIN),
    ], [ex(PIECE), ex(written), ex(plainPass)], {
      options: { complete: true, echoed: Array(10).fill(MARK) },
    }),
    ...droppedNotes.map(([shape, note, expected]) => api80(492, `standalone-derived-dropped-json-note-${shape}`,
      `API-80 L492: masks an echo from a dropped JSON note containing ${shape}`, "apifn.redactBody",
      [`{"note":${JSON.stringify(note)},"note":"safe","echo":"${PIECE}"}`], [ex(PIECE)], {
        options: { expected: [expected] },
      })),
    ...derivedRows.flatMap(({ line, name, body, span, expected, contentType }) => {
      const title = `API-80 L${line}: ${name}`;
      return [
        api80(line, `standalone-derived-${name}-body`, `${title} in public redactBody`, "apifn.redactBody",
          [body], [ex(span)], { options: { contentType, expected: [expected] } }),
        api80(line, `standalone-derived-${name}-collect`, `${title} in both collectors`, "apifn.collectThenScrub",
          bodyBoth(() => body, span, contentType ?? JSON_CT), [ex(span)], {
            options: { complete: true, echoed: [MARK, MARK] },
          }),
      ];
    }),
    api80(520, "standalone-derived-explicit-text", "API-80 standalone derived pieces: redactText retains plain credential value masked by explicit text assignment", "apifn.redactText",
      [explicitTextBody], [ex(plainPass)], {
        safe: ["safe note"],
        options: { expected: [explicitTextOutput] },
      }),
    api80(529, "standalone-derived-markup-echoes", "API-80 standalone derived pieces: scrubs credential echoed in markup across text, JSON and ambiguous form", "apifn.redactBody", [
      ...markupRows.map(([val, echo]) => `<${PASS}>${val}</${PASS}>\nrejected ${echo}`),
      ...markupRows.map(([val, echo]) => JSON.stringify({ [PASS]: val, note: `rejected ${echo}` })),
      ...markupRows.map(([val, echo]) => `note=<${PASS}>${val}</${PASS}>&echo=${echo}`),
    ], [ex(PIECE)], {
      options: {
        contentTypes: [...Array(5).fill(PLAIN), ...Array(5).fill(JSON_CT), ...Array(5).fill(AMBIGUOUS)],
        expected: [
          ...markupRows.map(([, , masked]) => `${taggedOut}\nrejected ${masked}`),
          ...markupRows.map(([, , masked]) => JSON.stringify({ [PASS]: MARK, note: `rejected ${masked}` }, null, 2)),
          ...markupRows.map(([, , , formEcho]) => `note=${taggedOut}&echo=${formEcho}`),
        ],
      },
    }),
    api80(529, "standalone-derived-markup-echoes-text", "API-80 standalone derived pieces: redactText scrubs credential echoed in markup", "apifn.redactText",
      markupRows.map(([val, echo]) => `<${PASS}>${val}</${PASS}>\nrejected ${echo}`), [ex(PIECE)], {
        options: { expected: markupRows.map(([, , masked]) => `${taggedOut}\nrejected ${masked}`) },
      }),
    api80(529, "standalone-derived-markup-echoes-collect", "API-80 standalone derived pieces: both collectors scrub credential echoed in markup", "apifn.collectThenScrub",
      markupRows.flatMap(([val, echo]) => bodyBoth(() => `<${PASS}>${val}</${PASS}>\nrejected ${echo}`, echo)), [ex(PIECE)], {
        options: { complete: true, echoed: markupRows.flatMap(([, , masked]) => [masked, masked]) },
      }),
    api80(568, "standalone-derived-url-userinfo-elements", "API-80 standalone derived pieces: redactBody retains URL userinfo masked inside, before or in unclosed element across text and JSON", "apifn.redactBody", [
      ...urlElementExpanded.map((r) => r.body),
      ...urlElementExpanded.map((r) => r.json),
    ], [ex("pretend>hidden"), ex("test<+stub"), ex("test<b>stub"), ex("aa<stub>bb"), ex("plainpass"), ex("test<stub"), ex("testplainpass")], {
      options: {
        contentTypes: [...Array(urlElementExpanded.length).fill(PLAIN), ...Array(urlElementExpanded.length).fill(JSON_CT)],
        expected: [...urlElementExpanded.map((r) => r.expected), ...urlElementExpanded.map((r) => r.jsonExpected)],
      },
    }),
    api80(568, "standalone-derived-url-userinfo-elements-text", "API-80 standalone derived pieces: redactText retains URL userinfo masked inside, before or in unclosed element", "apifn.redactText",
      urlElementExpanded.map((r) => r.body),
      [ex("pretend>hidden"), ex("test<+stub"), ex("test<b>stub"), ex("aa<stub>bb"), ex("plainpass"), ex("test<stub"), ex("testplainpass")], {
        options: { expected: urlElementExpanded.map((r) => r.expected) },
      }),
    api80(568, "standalone-derived-url-userinfo-elements-collect", "API-80 standalone derived pieces: both collectors retain URL userinfo elements across text and JSON", "apifn.collectThenScrub",
      urlElementExpanded.flatMap((r) => [...bodyBoth(() => r.body, r.pw, PLAIN), ...bodyBoth(() => r.json, r.pw, JSON_CT)]),
      [ex("pretend>hidden"), ex("test<+stub"), ex("test<b>stub"), ex("aa<stub>bb"), ex("plainpass"), ex("test<stub"), ex("testplainpass")], {
        options: { complete: true, echoed: Array(urlElementExpanded.length * 4).fill(MARK) },
      }),
    api80(583, "standalone-derived-nested-url-elements", "API-80 standalone derived pieces: redactBody retains nested URLs inside, in text, in attribute or before element across text and JSON", "apifn.redactBody", [
      ...nestedBodies.map((r) => r.body),
      ...nestedBodies.map((r) => r.json),
    ], [ex("test-password"), ex("test<b>stub"), ex("te\\st<b>stub"), ex("te!s!t")], {
      options: {
        contentTypes: [...Array(nestedBodies.length).fill(PLAIN), ...Array(nestedBodies.length).fill(JSON_CT)],
        expected: [...nestedBodies.map((r) => r.expected), ...nestedBodies.map((r) => r.jsonExpected)],
      },
    }),
    api80(583, "standalone-derived-nested-url-elements-text", "API-80 standalone derived pieces: redactText retains nested URLs inside, in text, in attribute or before element", "apifn.redactText",
      nestedBodies.map((r) => r.body),
      [ex("test-password"), ex("test<b>stub"), ex("te\\st<b>stub"), ex("te!s!t")], {
        options: { expected: nestedBodies.map((r) => r.expected) },
      }),
    api80(583, "standalone-derived-nested-url-elements-collect", "API-80 standalone derived pieces: both collectors retain complete nested URL elements across text and JSON", "apifn.collectThenScrub",
      nestedComplete.flatMap((r) => [...bodyBoth(() => r.body, r.value, PLAIN), ...bodyBoth(() => r.json, r.value, JSON_CT)]),
      [ex("test-password"), ex("test<b>stub"), ex("te\\st<b>stub")], {
        options: { complete: true, echoed: Array(nestedComplete.length * 4).fill(MARK) },
      }),
    api80(583, "standalone-derived-nested-url-elements-backslash-collect", "API-80 standalone derived pieces: both collectors mark backslash nested URL element incomplete while capturing password across text and JSON", "apifn.collectThenScrub",
      nestedIncomplete.flatMap((r) => [...bodyBoth(() => r.body, r.value, PLAIN), ...bodyBoth(() => r.json, r.value, JSON_CT)]),
      [ex("te\\st<b>stub")], {
        options: { complete: false, echoed: Array(nestedIncomplete.length * 4).fill(MARK) },
      }),
  ];
}

export const apifnApi80Cases: RedactionCase[] = [
  ...walkJsonCases(),
  ...authAndHeaderCases(),
  ...standaloneDerivedCases(),
];
