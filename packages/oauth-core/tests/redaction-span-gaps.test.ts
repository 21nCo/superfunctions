import { expect, it } from "vitest";

import { redactOAuthValue } from "../src/redaction.js";

const MASK = "[REDACTED]";
const COMMAND = 'run --token test-first\n"--password" "test-second"';

function maskedCommand(marker = MASK): string {
  return `run --token ${marker}" "${marker}"`;
}

function redact(input: string): unknown {
  return redactOAuthValue(input, { maxStringLength: input.length * 2 });
}

function serialize(text: string, levels: number): string {
  let result = text;
  for (let level = 0; level < levels; level += 1) result = JSON.stringify(result);
  return result;
}

it.each([0, 1, 2, 3, 4])("masks line-start single-quoted array elements at escape level %d", (levels) => {
  const input = "'api.key': [\r\n    'te]st-secret',\n    'test-other',\r    'test-last'\n  ]\nnext=ok";
  expect(redact(serialize(input, levels))).toBe(serialize(`'api.key': ${MASK}\nnext=ok`, levels));
});

it.each(["password", "api_key", "client_secret", "auth_code"])("masks a multiline %s array", (key) => {
  for (const layout of ["[\n  ", "[ "]) {
    const input = `"${key}": ${layout}'test-token-one',\n  'test-token-two'\n],\n"level": "info"`;
    expect(redact(input)).toBe(`"${key}": ${MASK},\n"level": "info"`);
  }
});

it("keeps the mask of an assignment that extends past a multiline array", () => {
  const input = "password=[\n  token=test-token-one] test-token-two\nnext=ok";
  expect(redact(input)).toBe(`password=${MASK}\nnext=ok`);
});

it.each([["[", "}"], ["{", "]"]])("keeps adjacent lines after mismatched %s and %s", (open, close) => {
  const tail = `\nstatus=retrying\n${close}\nnext=ok`;
  expect(redact(`password=${open}${tail}`)).toBe(`password=${MASK}${tail}`);
});

it("keeps the next line after masking a multiline code array with an empty marker", () => {
  const input = "code=[\n  'test-code'\n]\nlevel=info\nnext=ok";
  expect(redactOAuthValue(input, { redactionMarker: "" })).toBe("code=\nlevel=info\nnext=ok");
});

it.each([
  '[\n  "test-token-one",\n  "test-token-two"\n]',
  '{\n  "first": "test-token-one",\n  "second": "test-token-two"\n}',
])("masks a multiline added credential when the cut falls before its closing bracket", (value) => {
  const input = `auth_code=${value}\nnext=ok`;
  const maxStringLength = input.indexOf("test-token-two") + 8;
  expect(redactOAuthValue(input, { maxStringLength })).toBe(`auth_code=${MASK}…`);
});

it.each([
  String.raw`'test-first\n' +` + "\n    " + String.raw`'te]st-second:\n'`,
  "'test-]token-one'+'-part',\n  'test-token-two'",
  "'tis test-value",
  "'tis [note's text]\n  test-secret",
])("masks the whole array containing %s", (element) => {
  const input = `'api.key': [\n  ${element}\n]\nnext=ok`;
  const expected = `'api.key': ${MASK}\nnext=ok`;
  expect(redact(input)).toBe(expected);
  expect(redact(serialize(input, 1))).toBe(serialize(expected, 1));
});

it("keeps looking for assignments after the original bracket end", () => {
  const input = "api.key=[\n  'te]st api.key=[[test-inner'] test-tail\nnext=ok";
  expect(redact(input)).toBe(`api.key=${MASK}\nnext=ok`);
});

it.each([
  ['"api key": ', 'api.key='],
  ['api.key=', '"api key": '],
])("keeps the scan budget for %s independent of %s", (closedKey, unclosedKey) => {
  const input = `${closedKey}[\n  "test-secret"\n]\n${`${unclosedKey}[\n`.repeat(16)}`;
  const expected = `${closedKey}${MASK}\n${`${unclosedKey}${MASK}\n`.repeat(16)}`;
  expect(redact(input)).toBe(expected);
});

it.each([1, 2, 3, 4])("finds a quoted option inside a masked word at escape level %d", (levels) => {
  const input = JSON.stringify({ log: 'run --token test-first\r\n"--password" "test-second"' });
  const expected = JSON.stringify({ log: maskedCommand() });
  expect(redact(serialize(input, levels - 1))).toBe(serialize(expected, levels - 1));
});

it.each([
  ["", ""],
  ["\t", ""],
  [" \t\t", "\t\t--password "],
])("finds a bare option after a JSON line escape and %j indentation", (indent, visible) => {
  const input = JSON.stringify({ log: `run --token test-first\n${indent}--password test-second` });
  const expected = JSON.stringify({ log: `run --token ${MASK} ${visible}${MASK}` });
  expect(redact(input)).toBe(expected);
  expect(redact(serialize(input, 2))).toBe(serialize(expected, 2));
});

it.each(["test-first,,", ",,"])("masks trailing punctuation in %j before an encoded line break", (word) => {
  const input = JSON.stringify({ log: `run --token ${word}\r\n--password test-second` });
  expect(redact(input)).toBe(JSON.stringify({ log: `run --token ${MASK} ${MASK}` }));
});

it.each([true, false])("masks options at the default limit (closed log: %s)", (closedLog) => {
  const tail = "x".repeat(3000);
  const input = JSON.stringify(closedLog ? { log: COMMAND, tail } : { log: `${COMMAND} ${tail}` });
  const expected = input.slice(0, 2048).replace(
    JSON.stringify(COMMAND).slice(1, -1),
    JSON.stringify(maskedCommand()).slice(1, -1),
  );
  expect(redactOAuthValue(input)).toBe(`${expected}…`);
});

it.each([MASK, "<masked>"])("masks options after earlier passes inserted %s", (marker) => {
  const record = {
    state: 1,
    headers: { authorization: "Bearer test", other: "ok" },
    log: COMMAND,
  };
  const input = JSON.stringify(record, null, 2);
  const expected = JSON.stringify({ ...record, log: maskedCommand(marker) }, null, 2)
    .replace('"state": 1,', `"state": ${marker}`)
    .replace('"authorization": "Bearer test",', `"authorization": ${marker}`);
  expect(redactOAuthValue(input, { redactionMarker: marker })).toBe(expected);
});

it.each([
  [MASK, '"state": [REDA'],
  ["[hidden value]", '"state": [hidden v'],
])("masks options when the default cutoff splits the %s marker", (redactionMarker, cutoff) => {
  const record = { log: COMMAND, pad: "", state: 1 };
  const template = JSON.stringify(record, null, 2);
  const pad = "x".repeat(2048 - template.indexOf('"state": 1') - cutoff.length);
  const input = JSON.stringify({ ...record, pad }, null, 2);
  const expected = JSON.stringify({ ...record, log: maskedCommand(redactionMarker), pad }, null, 2)
    .replace('"state": 1\n}', `"state": ${redactionMarker}…`);
  expect(redactOAuthValue(input, { redactionMarker })).toBe(expected);
});

it("keeps shell words whole when a diagnostic cutoff follows an invalid JSON value", () => {
  const head = String.raw`{"log":"run --password test\north","tail": garbage`;
  const input = `${head}text`;
  const expected = `{"log":"run --password ${MASK}","tail": garbage…`;
  expect(redactOAuthValue(input, { maxStringLength: head.length })).toBe(expected);
});

it.each(["", MASK])("finds both options after masking a field with %j", (marker) => {
  for (const [field, value, suffix] of [["state", 1, ""], ["session", { id: 5 }, ","]] as const) {
    const input = JSON.stringify({ [field]: value, log: COMMAND, level: "info" }, null, 2);
    const expected = JSON.stringify({ [field]: "", log: maskedCommand(marker), level: "info" }, null, 2)
      .replace(`"${field}": "",`, `"${field}": ${marker}${suffix}`);
    expect(redactOAuthValue(input, { redactionMarker: marker })).toBe(expected);
  }
});

it("finds both options after a quoted URL changes the log's closing quotes", () => {
  const input = JSON.stringify({ log: `curl "https://host.test/api" ${COMMAND}` });
  // The original URL pass consumes the escape before the closing quote.
  const expected = String.raw`{"log":"curl \"https://host.test/api/" run --token [REDACTED]\" \"[REDACTED]\""}`;
  expect(redact(input)).toBe(expected);
});

it("finds both options after an empty marker removes a credential array", () => {
  const record = { session: ["a", "b"], log: COMMAND, level: "info" };
  const input = JSON.stringify(record, null, 2);
  const expected = JSON.stringify({ ...record, session: "", log: maskedCommand("") }, null, 2)
    .replace('"session": ""', '"session": ');
  expect(redactOAuthValue(input, { redactionMarker: "" })).toBe(expected);
});

it("finds both options when the default cutoff splits a quoted code marker", () => {
  const record = { log: COMMAND, pad: "", code: "test-code" };
  const template = JSON.stringify(record);
  const pad = "x".repeat(2048 - template.indexOf('"code":"') - '"code":"[REDA'.length);
  const expected = JSON.stringify({ log: maskedCommand(), pad, code: MASK }).slice(0, -1);
  expect(redactOAuthValue(JSON.stringify({ ...record, pad }))).toBe(expected);
});

it.each([{ code: 1 }, { headers: { authorization: "Bearer test" } }, { request: "Authorization: Bearer test-header" }])(
  "masks both options when redacting %j removes the end of a record",
  (tail) => {
    const input = JSON.stringify({ log: COMMAND, ...tail });
    const expected = JSON.stringify({ log: maskedCommand(), ...tail })
      .replace(/("(?:authorization|code)":|"request":"Authorization: ).+$/, `$1${MASK}`);
    expect(redact(input)).toBe(expected);
    expect(redact(`${input}\n${JSON.stringify({ log: COMMAND })}`)).toBe(
      `${expected}\n${JSON.stringify({ log: maskedCommand() })}`,
    );
    expect(redact(`${input}\n["next",true]`)).toBe(`${expected}\n["next",true]`);
  },
);

it.each([0, 1, 2])("masks credentials in prefixed strings at wrapping level %d", (levels) => {
  for (const [command, masked] of [
    [COMMAND, maskedCommand()],
    ["run --token test-first\n'--password' 'test-second'", `run --token ${MASK}' '${MASK}'`],
    ["'api.key': [\n\t'te]st-secret'\n]", `'api.key': ${MASK}`],
  ]) {
    const input = `INFO ${JSON.stringify(command)}\nnext=ok`;
    const expected = `INFO ${JSON.stringify(masked)}\nnext=ok`;
    expect(redact(serialize(input, levels))).toBe(serialize(expected, levels));
  }
});

it.each(["", "INFO "])("keeps shell quotes with a same-line suffix at prefix %j", (prefix) => {
  const input = prefix + String.raw`"run --password test\north" failed`;
  const expected = `${prefix}"run --password ${MASK}" failed`;
  expect(redact(input)).toBe(expected);
  expect(redact(JSON.stringify({ log: input }))).toBe(JSON.stringify({ log: expected }));
});

it.each([String.raw`test\north`, String.raw`test\north\path`])(
  "masks the whole shell word %j in a prefixed quote at line end",
  (word) => {
    const input = `sh -c "run --password ${word}"`;
    const expected = `sh -c "run --password ${MASK}"`;
    expect(redact(input)).toBe(expected);
    // The original span includes the shell quote alongside the closing JSON quote.
    expect(redact(JSON.stringify({ log: input }))).toBe(JSON.stringify({ log: expected.slice(0, -1) }));
  },
);

it.each(["", String.raw`--label test\path `])("keeps the full shell word at prefix %j", (prefix) => {
  const input = String.raw`sh -c "run ${prefix}--password test\n--token test-note"`;
  const expected = `sh -c "run ${prefix}--password ${MASK} ${MASK}"`;
  expect(redact(input)).toBe(expected);
  expect(redact(JSON.stringify({ log: input }))).toBe(JSON.stringify({ log: expected.slice(0, -1) }));
});

it.each([
  ["run --token \ntest-secret", `run --token ${MASK}`],
  ["run\n\t--token test-secret", `run\n\t--token ${MASK}`],
])("masks values across or directly behind an escaped line break in %j", (input, expected) => {
  expect(redact(JSON.stringify({ log: input }))).toBe(JSON.stringify({ log: expected }));
});

it("masks a quoted option beginning with a blank after an escaped line break", () => {
  const input = JSON.stringify({ log: 'run\n--token " test-token-one" --verbose' });
  expect(redact(input)).toBe(JSON.stringify({ log: `run\n--token "${MASK}" --verbose` }));
});

it("masks a quoted option beginning with a slash after an escaped line break", () => {
  const input = JSON.stringify({ log: 'run\n--token "/test-token-one" --verbose' });
  expect(redact(input)).toBe(JSON.stringify({ log: `run\n--token "${MASK}" --verbose` }));
});

it("keeps the following field when a contraction precedes an option without a value", () => {
  const input = String.raw`can't parse. msg="Enter:\n--password " ; level="info"`;
  expect(redact(input)).toBe(input);
});

it.each(["\n", "\r\n"])("masks a shell word continued across encoded %j", (lineBreak) => {
  const input = JSON.stringify({ log: `run --token test-first\\${lineBreak}test-rest\n--password test-second` });
  const expected = JSON.stringify({ log: `run --token ${MASK} ${MASK}` });
  expect(redact(input)).toBe(expected);
  expect(redact(serialize(input, 2))).toBe(serialize(expected, 2));
});

it("keeps literal shell backslashes inside option values", () => {
  for (const prefix of ["run", 'run --label "test,"', '["run"]']) {
    const input = prefix + String.raw` --token test\north --verbose`;
    const expected = `${prefix} --token ${MASK} --verbose`;
    expect(redact(input)).toBe(expected);
    expect(redact(JSON.stringify({ log: input }))).toBe(JSON.stringify({ log: expected }));
  }
});

it.each([1, 2, 3, 4])("keeps shell words whole after quoted arguments at level %d", (levels) => {
  for (const prefix of ["run", '"run"', '["run"]', '[ "test" = "test," ] && run']) {
    const input = { log: prefix + String.raw` --label "test," --token test\north` + "\n--password test-second" };
    const expected = { log: `${prefix} --label "test," --token ${MASK} ${MASK}` };
    expect(redact(serialize(JSON.stringify(input), levels - 1))).toBe(serialize(JSON.stringify(expected), levels - 1));
  }
});

it.each(["\r", "\n", "\r\n"])("keeps shell words whole after a literal %j", (lineBreak) => {
  for (const prefix of [`{"msg":"cut off${lineBreak}`, `{"count":1,${lineBreak}`]) {
    const input = prefix + String.raw`run --label "test," --password test\north --verbose`;
    const expected = prefix + `run --label "test," --password ${MASK} --verbose`;
    for (const levels of [0, 1, 2, 3]) {
      expect(redact(serialize(input, levels))).toBe(serialize(expected, levels));
    }
  }
});

it("keeps literal shell backslashes in a shell group", () => {
  expect(redact(String.raw`{ run --label "test," --password test\north --verbose; }`)).toBe(
    `{ run --label "test," --password ${MASK} --verbose; }`,
  );
});

it.each([0, 1, 2, 3])("handles prefixed JSON and scalar-first arrays at wrapping level %d", (levels) => {
  const command = 'run --token test-first\\\\\n"--password" "test-second"';
  const masked = maskedCommand();
  const arrayValue = "'api.key': [\n\t'te]st-secret'\n]";
  for (const prefix of ["", "INFO ", "[time] ", "payload: "]) {
    const input = prefix + JSON.stringify([0, true, null, { log: command }, arrayValue]);
    const expected = prefix + JSON.stringify([0, true, null, { log: masked }, `'api.key': ${MASK}`]);
    expect(redact(serialize(input, levels))).toBe(serialize(expected, levels));
  }
});

it.each([
  ["a quoted option value", 'run --password "test --token "', `run --password "${MASK}"`],
  ["a quoted assignment", 'password="test\n--token "', `password="${MASK}"`],
  ["a quoted array element", 'api.key=["test\n--token "]', `api.key=${MASK}`],
  ["a quoted line", 'run "test\n--token "\nnext', 'run "test\n--token "\nnext'],
  ["an option word", "run --token test-first\n--password ", `run --token ${MASK} `],
  ["plain text", "Enter a value for:\n--password ", "Enter a value for:\n--password "],
  ["a shell string", "sh -c 'run --token test-first\n--password '", `sh -c 'run --token ${MASK} '`],
])("keeps the fields after an option without a value at the end of %s", (_name, log, masked) => {
  const input = JSON.stringify({ log, level: "info" });
  expect(redact(input)).toBe(JSON.stringify({ log: masked, level: "info" }));
  expect(redact(`${input}\n${input}`)).toBe(`${redact(input)}\n${redact(input)}`);
});

it.each([
  ["a quoted value", 'run --password "test-first --token " --level "info" done', `run --password "${MASK}" --level "info" done`],
  ["a word", "run --password test-first,--token README.md", `run --password ${MASK} README.md`],
  ["a word with an escaped blank", String.raw`run --password test-first\ --token README.md`, `run --password ${MASK} README.md`],
])("keeps the text after an option name at the end of %s", (_name, input, expected) => {
  expect(redact(input)).toBe(expected);
});

it("keeps the text after an array whose element starts with an apostrophe", () => {
  const input = "[api.key=[\n  'tis test-value\n], note: it's ready]";
  const expected = `[api.key=${MASK}, note: it's ready]`;
  for (const levels of [0, 1, 2]) expect(redact(serialize(input, levels))).toBe(serialize(expected, levels));
});

it("masks a credential at every length limit that cuts it", () => {
  const input = "{'api.key': 'test-first\ntest-second', 'level': 'info'}";
  for (let limit = 1; limit <= input.length; limit += 1) {
    const output = String(redactOAuthValue(input, { maxStringLength: limit }));
    expect(output.replace(/…$/, "").length).toBeLessThanOrEqual(limit);
    expect(output).not.toMatch(/te|first|second/);
  }
  expect(redactOAuthValue(input, { maxStringLength: 26 })).toBe(`{'api.key': '${MASK}…`);
});

it.each([
  ["a line break", "Missing options:\n--password \nthen press return"],
  ["a tab and a line break", "Missing:\n--password \t\nRun help"],
  ["a line break and another option", "Missing options:\n--password \r\n--user \nRun help"],
])("keeps the text when %s follows an option without a value on its own line", (_name, log) => {
  for (const levels of [1, 2]) {
    const input = serialize(JSON.stringify({ log, level: "info" }), levels - 1);
    expect(redact(input)).toBe(input);
  }
});

it.each([
  ["a semicolon", String.raw`msg="Enter:\n--password "; level="info"; next="ok"`],
  ["a tag end", String.raw`<log msg="Enter:\n--password "/><log msg="other" level="info"/>`],
  ["a tag bracket", String.raw`<log msg="Enter:\n--password "><log msg="other" level="info">`],
])("keeps the text when %s follows the string an option ends", (_name, input) => {
  expect(redact(input)).toBe(input);
});

it("keeps the next shell command after an option without a value", () => {
  const input = String.raw`sh -c 'run --token test-first\n--password '; echo 'ready'`;
  expect(redact(input)).toBe(`sh -c 'run --token ${MASK} '; echo 'ready'`);
});

it("keeps the shortening mark when the text has the same character at the cut", () => {
  const input = "api.key='test-first\ntest-second…tail' ordinary context that does not fit";
  expect(redactOAuthValue(input, { maxStringLength: input.indexOf("…") })).toBe(`api.key='${MASK}…`);
});

it("keeps the shortening mark when an escaped-line option is cut", () => {
  const prefix = String.raw`run\n--token `;
  const input = `${prefix}test-token-one --verbose`;
  expect(redactOAuthValue(input, { maxStringLength: prefix.length + MASK.length })).toBe(`${prefix}${MASK}…`);
});

it("shows only the marker for a word too long to scan", () => {
  const input = `ordinary context ${"a_b_c_".repeat(1_400_000)}`;
  expect(redact(input)).toBe(MASK);
  expect(redactOAuthValue(input, { maxStringLength: Infinity })).toBe(MASK);
  expect(redactOAuthValue(input, { redactionMarker: "[hidden value]" })).toBe("[hidden value]");
  expect(redactOAuthValue(input, { redactionMarker: "" })).toBe(MASK);
  expect(redactOAuthValue(input, { maxStringLength: 4 })).toBe(MASK.slice(0, 4));
});

it("keeps a text without an added credential name and a long run of commas", () => {
  const text = ` note='ordinary'${",".repeat(32_000)} end`;
  const start = performance.now();
  const output = redactOAuthValue(`token=test-value${text}`, { redactionMarker: "", maxStringLength: 40_000 });
  expect(performance.now() - start).toBeLessThan(1_000);
  expect(output).toBe(`token=${text}`);
});

it.each([
  "code", "Code", "CODE", "auth_code", "auth-code", "authCode", "AUTH_CODE", "oauth_code", "oauth-code", "oauthCode",
  "o_auth_code", "o-auth-code", "oAuthCode", "o_auth_state", "o-auth-state", "oAuthState", "O_AUTH_STATE",
])("masks the whole value of %s up to the next name", (key) => {
  expect(redact(`${key}=test-first test-second note=ordinary`)).toBe(`${key}=${MASK} note=ordinary`);
});

it("masks an escaped spelling of an added credential name in a URL", () => {
  expect(redact("open https://app.test/cb?authC%6Fde=test-value&page=2 now")).toBe(
    "open https://app.test/cb?authC%6Fde=%5BREDACTED%5D&page=2 now",
  );
});

it("masks an option value before four million quotes", () => {
  const tail = `"${`'"`.repeat(2_000_000)}x`;
  expect(redact(String.raw`run\n--token "'${tail}`) === String.raw`run\n--token "${MASK}${tail}`).toBe(true);
});

it.each([
  ["rising", (levels: number[]) => levels],
  ["falling", (levels: number[]) => levels.reverse()],
])("scans quotes at %s escape levels in time that grows with the length", (_name, order) => {
  const time = (length: number) => {
    const levels = order(Array.from({ length: Math.floor(Math.sqrt(2 * length)) }, (_, level) => level));
    const input = "api.key=[\n".repeat(16) + levels.map((level) => String.raw`,\t` + "\\".repeat(level) + "'x").join("");
    const start = performance.now();
    redact(input);
    return performance.now() - start;
  };
  time(50_000);
  const short = Math.min(time(50_000), time(50_000));
  // Eight times the length: twelve times the time and a fixed allowance for a busy machine.
  expect(Math.min(time(400_000), time(400_000))).toBeLessThan(12 * short + 250);
});

it.each([
  ["line-start quotes", `api.key=[\r\n${" ".repeat(300)}'te]st-secret']\n`],
  ["unmatched apostrophes", `api.key=[\n${" ".repeat(300)}'tis test-value\n]\n`],
  ["bounded original bracket scans", "api.key=[\n  'test-[value'\n]\n"],
  ["independent bracket budgets", `api.key=[\n"api key": {\n${" ".repeat(200)}`],
  ["JSON option boundaries", JSON.stringify(`run --token test-first\n${"\\".repeat(300)}\n--password test-second`) + "\n"],
  ["prefixed nested JSON", serialize(`INFO ${JSON.stringify([0, "run --token test-value\n--password test-other"])}`, 2) + "\n"],
  ["quoted shell suffixes", String.raw`INFO "run --password test\north" failed` + "\n"],
  ["earlier redaction markers", '{"state": [REDACTED], "log": "run --token test-value\\n--password test-other"}\n'],
  ["masked JSON Lines endings", `{"log":${JSON.stringify(COMMAND)},"code":1}\n`],
  ["ambiguous standalone line escapes", String.raw`sh -c "run --token test\north\really\north"` + "\n"],
  ["incomplete JSON containers", '{"log":['.repeat(32) + 'run --label "test,"\n'],
  ["overlapping escaped option words", ("--token test-word\\ ".repeat(500) + "\n")],
  ["quotes before an option", `${String.raw`\"'[(`.repeat(60)}--token ${String.raw`\"'`.repeat(60)}`],
  ["line-start strings at rising escape levels", `api.key=[${Array.from({ length: 20 }, (_, level) => `${"\\".repeat(level)}n 'test`).join("")}\n]\n`],
])("scans long inputs with %s in linear time", (_name, unit) => {
  const input = unit.repeat(Math.ceil(200_000 / unit.length));
  const start = performance.now();
  redact(input);
  expect(performance.now() - start).toBeLessThan(1_000);
});
