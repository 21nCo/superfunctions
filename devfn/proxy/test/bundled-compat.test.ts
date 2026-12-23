import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { attach, listAttachedNames, reclaimDeadAttaches } from "../src/attach.js";
import { CaddyProxyController } from "../src/index.js";
import { cleanups, createProxyFixture, requestThroughProxy, startUpstreamServer } from "./attach-fixture.js";

const ready = { ready: true } as const;

describe("one shared proxy across DevFn versions", () => {
  it("lets two versions with one protocol share a Caddy, and stopping one keeps the other's route", async () => {
    const fixture = await createProxyFixture();
    const names = ["demo", "other"] as const;
    const handles = await Promise.all(names.map(async (name, index) => {
      const upstream = await startUpstreamServer(`from-${name}`);
      const proxy = new CaddyProxyController(fixture.stateDir, undefined, undefined, undefined, undefined, { build: { version: `0.${index + 3}.0`, protocol: 1 } });
      const handle = await attach({ name, port: upstream.port, stateDir: fixture.stateDir, proxy });
      cleanups.push(() => handle.release());
      return handle;
    }));
    const get = async (name: string) => await requestThroughProxy({ port: fixture.ports.httpsPort, host: `${name}.localhost`, tls: true });
    expect(await Promise.all(names.map(get))).toMatchObject([{ status: 200, body: "from-demo:/" }, { status: 200, body: "from-other:/" }]);
    await handles[0]!.release();
    expect(await Promise.all(names.map(get))).toMatchObject([{ status: 404 }, { status: 200, body: "from-other:/" }]);
  });

  it("leaves a running proxy with an unsupported protocol, and its routes, as they are", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const handle = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    const ownerFile = path.join(fixture.stateDir, "proxy-owner.json");
    const owner = await readFile(ownerFile, "utf8");
    await writeFile(ownerFile, JSON.stringify({ ...JSON.parse(owner), protocol: 2, version: "9.0.0" }));
    const files = ["proxy-owner.json", "proxy-routes.json", "local-names.json", "registry.json"];
    const state = async () => await Promise.all(files.map(async (file) => await readFile(path.join(fixture.stateDir, file), "utf8")));
    const before = await state();

    const other = { name: "other", port: upstream.port, stateDir: fixture.stateDir };
    await expect(attach(other)).rejects.toMatchObject({ code: "DEVFN_PROXY_PROTOCOL_UNSUPPORTED" });
    expect(await attach({ ...other, plainNames: ready })).toMatchObject({
      fallback: true, url: `http://other.localhost:${upstream.port}`, reason: expect.stringMatching(/Another DevFn version \(9\.0\.0\).*protocol 2/),
    });
    const controller = new CaddyProxyController(fixture.stateDir);
    await expect(controller.removeInstance(handle.instanceId)).rejects.toMatchObject({ code: "DEVFN_PROXY_PROTOCOL_UNSUPPORTED" });
    await expect(controller.routes()).rejects.toMatchObject({ code: "DEVFN_PROXY_PROTOCOL_UNSUPPORTED" });
    expect(await reclaimDeadAttaches(fixture.stateDir)).toEqual([]);
    expect(await listAttachedNames(fixture.stateDir)).toMatchObject([{ name: "demo" }]);
    expect(await state()).toEqual(before);

    // A build that supports both joins it.
    const both = new CaddyProxyController(fixture.stateDir, undefined, undefined, undefined, undefined, { build: { protocol: 2, supports: [1, 2] } });
    expect(await both.routes()).toHaveLength(1);
    await writeFile(ownerFile, owner);
    await handle.release();
  });

  it("uses the ports of the running proxy when this shell names none, and falls back when it names others", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const { DEVFN_PROXY_ADMIN_PORT: _admin, DEVFN_PROXY_HTTP_PORT: _http, DEVFN_PROXY_HTTPS_PORT: _https, ...env } = process.env;
    const options = { name: "demo", port: upstream.port, stateDir: fixture.stateDir, plainNames: ready };
    const handle = await attach({ ...options, env });
    cleanups.push(() => handle.release());
    expect(handle).toMatchObject({ url: `https://demo.localhost:${fixture.ports.httpsPort}`, reason: expect.stringContaining("npx @devfn/cli setup") });
    await handle.release();
    const partly = await attach({ ...options, env: { ...env, DEVFN_PROXY_HTTPS_PORT: String(fixture.ports.httpsPort) } });
    expect(partly.fallback).toBeUndefined();
    await partly.release();
    expect(await attach({ ...options, env: { ...env, DEVFN_PROXY_HTTPS_PORT: "19443" } })).toMatchObject({ fallback: true, reason: expect.stringContaining("19443") });
  });
});
