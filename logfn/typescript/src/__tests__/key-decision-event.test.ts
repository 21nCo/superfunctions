import { describe, expect, it } from "vitest";
import {
  KEY_DECISION_CATEGORIES,
  KEY_DECISION_STAGES,
  KeyDecisionEventError,
  createKeyDecisionEvent,
  fromKeyDecisionLogEvent,
  isValidLogEvent,
  redactSecFn,
  toKeyDecisionLogEvent,
  validateKeyDecisionEvent,
  type KeyDecisionEvent,
  type KeyDecisionEventInput,
  type KeyDecisionStage,
} from "../index.js";

const base64Url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

const fixture = (
  stage: KeyDecisionStage,
  decision: KeyDecisionEvent["decision"],
  category: string,
  identity: KeyDecisionEvent["identity"]
): KeyDecisionEvent => ({
  version: "1",
  eventType: "logfn.key_decision",
  stage,
  decision,
  category,
  timestamp: "2026-12-21T12:00:00.000Z",
  correlation: { requestId: `req-${stage}-001`, eventId: `evt-${stage}-001` },
  identity,
});

const FIXTURES: Record<KeyDecisionStage, KeyDecisionEvent> = {
  verify: {
    ...fixture("verify", "allow", KEY_DECISION_CATEGORIES.allowed, {
      tenantId: "tenant_00000000-0000-4000-8000-000000000001",
      keyId: "key_0000000000000001",
      userId: "user-001",
      keyRole: "api_key",
      scopes: ["*", "read", "keys:read", "keys:*"],
    }),
    correlation: {
      requestId: "req-verify-001",
      eventId: "evt-verify-001",
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
    },
  },
  request_limit: fixture("request_limit", "deny", KEY_DECISION_CATEGORIES.rateLimited, { keyId: "key-002", apiId: "api-orders" }),
  quota: fixture("quota", "deny", KEY_DECISION_CATEGORIES.quotaExceeded, { keyId: "key-003", organizationId: "org-acme" }),
  permission: fixture("permission", "deny", KEY_DECISION_CATEGORIES.permissionDenied, {
    namespace: "billing",
    actorId: "actor-001",
    scopes: ["secret:DATABASE_URL", "secrets:read", "api_keys:write", "token:manage"],
  }),
  ip: fixture("ip", "deny", KEY_DECISION_CATEGORIES.ipDenied, { installationId: "inst-001", keyId: "key-005", keyRole: "root_key" }),
};
const VALID = FIXTURES.verify;

type Issue = { code: string; path: string };
const issuesOf = (value: unknown): Issue[] => validateKeyDecisionEvent(value).issues.map(({ code, path }) => ({ code, path }));

/** Every string slot of the event, as a function that puts a value there */
const SLOTS: ReadonlyArray<readonly [string, (value: unknown) => unknown]> = [
  ...["version", "eventType", "stage", "decision", "category", "timestamp"].map(
    (field) => [field, (value: unknown) => ({ ...VALID, [field]: value })] as const
  ),
  ...["requestId", "eventId", "traceId", "spanId"].map(
    (id) => [`correlation.${id}`, (value: unknown) => ({ ...VALID, correlation: { ...VALID.correlation, [id]: value } })] as const
  ),
  ...[
    "tenantId", "installationId", "organizationId", "workspaceId", "projectId", "environmentId",
    "namespace", "keyId", "apiId", "userId", "actorId", "subjectId", "keyRole",
  ].map((id) => [`identity.${id}`, (value: unknown) => ({ ...VALID, identity: { [id]: value } })] as const),
  ["identity.scopes[0]", (value) => ({ ...VALID, identity: { scopes: [value] } })],
];

const OPAQUE = "test-opaque-header-val";
const RAW_KEY = ["sk", "test", "placeholder"].join("_");
const SIGNED = [base64Url('{"alg":"HS256"}'), base64Url('{"sub":"test-subject"}'), base64Url("test-signature")].join(".");
const HEADERS = ["Authorization", "Cookie", "WWW-Authenticate", "X-Api-Key", "Api-Key", "X-Auth-Data", "x-authfn-routing-assertion"];
// Mixed-case letters and digits, as in a random id or secret of that length
const mixed = (length: number): string => "aB3dE6gH9".repeat(8).slice(0, length);
const LEAKS: ReadonlyArray<readonly [string, string]> = [
  ...HEADERS.flatMap((name): Array<readonly [string, string]> => [
    [`${name} line`, `${name}: ${OPAQUE}`],
    [`${name} without a space`, `${name}:${OPAQUE}`],
    [`${name} assignment`, `${name}=ApiKey ${OPAQUE}`],
    [`${name} quoted assignment`, `"${name}" = ApiKey ${OPAQUE}`],
    [`${name} JSON`, JSON.stringify({ [name]: OPAQUE })],
    [`${name} nested JSON`, JSON.stringify(JSON.stringify({ [name]: [OPAQUE] }))],
    [`${name} JSON pair`, JSON.stringify([name, OPAQUE])],
    [`${name} JSON record`, JSON.stringify({ name, value: OPAQUE })],
    [`${name} raw request`, `GET /\r\n${name}: ${OPAQUE}`],
    [`${name} escaped raw request`, JSON.stringify(`GET /\r\n${name}: ${OPAQUE}`)],
    [`${name} encoded line break`, `a%0D%0A${name}%3A${OPAQUE}`],
  ]),
  ["Bearer", `Bearer ${OPAQUE}`],
  ["ApiKey", "ApiKey testopaqueletters"],
  ["Basic", `Basic ${Buffer.from("test-user:test-pass").toString("base64")}`],
  ["short Basic", `Basic ${Buffer.from("B:!").toString("base64")}`],
  ["URL with userinfo", ["https://", "test-user", "@api.example.test/"].join("")],
  ["URL with a query", "https://api.example.test/?a=1"],
  ["email", "operator.test@example.com"],
  ["default key", ["ak", "test", "placeholder"].join("_")],
  ["root key", ["rk", "test", "placeholder"].join("_")],
  ["key in a scope", `keys:${RAW_KEY}`],
  ...["acme_live", "21n", "_acme", ""].map(
    (prefix) => [`AuthFn secret with prefix "${prefix}"`, `${prefix}_${base64Url("test-custom-prefix-key-1")}`] as const
  ),
  ["AuthFn secret as a scope owner", `acme_${mixed(14)}-${mixed(14)}-ab:read`],
  ["JWT", SIGNED],
  ["JWT after a prefix", `session-${SIGNED}`],
  ["JWT with pretty-printed claims", [base64Url('{\n "alg":"HS256"}'), base64Url('{\n "sub":"test-subject"}'), "sig0"].join(".")],
  ["JWT with leading whitespace", [base64Url(' {"alg":"HS256"}'), base64Url(' {"sub":"test-subject"}'), "sig0"].join(".")],
  ["JWT header with leading line breaks", `${base64Url('\r\n\t {"alg":"HS256"}')}.a.b`],
  ["two-part assertion", SIGNED.split(".").slice(1).join(".")],
  ["encrypted JWT", [base64Url('{"alg":"dir"}'), "", "test-iv", "test-ciphertext", "test-tag"].join(".")],
  ["opaque base64", base64Url("test opaque session value 1")],
  ["opaque base64url with separators", `${mixed(20)}-${mixed(11)}_${mixed(10)}`],
  ["opaque base64url after readable parts", `acme-prod-${mixed(43)}`],
  ["Google client secret", ["GOCSPX", mixed(28)].join("-")],
  ["Slack bot token", ["xoxb", "0".repeat(12), "0".repeat(12), mixed(24)].join("-")],
  ["SHA-256 hex", "0a".repeat(32)],
  ["line break", "req-1\n"],
  ["control character", "req-1\u0000"],
  ["empty", ""],
  ["too long", "a".repeat(256)],
];

describe("key-decision event contract", () => {
  it.each(KEY_DECISION_STAGES)("has a valid %s fixture that round-trips through a LogEvent", (stage) => {
    const event = FIXTURES[stage];
    expect(validateKeyDecisionEvent(event)).toEqual({ valid: true, event, issues: [] });
    expect(createKeyDecisionEvent(event)).toEqual(event);

    const logEvent = toKeyDecisionLogEvent(event);
    expect(isValidLogEvent(logEvent)).toBe(true);
    expect(logEvent).toMatchObject({
      ts: event.timestamp,
      level: event.decision === "deny" ? "warn" : "info",
      name: "logfn.key_decision",
      requestId: event.correlation.requestId,
      tags: ["key_decision", `stage:${stage}`, `decision:${event.decision}`],
    });
    expect(fromKeyDecisionLogEvent(logEvent)).toEqual({ valid: true, event, issues: [] });
  });

  it.each(KEY_DECISION_STAGES)("keeps the %s fixture valid after LogFn's general redaction", (stage) => {
    const event = FIXTURES[stage];
    const scopes = event.identity.scopes?.map((scope) => (stage === "permission" ? scope.replace(/:.*/, ":[redacted]") : scope));
    const received = fromKeyDecisionLogEvent(redactSecFn()(toKeyDecisionLogEvent(event)));
    const expected = scopes ? { ...event, identity: { ...event.identity, scopes } } : event;
    expect(received).toEqual({ valid: true, event: expected, issues: [] });
  });

  it("fills in the version, type, time and identity", () => {
    const when = new Date("2026-12-21T15:30:00.000Z");
    when.toISOString = () => OPAQUE;
    const input: KeyDecisionEventInput = { stage: "verify", decision: "deny", category: "invalid_key", correlation: { requestId: "req-1" } };

    expect(createKeyDecisionEvent({ ...input, timestamp: when })).toEqual({
      ...input,
      version: "1",
      eventType: "logfn.key_decision",
      timestamp: "2026-12-21T15:30:00.000Z",
      identity: {},
    });
    expect(Math.abs(Date.parse(createKeyDecisionEvent(input).timestamp) - Date.now())).toBeLessThan(60_000);
  });

  it("accepts a logger name and level, and checks both", () => {
    expect(toKeyDecisionLogEvent(VALID, { name: "authfn", level: "debug" })).toMatchObject({ name: "authfn", level: "debug" });
    expect(() => toKeyDecisionLogEvent(VALID, { name: `Bearer ${OPAQUE}` })).toThrow(KeyDecisionEventError);
    expect(() => toKeyDecisionLogEvent(VALID, { level: "toString" as "info" })).toThrow(KeyDecisionEventError);
  });

  it.each(["name", "level"])("never lets an error from a throwing %s option escape", (option) => {
    const options = Object.defineProperty({}, option, {
      get() {
        throw new Error(OPAQUE);
      },
    });
    expect(() => toKeyDecisionLogEvent(VALID, options)).toThrow(KeyDecisionEventError);
    expect(() => toKeyDecisionLogEvent(VALID, options)).not.toThrow(OPAQUE);
  });
});

describe("credential material", () => {
  it.each(LEAKS)("is refused in every string field: %s", (_label, leak) => {
    for (const [path, put] of SLOTS) {
      const candidate = put(leak);
      const result = validateKeyDecisionEvent(candidate);
      expect(result.valid, path).toBe(false);
      expect(result.issues.map((issue) => issue.path).join(), path).toContain(path.replace("[0]", ""));
      expect(() => createKeyDecisionEvent(candidate as KeyDecisionEvent), path).toThrow(KeyDecisionEventError);
      expect(() => toKeyDecisionLogEvent(candidate as KeyDecisionEvent), path).toThrow(KeyDecisionEventError);
      if (leak.length > 6) expect(JSON.stringify(result.issues), path).not.toContain(JSON.stringify(leak).slice(1, -1));
    }
  });

  it.each([
    ["metadata", { metadata: { headers: { Authorization: OPAQUE } } }],
    ["headers", { headers: [["X-Custom-Auth", OPAQUE]] }],
    ["a secret used as a field name", { [OPAQUE]: 1 }],
  ])("is refused in fields outside the contract: %s", (_label, extra) => {
    for (const [path, candidate] of [
      ["", { ...VALID, ...extra }],
      ["correlation", { ...VALID, correlation: { ...VALID.correlation, ...extra } }],
      ["identity", { ...VALID, identity: { ...VALID.identity, ...extra } }],
    ] as const) {
      expect(issuesOf(candidate)).toEqual([{ code: "UNEXPECTED_FIELD", path }]);
      expect(() => toKeyDecisionLogEvent(candidate)).toThrow(KeyDecisionEventError);
      expect(JSON.stringify(validateKeyDecisionEvent(candidate).issues)).not.toContain(OPAQUE);
    }
  });

  it("is not confused with ordinary ids", () => {
    for (const id of [
      "00000000-0000-4000-8000-000000000001",
      `org_${"0".repeat(31)}1`,
      "req_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "monthly_request_quota_for_the_whole_organization_plan",
      "task_manager_production",
      "eu-west-1.example.test",
      "eyebrow-studio-downtown.eu",
      "ewok-fan-club-forum.example.test",
      `user_${mixed(27)}`,
      `user_${mixed(28)}`,
      "Acme-00000000-0000-4000-8000-000000000001",
      "prod-EU-cluster-7-orders-service-main",
    ]) {
      expect(issuesOf({ ...VALID, identity: { tenantId: id } }), id).toEqual([]);
    }
  });
});

describe("key-decision event validator", () => {
  it.each([undefined, null, "", "0", "2", "1.0", "v1", 1, "toString", "__proto__", Object.create(null)])(
    "refuses unknown version %j",
    (version) => {
      const candidate = { ...VALID, version };
      expect(issuesOf(candidate)).toEqual([{ code: "UNSUPPORTED_VERSION", path: "version" }]);
      expect(() => toKeyDecisionLogEvent(candidate)).toThrow(KeyDecisionEventError);
      expect(fromKeyDecisionLogEvent({ ...toKeyDecisionLogEvent(VALID), ctx: { keyDecision: candidate } }).valid).toBe(false);
      if (version !== undefined) expect(() => createKeyDecisionEvent(candidate)).toThrow(KeyDecisionEventError);
    }
  );

  it.each<[string, unknown, string]>([
    ["a string", "event", ""],
    ["an array", [], ""],
    ["null", null, ""],
    ["another event type", { ...VALID, eventType: "other.event" }, "eventType"],
    ["an unknown stage", { ...VALID, stage: "billing" }, "stage"],
    ["an unknown decision", { ...VALID, decision: "challenge" }, "decision"],
    ["an uppercase category", { ...VALID, category: "RATE_LIMITED" }, "category"],
    ["a denial marked allowed", { ...VALID, decision: "deny" }, "category"],
    ["a time without a zone", { ...VALID, timestamp: "2026-12-21T12:00:00" }, "timestamp"],
    ["a time with an offset", { ...VALID, timestamp: "2026-12-21T12:00:00+05:30" }, "timestamp"],
    ["an impossible date", { ...VALID, timestamp: "2026-02-31T12:00:00.000Z" }, "timestamp"],
    ["an impossible month", { ...VALID, timestamp: "2026-13-01T12:00:00.000Z" }, "timestamp"],
    ["no correlation", { ...VALID, correlation: undefined }, "correlation"],
    ["no request id", { ...VALID, correlation: {} }, "correlation.requestId"],
    ["an inherited request id", { ...VALID, correlation: Object.create({ requestId: "req-1" }) }, "correlation"],
    ["fields inherited from a null-prototype object", Object.assign(Object.create(Object.assign(Object.create(null), { metadata: OPAQUE })), VALID), ""],
    ["a scope inherited by index", { ...VALID, identity: { scopes: Object.setPrototypeOf(["read", ,], Object.assign([], { 1: "write" })) } }, "identity.scopes[1]"],
    ["a map as identity", { ...VALID, identity: new Map([["headers", OPAQUE]]) }, "identity"],
    ["a set as correlation", { ...VALID, correlation: new Set([OPAQUE]) }, "correlation"],
    ["a class instance", new (class { stage = "verify"; })(), ""],
    ["an unknown key role", { ...VALID, identity: { keyRole: "admin_key" } }, "identity.keyRole"],
    ["scopes that are not a list", { ...VALID, identity: { scopes: "keys:read" } }, "identity.scopes"],
    ["too many scopes", { ...VALID, identity: { scopes: Array(101).fill("read") } }, "identity.scopes"],
    ["sparse scopes", { ...VALID, identity: { scopes: ["read", , "write"] } }, "identity.scopes[1]"],
    ["a scope with two colons", { ...VALID, identity: { scopes: ["a:b:c"] } }, "identity.scopes[0]"],
  ])("refuses %s", (_label, candidate, path) => {
    expect(issuesOf(candidate).map((issue) => issue.path)).toEqual([path]);
  });

  it("returns the values it checked when a field is an accessor", () => {
    let reads = 0;
    const correlation = {
      get requestId() {
        return reads++ === 0 ? "req-accessor" : OPAQUE;
      },
    };
    const result = validateKeyDecisionEvent({ ...VALID, correlation });
    expect(result.valid && result.event.correlation).toEqual({ requestId: "req-accessor" });
  });

  it.each(["metadata", "category", "timestamp"])("never lets an error from a throwing %s accessor escape", (field) => {
    const candidate = Object.defineProperty({ ...VALID }, field, {
      enumerable: true,
      get() {
        throw new Error(OPAQUE);
      },
    });
    const code = field === "metadata" ? "UNEXPECTED_FIELD" : "INVALID_EVENT";
    expect(issuesOf(candidate)).toEqual([{ code, path: "" }]);
    for (const run of [createKeyDecisionEvent, toKeyDecisionLogEvent]) {
      expect(() => run(candidate)).toThrow(KeyDecisionEventError);
      expect(() => run(candidate)).not.toThrow(OPAQUE);
    }
  });

  it("checks scopes by index, not through the array's own iterator", () => {
    const scopes: unknown[] = [1];
    scopes[Symbol.iterator] = () => ["keys:read"][Symbol.iterator]();
    expect(issuesOf({ ...VALID, identity: { scopes } })).toEqual([{ code: "INVALID_FIELD", path: "identity.scopes[0]" }]);
  });

  it("reads the number of scopes once", () => {
    let reads = 0;
    const scopes = new Proxy(Array(101).fill("read"), {
      get: (target, key) => (key === "length" ? (reads++ === 0 ? 100 : 101) : Reflect.get(target, key)),
    });
    const result = validateKeyDecisionEvent({ ...VALID, identity: { scopes } });
    expect(result.valid && result.event.identity.scopes).toHaveLength(100);
  });

  it.each([undefined, Number.NaN, -1, 0.5, { valueOf: () => 1 }])("refuses scopes whose length is %s", (length) => {
    const scopes = new Proxy([null], { get: (target, key) => (key === "length" ? length : Reflect.get(target, key)) });
    expect(issuesOf({ ...VALID, identity: { scopes } })).toEqual([{ code: "INVALID_FIELD", path: "identity.scopes" }]);
  });

  it("reads ctx once, so an accessor cannot swap the event after its check", () => {
    let reads = 0;
    const logEvent = {
      ...toKeyDecisionLogEvent(VALID),
      get ctx() {
        return { keyDecision: reads++ === 0 ? VALID : FIXTURES.quota };
      },
    };
    expect(fromKeyDecisionLogEvent(logEvent)).toEqual({ valid: true, event: VALID, issues: [] });
  });

  it("refuses a LogEvent that is invalid or carries no key decision", () => {
    expect(fromKeyDecisionLogEvent(null).valid).toBe(false);
    expect(fromKeyDecisionLogEvent({ ...toKeyDecisionLogEvent(VALID), ctx: undefined }).valid).toBe(false);
    const throwing = {
      ...toKeyDecisionLogEvent(VALID),
      get ctx(): never {
        throw new Error(OPAQUE);
      },
    };
    expect(fromKeyDecisionLogEvent(throwing).issues).toEqual([{ code: "INVALID_EVENT", path: "", message: "could not be read" }]);
  });
});
