import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { redactOAuthValue } from "../redaction.js";
import { OAuthCoreError } from "../state.js";

// All credential inputs are obviously fake fixture values.
const LINK = "test-link-token";
const CODE = "test-oauth-code";
const STATE = "test-state";

/**
 * An absolute URL with userinfo, joined at runtime so no committed literal has
 * a complete scheme, user, password and host shape (owner fixture rule 2026-11-18).
 */
// Joined at runtime so no committed literal reads as URL userinfo.
const AT = "@";

function withUserinfo(scheme: string, user: string, password: string, rest: string): string {
  return [scheme, [user, password].join(":"), "@", rest].join("");
}

describe("relative URL fragments", () => {
  it("redacts a token in the fragment of a relative URL", () => {
    expect(redactOAuthValue(`/share#token=${LINK}`)).toBe("/share#token=[REDACTED]");
  });

  it("removes the fragment of an absolute URL with a query", () => {
    expect(redactOAuthValue(`https://app.test/share?id=1#token=${LINK}`)).toBe(
      "https://app.test/share?id=1",
    );
  });

  it("redacts every credential in a relative URL fragment", () => {
    expect(redactOAuthValue(`/cb#access_token=${LINK}&state=${STATE}`)).toBe(
      "/cb#access_token=[REDACTED]&state=[REDACTED]",
    );
  });

  it("redacts fragment credentials after a non-credential query value", () => {
    expect(redactOAuthValue(`/x?a=1#access_token=${LINK}&state=${STATE}`)).toBe(
      "/x?a=1#access_token=[REDACTED]&state=[REDACTED]",
    );
  });

  it("redacts a hash-route callback fragment", () => {
    expect(redactOAuthValue(`/#/callback?code=${CODE}&state=${STATE}&view=ok`)).toBe(
      "/#/callback?code=[REDACTED]&state=[REDACTED]&view=ok",
    );
  });

  it("keeps free-text redaction of the path and of non-form parameters", () => {
    expect(redactOAuthValue(`/share/token=${LINK}?view=ok`)).toBe("/share/token=[REDACTED]?view=ok");
    expect(redactOAuthValue(`/reset;token=${LINK}?next=/`)).toBe("/reset;token=[REDACTED]?next=/");
    expect(redactOAuthValue(`/x?token:${LINK}`)).toBe("/x?token:[REDACTED]");
    expect(redactOAuthValue(`/x?view=ok&token:${LINK}=1#tab=1&token:${LINK}`)).toBe(
      "/x?view=ok&token:[REDACTED]",
    );
    expect(redactOAuthValue(`/go/${withUserinfo("https://", "test-user", LINK, "host.test/?x=1")}`)).toBe("/go/https://host.test/?x=1");
  });

  it("removes a fragment that is not key=value pairs", () => {
    expect(redactOAuthValue(`/share#${LINK}`)).toBe("/share");
    expect(redactOAuthValue(`/share#${LINK}?ref=x`)).toBe("/share");
  });

  it("masks a fragment credential value that contains ?", () => {
    expect(redactOAuthValue(`/cb#token=${LINK}?test-token-suffix&state=${STATE}`)).toBe(
      "/cb#token=[REDACTED]&state=[REDACTED]",
    );
  });

  it("redacts a hashbang-route callback fragment", () => {
    expect(redactOAuthValue(`/#!/callback?code=${CODE}`)).toBe("/#!/callback?code=[REDACTED]");
  });

  it("removes userinfo of an absolute URL inside a relative URL query", () => {
    expect(redactOAuthValue(`/cb?redirect=${withUserinfo("https://", "test-user", LINK, "host.test/?code=x")}`)).toBe(
      "/cb?redirect=https://host.test/?code=%5BREDACTED%5D",
    );
    expect(redactOAuthValue(`/cb?${withUserinfo("https://", "test-user", LINK, "host.test")}`)).toBe("/cb?https://host.test/");
  });

  it("removes embedded URL userinfo holding a raw & before splitting a relative URL", () => {
    const url = (rest: string) => withUserinfo("https://", "test-user", "test-left&test-right", rest);
    for (const [input, expected] of [
      [`/cb?next=${url("host.test/")}&view=ok`, "/cb?next=https://host.test/&view=ok"],
      [
        `/cb#next=${withUserinfo("https://", "test-user", "test-left&test-right=one", "host.test/")}&view=ok`,
        "/cb#next=https://host.test/&view=ok",
      ],
      [`/cb?${url("host.test/")}`, "/cb?https://host.test/"],
      [`/cb#/r?next=${url("host.test/")}&view=ok`, "/cb#/r?next=https://host.test/&view=ok"],
      [
        `/cb?next=${withUserinfo("https://", "test-user", "test-left@test-right", "host.test/")}&view=ok`,
        "/cb?next=https://host.test/&view=ok",
      ],
      [`/cb?next=${url("host.test/")}&code=${CODE}`, "/cb?next=https://host.test/&code=[REDACTED]"],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
  });

  it("removes userinfo after a one-slash special scheme in a relative URL", () => {
    // A special scheme with one slash before userinfo has an authority, as
    // the URL parser reads it.
    const url = (scheme: string) =>
      withUserinfo(scheme, "test-user", "test-left&test-right", "host.test/");
    for (const [input, expected] of [
      [`/cb?next=${url("https:/")}&view=ok`, "/cb?next=https://host.test/&view=ok"],
      [`/cb#next=${url("https:/")}&view=ok`, "/cb#next=https://host.test/&view=ok"],
      [`/cb#/r?next=${url("https:/")}&view=ok`, "/cb#/r?next=https://host.test/&view=ok"],
      [`/cb?next=${url("HTTPS:/")}&view=ok`, "/cb?next=https://host.test/&view=ok"],
      [`/cb?next=${url("wss:/")}&code=${CODE}`, "/cb?next=wss://host.test/&code=[REDACTED]"],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
    // A non-special scheme has no authority after one slash: its path is kept.
    expect(redactOAuthValue("/cb?x=a:/b@c&view=ok")).toBe("/cb?x=a:/b@c&view=ok");
  });

  it("removes userinfo after any slash count of a special scheme, at a scheme boundary only", () => {
    const url = (scheme: string) =>
      withUserinfo(scheme, "test-user", "test-left&test-right", "host.test/");
    for (const [input, expected] of [
      [`/cb?next=${url("https:///")}&view=ok`, "/cb?next=https://host.test/&view=ok"],
      [`/cb#next=${url("https:///")}&view=ok`, "/cb#next=https://host.test/&view=ok"],
      [`/cb#/r?next=${url("https:///")}&view=ok`, "/cb#/r?next=https://host.test/&view=ok"],
      [`/cb?next=${url("https:////")}&view=ok`, "/cb?next=https://host.test/&view=ok"],
      [`/cb?next=${url("HTTPS:///")}&view=ok`, "/cb?next=https://host.test/&view=ok"],
      [`/cb?next=${url("wss:///")}&code=${CODE}`, "/cb?next=wss://host.test/&code=[REDACTED]"],
      [`/cb#next=${url("wss:////")}&code=${CODE}`, "/cb#next=wss://host.test/&code=[REDACTED]"],
      [`/cb?next=${url("custom://")}&view=ok`, "/cb?next=custom://host.test/&view=ok"],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
    // A scheme starts at the run start or after `+`, `.` or `-`, as at base.
    for (const kept of [
      "/cb?x=demo-https:/b@c&view=ok",
      "/cb?x=a.https:/b@c&view=ok",
      "/cb?x=1https:/b@c&view=ok",
      "/cb?x=1https://b@c&view=ok",
      "1https:/b@c",
      "see 1https:/b",
    ]) {
      expect(redactOAuthValue(kept)).toBe(kept);
    }
    expect(redactOAuthValue("see 2.https:/b@c x")).toBe("see 2.https://c/ x");
  });

  it("decodes a relative URL parameter after masking a credential beside it", () => {
    expect(redactOAuthValue(`/x?r=%2Fshare%23token%3D${LINK},code=${CODE}`)).toBe(
      "/x?r=%2Fshare%23token%3D%5BREDACTED%5D",
    );
  });

  it("masks a quoted credential in a relative URL whole before reading URL delimiters", () => {
    for (const [input, expected] of [
      ['/cb?token="test-left&view=test-right"&next=ok', "/cb?token=[REDACTED]&next=ok"],
      ['/x?token="test-left&test-right"', "/x?token=[REDACTED]"],
      ['/cb#token="test-left&view=test-right"', "/cb#token=[REDACTED]"],
      [`/x?token="test-left#test-right"&code=${CODE}`, "/x?token=[REDACTED]&code=[REDACTED]"],
      [`/p;token="test-left?test-right"/x?code=${CODE}`, '/p;token="[REDACTED]"/x?code=[REDACTED]'],
      [`/#/cb?state='test-left&test-right'&code=${CODE}`, "/#/cb?state=[REDACTED]&code=[REDACTED]"],
      ['/x?token="test-left&test-right', "/x?token=[REDACTED]"],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
  });

  it("redacts relative URLs held in object fields", () => {
    expect(redactOAuthValue({ returnTo: `/share#token=${LINK}`, page: "/docs?tab=api" })).toEqual({
      returnTo: "/share#token=[REDACTED]",
      page: "/docs?tab=api",
    });
  });
});

describe("encoded redirect values", () => {
  const singleEncoded = `%2Fshare%23token%3D${LINK}`;
  const doubleEncoded = `%252Fshare%2523token%253D${LINK}`;

  it("redacts a token inside a percent-encoded redirect value", () => {
    expect(redactOAuthValue(`https://app.test/cb?redirect=${singleEncoded}`)).toBe(
      "https://app.test/cb?redirect=%2Fshare%23token%3D%5BREDACTED%5D",
    );
  });

  it("redacts a token inside a double-encoded redirect value", () => {
    expect(redactOAuthValue(`https://app.test/cb?redirect=${doubleEncoded}`)).toBe(
      "https://app.test/cb?redirect=%252Fshare%2523token%253D%255BREDACTED%255D",
    );
  });

  it("redacts encoded redirect values of URL objects and relative URLs", () => {
    expect(redactOAuthValue(new URL(`https://app.test/cb?redirect=${singleEncoded}`))).toBe(
      "https://app.test/cb?redirect=%2Fshare%23token%3D%5BREDACTED%5D",
    );
    expect(redactOAuthValue(`/cb?redirect=${doubleEncoded}&view=ok`)).toBe(
      "/cb?redirect=%252Fshare%2523token%253D%255BREDACTED%255D&view=ok",
    );
  });

  it("decodes no more than two layers", () => {
    const tripleEncoded = `https://app.test/cb?redirect=%25252Fshare%252523token%25253D${LINK}`;
    expect(redactOAuthValue(tripleEncoded)).toBe(tripleEncoded);
  });

  it("examines the decoded layer after masking a credential in the outer layer", () => {
    expect(redactOAuthValue(`https://app.test/cb?redirect=${doubleEncoded}%26state%3D${STATE}`)).toBe(
      "https://app.test/cb?redirect=%252Fshare%2523token%253D%255BREDACTED%255D%2526state%253D%255BREDACTED%255D",
    );
  });

  it("decodes the valid escapes of a value with a malformed or non-UTF-8 escape", () => {
    expect(redactOAuthValue(`https://app.test/cb?redirect=${doubleEncoded}%25E9`)).toBe(
      "https://app.test/cb?redirect=%252Fshare%2523token%253D%255BREDACTED%255D",
    );
    expect(redactOAuthValue(`/cb?redirect=${singleEncoded}%E9`)).toBe(
      "/cb?redirect=%2Fshare%23token%3D%5BREDACTED%5D",
    );
    expect(redactOAuthValue(`/cb?r=%E9%80token%3D${LINK}`)).toBe(
      "/cb?r=%EF%BF%BD%EF%BF%BDtoken%3D%5BREDACTED%5D",
    );
  });

  it("counts relative URL form decoding against the two-layer budget", () => {
    const value = `https://app.test/cb?redirect=%252Fshare%253Fview%253Dtoken%25253D${LINK}`;
    expect(redactOAuthValue(value)).toBe(value);
  });

  it("scans the query of a URL found at the last layer without decoding it", () => {
    expect(redactOAuthValue(
      "https://app.test/cb?redirect=https%253A%252F%252Fh.test%252F%253Fcode%253Dx%2526view%253Dok",
    )).toBe(
      "https://app.test/cb?redirect=https%253A%252F%252Fh.test%252F%253Fcode%253D%255BREDACTED%255D%2526view%253Dok",
    );
  });

  it("keeps the spelling of a nested redirect URL that needs no redaction", () => {
    const value = "https://app.test/cb?redirect=https://app.test&view=ok";
    expect(redactOAuthValue(value)).toBe(value);
  });
});

describe("code and camelCase credential keys", () => {
  it("redacts code and camelCase credential fields", () => {
    expect(redactOAuthValue({
      code: CODE,
      oauthCode: CODE,
      oauthState: STATE,
      authToken: LINK,
      accessToken: LINK,
      refreshToken: LINK,
      idToken: LINK,
      linkToken: LINK,
    })).toEqual({
      code: "[REDACTED]",
      oauthCode: "[REDACTED]",
      oauthState: "[REDACTED]",
      authToken: "[REDACTED]",
      accessToken: "[REDACTED]",
      refreshToken: "[REDACTED]",
      idToken: "[REDACTED]",
      linkToken: "[REDACTED]",
    });
  });

  it("keeps non-credential look-alike fields", () => {
    const value = { statusCode: 500, errorCode: "E_TEST", postcode: "00000", encode: "utf8" };
    expect(redactOAuthValue(value)).toEqual(value);
  });

  it("redacts camelCase credential keys in key=value text", () => {
    expect(redactOAuthValue(`oauthCode=${CODE} statusCode=500`)).toBe(
      "oauthCode=[REDACTED] statusCode=500",
    );
    expect(redactOAuthValue(`code=${CODE} errorCode=E_TEST postcode=00000 encode=utf8`)).toBe(
      "code=[REDACTED] errorCode=E_TEST postcode=00000 encode=utf8",
    );
  });

  it("scans past a public value to the credential assignments after it", () => {
    expect(redactOAuthValue(`view=ok&linkToken=${LINK}`)).toBe("view=ok&linkToken=[REDACTED]");
    expect(redactOAuthValue(`statusCode= oauthCode=${CODE}`)).toBe("statusCode= oauthCode=[REDACTED]");
  });

  it("masks a whole credential value that contains & or #", () => {
    expect(redactOAuthValue("password=p&ss=word token=abc#x:y")).toBe(
      "password=[REDACTED] token=[REDACTED]",
    );
  });

  it("does not end a credential value at a digit- or punctuation-led key", () => {
    for (const value of [
      `token=${LINK};0=test-token-suffix`,
      "password=test-password,123=test-tail",
      "password=correct horse 9:battery",
      `token=${LINK};_=test-token-suffix`,
      `token=${LINK} -word=test-token-suffix`,
    ]) {
      expect(redactOAuthValue(value)).toBe(`${value.slice(0, value.indexOf("=") + 1)}[REDACTED]`);
    }
  });

  it("masks credential assignments in the path of an absolute URL", () => {
    expect(redactOAuthValue(`see https://app.test/reset;token=${LINK}`)).toBe(
      "see https://app.test/reset;token=[REDACTED]",
    );
    expect(redactOAuthValue(`failed at https://app.test/path;token=${LINK}`)).toBe(
      "failed at https://app.test/path;token=[REDACTED]",
    );
    expect(redactOAuthValue(`https://app.test/reset;token=${LINK}`)).toBe(
      "https://app.test/reset;token=[REDACTED]",
    );
  });

  it("masks credential assignments in the host of an absolute URL", () => {
    // `;` and `=` are host code points, so the assignment stays in the host.
    // In text, its value runs on as it does without the URL.
    expect(redactOAuthValue(`see https://h.test;token=${LINK}/p`)).toBe(
      "see https://h.test;token=[REDACTED]",
    );
    expect(redactOAuthValue(`https://h.test;token=${LINK}/p?view=ok`)).toBe(
      "https://h.test;token=[REDACTED]/p?view=ok",
    );
    expect(redactOAuthValue(new URL(`https://h.test;token=${LINK}:8443/p`))).toBe(
      "https://h.test;token=[REDACTED]:8443/p",
    );
  });

  it("masks every assignment an embedded URL holds as text redaction does", () => {
    // Shapes whose credential the text scan masks without the URL: a query
    // key joined by `;` or `,`, the path, the host and a credential-key scheme.
    for (const [input, expected] of [
      [`see https://app.test/?view;state=${STATE}`, "see https://app.test/?view;state=[REDACTED]"],
      [
        "see https://app.test/?foo;pkce_verifier=test-pkce-verifier",
        "see https://app.test/?foo;pkce_verifier=[REDACTED]",
      ],
      [
        `see https://app.test/?view;state=${STATE}&token=${LINK}`,
        "see https://app.test/?view;state=[REDACTED]",
      ],
      [`see https://app.test/?a=1,token=${LINK}`, "see https://app.test/?a=1,token=[REDACTED]"],
      [`see https://app.test/p,code=${CODE}`, "see https://app.test/p,code=[REDACTED]"],
      [`see https://h.test;token=${LINK}/p`, "see https://h.test;token=[REDACTED]"],
      [`user=bob token:/${LINK}`, "user=bob token:[REDACTED]"],
      ["x.password:/test-password", "x.password:[REDACTED]"],
      [`code:/${CODE}`, "code:[REDACTED]"],
      [`https://app.test/?view;state=${STATE}`, "https://app.test/?view;state=[REDACTED]"],
      [`/x?r=https://h.test/?view;state=${STATE}`, "/x?r=https://h.test/?view;state=[REDACTED]"],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
    expect(redactOAuthValue(new URL(`https://app.test/?view;state=${STATE}`))).toBe(
      "https://app.test/?view;state=[REDACTED]",
    );
  });

  it("masks a credential value that follows the URL holding its key", () => {
    expect(redactOAuthValue(`see https://app.test/?a=1&token: ${LINK}`)).toBe(
      "see https://app.test/?a=1&token:[REDACTED]",
    );
    expect(redactOAuthValue("see https://app.test/?pkce_verifier = test-pkce-verifier")).toBe(
      "see https://app.test/?pkce_verifier=%5BREDACTED%5D = [REDACTED]",
    );
    expect(redactOAuthValue(`see https://app.test/cb?x=1&access_token= "${LINK}" done`)).toBe(
      'see https://app.test/cb?x=1&access_token=%5BREDACTED%5D "[REDACTED]" done',
    );
    expect(
      redactOAuthValue(`see https://app.test/cb?redirect=%2Fx%3Fstate=${STATE}/a,token: ${LINK}`),
    ).toBe("see https://app.test/cb?redirect=%2Fx%3Fstate%3D%5BREDACTED%5D [REDACTED]");
  });

  it("keeps the text after an embedded URL with credentials", () => {
    expect(
      redactOAuthValue(`GET https://app.test/cb?code=${CODE}&state=${STATE}&view=ok 302 in 5 ms`),
    ).toBe("GET https://app.test/cb?code=%5BREDACTED%5D&state=%5BREDACTED%5D&view=ok 302 in 5 ms");
  });

  it("masks a credential keyed inside a query parameter key beside a redacted value", () => {
    for (const [input, expected] of [
      [
        `see https://app.test/?view;state=${STATE},token=${LINK}`,
        "see https://app.test/?view;state=[REDACTED],token=[REDACTED]",
      ],
      [
        `see https://app.test/cb?view;state=${STATE}%26code%3D${CODE}`,
        "see https://app.test/cb?view;state=[REDACTED]",
      ],
      [
        `see https://app.test/?view;state=${STATE}%26r%3D%252Fx%2523token%253D${LINK}`,
        "see https://app.test/?view;state=[REDACTED]",
      ],
      [
        `see https://h.test/?tag;token:test-hidden-value=code=${CODE}&view=ok`,
        "see https://h.test/?tag;token:[REDACTED]",
      ],
      [
        `https://app.test/?view;state=${STATE},code=${CODE}`,
        "https://app.test/?view;state=[REDACTED],code=[REDACTED]",
      ],
      [
        `https://h.test/?tag;token:test-hidden-value=code=${CODE}&view=ok`,
        "https://h.test/?tag;token:[REDACTED]&view=ok",
      ],
      [`https://app.test/?1-state=${STATE}&view=ok`, "https://app.test/?1-state=%5BREDACTED%5D&view=ok"],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
    expect(
      redactOAuthValue(new URL(`https://h.test/?tag;token:test-hidden-value=code=${CODE}&view=ok`)),
    ).toBe("https://h.test/?tag;token:[REDACTED]&view=ok");
  });

  it("continues a credential value from inside an embedded URL past the URL end", () => {
    for (const [input, expected] of [
      [
        "see https://h.test/p;token=test-first test-hidden-value public=ok",
        "see https://h.test/p;token=[REDACTED] public=ok",
      ],
      ["see https://h.test;token=test-first test-hidden-value", "see https://h.test;token=[REDACTED]"],
      [
        "see https://h.test/?view;state=test-first test-hidden-value public=ok",
        "see https://h.test/?view;state=[REDACTED] public=ok",
      ],
      [
        "see https://h.test/p?x=1#y;token=test-first test-hidden-value public=ok",
        "see https://h.test/p?x=1 [REDACTED] public=ok",
      ],
      [
        "see https://app.test/cb?redirect=%2Fx%3FauthToken%3Dtest-first/a,token=test-second test-hidden-value",
        "see https://app.test/cb?redirect=%2Fx%3FauthToken%3D%5BREDACTED%5D [REDACTED]",
      ],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
  });

  it("masks text glued to the closing quote of a credential value", () => {
    // The quote that "closes" each value below opens the next one.
    for (const [input, expected] of [
      ["x_token='test-a; session = test-b_authToken='test-hidden-value", "x_token='[REDACTED]'"],
      ['token="test-a"test-hidden-value ok=1', 'token="[REDACTED]" ok=1'],
      ['my-token="test-a, oauth_state="test-hidden-value&view=x"', 'my-token="[REDACTED]"'],
      // A credential key glued to the quote is masked on its own.
      ['token="test-a"=test-b+authToken = test-hidden-value', 'token="[REDACTED]"authToken = [REDACTED]'],
      // Punctuation after a closing quote is not glued to it.
      ['{"token":"test-a","x":1}', '{"token":"[REDACTED]","x":1}'],
      ['password="test-password".', 'password="[REDACTED]".'],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
  });

  it("reads a key run that starts with digits from its first letter after a -", () => {
    expect(redactOAuthValue(`auth record 1-state=${STATE} statusCode=500`)).toBe(
      "auth record 1-state=[REDACTED] statusCode=500",
    );
    expect(redactOAuthValue(`2-authorization_code=${CODE}`)).toBe("2-authorization_code=[REDACTED]");
    expect(redactOAuthValue("3-pkce_verifier=test-pkce-verifier")).toBe("3-pkce_verifier=[REDACTED]");
    expect(redactOAuthValue(`1a-state=${STATE} error-code=E_TEST x-state=1`)).toBe(
      "1a-state=[REDACTED] error-code=E_TEST x-state=1",
    );
  });

  it("does not read secret-keyed fields", () => {
    const read: string[] = [];
    const value = {};
    for (const key of ["token", "password", "accessToken"]) {
      Object.defineProperty(value, key, {
        enumerable: true,
        get() {
          read.push(key);
          throw new Error("secret getter read");
        },
      });
    }
    expect(redactOAuthValue(value)).toEqual({
      token: "[REDACTED]",
      password: "[REDACTED]",
      accessToken: "[REDACTED]",
    });
    expect(read).toEqual([]);
  });

  it("reads a code field once and emits the value it classified", () => {
    let reads = 0;
    const value = {
      get code() {
        reads += 1;
        return reads === 1 ? 401 : CODE;
      },
    };
    expect(redactOAuthValue(value)).toEqual({ code: 401 });
    expect(reads).toBe(1);
  });

  it("never trusts or reads a Symbol.toStringTag when classifying errors", () => {
    expect(redactOAuthValue({ code: CODE, [Symbol.toStringTag]: "Error" })).toEqual({
      code: "[REDACTED]",
    });
    let tagReads = 0;
    const withThrowingTag = <T extends object>(value: T): T =>
      Object.defineProperty(value, Symbol.toStringTag, {
        get() {
          tagReads += 1;
          throw new Error("tag getter read");
        },
      });
    expect(redactOAuthValue(withThrowingTag({ token: LINK }))).toEqual({ token: "[REDACTED]" });
    expect(redactOAuthValue(withThrowingTag({ token: LINK, code: CODE }))).toEqual({
      token: "[REDACTED]",
      code: "[REDACTED]",
    });
    expect(tagReads).toBe(0);
  });

  it("masks the code of a record that only inherits from Error.prototype", () => {
    // Only the error brand marks a diagnostic code, in every realm.
    const created = Object.assign(Object.create(Error.prototype) as object, { code: CODE });
    expect(redactOAuthValue(created)).toMatchObject({ code: "[REDACTED]" });
    const reparented = Object.setPrototypeOf({ code: CODE }, Error.prototype) as object;
    expect(redactOAuthValue(reparented)).toMatchObject({ code: "[REDACTED]" });
    const foreign: unknown = runInNewContext(
      `Object.assign(Object.create(Error.prototype), { code: ${JSON.stringify(CODE)} })`,
    );
    expect(redactOAuthValue(foreign)).toMatchObject({ code: "[REDACTED]" });
  });

  it("keeps the code of an Error from another realm", () => {
    const error: unknown = runInNewContext(
      'Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" })',
    );
    expect(redactOAuthValue(error)).toMatchObject({ code: "ECONNREFUSED" });
    expect(redactOAuthValue({ code: CODE })).toEqual({ code: "[REDACTED]" });
  });

  it("keeps diagnostic error codes and numeric codes", () => {
    expect(redactOAuthValue(new OAuthCoreError("OAUTH_STATE_INVALID", "state rejected")))
      .toMatchObject({ code: "OAUTH_STATE_INVALID", status: 400 });
    expect(redactOAuthValue(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" })))
      .toMatchObject({ code: "ECONNREFUSED" });
    expect(redactOAuthValue({ code: 401, detail: { code: CODE } })).toEqual({
      code: 401,
      detail: { code: "[REDACTED]" },
    });
    expect(redactOAuthValue(new Map([["code", CODE]]))).toEqual({
      type: "Map",
      entries: [["code", "[REDACTED]"]],
    });
  });
});

describe("URL parse paths mask no less than free text", () => {
  it("masks the text a URL parser glues onto a URL after whitespace", () => {
    for (const [separator, glued] of [["\n", ""], [" ", "%20"], ["\t", ""], ["\r\n", ""]]) {
      expect(redactOAuthValue(`https://app.test/cb${separator}code=${CODE} statusCode=500`)).toBe(
        `https://app.test/cb${glued}code=[REDACTED]%20statusCode=500`,
      );
    }
    expect(redactOAuthValue(`https://app.test/cb?code=${CODE}&view=ok\n`)).toBe(
      "https://app.test/cb?code=%5BREDACTED%5D&view=ok",
    );
    // The parser reads everything after `#` as the fragment and drops it.
    expect(redactOAuthValue("https://app.test/cb#foo=test-left-1a-state = test-right")).toBe(
      "https://app.test/cb",
    );
    const redirect = encodeURIComponent(`https://h.test/cb\ntoken=${LINK}`);
    expect(redactOAuthValue(`https://app.test/cb?redirect=${redirect}`)).toBe(
      "https://app.test/cb?redirect=https%3A%2F%2Fh.test%2Fcb%0Atoken%3D%5BREDACTED%5D",
    );
  });

  it("masks a quoted credential under an escaped key whole", () => {
    for (const key of ["%74oken", "o%61uthCode", "access%5Ftoken", "Token"]) {
      expect(redactOAuthValue(`/cb?${key}="test-left&test-right"&view=ok`)).toBe(
        `/cb?${key}=[REDACTED]&view=ok`,
      );
    }
    expect(redactOAuthValue("/cb#%63ode='test-left&test-right'&view=ok")).toBe(
      "/cb#%63ode=[REDACTED]&view=ok",
    );
    expect(redactOAuthValue('https://app.test/cb?%74oken="test-left&test-right"&view=ok')).toBe(
      "https://app.test/cb?%74oken=%5BREDACTED%5D&view=ok",
    );
  });

  it("removes embedded userinfo from an absolute query before splitting it", () => {
    const next = withUserinfo("https://", "test-user", "test-left&test-right", "host.test/");
    for (const prefix of ["", "see "]) {
      expect(redactOAuthValue(`${prefix}https://app.test/cb?next=${next}&view=ok&code=${CODE}`)).toBe(
        `${prefix}https://app.test/cb?next=https://host.test/&view=ok&code=%5BREDACTED%5D`,
      );
    }
    expect(redactOAuthValue(new URL(`https://app.test/cb?next=${next}&view=ok`))).toBe(
      "https://app.test/cb?next=https://host.test/&view=ok",
    );
  });

  it("keeps the public text after a URL whose fragment held an authorization", () => {
    for (const key of ["authorization", "proxy-authorization"]) {
      expect(redactOAuthValue(`see https://app.test/#${key}=${LINK} statusCode=500`)).toBe(
        "see https://app.test/ statusCode=500",
      );
    }
    expect(redactOAuthValue("see https://app.test/#authorization=Basic test-left test-right")).toBe(
      "see https://app.test/ [REDACTED]",
    );
    expect(redactOAuthValue(`authorization: Basic ${LINK} https://h.test/x test-right\nstatusCode=500`))
      .toBe("authorization: [REDACTED]\nstatusCode=500");
  });

  it("masks an authorization scheme's parameters after a URL whose fragment named it", () => {
    expect(redactOAuthValue('see https://app.test/#authorization=Digest username="test-user", response="test-proof"'))
      .toBe("see https://app.test/ [REDACTED]");
    expect(redactOAuthValue(
      "see https://app.test/#proxy-authorization=AWS4-HMAC-SHA256 Credential=test-user/x, Signature=test-proof\nstatusCode=500",
    )).toBe("see https://app.test/ [REDACTED]\nstatusCode=500");
  });

  it("removes userinfo with whitespace in its password from a whole URL", () => {
    for (const password of ["test-left test-right", "test-left\ttest-right"]) {
      const url = withUserinfo("https://", "test-user", password, "host.test/");
      expect(redactOAuthValue(url)).toBe("https://host.test/");
      expect(redactOAuthValue(`https://app.test/cb?redirect=${encodeURIComponent(url)}`)).toBe(
        "https://app.test/cb?redirect=https%3A%2F%2Fhost.test%2F",
      );
      expect(redactOAuthValue(`${url}cb code=${CODE} statusCode=500`)).toBe(
        "https://host.test/cb%20code=[REDACTED]%20statusCode=500",
      );
    }
  });

  it("keeps a credential key run inside a longer quoted parameter key masked", () => {
    expect(redactOAuthValue('/cb?status+state="test-left&test-right"&view=ok')).toBe(
      '/cb?status+state="[REDACTED]"&view=ok',
    );
    const redirect = encodeURIComponent('/cb?status+state="test-left&test-right"&view=ok');
    expect(redactOAuthValue(`https://app.test/cb?redirect=${redirect}`)).toBe(
      "https://app.test/cb?redirect=%2Fcb%3Fstatus%2Bstate%3D%22%5BREDACTED%5D%22%26view%3Dok",
    );
  });

  it("masks a quoted credential under an escaped key in an embedded URL", () => {
    for (const value of [
      'https://app.test/cb?%74oken="test-left&test-right"&view=ok ',
      'see https://app.test/cb?%74oken="test-left&test-right"&view=ok',
    ]) {
      const redacted = redactOAuthValue(value) as string;
      expect(redacted).not.toContain("test-left");
      expect(redacted).not.toContain("test-right");
      expect(redacted).toContain("&view=ok");
    }
  });

  it("removes the whole userinfo and keeps public parameters around glued text", () => {
    expect(redactOAuthValue(withUserinfo("https://", "test-user", "test-left token=test-right", "host.test/")))
      .toBe("https://host.test/");
    expect(redactOAuthValue(`https://app.test/cb?\ncode=${CODE}&view=ok`)).toBe(
      "https://app.test/cb?code=[REDACTED]&view=ok",
    );
    for (const [user, password] of [["test-user", "123&test-right"], ["test-left&test-right", "test-password"]]) {
      const next = withUserinfo("https://", user, password, "host.test/");
      expect(redactOAuthValue(`/cb?next=${next}&view=ok`)).toBe("/cb?next=https://host.test/&view=ok");
    }
  });

  it("masks an authorization scheme named before another fragment parameter", () => {
    for (const scheme of ["Digest&view=ok", "%44igest"]) {
      expect(redactOAuthValue(`see https://app.test/#authorization=${scheme} username="test-user", response="test-proof"`))
        .toBe("see https://app.test/ [REDACTED]");
    }
  });

  it("masks a quoted credential after whitespace and in a URL object", () => {
    const redacted = redactOAuthValue('see https://app.test/cb?%74oken= "test-left&test-right"&view=ok') as string;
    expect(redacted).not.toMatch(/test-left|test-right/);
    expect(redacted).toContain("&view=ok");
    for (const quoted of ['"test-left&test-right"', '%20%22test-left&test-right%22', '+"test-left&test-right"']) {
      expect(redactOAuthValue(new URL(`https://app.test/cb?%74oken=${quoted}&view=ok`))).toBe(
        "https://app.test/cb?%74oken=%5BREDACTED%5D&view=ok",
      );
    }
  });

  it("removes an embedded authority through its last @, as the URL parser reads it", () => {
    // An `&key=` before the last `@` cannot be told apart from a password
    // (`test-user:123&abc=…@host`), so it goes with the userinfo: fail closed.
    // A public value's tail is kept as the host, so the URL still parses.
    const query = `next=https://host.test&email=test-user${AT}example.test&view=ok`;
    for (const value of [`https://app.test/cb?${query}`, new URL(`https://app.test/cb?${query}`)]) {
      expect(redactOAuthValue(value)).toBe("https://app.test/cb?next=https://example.test&view=ok");
    }
    expect(redactOAuthValue(`/cb?${query}`)).toBe("/cb?next=https://example.test/&view=ok");
    // Without an `@`, an IPv6 host and a host:port before `&key=` are kept.
    for (const value of [
      "https://app.test/cb?next=https://[::1]:8443&view=ok&email=test-user",
      "https://app.test/cb?next=https://host.test:8443&view=ok",
    ]) {
      expect(redactOAuthValue(value)).toBe(value);
    }
    expect(redactOAuthValue("/cb?next=https://[::1]:8443&view=ok")).toBe("/cb?next=https://[::1]:8443/&view=ok");
  });
});

describe("URL pre-split passes locate spans in the raw text", () => {
  it("removes userinfo with a [ or a digit-led password before the & split", () => {
    for (const [user, password] of [["test-user[", "test-left&test-right"], ["test-user", "123&abc=test-right"]]) {
      const next = withUserinfo("https://", user, password, "host.test/");
      expect(redactOAuthValue(`/cb?next=${next}&view=ok`)).toBe("/cb?next=https://host.test/&view=ok");
      expect(redactOAuthValue(`/cb#next=${next}&view=ok`)).toBe("/cb#next=https://host.test/&view=ok");
      for (const value of [`https://app.test/cb?next=${next}&view=ok`, new URL(`https://app.test/cb?next=${next}&view=ok`)]) {
        expect(redactOAuthValue(value)).toBe("https://app.test/cb?next=https://host.test/&view=ok");
      }
    }
  });

  it("masks a credential quoted with %22 or %27 whole", () => {
    for (const quote of ["%22", "%27"]) {
      const quoted = `${quote}test-left&test-right${quote}`;
      expect(redactOAuthValue(`/cb?token=${quoted}&view=ok`)).toBe("/cb?token=[REDACTED]&view=ok");
      expect(redactOAuthValue(`/cb#token=${quoted}&view=ok`)).toBe("/cb#token=[REDACTED]&view=ok");
      expect(redactOAuthValue(`/cb?redirect=${encodeURIComponent(`/x?token=${quoted}&view=ok`)}`))
        .toBe("/cb?redirect=%2Fx%3Ftoken%3D%5BREDACTED%5D%26view%3Dok");
      for (const value of [`https://app.test/cb?token=${quoted}&view=ok`, `see https://app.test/cb?token=${quoted}&view=ok`]) {
        expect(redactOAuthValue(value)).toBe(value.replace(quoted, "%5BREDACTED%5D"));
      }
    }
    for (const quote of ['"', "'"]) {
      expect(redactOAuthValue(new URL(`https://app.test/cb?token=${quote}test-left&test-right${quote}&view=ok`)))
        .toBe("https://app.test/cb?token=%5BREDACTED%5D&view=ok");
    }
  });

  it("skips an escaped encoded quote when locating the closing one", () => {
    for (const escape of ["\\", "%5C"]) {
      const quoted = `%22test-left${escape}%22&test-right%22`;
      expect(redactOAuthValue(`/cb?token=${quoted}&view=ok`)).toBe("/cb?token=[REDACTED]&view=ok");
      for (const value of [`https://app.test/?token=${quoted}&view=ok`, `see https://app.test/?token=${quoted}&view=ok`]) {
        expect(redactOAuthValue(value)).toBe(value.replace(quoted, "%5BREDACTED%5D"));
      }
    }
  });

  it("closes an encoded quote with either spelling, or else at the line end", () => {
    for (const [open, close] of [["%22", '"'], ["%27", "'"]]) {
      expect(redactOAuthValue(`https://app.test/?token=${open}test-left&test-right${close}&view=ok`))
        .toBe("https://app.test/?token=%5BREDACTED%5D&view=ok");
      expect(redactOAuthValue(`/cb?token=${open}test-left&test-right${close}&view=ok`)).toBe("/cb?token=[REDACTED]&view=ok");
    }
    expect(redactOAuthValue("/cb?token=%22test-left&test-right")).toBe("/cb?token=[REDACTED]");
    expect(redactOAuthValue("see https://app.test/?token=%22test-left&test-right\nGET https://public.test/?view=%22ok%22"))
      .toBe("see https://app.test/?token=%5BREDACTED%5D\nGET https://public.test/?view=%22ok%22");
  });

  it("closes a raw quote only at a raw quote and keeps a host that held a quoted credential", () => {
    for (const separator of ["?", "#"]) {
      expect(redactOAuthValue(`/cb${separator}oauthCode="test-left%22&next=test-right"&view=ok`))
        .toBe(`/cb${separator}oauthCode=[REDACTED]&view=ok`);
    }
    for (const separator of ["\r", "\n"]) {
      expect(redactOAuthValue(`https://outer.test/?oauthCode=%22test-left${separator}&next=test-right%22&view=ok`))
        .toBe("https://outer.test/?oauthCode=%5BREDACTED%5D&view=ok");
    }
    const hostAndQuery = "https://h.test;token=%22test-host%22/x?token=%22test-left&next=test-right%22&view=ok";
    for (const value of [hostAndQuery, new URL(hostAndQuery)]) {
      expect(redactOAuthValue(value)).toBe('https://h.test;token="[REDACTED]"/x?token=%5BREDACTED%5D&view=ok');
    }
    // Userinfo is removed before a quoted credential inside it hides its `@`.
    // Read as `;` assignments, the quoted `token` value runs past the `@` to
    // its closing quote, so that whole extent goes too.
    const next = withUserinfo("https://", "test-user", "test-left;token=%22test-right&more=test-tail", "host.test/%22");
    for (const prefix of ["/cb?", "/cb#", "/cb#/r?", "https://app.test/?"]) {
      expect(redactOAuthValue(`${prefix}next=${next}&view=ok`)).toBe(`${prefix}next=https://&view=ok`);
    }
    expect(redactOAuthValue("https://h.test;token=%22test-left%22/x?view=ok")).toBe(
      'https://h.test;token="[REDACTED]"/x?view=ok',
    );
  });

  it("reads encoded quotes only within the two-layer decode budget", () => {
    for (const [prefix, inner] of [["https://app.test/cb", "https://h.test/x"], ["/cb", "/x"]]) {
      // The parser of an absolute inner URL writes the raw `"` as `%22`.
      const quote = inner.startsWith("/") ? '"' : "%22";
      for (const [value, rest] of [[`%22${LINK}&view=ok%22`, "&view=ok%22"], [`%20"${LINK}&view=ok"`, `&view=ok${quote}`]]) {
        const redirect = encodeURIComponent(encodeURIComponent(`${inner}?token=${value}`));
        const redacted = String(redactOAuthValue(`${prefix}?redirect=${redirect}`));
        expect(decodeURIComponent(decodeURIComponent(redacted))).toBe(`${prefix}?redirect=${inner}?token=[REDACTED]${rest}`);
      }
    }
  });

  it("ends a special scheme's embedded authority at a backslash, as the URL parser does", () => {
    const query = `next=https://host.test\\path&email=test-user${AT}example.test&view=ok`;
    for (const value of [`https://app.test/?${query}`, new URL(`https://app.test/?${query}`)]) {
      expect(redactOAuthValue(value)).toBe(`https://app.test/?${query}`);
    }
    for (const slashes of ["/\\", "\\\\"]) {
      const next = withUserinfo(`https:${slashes}`, "test-user", "test-left&test-right", "host.test/");
      for (const prefix of ["/cb?", "/cb#", "https://app.test/?"]) {
        expect(redactOAuthValue(`${prefix}next=${next}&view=ok`)).toBe(`${prefix}next=https://host.test/&view=ok`);
      }
      expect(redactOAuthValue(new URL(`https://app.test/?next=${next}&view=ok`))).toBe(
        "https://app.test/?next=https://host.test/&view=ok",
      );
    }
    const custom = withUserinfo("custom://\\", "test-user", "test-left&test-right", "host.test/");
    for (const prefix of ["/cb?", "https://app.test/?"]) {
      expect(redactOAuthValue(`${prefix}next=${custom}&view=ok`)).toBe(`${prefix}next=custom://host.test/&view=ok`);
    }
    // A file URL has no userinfo, so a later parameter's @ is not one.
    const file = `next=file://host.test&email=test-user${AT}example.test&view=ok`;
    expect(redactOAuthValue(`https://app.test/?${file}`)).toBe(`https://app.test/?${file}`);
    for (const separator of ["?", "#"]) {
      expect(redactOAuthValue(`/cb${separator}${query}`)).toBe(
        `/cb${separator}next=https://host.test/path&email=test-user${AT}example.test&view=ok`,
      );
    }
  });

  it("masks a quoted path credential holding a ? before choosing the query", () => {
    expect(redactOAuthValue('https://h.test/p;token="test-left?test-right"/x?view=ok')).toBe(
      "https://h.test/p;token=[REDACTED]?view=ok",
    );
  });

  it("keeps the bytes of public parameters next to a masked quoted credential", () => {
    const value = "https://h.test/?token=%22test-left&test-right%22&view=ok+&next=a+b&x=%27y%27";
    const expected = "https://h.test/?token=%5BREDACTED%5D&view=ok+&next=a+b&x=%27y%27";
    expect(redactOAuthValue(value)).toBe(expected);
    expect(redactOAuthValue(new URL(value))).toBe(expected);
  });

  it("masks the parameters after an authorization scheme with encoded padding", () => {
    for (const scheme of ["Digest%20", "Digest+", "Digest%09"]) {
      expect(redactOAuthValue(`see https://app.test/#authorization=${scheme} username=test-user response=${LINK}`))
        .toBe("see https://app.test/ [REDACTED]");
    }
  });

  it("ends an unquoted credential value at a lone carriage return", () => {
    expect(redactOAuthValue(`token=${LINK}\rstatusCode=500`)).toBe("token=[REDACTED]\rstatusCode=500");
    expect(redactOAuthValue(`oauthCode=${CODE}\rstatusCode=500`)).toBe("oauthCode=[REDACTED]\rstatusCode=500");
  });
});

describe("embedded authorities read as userinfo or as outer parameters", () => {
  const paths = (query: string): Array<string | URL> => [
    `/cb?${query}`,
    `/cb#${query}`,
    `/cb#/r?${query}`,
    `https://app.test/cb?${query}`,
    new URL(`https://app.test/cb?${query}`),
    `see https://app.test/cb?${query}`,
  ];

  it("removes a credential parameter whose value holds an @ with the embedded userinfo", () => {
    for (const key of ["code", "token", "oauthCode"]) {
      for (const value of paths(`next=https://host.test&${key}=test-left${AT}test-right&view=ok`)) {
        expect(redactOAuthValue(value)).toMatch(/next=https:\/\/&view=ok$/);
      }
    }
    for (const value of paths(`next=https://host.test&code=%22test-left${AT}test-right&next=test-tail%22&view=ok`)) {
      expect(redactOAuthValue(value)).toMatch(/next=https:\/\/&view=ok$/);
    }
    // The credential runs to the outer parameter's end, past `/` or `?`;
    // bare and later parameters are kept.
    for (const tail of ["/test-tail", "?test-tail"]) {
      for (const value of paths(`next=https://h.test&oauthCode=test-left${AT}test-right${tail}&flag&view=ok`)) {
        // A fragment with a bare parameter is not a form fragment, so it goes.
        const expected = String(value).startsWith("/cb#next") ? /^\/cb$/ : /next=https:\/\/&flag&view=ok$/;
        expect(redactOAuthValue(value)).toMatch(expected);
      }
    }
    // It stops at the enclosing URL's fragment and keeps a quoted credential
    // whole, through `&key=` runs inside the quote.
    expect(redactOAuthValue(`https://app.test/cb?next=https://h&code=test-left${AT}test-right#route&view=test-fragment`))
      .toBe("https://app.test/cb?next=https://");
    for (const value of paths(`next=https://h&code=%22test-left&view=test-middle${AT}test-right&data=test-tail%22&statusCode=500`)) {
      expect(redactOAuthValue(value)).toMatch(/next=https:\/\/&statusCode=500$/);
    }
    // A custom marker is never placed inside an authority the parser reads.
    for (const redactionMarker of ["MASK#END", "MASK&END"]) {
      expect(redactOAuthValue(`https://app.test/cb?next=https://host.test&code=test-left${AT}test-right&view=ok`, { redactionMarker }))
        .toBe("https://app.test/cb?next=https://&view=ok");
    }
  });

  it("removes a possible password before a credential parameter whose value holds an @", () => {
    const next = `https://${["test-user", "test-private"].join(":")}&code=test-left${AT}test-right`;
    for (const value of paths(`next=${next}&view=ok`)) {
      const redacted = redactOAuthValue(value) as string;
      expect(redacted).not.toMatch(/test-private|test-left|test-right/);
      expect(redacted).toContain("&view=ok");
    }
  });

  it("removes a possible password through an @ in a later public parameter", () => {
    const next = `https://${["test-user", "test-private"].join(":")}&code=test-left&view=test-tail${AT}host.test/x`;
    for (const value of paths(`next=${next}`)) {
      expect(redactOAuthValue(value)).toMatch(/next=https:\/\/host\.test\/x$/);
    }
  });

  it("removes free-text userinfo that holds an encoded quote", () => {
    const user = ["test-user", "test-private"].join(":");
    for (const value of [
      `see https://app.test/?next=https://${user};token=%09%22test-inner${AT}host.test/`,
      `see https://app.test/?next=https://${user}%22test-inner${AT}host.test/ ok`,
    ]) {
      expect(redactOAuthValue(value)).not.toMatch(/test-private|test-inner/);
    }
  });

  it("never parses the tail of a credential value as the host", () => {
    const authority = `host.test&code=test-left${AT}test-right`;
    for (const value of [
      `https://${authority}/x`,
      `https://host.test&%63ode=test-left${AT}test-right/x`,
      `see https://host.test&%63ode=test-left${AT}test-right/x`,
      `https://${authority}&token=test-left${AT}test-right/x`,
      `https://test-user&code=test-private${AT}host.test/x`,
      `/cb?next=https://test-user&view=test-private${AT}host.test/x`,
      `https://${authority}/?view=ok#test-fragment`,
      `see https://${authority}#test-fragment statusCode=500`,
      `https://app.test/cb?next=https://h&code=test-left;view=test-middle${AT}test-right&statusCode=500`,
      `see https://${authority}/x`,
      `/cb?redirect=${encodeURIComponent(`https://${authority}&view=ok`)}`,
      `https://app.test/cb?redirect=${encodeURIComponent(encodeURIComponent(`https://${authority}`))}`,
    ]) {
      expect(redactOAuthValue(value)).not.toMatch(/test-left|test-right|test-middle|test-user|test-private|test-fragment/);
    }
  });

  it("keeps a credential assignment after a delimited URL in text", () => {
    for (const [open, close] of [["<", ">"], ["'", "'"], ['"', '"']]) {
      expect(redactOAuthValue(`see ${open}https://h.test${close}oauthCode=test-left${AT}test-right/status statusCode=500`))
        .toBe(`see ${open}https://h.test/${close}oauthCode=[REDACTED] statusCode=500`);
    }
    expect(redactOAuthValue(`see <https://app.test/cb?next=https://h&code=test-left${AT}test-right>statusCode=500`))
      .toBe("see <https://app.test/cb?next=https://>statusCode=500");
  });

  it("ends an authorization scheme check at a decoded line break", () => {
    for (const lineBreak of ["%0A", "%0D", "%0D%0A"]) {
      expect(redactOAuthValue(`see https://app.test/#authorization=Basic${lineBreak} statusCode=500`))
        .toBe("see https://app.test/ statusCode=500");
      expect(redactOAuthValue(`see https://app.test/#authorization=Digest${lineBreak} next=https://public.test/?view=ok statusCode=500`))
        .toBe("see https://app.test/ next=https://public.test/?view=ok statusCode=500");
    }
    // Other decoded padding after the scheme still carries its parameters.
    for (const padding of ["%0C", "%0B", "%C2%A0"]) {
      expect(redactOAuthValue(`see https://app.test/#authorization=Digest${padding} username=test-user, response=${LINK}`))
        .toBe("see https://app.test/ [REDACTED]");
    }
  });

  it("ends an authorization scheme check at a decoded line break before the scheme", () => {
    for (const lineBreak of ["%0A", "%0D", "%0D%0A"]) {
      expect(redactOAuthValue(`see https://app.test/#authorization=${lineBreak}Digest statusCode=500`))
        .toBe("see https://app.test/ statusCode=500");
    }
    for (const padding of ["%20", "+", "%09"]) {
      expect(redactOAuthValue(`see https://app.test/#authorization=${padding}Digest${padding} response=${LINK}`))
        .toBe("see https://app.test/ [REDACTED]");
    }
  });

  it("masks the free-text rest of a credential value that an embedded authority ends at whitespace", () => {
    for (const value of [
      `see https://app.test/#next=https://host.test&token=test-left${AT}test-right test-tail statusCode=500`,
      `see https://app.test/?next=https://host.test&token=test-left${AT}test-right test-tail statusCode=500`,
      `see https://host.test&oauthCode=test-left${AT}test-right test-tail statusCode=500`,
    ]) {
      const redacted = redactOAuthValue(value) as string;
      expect(redacted).not.toMatch(/test-left|test-right|test-tail/);
      expect(redacted).toMatch(/ \[REDACTED\] statusCode=500$/);
    }
  });

  it("reads a key run in the embedded authority as the quote pre-pass does", () => {
    for (const value of paths(`next=https://host.test&status+state=%22test-left${AT}test-right%22&view=ok`)) {
      expect(redactOAuthValue(value)).toMatch(/next=https:\/\/&view=ok$/);
    }
  });

  it("ends a bare nested URL with its parameter, as one after =", () => {
    for (const value of paths(`https://host.test&code=test-left${AT}test-right&view=ok`)) {
      // A fragment with a bare parameter is not a form fragment, so it goes.
      const expected = String(value).startsWith("/cb#https") ? /^\/cb$/ : /\?https:\/\/&view=ok$/;
      expect(redactOAuthValue(value)).toMatch(expected);
    }
    expect(redactOAuthValue(`/cb?https://host.test&code=test-left${AT}test-right&view=ok#state=${STATE}`))
      .toBe("/cb?https://&view=ok#state=[REDACTED]");
    expect(redactOAuthValue(`/cb?a=1&https://host.test&code=test-left${AT}test-right&view=ok`))
      .toBe("/cb?a=1&https://&view=ok");
    // Inside a hash route a further `#` is data, so the credential runs on.
    for (const value of [
      `/cb#/r?https://host.test&code=test-left${AT}test-right#test-tail&view=ok`,
      `/cb#/r?next=https://host.test&code=test-left${AT}test-right#test-tail&view=ok`,
    ]) {
      expect(redactOAuthValue(value)).not.toMatch(/test-left|test-right|test-tail/);
      expect(redactOAuthValue(value)).toMatch(/&view=ok$/);
    }
    // An empty-key segment still belongs to the credential value.
    for (const value of [
      `https://app.test/cb?https://host.test&code=test-left${AT}test-right&=test-tail&view=ok`,
      `/cb?https://host.test&code=test-left${AT}test-right&=test-tail&view=ok`,
    ]) {
      expect(redactOAuthValue(value)).not.toMatch(/test-left|test-right|test-tail/);
      expect(redactOAuthValue(value)).toMatch(/&view=ok$/);
    }
    // A fragment of an earlier URL in the same text does not count.
    expect(redactOAuthValue(
      `see https://one.test/#x then https://two.test/?next=https://host.test&token=test-left${AT}test-right#authorization=Digest response=test-digest statusCode=500`,
    )).not.toMatch(/test-left|test-right|test-digest/);
    // A `;key=` assignment in the nested URL still names the credential.
    for (const query of [`https://host.test;token=test-left${AT}test-right&view=ok`, `next=https://host.test;token=test-left${AT}test-right&view=ok`]) {
      for (const value of [`/cb?${query}`, `https://app.test/cb?${query}`, new URL(`https://app.test/cb?${query}`), `see https://app.test/cb?${query} statusCode=500`]) {
        const redacted = redactOAuthValue(value) as string;
        expect(redacted).not.toMatch(/test-left|test-right/);
        expect(redacted).toMatch(/https:\/\/&view=ok( statusCode=500)?$/);
      }
    }
  });

  it("never lets a quoted value swallow a later credential key whose value its closing quote opens", () => {
    for (const quote of ["%22", "%27", '"']) {
      const redacted = redactOAuthValue(`note %74oken=${quote}&token=${quote}${LINK} https://example.test/`) as string;
      expect(redacted).not.toContain(LINK);
      expect(redacted).toMatch(/ https:\/\/example\.test\/$/);
      for (const value of [
        `/cb?%74oken=${quote}&token=${quote}${LINK}&view=ok`,
        `https://app.test/cb?%74oken=${quote}&token=${quote}${LINK}&view=ok`,
        new URL(`https://app.test/cb?%74oken=${quote}&token=${quote}${LINK}&view=ok`),
      ]) {
        const output = redactOAuthValue(value) as string;
        expect(output).not.toContain(LINK);
        expect(output).toMatch(/&view=ok$/);
      }
      // In text the URL pass reads the later key's unclosed quote to the
      // URL's end, as it reads `?token=%22…&view=ok` alone.
      expect(redactOAuthValue(`see https://app.test/cb?%74oken=${quote}&token=${quote}${LINK}&view=ok`))
        .not.toContain(LINK);
    }
    expect(redactOAuthValue(`note %74oken=%22&token=%22${LINK}%22 statusCode=500`)).not.toContain(LINK);
    // A later escaped key with an unclosed quote, after an embedded URL. The
    // later key lies inside the first quoted value, so it is masked with it.
    for (const separator of ["?", "#"]) {
      const redacted = redactOAuthValue(`see https://app.test/cb${separator}%74oken=%22 %74oken=%22${LINK} statusCode=500`) as string;
      expect(redacted).not.toContain(LINK);
      expect(redacted).toMatch(/^see https:\/\/app\.test\/cb\S* statusCode=500$/);
    }
    // A URL respells a later key (`state =` to `state%20=`), so its value is
    // masked before the parse.
    for (const value of [
      `https://app.test/cb?%74oken=%22test-first&status+state =%22${LINK}&view=ok`,
      `/cb?%74oken=%22test-first&status+state=%22${LINK}&view=ok`,
    ]) {
      const redacted = redactOAuthValue(value) as string;
      expect(redacted).not.toMatch(/test-first|test-link-token/);
      expect(redacted).toMatch(/&view=ok$/);
    }
    // Bare `&` segments that the unclosed quote may hold are masked too.
    for (const quote of ['"', "%22"]) {
      for (const tail of ["&test-tail", "&=test-tail"]) {
        const redacted = redactOAuthValue(`/cb?%74oken=${quote}test-first&token=${quote}${LINK}${tail}&view=ok`) as string;
        expect(redacted).not.toMatch(/test-first|test-link-token|test-tail/);
        expect(redacted).toMatch(/&view=ok$/);
      }
    }
    // Text glued to a raw quote in a path is still part of the credential.
    for (const value of [`/cb;%74oken="test-first"${LINK}?view=ok`, `https://app.test/cb;%74oken="test-first"${LINK}`]) {
      expect(redactOAuthValue(value)).not.toMatch(/test-first|test-link-token/);
    }
    expect(redactOAuthValue(`note token=%22a&state=+%20%22${LINK} statusCode=500`)).toMatch(/ statusCode=500$/);
    expect(redactOAuthValue(`note token=%22a&state=+%20%22${LINK} statusCode=500`)).not.toContain(LINK);
  });
});

describe("one parameter segmentation for quoted values and embedded authorities", () => {
  // Each quoted value holds what would be a later credential key if its bytes
  // were read as parameters: `token="test-left&test-right+token="`.
  const quotedPair = (quote: string, delimiter: string) =>
    `token=${quote}test-left${delimiter}test-right+token=${quote}`;

  it("masks the bytes inside a quoted credential whole, never reading them as a key", () => {
    for (const quote of ['"', "%22", "%27"]) {
      for (const delimiter of ["&", ";"]) {
        const pair = quotedPair(quote, delimiter);
        for (const value of [`/cb?${pair}&view=ok`, `/cb#/r?${pair}&view=ok`, `https://app.test/cb?${pair}&view=ok`, new URL(`https://app.test/cb?${pair}&view=ok`)]) {
          const redacted = redactOAuthValue(value) as string;
          expect(redacted).not.toMatch(/test-left|test-right/);
          expect(redacted).toMatch(/[?&]view=ok$/);
        }
      }
      for (const delimiter of ["&", ";", " "]) {
        const pair = quotedPair(quote, delimiter);
        for (const value of [`note ${pair} statusCode=500`, `see https://app.test/cb?${pair}&view=ok statusCode=500`]) {
          const redacted = redactOAuthValue(value) as string;
          expect(redacted).not.toMatch(/test-left|test-right/);
          expect(redacted).toMatch(/ statusCode=500$/);
        }
      }
    }
    expect(redactOAuthValue(`/cb?${quotedPair('"', "&")}&view=ok`)).toBe("/cb?token=[REDACTED]&view=ok");
    expect(redactOAuthValue(`note ${quotedPair("%22", ";")} statusCode=500`)).toBe("note token=[REDACTED] statusCode=500");
  });

  it("keeps a fragment's data # inside the credential parameter that holds an embedded @", () => {
    const query = `note=it's-ok&next=https://host.test&code=test-left${AT}test-right#test-tail&view=ok`;
    expect(redactOAuthValue(`/cb#/r?${query}`)).toBe("/cb#/r?note=it's-ok&next=https://&view=ok");
    for (const value of [`https://app.test/cb#/r?${query}`, new URL(`https://app.test/cb#/r?${query}`), `see /cb#/r?${query}`]) {
      expect(redactOAuthValue(value)).not.toMatch(/test-left|test-right|test-tail/);
    }
  });

  it("reads a hash-route fragment's data # as part of an unclosed later quoted value", () => {
    for (const quote of ['"', "'"]) {
      expect(redactOAuthValue(`/cb#/r?status+state=${quote}test-left&oauthCode=${quote}test-oauth-code#test-suffix&view=ok`))
        .toBe(`/cb#/r?status+state=${quote}[REDACTED]${quote}&view=ok`);
    }
  });

  it("keeps a later credential key after a # continuation recognizable with any marker", () => {
    for (const redactionMarker of ["MASKED", "[REDACTED]", "a#b&c"]) {
      for (const value of [
        `see https://app.test/?next=https://h&code=test-left${AT}test-right#test-tail&token=test-link-token statusCode=500`,
        `see /cb?next=https://h&code=test-left${AT}test-right#test-tail&oauthCode=test-oauth-code statusCode=500`,
      ]) {
        const redacted = redactOAuthValue(value, { redactionMarker }) as string;
        expect(redacted).not.toMatch(/test-left|test-right|test-tail|test-link-token|test-oauth-code/);
        expect(redacted).toMatch(/ statusCode=500$/);
      }
    }
  });

  it("masks an unclosed later value in text through its URL parameter as well", () => {
    const redacted = redactOAuthValue(
      "see https://app.test/?status+state=%22test-left&oauthCode=%22test-oauth-code;view=test-private&next=ok statusCode=500",
    ) as string;
    expect(redacted).not.toMatch(/test-left|test-oauth-code|test-private/);
    expect(redacted).toMatch(/ statusCode=500$/);
  });

  it("starts no fragment at a # inside a quoted credential value", () => {
    expect(redactOAuthValue("/cb?%74oken=%22test-left#inner&oauthCode=%22test-oauth-code#/r?view=ok&tab=details"))
      .toBe("/cb?%74oken=[REDACTED]#/r?view=ok&tab=details");
    for (const quote of ['"', "'"]) {
      expect(redactOAuthValue(`/cb?token=${quote}test-left#inner${quote}&next=https://h&code=test-left${AT}test-right#/r?view=ok&tab=details`))
        .toBe("/cb?token=[REDACTED]&next=https://#/r?view=ok&tab=details");
    }
  });

  it("ends a # continuation where the embedded URL ends in text", () => {
    expect(redactOAuthValue(`see <https://app.test/?next=https://h&code=test-left${AT}test-right#test-tail> next=ok`))
      .toBe("see <https://app.test/?next=https://> next=ok");
  });

  it("keeps a fragment that follows a quote in a public value, and a key at the start of quoted bytes in its value", () => {
    expect(redactOAuthValue(`/cb?note='ok#/r?next=https://h&code=test-left${AT}test-right#test-tail&view=ok`))
      .toBe("/cb?note='ok#/r?next=https://&view=ok");
    expect(redactOAuthValue('/cb;token="code="?view=ok')).toBe('/cb;token="[REDACTED]"?view=ok');
  });

  it("reads escaped and padded quotes alike in the fragment state and the quote pass", () => {
    expect(redactOAuthValue(`/cb?token="test-first\\"&token="#/r?next=https://h&code=test-left${AT}test-right#test-tail&view=ok`))
      .toBe("/cb?token=[REDACTED]#/r?next=https://&view=ok");
    expect(redactOAuthValue(`/cb?token=%22test-first&state='test-ignored%22#/r?next=https://h&code=test-left${AT}test-right#test-tail&view=ok`))
      .toBe("/cb?token=[REDACTED]#/r?next=https://&view=ok");
    for (const padding of ["+", "%20", "%09"]) {
      for (const quote of ['"', "'"]) {
        expect(redactOAuthValue(`/cb?token=${padding}${quote}test-first#inner${quote}&next=https://h&code=test-left${AT}test-right#/r?view=ok&tab=details`))
          .toBe("/cb?token=[REDACTED]&next=https://#/r?view=ok&tab=details");
      }
    }
  });

  it("reads an unclosed later encoded quote in text as part of its value", () => {
    for (const later of ["%74oken=%22'test-oauth-code'#test-suffix", "oauthCode=%22"]) {
      expect(redactOAuthValue(`see https://app.test/ %74oken=%22test-left&${later} statusCode=500`))
        .toBe("see https://app.test/ %74oken=%22[REDACTED]%22 statusCode=500");
    }
  });

  it("masks the furthest free-text extent of every reading of an embedded authority's @", () => {
    for (const [first, second] of [["token", "state"], ["state", "token"]]) {
      const query = `https://h&${first}=test-left;${second}=b${AT}test-right test-tail statusCode=500`;
      for (const value of [`see https://app.test/?${query}`, `see https://app.test/#${query}`, `see /cb?${query}`]) {
        const redacted = redactOAuthValue(value) as string;
        expect(redacted).not.toMatch(/test-left|test-right|test-tail/);
        expect(redacted).toMatch(/ statusCode=500$/);
      }
    }
  });

  it("closes a quoted credential at the same byte in the fragment state and the quote pass", () => {
    // A raw backslash after %5C escapes nothing more: the second %22 or %27
    // closes the value, so the following # starts the fragment.
    for (const quote of ["%22", "%27"]) {
      const route = `#/r?next=https://h.test&code=test-left${AT}test-right#test-tail&view=ok`;
      const query = `token=${quote}test-prefix%5C\\${quote}${route}`;
      expect(redactOAuthValue(`/cb?${query}`)).toBe("/cb?token=[REDACTED]#/r?next=https://&view=ok");
      for (const value of [`https://app.test/cb?${query}`, new URL(`https://app.test/cb?${query}`), `/#/cb?${query}`, `see /cb?${query}`]) {
        expect(String(redactOAuthValue(value))).not.toMatch(/test-(prefix|left|right|tail)/);
      }
    }
  });

  it("reads %5C%5C and raw double backslashes as closing the quote in every form", () => {
    for (const quote of ["%22", "%27"]) {
      for (const escapes of ["%5C%5C", "\\\\"]) {
        const query = `token=${quote}test-prefix${escapes}${quote}#/r?next=https://h.test&code=test-left${AT}test-right#test-tail&view=ok`;
        expect(redactOAuthValue(`/cb?${query}`)).toBe("/cb?token=[REDACTED]#/r?next=https://&view=ok");
        for (const value of [`https://app.test/cb?${query}`, new URL(`https://app.test/cb?${query}`), `/#/cb?${query}`, `see /cb?${query}`]) {
          expect(String(redactOAuthValue(value))).not.toMatch(/test-(prefix|left|right|tail)/);
        }
      }
    }
  });

  it("keeps a hash route after an embedded authority's credential in text", () => {
    const query = `next=https://h.test&code=test-left${AT}test-right`;
    expect(redactOAuthValue(`see /cb?${query}#/r?view=ok&tab=details`))
      .toBe("see /cb?next=https://#/r?view=ok&tab=details");
    expect(redactOAuthValue(`see /cb?${query}#!/r?view=ok&tab=details`))
      .toBe("see /cb?next=https://#!/r?view=ok&tab=details");
    expect(redactOAuthValue(`see /cb?${query}#/r?view=ok&code=test-tail`))
      .toBe("see /cb?next=https://#/r?view=ok&code=[REDACTED]");
    // An absolute URL drops its fragment; any other # still continues the value.
    expect(redactOAuthValue(`see https://app.test/cb?${query}#/r?view=ok&tab=details`))
      .toBe("see https://app.test/cb?next=https://");
    expect(redactOAuthValue(`see /cb?${query}#test-tail&view=ok`)).toBe("see /cb?next=https://#[REDACTED]");
  });

  it("reads no quote or # in removed userinfo for the fragment state", () => {
    for (const quote of ["%22", "%27", '"', "'"]) {
      const query = `next=https://token:${quote}test-prefix${AT}test-host.test/p#/r?next=https://h.test&code=test-left${AT}test-right#test-tail&view=ok`;
      expect(redactOAuthValue(`/cb?${query}`)).toBe("/cb?next=https://test-host.test/p#/r?next=https://&view=ok");
      for (const value of [`https://app.test/cb?${query}`, new URL(`https://app.test/cb?${query}`), `see /cb?${query}`]) {
        expect(String(redactOAuthValue(value))).not.toMatch(/test-(prefix|left|right|tail)/);
      }
    }
  });

  it("decodes a kept text hash route's keys and masks a #/ continuation outside a relative reference", () => {
    for (const reference of ["/cb", "./cb"]) {
      const query = `${reference}?next=https://h.test&code=test-left${AT}test-right`;
      expect(redactOAuthValue(`see ${query}#/r?%74oken=test-tail&view=ok`))
        .toBe(`see ${reference}?next=https://#/r?%74oken=[REDACTED]&view=ok`);
      expect(redactOAuthValue(`see ${query}#!/r?view=ok&%63ode=test-tail`))
        .toBe(`see ${reference}?next=https://#!/r?view=ok&%63ode=[REDACTED]`);
    }
    expect(redactOAuthValue(`see next=https://h.test&code=test-left${AT}test-right#/test-tail statusCode=500`))
      .toBe("see next=https://#[REDACTED] statusCode=500");
  });

  it("keeps one level of text hash route; a route inside it is masked as a continued value", () => {
    const authority = `next=https://h.test&code=test-left${AT}test-right`;
    expect(redactOAuthValue(`see /cb?${authority}#/r?next=https://u${AT}h/&view=ok statusCode=500`))
      .toBe("see /cb?next=https://#/r?next=https://h/&view=ok statusCode=500");
    // A quoted credential in the route runs past its end at whitespace.
    expect(redactOAuthValue(`see /cb?${authority}#/r/%74oken=%22test-first test-tail%22 statusCode=500`))
      .toBe("see /cb?next=https://#/r/%74oken=%22[REDACTED]%22 statusCode=500");
    const nested = `see /cb?${authority}#/r?/x?next=https://h.test;code=test-left${AT}test-right#/s?view=ok&code=test-tail statusCode=500`;
    expect(redactOAuthValue(nested)).toBe("see /cb?next=https://#/r?/x?next=https://#[REDACTED]&code=[REDACTED] statusCode=500");
  });

  it("masks a nested route credential whose separator is outside the route", () => {
    const authority = `next=https://h.test&code=test-left${AT}test-right`;
    const nested = `next=https://h.test;code=test-left${AT}test-right`;
    const route = `/cb?${authority}#/r?/x?${nested}#/s/token`;
    const publicField = "statusCode=500";
    for (const value of [LINK, `"${LINK}"`, `%22${LINK} view=${LINK}%22`, `"a&oauthCode="b view=${LINK}"`]) {
      const text = String(redactOAuthValue(`see ${route} = ${value} ${publicField}`));
      expect(text).not.toMatch(/test-(left|right|link-token)/);
      expect(text).toMatch(/ = "?\[REDACTED\]"? statusCode=500$/);
    }
    const folded = String(redactOAuthValue(`see ${route} =\r\n\t"a&oauthCode="b view=${LINK}" ${publicField}`));
    expect(folded).not.toContain(LINK);
    expect(folded).toMatch(/ statusCode=500$/);
    const absolute = `https://app.test${route} = ${LINK} ${publicField}`;
    expect(redactOAuthValue(`see ${absolute}`)).toBe("see https://app.test/cb?next=https:// = [REDACTED] statusCode=500");
    expect(redactOAuthValue(new URL(absolute))).toBe("https://app.test/cb?next=https://");
    // A route that ends in an empty value keeps the public text after it.
    const kept = `see /cb?${authority}#/r?`;
    expect(redactOAuthValue(`${kept}token= view=ok statusCode=500`))
      .toBe("see /cb?next=https://#/r?token=[REDACTED] view=ok statusCode=500");
    expect(redactOAuthValue(`${kept}oauthCode=\r\nstatusCode=500`))
      .toBe("see /cb?next=https://#/r?oauthCode=[REDACTED]\r\nstatusCode=500");
  });

  it.each([
    ["outside the cut", " = "],
    ["inside the cut", "="],
    ["before a folded line", "=\r\n\t"],
  ])("masks a kept route's quoted credential with its separator %s", (position, separator) => {
    const authority = `next=https://h.test&code=test-left${AT}test-right`;
    const nested = `next=https://h.test;code=test-left${AT}test-right`;
    const route = position === "outside the cut" ? `/r?/x?${nested}#/s/%74oken` : "/r?token";
    const result = String(redactOAuthValue(`see /cb?${authority}#${route}${separator}"${LINK} view=${STATE}" statusCode=500`));
    expect(result).not.toMatch(/test-(left|right|link-token|state)/);
    expect(result).toMatch(/\[REDACTED\]"? statusCode=500$/);
  });

  it.each(
    ['"', "%22", "%27"].flatMap((quote) => [
      [quote, "a relative reference's hash route", `/cb?next=https://h.test&code=test-left${AT}test-right#/r?token=`],
      [quote, "an absolute URL's hash route", `https://app.test/cb?next=https://h.test&code=test-left${AT}test-right#/r?token=`],
      [quote, "an encoded key at a nested route's end", `/cb?next=https://h.test&code=test-left${AT}test-right#/r?/x?next=https://h.test;code=test-left${AT}test-right#/s/%74oken = `],
      [quote, "an encoded key at a URL's end", "https://app.test/s/%74oken = "],
    ]),
  )("masks a credential quoted with %s across the cut of %s", (quote, _form, prefix) => {
    const result = String(redactOAuthValue(`see ${prefix}${quote}${LINK} view=${STATE}${quote} statusCode=500`));
    expect(result).not.toMatch(/test-(left|right|link-token|state)/);
    expect(result).toMatch(/ statusCode=500$/);
  });

  it("removes userinfo that runs on past an encoded quote around an embedded scheme in text", () => {
    const userinfo = ["test-user%22", "test-password"].join(":");
    const result = String(redactOAuthValue(`see /cb?%74oken=%22+https://${userinfo}${AT}example.test/ statusCode=500`));
    expect(result).not.toMatch(/test-(user|password)|example\.test/);
  });

  it("removes userinfo with a sub-delimiter after an encoded quote around an embedded scheme in text", () => {
    const userinfo = ["test-user%22;part", "test-password"].join(":");
    const result = String(redactOAuthValue(`see /cb?token=%22+https://${userinfo}${AT}example.test/ statusCode=500`));
    expect(result).not.toMatch(/test-(user|password)|part:/);
  });

  it("masks every byte of a kept route's quoted value that holds an inner credential key", () => {
    const authority = `next=https://h.test&code=test-left${AT}test-right`;
    const result = String(redactOAuthValue(`see /cb?${authority}#/r?token=%22${LINK} view=${STATE} code=${CODE}%22 statusCode=500`));
    expect(result).not.toMatch(/test-(left|right|link-token|state|oauth-code)/);
    expect(result).toMatch(/ statusCode=500$/);
  });

  it("masks Digest parameters continued after a quoted value at a URL's end", () => {
    const result = String(redactOAuthValue(
      `see https://app.test/#authorization = "Digest username=${LINK}", response=${CODE}\nstatusCode=500`,
    ));
    expect(result).not.toMatch(/response=|test-(link-token|oauth-code)/);
    expect(result).toMatch(/\nstatusCode=500$/);
  });

  it("removes userinfo with an ampersand after an encoded quote around an embedded scheme in text", () => {
    const userinfo = ["test-user%22&part", "test-password"].join(":");
    const input = `see https://app.test/cb?token=%22+https://${userinfo}${AT}example.test/%22&view=ok statusCode=500`;
    expect(String(redactOAuthValue(input))).not.toMatch(/test-(user|password)|part:/);
  });

  it("masks a kept route's double-quoted value that holds an apostrophe", () => {
    const authority = `next=https://h.test&code=test-left${AT}test-right`;
    const result = String(redactOAuthValue(`see /cb?${authority}#/r?token=%22${LINK} view=${STATE}'s%22 statusCode=500`));
    expect(result).not.toMatch(/test-(left|right|link-token|state)/);
    expect(result).toMatch(/ statusCode=500$/);
  });

  it("masks Digest parameters continued after a quoted value inside a URL's fragment", () => {
    const result = String(redactOAuthValue(
      `see https://app.test/#authorization=%22Digest+username%3D${LINK}%22, response=${CODE}\nstatusCode=500`,
    ));
    expect(result).not.toMatch(/response=|test-(link-token|oauth-code)/);
    expect(result).toMatch(/\nstatusCode=500$/);
  });

  it("keeps public parameters after an encoded quote around an embedded scheme in a text URL", () => {
    const email = `user${AT}example.test`;
    const url = `https://app.test/cb?token=%22+https://private.test%22&email=${email}`;
    const kept = String(redactOAuthValue(`see ${url}&view=ok`));
    expect(kept).not.toContain("private.test");
    expect(kept).toMatch(/&email=user(@|%40)example\.test&view=ok$/);
    const header = String(redactOAuthValue(`see ${url}&authorization=%22Digest%22 username=${LINK} response=${CODE}\nstatusCode=500`));
    expect(header).not.toMatch(/private\.test|username=|response=|test-(link-token|oauth-code)/);
    expect(header).toMatch(/\nstatusCode=500$/);
  });

  it("keeps public parameters after the quote enclosing an embedded authority", () => {
    const email = `user${AT}example.test`;
    for (const quote of ['"', "'", "%22", "%27"]) {
      const query = `token=${quote}https://private.test${quote}&email=${email}&view=ok`;
      const relative = `/cb?${query}`;
      const absolute = `https://app.test${relative}`;
      expect(redactOAuthValue(relative)).toBe(`/cb?token=[REDACTED]&email=${email}&view=ok`);
      for (const value of [absolute, new URL(absolute)]) {
        const url = new URL(String(redactOAuthValue(value)));
        expect(Object.fromEntries(url.searchParams)).toEqual({ token: "[REDACTED]", email, view: "ok" });
      }
      const text = String(redactOAuthValue(`see ${absolute}`));
      expect(text).not.toContain("private.test");
      expect(text).toMatch(/&email=user(?:@|%40)example\.test&view=ok$/);
    }
  });

  it.each(["authorization", "proxy-authorization"])("masks the full %s payload past an embedded URL", (key) => {
    for (const scheme of ["Basic", "Digest"]) {
      for (const [separator, lineBreak] of [["=", "\n"], [" = ", "\r\n"]]) {
        const embedded = `https://app.test/#%74oken=%22"${key}${separator}${scheme} username=${LINK} response=${CODE}`;
        for (const prefix of ["see ", "see /cb?next="]) {
          const value = `${prefix}${embedded}${lineBreak}statusCode=500`;
          const redacted = String(redactOAuthValue(value));
          expect(redacted).not.toMatch(/test-(link-token|oauth-code)|username=|response=/);
          expect(redacted).toContain(`[REDACTED]${lineBreak}statusCode=500`);
        }
        expect(redactOAuthValue(embedded)).toBe("https://app.test/");
      }
      // A payload folded onto the next line after the separator.
      for (const [separator, fold, lineBreak] of [[" =", "\r\n\t", "\r\n"], [" :", "\n ", "\n"]]) {
        const folded = `see https://app.test/#${key}${separator}${fold}${scheme} username=${LINK}${lineBreak}statusCode=500`;
        expect(redactOAuthValue(folded))
          .toBe(`see https://app.test/${separator}${fold}[REDACTED]${lineBreak}statusCode=500`);
      }
      // A quoted scheme with its parameters after it.
      const quoted = `see https://app.test/#%74oken=%22"${key} = "${scheme}" username=${LINK}\nstatusCode=500`;
      expect(redactOAuthValue(quoted)).toBe("see https://app.test/ = [REDACTED]\nstatusCode=500");
      // A prefixed header key is an authorization key, as on its own line.
      for (const prefixed of [`x-${key}`, `1-${key}`]) {
        for (const separator of ["=", " = "]) {
          const value = `see https://app.test/#${prefixed}${separator}${scheme} username=${LINK}\nstatusCode=500`;
          expect(String(redactOAuthValue(value))).toMatch(/^see https:\/\/app\.test\/(?: =)? \[REDACTED\]\nstatusCode=500$/);
        }
      }
    }
  });

  it.each(
    ["authorization", "proxy-authorization"].flatMap((key) =>
      ["Digest", "Basic"].flatMap((scheme) =>
        ['%22"', "%27'", '""', "''", "%22%22"].map((quote) => [key, scheme, quote] as const))),
  )("masks the same-line %s %s parameters after the rewritten quote %s", (key, scheme, quote) => {
    const header = `%74oken=${quote}${key}=${scheme} username=${LINK} response=${CODE}`;
    const result = String(redactOAuthValue(`note ${header} https://example.test/\r\nstatusCode=500`));
    expect(result).not.toMatch(/username=|response=|test-(link-token|oauth-code)/);
    expect(result).toMatch(/\r\nstatusCode=500$/);
  });

  it("ends a complete authorization payload after a rewritten quote at its closing quote", () => {
    const header = (key: string) => `note %74oken=%22"${key}="Basic ${LINK}" statusCode=500 https://example.test/`;
    expect(String(redactOAuthValue(header("authorization")))).toMatch(/^[^]*"\[REDACTED\]" statusCode=500 https:\/\/example\.test\/$/);
    // As on its own (`proxy-authorization="Basic …" statusCode=500`), the
    // proxy-authorization line is masked to its end.
    expect(String(redactOAuthValue(header("proxy-authorization")))).not.toContain(LINK);
  });

  it.each(["authorization", "proxy-authorization"])("masks %s after a rewritten quote at a URL's end", (key) => {
    const embedded = `see https://app.test/#%74oken=%22"${key}=${LINK} response=${CODE}`;
    expect(redactOAuthValue(`${embedded}\r\nstatusCode=500`)).toBe("see https://app.test/ [REDACTED]\r\nstatusCode=500");
  });

  it.each(['"', "%22"])("ends a complete authorization payload quoted with %s before the next public field", (quote) => {
    expect(redactOAuthValue(`see https://app.test/#authorization = ${quote}Basic ${LINK}${quote} statusCode=500`))
      .toBe(`see https://app.test/ = ${quote}[REDACTED]${quote} statusCode=500`);
  });

  it.each(["authorization", "proxy-authorization"])("masks %s parameters following an encoded quote around only the scheme", (key) => {
    const input = `see https://app.test/#${key}=%22Digest%22 username=${LINK} response=${CODE}\nstatusCode=500`;
    const result = String(redactOAuthValue(input));
    expect(result).not.toMatch(/username=|response=|test-(link-token|oauth-code)/);
    expect(result).toMatch(/\nstatusCode=500$/);
  });

  it("reads a key glued to a closing quote alike in either spelling of the quote", () => {
    expect(redactOAuthValue(`note %74oken=%22"token=${LINK} https://example.test/`))
      .toBe("note %74oken=%22[REDACTED]%22token=[REDACTED] https://example.test/");
    expect(redactOAuthValue(`note %74oken=%27'token=${LINK} https://example.test/`))
      .toBe("note %74oken=%27[REDACTED]%27token=[REDACTED] https://example.test/");
    expect(redactOAuthValue(`note %74oken=%22%22token=${LINK} https://example.test/`))
      .toBe("note %74oken=%22[REDACTED]%22token=[REDACTED] https://example.test/");
    for (const [open, close] of [["%22", '"'], ["%27", "'"], ["%22", "%22"]]) {
      const pair = `%74oken=${open}${close}token=${LINK}`;
      for (const value of [`/cb?${pair}&view=ok`, `/cb#/r?${pair}&view=ok`, `https://app.test/cb?${pair}&view=ok`, new URL(`https://app.test/cb?${pair}&view=ok`)]) {
        const redacted = String(redactOAuthValue(value));
        expect(redacted).not.toContain(LINK);
        expect(redacted).toMatch(/[?&]view=ok$/);
      }
      // In a path, where a URL's parser writes a raw `"` as `%22`.
      for (const value of [`/${pair}?view=ok`, `https://app.test/${pair}?view=ok`, new URL(`https://app.test/${pair}?view=ok`)]) {
        const redacted = String(redactOAuthValue(value));
        expect(redacted).not.toContain(LINK);
        expect(redacted).toMatch(/\?view=ok$/);
      }
      // An embedded URL in text keeps the public parameter after the pair.
      expect(redactOAuthValue(`see https://app.test/?state=${open}${close}token=${LINK}&view=ok statusCode=500`))
        .toBe("see https://app.test/?state=%5BREDACTED%5D&view=ok statusCode=500");
    }
    // Only the quote the pass wrote after its marker leads a key: an input
    // `%22` before a key keeps its parameter whole.
    for (const value of [`https://app.test/cb?%22token=test-left;tag=test-tail&statusCode=500`, new URL(`https://app.test/cb?%22token=test-left;tag=test-tail&statusCode=500`)]) {
      expect(redactOAuthValue(value)).toBe("https://app.test/cb?%22token=%5BREDACTED%5D&statusCode=500");
    }
    expect(redactOAuthValue(`see https://app.test/cb?%22token=${LINK}&statusCode=500 next=ok`))
      .toBe("see https://app.test/cb?%22token=%5BREDACTED%5D&statusCode=500 next=ok");
    const finalLayer = `/cb?redirect=${encodeURIComponent(encodeURIComponent("/x?note=%22oauthCode=test-example"))}`;
    expect(redactOAuthValue(finalLayer)).toBe(finalLayer);
    // A glued key in a removed fragment still continues past the URL.
    for (const [open, close] of [["%22", '"'], ["%27", "'"]]) {
      expect(redactOAuthValue(`see https://app.test/#%74oken=${open}${close}token=test-left test-tail statusCode=500`))
        .toBe("see https://app.test/ [REDACTED] statusCode=500");
    }
    expect(redactOAuthValue(`note %74oken=%22"token=${LINK} https://example.test/`, { redactionMarker: "<x>" }))
      .toBe("note %74oken=%22<x>%22token=<x> https://example.test/");
    // A custom marker as a URL path serializes it still leads the key.
    for (const value of [`https://app.test/%74oken=%22"token=${LINK}?view=ok`, new URL(`https://app.test/%74oken=%22"token=${LINK}?view=ok`)]) {
      expect(redactOAuthValue(value, { redactionMarker: "<x>" })).toBe("https://app.test/%74oken=%22%3Cx%3E%22token=%3Cx%3E?view=ok");
    }
    // An empty marker leaves no trace, so the quote it closes still leads the key.
    for (const value of [`https://app.test/%74oken=%22"token=${LINK}?view=ok`, new URL(`https://app.test/%74oken=%22"token=${LINK}?view=ok`)]) {
      expect(redactOAuthValue(value, { redactionMarker: "" })).toBe("https://app.test/%74oken=%22%22token=?view=ok");
    }
    // Marker text from the caller in a query parameter key keeps the parameter whole.
    expect(redactOAuthValue("https://app.test/cb?[REDACTED]%22token=test-left;tag=test-tail&view=ok"))
      .toBe("https://app.test/cb?[REDACTED]%22token=%5BREDACTED%5D&view=ok");
    // Both continuation scans past a removed fragment read the same key.
    expect(redactOAuthValue('see https://app.test/#%74oken=%22"token = test-tail statusCode=500'))
      .toBe("see https://app.test/ = [REDACTED] statusCode=500");
    for (const key of ["authorization", "proxy-authorization"]) {
      expect(redactOAuthValue(`see https://app.test/#%74oken=%22"${key}=Digest username=test-tail`))
        .toBe("see https://app.test/ [REDACTED]");
    }
    // The closing quote keeps the opening spelling, so an embedded URL in
    // text runs on past an apostrophe.
    expect(redactOAuthValue("see https://app.test/?state=%27it's?test-tail %27&next=https://h.test"))
      .toBe("see https://app.test/?state=%5BREDACTED%5D %27&next=https://h.test/");
    // A quote of the other kind does not close it: the value runs to the line end.
    for (const [open, close] of [["%22", "%27"], ['"', "%22"], ["'", "%27"]]) {
      const pair = `%74oken=${open}${close}token=${LINK}`;
      for (const value of [`note ${pair} https://example.test/`, `/cb?${pair}&view=ok`, `https://app.test/cb?${pair}&view=ok`, new URL(`https://app.test/cb?${pair}&view=ok`)]) {
        expect(String(redactOAuthValue(value))).not.toContain(LINK);
      }
    }
  });
});

describe("one credential extent rule for every pass", () => {
  // Built at runtime so no committed literal reads as an HTTP credential.
  const USER = ["test", "user"].join("-");
  const PROOF = ["test", "signature"].join("-");
  const BASIC = ["test", "basic", "cred"].join("-");
  const DIGEST = `Digest username=${USER} response=${PROOF}`;
  const expectMasked = (value: string) => {
    const redacted = String(redactOAuthValue(value));
    for (const secret of [LINK, CODE, USER, PROOF, BASIC]) expect(redacted).not.toContain(secret);
    return redacted;
  };

  it("masks an authorization payload glued inside an earlier credential's value to its line end", () => {
    const leads = [`token=${LINK}`, `code=${CODE}`, `access_token=${LINK}`];
    const payloads = [
      DIGEST,
      `Basic ${BASIC} trailing`,
      `"Digest username=${USER}", response=${PROOF}`,
      `%22Digest username=${USER}%22, response=${PROOF}`,
    ];
    for (const lead of leads) {
      for (const glue of ["&", ";", ","]) {
        for (const key of ["authorization", "proxy-authorization"]) {
          for (const payload of payloads) {
            for (const eol of ["\n", "\r\n"]) {
              for (const tail of [" https://example.test/", ""]) {
                const redacted = expectMasked(`note ${lead}${glue}${key}=${payload}${tail}${eol}next=public`);
                expect(redacted).toMatch(/\r?\nnext=public$/);
              }
            }
          }
        }
      }
    }
    expect(redactOAuthValue(`note token=${LINK}&authorization=${DIGEST} https://example.test/`)).toBe(
      "note token=[REDACTED]",
    );
    // A key led by a rewritten quote keeps the same extent.
    for (const quote of ['%22"', "%27'"]) {
      const redacted = expectMasked(`note %74oken=${quote}authorization=${DIGEST} https://example.test/\nnext=public`);
      expect(redacted).toMatch(/\nnext=public$/);
    }
  });

  it("masks an unclosed later raw quote's value to its free-text end", () => {
    expect(expectMasked(`note %74oken=%22a&code=" ${CODE} https://example.test/`)).toContain("https://example.test/");
    expectMasked(`note %74oken=%22a&code=' ${CODE} https://example.test/`);
  });

  it("continues a Digest parameter list after a raw or encoded comma, inside and after a URL", () => {
    for (const comma of ["%2C", "%2c", " %2C", "%20%2c", ","]) {
      for (const value of [
        `see https://app.test/#authorization=%22Digest username=${USER}%22${comma} response=${PROOF}`,
        `see https://app.test/#authorization="Digest username=${USER}"${comma} response=${PROOF}\nnext=public`,
        `see authorization="Digest username=${USER}"${comma} response=${PROOF}\nnext=public`,
        `see authorization=%22Digest username=${USER}%22${comma} response=${PROOF}\nnext=public`,
      ]) {
        const redacted = expectMasked(value);
        if (value.endsWith("next=public")) expect(redacted).toMatch(/\nnext=public$/);
      }
    }
  });

  it("ends a one-token scheme's closed quoted payload at its close", () => {
    expect(redactOAuthValue(`see https://app.test/#authorization=%22Basic ${BASIC}%22, statusCode=500`)).toBe(
      "see https://app.test/ statusCode=500",
    );
    for (const [value, expected] of [
      [`see authorization="Basic ${BASIC}", statusCode=500`, 'see authorization="[REDACTED]", statusCode=500'],
      [`see authorization=%22Basic ${BASIC}%22, statusCode=500`, "see authorization=%22[REDACTED]%22, statusCode=500"],
      [`see authorization="Basic ${BASIC}"\t\t, statusCode=500`, 'see authorization="[REDACTED]"\t\t, statusCode=500'],
      [`see proxy-authorization: "Bearer ${BASIC}" statusCode=500`, 'see proxy-authorization: "[REDACTED]" statusCode=500'],
    ]) {
      expect(redactOAuthValue(value)).toBe(expected);
    }
    // A quote around the scheme alone, or one glued to more text, ends nothing.
    for (const value of [
      `see authorization="Basic" ${BASIC} statusCode=500`,
      `see authorization="Basic ${BASIC}"${BASIC} statusCode=500`,
      `see authorization="a&code="${CODE} view=${BASIC}"`,
    ]) {
      expect(redactOAuthValue(value)).toBe("see authorization=[REDACTED]");
    }
  });

  it("reads a quoted marker in the caller's text like any payload", () => {
    for (const marker of ["[REDACTED]", "%5BREDACTED%5D", ""]) {
      for (const prefix of ["see ", "see https://app.test/ "]) {
        const value = `${prefix}authorization="${marker}", response=${PROOF}\nnext=public`;
        expect(String(redactOAuthValue(value))).not.toContain(PROOF);
      }
    }
    expect(String(redactOAuthValue(`see authorization="x", response=${PROOF}`, { redactionMarker: "" }))).not.toContain(PROOF);
  });

  it("ends an unclosed quoted authorization payload with its own line", () => {
    for (const eol of ["\n", "\r\n"]) {
      for (const value of [
        `see authorization="Digest username=${USER}${eol}next=public`,
        `see authorization=%22Digest username=${USER}${eol}next=public`,
        `see https://app.test/ proxy-authorization: 'Basic ${BASIC}${eol}next=public`,
        `see authorization =${eol}  "Digest username=${USER}${eol}next=public`,
      ]) {
        expect(expectMasked(value)).toMatch(/\r?\nnext=public$/);
      }
    }
    // In a whole URL a quoted scheme's payload runs to the URL's end.
    for (const key of ["authorization", "p;proxy-authorization"]) {
      expectMasked(`https://app.test/${key}=%22Digest%22 username=${USER} statusCode=500`);
    }
  });

  it("reads a glued authorization key with the standalone key boundary", () => {
    for (const key of ["reauthorization", "authorization_status", "preauthorization"]) {
      expect(redactOAuthValue(`note token=${LINK}&${key}=done statusCode=500`)).toBe(
        "note token=[REDACTED] statusCode=500",
      );
    }
    expectMasked(`note token=${LINK}&x-authorization=Digest username=${USER} statusCode=500`);
  });

  it("ends an encoded quoted one-token payload before an encoded separator", () => {
    for (const separator of ["%2C", "%2c", "%20%2C", "%09,"]) {
      expect(redactOAuthValue(`see authorization=%22Basic ${BASIC}%22${separator} statusCode=500`)).toBe(
        `see authorization=%22[REDACTED]%22${separator} statusCode=500`,
      );
      const redacted = expectMasked(`see authorization=%22Digest username=${USER}%22${separator} response=${PROOF}\nnext=public`);
      expect(redacted).toMatch(/\nnext=public$/);
    }
  });

  it("keeps the quote pass's one-token close through the trailing-URL pass", () => {
    for (const key of ["authorization", "proxy-authorization"]) {
      for (const [open, close] of [["%22", "%22"], ["%27", "%27"]]) {
        for (const comma of ["%2C", ","]) {
          expect(redactOAuthValue(`see https://app.test/#${key} = ${open}Basic+${BASIC}${close}${comma} statusCode=500`)).toBe(
            `see https://app.test/ = ${open}[REDACTED]${close}${comma} statusCode=500`,
          );
        }
      }
      const redacted = expectMasked(`see https://app.test/#${key} = %22Digest username=${USER}%22%2C response=${PROOF}\nnext=public`);
      expect(redacted).toMatch(/\nnext=public$/);
    }
  });

  it("never closes a quoted authorization payload with the next line's quote", () => {
    for (const eol of ["\n", "\r\n"]) {
      for (const quote of ['"', "'"]) {
        expect(redactOAuthValue(`see authorization=${quote}Basic ${BASIC}${eol}statusCode=${quote}500${quote}`)).toBe(
          `see authorization=[REDACTED]${eol}statusCode=${quote}500${quote}`,
        );
      }
    }
  });

  it("masks text glued to a closed authorization quote and every glued authorization key", () => {
    for (const glued of ["/test-tail", "x", "%2Ftest-tail"]) {
      expect(redactOAuthValue(`see authorization="Basic ${BASIC}"${glued} statusCode=500`)).toBe("see authorization=[REDACTED]");
    }
    expectMasked(`note token=${LINK}&authorization="Basic ${BASIC}"&proxy-authorization=${DIGEST} https://example.test/`);
    expectMasked(`note code=${CODE}&authorization=Basic ${BASIC}&authorization=${DIGEST}`);
  });

  it("ends a URL parameter's Digest continuation at the next parameter", () => {
    const parameter = `authorization=%22Digest+username%3D${USER}%22%2Cresponse%3D${PROOF}&statusCode=500`;
    for (const value of [`https://h.test/?${parameter}`, new URL(`https://h.test/?${parameter}`), `/cb?${parameter}`, `/cb#${parameter}`]) {
      const redacted = String(redactOAuthValue(value));
      expect(redacted).not.toMatch(new RegExp(`${USER}|${PROOF}`));
      expect(redacted).toMatch(/&statusCode=500$/);
    }
  });

  it("keeps folded payloads, URL structure and the next line's fields as separate spans", () => {
    for (const eol of ["\n", "\r\n"]) {
      expectMasked(`see authorization="Digest username=${USER},${eol}\tresponse=${PROOF}" https://example.test/`);
      expect(redactOAuthValue(`see %74oken=%22a&code="${eol}statusCode=500 https://app.test/`)).toMatch(
        new RegExp(`${eol}statusCode=500 https://app.test/$`),
      );
    }
    expect(redactOAuthValue(`/cb;authorization=%22Basic+${BASIC}%22?statusCode=500#token=${LINK}`)).toBe(
      "/cb;authorization=%22[REDACTED]%22?statusCode=500#token=[REDACTED]",
    );
    expect(redactOAuthValue("https://h.test/?x%2Ecode=test-left;view=test-right&statusCode=500")).toBe(
      "https://h.test/?x%2Ecode=%5BREDACTED%5D&statusCode=500",
    );
  });

  it("masks the whole value of a parameter whose key names a credential", () => {
    for (const key of ["access.token", "x.code", "a-token", "%74oken"]) {
      const parameter = `${key}=test-left;view=test-right&statusCode=500`;
      for (const value of [
        `https://h.test/?${parameter}`,
        `/cb?${parameter}`,
        `/cb#${parameter}`,
        `https://h.test/cb?redirect=${encodeURIComponent(`/cb?${parameter}`)}`,
        `https://h.test/cb?redirect=${encodeURIComponent(`https://h.test/?${parameter}`)}`,
        new URL(`https://h.test/?${parameter}`),
      ]) {
        const redacted = String(redactOAuthValue(value));
        expect(redacted).not.toMatch(/test-left|test-right/);
        expect(redacted).toContain("statusCode");
      }
    }
    expect(redactOAuthValue("https://h.test/?access.token=test-left;view=test-right&statusCode=500")).toBe(
      "https://h.test/?access.token=%5BREDACTED%5D&statusCode=500",
    );
    // A `;` starts the credential key inside the raw key: its value is masked.
    expect(redactOAuthValue(`https://h.test/?view;state=${STATE}&statusCode=500`)).toBe(
      "https://h.test/?view;state=[REDACTED]&statusCode=500",
    );
  });
});

describe("one final-layer key rule for userinfo and parameters", () => {
  const twice = (value: string) => encodeURIComponent(encodeURIComponent(value));
  const inner = (key: string, value: string) => `https://h.test/x?next=https://h.test&${key}=${value}&view=ok`;
  const semicolon = (key: string) => `https://h.test/x?next=prefix;https://h.test&${key}=test-left${AT}test-right&view=ok`;

  it("reads a visible key at the last decode layer as a credential in the userinfo pass too", () => {
    for (const base of ["https://app.test/cb", "/cb"]) {
      for (const value of [inner("code", `test-left${AT}test-right`), semicolon("code")]) {
        const redacted = String(redactOAuthValue(`${base}?redirect=${twice(value)}`));
        expect(redacted).not.toMatch(/test-left|test-right/);
      }
      expect(redactOAuthValue(`${base}?redirect=${twice(inner("code", "test-left"))}`))
        .toContain("%2526code%253D%255BREDACTED%255D%2526view%253Dok");
    }
  });

  it("decodes no key a third time: every pass reads a key spelled only after it as public", () => {
    // `%252563ode` is `code` only after a third decode, beyond the two-layer budget.
    const asPublic = (key: string, value: string) =>
      String(redactOAuthValue(value.replace("%252563ode", "%252576iew"))).replace("%252576iew", key);
    for (const base of ["https://app.test/cb", "/cb"]) {
      for (const value of [inner("%63ode", `test-left${AT}test-right`), semicolon("%63ode"), inner("%63ode", "test-left")]) {
        const input = `${base}?redirect=${twice(value)}`;
        expect(redactOAuthValue(input)).toBe(asPublic("%252563ode", input));
      }
      expect(redactOAuthValue(`${base}?redirect=%252Fx%253F%252563ode%253Dtest-public%2526view%253Dok`))
        .toBe(`${base}?redirect=%252Fx%253F%252563ode%253Dtest-public%2526view%253Dok`);
      expect(redactOAuthValue(`${base}?redirect=%252Fx%2523%252563ode%253Dtest-public`))
        .toBe(`${base}?redirect=%252Fx%2523%252563ode%253Dtest-public`);
      // A key visible within the budget is still read.
      expect(redactOAuthValue(`${base}?redirect=%2Fx%3F%2563ode%3D${CODE}`)).not.toContain(CODE);
      expect(redactOAuthValue(`${base}?redirect=%252Fx%253Fcode%253D${CODE}`)).not.toContain(CODE);
    }
  });
});

describe("a quoted authorization payload's close in text and in a URL", () => {
  const TAIL = ["test-tail", "secret"].join("-");
  const payloads = ['"Basic test-basic"', '"Digest username=test-user"', "%22Basic test-basic%22", "%22Digest username=test-user%22"];

  it("masks text glued to the close in free text to the end of its line", () => {
    for (const key of ["authorization", "proxy-authorization"]) {
      for (const payload of payloads) {
        for (const glue of ["+", "?", "#", "&", ";"]) {
          for (const lineBreak of ["\n", "\r\n"]) {
            const redacted = String(redactOAuthValue(`see ${key}=${payload}${glue}${TAIL} more${lineBreak}statusCode=500`));
            expect(redacted).toBe(`see ${key}=[REDACTED]${lineBreak}statusCode=500`);
          }
        }
      }
    }
  });

  it("ends the payload at its parameter in a URL, keeping the next parameter", () => {
    for (const payload of ["%22Basic%20test-basic%22", "%22Digest%20username=test-user%22", '"Basic%20test-basic"']) {
      for (const glue of ["+", "?", "%2B"]) {
        for (const prefix of ["/cb?x=1&", "/cb#x=1&", "https://app.test/cb?x=1&"]) {
          const redacted = String(redactOAuthValue(`${prefix}authorization=${payload}${glue}${TAIL}&view=ok`));
          expect(redacted).not.toContain(TAIL);
          expect(redacted).not.toContain("test-basic");
          // `%2B` is data glued to the close, so only `+` and `?` end it here.
          if (glue !== "%2B") expect(redacted).toMatch(/&view=ok$/);
        }
      }
    }
  });

  it("reads a `+` or `&` glued to the close in a URL path as part of the payload", () => {
    for (const path of [
      `/authorization="Basic test-basic"+${TAIL}`,
      `/authorization="Digest username=test-user"&${TAIL}`,
      `/x;proxy-authorization=%22Digest%20username=test-user%22+${TAIL}`,
    ]) {
      for (const value of [`https://app.test${path}?view=ok`, new URL(`https://app.test${path}?view=ok`)]) {
        expect(redactOAuthValue(value)).toBe(`https://app.test${path.slice(0, path.indexOf("=") + 1)}[REDACTED]?view=ok`);
      }
      expect(redactOAuthValue(`/cb${path.replaceAll(" ", "%20")}?view=ok`))
        .toBe(`/cb${path.slice(0, path.indexOf("=") + 1)}[REDACTED]?view=ok`);
    }
  });

  it("reads a close inside an embedded or relative URL with that URL part's separators", () => {
    expect(redactOAuthValue("see https://app.test/cb#authorization=%22Basic%20test-basic%22&view=ok statusCode=500"))
      .toBe("see https://app.test/cb statusCode=500");
    expect(redactOAuthValue("/cb;authorization=%22Basic%20test-basic%22;view=ok?statusCode=500"))
      .toBe("/cb;authorization=%22[REDACTED]%22;view=ok?statusCode=500");
    // Text after an embedded URL is still text.
    expect(redactOAuthValue(`see https://app.test/cb authorization="Basic test-basic"+${TAIL} x`))
      .toBe("see https://app.test/cb authorization=[REDACTED]");
  });

  it("ends a payload in a URL embedded in text at that URL part's separator", () => {
    const keep = (prefix: string, payload: string, rest: string) => {
      const redacted = String(redactOAuthValue(`see https://app.test/cb${prefix}=${payload}${rest} statusCode=500`));
      expect(redacted).not.toMatch(/test-basic|test-user|test-signature|test-tail/);
      expect(redacted.startsWith(`see https://app.test/cb${prefix}=`)).toBe(true);
      expect(redacted.endsWith(`[REDACTED]${rest} statusCode=500`) || redacted.endsWith(`[REDACTED]%22${rest} statusCode=500`) ||
        redacted.endsWith(`[REDACTED]%27${rest} statusCode=500`)).toBe(true);
    };
    for (const key of ["authorization", "proxy-authorization"]) {
      for (const [open, close] of [["%22", "%22"], ["%27", "%27"]]) {
        const basic = `${open}Basic%20test-basic${close}`;
        const digest = `${open}Digest%20username=test-user${close},%20response=test-signature`;
        for (const payload of [`${basic}+${TAIL}`, basic, digest]) {
          keep(`;${key}`, payload, "?view=ok");
          keep(`?${key}`, payload, "&view=ok");
        }
      }
    }
    // Text glued to the close in a path (`;tail`, `%3Btail`) is still masked, up to the query.
    for (const glue of [";", "%3B"]) {
      expect(redactOAuthValue(`see https://app.test/cb;authorization=%22test-basic%22${glue}test-signature?view=ok statusCode=500`))
        .toBe("see https://app.test/cb;authorization=[REDACTED]?view=ok statusCode=500");
    }
    // A fragment holding a credential is dropped; the text after the URL stays.
    expect(redactOAuthValue(`see https://app.test/cb#authorization=%22Basic%20test-basic%22+${TAIL}&view=ok statusCode=500`))
      .toBe("see https://app.test/cb statusCode=500");
    // A payload that runs to the end of the URL still runs on as text, and so
    // does one after a scheme the URL matcher rejects (`1https:`).
    for (const value of [
      `see 1https://app.test/cb;authorization=%22Basic%20test-basic%22+${TAIL}?test-signature`,
      // A URL the parser rejects (`h.test:bad`) is text too.
      `see https://h.test:bad/cb;authorization=%22Basic%20test-basic%22+${TAIL}?test-signature`,
      "see https://h.test:bad/cb;proxy-authorization=Basic%20test-basic?test-signature",
      "see https://app.test/cb;authorization=%22Digest%20username=test-user%22, response=test-signature statusCode=500",
      "see https://app.test/cb?authorization=Basic test-basic statusCode=500",
      "see https://app.test/cb;authorization=Basic?x test-basic",
    ]) {
      expect(redactOAuthValue(value)).not.toMatch(/test-basic|test-signature/);
    }
  });

  it("ends a path parameter's continued payload at the query's ?", () => {
    for (const key of ["authorization", "proxy-authorization"]) {
      const path = `/cb;${key}=%22Digest%20username=test-user%22,%20response=test-signature`;
      expect(redactOAuthValue(`${path}?view=ok`)).toBe(`/cb;${key}=[REDACTED]?view=ok`);
      for (const value of [`https://app.test${path}?view=ok`, new URL(`https://app.test${path}?view=ok`)]) {
        expect(redactOAuthValue(value)).toBe(`https://app.test/cb;${key}=[REDACTED]?view=ok`);
      }
      // A `?` inside the quoted payload stays masked.
      expect(redactOAuthValue(`/cb;${key}=%22Digest%20username=test-user?x%22,%20x?view=ok`))
        .toBe(`/cb;${key}=[REDACTED]?view=ok`);
    }
  });
});

describe("a raw parameter key with an inner key", () => {
  it("masks only the inner key's value for `:` as for `;`", () => {
    const tail = "test-left;display=public&statusCode=500";
    for (const [value, expected] of [
      [`https://h.test/?view:state=${tail}`, "https://h.test/?view:state=[REDACTED];display=public&statusCode=500"],
      [`/cb?view:state=${tail}`, "/cb?view:state=[REDACTED];display=public&statusCode=500"],
      [`/cb#view:state=${tail}`, "/cb#view:state=[REDACTED];display=public&statusCode=500"],
    ] as const) {
      expect(redactOAuthValue(value)).toBe(expected);
    }
    expect(redactOAuthValue(new URL(`https://h.test/?view:state=${tail}`)))
      .toBe("https://h.test/?view:state=[REDACTED];display=public&statusCode=500");
  });

  it("owns a quoted value under an inner key whole, with the text glued after its close", () => {
    const tail = ["test", "tail"].join("-");
    for (const key of ["view:state", "view;state"]) {
      for (const quoted of ['"test-state"', "%22test-state%22"]) {
        for (const prefix of ["/cb?", "/cb#", "https://h.test/?"]) {
          const redacted = String(redactOAuthValue(`${prefix}${key}=${quoted}+${tail}&next=ok`));
          expect(redacted).not.toMatch(/test-state|test-tail/);
          expect(redacted).toMatch(/&next=ok$/);
        }
      }
    }
  });

  it("keeps a sibling assignment after a quoted inner-key value", () => {
    for (const quoted of ['"test-state"', "%22test-state%22"]) {
      for (const prefix of ["/cb?", "/cb#", "https://h.test/?"]) {
        const redacted = String(redactOAuthValue(`${prefix}view;state=${quoted};display=public&statusCode=500`));
        expect(redacted).not.toContain("test-state");
        expect(redacted).toMatch(/;display=public&statusCode=500$/);
      }
    }
  });

  it("owns an inner-key value whole when no sibling key= field follows its masked value", () => {
    const left = ["test", "left"].join("-");
    const right = ["test", "right"].join("-");
    for (const quoted of [`"${left}"`, `%22${left}%22`, `'${left}'`, `%27${left}%27`, left]) {
      for (const tail of [`;${right}`, `%3B${right}`, `+${right}`]) {
        for (const key of ["view:state", "view;state"]) {
          for (const prefix of ["/cb?", "/cb#", "https://h.test/?"]) {
            const redacted = String(redactOAuthValue(`${prefix}${key}=${quoted}${tail}`));
            expect(redacted).not.toMatch(/test-left|test-right/);
          }
          const redacted = String(redactOAuthValue(new URL(`https://h.test/?${key}=${quoted}${tail}&next=ok`)));
          expect(redacted).not.toMatch(/test-left|test-right/);
          expect(redacted).toMatch(/&next=ok$/);
        }
      }
      for (const prefix of ["/cb?", "/cb#", "https://h.test/?"]) {
        const redacted = String(redactOAuthValue(`${prefix}view:state=${quoted};${right}&next=ok`));
        expect(redacted).not.toMatch(/test-left|test-right/);
        expect(redacted).toMatch(/&next=ok$/);
      }
    }
  });

  it("keeps whole-value ownership for a dotted key after an inner separator", () => {
    for (const key of ["view:route.code", "view;a.state", "view+x.token"]) {
      for (const prefix of ["/cb?", "/cb#", "https://h.test/?"]) {
        const redacted = String(redactOAuthValue(`${prefix}${key}=test-left;view=test-right&statusCode=500`));
        expect(redacted).not.toMatch(/test-left|test-right/);
        expect(redacted).toMatch(/&statusCode=500$/);
      }
    }
  });

  it("keeps a sibling field after a comma or a sibling credential after a quoted inner-key value", () => {
    expect(redactOAuthValue('/cb?view;state="test-left",display=public')).toBe('/cb?view;state="[REDACTED]",display=public');
    expect(redactOAuthValue("/cb?view:state=test-left;code=test-right&next=ok"))
      .toBe("/cb?view:state=[REDACTED];code=[REDACTED]&next=ok");
    expect(redactOAuthValue("/cb?view:state=test-left;statusCode:500&next=ok"))
      .toBe("/cb?view:state=[REDACTED];statusCode:500&next=ok");
  });

  it("owns an inner-key value whole when a sibling field still holds encoded text", () => {
    const redirect = `redirect=%2Fshare%23token%3D${LINK}`;
    for (const value of [`%22test-left%22,${redirect}`, `test-left;${redirect}`]) {
      for (const input of [`https://h.test/?view:state=${value}&next=ok`, new URL(`https://h.test/?view:state=${value}&next=ok`)]) {
        const redacted = String(redactOAuthValue(input));
        expect(redacted).not.toMatch(/test-left|test-link-token/);
        expect(redacted).toMatch(/&next=ok$/);
      }
    }
    // Nor does a digit-led look-alike delimit a sibling, and text the scan kept
    // after a credential inside the raw key is decoded before it is kept.
    for (const glue of ["+0=", "+display.="]) {
      expect(redactOAuthValue(`/cb?view;state="test-left"${glue}test-tail&next=ok`)).toBe("/cb?view;state=[REDACTED]&next=ok");
    }
    const inKey = `view:token:state=%22test-left%22+test-tail;${redirect}&next=ok`;
    for (const input of [`https://h.test/?${inKey}`, new URL(`https://h.test/?${inKey}`)]) {
      const redacted = String(redactOAuthValue(input));
      expect(redacted).not.toMatch(/test-left|test-tail|test-link-token/);
      expect(redacted).toMatch(/&next=ok$/);
    }
    // Encoded public text in a sibling field stays.
    for (const prefix of ["/cb?", "/cb#"]) {
      expect(redactOAuthValue(`${prefix}view;state=test-left;display=hello%20world&next=ok`))
        .toBe(`${prefix}view;state=[REDACTED];display=hello%20world&next=ok`);
    }
    for (const input of ["https://h.test/?view;state=test-left;display=hello%20world&next=ok", new URL("https://h.test/?view;state=test-left;display=hello%20world&next=ok")]) {
      expect(redactOAuthValue(input)).toBe("https://h.test/?view;state=[REDACTED];display=hello%20world&next=ok");
    }
  });

  it("lets a key whose inner separator only decoding shows own its whole value", () => {
    for (const key of ["view%3Astate", "view%3Bstate", "view:%63ode", "view;%73tate"]) {
      expect(redactOAuthValue(`/cb?${key}=${STATE}&next=ok`)).toBe(`/cb?${key}=[REDACTED]&next=ok`);
      expect(redactOAuthValue(`/cb#${key}=${STATE}&next=ok`)).toBe(`/cb#${key}=[REDACTED]&next=ok`);
      expect(redactOAuthValue(`https://h.test/?${key}=${STATE}&next=ok`)).toBe(`https://h.test/?${key}=%5BREDACTED%5D&next=ok`);
    }
  });

  it("reads an encoded dotted key as a credential in the quote pass too", () => {
    const query = "x%2Ecode=%22test-left&display=test-right%22&next=ok";
    expect(redactOAuthValue(`/cb?${query}`)).toBe("/cb?x%2Ecode=[REDACTED]&next=ok");
    for (const value of [`https://h.test/cb?${query}`, new URL(`https://h.test/cb?${query}`)]) {
      expect(redactOAuthValue(value)).toBe("https://h.test/cb?x%2Ecode=%5BREDACTED%5D&next=ok");
    }
  });

  it("decodes a key once within the budget, never once more", () => {
    const value = "https://app.test/cb?redirect=%2Fx%3F%252563ode%3Dtest-public%26view%3Dok";
    expect(redactOAuthValue(value)).toBe(value);
    // A key before an authorization payload's close is read with the same budget.
    const twice = (text: string) => encodeURIComponent(encodeURIComponent(text));
    const header = (key: string) => `https://outer.test/?redirect=${twice(`see authorization="Basic test-value&${key}=" statusCode=500`)}`;
    expect(redactOAuthValue(header("%63ode"))).toBe(String(redactOAuthValue(header("%76iew"))).replace("%252576iew", "%252563ode"));
    expect(redactOAuthValue(header("%63ode"))).toContain("statusCode%253D500");
  });

  it("keeps whole-value ownership for dotted, prefixed and encoded keys", () => {
    for (const prefix of ["https://h.test/?", "/cb?", "/cb#"]) {
      for (const key of ["access.token", "x.code", "a-token", "%74oken"]) {
        const redacted = String(redactOAuthValue(`${prefix}${key}=test-left;view=test-right&statusCode=500`));
        expect(redacted).not.toMatch(/test-left|test-right/);
        expect(redacted).toMatch(/&statusCode=500$/);
      }
    }
  });
});

describe("keyless and escaped-key assignments", () => {
  it("redacts an encoded assignment in a relative query parameter with no raw =", () => {
    expect(redactOAuthValue(`/cb?token=one&code%3D${CODE}`)).toBe(
      "/cb?token=[REDACTED]&code%3D%5BREDACTED%5D",
    );
    expect(redactOAuthValue(`/cb?code%3D${CODE}`)).toBe("/cb?code%3D%5BREDACTED%5D");
    expect(redactOAuthValue("/cb?statusCode%3D200&plain")).toBe("/cb?statusCode%3D200&plain");
  });

  it("redacts an unquoted value after an escaped credential key ending an embedded URL", () => {
    expect(redactOAuthValue(`note https://h.test/?x%2eauthorization= ${LINK}`)).toBe(
      "note https://h.test/?x%2eauthorization=[REDACTED]",
    );
  });

  it("masks a value that starts with a separator, even before a key look-alike", () => {
    expect(redactOAuthValue("password=;abc=def")).toBe("password=[REDACTED]");
    expect(redactOAuthValue("user=bob password=,Xy:9z!")).toBe("user=bob password=[REDACTED]");
    expect(redactOAuthValue("login failed password: ;Xk:9z!")).toBe("login failed password: [REDACTED]");
    expect(redactOAuthValue("/p;token=,abc=def?x=1")).toBe("/p;token=[REDACTED]?x=1");
    expect(redactOAuthValue("token=  ;view=ok")).toBe("token=  [REDACTED]");
    expect(redactOAuthValue("token=\t x;view=ok")).toBe("token=\t [REDACTED];view=ok");
  });

  it("reads an embedded URL after a digit-led prefix that holds no scheme", () => {
    expect(redactOAuthValue(`42:/cb?next=https://h.test/x#${LINK}`)).toBe("42:/cb?next=https://h.test/x");
    expect(redactOAuthValue(`42:/cb?next=https://h.test/x?%74oken=${LINK}`)).toBe(
      "42:/cb?next=https://h.test/x?%74oken=%5BREDACTED%5D",
    );
    expect(redactOAuthValue(`404:/cb?next=https://h.test/x?redirect=%2Fshare%23token%3D${LINK}`)).toBe(
      "404:/cb?next=https://h.test/x?redirect=%2Fshare%23token%3D%5BREDACTED%5D",
    );
  });

  it("reads an embedded URL after several digit-led prefixes", () => {
    expect(redactOAuthValue(`42:/cb?at=7:/${withUserinfo("https://", "u", LINK, "h.test/x")}`)).toBe(
      "42:/cb?at=7:/https://h.test/x",
    );
    expect(redactOAuthValue(`42:/a/7:/${withUserinfo("https://", "u", LINK, "h.test/x")}`)).toBe(
      "42:/a/7:/https://h.test/x",
    );
    expect(redactOAuthValue(`42:/7:/https://h.test/x?%74oken=${LINK}`)).toBe(
      "42:/7:/https://h.test/x?%74oken=%5BREDACTED%5D",
    );
    expect(redactOAuthValue(`1:/2:/https://h.test/#${LINK}`)).toBe("1:/2:/https://h.test/");
  });

  it("masks a whole authorization payload after an escaped key ending an embedded URL", () => {
    expect(redactOAuthValue(`note https://h.test/?%61uthorization= Digest response=${LINK}`)).toBe(
      "note https://h.test/?%61uthorization=[REDACTED]",
    );
  });

  it("masks an escaped authorization key's payload when its scheme is inside an embedded URL", () => {
    for (const value of [
      `note https://h.test/?%61uthorization=Digest response=${LINK}`,
      `note https://h.test/?%61uthorization=Bearer ${LINK}`,
      `note https://h.test/?a=1&proxy%2Dauthorization=Bearer ${LINK}`,
      `note https://h.test/?%61uthorization=Digest username=u, response=${LINK}`,
      `note /cb?next=https://h.test/?%61uthorization=Bearer ${LINK}`,
      `note https://h.test/?x%2F%61uthorization=Digest https://b.test/?x=authorization=\n  Bearer ${LINK}`,
    ]) {
      expect(String(redactOAuthValue(value))).not.toContain(LINK);
    }
    expect(redactOAuthValue(`note https://h.test/?%61uthorization=abc&a=1 public text`)).toBe(
      "note https://h.test/?%61uthorization=[REDACTED]&a=1 public text",
    );
    for (const value of [
      `100%authorization=Bearer ${LINK}`,
      `50%authorization: Bearer ${LINK}`,
      `"%authorization": "Bearer ${LINK}"`,
      `%Authorization:\n  Bearer ${LINK}`,
      `note %authorization=Digest username=u, response=${LINK}`,
    ]) {
      expect(String(redactOAuthValue(value))).not.toContain(LINK);
    }
    expect(redactOAuthValue("note https://h.test/?x%41authorization=abc&a=1 public")).toBe(
      "note https://h.test/?x%41authorization=abc&a=1 public",
    );
    expect(redactOAuthValue(`note https://h.test/?tag=%61uthorization=off statusCode=500`)).toBe(
      "note https://h.test/?tag=authorization%3D%5BREDACTED%5D statusCode=500",
    );
    expect(redactOAuthValue(`note https://h.test/?%61uthorization=Bearer ${LINK}\nnext line`)).toBe(
      "note https://h.test/?%61uthorization=[REDACTED]\nnext line",
    );
  });
});

describe("malformed input", () => {
  const loneSurrogate = String.fromCharCode(0xd800);

  it("re-encodes a redirect value with a lone surrogate without throwing", () => {
    expect(redactOAuthValue(`/cb?redirect=%2Fshare%23token%3D${LINK}%26view%3D${loneSurrogate}`)).toBe(
      "/cb?redirect=%2Fshare%23token%3D%5BREDACTED%5D%26view%3D%EF%BF%BD",
    );
  });

  it("accepts a marker with a lone surrogate in encoded redirect values", () => {
    const redactionMarker = `marker${loneSurrogate}`;
    for (const value of [
      `https://app.test/cb?redirect=%252Fshare%2523token%253D${LINK}`,
      `/cb?redirect=%252Fshare%2523token%253D${LINK}`,
    ]) {
      const redacted = String(redactOAuthValue(value, { redactionMarker }));
      expect(redacted).not.toContain(LINK);
      expect(redacted).toContain("token%253Dmarker%25EF%25BF%25BD");
    }
  });
});

describe("linear-time redaction", () => {
  // Generous for slow CI runners; quadratic scanning of 1 MB takes minutes.
  const BOUND_MS = 2_000;
  const ONE_MB = 1024 * 1024;

  function timed(value: string): { elapsed: number; redacted: unknown } {
    const started = performance.now();
    const redacted = redactOAuthValue(value);
    return { elapsed: performance.now() - started, redacted };
  }

  it(`redacts 1 MB of repeated a=b& pairs within ${BOUND_MS} ms`, () => {
    const { elapsed, redacted } = timed("a=b&".repeat(ONE_MB / 4));
    expect(elapsed).toBeLessThan(BOUND_MS);
    expect(redacted).toBe(`${"a=b&".repeat(512)}…`);
  });

  it(`redacts 1 MB of %25 runs within ${BOUND_MS} ms`, () => {
    for (const value of [
      "%25".repeat(Math.floor(ONE_MB / 3)),
      `https://app.test/cb?redirect=${"%25".repeat(Math.floor(ONE_MB / 3))}`,
      `/cb?redirect=${"%2525".repeat(Math.floor(ONE_MB / 5))}`,
      `/cb?redirect=${"%E9".repeat(Math.floor(ONE_MB / 3))}`,
      `https://app.test/cb?redirect=${"%25E9".repeat(Math.floor(ONE_MB / 5))}`,
    ]) {
      const { elapsed, redacted } = timed(value);
      expect(elapsed).toBeLessThan(BOUND_MS);
      expect(String(redacted)).toHaveLength(2_049);
    }
  });

  it(`redacts 128 KB runs of key or scheme characters within ${BOUND_MS} ms`, () => {
    // Retrying a key or URL scheme at every boundary of `a-a-a-…` was quadratic.
    for (const value of [
      "a-".repeat(64 * 1024),
      "a.".repeat(64 * 1024),
      `https://app.test/cb?redirect=${"a-".repeat(64 * 1024)}`,
      `/cb?redirect=${"a-".repeat(64 * 1024)}`,
    ]) {
      const { elapsed } = timed(value);
      expect(elapsed).toBeLessThan(BOUND_MS);
    }
  });

  it(`redacts URLs nested in one another's queries within ${BOUND_MS} ms`, () => {
    // Re-parsing each URL nested at the last decode layer recursed once per URL.
    const nested = (count: number) => `${"https://h.test/?r=".repeat(count)}safe`;
    for (const value of [
      nested(1_500),
      `/?r=${nested(1_500)}`,
      `see ${nested(1_500)}`,
      nested(Math.floor(ONE_MB / 18)),
      `see ${nested(Math.floor(ONE_MB / 18))}`,
    ]) {
      const { elapsed, redacted } = timed(value);
      expect(elapsed).toBeLessThan(BOUND_MS);
      expect(redacted).toBe(`${value.slice(0, 2_048)}…`);
    }
    const credential = `${nested(1_500)}&code=${CODE}`;
    expect(String(redactOAuthValue(credential, { maxStringLength: ONE_MB }))).not.toContain(CODE);
  });

  it(`redacts 1 MB of digit-led key runs and URL-ending keys within ${BOUND_MS} ms`, () => {
    for (const value of [
      `${"1-".repeat(ONE_MB / 2)}state=${STATE}`,
      "1-a=b ".repeat(Math.floor(ONE_MB / 6)),
      "see https://h.test/?token: x ".repeat(Math.floor(ONE_MB / 29)),
      `see https://h.test/?${"a".repeat(ONE_MB)} = x`,
      `https://h.test/?${"a;state=b&".repeat(ONE_MB / 10)}`,
      `token=${" ".repeat(ONE_MB)};view=ok`,
      `x https://h.test/?a=${"\nauthorization='".repeat(Math.floor(ONE_MB / 16))}`,
      `https://h.test/?${'authorization="x\n-'.repeat(Math.floor(ONE_MB / 19))}`,
      ",https://h.test/authorization=".repeat(Math.floor(ONE_MB / 30)),
      "authorization=,x:/S:".repeat(Math.floor(ONE_MB / 20)),
      `${"1:/".repeat(Math.floor(ONE_MB / 3))}https://h.test/`,
      `${"1:/".repeat(Math.floor(ONE_MB / 3))}${withUserinfo("https://", "u", LINK, "h.test/")}`,
      "https://h.test/?%61uthorization=Bearer x\n".repeat(Math.floor(ONE_MB / 41)),
    ]) {
      const { elapsed } = timed(value);
      expect(elapsed).toBeLessThan(BOUND_MS);
    }
    const masked = redactOAuthValue(`${"1-".repeat(ONE_MB / 2)}state=${STATE}`, {
      maxStringLength: ONE_MB * 2,
    });
    expect(String(masked).endsWith("state=[REDACTED]")).toBe(true);
  });

  it(`redacts 1 MB of quoted, glued and URL-crossing credential shapes within ${BOUND_MS} ms`, () => {
    for (const value of [
      '/x?token="a&'.repeat(Math.floor(ONE_MB / 12)),
      'token="a"=b+'.repeat(Math.floor(ONE_MB / 12)),
      `token="a"${"a".repeat(ONE_MB)}`,
      `token='x'${"-a".repeat(ONE_MB / 2)}=`,
      "see https://h.test/?v;state=a&".repeat(Math.floor(ONE_MB / 30)),
      `see https://h.test/?${"v;state=a%26code%3Db&".repeat(Math.floor(ONE_MB / 22))}`,
      `see https://h.test/p${";token=a/".repeat(Math.floor(ONE_MB / 9))} x`,
      `see https://h.test${";token=a".repeat(ONE_MB / 8)} x`,
      `see https://h.test/#${"token=a&".repeat(ONE_MB / 8)} x`,
      "see https://h.test/#token=a ".repeat(Math.floor(ONE_MB / 26)),
      `/cb?next=https://${"a&b@".repeat(ONE_MB / 4)}`,
      `/cb?next=https:/${"a&b@".repeat(ONE_MB / 4)}`,
      `/cb?${"next=https:/a&b@".repeat(Math.floor(ONE_MB / 16))}`,
      `/cb?${"next=https://a&b&".repeat(Math.floor(ONE_MB / 17))}`,
      `/cb?x=https:${"/".repeat(ONE_MB)}`,
      `/cb?${"next=https:///a&b@".repeat(Math.floor(ONE_MB / 18))}`,
      `/cb?x=${"2.".repeat(ONE_MB / 2)}https:/a@b`,
      `see ${"-.".repeat(ONE_MB / 2)}x`,
      `token="x"y${"\t".repeat(ONE_MB)}a=`,
      `token="x"y${"\ta".repeat(ONE_MB / 2)}:`,
      `token="x"y${"\t\ta=b".repeat(Math.floor(ONE_MB / 5))}`,
      `see ${"https://h.test/cb\ttoken=a ".repeat(Math.floor(ONE_MB / 27))}`,
      `https://app.test/cb?${"next=https://a&b@".repeat(Math.floor(ONE_MB / 17))}`,
      `/cb?${'%74oken="a&'.repeat(Math.floor(ONE_MB / 11))}`,
      `/cb?x=${"%".repeat(ONE_MB)}a="b`,
      `see ${"https://h.test/#authorization=Digest a ".repeat(Math.floor(ONE_MB / 40))}`,
      `/cb?${`next=${withUserinfo("https://", "a", "1&b", "")}`.repeat(Math.floor(ONE_MB / 19))}`,
      `/cb?${`next=${withUserinfo("https://", "a", "1&b=", "")}`.repeat(Math.floor(ONE_MB / 20))}`,
      `https://app.test/cb?${`next=https://[::1]&e=a${AT}`.repeat(Math.floor(ONE_MB / 23))}`,
      `https://app.test/cb?${"\ntoken= 'a&b".repeat(Math.floor(ONE_MB / 12))}`,
      `https://app.test/cb?${"next=https://a:".repeat(Math.floor(ONE_MB / 15))}`,
      `https://h.test/${"\u0001x@".repeat(Math.floor(ONE_MB / 3))}`,
      `see https://h.test/ ${'a+token="x&'.repeat(Math.floor(ONE_MB / 11))}`,
    ]) {
      const { elapsed } = timed(value);
      expect(elapsed).toBeLessThan(BOUND_MS);
    }
    // Each shape has its own bound; the group's total needs more than the
    // default test timeout on a loaded runner.
  }, 30_000);

  it(`redacts 1 MB of URL-ending key runs, userinfo and encoded quotes within ${BOUND_MS} ms`, () => {
    // A key pattern re-run after a backward walk, a backtracking userinfo
    // pattern and a closing-quote search per opener were polynomial.
    for (const value of [
      `see https://h.test/${"-".repeat(ONE_MB)}`,
      `see ${"https://h.test/a-".repeat(Math.floor(ONE_MB / 17))}${"-".repeat(1024)}=`,
      `/cb?${`next=https://a[:b&c${AT}`.repeat(Math.floor(ONE_MB / 21))}`,
      `https://app.test/cb?${`next=https://a[:b&c${AT}`.repeat(Math.floor(ONE_MB / 21))}`,
      `/cb?${"token=%22".repeat(Math.floor(ONE_MB / 9))}`,
      `/cb?token=%22${"\\%22".repeat(Math.floor(ONE_MB / 4))}`,
      `see ${"https://h.test/?token=%22a\n".repeat(Math.floor(ONE_MB / 26))}`,
      `https://app.test/cb?${"token=+%20%22a".repeat(Math.floor(ONE_MB / 14))}`,
      `/cb?next=https://h${`&code=a${AT}`.repeat(Math.floor(ONE_MB / 8))}`,
      `https://app.test/cb?next=https://h${`&code=a${AT}`.repeat(Math.floor(ONE_MB / 8))}`,
      `see https://h:p${`&a=b;code=a${AT}`.repeat(Math.floor(ONE_MB / 12))}`,
      `/cb?${`next=https://h&code=%22a${AT}`.repeat(Math.floor(ONE_MB / 21))}`,
      `see ${`https://h&code="a${AT} `.repeat(Math.floor(ONE_MB / 18))}`,
      `/cb?next=https://h&code=%22${"&view=a".repeat(Math.floor(ONE_MB / 7))}${AT}`,
      `/cb?${'next=https://h&%63ode="a"x/'.repeat(Math.floor(ONE_MB / 26))}&view=a${AT}b`,
    ]) {
      const { elapsed } = timed(value);
      expect(elapsed).toBeLessThan(BOUND_MS);
    }
  });

  it(`redacts 1 MB of later-key quotes, free-text credential tails and bare nested URLs within ${BOUND_MS} ms`, () => {
    // A glued-text scan per raw quote in a URL was quadratic.
    for (const value of [
      `note ${"%74oken=%22&token=%22".repeat(Math.floor(ONE_MB / 22))}`,
      `note %74oken=%22${"&token=+%20%22".repeat(Math.floor(ONE_MB / 14))}`,
      `see ${`https://h&code=a${AT}b c `.repeat(Math.floor(ONE_MB / 22))}`,
      `see https://h&code=a${AT}b${" c".repeat(Math.floor(ONE_MB / 2))}`,
      `/cb?${`https://h&code=a${AT}`.repeat(Math.floor(ONE_MB / 18))}`,
      `/cb?${'%74oken="a&'.repeat(Math.floor(ONE_MB / 12))}`,
      `https://app.test/cb?${'%74oken="a&'.repeat(Math.floor(ONE_MB / 12))}`,
      `see https://app.test/#authorization=${"%0A".repeat(Math.floor(ONE_MB / 3))}Digest x`,
      `see https://app.test/cb?${"%74oken=%22 ".repeat(Math.floor(ONE_MB / 12))}x`,
      `/cb;${'%74oken="a"b'.repeat(Math.floor(ONE_MB / 13))}`,
      `https://app.test/cb;${'%74oken="&token="'.repeat(Math.floor(ONE_MB / 17))}`,
      // Chained later keys inside quoted values, and many readings of an @.
      `/cb?${'token="a&b+token="'.repeat(Math.floor(ONE_MB / 18))}`,
      `note ${"token=%22a;b+token=%27".repeat(Math.floor(ONE_MB / 22))}`,
      `see https://app.test/?https://h${`&token=a;state=b${AT}c`.repeat(Math.floor(ONE_MB / 20))} x`,
      `see ${`https://h&code=a${AT}b#c&d `.repeat(Math.floor(ONE_MB / 22))}`,
      `see https://h&code=a${AT}b#${"c&d=1".repeat(Math.floor(ONE_MB / 5))}`,
      `/cb?${"t='a#b'&".repeat(Math.floor(ONE_MB / 9))}next=https://h&code=a${AT}b#x&view=ok`,
      `see https://a.test/?${"x+state=%22a&code=%22b;c=d&".repeat(Math.floor(ONE_MB / 27))} x`,
      `see ${`<https://app.test/?next=https://h&%74oken=a${AT}b#c>`.repeat(Math.floor(ONE_MB / 48))}`,
      `see ${`<?demo+://h&token+=a${AT}b#c>`.repeat(Math.floor(ONE_MB / 26))}`,
      // Quoted spans with escapes before embedded authorities, and hash routes.
      `/cb?${`token=%22a%5C\\%22#https://h&code=a${AT}b#c&`.repeat(Math.floor(ONE_MB / 41))}`,
      `see ${`/cb?next=https://h&code=a${AT}b#/r?v=1 `.repeat(Math.floor(ONE_MB / 36))}`,
      `/cb?${`next=https://token:%22a${AT}h/p#&`.repeat(Math.floor(ONE_MB / 32))}`,
    ]) {
      const { elapsed } = timed(value);
      expect(elapsed).toBeLessThan(BOUND_MS);
    }
    // Each shape has its own bound; the group's total needs more than the
    // default test timeout on a loaded runner.
  }, 30_000);

  it(`redacts 1 MB of repeated and nested kept hash routes within ${BOUND_MS} ms`, () => {
    // A kept route re-entered the embedded authority scan, which rescanned
    // from the start (a shared regex position) or recursed once per route.
    for (const value of [
      `see ${`/cb?next=https://h&code=a${AT}b#/r?next=https://u${AT}h/ `.repeat(Math.floor(ONE_MB / 50))}`,
      `see ${`/cb?next=https://h&code=a${AT}b#/r?x=${AT} `.repeat(Math.floor(ONE_MB / 39))}`,
      `see ${`/x?/y?next=https://h;code=a${AT}b#/r?`.repeat(Math.floor(ONE_MB / 33))}`,
      `see /x?${`/y?next=https://h;code=a${AT}b#/r?`.repeat(Math.floor(ONE_MB / 30))}`,
      // A route's trailing key read past its end, and an authorization payload
      // or a quoted scheme read once per route or URL.
      `see ${`/cb?next=https://h&code=a${AT}b#/r?/token = x `.repeat(Math.floor(ONE_MB / 41))}`,
      `see ${`/cb?next=https://h&code=a${AT}b#/r?/token = %22x%22 `.repeat(Math.floor(ONE_MB / 47))}`,
      `see ${`/cb?next=https://h&code=a${AT}b#/r?/token = %22x `.repeat(Math.floor(ONE_MB / 44))}`,
      `see ${`/cb?next=https://h&code=a${AT}b#/r?%74oken="a view=b" `.repeat(Math.floor(ONE_MB / 52))}`,
      // A quoted value split by a route's cut, with and without a key inside
      // it, an unclosed one, and quoted schemes bounding a text URL's authority.
      `see ${`/cb?next=https://h&code=a${AT}b#/r?token=%22a view=b%22 `.repeat(Math.floor(ONE_MB / 52))}`,
      `see ${`/cb?next=https://h&code=a${AT}b#/r?token=%22a code=b%22 `.repeat(Math.floor(ONE_MB / 52))}`,
      `see /cb?next=https://h&code=a${AT}b#/r?token=%22${"a ".repeat(ONE_MB / 2)}`,
      `see ${`/cb?next=https://h&code=a${AT}b#/r?token=%22a x `.repeat(Math.floor(ONE_MB / 44))}%22`,
      `see ${`/cb?next=https://h.test&code=a${AT}b#/r?token= `.repeat(Math.floor(ONE_MB / 44))}`,
      `see ${`https://h.test/cb?token=%22+https://p.test%22&e=u${AT}h&`.repeat(Math.floor(ONE_MB / 50))}`,
      `see ${`/cb?next=https://h&code=a${AT}b#/r?/authorization = Digest x\n`.repeat(Math.floor(ONE_MB / 59))}`,
      `see ${'https://h.test/#%74oken=%22"authorization = Basic x\n'.repeat(Math.floor(ONE_MB / 51))}`,
      `see https://h.test/authorization =${"\t".repeat(ONE_MB)}x`,
      `/cb?${`token="https://h"&e=a${AT}`.repeat(Math.floor(ONE_MB / 22))}`,
      `https://app.test/cb?${`token="https://h"&e=a${AT}`.repeat(Math.floor(ONE_MB / 22))}`,
    ]) {
      const { elapsed } = timed(value);
      expect(elapsed).toBeLessThan(BOUND_MS);
    }
  }, 30_000);

  it(`redacts 1 MB of embedded URLs without credentials within ${BOUND_MS} ms`, () => {
    // Searching the rest of the text for a key once per URL made this quadratic.
    const urls = "see " + "x+:/p ".repeat(Math.floor(ONE_MB / 6));
    for (const value of [urls, `https://app.test/cb?r=${encodeURIComponent(urls)}`]) {
      const started = performance.now();
      redactOAuthValue(value, { maxStringLength: 4 * ONE_MB });
      expect(performance.now() - started).toBeLessThan(BOUND_MS);
    }
  });

  it(`redacts 1 MB of authorization padding, comma continuations and glued keys within ${BOUND_MS} ms`, () => {
    // A sticky padding pattern retried per quoted value was polynomial.
    for (const value of [
      `see authorization="Digest x"${" \t".repeat(ONE_MB / 2)}, y`,
      `see https://h.test/#authorization=%22Digest x%22${"%20".repeat(Math.floor(ONE_MB / 3))}%2C y`,
      `see ${'authorization="Digest x"\t\t\t'.repeat(Math.floor(ONE_MB / 27))}`,
      `see https://app.test/#authorization="Basic x"${'"\t'.repeat(ONE_MB / 2)}`,
      `see ${'authorization="Basic x"\t, '.repeat(Math.floor(ONE_MB / 26))}`,
      `note ${"token=a&authorization=".repeat(Math.floor(ONE_MB / 22))}`,
      `note token=a${"&authorization=%22x".repeat(Math.floor(ONE_MB / 19))}`,
      `see https://h.test/#${"token=a&authorization=Digest ".repeat(Math.floor(ONE_MB / 29))}`,
      `see ${"code=a&authorization=Basic x\n".repeat(Math.floor(ONE_MB / 29))}`,
      `note ${"authorization=%22a%22b ".repeat(Math.floor(ONE_MB / 23))}`,
      `see ${'authorization="Basic x\nstatusCode="1" '.repeat(Math.floor(ONE_MB / 37))}`,
      `see ${"https://h.test/#authorization = %22Basic x%22%2C ".repeat(Math.floor(ONE_MB / 51))}`,
      `note token=a${"&authorization=%22x%22".repeat(Math.floor(ONE_MB / 22))} y`,
      `https://h.test/?${"authorization=%22Digest+a%22%2Cb&".repeat(Math.floor(ONE_MB / 34))}`,
      `https://h.test/p${";authorization=%22Basic+x%22".repeat(Math.floor(ONE_MB / 27))}`,
      // Embedded URL parts bound each payload; inner-key values are owned by what the scan masked.
      `see https://h.test/p${`;authorization=${encodeURIComponent('"Basic x"')}+t`.repeat(Math.floor(ONE_MB / 31))}?v=1 s=1`,
      // A quarter MB: this one mostly measures each embedded URL's own redaction.
      `see ${`https://h.test/p;authorization=${encodeURIComponent('"Basic x"')}+t?v=1 `.repeat(Math.floor(ONE_MB / 4 / 53))}`,
      `see https://h.test/?${"authorization=Basic%20x&".repeat(Math.floor(ONE_MB / 24))} s=1`,
      `/cb?${'view:state="a";b&'.repeat(Math.floor(ONE_MB / 17))}`,
      `https://h.test/?${"view:state=%22a%22;b=c&".repeat(Math.floor(ONE_MB / 23))}`,
    ]) {
      const { elapsed } = timed(value);
      expect(elapsed).toBeLessThan(BOUND_MS);
    }
  }, 30_000);

  it(`redacts a 64 KB separator run within ${BOUND_MS} ms`, () => {
    // Retesting each position of a separator run made this quadratic.
    for (const separator of [" ", "&"]) {
      const { elapsed } = timed(`a=b${separator.repeat(64 * 1024)}`);
      expect(elapsed).toBeLessThan(BOUND_MS);
    }
  });
});
