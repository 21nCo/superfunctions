import { describe, expect, it } from "vitest";
import {
  KEY_DECISION_CATEGORIES,
  KEY_DECISION_EVENT_TYPE,
  KEY_DECISION_EVENT_VERSION,
  KEY_DECISION_STAGES,
  KeyDecisionEventError,
  REDACTED,
  assertValidKeyDecisionEvent,
  createKeyDecisionEvent,
  fromKeyDecisionLogEvent,
  isValidKeyDecisionEvent,
  isValidLogEvent,
  redactEvent,
  redactKeyDecisionEvent,
  redactSecFn,
  toKeyDecisionLogEvent,
  validateKeyDecisionEvent,
  type KeyDecisionEvent,
  type KeyDecisionEventInput,
  type KeyDecisionStage,
} from "../index.js";

const FIXTURE_TIMESTAMP = "2026-12-21T12:00:00.000Z";

function base64Url(text: string): string {
  return Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

const KEY_DECISION_FAMILY_FIXTURES: Record<KeyDecisionStage, KeyDecisionEvent> = {
  verify: createKeyDecisionEvent({
    stage: "verify",
    decision: "allow",
    category: KEY_DECISION_CATEGORIES.allowed,
    timestamp: FIXTURE_TIMESTAMP,
    correlation: {
      requestId: "req-verify-001",
      eventId: "evt-verify-001",
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
    },
    identity: {
      tenantId: "tenant-acme",
      workspaceId: "ws-core",
      keyId: "key_test_verify_001",
      userId: "user-001",
      keyRole: "api_key",
      scopes: ["keys:read", "data:write"],
    },
    metadata: { verifier: "authfn", note: "basic plan check" },
  }),
  request_limit: createKeyDecisionEvent({
    stage: "request_limit",
    decision: "deny",
    category: KEY_DECISION_CATEGORIES.rateLimited,
    timestamp: FIXTURE_TIMESTAMP,
    correlation: {
      requestId: "req-limit-001",
      eventId: "evt-limit-001",
    },
    identity: {
      tenantId: "tenant-acme",
      keyId: "key_test_limit_001",
      apiId: "api-orders",
      keyRole: "api_key",
    },
    metadata: { limit: 100, remaining: 0, windowSeconds: 60, retryAfterSeconds: 12 },
  }),
  quota: createKeyDecisionEvent({
    stage: "quota",
    decision: "deny",
    category: KEY_DECISION_CATEGORIES.quotaExceeded,
    timestamp: FIXTURE_TIMESTAMP,
    correlation: {
      requestId: "req-quota-001",
      eventId: "evt-quota-001",
    },
    identity: {
      tenantId: "tenant-acme",
      organizationId: "org-acme",
      keyId: "key_test_quota_001",
      keyRole: "api_key",
    },
    metadata: { quotaKey: "monthly_requests", limit: 10_000, remaining: 0, maxTokens: 500 },
  }),
  permission: createKeyDecisionEvent({
    stage: "permission",
    decision: "deny",
    category: KEY_DECISION_CATEGORIES.permissionDenied,
    timestamp: FIXTURE_TIMESTAMP,
    correlation: {
      requestId: "req-perm-001",
      eventId: "evt-perm-001",
    },
    identity: {
      tenantId: "tenant-acme",
      namespace: "billing",
      keyId: "key_test_perm_001",
      apiId: "api-billing",
      actorId: "actor-001",
      scopes: ["billing:read"],
    },
    metadata: { requiredPermission: "billing.invoices.write", author: "secfn" },
  }),
  ip: createKeyDecisionEvent({
    stage: "ip",
    decision: "deny",
    category: KEY_DECISION_CATEGORIES.ipDenied,
    timestamp: FIXTURE_TIMESTAMP,
    correlation: {
      requestId: "req-ip-001",
      eventId: "evt-ip-001",
    },
    identity: {
      tenantId: "tenant-acme",
      installationId: "inst-001",
      keyId: "key_test_ip_001",
      apiId: "api-payments",
      keyRole: "root_key",
    },
    metadata: { policyScope: "per_api", clientIp: "198.51.100.14" },
  }),
};

describe("key-decision event contract", () => {
  it("provides a valid fixture for every decision family", () => {
    expect(Object.keys(KEY_DECISION_FAMILY_FIXTURES).sort()).toEqual(
      [...KEY_DECISION_STAGES].sort()
    );
  });

  it.each(KEY_DECISION_STAGES)(
    "validates and round-trips the %s decision family fixture through LogEvent",
    (stage) => {
      const fixture = KEY_DECISION_FAMILY_FIXTURES[stage];
      expect(fixture.version).toBe(KEY_DECISION_EVENT_VERSION);
      expect(fixture.eventType).toBe(KEY_DECISION_EVENT_TYPE);
      expect(fixture.stage).toBe(stage);

      const validation = validateKeyDecisionEvent(fixture);
      expect(validation).toEqual({ valid: true, event: fixture, issues: [] });
      expect(isValidKeyDecisionEvent(fixture)).toBe(true);
      expect(assertValidKeyDecisionEvent(fixture)).toEqual(fixture);

      const logEvent = toKeyDecisionLogEvent(fixture, { tags: ["service:gateway"] });
      expect(isValidLogEvent(logEvent)).toBe(true);
      expect(logEvent.ts).toBe(fixture.timestamp);
      expect(logEvent.requestId).toBe(fixture.correlation.requestId);
      expect(logEvent.level).toBe(fixture.decision === "deny" ? "warn" : "info");
      expect(logEvent.tags).toEqual([
        "key_decision",
        `stage:${stage}`,
        `decision:${fixture.decision}`,
        "service:gateway",
      ]);

      const extracted = fromKeyDecisionLogEvent(logEvent);
      expect(extracted).toEqual({ valid: true, event: fixture, issues: [] });

      // Existing LogFn redaction (including sinkHttp's redactSecFn) preserves the contract intact.
      expect(fromKeyDecisionLogEvent(redactEvent(logEvent))).toEqual({
        valid: true,
        event: fixture,
        issues: [],
      });
      expect(fromKeyDecisionLogEvent(redactSecFn()(logEvent))).toEqual({
        valid: true,
        event: fixture,
        issues: [],
      });
    }
  );

  it("supports minimal scoped identity for unauthenticated verify denials and Date timestamps", () => {
    const when = new Date("2026-12-21T15:30:00.000Z");
    when.toISOString = () => "Authorization: Bearer test-date-override-secret";

    const event = createKeyDecisionEvent({
      stage: "verify",
      decision: "deny",
      category: KEY_DECISION_CATEGORIES.invalidKey,
      timestamp: when,
      correlation: { requestId: "req-unauth-001" },
    });

    expect(event.timestamp).toBe("2026-12-21T15:30:00.000Z");
    expect(event.identity).toEqual({});
    expect(JSON.stringify(event)).not.toContain("test-date-override-secret");
  });
});

describe("key-decision event redaction", () => {
  it("strips credential material and raw auth headers from structured metadata, header shapes and inline text", () => {
    const fakeBearer = "test-bearer-credential-val";
    const fakeBasic = Buffer.from("test-user:test-pass", "utf8").toString("base64");
    const fakeApiKey = ["ak", "test", "placeholder", "raw", "key"].join("_");
    const fakeRootKey = ["rk", "test", "placeholder", "root", "key"].join("_");
    const fakeCookie = "test-session-cookie-val";
    const fakeCustomAuth = "test-custom-auth-header-val";
    const fakeJwt = [
      base64Url('{"alg":"HS256","typ":"JWT"}'),
      base64Url('{"sub":"test-subject"}'),
      base64Url("test-jwt-signature"),
    ].join(".");
    const fakeUrlPass = "test-db-pass-val";
    const fakeQueryToken = "test-query-token-val";
    const fakeEmail = "operator.test@example.com";
    const fakeErrorSecret = "test-error-secret-val";
    const fakeBufferSecret = "test-binary-secret-val";
    const fakeInlineSchemeKey = "test-apikey-scheme-val";

    const input: KeyDecisionEventInput = {
      stage: "verify",
      decision: "deny",
      category: KEY_DECISION_CATEGORIES.invalidKey,
      timestamp: FIXTURE_TIMESTAMP,
      correlation: {
        requestId: "req-redact-001",
        eventId: "evt-redact-001",
      },
      identity: {
        tenantId: "tenant-acme",
        keyId: "key_test_keep_001",
        apiId: "api-orders",
      },
      metadata: {
        headers: {
          Authorization: `Bearer ${fakeBearer}`,
          "Proxy-Authorization": `Basic ${fakeBasic}`,
          "X-Api-Key": fakeApiKey,
          Cookie: `sid=${fakeCookie}; theme=dark`,
          "Set-Cookie": `sid=${fakeCookie}; HttpOnly`,
          "X-Auth-Token": "test-x-auth-token-val",
          "X-Custom-Auth": fakeCustomAuth,
          "WWW-Authenticate": `Bearer realm="api", token="${fakeBearer}"`,
          "Content-Type": "application/json",
          "X-Request-Id": "req-redact-001",
        },
        headerTuples: [
          ["Authorization", `Bearer ${fakeBearer}`],
          ["X-Custom-Auth", fakeCustomAuth],
          ["Accept", "application/json"],
        ],
        requestHeaders: [
          "X-Api-Key",
          fakeApiKey,
          "X-Custom-Auth",
          fakeCustomAuth,
          "Accept",
          "application/json",
        ],
        rawHeaders: ["Authorization", `Bearer ${fakeBearer}`],
        authHeader: `Basic ${fakeBasic}`,
        rawKey: fakeApiKey,
        rootKey: fakeRootKey,
        secret: "test-plain-secret-val",
        secretHash: "test-secret-hash-val",
        keyHash: "test-key-hash-val",
        noteLine1: `rejected Bearer ${fakeBearer}`,
        noteBasic: `rejected Basic ${fakeBasic}`,
        noteScheme: `rejected ApiKey ${fakeInlineSchemeKey}`,
        noteRaw: `presented ${fakeApiKey} and ${fakeRootKey}`,
        noteTokenText: `jwt ${fakeJwt}`,
        noteHeaderLine: `Authorization: Bearer ${fakeBearer}`,
        noteCustomLine: `X-Custom-Auth: ${fakeCustomAuth}`,
        noteUrl: `https://svc:${fakeUrlPass}@api.example.test/v1?token=${fakeQueryToken}&ok=1`,
        noteEmail: `contact ${fakeEmail}`,
        failure: new Error(`verify failed token=${fakeErrorSecret}`),
        rawBytes: Buffer.from(`apiKey=${fakeBufferSecret}`, "utf8"),
        boxed: new String(`password=${fakeErrorSecret}`) as unknown as string,
        safeText: "basic plan check",
        author: "secfn",
        maxTokens: 250,
      },
    };

    const snapshot = structuredClone({
      ...input,
      metadata: {
        ...input.metadata,
        failure: "excluded-from-clone",
        rawBytes: "excluded-from-clone",
        boxed: "excluded-from-clone",
      },
    });

    const redacted = createKeyDecisionEvent(input);
    const serialized = JSON.stringify(redacted);

    for (const secret of [
      fakeBearer,
      fakeBasic,
      fakeApiKey,
      fakeRootKey,
      fakeCookie,
      fakeCustomAuth,
      fakeJwt,
      fakeUrlPass,
      fakeQueryToken,
      fakeEmail,
      fakeErrorSecret,
      fakeBufferSecret,
      fakeInlineSchemeKey,
      "test-x-auth-token-val",
      "test-plain-secret-val",
      "test-secret-hash-val",
      "test-key-hash-val",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect(redacted.identity.keyId).toBe("key_test_keep_001");
    expect(redacted.identity.tenantId).toBe("tenant-acme");

    const meta = redacted.metadata as Record<string, unknown>;
    expect(meta.headers).toEqual({
      Authorization: REDACTED,
      "Proxy-Authorization": REDACTED,
      "X-Api-Key": REDACTED,
      Cookie: REDACTED,
      "Set-Cookie": REDACTED,
      "X-Auth-Token": REDACTED,
      "X-Custom-Auth": REDACTED,
      "WWW-Authenticate": REDACTED,
      "Content-Type": "application/json",
      "X-Request-Id": "req-redact-001",
    });
    expect(meta.headerTuples).toEqual([
      ["Authorization", REDACTED],
      ["X-Custom-Auth", REDACTED],
      ["Accept", "application/json"],
    ]);
    expect(meta.requestHeaders).toEqual([
      "X-Api-Key",
      REDACTED,
      "X-Custom-Auth",
      REDACTED,
      "Accept",
      "application/json",
    ]);
    expect(meta.rawHeaders).toBe(REDACTED);
    expect(meta.noteLine1).toBe(`rejected Bearer ${REDACTED}`);
    expect(meta.noteBasic).toBe(`rejected ${REDACTED}`);
    expect(meta.noteScheme).toBe(`rejected ${REDACTED}`);
    expect(meta.noteRaw).toBe(`presented ${REDACTED} and ${REDACTED}`);
    expect(meta.noteTokenText).toBe(`jwt ${REDACTED}`);
    expect(meta.noteHeaderLine).toBe(`Authorization: ${REDACTED}`);
    expect(meta.noteCustomLine).toBe(REDACTED);
    expect(meta.noteUrl).toBe(`https://${REDACTED}@api.example.test/v1?token=${REDACTED}&ok=1`);
    expect(meta.noteEmail).toBe(`contact ${REDACTED}`);
    expect(meta.rawBytes).toBe("[unserializable]");
    expect(meta.safeText).toBe("basic plan check");
    expect(meta.author).toBe("secfn");
    expect(meta.maxTokens).toBe(250);

    // Input was not mutated and redaction is idempotent.
    expect(input.metadata?.secret).toBe("test-plain-secret-val");
    expect(snapshot.identity?.keyId).toBe("key_test_keep_001");
    expect(redactKeyDecisionEvent(redacted)).toEqual(redacted);
  });

  it("strips smuggled unsafe fields from root, correlation and identity in redactKeyDecisionEvent", () => {
    const smuggled = {
      ...KEY_DECISION_FAMILY_FIXTURES.verify,
      headers: { Authorization: "Bearer test-smuggled-header" },
      correlation: {
        ...KEY_DECISION_FAMILY_FIXTURES.verify.correlation,
        rawHeader: "Authorization: Bearer test-smuggled-corr",
      },
      identity: {
        ...KEY_DECISION_FAMILY_FIXTURES.verify.identity,
        apiKey: "ak_test_smuggled_identity_key",
        secret: "test-smuggled-identity-secret",
      },
    } as unknown as KeyDecisionEvent;

    const redacted = redactKeyDecisionEvent(smuggled);
    const text = JSON.stringify(redacted);
    expect(text).not.toContain("test-smuggled-header");
    expect(text).not.toContain("test-smuggled-corr");
    expect(text).not.toContain("ak_test_smuggled_identity_key");
    expect(text).not.toContain("test-smuggled-identity-secret");
    expect("headers" in redacted).toBe(false);
    expect("apiKey" in redacted.identity).toBe(false);
    expect("rawHeader" in redacted.correlation).toBe(false);
    expect(isValidKeyDecisionEvent(redacted)).toBe(true);
  });

  it("handles circular references in metadata without throwing or leaking secrets", () => {
    const cyclic: Record<string, unknown> = { secret: "test-cycle-secret", ok: true };
    cyclic.self = cyclic;

    const redacted = createKeyDecisionEvent({
      ...KEY_DECISION_FAMILY_FIXTURES.permission,
      metadata: cyclic,
    });

    expect(redacted.metadata).toEqual({ secret: REDACTED, ok: true, self: "[circular]" });
    expect(JSON.stringify(redacted)).not.toContain("test-cycle-secret");
  });
});

describe("key-decision event validator", () => {
  const validEvent = KEY_DECISION_FAMILY_FIXTURES.verify;

  it.each([
    ["missing version", undefined],
    ["empty version", ""],
    ["version 0", "0"],
    ["version 2", "2"],
    ["version 1.0", "1.0"],
    ["version v1", "v1"],
    ["numeric version", 1],
    ["null version", null],
    ["inherited key toString", "toString"],
    ["__proto__ version", "__proto__"],
  ])("refuses unknown version (%s)", (_label, version) => {
    const candidate = { ...validEvent, version };

    const result = validateKeyDecisionEvent(candidate);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.issues.some((issue) => issue.code === "UNSUPPORTED_VERSION")).toBe(true);
    }

    expect(isValidKeyDecisionEvent(candidate)).toBe(false);
    expect(() => assertValidKeyDecisionEvent(candidate)).toThrow(KeyDecisionEventError);
    try {
      assertValidKeyDecisionEvent(candidate);
    } catch (error) {
      expect(error).toBeInstanceOf(KeyDecisionEventError);
      expect((error as KeyDecisionEventError).code).toBe("UNSUPPORTED_VERSION");
    }

    expect(() => redactKeyDecisionEvent(candidate as unknown as KeyDecisionEvent)).toThrow(
      KeyDecisionEventError
    );
    expect(() => toKeyDecisionLogEvent(candidate as unknown as KeyDecisionEvent)).toThrow(
      KeyDecisionEventError
    );

    const logEnvelope = {
      ...toKeyDecisionLogEvent(validEvent),
      ctx: { keyDecision: candidate },
    };
    const extracted = fromKeyDecisionLogEvent(logEnvelope);
    expect(extracted.valid).toBe(false);
    if (!extracted.valid) {
      expect(extracted.issues[0]?.code).toBe("UNSUPPORTED_VERSION");
    }
  });

  it("refuses unknown version in createKeyDecisionEvent", () => {
    expect(() =>
      createKeyDecisionEvent({
        ...validEvent,
        version: "2" as unknown as typeof KEY_DECISION_EVENT_VERSION,
      })
    ).toThrow(KeyDecisionEventError);
  });

  it.each([
    ["non-object event", "not-an-object", "INVALID_EVENT"],
    ["array event", [], "INVALID_EVENT"],
    ["wrong eventType", { ...validEvent, eventType: "other.event" }, "INVALID_EVENT_TYPE"],
    ["unknown stage", { ...validEvent, stage: "billing" }, "INVALID_STAGE"],
    ["inherited stage", { ...validEvent, stage: "constructor" }, "INVALID_STAGE"],
    ["unknown decision", { ...validEvent, decision: "challenge" }, "INVALID_DECISION"],
    ["uppercase category", { ...validEvent, category: "RATE_LIMITED" }, "INVALID_CATEGORY"],
    ["header-like category", { ...validEvent, category: "Authorization: Bearer x" }, "INVALID_CATEGORY"],
    [
      "deny with allowed category",
      { ...validEvent, decision: "deny", category: "allowed" },
      "INVALID_CATEGORY",
    ],
    ["missing timezone timestamp", { ...validEvent, timestamp: "2026-12-21T12:00:00" }, "INVALID_TIMESTAMP"],
    ["impossible calendar date", { ...validEvent, timestamp: "2026-02-31T12:00:00.000Z" }, "INVALID_TIMESTAMP"],
    ["missing correlation.requestId", { ...validEvent, correlation: {} }, "INVALID_CORRELATION"],
    ["blank correlation.requestId", { ...validEvent, correlation: { requestId: "   " } }, "INVALID_CORRELATION"],
    [
      "unexpected correlation field",
      { ...validEvent, correlation: { requestId: "req-1", auth: "x" } },
      "INVALID_CORRELATION",
    ],
    [
      "unsafe identity field",
      { ...validEvent, identity: { tenantId: "t-1", secret: "test-secret" } },
      "INVALID_IDENTITY",
    ],
    [
      "invalid identity keyRole",
      { ...validEvent, identity: { keyRole: "admin_key" } },
      "INVALID_IDENTITY",
    ],
    [
      "sparse identity scopes",
      { ...validEvent, identity: { scopes: ["read", , "write"] } },
      "INVALID_IDENTITY",
    ],
    ["array metadata", { ...validEvent, metadata: ["bad"] }, "INVALID_METADATA"],
    ["unexpected root field", { ...validEvent, headers: { Authorization: "Bearer x" } }, "UNEXPECTED_FIELD"],
  ])("refuses %s", (_label, candidate, expectedCode) => {
    const result = validateKeyDecisionEvent(candidate);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.issues.some((issue) => issue.code === expectedCode)).toBe(true);
    }
  });

  it("refuses invalid LogEvent inputs in fromKeyDecisionLogEvent", () => {
    expect(fromKeyDecisionLogEvent(null).valid).toBe(false);
    expect(
      fromKeyDecisionLogEvent({
        ts: FIXTURE_TIMESTAMP,
        level: "info",
        msg: "plain log",
        name: "svc",
        version: "0",
      }).valid
    ).toBe(false);
  });
});
