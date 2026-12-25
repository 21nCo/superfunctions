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

/** A URL with userinfo and a token parameter, assembled here so no literal looks like a credential */
const urlWith = (userinfo: string, token: string): string =>
  ["https://", userinfo, "@", "api.example.test/v1?", "token=", token, "&ok=1"].join("");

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
        noteUrl: urlWith(`svc:${fakeUrlPass}`, fakeQueryToken),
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
    expect(meta.noteHeaderLine).toBe(REDACTED);
    expect(meta.noteCustomLine).toBe(REDACTED);
    expect(meta.noteUrl).toBe(urlWith(REDACTED, REDACTED));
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

  it.each(["acme_live", "21n", "_acme", ""])("redacts AuthFn secrets with the custom prefix %j but keeps prefixed ids", (prefix) => {
    // The shape AuthFn issues: a configurable prefix plus 24 bytes in base64url.
    const secret = `${prefix}_${base64Url("test-custom-prefix-key-1")}`;
    const ids = {
      hexId: `key_${"0".repeat(15)}1`,
      compactUuid: `org_${"0".repeat(31)}1`,
      uuid: "tenant_00000000-0000-4000-8000-000000000001",
      snake: "monthly_request_quota_for_the_whole_organization_plan",
    };

    const redacted = createKeyDecisionEvent({
      stage: "verify",
      decision: "deny",
      category: KEY_DECISION_CATEGORIES.invalidKey,
      correlation: { requestId: secret },
      identity: { tenantId: ids.uuid, organizationId: ids.compactUuid, keyId: ids.hexId, subjectId: secret },
      metadata: { note: `presented ${secret}.`, ...ids },
    });

    expect(JSON.stringify(redacted)).not.toContain(secret);
    expect(redacted.correlation.requestId).toBe(REDACTED);
    expect(redacted.identity).toEqual({
      tenantId: ids.uuid,
      organizationId: ids.compactUuid,
      keyId: ids.hexId,
      subjectId: REDACTED,
    });
    expect(redacted.metadata).toEqual({ note: `presented ${REDACTED}.`, ...ids });
  });

  it("redacts name/value header records, single header pairs and lowercase basic credentials", () => {
    const opaque = "test-opaque-header-val";
    const basic = Buffer.from("test-user:test-pass", "utf8").toString("base64");
    const redacted = createKeyDecisionEvent({
      ...KEY_DECISION_FAMILY_FIXTURES.verify,
      metadata: {
        headers: [
          { name: "Authorization", value: opaque },
          { key: "X-Custom-Auth", values: [opaque] },
          { name: "Accept", value: "application/json" },
        ],
        header: ["X-Custom-Auth", opaque],
        note: `rejected basic ${basic}`,
      },
    });

    expect(redacted.metadata).toEqual({
      headers: [
        { name: "Authorization", value: REDACTED },
        { key: "X-Custom-Auth", values: REDACTED },
        { name: "Accept", value: "application/json" },
      ],
      header: ["X-Custom-Auth", REDACTED],
      note: `rejected ${REDACTED}`,
    });
  });

  it.each([
    "Authorization",
    "Cookie",
    "X-Auth-Data",
    "X-Custom-Auth",
    "X-Custom-Key",
    "x-authfn-routing-assertion",
    "x-authfn-handoff-verifier",
    "x-authfn-csrf",
  ])("redacts the %s header in every shape", (name) => {
    const opaque = "test-opaque-header-val";
    const redacted = createKeyDecisionEvent({
      ...KEY_DECISION_FAMILY_FIXTURES.verify,
      metadata: {
        headers: { [name]: opaque },
        pair: [name, opaque],
        requestHeaders: [name, opaque, "Content-Length", 12, "Accept"],
        records: [{ name, value: opaque }],
        line: `${name}: ${opaque} ${opaque}`,
        assignment: `${name}=${opaque}`,
        json: JSON.stringify({ [name]: `${opaque}" ${opaque}`, ok: 1 }),
        jsonList: JSON.stringify({ [name]: [opaque, `] ${opaque}`], ok: 1 }),
        quotedLine: `${name}: "${opaque}" ${opaque}`,
        cutJsonList: `{"${name}":["${opaque}`,
        inspected: `{ '${name}': [ 'a]b ${opaque}', [ '${opaque}' ], '${opaque}' ] }`,
        spacedJson: `{"${name}" = ApiKey ${opaque}`,
        rawRequest: JSON.stringify(`GET /\r\n${name}: Token ${opaque}\r\nAccept: a`),
        jsonPairs: JSON.stringify([[name, opaque], ["Accept", opaque.length]]),
        jsonFlat: JSON.stringify(["Accept", "a", name, opaque]),
        jsonRecord: JSON.stringify([{ name, value: opaque }, { name, values: [opaque] }]),
        nestedJson: JSON.stringify(JSON.stringify({ [name]: `${opaque}" ${opaque}` })),
      },
    });

    expect(JSON.stringify(redacted)).not.toContain(opaque);
    expect(redacted.metadata).toMatchObject({
      requestHeaders: [name, REDACTED, "Content-Length", 12, "Accept"],
      json: `{${REDACTED},"ok":1}`,
      jsonList: `{${REDACTED},"ok":1}`,
    });
    expect(redactKeyDecisionEvent(redacted)).toEqual(redacted);
  });

  it.each(["a:b", "AB:CD", "B:!", "test-user:test-pass", "test-user:test-pass1", "test-user:test-pass12"])(
    "redacts the whole Basic credential for %s, padded or not",
    (pair) => {
      const encoded = Buffer.from(pair, "utf8").toString("base64");
      const redacted = createKeyDecisionEvent({
        ...KEY_DECISION_FAMILY_FIXTURES.verify,
        metadata: { padded: `got Basic ${encoded}.`, bare: `got basic ${encoded.replace(/=+$/, "")}.` },
      });
      expect(redacted.metadata).toEqual({ padded: `got ${REDACTED}.`, bare: `got ${REDACTED}.` });
    }
  );

  it("keeps diagnostic prose and scope names, but not credentials used as scopes", () => {
    const metadata = { methods: ["api_key", "oauth"], factors: ["password", "totp"], basic: "Basic Authentication required", scheme: "api-key missing from request", json: '{"missing":"authorization","code":"none"}' };
    const scopes = ["secret:DATABASE_URL", "secrets:read", "api_keys:write", "token:manage", "x-auth:read", "session:*"];
    const rawKey = ["ak", "test", "placeholder", "raw", "key"].join("_");
    const event = createKeyDecisionEvent({
      ...KEY_DECISION_FAMILY_FIXTURES.permission,
      identity: { scopes: [...scopes, `keys:${rawKey}`, "password=test-scope-password"] },
      metadata,
    });

    expect(event.metadata).toEqual(metadata);
    expect(event.identity.scopes).toEqual([...scopes, `keys:${REDACTED}`, `password=${REDACTED}`]);
    expect(redactKeyDecisionEvent(event)).toEqual(event);
    expect(fromKeyDecisionLogEvent(toKeyDecisionLogEvent(event))).toEqual({ valid: true, event, issues: [] });
  });

  it("finds auth headers before caller patterns and the shared text rules change them", () => {
    const opaque = "test-opaque-header-val";
    const event = createKeyDecisionEvent(
      {
        ...KEY_DECISION_FAMILY_FIXTURES.verify,
        correlation: { requestId: `Authorization=ApiKey ${opaque}` },
        metadata: {
          headers: { "X-Custom-Auth": opaque },
          pair: ["X-Custom-Auth", opaque],
          note: `Authorization=ApiKey ${opaque}`,
          cookie: `Cookie=Token ${opaque}`,
          [`X-Custom-Token: Token ${opaque}`]: 1,
          [`X-Custom-Key: Token ${opaque}`]: 2,
          parts: `X-Custom-Auth: Digest token=${opaque}, response=${opaque}`,
        },
      },
      { patterns: [/X-Custom-Auth/] }
    );
    expect(JSON.stringify(event)).not.toContain(opaque);
    expect(event.metadata).toMatchObject({ [REDACTED]: 1, [`${REDACTED}#2`]: 2 });
  });

  it("redacts signed tokens with pretty-printed claims or only two parts", () => {
    const header = base64Url('{"alg":"HS256"}');
    const claims = base64Url(JSON.stringify({ sub: "test-subject" }, null, 2));
    const signature = base64Url("test-signature");
    const note = `got ${header}.${claims}.${signature} and ${claims}.${signature}.`;
    const event = createKeyDecisionEvent({ ...KEY_DECISION_FAMILY_FIXTURES.verify, metadata: { note } });
    expect(event.metadata).toEqual({ note: `got ${REDACTED} and ${REDACTED}.` });
  });

  it("redacts credentials after an escaped newline, encrypted JWTs, opaque ApiKey values and configured pair names", () => {
    const opaque = "test-opaque-header-val";
    const rawKey = ["sk", "test", "placeholder"].join("_");
    const jwe = [base64Url('{"alg":"dir"}'), "", "test-iv", "test-ciphertext", "test-tag"].join(".");
    const event = createKeyDecisionEvent(
      {
        ...KEY_DECISION_FAMILY_FIXTURES.verify,
        metadata: {
          escaped: JSON.stringify(`a\nBearer ${opaque}\nApiKey ${opaque}\n${rawKey}\n${jwe}`),
          jwe,
          letters: "ApiKey testopaqueletters",
          pair: ["X-Tenant-Access", opaque],
          pairs: [["X-Tenant-Access", opaque]],
        },
      },
      { keys: ["X-Tenant-Access"] }
    );
    expect(event.metadata).toEqual({
      escaped: `"a\\n${REDACTED}\\n${REDACTED}\\n${REDACTED}\\n${REDACTED}"`,
      jwe: REDACTED,
      letters: REDACTED,
      pair: ["X-Tenant-Access", REDACTED],
      pairs: [["X-Tenant-Access", REDACTED]],
    });
  });

  it("redacts long header-like text in linear time", () => {
    const text = `X-${"Auth-".repeat(40_000)}`;
    const started = performance.now();
    createKeyDecisionEvent({ ...KEY_DECISION_FAMILY_FIXTURES.verify, metadata: { text, [text.slice(0, 40_000)]: 1 } });
    // Quadratic matching takes several seconds here.
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it("keeps the required fields when oversized metadata comes first", () => {
    const { metadata: _metadata, ...rest } = KEY_DECISION_FAMILY_FIXTURES.quota;
    const redacted = redactKeyDecisionEvent({ metadata: { blob: "x".repeat(2_000_000), after: 1 }, ...rest });

    expect(redacted).toMatchObject(rest);
    expect(redacted.metadata?.blob).toBe("[max-size]");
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

  it.each(["2", null])("refuses unknown version %s in createKeyDecisionEvent", (version) => {
    expect(() =>
      createKeyDecisionEvent({
        ...validEvent,
        version: version as unknown as typeof KEY_DECISION_EVENT_VERSION,
      })
    ).toThrow(KeyDecisionEventError);
  });

  it("never repeats input values or unexpected field names in errors", () => {
    const secret = "test-secret-in-error";
    const candidate = {
      ...validEvent,
      version: secret,
      stage: secret,
      category: `${secret} `,
      [secret]: 1,
      correlation: { ...validEvent.correlation, [secret]: 1 },
      identity: { keyRole: secret, [secret]: 1 },
    };

    const result = validateKeyDecisionEvent(candidate);
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "UNEXPECTED_FIELD",
      "UNSUPPORTED_VERSION",
      "INVALID_STAGE",
      "INVALID_CATEGORY",
      "INVALID_CORRELATION",
      "INVALID_IDENTITY",
      "INVALID_IDENTITY",
    ]);
    expect(JSON.stringify(result.issues)).not.toContain(secret);
    // A value with no text form is reported, not thrown on.
    expect(validateKeyDecisionEvent({ ...validEvent, version: Object.create(null) }).valid).toBe(false);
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

  it("reads own enumerable fields only", () => {
    const inherited = { ...validEvent, correlation: Object.create({ requestId: "req-inherited" }) };
    expect(validateKeyDecisionEvent(inherited).valid).toBe(false);
    expect(() => redactKeyDecisionEvent(inherited)).toThrow(KeyDecisionEventError);
  });

  it("returns the values it checked when a field is an accessor", () => {
    let reads = 0;
    const correlation = {
      get requestId() {
        return reads++ === 0 ? "req-accessor" : 123;
      },
    };
    const result = validateKeyDecisionEvent({ ...validEvent, correlation });
    expect(result.valid && result.event.correlation).toEqual({ requestId: "req-accessor" });
  });

  it("checks scopes by index, not through the array's own iterator", () => {
    const scopes: unknown[] = [1];
    scopes[Symbol.iterator] = () => ["keys:read"][Symbol.iterator]();
    expect(isValidKeyDecisionEvent({ ...validEvent, identity: { scopes } })).toBe(false);
  });

  it("always wraps an event in a LogEvent that fromKeyDecisionLogEvent accepts", () => {
    const logEvent = toKeyDecisionLogEvent(validEvent, { redaction: { keys: ["keyDecision"] } });
    expect(fromKeyDecisionLogEvent(logEvent)).toEqual({ valid: true, event: validEvent, issues: [] });
    expect(() => toKeyDecisionLogEvent(validEvent, { name: "" })).toThrow(KeyDecisionEventError);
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
