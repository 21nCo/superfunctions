import { describe, expect, it } from "vitest";

import { redactOAuthValue } from "../redaction.js";

// All credential inputs are obviously fake fixture values.
const LINK = "test-link-token";
const CODE = "test-oauth-code";
const STATE = "test-state";

describe("code and camelCase credential keys", () => {
  it("redacts code and camelCase credential fields", () => {
    expect(redactOAuthValue({
      code: CODE,
      oauthCode: CODE,
      oauth_code: CODE,
      authCode: CODE,
      oAuthCode: CODE,
      oauthState: STATE,
      oAuthState: STATE,
      authToken: LINK,
      accessToken: LINK,
      refreshToken: LINK,
      idToken: LINK,
      linkToken: LINK,
    })).toEqual({
      code: "[REDACTED]",
      oauthCode: "[REDACTED]",
      oauth_code: "[REDACTED]",
      authCode: "[REDACTED]",
      oAuthCode: "[REDACTED]",
      oauthState: "[REDACTED]",
      oAuthState: "[REDACTED]",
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

  it("redacts code keys in Map entries and URL parameters", () => {
    expect(redactOAuthValue(new Map([["oauthCode", CODE], ["statusCode", 500]]))).toEqual({
      type: "Map",
      entries: [["oauthCode", "[REDACTED]"], ["statusCode", 500]],
    });
    expect(redactOAuthValue(new URL(`https://app.test/cb?oauthCode=${CODE}&statusCode=500`))).toBe(
      "https://app.test/cb?oauthCode=%5BREDACTED%5D&statusCode=500",
    );
  });

  it("redacts code and camelCase credential keys in key=value text", () => {
    expect(redactOAuthValue(`oauthCode=${CODE} statusCode=500`)).toBe(
      "oauthCode=[REDACTED] statusCode=500",
    );
    expect(redactOAuthValue(`OAUTH-CODE: ${CODE}`)).toBe("OAUTH-CODE: [REDACTED]");
    expect(redactOAuthValue(`code=${CODE} errorCode=E_TEST postcode=00000 encode=utf8`)).toBe(
      "code=[REDACTED] errorCode=E_TEST postcode=00000 encode=utf8",
    );
  });
});

describe("credential query parameters", () => {
  it("keeps the spelling of the other parameters so text assignments in them stay masked", () => {
    for (const [input, expected] of [
      [
        `note https://app.test/cb?oauthCode=${CODE}&data=x;token=${LINK}`,
        "note https://app.test/cb?oauthCode=%5BREDACTED%5D&data=x;token=[REDACTED]",
      ],
      [
        `GET https://app.test/cb?authCode=${CODE}&q=authorization:${LINK}`,
        "GET https://app.test/cb?authCode=%5BREDACTED%5D&q=authorization:[REDACTED]",
      ],
      [
        `callback https://app.test/cb?auth_code=${CODE}&redirect=/next,token=${LINK}`,
        "callback https://app.test/cb?auth_code=%5BREDACTED%5D&redirect=/next,token=[REDACTED]",
      ],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
  });

  it("keeps the text pass's masking when a credential value held an authorization key", () => {
    expect(redactOAuthValue(`see https://u.test/?a=1&auth_code=x%authorization=y&view=ok test-tail\nnext=ok`)).toBe(
      "see https://u.test/?a=1&auth_code=%5BREDACTED%5D&authorization=[REDACTED]\nnext=ok",
    );
  });

  it("masks every repeated added credential parameter and keeps empty segments", () => {
    expect(redactOAuthValue(`https://app.test/cb?oauthCode=${CODE}&oauthCode=${CODE}&&view=ok`)).toBe(
      "https://app.test/cb?oauthCode=%5BREDACTED%5D&oauthCode=%5BREDACTED%5D&&view=ok",
    );
    expect(redactOAuthValue("https://app.test/cb?authCode&view=ok")).toBe(
      "https://app.test/cb?authCode=%5BREDACTED%5D&view=ok",
    );
  });

  it("encodes a caller-owned marker as a query value", () => {
    expect(redactOAuthValue(`https://app.test/cb?oauthCode=${CODE}`, { redactionMarker: "${MCPFN SECRET}" })).toBe(
      "https://app.test/cb?oauthCode=%24%7BMCPFN+SECRET%7D",
    );
  });
});

describe("whole-string URLs", () => {
  it("masks a URL string the same way as the URL object", () => {
    for (const [input, expected] of [
      [`https://a.test/it's?authCode=${CODE}&view=ok`, "https://a.test/it's?authCode=%5BREDACTED%5D&view=ok"],
      [`https://a.test/cb?authorization=${LINK}&view=ok`, "https://a.test/cb?authorization=%5BREDACTED%5D&view=ok"],
      [`https://a.test/cb?proxy_authorization=${LINK}&statusCode=500`, "https://a.test/cb?proxy_authorization=%5BREDACTED%5D&statusCode=500"],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
      expect(redactOAuthValue(new URL(input))).toBe(expected);
    }
  });
});

describe("caller-owned markers on added keys", () => {
  it("masks added keys with an empty marker", () => {
    expect(redactOAuthValue(`oauthCode=x${CODE}`, { redactionMarker: "" })).toBe("oauthCode=");
    expect(redactOAuthValue(`auth_code: x${CODE} ok=1`, { redactionMarker: "" })).toBe("auth_code:  ok=1");
    expect(redactOAuthValue(`see https://app.test/cb?oauthCode=${CODE}&view=ok`, { redactionMarker: "" })).toBe(
      "see https://app.test/cb?oauthCode=&view=ok",
    );
  });

  it("masks an added key after a base credential the marker emptied", () => {
    expect(redactOAuthValue(`token=${LINK} oauthCode=${CODE}`, { redactionMarker: "" })).toBe("token= oauthCode=");
    expect(redactOAuthValue(`token=${LINK}\noauthCode=${CODE}`, { redactionMarker: "" })).toBe("token=\noauthCode=");
  });

  it("masks an added key after a quoted value that holds a key look-alike", () => {
    for (const [input, expected] of [
      [`msg="missing code=" oauthCode="${CODE}" ok=1`, 'msg="missing code=" oauthCode="[REDACTED]" ok=1'],
      [`error: "empty code:" oauthCode: "${CODE}"`, 'error: "empty code:" oauthCode: "[REDACTED]"'],
      [`note: missing "code=" oauthCode="${CODE}"`, 'note: missing "code=" oauthCode="[REDACTED]"'],
    ]) {
      expect(redactOAuthValue(input)).toBe(expected);
    }
  });

  it("masks a text value that only looks like the URL pass's encoded marker", () => {
    expect(redactOAuthValue(`authCode=%5BREDACTED%5D&${CODE}`)).toBe("authCode=[REDACTED]");
  });

  it("masks a value that only starts with the marker", () => {
    expect(redactOAuthValue(`oauthCode=x${CODE}`, { redactionMarker: "x" })).toBe("oauthCode=x");
    expect(redactOAuthValue(`oauthCode=x&${CODE}`, { redactionMarker: "x" })).toBe("oauthCode=x");
    expect(redactOAuthValue(`oauthCode=[REDACTED]-${CODE}`)).toBe("oauthCode=[REDACTED]");
  });
});

describe("escaped authorization keys", () => {
  it("masks the payload of an escaped authorization key to the line end", () => {
    for (const key of ["%61uthorization", "%41uthorization", "proxy%2Dauthorization", "proxy%2dauthorization", "PROXY%5FAUTHORIZATION", "%50roxy-%41uthorization"]) {
      expect(redactOAuthValue(`${key}: Bearer ${LINK} trailing\nnext=ok`)).toBe(
        `${key}: [REDACTED]\nnext=ok`,
      );
    }
    expect(redactOAuthValue(`note %61uthorization=Digest username="test-user", response="${LINK}"`)).toBe(
      "note %61uthorization=[REDACTED]",
    );
    expect(redactOAuthValue(`"%61uthorization": "Bearer ${LINK}"`)).toBe('"%61uthorization": [REDACTED]');
    expect(redactOAuthValue(`x%2eauthorization: Bearer ${LINK}`)).toBe("x%2eauthorization: [REDACTED]");
  });

  it("masks an escaped authorization key inside an added key's value to the line end", () => {
    expect(redactOAuthValue(`oauthCode=%61uthorization: Digest response="${LINK}"\nnext=ok`)).toBe(
      "oauthCode=[REDACTED] %61uthorization: [REDACTED]\nnext=ok",
    );
    expect(redactOAuthValue(`oauthCode="%61uthorization: Bearer ${LINK}\n${CODE}"\nnext=ok`)).toBe(
      'oauthCode="[REDACTED]" %61uthorization: [REDACTED]\nnext=ok',
    );
    expect(redactOAuthValue(`oauthCode=${CODE} %61uthorization: Bearer ${LINK}\nnext=ok`)).toBe(
      "oauthCode=[REDACTED] %61uthorization: [REDACTED]\nnext=ok",
    );
    expect(redactOAuthValue(`see https://h.test/?oauthCode=%61uthorization:x response=${LINK}`)).not.toContain(LINK);
  });

  it("keeps a later line's quoted added value intact for its own mask", () => {
    expect(redactOAuthValue(`msg="%61uthorization: Bearer ${LINK}"\noauthCode="${CODE}" ok=1`)).toBe(
      'msg="%61uthorization: [REDACTED]\noauthCode="[REDACTED]" ok=1',
    );
  });

  it("masks raw authorization keys after a percent sign as before", () => {
    for (const key of ["100%authorization", "50%authorization", "%Authorization"]) {
      expect(redactOAuthValue(`${key}=Bearer ${LINK}`)).toBe(`${key}=[REDACTED]`);
    }
  });

  it("masks every line that holds an escaped authorization key", () => {
    expect(redactOAuthValue(`start\n%61uthorization: Bearer ${LINK}\n%61uthorization: Basic ${LINK}\nend`)).toBe(
      "start\n%61uthorization: [REDACTED]\n%61uthorization: [REDACTED]\nend",
    );
  });

  it("keeps keys that only contain an escaped authorization spelling", () => {
    for (const value of [
      "x%41authorization: visible",
      "x%61uthorization: visible",
      "_%61uthorization: visible",
      "%61uthorizationMode=visible",
      "%2561uthorization: visible",
    ]) {
      expect(redactOAuthValue(value)).toBe(value);
    }
  });

  it.each([
    ["query parameters", `GET https://a.test/p?${"a=b&".repeat(50_000)}`],
    ["colon chains", "a:".repeat(100_000)],
    ["base credentials with an empty marker", `${"token=a ".repeat(25_000)}oauthCode=${CODE}`],
  ])("scans long %s in linear time", (_name, value) => {
    const started = performance.now();
    redactOAuthValue(value, { maxStringLength: value.length * 2, redactionMarker: value.startsWith("token") ? "" : "[REDACTED]" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("scans a long escaped-key input in linear time", () => {
    const value = `%61uthorizatio${" %61uthorizatio".repeat(70_000)}`;
    const started = performance.now();
    expect(redactOAuthValue(value, { maxStringLength: value.length })).toBe(value);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
