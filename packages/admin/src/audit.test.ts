import { describe, expect, it } from "vitest";
import { redactAdminOutputValue, redactAdminValue } from "./audit.js";

describe("administration result redaction", () => {
  it("preserves boolean status types without exposing string or object credentials", () => {
    expect(redactAdminOutputValue({
      items: [{ credentialConfigured: true, tokenAvailable: false, credentialRef: "private-reference" }],
      accessToken: "private-token",
      credentials: { token: "nested-private-token" },
    })).toEqual({
      items: [{ credentialConfigured: true, tokenAvailable: false, credentialRef: "[REDACTED]" }],
      accessToken: "[REDACTED]",
      credentials: "[REDACTED]",
    });
  });

  it("keeps explicit output protection and audit/input protection authoritative", () => {
    const statuses = { credentialConfigured: true, tokenAvailable: false };
    expect(redactAdminOutputValue(statuses, ["credentialConfigured"])).toEqual({
      credentialConfigured: "[REDACTED]", tokenAvailable: false,
    });
    expect(redactAdminValue(statuses)).toEqual({
      credentialConfigured: "[REDACTED]", tokenAvailable: "[REDACTED]",
    });
  });

  it("does not take a literal key for a step of a declared path", () => {
    const item = { id: "one", token: "raw-token" };
    const visit = (value: unknown) =>
      redactAdminOutputValue(value, [], ["$.items[*].token", "$.a.b.token"], undefined, {
        "$.items[*]": ["token"],
        "$.a.b": ["token"],
      });
    expect(visit({ items: [item], a: { b: item } })).toEqual({
      items: [{ token: "raw-token" }],
      a: { b: { token: "raw-token" } },
    });
    const masked = { id: "one", token: "[REDACTED]" };
    expect(visit({ "items[0]": item, "items[*]": item, "a.b": item })).toEqual({
      "items[0]": masked, "items[*]": masked, "a.b": masked,
    });
  });

  it("takes the declared fields of a list, not those its iterator names", () => {
    const fields = Object.assign(["id"], { [Symbol.iterator]: () => ["id", "note"].values() });
    expect(redactAdminOutputValue({ items: [{ id: "one", note: "unlisted" }] }, [], [], undefined, { "$.items[*]": fields }))
      .toEqual({ items: [{ id: "one" }] });
  });

  it("projects array items into a plain array in their original order", () => {
    class Items extends Array<{ id: string; note: string }> {}
    const items = new Items({ id: "one", note: "first" }, { id: "two", note: "second" });
    const result = redactAdminOutputValue({ items }, [], [], undefined, { "$.items[*]": ["id"] }) as {
      items: unknown[];
    };

    expect(result.items).toStrictEqual([{ id: "one" }, { id: "two" }]);
  });
});
