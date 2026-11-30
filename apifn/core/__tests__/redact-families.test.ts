/**
 * Families inherited from API-41 (PR #507 at 3f9b376) and fixed in this slice: an XML element's span read by one
 * tokenizer, shared JSON objects walked under the capture gate's own policy, and the nested-host comparison only for a
 * host the URL parser reads. Fake values are assembled at runtime, so no committed literal has a detector's shape.
 */
import { describe, expect, it } from "vitest";
import { REDACTED, createCredentialRegistry, redactText, redactUrl, sanitizeRequestResult } from "../src/index.js";

const fake = (...parts: string[]) => ["test", ...parts, "value"].join("-");

describe("XML credential elements (api41-xml-start-tag-quoted-attribute)", () => {
  const V = fake("xml");

  it.each([
    ["a self-closing own tag", `<root><password>${V}<password/>${V}</password><note>kept diagnostics</note></root>`],
    ["a self-closing own tag with a space", `<root><password>${V}<password />${V}</password><note>kept diagnostics</note></root>`],
    ["a close-like sequence in a quoted attribute", `<root><password>${V}<x hint="</password>">${V}</x></password><note>kept diagnostics</note></root>`],
    ["a close-like sequence in a comment", `<root><password>${V}<!-- </password> -->${V}</password><note>kept diagnostics</note></root>`],
    ["a close-like sequence in CDATA", `<root><password>${V}<![CDATA[</password>]]>${V}</password><note>kept diagnostics</note></root>`],
  ])("masks through the element's own close past %s and keeps the text after it", (_label, text) => {
    const out = redactText(text);
    expect(out).not.toContain(V);
    expect(out).toContain("<note>kept diagnostics</note></root>");
  });

  it.each([
    ["an unterminated quoted attribute", `<password>${V}<x hint="</password> ${V} tail`],
    ["an attributed own close", `<password>${V}</password a="1">${V}</password> tail`],
    ["an open comment", `<password>${V}<!-- </password> ${V} tail`],
  ])("fails closed on %s: the rest of the text is masked", (_label, text) => {
    const out = redactText(text);
    expect(out).not.toContain(V);
    expect(out).not.toContain("tail");
  });
});

describe("shared JSON objects (structured-json-credential-capture)", () => {
  const V = fake("json", "alias", "0001");

  it.each([[["app#code", "code"]], [["code", "app#code"]]])("captures a leaf a configured name aliases with an unconfigured code, members %j", (order) => {
    const shared = { inner: V };
    const out = sanitizeRequestResult(
      {
        name: "aliased",
        path: "aliased.yml",
        status: "failed",
        duration: 1,
        request: { method: "POST", url: "https://h.example.test/x", headers: { "content-type": "application/json" }, body: Object.fromEntries(order.map((key) => [key, shared])) },
        response: { status: 200, headers: {}, body: `echo ${V}` },
        assertions: [{ name: "echo", passed: false, actual: V, expected: "x", error: `expected x, got ${V}` }],
      },
      { redactHeaders: ["code"] },
    );
    expect(JSON.stringify(out)).not.toContain(V);
    expect(out.response.body).toBe(`echo ${REDACTED}`);
  });
});

describe("nested URL hosts in a path (structured-url-credential-provenance)", () => {
  const segment = fake("path", "seg");
  const host = `${fake("host")}.example`;
  const registry = createCredentialRegistry();
  registry.add(segment);
  registry.add(host);
  const SEGMENT = segment.toUpperCase();
  const HOST = host.toUpperCase();

  it.each([
    [`https://h.example.test/files/x:/${SEGMENT}/v`, undefined],
    [`https://h.example.test/files/next=x:/${SEGMENT}/v`, undefined],
    [`../x:/${SEGMENT}/v?a=1`, "https://h.example.test/a/b/c"],
  ])("keeps a case-sensitive segment no parser reads as a host: %s", (ref, base) => {
    // A relative Location stays as written, so it keeps pointing at the same target.
    expect(redactUrl(ref, { registry, base })).toBe(ref);
  });

  it.each([
    [`https://h.example.test/a;next=https://${HOST}/x`, `https://h.example.test/a;next=https://${REDACTED}/x`],
    [`https://h.example.test/a;next=https:/${HOST}:8443/x`, `https://h.example.test/a;next=https:/${REDACTED}:8443/x`],
    [`https://h.example.test/a/next=https:///${HOST}/x`, `https://h.example.test/a/next=https:///${REDACTED}/x`],
    [`https://h.example.test/a/next=HTTPS://${HOST.replace("T", "%54")}/x`, `https://h.example.test/a/next=HTTPS://${REDACTED}/x`],
  ])("masks a known host the parser reads from a nested URL, without case: %s", (ref, expected) => {
    expect(redactUrl(ref, { registry })).toBe(expected);
  });
});
