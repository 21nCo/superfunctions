import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { caddyPinFor, caddyRoot, findCaddy, provisionCaddy, provisionedCaddyPath, recordMayBind } from "../src/bundled/provision.js";
import { CaddyProxyController } from "../src/index.js";
import { tempDir } from "./attach-fixture.js";
import { createHome, createReleaseServer, installSystemCaddy, RELEASE_PATH } from "./bundled-fixture.js";

describe("the pinned Caddy download", () => {
  it("installs the archive's Caddy when both digests match, and reuses it", async () => {
    const { env } = await createHome();
    const { releaseUrl, pin, binary, requests } = await createReleaseServer();
    const file = await provisionCaddy({ env, releaseUrl, pin });
    expect(file).toBe(provisionedCaddyPath(env));
    expect(await readFile(file)).toEqual(binary);
    expect((await stat(file)).mode & 0o777).toBe(0o755);
    expect((await readdir(path.dirname(file))).sort()).toEqual(["caddy", "caddy.sha256"]);
    expect(await provisionCaddy({ env, releaseUrl, pin })).toBe(file);
    expect(requests).toEqual([RELEASE_PATH]);
    await writeFile(file, "changed");
    expect(await findCaddy(env, "darwin", pin)).toBeUndefined();
    await provisionCaddy({ env, releaseUrl, pin });
    expect(await readFile(file)).toEqual(binary);
  });

  it.each([
    ["an archive that does not match", "DEVFN_CADDY_CHECKSUM_MISMATCH", (server: Awaited<ReturnType<typeof createReleaseServer>>) => { server.respond(200, Buffer.from("tampered")); return server; }],
    ["a binary that does not match", "DEVFN_CADDY_CHECKSUM_MISMATCH", (server: Awaited<ReturnType<typeof createReleaseServer>>) => ({ ...server, pin: { ...server.pin, binarySha256: "0".repeat(64) } })],
    ["a missing release", "DEVFN_CADDY_DOWNLOAD_FAILED", (server: Awaited<ReturnType<typeof createReleaseServer>>) => { server.respond(404); return server; }],
    ["no network", "DEVFN_CADDY_DOWNLOAD_FAILED", (server: Awaited<ReturnType<typeof createReleaseServer>>) => ({ ...server, releaseUrl: "http://127.0.0.1:1" })],
  ])("leaves no binary after %s", async (_case, code, change) => {
    const { env, home } = await createHome();
    const { releaseUrl, pin } = change(await createReleaseServer());
    await expect(provisionCaddy({ env, releaseUrl, pin })).rejects.toMatchObject({ code });
    expect(await readdir(home)).toEqual([]);
    expect(await findCaddy(env)).toBeUndefined();
  });

  it("is searched after PATH, except on Linux once setup let it bind port 443", async () => {
    const { env, home } = await createHome();
    const { releaseUrl, pin } = await createReleaseServer();
    const own = await provisionCaddy({ env, releaseUrl, pin });
    expect(await findCaddy(env, "darwin", pin)).toBe(own);
    const system = await installSystemCaddy(home);
    expect(await findCaddy(env, "darwin", pin)).toBe(system);
    expect(await findCaddy(env, "linux", pin)).toBe(system);
    await recordMayBind(own);
    expect(await findCaddy(env, "linux", pin)).toBe(own);
    expect(await findCaddy(env, "darwin", pin)).toBe(system);
  });

  it("is shared by DevFn versions that pin different releases, and found through the proxy's own environment", async () => {
    const { env } = await createHome();
    const directory = path.join(caddyRoot(env), "2.10.0");
    const other = path.join(directory, "caddy");
    const binary = "#!/bin/sh\nexit 0\n";
    await mkdir(directory, { recursive: true });
    await writeFile(other, binary, { mode: 0o755 });
    expect(await findCaddy(env)).toBeUndefined();
    await writeFile(`${other}.sha256`, `${createHash("sha256").update(binary).digest("hex")}\n`);
    expect(await findCaddy(env)).toBe(other);
    const proxy = new CaddyProxyController(tempDir("devfn-bundled-state-"), undefined, undefined, undefined, undefined, { env });
    expect(await proxy.available()).toBe(true);
    await rm(`${other}.sha256`);
    expect(await proxy.available()).toBe(false);
  });

  it("has digests for the platforms DevFn supports only", async () => {
    for (const platform of ["darwin", "linux"] as const) for (const arch of ["arm64", "x64"]) {
      expect(caddyPinFor(platform, arch)).toMatchObject({ archiveSha256: expect.stringMatching(/^[0-9a-f]{64}$/), binarySha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    }
    expect(caddyPinFor("win32", "x64")).toBeUndefined();
    await expect(provisionCaddy({ platform: "win32" })).rejects.toMatchObject({ code: "DEVFN_CADDY_PLATFORM_UNSUPPORTED" });
  });
});
