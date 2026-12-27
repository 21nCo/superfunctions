import { describe, expect, it } from "vitest";

import { validateDevFnConfig } from "../src/index.js";

const local = { node: "backend", port: "http" };
const remote = { url: "https://backend.example.test" };

function service(target: Record<string, unknown>) {
  return { kind: "service", targets: { primary: target }, defaultTarget: "primary" };
}

function config(resources: Record<string, unknown>) {
  return validateDevFnConfig({
    version: 1,
    project: { id: "fixture" },
    ports: { http: {}, admin: {} },
    processes: { backend: { adapter: "command", command: ["backend"], ports: ["http", "admin"] } },
    profiles: { default: { processes: ["backend"] } },
    resources,
  });
}

describe("resource target ownership", () => {
  it.each(["project", "machine"])("accepts %s scope and keep retention on a local target", (scope) => {
    const target = { ...local, scope, retention: "keep" };
    expect(config({ api: service(target) }).resources?.api.targets?.primary).toEqual(target);
  });

  it("preserves omitted fields and accepts an explicit runtime scope", () => {
    expect(config({ api: service(local) }).resources?.api.targets?.primary).toEqual(local);
    const explicit = { ...local, scope: "runtime" };
    expect(config({ api: service(explicit) }).resources?.api.targets?.primary).toEqual(explicit);
  });

  it.each([
    ["unknown local scope", service({ ...local, scope: "external" }), "targets.primary.scope"],
    ["unknown retention", service({ ...local, scope: "machine", retention: "forever" }), "targets.primary.retention"],
    ["implicit runtime retention", service({ ...local, retention: "keep" }), "targets.primary.retention"],
    ["explicit runtime retention", service({ ...local, scope: "runtime", retention: "keep" }), "targets.primary.retention"],
    ["remote project scope", service({ ...remote, scope: "project" }), "targets.primary.scope"],
    ["remote machine scope", service({ ...remote, scope: "machine" }), "targets.primary.scope"],
    ["remote retention", service({ ...remote, retention: "keep" }), "targets.primary.retention"],
    ["browser scope", { kind: "browser", scope: "project" }, "scope"],
    ["browser target", { kind: "browser", targets: { primary: { ...local, scope: "machine" } } }, "targets"],
  ])("rejects %s with the manifest field path", (_label, resource, field) => {
    expect(() => config({ api: resource })).toThrow(expect.objectContaining({
      code: "DEVFN_CONFIG_INVALID", path: `resources.api.${field}`,
    }));
  });

  it.each([[undefined, "project"], ["project", "machine"]])("rejects conflicting scopes %s and %s on one provider node", (first, second) => {
    const resources = { api: service({ ...local, scope: first }), admin: service({ ...local, port: "admin", scope: second }) };
    expect(() => config(resources)).toThrow(expect.objectContaining({
      path: "resources.admin.targets.primary.scope",
      message: expect.stringContaining("resources.api.targets.primary.scope"),
    }));
  });

  it("accepts multiple local targets with the same scope on one provider", () => {
    const resources = { api: service({ ...local, scope: "project" }), admin: service({ ...local, port: "admin", scope: "project" }) };
    expect(config(resources).resources).toEqual(resources);
  });
});
