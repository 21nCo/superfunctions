import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import { CaddyProxyController, renderCaddyfile, type ProxyRoute } from "../src/index.js";

const holder = path.join(tmpdir(), "devfn-exact-name-holder");
const route = (instanceId: string, hostname: string, extra: Partial<ProxyRoute> = {}): ProxyRoute => ({ id: `${instanceId}:app`, instanceId, hostname,
  targetHost: "127.0.0.1", targetPort: 4101, tls: "off", updatedAt: "2026-01-01T00:00:00.000Z", ...extra });

it("names the holding lifecycle when two instances claim one hostname", () => {
  expect(() => renderCaddyfile([route("first", "rhombus.localhost", { holder, holderRuntime: "review" }), route("second", "rhombus.localhost")]))
    .toThrow(`Proxy hostname rhombus.localhost is already owned by another instance. One of them is the lifecycle in ${holder}.`);
  expect(() => renderCaddyfile([route("first", "rhombus.localhost"), route("second", "rhombus.localhost")])).toThrow(/already owned by another instance\.$/);
  expect(renderCaddyfile([route("first", "rhombus.localhost", { holder })])).toContain("rhombus.localhost");
});

it("finds other instances' routes for a hostname in committed and pending state", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-exact-name-proxy-"));
  try {
    const controller = new CaddyProxyController(stateDir);
    expect(await controller.hostnameHolders(["rhombus.localhost"], "mine")).toEqual([]);
    const held = route("first", "rhombus.localhost", { holder });
    await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [held, route("mine", "app-mine.localhost", { id: "mine:app" })] }));
    await writeFile(path.join(stateDir, "proxy-routes.pending.json"), JSON.stringify({ version: 1, routes: [held, route("third", "other.localhost")] }));
    expect(await controller.hostnameHolders(["Rhombus.localhost", "app-mine.localhost"], "mine")).toEqual([held]);
    expect(await controller.hostnameHolders(["rhombus.localhost"], "first")).toEqual([]);
    expect((await controller.hostnameHolders(["rhombus.localhost", "other.localhost"], "mine")).map((item) => item.instanceId).sort()).toEqual(["first", "third"]);
    // A holder must be an absolute path, and a runtime needs a holder.
    await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [route("first", "rhombus.localhost", { holder: "relative" })] }));
    await expect(controller.hostnameHolders(["rhombus.localhost"], "mine")).rejects.toMatchObject({ code: "DEVFN_PROXY_CONFIG_INVALID" });
    await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [route("first", "rhombus.localhost", { holderRuntime: "review" })] }));
    await expect(controller.hostnameHolders(["rhombus.localhost"], "mine")).rejects.toMatchObject({ code: "DEVFN_PROXY_CONFIG_INVALID" });
  } finally { await rm(stateDir, { recursive: true, force: true }); }
});
