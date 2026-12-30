/**
 * The ApiFn redact-families suite, lines 1957 to 3196 (SEC-88, part 2 of 3). One case per source test block (or split
 * by entry/registry), built from each block's own tables, including the two source-code checks at lines 2197 and 2202.
 */
import { fake, type RedactionCase } from "../schema.js";
import {
  ACCESS, AUTH, FORM, GET, H, HOP, JSON_TYPE, MARK, SECRET,
  all, captured, collected, echoOf, encode, endsWith, location, post, product, replaceFirst, request, response, row, urlOf, val, word,
  type Exchange,
} from "./apifn-families.js";

const JSON_CT = "application/json";
const XML_CT = "application/xml";
const TEXT_CT = "text/plain";
const HOP15 = `${H}/a/b/c`;

// Round 15: one written-offset mask ledger per reference (lines 1957 to 2214; lines 2197 and 2202 are source checks in apifn.test.ts).
function round15(): RedactionCase[] {
  const [left, right] = [word("test", "left"), word("test", "right")];
  const triggers = ["/", "?", "#", "&", "=", ";", ":", "\\", "@", "/../", "/./", "/%2e%2E/", "%2F", "%2f%3A"];
  const urlPositions: Array<(x: string, s: string) => string> = [
    (x, s) => `${H}/a/${x}/b${s}`,
    (x, s) => `${H}/a;m=${x}/b${s}`,
    (x, s) => `${H}/a/next=https:/o.example.test/${x}${s}`,
    (x, s) => `${H}/a?q=${x}${s}`,
    (x, s) => `${H}/a#q=${x}${s}`,
    (x, s) => `mailto:note=${x}${s}`,
    (x, s) => `${H}/a?next=${encode(`https://o.example.test/p?q=${x}`)}${s}`,
    (x, s) => `${H}/a?next=${encode(`https://o.example.test/p?next=${encode(`https://p.example.test/q?q=${x}`)}`)}${s}`,
  ];
  const urlRows = triggers.flatMap((trigger) => {
    const value = `${left}${trigger}${right}`;
    return urlPositions.flatMap((make) => [value, encode(value)].flatMap((x) => ["?r=a%2fb", ""].map((s) => ({
      input: make(x, s), reg: value, hasSuffix: s !== "",
    }))));
  });
  const locRows = triggers.flatMap((trigger) => {
    const value = `${left}${trigger}${right}`;
    return [value, encode(value)].flatMap((x) => ["?r=a%2fb", ""].map((s) => ({
      input: location(`../${x}/b${s}`), reg: value, hasSuffix: s !== "",
    })));
  });
  const formRows = triggers.flatMap((trigger) => {
    const value = `${left}${trigger}${right}`;
    return [value, encode(value)].flatMap((x) => ["?r=a%2fb", ""].map((s) => ({
      input: `next=https://o.example.test/p?q=${x}${s}&mode=1`, reg: value, hasSuffix: s !== "",
    })));
  });

  const dots = ["/../", "/./", "/%2e%2E/", "/%2E/"];
  const dotRows = dots.flatMap((dot) => {
    const reg = `${left}${dot}${right}`.replace(/%2e/gi, ".");
    return ["?r=a%2fb", ""].map((s) => ({ dot, s, reg, keep: s ? "r=a%2fb" : "" }));
  });

  const [first, second] = [val("first"), val("second")];
  const spanPaths = ["next=custom:", "next=mailto:x"].flatMap((e) =>
    ["a=https:/", "a=https:", "a=%2F/", "a=//"].flatMap((l) =>
      [`u:${first}@one.example.test/token=${second}`, `u:${first}@one.example.test/p`, `one.example.test/cb?${ACCESS}=${first}`]
        .map((t) => `x;${e};${l}${t}`)));

  const P = val("r15", "password");
  const rewriteRows = ([["known", "KNOWN.example.test"], ["unknown", "other.example.test"]] as const).flatMap(([kind, host]) =>
    [";m=1", ""].flatMap((matrix) =>
      ["", ":00443"].flatMap((port) =>
        [`/cb%3f${ACCESS}%3d${P}%26r%3da%2fb`, "/cb"].flatMap((query) => [
          `../x;next=https:;mode=ok//${host}${port}${matrix}${query}`,
          `../next=custom:/x;n=mailto:a/y;other=%2F/u:${P}@${host}${port}${matrix}${query}`,
        ].map((ref) => ({
          ref,
          keeps: [...(matrix ? [";m=1"] : []), ...(port ? [":00443"] : []), ...(kind === "unknown" ? ["other.example.test"] : [])],
        }))))));

  const nest = (depth: number, path: string): string =>
    Array.from({ length: depth }).reduce<string>((text) => `next=https:/o.example.test/${encode(text)}`, path);
  const candidateUrl = (count: number, depth: number, n: number, value: string): string =>
    `${H}/${nest(depth, ["a", "b", "d"].map((s) => `${s}${`;x=${value}`.repeat(count)}`).join("/"))}/${"e".repeat(n)}`;
  const candParams = product([1, 16, 17], [0, 1, 2]);
  const candRef = `${H}/a${";x=c:".repeat(17)};a=https:/u:${P}@o.example.test/p`;

  const known = "test-known!";
  const overlapUnits: Array<[string, string]> = [
    ["none", "echo=test-other!"],
    ["partial", `echo=${known}&${ACCESS}=test-distinct-value`],
    ["full", `echo=${known}`],
  ];
  const overlapReg = [known, `${known}&${ACCESS}`];

  const V = "123456789";
  const countKeys = ["max_tokens", "count", "X-Credential-Count"];
  const countSpellings: Array<[string, unknown]> = [["string", V], ["padded", ` ${V} `], ["newline", `${V}\n`], ["plus", `+${V}`], ["number", Number(V)]];
  const countAll = countKeys.flatMap((key) => countSpellings.flatMap(([spelling, value]) => [true, false].map((registered) => ({
    key, spelling, value, registered, body: JSON.stringify({ [key]: value, other: 1 }),
    masked: registered || key === "X-Credential-Count" || (key === "max_tokens" && spelling === "plus"),
  }))));
  const countMasked = countAll.filter((r) => r.masked);
  const countKept = countAll.filter((r) => !r.masked);

  return [
    row(2007, "ledger-triggers-url", "round 15: a registered value holding any delimiter or transform trigger in URL positions", "apifn.redactUrl",
      urlRows.map((r) => r.input), [left, right], { options: { registers: urlRows.map((r) => [r.reg]), suffixCheck: { suffix: "r=a%2fb", present: urlRows.map((r) => r.hasSuffix) }, stable: "uncapped" } }),
    row(2007, "ledger-triggers-location", "round 15: a registered value holding any delimiter or transform trigger in relative Location", "apifn.redactHeaders",
      locRows.map((r) => r.input), [left, right], { options: { base: HOP15, registers: locRows.map((r) => [r.reg]), segments: true, suffixCheck: { suffix: "r=a%2fb", present: locRows.map((r) => r.hasSuffix) }, stable: "uncapped" } }),
    row(2007, "ledger-triggers-form", "round 15: a registered value holding any delimiter or transform trigger in form body", "apifn.redactBody",
      formRows.map((r) => r.input), [left, right], { options: { contentType: FORM, registers: formRows.map((r) => [r.reg]), suffixCheck: { suffix: "r=a%2fb", present: formRows.map((r) => r.hasSuffix) }, stable: "uncapped" } }),
    row(2030, "dot-segment-url", "round 15: a registered value survives dot-segment resolution (redactUrl)", "apifn.redactUrl",
      dotRows.map(({ dot, s }) => `${H}/${left}${dot}${right}${s}`), [left, right],
      { options: { registers: dotRows.map((r) => [r.reg]), keeps: dotRows.map((r) => r.keep) } }),
    row(2030, "dot-segment-location", "round 15: a registered value survives dot-segment resolution (Location)", "apifn.redactHeaders",
      dotRows.map(({ dot, s }) => location(`../${left}${dot}${right}${s}`)), [left, right],
      { options: { base: HOP15, registers: dotRows.map((r) => [r.reg]), keeps: dotRows.map((r) => r.keep) } }),
    row(2030, "dot-segment-form", "round 15: a registered value survives dot-segment resolution (form)", "apifn.redactBody",
      dotRows.map(({ dot, s }) => `next=https://o.example.test/${left}${dot}${right}${s}`), [left, right],
      { options: { contentType: FORM, registers: dotRows.map((r) => [r.reg]), keeps: dotRows.map((r) => r.keep) } }),
    row(2053, "spanning-candidates-url", "round 15: every spanning candidate is read whatever an earlier one changed (redactUrl)", "apifn.redactUrl",
      spanPaths.map((p) => `${H}/${p}`), [first, second]),
    row(2053, "spanning-candidates-location", "round 15: every spanning candidate is read whatever an earlier one changed (Location)", "apifn.redactHeaders",
      spanPaths.map((p) => location(`../${p}`)), [first, second], { options: { base: HOP15 } }),
    captured(2053, "spanning-candidates-captured", "round 15: every spanning candidate is captured", first,
      spanPaths.flatMap((p): Exchange[] => [
        request(`${H}/${p}`),
        { response: { url: HOP15, headers: {}, redirects: [{ status: 302, url: HOP15, location: `../${p}` }] } },
      ])),
    row(2073, "non-special-at-kept", "round 15: keeps a non-special scheme's path with an @ and no spanning candidate", "apifn.redactUrl",
      `${H}/a/custom:/users@example.test/profile`, [], { safe: [`${H}/a/custom:/users@example.test/profile`], options: { unchanged: true } }),
    row(2094, "nested-masks-in-place", "round 15: every nested reading's masks are written in place, so the target keeps its segments", "apifn.redactHeaders",
      rewriteRows.map((r) => location(r.ref)), [P, "KNOWN.example.test"],
      { register: ["known.example.test"], options: { base: HOP15, segments: true, absent: ["known.example.test", P], keeps: rewriteRows.map((r) => r.keeps) } }),
    row(2130, "candidate-parse-work-url", "round 15: path candidates are read once each (redactUrl)", "apifn.redactUrl",
      (n: number) => candParams.map(([c, d]) => candidateUrl(c, d, n, "c:")), [],
      { safe: [H], workPublic: true, work: [8_000, 32_000], workMode: "url-chars", workPlain: (n) => candParams.map(([c, d]) => candidateUrl(c, d, n, "q")) }),
    row(2130, "candidate-parse-work-location", "round 15: path candidates are read once each (relative Location)", "apifn.redactHeaders",
      (n: number) => candParams.map(([c, d]) => location(candidateUrl(c, d, n, "c:").replace(H, ".."))), [],
      { safe: [".."], options: { base: HOP15 }, workPublic: true, work: [8_000, 32_000], workMode: "url-chars", workPlain: (n) => candParams.map(([c, d]) => location(candidateUrl(c, d, n, "q").replace(H, ".."))) }),
    row(2130, "candidate-parse-work-collect", "round 15: path candidates are read once each (collectRequest)", "apifn.collectThenScrub",
      (n: number) => candParams.map(([c, d]) => request(candidateUrl(c, d, n, "c:"))), [],
      { safe: [H], work: [8_000, 32_000], times: "request", workMode: "url-chars", workPlain: (n) => candParams.map(([c, d]) => request(candidateUrl(c, d, n, "q"))) }),
    captured(2140, "candidate-masks-captured", "round 15: keeps the candidates' masks and captures (round 14 cases)", P, [request(candRef)]),
    row(2140, "candidate-masks-url", "round 15: keeps the candidates' masks (public redactUrl)", "apifn.redactUrl",
      [candRef], [P], { options: { absent: [P] } }),
    row(2162, "overlap-work-query", "round 15: known values and structural masks merge linearly (query)", "apifn.redactUrl",
      (n: number) => overlapUnits.map(([, u]) => `${H}/cb?${Array(n).fill(u).join("&")}`), [known],
      { register: overlapReg, workPublic: true, work: [2_000, 16_000] }),
    row(2162, "overlap-work-location", "round 15: known values and structural masks merge linearly (relative Location)", "apifn.redactHeaders",
      (n: number) => overlapUnits.map(([, u]) => location(`../cb?${Array(n).fill(u).join("&")}`)), [known],
      { register: overlapReg, options: { base: HOP15 }, workPublic: true, work: [2_000, 16_000] }),
    row(2162, "overlap-work-path", "round 15: known values and structural masks merge linearly (path)", "apifn.redactUrl",
      (n: number) => overlapUnits.map(([, u]) => `${H}/${Array(n).fill(u).join("&").replace(/&/g, "/")}`), [known],
      { register: overlapReg, workPublic: true, work: [2_000, 16_000] }),
    row(2176, "count-spellings-masked", "round 15: a count's every spelling is compared with the registry (masked)", "apifn.redactBody",
      countMasked.map((r) => r.body), [V],
      { options: { contentType: JSON_CT, redactHeaders: ["X-Credential-Count"], registers: countMasked.map((r) => (r.registered ? [V] : [])), parses: true, keeps: all(countMasked, '"other": 1') } }),
    row(2176, "count-spellings-kept", "round 15: a count's every spelling is compared with the registry (kept)", "apifn.redactBody",
      countKept.map((r) => r.body), [],
      { safe: [V], options: { contentType: JSON_CT, redactHeaders: ["X-Credential-Count"], registers: countKept.map(() => []), parses: true, expected: countKept.map((r) => JSON.stringify({ [r.key]: r.value, other: 1 }, null, 2)) } }),
    row(2197, "no-compensator-left", "round 15: source has no compensator left", "apifn.sourceCheck",
      { file: "apifn/core/src/redact.ts", check: "no-compensator" }, [], { safe: ["apifn/core/src/redact.ts"] }),
    row(2202, "no-reader-scrub", "round 15: never scrubs in a reader below the entry wrappers, and never re-reads a path's own output", "apifn.sourceCheck",
      { file: "apifn/core/src/redact.ts", check: "no-reader-scrub" }, [], { safe: ["apifn/core/src/redact.ts"] }),
  ];
}

// Rounds 16 and 17: ledger cells (lines 2215 to 2467).
function rounds16And17(): RedactionCase[] {
  const P = val("r16", "private");
  const encodedSlashRefs = ["demo:", "https:", "custom:"].flatMap((lead) =>
    ["%2F", "%2f%2f", "%2F/", "/", "%5C"].flatMap((slashes) => {
      const value = `${lead}${slashes}/u:${P}@other.example.test/p`;
      return [`../x;other=${value}`, `../x/other=${value}`, `../x;next=custom:;other=${value}`];
    }));

  const user = word("test", "user", "name");
  const overlapVals: Array<[string, string]> = [["password", P], ["user", user], ["user:password", `${user}:${P}`], ["crossing", `${P}@other`]];
  const overlapRows = overlapVals.flatMap(([label, reg]) =>
    (["absolute", "scheme-relative", "nested"] as const).flatMap((form) =>
      ["", ":00443", ":8443"].map((port) => {
        const core = `//${user}:${P}@other.example.test${port}/cb`;
        const ref = form === "absolute" ? `https:${core}?x=1` : form === "scheme-relative" ? `${core}?x=1` : `../x/next=https:${core}?x=1`;
        const match = form === "nested" ? ""
          : label === "crossing" ? `^(?:https:)?//\\[REDACTED\\](?::00443|:8443)?/cb\\?x=1$`
            : `^(?:https:)?//other\\.example\\.test${port === ":8443" ? ":8443" : "(?::00443)?"}/cb\\?x=1$`;
        return { ref, reg, form, match };
      })));
  const overlapDirect = overlapRows.filter((r) => r.form !== "nested");
  const overlapNested = overlapRows.filter((r) => r.form === "nested");

  const fileName = word("readme", "text");
  const fileFail = `file://${fileName}@example.test/data`;
  const fileKeep = [3, 4].map((n) => `file:${"/".repeat(n)}${fileName}@example.test/data`);

  const budgetShapes: Array<(n: number) => string> = [
    (n) => `${H}/a${Array.from({ length: n }, (_, k) => `;x=c${k}:`).join("")}${"/".repeat(n)}h.example.test/p`,
    (n) => `${H}/a${Array.from({ length: n }, (_, k) => `;x=c${k}:`).join("")}//${"h".repeat(4 * n)}.example.test/p`,
    (n) => `${H}${Array.from({ length: n }, (_, k) => `/next=c${k}:`).join("")}${"/".repeat(n)}h/p`,
  ];
  const overBound = `${H}/a${Array.from({ length: 80 }, (_, k) => `;x=c${k}:`).join("")}//u:${P}@o.example.test/p`;

  const V16 = val("r16", "hidden");
  const left16 = word("test", "left");
  const right16 = word("test", "right");
  const spellings16: Array<[string, string]> = [
    [V16, V16.replace(/-/g, "%2D")],
    [V16, replaceFirst(V16, "-", "%2d").replace(/-/g, "%2D")],
    [`${left16}/${right16}`, `${left16}%2F${right16}`],
    [`${left16}/../${right16}`, `${left16}/%2e%2E/${right16}`],
  ];
  const refs16 = ["https://h.example.test/a/", "//h.example.test/a/", "/a/"].flatMap((lead) =>
    spellings16.flatMap(([reg, written]) => ["", "/x", "?r=1"].map((s) => ({
      ref: `${lead}${written}${s}`, reg, keep: s ? s.replace("?", "") : "",
    }))));
  const proseGuard = "see https://h.example.test/a/b and /cb/x or ../up then https: alone";

  const H17 = val("r17", "hidden");
  const D17 = ["test-left", "..", "test-right"].join("/");
  const S17 = ["test-left", "test-right"].join("/");
  const spellings17: Array<[string, string]> = [
    [H17, H17.replace(/-/g, "%2D")],
    [H17, replaceFirst(replaceFirst(H17, "-", "%2d"), "-", "%2D")],
    [S17, replaceFirst(S17, "/", "%2F")],
    [D17, replaceFirst(D17, "..", "%2e%2E")],
  ];
  const refs17 = ["../", "./", "/", "//h.example.test/", "https://h.example.test/"].flatMap((lead) =>
    spellings17.flatMap(([reg, written]) => ([["", ""], ["/sfx-keep", "sfx-keep"], ["?r=keep1", "keep1"]] as const).map(([s, keep]) => ({
      ref: `${lead}${written}${s}`, reg, keep,
    }))));

  const sibling17 = val("r17", "sibling");
  const candValues17: Array<[(k: number) => string, string]> = [
    [() => "https%3A", "/b/c"], [((k) => `demo${k}%3A`), "/b/c"], [() => "c:", "/b/c"], [() => "", "//o.example.test/b"],
  ];
  const candShapes17 = [ACCESS, "token", "x"].flatMap((name) => candValues17.map(([valFn, tail]) =>
    (n: number) => `${H}/a${Array.from({ length: n }, (_, k) => `;${name}=${valFn(k)}`).join("")};${SECRET}=${sibling17}${tail}`));

  const qVal = val("r17", "query");
  const hostSpellings = ["hidden", "%68idden", "%2568idden", "%25EF%25BD%2588idden", "HIDDEN", "%48IDDEN"];
  const hostRows17 = hostSpellings.flatMap((host) => [";mode=keep", ":00443;mode=keep", ""].map((s) => ({
    tail: `https://${host}.example.test${s}/p%3ftoken%3d${qVal}?r=a%2fb`,
    keeps: [...(s.includes(";mode=keep") ? [";mode=keep"] : []), ...(s.includes(":00443") ? [":00443"] : [])],
  })));

  return [
    row(2241, "encoded-slashes-location", "round 16: a scheme then any written or encoded slashes starts a spanning URL (Location)", "apifn.redactHeaders",
      encodedSlashRefs.map(location), [P], { options: { base: HOP, segments: true } }),
    captured(2241, "encoded-slashes-captured", "round 16: a scheme then any written or encoded slashes is captured", P,
      encodedSlashRefs.map((ref) => ({ response: { url: HOP, headers: { location: ref } } }))),
    row(2256, "userinfo-overlap-direct", "round 16: userinfo removal wins over a marker it overlaps (absolute and scheme-relative)", "apifn.redactHeaders",
      overlapDirect.map((r) => location(r.ref)), [P, user],
      { options: { base: HOP, registers: overlapDirect.map((r) => [r.reg]), shown: all(overlapDirect, "location"), matches: overlapDirect.map((r) => r.match) } }),
    row(2256, "userinfo-overlap-nested", "round 16: userinfo removal wins over a marker it overlaps (relative nested URL)", "apifn.redactHeaders",
      overlapNested.map((r) => location(r.ref)), [P, user],
      { options: { base: HOP, registers: overlapNested.map((r) => [r.reg]), segments: true } }),
    row(2273, "file-two-slashes-fail-closed", "round 16: file: with 2 slashes and @ fails closed", "apifn.redactUrl", fileFail, [fileName]),
    row(2273, "file-two-slashes-location", "round 16: file: with 2 slashes and @ fails closed in Location", "apifn.redactHeaders", location(fileFail), [fileName], { options: { base: HOP } }),
    row(2273, "file-two-slashes-capture", "round 16: file: with 2 slashes and @ fails closed in capture", "apifn.collectThenScrub",
      { response: { url: HOP, headers: { location: fileFail } } }, [fileName], { options: { complete: false } }),
    row(2273, "file-path-slashes-kept", "round 16: file: with 3 or 4 slashes keeps @ in path", "apifn.redactUrl", fileKeep, [],
      { safe: [fileName], options: { unchanged: true } }),
    row(2273, "file-path-slashes-location", "round 16: file: with 3 or 4 slashes keeps @ in Location", "apifn.redactHeaders", fileKeep.map(location), [],
      { safe: [fileName], options: { base: HOP, expected: fileKeep.map((ref) => JSON.stringify(location(ref))) } }),
    row(2273, "file-path-slashes-capture", "round 16: file: with 3 or 4 slashes captures nothing", "apifn.collectThenScrub",
      fileKeep.map((ref): Exchange => ({ response: { url: HOP, headers: { location: ref } }, echo: `${fileName} here` })), [],
      { safe: [`${fileName} here`], options: { complete: true, echoed: all(fileKeep, `${fileName} here`) } }),
    row(2313, "candidate-budget-work", "round 16: read and budget are decided before per-candidate view work", "apifn.redactUrl",
      (n: number) => budgetShapes.map((shape) => shape(n)), [], { safe: [H], workPublic: true, work: [4_000, 32_000], workMinBaseMs: 1 }),
    row(2320, "candidate-over-bound", "round 16: fails closed past the bound without capturing as complete", "apifn.collectThenScrub",
      request(overBound), [P], { options: { complete: false } }),
    row(2320, "candidate-over-bound-url", "round 16: fails closed past the bound (public redactUrl)", "apifn.redactUrl",
      [overBound], [P], { options: { absent: [P] } }),
    row(2339, "url-token-text", "round 16: URL token in text gets redactUrl ledger reading", "apifn.redactText",
      refs16.map((r) => `see ${r.ref} done`), ["hidden", "left", "right"],
      { options: { registers: refs16.map((r) => [r.reg]), absent: ["hidden", "left", "right"], decoded: true, keeps: refs16.map((r) => r.keep) } }),
    row(2339, "url-token-json", "round 16: URL token in JSON string leaf gets redactUrl ledger reading", "apifn.redactBody",
      refs16.map((r) => JSON.stringify({ next: r.ref })), ["hidden", "left", "right"],
      { options: { contentType: JSON_CT, registers: refs16.map((r) => [r.reg]), absent: ["hidden", "left", "right"], decoded: true, keeps: refs16.map((r) => r.keep) } }),
    row(2339, "url-token-form", "round 16: URL token in form value gets redactUrl ledger reading", "apifn.redactBody",
      refs16.map((r) => `next=${encode(r.ref)}&x=1`), ["hidden", "left", "right"],
      { options: { contentType: FORM, registers: refs16.map((r) => [r.reg]), absent: ["hidden", "left", "right"], decoded: true, decodedKeeps: true, keeps: refs16.map((r) => r.keep) } }),
    row(2339, "url-token-direct", "round 16: URL token in redactUrl with base", "apifn.redactUrl",
      refs16.map((r) => r.ref), ["hidden", "left", "right"],
      { options: { base: "https://e.test/", registers: refs16.map((r) => [r.reg]), absent: ["hidden", "left", "right"], decoded: true } }),
    row(2355, "prose-guard-text", "round 16: plain URL or path in text with nothing known stays as written", "apifn.redactText",
      proseGuard, [], { register: [V16], safe: [proseGuard], options: { unchanged: true } }),
    row(2355, "prose-guard-collect", "round 16: prose never reads as unread during collection", "apifn.collectThenScrub",
      { response: { headers: { "content-type": TEXT_CT }, body: proseGuard } }, [], { safe: [proseGuard], options: { complete: true } }),
    row(2402, "dot-relative-text", "round 17: every carrier reads a dot-relative reference (text)", "apifn.redactText",
      refs17.map((r) => `see ${r.ref} done`), ["hidden", "left", "right"],
      { options: { registers: refs17.map((r) => [r.reg]), absent: ["hidden", "left", "right"], decoded: true, keeps: refs17.map((r) => r.keep) } }),
    row(2402, "dot-relative-json", "round 17: every carrier reads a dot-relative reference (JSON leaf)", "apifn.redactBody",
      refs17.map((r) => JSON.stringify({ next: r.ref })), ["hidden", "left", "right"],
      { options: { contentType: JSON_CT, registers: refs17.map((r) => [r.reg]), absent: ["hidden", "left", "right"], decoded: true, keeps: refs17.map((r) => r.keep) } }),
    row(2402, "dot-relative-form", "round 17: every carrier reads a dot-relative reference (encoded and raw form)", "apifn.redactBody",
      refs17.flatMap((r) => [`next=${encode(r.ref)}&x=1`, `next=${r.ref}&x=1`]), ["hidden", "left", "right"],
      { options: { contentType: FORM, registers: refs17.flatMap((r) => [[r.reg], [r.reg]]), absent: ["hidden", "left", "right"], decoded: true, decodedKeeps: true, keeps: refs17.flatMap((r) => [r.keep, r.keep]) } }),
    row(2402, "dot-relative-url", "round 17: every carrier reads a dot-relative reference (matrix, keyed, redactUrl)", "apifn.redactUrl",
      refs17.flatMap((r) => [`https://e.test/p;next=${encode(r.ref)};m=1/z`, `https://e.test/p/next=${encode(r.ref)}`, r.ref]), ["hidden", "left", "right"],
      { options: { base: "https://e.test/a/b/c", registers: refs17.flatMap((r) => [[r.reg], [r.reg], [r.reg]]), absent: ["hidden", "left", "right"], decoded: true, decodedKeeps: true, keeps: refs17.flatMap((r) => [r.keep, r.keep, r.keep]) } }),
    row(2424, "candidate-kinds-work", "round 17: work is linear for every candidate kind, credential-named or not", "apifn.redactUrl",
      (n: number) => candShapes17.map((shape) => shape(n)), [sibling17], { workPublic: true, work: [4_000, 32_000], workMinBaseMs: 1 }),
    captured(2430, "candidate-kinds-sibling", "round 17: the readable sibling after the run is masked and captured", sibling17,
      candShapes17.map((shape) => request(shape(200)))),
    row(2430, "candidate-kinds-sibling-url", "round 17: the readable sibling after the run is masked (public redactUrl, 200 candidates)", "apifn.redactUrl",
      candShapes17.map((shape) => shape(200)), [sibling17], { options: { absent: [sibling17] } }),
    row(2455, "known-host-bounds-location", "round 17: a known host's mask ends where the recognized host ends (Location)", "apifn.redactHeaders",
      hostRows17.map((r) => location(`../x;next=${r.tail}`)), ["idden", qVal],
      { register: ["hidden.example.test"], options: { base: "https://e.test/a/b/c", segments: "masked", stable: true, absent: ["idden", qVal], decoded: true, keeps: hostRows17.map((r) => r.keeps) } }),
    row(2455, "known-host-bounds-url", "round 17: a known host's mask ends where the recognized host ends (redactUrl)", "apifn.redactUrl",
      hostRows17.map((r) => `https://e.test/a/x;next=${r.tail}`), ["idden", qVal],
      { register: ["hidden.example.test"], options: { base: "https://e.test/a/b/c", segments: "masked", stable: true, absent: ["idden", qVal], decoded: true, keeps: hostRows17.map((r) => r.keeps) } }),
  ];
}

// Rounds 18 to 20: start tags, percent-decoded carriers, re-entrancy, registry levels, JSON snapshots, host folding (lines 2469 to 2777).
function rounds18To20(): RedactionCase[] {
  const attrV = val("r18", "attr");
  const credEls = new Set(["password", "secret", "token"]);
  const tagRows = ["password", "secret", "token", "user", "data"].flatMap((el) =>
    [SECRET, "api_key", "password", ACCESS, "token", "safe"].flatMap((name) =>
      ["only", "after", "before"].flatMap((pos) =>
        ['"', "'"].flatMap((q) =>
          ["x", "empty", "self"].map((content) => {
            const safeAttr = `note=${q}keep1${q}`;
            const before = pos === "after" ? ` ${safeAttr}` : "";
            const tag = `<${el}${before} ${name}=${q}${attrV}${q}${pos === "before" ? ` ${safeAttr}` : ""}`;
            const input = `${content === "self" ? `${tag}/>` : `${tag}>${content === "x" ? "x" : ""}</${el}>`} tail`;
            // API-71 masks all attributes of empty credential elements.
            const maskAttributes = credEls.has(el) && content !== "x";
            let expected = input;
            if (maskAttributes) expected = input.replace(attrV, MARK).replace("keep1", MARK);
            else if (credEls.has(el)) expected = input.replace(">x<", `>${MARK}<`);
            const prefix = `<${el}${maskAttributes ? before.replace("keep1", MARK) : before} ${name}=`;
            return { input, safe: name === "safe", expected, prefix };
          })))));
  const tagCred = tagRows.filter((r) => !r.safe);
  const tagSafe = tagRows.filter((r) => r.safe);
  const tagStarts = tagCred.map(({ prefix }) => `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);

  const vals18 = [val("r18", "hidden"), ["test", "value+key=="].join("/"), ["test", "value_key~1"].join(".")];
  const hex = (c: string): string => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
  const spellers18: Array<(v: string) => string> = [
    (v) => encode(v),
    (v) => encode(v).replace(/%[0-9A-F]{2}/g, (e) => e.toLowerCase()),
    (v) => [...v].map(hex).join(""),
    (v) => [...v].map((c, k) => (k % 2 ? hex(c).toLowerCase() : hex(c))).join(""),
    (v) => encode(v).replace(/[-._~]/g, hex),
  ];
  const shapes18: Array<(s: string) => string> = [(v) => v, (v) => `a/b/${v}`, (v) => `a/${v}?r=1`, (v) => `./${v}`, (v) => `../${v}`, (v) => `/${v}`, (v) => `${H}/${v}`];
  const rows18 = vals18.flatMap((v) => spellers18.flatMap((spell) => shapes18.flatMap((shape) => [false, true].map((sfx) => ({
    reg: v, ref: shape(spell(v)), sfx, keepProse: sfx && !v.includes("key=") ? "keep1" : "", keepStruct: sfx ? "keep1" : "",
  })))));

  const [outerV, innerV] = [val("r18", "outer"), val("r18", "inner")];
  const big70k = "k".repeat(70_000);
  const reentrantRows = (["collectRequest", "collectResponse"] as const).flatMap((outer) =>
    (["non-object headers", "non-string header value", "oversized value", "non-array redirects"] as const).flatMap((source) =>
      (["url getter", "headers forEach", "body getter", "redirect entry getter"] as const).flatMap((reentry) =>
        (["collectRequest complete", "collectResponse complete", "inner incomplete"] as const).map((inner) => [outer, source, reentry, inner] as const))),
  ).filter(([outer, source, reentry]) =>
    (outer === "collectResponse" || (source !== "non-array redirects" && reentry !== "redirect entry getter")) &&
    !(source === "non-object headers" && reentry === "headers forEach") && !(source === "non-array redirects" && reentry === "redirect entry getter"));

  const buildReentrant = (): Exchange[] => reentrantRows.map(([outer, source, reentry, inner], idx) => {
    let innerThrew = false;
    return {
      url: `${H}/reentrant/${idx}`,
      echo: `echo ${outerV} ${innerV}`,
      prepare: (registry) => {
        innerThrew = false;
        const enter = (): void => {
          const url = `${H}/cb?${ACCESS}=${innerV}`;
          if (inner === "collectRequest complete") registry.collectRequest({ url });
          else if (inner === "collectResponse complete") registry.collectResponse({ headers: { "x-api-key": innerV } });
          else { try { registry.collectRequest({ url, headers: 42 }); } catch { innerThrew = true; } }
        };
        const entries: Array<[string, unknown]> = source === "non-string header value" ? [["a", 123]] : source === "oversized value" ? [["x-api-key", big70k]] : [];
        const headers = source === "non-object headers" ? 42
          : reentry === "headers forEach" ? new (class { get(): undefined { return undefined; } append(): void {} forEach(cb: (v: unknown, k: string) => void): void { enter(); for (const [k, v] of entries) cb(v, k); } })()
            : Object.fromEntries(entries);
        const url = `${H}/cb?${ACCESS}=${outerV}`;
        const target: Record<string, unknown> = { headers, url, body: "x=1" };
        if (outer === "collectResponse") target.redirects = source === "non-array redirects" ? "x" : [];
        if (reentry === "url getter") Object.defineProperty(target, "url", { enumerable: true, get: () => (enter(), url) });
        if (reentry === "body getter") Object.defineProperty(target, "body", { enumerable: true, get: () => (enter(), "x=1") });
        if (reentry === "redirect entry getter") target.redirects = [{ get url() { return (enter(), url); }, location: "/next" }];
        return outer === "collectRequest" ? { url: undefined, request: target } : { url: undefined, response: target };
      },
      verify: () => innerThrew === (inner === "inner incomplete"),
    };
  });

  const levelShapes = (k: number): number[][] => {
    const n = (k * (k + 1)) / 2;
    const root = Math.floor(Math.sqrt(n));
    return [
      Array.from({ length: n }, () => 1),
      Array.from({ length: k }, (_, i) => k - i),
      Array.from({ length: k }, (_, i) => i + 1),
      Array.from({ length: 2 * Math.floor(n / (k + 1)) }, (_, i) => (i % 2 === 0 ? k : 1)),
      [n],
      Array.from({ length: root }, (_, i) => Math.max(1, root - i)),
      Array.from({ length: root }, () => root),
    ];
  };
  const levelVal = (i: number) => fake("test-", "level-", String(i).padStart(6, "0"));
  const batchValues = (batches: number[]) => {
    let next = 0;
    return batches.map((size) => Array.from({ length: size }, () => levelVal(next++)));
  };
  const levelSeq = (batches: number[]) => {
    const grouped = batchValues(batches);
    const next = batches.reduce((count, size) => count + size, 0);
    const text = [0, 1, Math.floor(next / 2), next - 2, next - 1].map((i) => `echo ${levelVal(i)} and ${encode(levelVal(i))};`).join(" ") + " safe tail";
    return { batches: grouped, interleave: "a short report line", texts: [text] };
  };
  const levelRows = [50, 200].flatMap((k) => levelShapes(k).map(levelSeq));
  const decBatches = levelShapes(200)[1];
  const oneBatches = levelShapes(200)[0];
  const benchText = "some ordinary text that is long enough to scan ".repeat(100);
  const benchSequence = (batches: number[]) => () => ({ batches: batchValues(batches), interleave: "a short report line", texts: [benchText] });

  const slotV = val("r19", "slot", "getter");
  const buildPairSlot = (): Exchange => {
    let reads = 0;
    const pair: unknown[] = [undefined, slotV];
    Object.defineProperty(pair, 0, { enumerable: true, get: () => ((reads += 1) <= 1 ? ACCESS : "display") });
    return { response: { headers: JSON_TYPE, body: { list: [pair] } }, echo: echoOf(slotV) };
  };

  type SnapShape = "tuple" | "name/value" | "header alias";
  type Pert = "plain" | "getter" | "reversed" | "missing" | "extra" | "throws";
  const snapPerts: Record<SnapShape, Pert[]> = {
    tuple: ["plain", "getter", "reversed", "missing", "extra", "throws"],
    "name/value": ["plain", "getter", "throws"],
    "header alias": ["plain", "getter", "throws"],
  };
  const buildSnap = (shape: SnapShape, pert: Pert, v: string): object => {
    const slot = (target: object, key: string | number) => {
      let reads = 0;
      if (pert === "getter") Object.defineProperty(target, key, { enumerable: true, get: () => ((reads += 1) <= 1 ? v : "safe text") });
      else if (pert === "throws") Object.defineProperty(target, key, { enumerable: true, get: () => { throw new Error("unreadable"); } });
      else Object.defineProperty(target, key, { enumerable: true, writable: true, value: v });
    };
    if (shape !== "tuple") {
      const rec: Record<string, unknown> = shape === "name/value" ? { name: ACCESS } : { name: "display", header: ACCESS };
      slot(rec, "value");
      return rec;
    }
    const pair: unknown[] = [ACCESS, undefined];
    slot(pair, 1);
    const yields: Partial<Record<Pert, Array<[number, unknown]>>> = {
      reversed: [[1, v], [0, ACCESS]], missing: [[0, ACCESS]], extra: [[0, ACCESS], [1, v], [2, "extra"]],
    };
    if (yields[pert]) Object.defineProperty(pair, "entries", { value: function* () { yield* yields[pert]!; } });
    return pair;
  };
  const snapV = val("r20", "snapshot");
  const snapCombos = (Object.keys(snapPerts) as SnapShape[]).flatMap((shape) =>
    snapPerts[shape].flatMap((pert) => (["response", "request", "list"] as const).map((carrier) => ({ shape, pert, carrier }))));
  const snapNormal = snapCombos.filter((c) => c.pert !== "throws");
  const snapThrows = snapCombos.filter((c) => c.pert === "throws");
  const makeSnapExchanges = (list: typeof snapCombos, withEcho: boolean): Exchange[] => list.map(({ shape, pert, carrier }) => {
    const body = carrier === "list"
      ? { list: [buildSnap(shape, pert, snapV)], note: "safe sibling" }
      : { item: buildSnap(shape, pert, snapV), note: "safe sibling" };
    const build = () => ({ item: buildSnap(shape, pert, snapV), note: "safe sibling" });
    const side = carrier === "request" ? "request" : "response";
    return {
      ...(carrier === "request" ? { request: { url: `${H}/t`, headers: JSON_TYPE, body } } : { response: { headers: JSON_TYPE, body } }),
      ...(withEcho ? { jsonBodyReplay: { side, build }, echo: echoOf(snapV) } : {}),
    };
  });

  const hostText = "1.2345678E-10";
  const hostNum = 1.2345678e-10;
  const hostBatches: Array<Array<Array<string | number>>> = [
    [[hostText, val("host", "other")], [hostNum]],
    [[hostText, hostNum]],
    [[hostText], [hostNum]],
  ];

  return [
    row(2490, "xml-start-tag-cred-text", "round 18: a key in any start tag is read (redactText)", "apifn.redactText",
      tagCred.map((r) => r.input), [attrV], { options: { stable: true, matches: tagStarts, absent: [">x<"] } }),
    row(2490, "xml-start-tag-cred-xml", "round 18: a key in any start tag is read (xml body)", "apifn.redactBody",
      tagCred.map((r) => r.input), [attrV], { options: { contentType: XML_CT, stable: true, matches: tagStarts, absent: [">x<"] } }),
    row(2490, "xml-start-tag-cred-plain", "round 18: a key in any start tag is read (text body)", "apifn.redactBody",
      tagCred.map((r) => r.input), [attrV], { options: { contentType: TEXT_CT, stable: true, matches: tagStarts, absent: [">x<"] } }),
    row(2490, "xml-start-tag-safe", "round 18: preserves tag boundaries and masks attributes on empty credential elements (redactText)", "apifn.redactText",
      tagSafe.map((r) => r.input), [], { safe: [attrV], options: { stable: true, expected: tagSafe.map((r) => r.expected) } }),
    row(2490, "xml-start-tag-safe-xml", "round 18: preserves tag boundaries and masks attributes on empty credential elements (xml body)", "apifn.redactBody",
      tagSafe.map((r) => r.input), [], { safe: [attrV], options: { contentType: XML_CT, stable: true, expected: tagSafe.map((r) => r.expected) } }),
    row(2490, "xml-start-tag-safe-plain", "round 18: preserves tag boundaries and masks attributes on empty credential elements (text body)", "apifn.redactBody",
      tagSafe.map((r) => r.input), [], { safe: [attrV], options: { contentType: TEXT_CT, stable: true, expected: tagSafe.map((r) => r.expected) } }),
    row(2551, "decoded-carrier-text", "round 18: every carrier is matched on its percent-decoded view (text)", "apifn.redactText",
      rows18.map((r) => `see ${r.ref}${r.sfx ? "/keep1" : ""} done`), ["hidden", "value"],
      { options: { registers: rows18.map((r) => [r.reg]), absent: ["hidden", "value"], decoded: true, decodedKeeps: true, keeps: rows18.map((r) => r.keepProse), stable: true } }),
    row(2551, "decoded-carrier-json", "round 18: every carrier is matched on its percent-decoded view (JSON leaf)", "apifn.redactBody",
      rows18.map((r) => JSON.stringify({ next: `${r.ref}${r.sfx ? "/keep1" : ""}` })), ["hidden", "value"],
      { options: { contentType: JSON_CT, registers: rows18.map((r) => [r.reg]), absent: ["hidden", "value"], decoded: true, decodedKeeps: true, keeps: rows18.map((r) => r.keepProse), stable: true } }),
    row(2551, "decoded-carrier-header", "round 18: every carrier is matched on its percent-decoded view (header)", "apifn.redactHeaders",
      rows18.map((r) => ({ "x-echo": `${r.ref}${r.sfx ? "/keep1" : ""}` })), ["hidden", "value"],
      { options: { registers: rows18.map((r) => [r.reg]), absent: ["hidden", "value"], decoded: true, decodedKeeps: true, keeps: rows18.map((r) => r.keepProse), stable: true } }),
    row(2551, "decoded-carrier-form", "round 18: every carrier is matched on its percent-decoded view (form)", "apifn.redactBody",
      rows18.flatMap((r) => [`next=${encode(r.ref)}${r.sfx ? "&k=keep1" : ""}`, `next=${r.ref}${r.sfx ? "&k=keep1" : ""}`]), ["hidden", "value"],
      { options: { contentType: FORM, registers: rows18.flatMap((r) => [[r.reg], [r.reg]]), absent: ["hidden", "value"], decoded: true, decodedKeeps: true, keeps: rows18.flatMap((r) => [r.keepStruct, r.keepStruct]), stable: true } }),
    row(2551, "decoded-carrier-url", "round 18: every carrier is matched on its percent-decoded view (query, matrix, keyed)", "apifn.redactUrl",
      rows18.flatMap((r) => [
        `https://e.example.test/a?next=${encode(r.ref)}${r.sfx ? "&k=keep1" : ""}`,
        `https://e.example.test/a;next=${encode(r.ref)}${r.sfx ? ";k=keep1" : ""}/z`,
        `https://e.example.test/a/next=${encode(r.ref)}${r.sfx ? "/keep1" : ""}`,
      ]), ["hidden", "value"],
      { options: { registers: rows18.flatMap((r) => [[r.reg], [r.reg], [r.reg]]), absent: ["hidden", "value"], decoded: true, decodedKeeps: true, keeps: rows18.flatMap((r) => [r.keepStruct, r.keepStruct, r.keepStruct]), stable: true } }),
    row(2551, "decoded-carrier-location", "round 18: every carrier is matched on its percent-decoded view (Location)", "apifn.redactHeaders",
      rows18.map((r) => location(`${r.ref}${r.sfx ? "/keep1" : ""}`)), ["hidden", "value"],
      { options: { base: "https://e.example.test/a/b/c", registers: rows18.map((r) => [r.reg]), shown: all(rows18, "location"), sameCount: "/", absent: ["hidden", "value"], decoded: true, decodedKeeps: true, keeps: rows18.map((r) => r.keepStruct), stable: true } }),
    row(2568, "decoded-view-linear", "round 18: decoded-view matching is linear", "apifn.registry",
      (n: number) => ({ add: [vals18[0], "test value two"], texts: ["a%2Db+c%41 ".repeat(n)] }), [],
      { safe: ["a%2Db+c%41 "], work: [20_000, 160_000] }),
    row(2591, "reentrant-provenance", "round 18: completeness is per collection across re-entry", "apifn.collectThenScrub",
      { build: buildReentrant }, [outerV, innerV],
      { options: { complete: false, echoed: all(reentrantRows, `echo ${MARK} ${MARK}`), verified: true } }),
    row(2653, "registry-levels-logarithmic", "round 19: registry level count stays logarithmic for any batch sizes", "apifn.registry",
      levelRows, ["test-level-"], { safe: ["safe tail"], options: { levels: true, keeps: all(levelRows, "safe tail") } }),
    row(2665, "registry-decreasing-ratio", "round 19: scrubs after decreasing batches within 4x of one-value-per-scrub", "apifn.registry",
      benchSequence(decBatches), [],
      { safe: ["ordinary text"], work: [200, 200], workMode: "batch-ratio", workReference: benchSequence(oneBatches) }),
    row(2685, "pair-slot-single-read", "round 19: a pair is classified and named from one read of its slots", "apifn.collectThenScrub",
      { build: buildPairSlot }, [slotV], { options: { complete: false, echoed: [`echo ${MARK}`] } }),
    row(2750, "json-container-snapshot", "round 20: one snapshot per JSON container (capture and emission)", "apifn.collectThenScrub",
      { build: () => makeSnapExchanges(snapNormal, true) }, [snapV],
      { safe: ["safe sibling"], options: { eitherCompleteOrEchoed: true, absent: [snapV], shown: all(snapNormal, "emitted.note"), expected: all(snapNormal, "safe sibling") } }),
    row(2750, "json-container-snapshot-throws", "round 20: one snapshot per JSON container (throwing getter)", "apifn.collectThenScrub",
      { build: () => makeSnapExchanges(snapThrows, false) }, [],
      { safe: ["safe sibling"], options: { complete: false } }),
    row(2770, "host-spellings-fold", "round 20: a number's lowercase spelling keeps an unbounded text spelling's host mask", "apifn.redactUrl",
      Array(3).fill("https://ab1.2345678e-10cd.example.test/path"), ["2345678"],
      { safe: ["/path"], options: { registerBatches: hostBatches, keeps: Array(3).fill("/path") } }),
  ];
}

// API-71 coverage groups and round 23 path candidate work (lines 2779 to 3196).
function api71AndRound23(): RedactionCase[] {
  const infos = [
    { name: "user:pass", parts: ["test-user", "test-base-pass"], info: ["test-user", "test-base-pass"].join(":") },
    { name: "user only", parts: ["test-user"], info: "test-user" },
    { name: "empty user", parts: ["test-base-pass"], info: `:${"test-base-pass"}` },
    { name: "percent-encoded", parts: ["test-user%40x", "test%3Abase", "test-user@x", "test:base"], info: ["test-user%40x", "test%3Abase"].join(":") },
  ] as const;
  const echoed71 = val("api71", "echoed");
  const refs71 = [
    { name: "path-relative", ref: `c?${ACCESS}=x1&ok=1`, relative: true, safe: "ok=1" },
    { name: "dot-relative", ref: `../cb?${ACCESS}=x1&ok=1`, relative: true, safe: "ok=1" },
    { name: "query-only", ref: `?${SECRET}=x1&ok=1`, relative: true, safe: "ok=1" },
    { name: "fragment-only", ref: `#${ACCESS}=x1`, relative: true },
    { name: "registered value in path", ref: `c/${echoed71}/d?ok=1`, relative: true, safe: "ok=1", reg: echoed71 },
    { name: "absolute same-origin", ref: `${H}/x?${ACCESS}=x1&ok=1`, relative: false, safe: "ok=1" },
    { name: "scheme-relative", ref: `//h2.example.test/x?${ACCESS}=x1&ok=1`, relative: false, safe: "ok=1" },
  ];
  const baseOf = (info: string) => ["https://", info, "@h.example.test/a/b"].join("");
  const uinfoPassUrl = refs71.filter((r) => !r.relative).flatMap((r) => infos.map((i) => ({ r, i })));
  const uinfoPassHeader = refs71.flatMap((r) => infos.flatMap((i) => (["location", "content-location"] as const).map((h) => ({ r, i, h }))));
  const uinfoPassCollect = refs71.flatMap((r) => infos.filter((i) => i.name !== "percent-encoded").map((i) => ({ r, i })));
  const uinfoTodoUrl = refs71.filter((r) => r.relative).flatMap((r) => infos.map((i) => ({ r, i })));
  const uinfoTodoCollect = refs71.map((r) => ({ r, i: infos[3] }));

  // API-71 XML start-tag quoted attribute.
  const earlierMap = ['a="x>"', "a='x>'", 'hint="m>n"', 'a="x>" b="y>"'] as const;
  const creds71 = [SECRET, ACCESS, "password", "api_key"] as const;
  const quots71 = [
    ["unquoted", (v: string) => v],
    ["double", (v: string) => `"${v}"`],
    ["single", (v: string) => `'${v}'`],
  ] as const;
  const fols71 = [["none", ""], ['kind="safe"', ' kind="safe"'], ["kind=safe", " kind=safe"]] as const;
  const xmlV = val("api71", "attr");
  const isXmlTodo = (e: string, cred: string, q: string, f: string, carrier: string): boolean =>
    (q === "unquoted" && f === "none")
    || (q === "unquoted" && f === "kind=safe" && cred === SECRET)
    || (carrier === "text" && (e === "a='x>'" ? q === "double" || f === 'kind="safe"' : q === "single" && f !== 'kind="safe"'));
  const xmlAll = (["text", "plain", "xml"] as const).flatMap((carrier) =>
    earlierMap.flatMap((e) => creds71.flatMap((cred) => quots71.flatMap(([qName, qFn]) => fols71.flatMap(([fName, fStr]) => {
      const input = `<password ${e} ${cred}=${qFn(xmlV)}${fStr}>content</password> tail`;
      const todo = isXmlTodo(e, cred, qName, fName, carrier);
      const emitsV = qName === "unquoted" && fName !== 'kind="safe"' && cred === SECRET;
      const takesClose = qName === "unquoted" && fName === "none" && cred !== SECRET;
      return [{ carrier, input, todo, emitsV, takesClose }];
    })))));
  const xmlPass = (c: "text" | "plain" | "xml") => xmlAll.filter((r) => r.carrier === c && !r.todo);
  const xmlTodoHides = (c: "text" | "plain" | "xml") => xmlAll.filter((r) => r.carrier === c && r.todo && !r.emitsV);
  const xmlTodoEmits = (c: "text" | "plain" | "xml") => xmlAll.filter((r) => r.carrier === c && r.todo && r.emitsV);

  // API-71 structured JSON credential capture.
  const sharedV = val("api71", "shared");
  const owners71: Array<[string, string]> = [["auth", ACCESS], [ACCESS, "auth"], ["code", SECRET], ["state", "refresh_token"]];
  const sharings71 = ["two members", "two name/value pairs", "nested and top level", "shared array"] as const;
  const buildShared = (
    [a, b]: [string, string], sharing: (typeof sharings71)[number], pert: "getter" | "throws" | "static", carrier: "response" | "request",
  ): Exchange => {
    let reads = 0;
    const shared: object = sharing === "shared array" ? [undefined] : {};
    if (pert === "static") Object.defineProperty(shared, sharing === "shared array" ? "0" : "v", { enumerable: true, value: sharedV });
    else Object.defineProperty(shared, sharing === "shared array" ? "0" : "v", {
      enumerable: true,
      get: () => { reads += 1; if (pert === "throws") throw new Error("unreadable"); return reads <= 1 ? sharedV : "safe text"; },
    });
    const body: Record<string, unknown> = sharing === "two name/value pairs"
      ? { list: [{ name: a, value: shared }, { name: b, value: shared }], note: "safe sibling" }
      : sharing === "nested and top level"
        ? { [a]: shared, deep: { [b]: shared }, note: "safe sibling" }
        : { [a]: shared, [b]: shared, note: "safe sibling" };
    return {
      ...(carrier === "response" ? { response: { headers: JSON_TYPE, body } } : { request: { url: `${H}/t`, headers: JSON_TYPE, body } }),
      ...(pert === "throws" ? {} : { echo: echoOf(sharedV) }),
      verify: () => (pert === "static" ? reads === 0 : pert === "throws" ? reads === 1 : reads === 1 || reads === 2),
    };
  };
  const sharedCombos = owners71.flatMap((pair) => sharings71.flatMap((sharing) => (["response", "request"] as const).map((carrier) => ({ pair, sharing, carrier }))));
  const sharedTodoKeep = sharedCombos.filter(({ pair }) => !(pair[0] === ACCESS && pair[1] === "auth"));
  const sharedTodoAccessFirst = sharedCombos.filter(({ pair }) => pair[0] === ACCESS && pair[1] === "auth");

  // API-71 redirect-record-incomplete-sibling-capture.
  const hopV = val("api71", "hop");
  const validHopV = val("api71", "valid", "hop");
  const sibKeyV = val("api71", "sibling", "key");
  const sibBodyV = val("api71", "sibling", "body");
  const hopUrl = (v: string, path: string) => `${["https://u", v].join(":")}@h.example.test/${path}`;
  const redirPos = ["only", "before", "after"] as const;
  const redirSibs = ["header", "body"] as const;
  const makeRedirExchange = (item: unknown, pos: (typeof redirPos)[number], sib: (typeof redirSibs)[number]): Exchange => {
    const valid = { url: hopUrl(validHopV, "v"), location: `${H}/w` };
    const redirects = pos === "only" ? [item] : pos === "before" ? [item, valid] : [valid, item];
    const s = sib === "header" ? sibKeyV : sibBodyV;
    return {
      response: sib === "header"
        ? { url: `${H}/final`, headers: { "x-api-key": s }, redirects }
        : { url: `${H}/final`, headers: JSON_TYPE, body: { [ACCESS]: s }, redirects },
      echo: pos === "only" ? `echo ${s}` : `echo ${validHopV} ${s}`,
    };
  };
  const redirValidRows = product(redirPos, redirSibs).map(([pos, sib]) => {
    const ex = makeRedirExchange({ url: hopUrl(hopV, "x"), location: `${H}/next` }, pos, sib);
    return { ...ex, echo: `${ex.echo} ${hopV}` };
  });
  const redirBadObjRows = product(redirPos, redirSibs).map(([pos, sib]) => makeRedirExchange({ url: 42, location: 7 }, pos, sib));
  const redirNonObjItems: Array<() => unknown> = [() => hopUrl(hopV, "x"), () => [hopUrl(hopV, "x")], () => 42, () => null, () => true];
  const redirNonObjRows = redirNonObjItems.flatMap((mk) => product(redirPos, redirSibs).map(([pos, sib]) => makeRedirExchange(mk(), pos, sib)));

  const buildThrowRedir = (afterValid: boolean): Exchange[] =>
    (["hop url", "hop location", "redirects index"] as const).flatMap((getter) =>
      (afterValid ? (["after"] as const) : (["only", "before"] as const)).flatMap((pos) =>
        redirSibs.map((sib): Exchange => {
          const valid = { url: hopUrl(validHopV, "v"), location: `${H}/w` };
          const thrower = () => { throw new Error("test-getter-throws"); };
          const at = pos === "after" ? 1 : 0;
          const redirects: unknown[] = pos === "only" ? [undefined] : pos === "before" ? [undefined, valid] : [valid, undefined];
          if (getter === "redirects index") Object.defineProperty(redirects, String(at), { get: thrower, enumerable: true, configurable: true });
          else {
            const hop: Record<string, unknown> = getter === "hop url" ? { location: `${H}/next` } : { url: `${H}/hop` };
            Object.defineProperty(hop, getter === "hop url" ? "url" : "location", { get: thrower, enumerable: true, configurable: true });
            redirects[at] = hop;
          }
          const s = sib === "header" ? sibKeyV : sibBodyV;
          return {
            response: sib === "header"
              ? { url: `${H}/final`, headers: { "x-api-key": s }, redirects }
              : { url: `${H}/final`, headers: JSON_TYPE, body: { [ACCESS]: s }, redirects },
            ...(afterValid ? { echo: echoOf(validHopV) } : {}),
          };
        })));

  const buildThrowRedirectsProp = (): Exchange[] => (["none", ...redirSibs] as const).map((sib) => {
    const s = val("api71", "redirects", sib);
    let reached = 0;
    const res: Record<string, unknown> = sib === "header"
      ? { url: `${H}/final`, headers: { "x-api-key": s } }
      : sib === "body" ? { url: `${H}/final`, headers: JSON_TYPE, body: { [ACCESS]: s } }
        : { url: `${H}/final`, headers: { accept: "*/*" } };
    Object.defineProperty(res, "redirects", { get() { reached += 1; throw new Error("test-getter-throws"); }, enumerable: true, configurable: true });
    return { response: res, verify: () => reached > 0 };
  });

  // Round 23: path candidate work stays linear & output unchanged.
  const leads23 = ["/", "//", "///", "/\\", "/%2F"] as const;
  const shapes23: Array<(n: number) => string> = [
    (n) => Array.from({ length: n }, (_, i) => `token=test-v${i}/x/.`).join("/"),
    (n) => Array.from({ length: n }, (_, i) => `token=test-v${i}`).join("/"),
    (n) => Array.from({ length: n }, (_, i) => `a;token=c:/b${i}`).join("/"),
    (n) => Array.from({ length: n }, (_, i) => `a;x=c:/b${i}`).join("/"),
    (n) => Array.from({ length: n }, (_, i) => `next=//h${i}/b`).join("/"),
  ];
  const r23Urls = (n: number) => leads23.flatMap((lead) => shapes23.map((shape) => `${H}${lead}${shape(n)}?ok=1`));
  const a23 = val("r23", "a");
  const b23 = val("r23", "b");
  const fixed23: Array<[string, string]> = [
    [`token=${a23}/token=${b23}/../ok/x`, `token=${MARK}/ok/x`],
    [`a;token=${a23};ok=1/b/../c;ok=2`, `a;token=${MARK};ok=1/c;ok=2`],
    [`a;token=${a23};token=${b23};ok=1`, `a;token=${MARK};token=${MARK};ok=1`],
  ];
  const written23: Record<(typeof leads23)[number], string> = { "/": "/", "//": "//", "///": "///", "/\\": "//", "/%2F": "/%2F" };
  const fixedRows23 = leads23.flatMap((lead) => fixed23.map(([path, out]) => ({
    input: `${H}${lead}${path}?ok=3`, expected: `${H}${written23[lead]}${out}?ok=3`,
  })));

  const hop71 = `${H}/a/b`;
  const targetOf = (
    r: (typeof refs71)[number],
    extra: { mustStayRelative?: boolean; allowHostDrop?: boolean; absent?: string[] } = {},
  ) => ({
    ref: r.ref,
    hop: hop71,
    relative: r.relative,
    ...(r.safe ? { safeParam: r.safe.split("=") as [string, string] } : {}),
    ...(r.reg ? { maskedSegment: r.reg } : {}),
    ...extra,
  });
  const rowAbsent = (r: (typeof refs71)[number], i: (typeof infos)[number]): string[] =>
    [...i.parts, "x1", ...(r.reg ? [r.reg] : [])];

  return [
    row(2865, "api71-userinfo-url", "API-71 inherited userinfo: absolute and scheme-relative redactUrl rows", "apifn.redactUrl",
      uinfoPassUrl.map(({ r }) => r.ref), [{ text: "x1", exact: true }],
      { safe: ["ok=1"], options: { bases: uinfoPassUrl.map(({ i }) => baseOf(i.info)), targetCheck: uinfoPassUrl.map(({ r, i }) => targetOf(r, { absent: rowAbsent(r, i) })), absent: ["test-user", "test-base-pass", "test%3Abase", "test:base"] } }),
    row(2865, "api71-userinfo-headers", "API-71 inherited userinfo: Location and Content-Location rows", "apifn.redactHeaders",
      uinfoPassHeader.map(({ r, h }) => ({ [h]: r.ref })), [{ text: "x1", exact: true }, echoed71],
      { register: [echoed71], safe: ["ok=1"], options: { bases: uinfoPassHeader.map(({ i }) => baseOf(i.info)), shown: uinfoPassHeader.map(({ h }) => h), targetCheck: uinfoPassHeader.map(({ r, i }) => targetOf(r, { mustStayRelative: true, absent: rowAbsent(r, i) })), absent: ["test-user", "test-base-pass", "test%3Abase", "test:base", echoed71] } }),
    row(2865, "api71-userinfo-collect", "API-71 inherited userinfo: collectResponse then scrub (non-percent-encoded)", "apifn.collectThenScrub",
      uinfoPassCollect.map(({ r, i }): Exchange => ({
        response: { url: baseOf(i.info), headers: { location: r.ref } },
        scrubUrl: { ref: r.ref, base: baseOf(i.info) },
      })), [{ text: "x1", exact: true }, echoed71],
      { register: [echoed71], safe: ["ok=1"], options: { shown: all(uinfoPassCollect, "scrubbedUrl"), targetCheck: uinfoPassCollect.map(({ r, i }) => targetOf(r, { absent: rowAbsent(r, i) })), absent: ["test-user", "test-base-pass", echoed71] } }),
    row(2868, "api71-userinfo-todo-url", "API-71 inherited userinfo: dev redactUrl masks written and decoded base userinfo in the pinned relative URL todo rows", "apifn.redactUrl",
      uinfoTodoUrl.map(({ r }) => r.ref), [{ text: "x1", exact: true }, echoed71],
      { register: [echoed71], safe: ["ok=1"], options: { bases: uinfoTodoUrl.map(({ i }) => baseOf(i.info)), targetCheck: uinfoTodoUrl.map(({ r, i }) => targetOf(r, { absent: rowAbsent(r, i) })), absent: infos.flatMap((i) => i.parts) } }),
    row(2868, "api71-userinfo-todo-collect", "API-71 inherited userinfo: percent-encoded collectResponse (API-71 known gap: dev drops host after scrub; userinfo and path checks hold)", "apifn.collectThenScrub",
      uinfoTodoCollect.map(({ r, i }): Exchange => ({
        response: { url: baseOf(i.info), headers: { location: r.ref } },
        scrubUrl: { ref: r.ref, base: baseOf(i.info) },
      })),
      [{ text: "x1", exact: true }, echoed71],
      { register: [echoed71], safe: ["ok=1"], options: { shown: all(uinfoTodoCollect, "scrubbedUrl"), targetCheck: uinfoTodoCollect.map(({ r, i }) => targetOf(r, { allowHostDrop: true, absent: rowAbsent(r, i) })), absent: ["test-user%40x", "test%3Abase", "test-user@x", "test:base", echoed71] } }),
    row(2920, "api71-xml-quoted-text", "API-71 XML start-tag quoting: passing redactText rows", "apifn.redactText",
      xmlPass("text").map((r) => r.input), [xmlV], { safe: ["</password>", " tail"], options: { stable: true, keeps: all(xmlPass("text"), ["</password>", " tail"]), matches: all(xmlPass("text"), endsWith(" tail")) } }),
    row(2920, "api71-xml-quoted-plain", "API-71 XML start-tag quoting: passing text/plain body rows", "apifn.redactBody",
      xmlPass("plain").map((r) => r.input), [xmlV], { safe: ["</password>", " tail"], options: { contentType: TEXT_CT, keeps: all(xmlPass("plain"), ["</password>", " tail"]), matches: all(xmlPass("plain"), endsWith(" tail")) } }),
    row(2920, "api71-xml-quoted-xml", "API-71 XML start-tag quoting: passing application/xml body rows", "apifn.redactBody",
      xmlPass("xml").map((r) => r.input), [xmlV], { safe: ["</password>", " tail"], options: { contentType: XML_CT, keeps: all(xmlPass("xml"), ["</password>", " tail"]), matches: all(xmlPass("xml"), endsWith(" tail")) } }),
    row(2923, "api71-xml-todo-text", "API-71 XML start-tag quoting: todo redactText rows hiding V", "apifn.redactText",
      xmlTodoHides("text").map((r) => r.input), [xmlV], { safe: [" tail"], options: { keeps: xmlTodoHides("text").map((r) => (r.takesClose ? " tail" : ["</password>", " tail"])), matches: all(xmlTodoHides("text"), endsWith(" tail")) } }),
    row(2923, "api71-xml-todo-plain", "API-71 XML start-tag quoting: todo text/plain rows hiding V", "apifn.redactBody",
      xmlTodoHides("plain").map((r) => r.input), [xmlV], { safe: [" tail"], options: { contentType: TEXT_CT, keeps: all(xmlTodoHides("plain"), " tail"), matches: all(xmlTodoHides("plain"), endsWith(" tail")) } }),
    row(2923, "api71-xml-todo-xml", "API-71 XML start-tag quoting: todo xml rows hiding V", "apifn.redactBody",
      xmlTodoHides("xml").map((r) => r.input), [xmlV], { safe: [" tail"], options: { contentType: XML_CT, keeps: all(xmlTodoHides("xml"), " tail"), matches: all(xmlTodoHides("xml"), endsWith(" tail")) } }),
    row(2923, "api71-xml-todo-unquoted-secret", "API-71 XML start-tag quoting: unquoted client_secret redactText (API-71 known gap: dev emits V; close tag, tail and idempotence kept)", "apifn.redactText",
      xmlTodoEmits("text").map((r) => r.input), [], { safe: ["</password>", " tail"], options: { stable: true, keeps: all(xmlTodoEmits("text"), ["</password>", " tail"]), matches: all(xmlTodoEmits("text"), endsWith(" tail")) } }),
    row(2923, "api71-xml-todo-unquoted-secret-plain", "API-71 XML start-tag quoting: unquoted client_secret text/plain (API-71 known gap: dev emits V; close tag and tail kept)", "apifn.redactBody",
      xmlTodoEmits("plain").map((r) => r.input), [], { safe: ["</password>", " tail"], options: { contentType: TEXT_CT, keeps: all(xmlTodoEmits("plain"), ["</password>", " tail"]), matches: all(xmlTodoEmits("plain"), endsWith(" tail")) } }),
    row(2923, "api71-xml-todo-unquoted-secret-xml", "API-71 XML start-tag quoting: unquoted client_secret xml (API-71 known gap: dev emits V; close tag and tail kept)", "apifn.redactBody",
      xmlTodoEmits("xml").map((r) => r.input), [], { safe: ["</password>", " tail"], options: { contentType: XML_CT, keeps: all(xmlTodoEmits("xml"), ["</password>", " tail"]), matches: all(xmlTodoEmits("xml"), endsWith(" tail")) } }),
    row(2981, "api71-shared-static", "API-71 structured JSON capture: static shared container", "apifn.collectThenScrub",
      { build: () => sharedCombos.map(({ pair, sharing, carrier }) => buildShared(pair, sharing, "static", carrier)) }, [sharedV],
      { safe: ["safe sibling"], options: { complete: true, echoed: all(sharedCombos, `echo ${MARK}`), keeps: all(sharedCombos, "safe sibling"), verified: true } }),
    row(2981, "api71-shared-throws", "API-71 structured JSON capture: throwing getter on shared container", "apifn.collectThenScrub",
      { build: () => sharedCombos.map(({ pair, sharing, carrier }) => buildShared(pair, sharing, "throws", carrier)) }, [],
      { safe: ["safe sibling"], options: { complete: false, verified: true } }),
    row(2985, "api71-shared-todo-getter", "API-71 structured JSON capture: changing getter on non-access-first owners (API-71 known gap: reads getter twice; drops safe sibling on code/client_secret name/value request cell)", "apifn.collectThenScrub",
      { build: () => sharedTodoKeep.map(({ pair, sharing, carrier }) => buildShared(pair, sharing, "getter", carrier)) }, [sharedV],
      {
        options: {
          eitherCompleteOrEchoed: true,
          absent: [sharedV],
          verified: true,
          shown: sharedTodoKeep.map(({ carrier }) => (carrier === "request" ? "request.body" : "response.body")),
          keeps: sharedTodoKeep.map(({ pair, sharing, carrier }) => (
            pair[0] === "code" && pair[1] === SECRET && sharing === "two name/value pairs" && carrier === "request" ? "" : "safe sibling"
          )),
        },
      }),
    row(2985, "api71-shared-todo-access-first", "API-71 structured JSON capture: changing getter with access_token first (API-71 known gap: reads getter twice, misses V capture and drops safe sibling; emits no V)", "apifn.collectThenScrub",
      { build: () => sharedTodoAccessFirst.map(({ pair, sharing, carrier }) => ({ ...buildShared(pair, sharing, "getter", carrier), echo: undefined })) }, [],
      { safe: [H], options: { absent: [sharedV], verified: true } }),
    row(3039, "api71-redirect-valid", "API-71 redirect record: valid hop record captures hop and siblings without throwing", "apifn.collectThenScrub",
      redirValidRows, [hopV, validHopV, sibKeyV, sibBodyV], { options: { complete: true, absent: [hopV, validHopV, sibKeyV, sibBodyV] } }),
    row(3039, "api71-redirect-non-string-url", "API-71 redirect record: object with non-string url throws after capturing siblings", "apifn.collectThenScrub",
      redirBadObjRows, [validHopV, sibKeyV, sibBodyV], { options: { complete: false, absent: [validHopV, sibKeyV, sibBodyV] } }),
    row(3042, "api71-redirect-todo-non-object", "API-71 redirect record: non-object entries still capture valid hops and siblings", "apifn.collectThenScrub",
      redirNonObjRows, [validHopV, sibKeyV, sibBodyV], { options: { absent: [validHopV, sibKeyV, sibBodyV] } }),
    row(3085, "api71-redirect-throwing-after", "API-71 redirect record: throwing getter after valid hop fails closed and captures earlier hop", "apifn.collectThenScrub",
      { build: () => buildThrowRedir(true) }, [validHopV],
      { options: { complete: false, echoed: Array(6).fill(`echo ${MARK}`), finalUrlThrows: true } }),
    row(3085, "api71-redirect-throwing-before", "API-71 redirect record: throwing getter before or alone fails closed", "apifn.collectThenScrub",
      { build: () => buildThrowRedir(false) }, [],
      { safe: [`${H}/final`], options: { complete: false, finalUrlThrows: true } }),
    row(3099, "api71-redirects-getter-throws", "API-71 redirect record: throwing response.redirects getter is reached and fails closed", "apifn.collectThenScrub",
      { build: buildThrowRedirectsProp }, [],
      { safe: [`${H}/final`], options: { complete: false, verified: true } }),
    row(3176, "round23-view-work-url", "round 23: path candidate view characters grow linearly (redactUrl)", "apifn.redactUrl",
      r23Urls, [], { safe: [H], workPublic: true, work: [100, 400], workMode: "view-chars" }),
    row(3176, "round23-view-work-collect", "round 23: path candidate view characters grow linearly (collectRequest)", "apifn.collectThenScrub",
      (n: number) => r23Urls(n).map((u) => request(u)), [], { safe: [H], work: [100, 400], times: "request", workMode: "view-chars" }),
    row(3176, "round23-view-work-location", "round 23: path candidate view characters grow linearly (Location)", "apifn.redactHeaders",
      (n: number) => r23Urls(n).map(location), [], { safe: [H], options: { base: `${H}/a/b` }, workPublic: true, work: [100, 400], workMode: "view-chars" }),
    row(3176, "round23-view-work-referer", "round 23: path candidate view characters grow linearly (Referer)", "apifn.redactHeaders",
      (n: number) => r23Urls(n).map((referer) => ({ referer })), [], { safe: [H], workPublic: true, work: [100, 400], workMode: "view-chars" }),
    row(3191, "round23-output-unchanged", "round 23: redactUrl output unchanged across leads and shapes", "apifn.redactUrl",
      fixedRows23.map((r) => r.input), [a23, b23], { options: { expected: fixedRows23.map((r) => r.expected) } }),
  ];
}

const part2Base: RedactionCase[] = [...round15(), ...rounds16And17(), ...rounds18To20(), ...api71AndRound23()];

const INTERNAL_BODY_IDS = [
  "2007-ledger-triggers-form",
  "2030-dot-segment-form",
  "2176-count-spellings-masked",
  "2176-count-spellings-kept",
  "2339-url-token-json",
  "2339-url-token-form",
] as const;

const internalBodyCases: RedactionCase[] = INTERNAL_BODY_IDS.map((id) => {
  const base = part2Base.find((entry) => entry.id === `apifn/families/${id}`)!;
  const extraOptions: Record<string, unknown> = id === "2339-url-token-form"
    ? { decoded: "strict-then-safe", decodedKeeps: "strict-once" }
    : id === "2339-url-token-json"
      ? { decoded: "strict-safe" }
      : id === "2176-count-spellings-masked"
        ? { jsonFields: { other: 1 } }
        : {};
  const extraExpect = id === "2176-count-spellings-masked" ? { jsonFields: true } : undefined;
  return {
    ...base,
    id: `${base.id}-internal`,
    origin: { ...base.origin, test: `${base.origin.test} (redactBodyIn)` },
    context: { ...base.context, options: { ...base.context?.options, ...extraOptions, internalEmitter: true } },
    ...(extraExpect ? { expect: { ...base.expect, ...extraExpect } } : {}),
  };
});

export const apifnFamilyPart2Cases: RedactionCase[] = [...part2Base, ...internalBodyCases];
