import { describe, expect, it } from "vitest";

import {
  hasPermission,
  matchesPermissionGrant,
  parsePermissionPattern,
  SecFnValidationError,
} from "../index.js";

const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

const expectRefused = (run: () => unknown, field: string) => {
  const error = thrownBy(run);
  expect(error).toBeInstanceOf(SecFnValidationError);
  expect(error).toMatchObject({ code: "SECFN_VALIDATION_FAILED", details: { field } });
  return error as SecFnValidationError;
};

const malformedNames: [string, unknown][] = [
  ["empty", ""],
  ["only a dot", "."],
  ["leading dot", ".a"],
  ["trailing dot", "a."],
  ["empty segment", "a..b"],
  ["bare wildcard", "*"],
  ["leading wildcard", "*.read"],
  ["partial wildcard after a name", "a.b*"],
  ["partial wildcard before a name", "a.*b"],
  ["double wildcard", "a.**"],
  ["uppercase", "a.B"],
  ["colon separator", "a:b"],
  ["whitespace", "a. b"],
  ["trailing newline", "a.b\n"],
  ["non-ASCII lookalike", "\u0430.b"],
  ["segment over 64 characters", `a.${"b".repeat(65)}`],
  ["over 256 characters", Array(129).fill("a").join(".")],
  ["undefined", undefined],
  ["null", null],
  ["number", 1],
  ["array", ["a.b"]],
];

describe("permission patterns", () => {
  it.each([
    ["a.*", "a.b", true],
    ["a.*", "a", false],
    ["a.*", "ab", false],
    ["a.*", "ab.c", false],
    ["a.*", "b.a", false],
    ["a.*", "a.b.c", false],
    ["a.*.*", "a.b.c", true],
    ["a.*.*", "a.b", false],
    ["a.*.read", "a.b.read", true],
    ["a.*.read", "a.b.write", false],
    ["a.*.read", "a.read", false],
    ["a.b", "a.b", true],
    ["a.b", "a.c", false],
    ["a.b", "a", false],
    ["a.b", "a.b.c", false],
    ["a", "a", true],
    ["a", "a.b", false],
    ["a-b.*", "a-b.c_d", true],
    ["a-b.*", "a_b.c", false],
  ])("%s against %s is %s", (pattern, permission, expected) => {
    const grant = { owner: "owner-a", pattern };
    const request = { owner: "owner-a", permission };
    expect(matchesPermissionGrant(grant, request)).toBe(expected);
    expect(hasPermission([grant], request)).toBe(expected);
  });

  it.each(["a", "a.b", "a.*", "a.*.read", "a.*.*", `a.${"b".repeat(64)}`])("accepts %s", (pattern) => {
    expect(parsePermissionPattern(pattern)).toBe(pattern);
  });

  it.each(malformedNames)("refuses a malformed pattern: %s", (_name, value) => {
    const pattern = value as string;
    const request = { owner: "owner-a", permission: "a.b" };
    expectRefused(() => parsePermissionPattern(pattern), "pattern");
    expectRefused(() => matchesPermissionGrant({ owner: "owner-a", pattern }, request), "pattern");
  });

  it.each([...malformedNames, ["wildcard segment", "a.*"] as [string, unknown]])(
    "refuses a malformed requested permission: %s",
    (_name, value) => {
      const request = { owner: "owner-a", permission: value as string };
      expectRefused(() => matchesPermissionGrant({ owner: "owner-a", pattern: "a.*" }, request), "permission");
      expectRefused(() => hasPermission([], request), "permission");
    },
  );

  it("does not repeat the refused value in the error", () => {
    const error = expectRefused(() => parsePermissionPattern("Protected.policy"), "pattern");
    expect(`${error.message} ${JSON.stringify(error.details)}`).not.toMatch(/protected/i);
  });
});

describe("owner separation", () => {
  it.each([
    ["owner-a", "owner-b"],
    ["owner", "owner-a"],
    ["owner-a", "owner"],
    ["owner-a", "Owner-a"],
    ["caf\u00e9", "cafe\u0301"],
  ])("a grant of %s never matches a request for %s", (granted, requested) => {
    for (const pattern of ["a.b", "a.*"]) {
      const grant = { owner: granted, pattern };
      expect(matchesPermissionGrant(grant, { owner: granted, permission: "a.b" })).toBe(true);
      expect(matchesPermissionGrant(grant, { owner: requested, permission: "a.b" })).toBe(false);
    }
  });

  it("does not combine one owner's pattern with another owner", () => {
    const grants = [
      { owner: "owner-a", pattern: "a.read" },
      { owner: "owner-b", pattern: "a.*" },
    ];
    expect(hasPermission(grants, { owner: "owner-a", permission: "a.read" })).toBe(true);
    expect(hasPermission(grants, { owner: "owner-a", permission: "a.write" })).toBe(false);
    expect(hasPermission(grants, { owner: "owner-b", permission: "a.write" })).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["wildcard", "*"],
    ["partial wildcard", "owner-*"],
    ["whitespace", "owner a"],
    ["control character", "owner\u0000a"],
    ["over 256 characters", "o".repeat(257)],
    ["undefined", undefined],
    ["number", 1],
  ])("refuses a malformed owner: %s", (_name, value) => {
    const owner = value as string;
    const grant = { owner: "owner-a", pattern: "a.*" };
    const request = { owner: "owner-a", permission: "a.b" };
    expectRefused(() => matchesPermissionGrant({ ...grant, owner }, request), "owner");
    expectRefused(() => matchesPermissionGrant(grant, { ...request, owner }), "owner");
  });
});

describe("hasPermission", () => {
  const request = { owner: "owner-a", permission: "a.b" };
  const grant = { owner: "owner-a", pattern: "a.*" };

  it("matches nothing without grants", () => {
    expect(hasPermission([], request)).toBe(false);
  });

  it("refuses a malformed grant after a matching one and under another owner", () => {
    expectRefused(() => hasPermission([grant, { owner: "owner-b", pattern: "a.b*" }], request), "pattern");
  });

  it("refuses a malformed grant that the array's own iterator leaves out", () => {
    const grants = [grant, { owner: "owner-a", pattern: "a.b*" }];
    grants[Symbol.iterator] = () => [grant][Symbol.iterator]();
    expect([...grants]).toEqual([grant]);
    expectRefused(() => hasPermission(grants, request), "pattern");
  });

  it("refuses an empty slot that the array's prototype would fill with a grant", () => {
    const grants = new Array<typeof grant>(1);
    Object.setPrototypeOf(grants, Object.assign(Object.create(Array.prototype), { 0: grant }));
    expect(grants[0]).toBe(grant);
    expectRefused(() => hasPermission(grants, request), "grant");
  });

  it("refuses inputs that are not grants or a request", () => {
    expectRefused(() => hasPermission(grant as never, request), "grants");
    expectRefused(() => hasPermission([null as never], request), "grant");
    expectRefused(() => hasPermission(new Array(1), request), "grant");
    expectRefused(() => hasPermission([grant], null as never), "request");
  });
});
