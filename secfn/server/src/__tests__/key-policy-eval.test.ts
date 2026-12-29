import { createClientAddressResolver, SecFnConfigError, SecFnValidationError, type ClientAddressRequest } from "@secfn/core";
import { createMemoryAtomicKVStore } from "@superfunctions/db/adapters";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { AccessService } from "../access.js";
import { KeyIpPolicyService } from "../key-ip-policy.js";
import {
  createKeyPolicyEvaluator,
  describeKeyPolicyDenial,
  KEY_POLICY_DENIAL_STAGES,
  type KeyPolicyAction,
  type KeyPolicyDecision,
  type KeyPolicyDenial,
  type KeyPolicyDenialCategory,
  type KeyPolicyEvaluatorConfig,
  type KeyPolicyVerification,
} from "../key-policy-eval.js";

// AuthFn's own rule, so the two cannot drift apart. The path is a variable because this package's type check would
// otherwise take in all of AuthFn, whose dependencies are not built for it.
const authFnScopes: string = "../../../../authfn/core/src/core/scopes.js";
const { hasScopes } = (await import(authFnScopes)) as Pick<KeyPolicyEvaluatorConfig<unknown>, "hasScopes">;

const ADDRESS = "203.0.113.9";
const PROTECTED = "198.51.100.77";
const INSTALLATION = "installation_main";
const ACTION = { permission: "orders:read", apiId: "api_orders" };
const KEY_POLICY = { owner: INSTALLATION, scope: "key", id: "key_ci" } as const;
const API_POLICY = { owner: INSTALLATION, scope: "api", id: ACTION.apiId } as const;
// Everything AuthFn returns for a key, of which SecFn reads only the ID.
const unowned = { userId: null, externalIdentity: null };
const otherTenant = { keyId: "key_b", userId: "user_b", externalIdentity: "tenant_b" };
const key = { keyId: KEY_POLICY.id, userId: "user_a", externalIdentity: "tenant_a", expiresAt: null };

interface TestRequest extends ClientAddressRequest {
  secret: string;
}

let store: ReturnType<typeof createMemoryAtomicKVStore>;
let keys: Record<string, KeyPolicyVerification>;
let policies: KeyIpPolicyService;

beforeEach(() => {
  store = createMemoryAtomicKVStore();
  policies = new KeyIpPolicyService(store);
  keys = { "test-key": { code: "allowed", key, scopes: ["orders:read"] } };
});

/** One server instance: its own evaluator and policy service on the shared store. */
function instance(overrides: Partial<KeyPolicyEvaluatorConfig<TestRequest>> = {}) {
  const ipPolicies = new KeyIpPolicyService(store);
  const evaluate = createKeyPolicyEvaluator<TestRequest>({
    installation: INSTALLATION,
    verify: async ({ secret }) => keys[secret] ?? { code: "invalid" },
    hasScopes,
    clientAddress: createClientAddressResolver({ trustedProxies: ["10.0.0.0/8"] }),
    connection: ({ peerAddress, headers }) => ({ peerAddress, headers }),
    ipPolicies,
    ...overrides,
  });
  const decide = (request: Partial<TestRequest> = {}, action: KeyPolicyAction = ACTION) =>
    evaluate({ secret: "test-key", peerAddress: ADDRESS, headers: {}, ...request }, action);
  return { evaluate, decide, ipPolicies };
}

const denied = (category: KeyPolicyDenialCategory, rest: Partial<KeyPolicyDenial> = {}) =>
  ({ allowed: false, stage: KEY_POLICY_DENIAL_STAGES[category], category, keyId: key.keyId, ...rest });
const ALLOWED = { allowed: true, keyId: key.keyId };

describe("verification", () => {
  it.each<[string, unknown, object]>([
    ["invalid", { code: "invalid" }, { allowed: false, stage: "verify", category: "invalid_key" }],
    ["disabled", { code: "disabled", key }, denied("disabled_key")],
    ["expired", { code: "expired", key }, denied("expired_key")],
    ["revoked", { code: "revoked", key }, denied("revoked_key")],
    ["revoked with scopes", { code: "revoked", key, scopes: ["*"] }, denied("revoked_key")],
    ["rate limited", { code: "rate_limited", key }, denied("rate_limited", { stage: "request_limit" })],
    ["over its quota", { code: "usage_exceeded", key }, denied("quota_exceeded", { stage: "quota" })],
    ["over its quota with scopes", { code: "usage_exceeded", key, scopes: ["*"] }, denied("quota_exceeded")],
    ["a repeated operation", { code: "operation_repeated", state: "committed", key }, denied("operation_repeated", { stage: "quota" })],
    ["an unknown code", { code: "active", key, scopes: ["*"] }, denied("verification_unavailable", { keyId: undefined })],
    ["a code every object has", { code: "toString", key, scopes: ["*"] }, denied("verification_unavailable", { keyId: undefined })],
    ["allowed without a key", { code: "allowed", scopes: ["*"] }, denied("verification_unavailable", { keyId: undefined })],
    ["a key ID of another type", { code: "allowed", key: { keyId: 7 }, scopes: ["*"] }, denied("verification_unavailable", { keyId: undefined })],
    ["a session instead of a verification", { type: "api-key", actorId: "user_a", scopes: ["*"] }, denied("verification_unavailable", { keyId: undefined })],
    ["nothing", null, denied("verification_unavailable", { keyId: undefined })],
  ])("denies %s before any policy is read", async (_name, verification, expected) => {
    const read = vi.spyOn(store, "get");
    const covers = vi.fn(hasScopes);
    const { decide } = instance({ verify: async () => verification as KeyPolicyVerification, hasScopes: covers });
    expect(await decide()).toEqual(expected);
    expect(read).not.toHaveBeenCalled();
    expect(covers).not.toHaveBeenCalled();
  });

  it("allows a verified key with the scope and no policy", async () => {
    expect(await instance().decide()).toEqual(ALLOWED);
  });

  it("evaluates an unowned key like any other", async () => {
    keys["test-key"] = { code: "allowed", key: { ...key, ...unowned }, scopes: ["orders:read"] };
    const { decide, ipPolicies } = instance();
    expect(await decide()).toEqual(ALLOWED);
    await ipPolicies.set(API_POLICY, { deny: [ADDRESS] });
    expect(await decide()).toEqual(denied("ip_denied", { scope: "api" }));
  });
});

describe("AuthFn's verification type", () => {
  const evaluator = fileURLToPath(new URL("../key-policy-eval.ts", import.meta.url));
  const authFnKeys = fileURLToPath(new URL("../../../../authfn/core/src/core/api-keys.ts", import.meta.url));

  /** Type-checks only the given lines. With `noResolve`, the dependencies of AuthFn need not be built. */
  function check(lines: string): string[] {
    const probe = fileURLToPath(new URL("./authfn-verification-probe.ts", import.meta.url));
    const source = `import type { ApiKeyVerification } from "../../../../authfn/core/src/core/api-keys.js";
      import type { KeyPolicyVerification } from "../key-policy-eval.js";
      declare const verification: ApiKeyVerification;
      ${lines}`;
    const options: ts.CompilerOptions = {
      strict: true, noEmit: true, noResolve: true, types: [], target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    };
    const host = ts.createCompilerHost(options);
    const [read, exists] = [host.getSourceFile.bind(host), host.fileExists.bind(host)];
    host.fileExists = (file) => file === probe || exists(file);
    host.getSourceFile = (file, target) =>
      file === probe ? ts.createSourceFile(file, source, target) : read(file, target);
    const program = ts.createProgram([probe, evaluator, authFnKeys], options, host);
    return ts.getPreEmitDiagnostics(program, program.getSourceFile(probe))
      .map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, " "));
  }

  it("is accepted as it is, so a new AuthFn code fails here and not in a host", () => {
    expect(check("export const accepted: KeyPolicyVerification = verification;")).toEqual([]);
    // The check does see a code that is not accepted.
    for (const code of ["allowed", "revoked", "usage_exceeded", "invalid"]) {
      const without = `export const refused: Exclude<KeyPolicyVerification["code"], "${code}"> = verification.code;`;
      expect(check(without).join()).toContain(`"${code}"`);
    }
  }, 60_000);
});

describe("scopes", () => {
  it.each<[string[], string, boolean]>([
    [["*"], "orders:read", true],
    [["*"], "billing:refund", true],
    [["orders:*"], "orders:read", true],
    [["orders:*"], "orders:write", true],
    [["orders:*"], "orders:lines.read", true],
    [["orders:*"], "billing:read", false],
    [["orders:*"], "orders.eu:read", false],
    [["orders:*"], "order:read", false],
    [["orders:read"], "orders:read", true],
    [["billing:read", "orders:read"], "orders:read", true],
    [["orders:read"], "orders:write", false],
    [["orders:read"], "orders:readx", false],
    [["orders:readx"], "orders:read", false],
    [["order:read"], "orders:read", false],
    [["Orders:read"], "orders:read", false],
    [["ORDERS:*"], "orders:read", false],
    [["orders"], "orders:read", false],
    [["orders:"], "orders:read", false],
    [["*:read"], "orders:read", false],
    [["*:*"], "orders:read", false],
    [["orders:re*"], "orders:read", false],
    [["orders.*"], "orders:read", false],
    [[""], "orders:read", false],
  ])("a key with %j may use %s: %s", async (scopes, permission, allowed) => {
    keys["test-key"] = { code: "allowed", key, scopes };
    const read = vi.spyOn(store, "get");
    const decision = await instance().decide({}, { ...ACTION, permission });
    expect(decision).toEqual(allowed ? ALLOWED : denied("permission_denied"));
    // AuthFn says the same, and a key without the permission is denied before IP policy.
    expect(hasScopes({ scopes }, permission)).toBe(allowed);
    expect(read).toHaveBeenCalledTimes(allowed ? 3 : 0);
  });

  it.each<[string, unknown]>([
    ["missing", undefined],
    ["null", null],
    ["empty", []],
    ["a string", "*"],
    ["an object", { 0: "*", length: 1 }],
    ["mixed with another type", ["*", 7]],
    ["sparse", Object.assign(new Array(2), { 0: "*" })],
  ])("a list that is %s allows nothing", async (_name, scopes) => {
    keys["test-key"] = { code: "allowed", key, scopes } as KeyPolicyVerification;
    expect(await instance({ hasScopes: () => true }).decide()).toEqual(denied("permission_denied"));
  });

  it.each(["orders", "orders:*", "*", "", "orders:read "])("denies the permission %j, which AuthFn refuses to check", async (permission) => {
    keys["test-key"] = { code: "allowed", key, scopes: ["*"] };
    expect(await instance().decide({}, { ...ACTION, permission })).toEqual(denied("permission_unavailable"));
  });

  it("takes only true for a yes", async () => {
    for (const answer of [Promise.resolve(true), Promise.resolve(false), 1, undefined]) {
      expect(await instance({ hasScopes: () => answer as never }).decide()).toEqual(denied("permission_denied"));
    }
    // A rejection nobody handles would fail this test run, and end a service.
    const rejecting = () => Promise.reject(new Error("offline")) as never;
    expect(await instance({ hasScopes: rejecting }).decide()).toEqual(denied("permission_unavailable"));
  });
});

describe("IP policy", () => {
  it.each([
    ["key", KEY_POLICY, API_POLICY],
    ["api", API_POLICY, KEY_POLICY],
  ] as const)("a deny of the %s wins over allow lists", async (scope, denying, allowing) => {
    const { decide, ipPolicies } = instance();
    await ipPolicies.set(allowing, { allow: [ADDRESS] });
    expect(await decide()).toEqual(ALLOWED);
    await ipPolicies.set(denying, { allow: [ADDRESS], deny: ["203.0.113.0/24"] });
    expect(await decide()).toEqual(denied("ip_denied", { scope }));
  });

  it("denies an address outside an allow list", async () => {
    await policies.set(KEY_POLICY, { allow: [PROTECTED] });
    expect(await instance().decide()).toEqual(denied("ip_denied", { scope: "key" }));
  });

  it("applies the API's policy to the keys of every tenant", async () => {
    keys["test-other-key"] = { code: "allowed", key: { ...key, ...otherTenant }, scopes: ["*"] };
    await policies.set(API_POLICY, { deny: [ADDRESS] });
    expect(await instance().decide({ secret: "test-other-key" })).toEqual(denied("ip_denied", { keyId: "key_b", scope: "api" }));
  });

  it("denies an unknown address, with and without a policy", async () => {
    const { decide } = instance();
    for (const peerAddress of [undefined, "not-an-address", "10.0.0.1"]) {
      expect(await decide({ peerAddress })).toEqual(denied("client_address_unknown"));
    }
    await policies.set(KEY_POLICY, { allow: ["0.0.0.0/0", "::/0"] });
    expect(await decide({ peerAddress: "10.0.0.1" })).toEqual(denied("client_address_unknown"));
  });

  it("asks no policy about an unknown address", async () => {
    const check = vi.fn(async () => ({ allowed: true }) as const);
    const { decide } = instance({ ipPolicies: { check } });
    expect(await decide({ peerAddress: undefined })).toEqual(denied("client_address_unknown"));
    expect(check).not.toHaveBeenCalled();
    expect(await decide()).toEqual(ALLOWED);
  });

  it.each([{ allowed: "false" }, { allowed: 1 }, {}, null])("does not take the answer %j for a yes", async (answer) => {
    const ipPolicies = { check: async () => answer as never };
    expect(await instance({ ipPolicies }).decide()).toEqual(denied("policy_unavailable"));
  });

  it("keeps the policy check it was created with", async () => {
    const { decide, ipPolicies } = instance();
    await ipPolicies.set(KEY_POLICY, { deny: [ADDRESS] });
    ipPolicies.check = async () => ({ allowed: true });
    expect(await decide()).toEqual(denied("ip_denied", { scope: "key" }));
  });

  it("takes the address from the connection, and from the header only behind a trusted proxy", async () => {
    await policies.set(KEY_POLICY, { allow: [PROTECTED] });
    const headers = { "x-forwarded-for": PROTECTED };
    const { decide } = instance();
    expect(await decide({ headers })).toEqual(denied("ip_denied", { scope: "key" }));
    expect(await decide({ headers, peerAddress: "10.0.0.1" })).toEqual(ALLOWED);
  });
});

describe("inputs of a call", () => {
  it("takes only the request, the permission and the API", async () => {
    expectTypeOf<keyof KeyPolicyAction>().toEqualTypeOf<"permission" | "apiId">();
    expectTypeOf<Parameters<ReturnType<typeof instance>["evaluate"]>>().toEqualTypeOf<[TestRequest, KeyPolicyAction]>();
    keys["test-key"] = { code: "allowed", key, scopes: ["billing:read"] };
    // A caller without type checks gets nowhere with values of its own.
    const own = { keyId: "key_other", key: { keyId: "key_other" }, scopes: ["*"], owner: "other", client: { ok: true }, code: "allowed" };
    expect(await instance().decide(own as object, { ...ACTION, ...own })).toEqual(denied("permission_denied"));
    keys["test-key"] = { code: "allowed", key, scopes: ["orders:read"] };
    await policies.set(KEY_POLICY, { deny: [ADDRESS] });
    expect(await instance().decide(own as object, { ...ACTION, ...own })).toEqual(denied("ip_denied", { scope: "key" }));
  });

  it("rejects an API ID or permission of the wrong form before the key is verified", async () => {
    const verify = vi.fn();
    const { decide } = instance({ verify });
    for (const action of [{ ...ACTION, apiId: "" }, { ...ACTION, apiId: undefined }, { ...ACTION, permission: ["orders:read"] }]) {
      await expect(decide({}, action as KeyPolicyAction)).rejects.toThrow(SecFnValidationError);
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it.each(["verify", "hasScopes", "clientAddress", "connection", "ipPolicies"] as const)("cannot be created without %s", (source) => {
    expect(() => instance({ [source]: undefined })).toThrow(SecFnConfigError);
  });

  it.each([undefined, "", "*"])("cannot be created for the installation %j", (installation) => {
    expect(() => instance({ installation: installation as string })).toThrow(SecFnValidationError);
  });
});

describe("a source that fails", () => {
  const fail = () => {
    throw new Error(`refused ${PROTECTED} for test-key`);
  };

  it.each<[string, Partial<KeyPolicyEvaluatorConfig<TestRequest>>, object]>([
    ["verification that rejects", { verify: async () => fail() }, denied("verification_unavailable", { keyId: undefined })],
    ["verification that throws at once", { verify: fail }, denied("verification_unavailable", { keyId: undefined })],
    ["scope check", { hasScopes: fail }, denied("permission_unavailable")],
    ["address resolver", { clientAddress: fail }, denied("client_address_unknown")],
    ["connection reader", { connection: fail }, denied("client_address_unknown")],
    ["policy check", { ipPolicies: { check: fail } }, denied("policy_unavailable")],
  ])("denies on the %s, without its error", async (_name, overrides, expected) => {
    const decision = await instance(overrides).decide();
    expect(decision).toEqual(expected);
    expect(JSON.stringify(decision)).not.toMatch(/refused|198\.51|test-key/);
  });

  it("denies when the store fails or answers with something unreadable", async () => {
    const { decide } = instance();
    const read = vi.spyOn(store, "get").mockRejectedValue(new Error(`offline: ${PROTECTED}`));
    expect(await decide()).toEqual(denied("policy_unavailable"));
    read.mockResolvedValue(JSON.stringify({ ...KEY_POLICY, deny: [`${PROTECTED}/99`] }));
    expect(await decide()).toEqual(denied("policy_unavailable"));
  });
});

describe("what a denial shows", () => {
  const denials = (Object.keys(KEY_POLICY_DENIAL_STAGES) as KeyPolicyDenialCategory[]).map(
    (category) => denied(category, category === "ip_denied" ? { scope: "api" } : {}) as KeyPolicyDenial,
  );

  it("is the same object for every category unless the host authorizes the reader", () => {
    const view = describeKeyPolicyDenial(denials[0]!);
    expect(view).toEqual({ allowed: false, code: "denied" });
    expect(Object.isFrozen(view)).toBe(true);
    for (const denial of denials) {
      expect(describeKeyPolicyDenial(denial)).toBe(view);
      for (const mayReadPolicy of [false, undefined, 1, "true", Promise.resolve(false)]) {
        expect(describeKeyPolicyDenial(denial, { mayReadPolicy: mayReadPolicy as boolean })).toBe(view);
      }
    }
  });

  it("adds the category and scope for an authorized reader, never an entry or address", async () => {
    await policies.set(API_POLICY, { deny: [ADDRESS, PROTECTED] });
    const decision = (await instance().decide()) as KeyPolicyDenial;
    expect(describeKeyPolicyDenial(decision, { mayReadPolicy: true })).toEqual({
      allowed: false, code: "denied", category: "ip_denied", scope: "api",
    });
    expect(JSON.stringify(decision)).not.toMatch(/203\.0|198\.51/);
    expect(describeKeyPolicyDenial(denied("revoked_key") as KeyPolicyDenial, { mayReadPolicy: true })).toEqual({
      allowed: false, code: "denied", category: "revoked_key",
    });
  });
});

describe("several instances", () => {
  it("honor a policy or scope change right after the write, without the role cache", async () => {
    const roles = vi.spyOn(AccessService.prototype, "check");
    const [one, two] = [instance(), instance()];
    const both = async (): Promise<KeyPolicyDecision[]> => [await one.decide(), await two.decide()];
    expect(await both()).toEqual([ALLOWED, ALLOWED]);

    await one.ipPolicies.set(KEY_POLICY, { deny: [ADDRESS] });
    expect(await two.decide()).toEqual(denied("ip_denied", { scope: "key" }));
    await two.ipPolicies.set(KEY_POLICY, { allow: [ADDRESS] });
    expect(await one.decide()).toEqual(ALLOWED);
    await two.ipPolicies.set(API_POLICY, { allow: [PROTECTED] });
    expect(await one.decide()).toEqual(denied("ip_denied", { scope: "api" }));
    await one.ipPolicies.delete(API_POLICY);
    expect(await two.decide()).toEqual(ALLOWED);

    keys["test-key"] = { code: "allowed", key, scopes: ["orders:write"] };
    expect(await both()).toEqual([denied("permission_denied"), denied("permission_denied")]);
    keys["test-key"] = { code: "revoked", key };
    expect(await both()).toEqual([denied("revoked_key"), denied("revoked_key")]);
    expect(roles).not.toHaveBeenCalled();
    roles.mockRestore();
  });
});
