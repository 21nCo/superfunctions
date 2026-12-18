import { expect, it } from "vitest";
import { validateDevFnConfig, validateDevFnPolicy } from "../src/index.js";

function config(route: Record<string, unknown>) {
  return { version: 1, project: { id: "fixture" }, ports: { app: {} }, profiles: { default: { proxy: true } }, hostnames: { app: { target: "app", ...route } } };
}

it("keeps arbitrary domains out of manifest hostnames and restricts domain references to registry names", () => {
  expect(() => validateDevFnConfig(config({ hostname: "app.example.test" }))).toThrow(/localhost/);
  expect(() => validateDevFnConfig(config({ domain: "example.test.evil.test", hostname: "app.localhost" }))).toThrow(/both/);
  expect(() => validateDevFnConfig(config({ domain: "example.test", tls: "internal" }))).toThrow(/controlled/);
  expect(() => validateDevFnConfig(config({ domain: "example.test", tls: "off" }))).toThrow(/controlled/);
  expect(() => validateDevFnConfig(config({ domain: "example.test", host: "app", path: "/api", match: "prefix", stripPrefix: true }))).not.toThrow();
  const registered = validateDevFnConfig(config({ domain: "example.test" }));
  expect(registered.hostnames?.app.tls).toBeUndefined();
  expect(() => validateDevFnConfig(registered)).not.toThrow();
  expect(() => validateDevFnConfig(config({ domain: "example.test", host: "app.example" }))).toThrow(/one DNS label/);
  expect(() => validateDevFnConfig(config({ domain: "example.localhost" }))).toThrow(/concrete registered domain/);
  // A domain name longer than DNS allows fails like any other invalid name.
  const oversized = `${Array.from({ length: 4 }, () => "a".repeat(63)).join(".")}.test`;
  expect(() => validateDevFnConfig(config({ domain: oversized }))).toThrow(/concrete registered domain/);
});

it("accepts an exact registered hostname only for a domain route without a host label", () => {
  const exact = validateDevFnConfig(config({ domain: "local.example.test", exact: true }));
  expect(exact.hostnames?.app).toMatchObject({ domain: "local.example.test", exact: true });
  expect(() => validateDevFnConfig(exact)).not.toThrow();
  expect(() => validateDevFnConfig(config({ exact: true }))).toThrow(/requires a registered domain/);
  expect(() => validateDevFnConfig(config({ hostname: "app.localhost", exact: true }))).toThrow(/requires a registered domain/);
  expect(() => validateDevFnConfig(config({ domain: "local.example.test", host: "app", exact: true }))).toThrow(/excludes host/);
  expect(() => validateDevFnConfig(config({ domain: "*.example.test", exact: true }))).toThrow(/concrete registered domain/);
  expect(() => validateDevFnConfig(config({ domain: "Local.Example.test", exact: true }))).toThrow(/concrete registered domain/);
  expect(() => validateDevFnConfig(config({ domain: "local.example.test", exact: "yes" }))).toThrow(/exact/);
  // Other worktrees fall back to the route key as the alias label, so it must be DNS-safe.
  const keyed = (key: string) => ({ ...config({}), hostnames: { [key]: { target: "app", domain: "local.example.test", exact: true } } });
  expect(() => validateDevFnConfig(keyed("my_app"))).toThrow(/host label/);
  expect(() => validateDevFnConfig(keyed("a".repeat(41)))).toThrow(/host label/);
  expect(() => validateDevFnConfig(keyed("my-app"))).not.toThrow();
});

it("rejects ambiguous URL paths and deceptive localhost policy suffixes", () => {
  expect(() => validateDevFnConfig(config({ path: "/api%2fadmin" }))).toThrow(/unambiguous/);
  expect(() => validateDevFnConfig(config({ path: "/api", match: "exact", stripPrefix: true }))).toThrow(/prefix/);
  expect(() => validateDevFnPolicy({ version: 1, hostnameSuffix: ".localhost.evil.test" })).toThrow(/localhost/);
  expect(validateDevFnPolicy({ version: 1, hostnameSuffix: ".Corp.localhost" }).hostnameSuffix).toBe(".Corp.localhost");
  expect(validateDevFnPolicy({ version: 1, hostnameSuffix: ".LOCALHOST" }).hostnameSuffix).toBe(".LOCALHOST");
  expect(() => validateDevFnPolicy({ version: 1, hostnameSuffix: ".Corp.localhost.evil.test" })).toThrow(/localhost/);
  // The longest suffix still fits the shortest generated hostname.
  const suffix = (length: number) => `.${"a".repeat(length - 11)}.localhost`;
  expect(validateDevFnPolicy({ version: 1, hostnameSuffix: suffix(60) }).hostnameSuffix).toHaveLength(60);
  const longest = `.${Array.from({ length: 3 }, () => "a".repeat(63)).join(".")}.${"b".repeat(26)}.localhost`;
  expect(longest).toHaveLength(229);
  expect(validateDevFnPolicy({ version: 1, hostnameSuffix: longest }).hostnameSuffix).toBe(longest);
  expect(() => validateDevFnPolicy({ version: 1, hostnameSuffix: `.${Array.from({ length: 3 }, () => "a".repeat(63)).join(".")}.${"b".repeat(27)}.localhost` })).toThrow(/hostnameSuffix/);
});

it("validates inferred registered-domain labels while loading the manifest", () => {
  const withKey = (key: string, host?: string) => ({ version: 1, project: { id: "fixture" }, ports: { app: {} },
    profiles: { default: { proxy: true } }, hostnames: { [key]: { target: "app", domain: "dev.example.test", ...(host ? { host } : {}) } } });
  expect(() => validateDevFnConfig(withKey("a".repeat(40)))).not.toThrow();
  expect(() => validateDevFnConfig(withKey("a".repeat(41)))).toThrow(/host label/);
  expect(() => validateDevFnConfig(withKey("api_v2"))).toThrow(expect.objectContaining({ path: "hostnames.api_v2" }));
  expect(() => validateDevFnConfig(withKey("api_v2", "api"))).not.toThrow();
});

it("validates route health checks: a path below the route, a non-redirect status and a finite wait within the startup deadline", () => {
  const health = (value: unknown, route: Record<string, unknown> = {}) => validateDevFnConfig(config({ health: value, ...route }));
  expect(health({}).hostnames?.app.health).toEqual({});
  expect(health({ path: "/ready", expectedStatus: 204, timeoutMs: 120_000 }, { path: "/api" }).hostnames?.app.health).toEqual({ path: "/ready", expectedStatus: 204, timeoutMs: 120_000 });
  expect(validateDevFnConfig(config({})).hostnames?.app.health).toBeUndefined();
  for (const path of ["ready", "/a/../b", "/a/./b", "//host", "/a%2fb", "http://other.test/"]) expect(() => health({ path })).toThrow(/path below the route/);
  expect(() => health({ path: "/ready" }, { path: "/api", match: "exact" })).toThrow(/exact route/);
  expect(health({ path: "/" }, { path: "/api", match: "exact" }).hostnames?.app.health).toEqual({ path: "/" });
  for (const expectedStatus of [99, 103, 600, 302, 1.5, "200"]) expect(() => health({ expectedStatus })).toThrow();
  for (const timeoutMs of [0, -1, 120_001, Infinity, "5"]) expect(() => health({ timeoutMs })).toThrow();
  expect(() => health({ url: "http://127.0.0.1:1/" })).toThrow(/not a route health field/);
  expect(() => health("/ready")).toThrow();
});

it("accepts an exact .localhost name only for a plain local route", () => {
  expect(validateDevFnConfig(config({ name: "rhombus" })).hostnames?.app).toMatchObject({ name: "rhombus" });
  expect(validateDevFnConfig(config({ name: "rhombus.localhost" })).hostnames?.app).toMatchObject({ name: "rhombus" });
  expect(validateDevFnConfig(config({ name: "api.rhombus" })).hostnames?.app).toMatchObject({ name: "api.rhombus" });
  const named = validateDevFnConfig(config({ name: "rhombus", path: "/api" }));
  expect(() => validateDevFnConfig(named)).not.toThrow();
  for (const name of ["Rhombus", "rhombus_app", "-rhombus", "rhombus-", "rhombus..app", ".localhost", "a".repeat(64)]) {
    expect(() => validateDevFnConfig(config({ name }))).toThrow(/lowercase DNS labels/);
  }
  for (const name of [1, ""]) expect(() => validateDevFnConfig(config({ name }))).toThrow(/name must be a non-empty string/);
  for (const other of [{ hostname: "app.localhost" }, { domain: "example.test" }, { domain: "example.test", exact: true }]) {
    expect(() => validateDevFnConfig(config({ name: "rhombus", ...other }))).toThrow(/excludes hostname, domain, host and exact/);
  }
});
