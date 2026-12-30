import { SecFnConfigError, SecFnValidationError } from "@secfn/core";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createKeyPolicyEvaluator,
  KEY_POLICY_DENIAL_STAGES,
  type KeyPolicyAction,
  type KeyPolicyDecision,
  type KeyPolicyDenialCategory,
  type KeyPolicyEvaluatorConfig,
  type KeyPolicyEvent,
  type KeyPolicyEvents,
} from "../key-policy-eval.js";

// LogFn's own contract, so the two cannot drift apart. The path is a variable to keep LogFn out of this package's
// type check and build.
const logFnContract: string = "../../../../logfn/typescript/src/key-decision.js";
const logFn = (await import(logFnContract)) as {
  KEY_DECISION_EVENT_VERSION: string;
  KEY_DECISION_EVENT_TYPE: string;
  KEY_DECISION_STAGES: readonly string[];
  KEY_DECISION_CATEGORIES: Record<string, string>;
  validateKeyDecisionEvent(value: unknown): { valid: boolean; event?: unknown; issues: Array<{ path: string }> };
  createKeyDecisionEvent(value: unknown): unknown;
};

const NOW = "2026-01-01T00:00:00.000Z";
const ACTION = { permission: "orders:read", apiId: "api_orders" };
const SECRET = "test-key-secret";
const ADDRESS = "203.0.113.9";
const POLICY_ENTRY = "198.51.100.0/24";
const ERROR_TEXT = "test failure";

interface TestRequest {
  id: string;
  secret: string;
  headers: Record<string, string>;
}
type Config = KeyPolicyEvaluatorConfig<TestRequest>;

const REQUEST: TestRequest = { id: "req-1", secret: SECRET, headers: { "x-forwarded-for": ADDRESS } };
// More than SecFn reads, with everything an event must not hold.
const key = { keyId: "key_ci", secretHash: "test-key-hash", userId: "user_a", externalIdentity: "tenant_a" };
const fail = () => {
  throw new Error(`${ERROR_TEXT}: ${SECRET} ${ADDRESS} ${POLICY_ENTRY}`);
};
const sources: Config = {
  installation: "installation_main",
  verify: async () => ({ code: "allowed", key, scopes: ["orders:read"] }),
  hasScopes: ({ scopes }, needed) => scopes.includes(needed),
  clientAddress: () => ({ ok: true, address: ADDRESS }) as never,
  connection: ({ headers }) => ({ peerAddress: ADDRESS, headers }),
  ipPolicies: { check: async () => ({ allowed: true }) },
};
const refusedBy = (code: string): Partial<Config> => ({ verify: async () => ({ code, key }) as never });

/** How to reach each category. The type demands an entry for a new one. */
const DENIALS: Record<KeyPolicyDenialCategory, Partial<Config>> = {
  invalid_key: { verify: async () => ({ code: "invalid" }) },
  disabled_key: refusedBy("disabled"),
  expired_key: refusedBy("expired"),
  revoked_key: refusedBy("revoked"),
  rate_limited: refusedBy("rate_limited"),
  quota_exceeded: refusedBy("usage_exceeded"),
  operation_repeated: refusedBy("operation_repeated"),
  verification_unavailable: { verify: fail },
  permission_denied: { hasScopes: () => false },
  permission_unavailable: { hasScopes: fail },
  client_address_unknown: { clientAddress: fail },
  ip_denied: {
    ipPolicies: { check: async () => ({ allowed: false, reason: "denied", scope: "api", entry: POLICY_ENTRY }) as never },
  },
  policy_unavailable: { ipPolicies: { check: fail } },
};
const CASES: Array<[string, Partial<Config>]> = [["allowed", {}], ...Object.entries(DENIALS)];

let emitted: KeyPolicyEvent[];

beforeEach(() => {
  emitted = [];
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
});

const collect: KeyPolicyEvents<TestRequest> = { requestId: ({ id }) => id, emit: (event) => void emitted.push(event) };

function decide(overrides: Partial<Config> = {}, events: Partial<typeof collect> | undefined = {}, action = ACTION) {
  const reporting = { events: { ...collect, ...events } };
  return createKeyPolicyEvaluator<TestRequest>({ ...sources, ...overrides, ...reporting })(REQUEST, action);
}
const decideSilently = (overrides: Partial<Config> = {}) =>
  createKeyPolicyEvaluator<TestRequest>({ ...sources, ...overrides })(REQUEST, ACTION);
/** Lets promise callbacks run, after which an unhandled rejection would fail the run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("an event", () => {
  it.each(CASES)("is emitted once for %s, as the decision says and as LogFn accepts it", async (category, overrides) => {
    const decision = await decide(overrides);
    const [stage, outcome] = decision.allowed ? ["ip", "allow"] : [decision.stage, "deny"];
    expect(decision.allowed ? "allowed" : decision.category).toBe(category);
    expect(emitted).toEqual([
      {
        version: logFn.KEY_DECISION_EVENT_VERSION,
        eventType: logFn.KEY_DECISION_EVENT_TYPE,
        stage,
        decision: outcome,
        category,
        timestamp: NOW,
        correlation: { requestId: "req-1" },
        identity: { ...(decision.keyId !== undefined && { keyId: decision.keyId }), apiId: ACTION.apiId },
      },
    ]);
    expect(logFn.validateKeyDecisionEvent(emitted[0])).toEqual({ valid: true, event: emitted[0], issues: [] });
    expect(logFn.createKeyDecisionEvent(emitted[0])).toEqual(emitted[0]);
  });

  it.each(CASES)("holds nothing protected for %s", async (_category, overrides) => {
    await decide(overrides);
    const text = JSON.stringify(emitted);
    const protectedValues = [SECRET, key.secretHash, ADDRESS, POLICY_ENTRY, ERROR_TEXT, ACTION.permission, sources.installation];
    for (const value of protectedValues) expect(text).not.toContain(value);
    expect(text).not.toMatch(/203\.0|198\.51|scope|user_a|tenant_a/);
  });

  it("uses LogFn's spelling of every stage, and of the categories both know", () => {
    expect(logFn.KEY_DECISION_STAGES).toEqual(expect.arrayContaining(Object.values(KEY_POLICY_DENIAL_STAGES)));
    const known = Object.values(logFn.KEY_DECISION_CATEGORIES);
    // The ones only SecFn has, which the contract accepts as codes of the same form.
    expect(Object.keys(KEY_POLICY_DENIAL_STAGES).filter((category) => !known.includes(category))).toEqual([
      "operation_repeated", "verification_unavailable", "permission_unavailable", "client_address_unknown", "policy_unavailable",
    ]);
    expectTypeOf<KeyPolicyEvent["category"]>().toEqualTypeOf<KeyPolicyDenialCategory | "allowed">();
  });

  it("is emitted for each evaluation, with that request's ID", async () => {
    const evaluate = createKeyPolicyEvaluator<TestRequest>({ ...sources, events: collect });
    await Promise.all(["req-1", "req-2"].map((id) => evaluate({ ...REQUEST, id }, ACTION)));
    expect(emitted.map(({ correlation }) => correlation.requestId).sort()).toEqual(["req-1", "req-2"]);
  });

  it("names the API that was checked, also when the action changes meanwhile", async () => {
    const action = { ...ACTION };
    const decision = decide({}, {}, action);
    action.apiId = "api_other";
    await decision;
    expect(emitted[0]!.identity.apiId).toBe(ACTION.apiId);
  });

  it("is not emitted when the call itself is wrong, because nothing was decided", async () => {
    for (const action of [{ ...ACTION, apiId: "" }, { ...ACTION, permission: 7 }]) {
      await expect(decide({}, {}, action as KeyPolicyAction)).rejects.toThrow(SecFnValidationError);
    }
    expect(emitted).toEqual([]);
  });
});

describe("a request ID", () => {
  it.each<[string, () => unknown]>([
    ["throws", fail],
    ["rejects", async () => fail()],
    ["returns nothing", () => undefined],
    ["returns another type", () => 7],
  ])("that %s leaves the decision, and an event LogFn refuses", async (_name, requestId) => {
    expect(await decide({}, { requestId: requestId as () => string })).toEqual({ allowed: true, keyId: key.keyId });
    await settle();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.correlation).toEqual({ requestId: "" });
    expect(logFn.validateKeyDecisionEvent(emitted[0]).issues.map(({ path }) => path)).toEqual(["correlation.requestId"]);
  });
});

describe("a failing sink", () => {
  const failures: Array<[string, (event: KeyPolicyEvent) => unknown]> = [
    ["throws", fail],
    ["rejects", async () => fail()],
    ["never settles", () => new Promise(() => {})],
    ["returns a thenable that throws", () => ({ then: fail })],
    ["returns a callable thenable that throws", () => Object.assign(() => {}, { then: fail })],
    ["changes the event", (event) => Object.assign(event, { decision: "allow", category: "allowed", identity: {} })],
  ];

  it.each(failures)("that %s changes no decision and is called once", async (_name, emit) => {
    for (const [, overrides] of CASES) {
      const sink = vi.fn(emit);
      expect(await decide(overrides, { emit: sink })).toEqual(await decideSilently(overrides));
      expect(sink).toHaveBeenCalledTimes(1);
    }
    await settle();
  });

  it("holds nothing up: the decision is there before the sink settles", async () => {
    let settled = false;
    const emit = () => settle().then(() => void (settled = true));
    await decide({}, { emit });
    expect(settled).toBe(false);
    await vi.waitFor(() => expect(settled).toBe(true));
  });
});

describe("a shared promise", () => {
  it("that a sink returns every time is watched once", async () => {
    const pending = new Promise<void>(() => {});
    const then = vi.spyOn(pending, "then");
    // Without this, `await` takes a native promise as it is and never calls `then`.
    Object.defineProperty(pending, "constructor", { value: undefined });
    const evaluate = createKeyPolicyEvaluator<TestRequest>({ ...sources, events: { ...collect, emit: () => pending } });
    for (let call = 0; call < 5; call++) await evaluate(REQUEST, ACTION);
    await settle();
    expect(then).toHaveBeenCalledTimes(1);
  });
});

describe("configuration", () => {
  it("calls the methods of an instance as methods", async () => {
    class Reporter implements KeyPolicyEvents<TestRequest> {
      readonly prefix = "own-";
      readonly events: KeyPolicyEvent[] = [];
      requestId({ id }: TestRequest) {
        return this.prefix + id;
      }
      emit(event: KeyPolicyEvent) {
        this.events.push(event);
      }
    }
    const events = new Reporter();
    await createKeyPolicyEvaluator<TestRequest>({ ...sources, events })(REQUEST, ACTION);
    expect(events.events.map(({ correlation }) => correlation.requestId)).toEqual(["own-req-1"]);
  });

  it("does nothing without events, and decides the same", async () => {
    const clock = vi.spyOn(Date.prototype, "toISOString");
    const silent: KeyPolicyDecision[] = [];
    for (const [, overrides] of CASES) silent.push(await decideSilently(overrides));
    expect(clock).not.toHaveBeenCalled();
    for (const [index, [, overrides]] of CASES.entries()) expect(await decide(overrides)).toEqual(silent[index]);
    expect(clock).toHaveBeenCalledTimes(CASES.length);
    clock.mockRestore();
  });

  it.each(["requestId", "emit"] as const)("refuses events without %s", (name) => {
    const events = { ...collect, [name]: undefined } as never;
    expect(() => createKeyPolicyEvaluator<TestRequest>({ ...sources, events })).toThrow(SecFnConfigError);
  });

  it("keeps the functions it was created with", async () => {
    const events = { ...collect };
    const evaluate = createKeyPolicyEvaluator<TestRequest>({ ...sources, events });
    events.emit = fail;
    await evaluate(REQUEST, ACTION);
    expect(emitted).toHaveLength(1);
  });
});
