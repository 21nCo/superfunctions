import { describe, expect, it } from "vitest";

import { redactOAuthValue } from "../redaction.js";
import { maskCredentialSpans } from "../redaction-spans.js";

// All credential inputs are obviously fake. Values shaped like real tokens are
// assembled at runtime so no committed literal looks like a credential.
const API_KEY = "test-api-key";
const PASSWORD = "test-password";
const TOKEN = "test-token";
const CODE = "test-oauth-code";
// PEM armor lines, assembled so no committed line looks like a key block.
const pemLine = (edge: "BEGIN" | "END") => `${"-".repeat(5)}${edge} PRIVATE KEY${"-".repeat(5)}`;

describe("credential names in free text", () => {
  it.each([
    [`api.key=${API_KEY} ok`, "api.key=[REDACTED] ok"],
    [`Api-Key: ${API_KEY}`, "Api-Key: [REDACTED]"],
    [`{"api  key": "${API_KEY}", "view": "ok"}`, '{"api  key": "[REDACTED]", "view": "ok"}'],
    [`env API_KEY=${API_KEY}\nNEXT=1`, "env API_KEY=[REDACTED]\nNEXT=1"],
    [`GET /x?api.key=${API_KEY}&view=ok`, "GET /x?api.key=[REDACTED]&view=ok"],
  ])("masks %j", (input, expected) => {
    expect(redactOAuthValue(input)).toBe(expected);
  });

  it("masks names behind percent-encoded separators", () => {
    expect(redactOAuthValue(`code%3D${CODE} next`)).toBe("code%3D%5BREDACTED%5D next");
    expect(redactOAuthValue(`x %20apiKey = ${API_KEY}`)).toBe("x %20apiKey = [REDACTED]");
    expect(redactOAuthValue(`https://h.test/cb?code%3D${CODE}`)).toBe(
      "https://h.test/cb?code%3D%5BREDACTED%5D",
    );
    expect(redactOAuthValue(new URL(`https://h.test/cb?code%3D${CODE}`))).toBe(
      "https://h.test/cb?code%3D%5BREDACTED%5D",
    );
    expect(redactOAuthValue(`https://h.test/?token:${TOKEN};access_token=x`)).toBe(
      "https://h.test/?token%3A%5BREDACTED%5D%3Baccess_token=%5BREDACTED%5D",
    );
    expect(redactOAuthValue(`https://app.test/cb?redirect=https%3A%2F%2Fh.test%2Fcb%0Atoken%3D${TOKEN}`)).toBe(
      "https://app.test/cb?redirect=https%3A%2F%2Fh.test%2Fcb%0Atoken%3D%5BREDACTED%5D",
    );
    expect(redactOAuthValue(`https://api.test/x failed: token=${TOKEN} statusCode=500`)).toBe(
      "https://api.test/x%20failed:%20token=%5BREDACTED%5D%20statusCode=500",
    );
  });

  it("masks names in JSON escaped through up to four quoting levels", () => {
    let value: string = JSON.stringify({ token: TOKEN, view: "ok" });
    let expected = JSON.stringify({ token: "[REDACTED]", view: "ok" });
    for (let level = 1; level <= 4; level += 1) {
      value = JSON.stringify(value);
      expected = JSON.stringify(expected);
      expect(redactOAuthValue(value)).toBe(expected);
    }
  });

  it("keeps look-alike names and escaped letters readable", () => {
    const value = "tokenizer-v2 ready statusCode: 500 x%41authorization: visible";
    expect(redactOAuthValue(value)).toBe(value);
  });

  it("leaves the next assignment alone after a value an empty marker emptied", () => {
    expect(redactOAuthValue(`api.key= statusCode=500`, { redactionMarker: "" })).toBe("api.key= statusCode=500");
    expect(redactOAuthValue(`msg="missing api.key=" view="ok"`)).toBe('msg="missing api.key=" view="ok"');
  });

  it("masks values that look like assignments, padding or markers", () => {
    for (const [input, expected] of [
      [`api.key: ${btoa("test-api-key1")}`, "api.key: [REDACTED]"],
      [`x %20token = ${btoa("test-tokens")}`, "x %20token = [REDACTED]"],
      [`api.key = test-user:${PASSWORD}`, "api.key = [REDACTED]"],
      ["api.key=[REDACTED]test-secret", "api.key=[REDACTED]"],
      ["api.key=test-a,test-b token=a,view=ok", "api.key=[REDACTED] token=[REDACTED],view=ok"],
      [`api.key="test-first\ntest-second" x`, 'api.key="[REDACTED]" x'],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
  });
});

describe("credential command-line options", () => {
  it.each([
    [`run --token ${TOKEN} --verbose x`, "run --token [REDACTED] --verbose x"],
    [`run -password "${PASSWORD}" --repo a/b`, 'run -password "[REDACTED]" --repo a/b'],
    [`argv ["--token", "${TOKEN}", "--verbose"]`, 'argv ["--token", "[REDACTED]", "--verbose"]'],
  ])("masks %j", (input, expected) => {
    expect(redactOAuthValue(input)).toBe(expected);
  });

  it("masks quoted, escaped and pretty-printed option values whole", () => {
    for (const [input, expected] of [
      [`run "--token" "${TOKEN}" --verbose x`, 'run "--token" "[REDACTED]" --verbose x'],
      [`args="--token ${TOKEN} --verbose"`, 'args="--token [REDACTED] --verbose"'],
      [`{"args":"--token ${TOKEN}"}`, '{"args":"--token [REDACTED]"}'],
      [`["--token",\n  "${TOKEN}"]`, '["--token",\n  "[REDACTED]"]'],
      [`[\\"--token\\",\\"${TOKEN}\\"]`, '[\\"--token\\",\\"[REDACTED]\\"]'],
      ["run --password te,st)-secret --verbose x", "run --password [REDACTED] --verbose x"],
      ['run --password "my test-pass="', 'run --password "[REDACTED]"'],
      ["--token [REDACTED]test-secret", "--token [REDACTED]"],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
  });

  it("keeps other options and option-only flags", () => {
    for (const value of ["run --verbose x --repo a/b", "run --token --verbose", "run --token-file a/b"]) {
      expect(redactOAuthValue(value)).toBe(value);
    }
  });
});

describe("URL userinfo", () => {
  it("masks userinfo the URL parser does not reach", () => {
    expect(redactOAuthValue(`/cb?next=https:\\\\test-user:${PASSWORD}@host.test/&view=ok`)).toBe(
      "/cb?next=https:\\\\[REDACTED]@host.test/&view=ok",
    );
  });

  it("masks userinfo cut off at the end of the text and keeps ports and IPv6 hosts", () => {
    expect(redactOAuthValue(`fetch https://test-user:${PASSWORD}`)).toBe("fetch https://[REDACTED]");
    expect(redactOAuthValue("fetch https://host.test:8443")).toBe("fetch https://host.test:8443/");
    expect(redactOAuthValue("bound tcp://[::]")).toBe("bound tcp://[::]");
    expect(redactOAuthValue(new URL("ssh://[::1]"))).toBe("ssh://[::1]");
  });

  it("masks userinfo up to the last @", () => {
    expect(redactOAuthValue("mongodb://test-user:test@pass@h1.test:27017,h2.test:27017/db")).toBe(
      "mongodb://[REDACTED]@h1.test:27017,h2.test:27017/db",
    );
  });
});

describe("credential values", () => {
  it("masks Bearer and Basic credentials, keeping prose", () => {
    expect(redactOAuthValue("failed: Bearer test-bearer-token-1 (retry)")).toBe("failed: Bearer [REDACTED] (retry)");
    expect(redactOAuthValue(`header Basic ${btoa("test:test")}`)).toBe("header Basic [REDACTED]");
    expect(redactOAuthValue(`header Basic ${btoa("user:pass")}`)).toBe("header Basic [REDACTED]");
    expect(redactOAuthValue("x\\nBearer test-bearer-1")).toBe("x\\nBearer [REDACTED]");
    for (const prose of [
      "Basic authentication failed",
      "Server requires Basic authentication.",
      "basic end-to-end tests passed",
      "The Bearer access-token expired",
    ]) {
      expect(redactOAuthValue(prose)).toBe(prose);
    }
  });

  it("masks PEM private key bodies, closed or cut off", () => {
    const header = pemLine("BEGIN");
    const footer = pemLine("END");
    expect(redactOAuthValue([header, "test-private-key-body", footer].join("\n"))).toBe(
      [header, "[REDACTED]", footer].join("\n"),
    );
    expect(redactOAuthValue(`key ${header}\ntest-private-key-body`)).toBe(`key ${header}\n[REDACTED]`);
  });

  it("masks known token prefixes, AWS access key ids and JWTs", () => {
    const tokens = [
      "ghp_" + "testtoken".repeat(3),
      "github_pat_" + "test_token_".repeat(3),
      "glpat-" + "test-token-".repeat(2),
      "xoxb-" + "test-slack-token",
      "sk-" + "test-secret-key-".repeat(2),
      "spk_" + "test_key_".repeat(2),
      "AKIA" + "TEST".repeat(4),
      ["eyJ" + "testheader", "eyJ" + "testpayload", "test-signature"].join("."),
    ];
    expect(redactOAuthValue(`t ${tokens.join(" ")} end`)).toBe(
      `t ${tokens.map(() => "[REDACTED]").join(" ")} end`,
    );
  });
});

describe("tokens at escapes and truncation", () => {
  const token = "ghp_" + "testtoken".repeat(3);

  it("masks tokens after JSON and percent escapes", () => {
    expect(redactOAuthValue(JSON.stringify({ msg: `line\n${token}` }))).toBe('{"msg":"line\\n[REDACTED]"}');
    expect(redactOAuthValue(`https://h.test/?data=%22${token}%22`)).toBe(
      "https://h.test/?data=%22%5BREDACTED%5D%22",
    );
  });

  it("masks a token that truncation cut short", () => {
    expect(redactOAuthValue(`value ${token}`, { maxStringLength: 20 })).toBe("value [REDACTED]…");
    expect(redactOAuthValue(`https://h.test/?x=${token}`, { maxStringLength: 40 })).toBe(
      "https://h.test/?x=%5BREDACTED%5D…",
    );
  });
});

describe("structure around credential spans", () => {
  const token = "ghp_" + "testtoken".repeat(3);

  it.each([
    ['{"cmd":"run --token test-abc","level":"info","msg":"x y"}', '{"cmd":"run --token [REDACTED]","level":"info","msg":"x y"}'],
    ['Option "--token" is required', 'Option "--token" is required'],
    ['{"option":"--token","message":"missing"}', '{"option":"--token","message":"missing"}'],
    ['["--token", "--verbose"]', '["--token", "--verbose"]'],
    ['{"api.key":["test-a","test-b"],"view":"ok"}', '{"api.key":[REDACTED],"view":"ok"}'],
    ["run --password test\\ secret --verbose", "run --password [REDACTED] --verbose"],
    ["https://token:8080/ping?view=ok", "https://token:8080/ping?view=ok"],
    ["https://host.test/api.key=abc/health?view=ok", "https://host.test/api.key=%5BREDACTED%5D/health?view=ok"],
  ])("keeps the structure of %j", (input, expected) => {
    expect(redactOAuthValue(input)).toBe(expected);
  });

  it("masks object values whole when strings hold brackets", () => {
    const nested = { credentials: { user: "u", password: "te}st-secret" }, view: "ok" };
    expect(redactOAuthValue(JSON.stringify(JSON.stringify(nested)))).toBe(
      JSON.stringify(JSON.stringify({ credentials: "[REDACTED]", view: "ok" })).replace('\\"[REDACTED]\\"', "[REDACTED]"),
    );
    expect(redactOAuthValue("api.key: { value: 'te}st-secret' } ok")).toBe("api.key: [REDACTED] ok");
  });

  it("keeps slashes in URL query values and ends path values at a segment", () => {
    expect(redactOAuthValue(`https://h.test/cb?code%3D4/0A${CODE}`)).toBe("https://h.test/cb?code%3D%5BREDACTED%5D");
    expect(redactOAuthValue(new URL(`https://h.test/cb?code%3D4/0A${CODE}`))).toBe(
      "https://h.test/cb?code%3D%5BREDACTED%5D",
    );
  });

  it("treats only a numeric port after a host as a host", () => {
    expect(redactOAuthValue("//api.key: test-secret")).toBe("//api.key: [REDACTED]");
  });

  it("keeps whole shell words that hold escapes", () => {
    expect(redactOAuthValue("run --password test\\north --verbose")).toBe("run --password [REDACTED] --verbose");
  });

  it("masks later multi-line objects after an unclosed one, and ignores apostrophes in words", () => {
    expect(redactOAuthValue("api.key=[\napi.key=[\n  \"test-secret\"\n]\nfinished")).toBe(
      "api.key=[REDACTED]\napi.key=[REDACTED]\nfinished",
    );
    expect(redactOAuthValue("api.key: {\n  note: it's here\n  value: test-secret\n} ok")).toBe("api.key: [REDACTED] ok");
  });

  it("masks tokens and schemes after rejected look-alikes", () => {
    for (const [input, expected] of [
      [`task-${token}`, "task-[REDACTED]"],
      ["Bearer Bearer test-token-123", "Bearer Bearer [REDACTED]"],
      ["NotBearer Bearer test-bearer-token-1", "NotBearer Bearer [REDACTED]"],
      ["note Basic YTpi", "note Basic [REDACTED]"],
      [`note Basic ${btoa("test:test1").replace(/=+$/, "")}`, "note Basic [REDACTED]"],
      [`note Basic ${Buffer.from("test-user:café").toString("base64")}`, "note Basic [REDACTED]"],
      ["-mongodb://test-user:test-pass@h1.test:27017,h2.test:27017/db", "-mongodb://[REDACTED]@h1.test:27017,h2.test:27017/db"],
      [JSON.stringify(JSON.stringify({ msg: "a\npassword=test-pass" })), JSON.stringify(JSON.stringify({ msg: "a\npassword=[REDACTED]" }))],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
    for (const prose of ["basic username/password login failed", "basic JavaScript knowledge"]) {
      expect(redactOAuthValue(prose)).toBe(prose);
    }
  });

  it("masks a token cut short in a URL path", () => {
    expect(redactOAuthValue(new URL(`https://host.test/${token}`), { maxStringLength: 32 })).toBe(
      "https://host.test/%5BREDACTED%5D…",
    );
  });

  it("encodes markers that would break JSON strings or embedded URLs", () => {
    expect(redactOAuthValue('{"note":"Bearer testToken123"}', { redactionMarker: 'hide"this' })).toBe(
      '{"note":"Bearer hide%22this"}',
    );
    expect(redactOAuthValue(`fetch https://host.test/?debug=${token}&view=ok`, { redactionMarker: "hidden & x#" })).toBe(
      "fetch https://host.test/?debug=hidden+%26+x%23&view=ok",
    );
  });
});

describe("credential spans with caller markers", () => {
  it("uses the caller's marker, including an empty one", () => {
    expect(redactOAuthValue(`api.key=${API_KEY} --token ${TOKEN}`, { redactionMarker: "[redacted]" })).toBe(
      "api.key=[redacted] --token [redacted]",
    );
    expect(redactOAuthValue(`api.key=${API_KEY} --token ${TOKEN}`, { redactionMarker: "" })).toBe(
      "api.key= --token ",
    );
  });

  it("does not mask a marker with spaces twice", () => {
    expect(redactOAuthValue(`api.key=${API_KEY}`, { redactionMarker: "[hidden value]" })).toBe(
      "api.key=[hidden value]",
    );
  });

  it("does not rescan or nest markers from earlier passes", () => {
    for (const marker of ["<secret:redacted>", "[token: hidden]", "[Bearer token-removed]"]) {
      expect(redactOAuthValue('password=abc token="test-token"', { redactionMarker: marker })).toBe(
        `password=${marker} token="${marker}"`,
      );
    }
  });

  it("masks values that only start with the marker", () => {
    expect(redactOAuthValue("api.key=xyz-test", { redactionMarker: "x" })).toBe("api.key=x");
    expect(redactOAuthValue("api.key=hidden-test-secret", { redactionMarker: "hidden" })).toBe("api.key=hidden");
  });

  it("keeps quoted and URL structure intact with markers holding quotes or &", () => {
    expect(redactOAuthValue('{"api.key":"test-token","view":"ok"}', { redactionMarker: 'hidden " value' })).toBe(
      '{"api.key":"hidden+%22+value","view":"ok"}',
    );
    expect(redactOAuthValue(`https://host.test/?debug=ghp_${"testtoken".repeat(3)}&view=ok`, {
      redactionMarker: "hidden & value",
    })).toBe("https://host.test/?debug=hidden+%26+value&view=ok");
  });

  it("masks spans in strings nested in objects, arrays and errors", () => {
    expect(redactOAuthValue([`api.key=${API_KEY}`, { msg: "Bearer test-bearer-token-1" }])).toEqual([
      "api.key=[REDACTED]",
      { msg: "Bearer [REDACTED]" },
    ]);
    expect(redactOAuthValue(new Error(`boom --token ${TOKEN}`))).toMatchObject({
      message: "boom --token [REDACTED]",
    });
  });
});

describe("credential span pass", () => {
  const context = {
    marker: "",
    encodedMarker: "",
    isCredentialKey: (key: string) => /token|key|password|code/i.test(key),
  };

  it("only removes text: with an empty marker the output is a subsequence of the input", () => {
    const pieces = [
      "api.key=", "--token ", '"', '\\"', "\\\\\\\"", ":", " ", "%3D", "%20", "&", "x", "Bearer ",
      "https://", "u:p", "@", "\n", pemLine("BEGIN"), "eyJabcd.", "ghp_", "a".repeat(24),
    ];
    let seed = 7;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed;
    };
    for (let round = 0; round < 2_000; round += 1) {
      let input = "";
      const length = next() % 24;
      for (let index = 0; index < length; index += 1) input += pieces[next() % pieces.length];
      expect(isSubsequence(maskCredentialSpans(input, context), input)).toBe(true);
    }
  });

  it.each([
    ["names", "api.key=x "],
    ["spaced quoted names", '"api  key": "x", '],
    ["unclosed escaped values", 'token:\\\\\\"x\\" '],
    ["options", "--token x "],
    ["JSON argv", '"--token", '],
    ["userinfo", "https://u:p@"],
    ["cut-off userinfo", "a://b:c "],
    ["Bearer runs", "Bearer "],
    ["Bearer periods", "Bearer ......."],
    ["bracket values", 'api.key=[{"a":'],
    ["unclosed bracket lines", "api.key=[\n"],
    ["closed bracket values", "api.key={} "],
    ["quoted option names", '"--token" "x" '],
    ["JWT look-alikes", "eyJ-"],
    ["PEM headers", pemLine("BEGIN")],
    ["encoded separators", "%20token%3D"],
    ["open quotes", 'token="'],
  ])("scans long %s in linear time", (_name, unit) => {
    const value = unit.repeat(Math.ceil(200_000 / unit.length));
    const started = performance.now();
    maskCredentialSpans(value, { ...context, marker: "[REDACTED]", encodedMarker: "%5BREDACTED%5D" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

function isSubsequence(candidate: string, source: string): boolean {
  let index = 0;
  for (const char of source) {
    if (index < candidate.length && candidate[index] === char) index += 1;
  }
  return index === candidate.length;
}
