import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { caddyPinFor, findCaddy, provisionCaddy, provisionedCaddyPath } from "../src/bundled/provision.js";
import { createHome, createReleaseServer, installSystemCaddy, RELEASE_PATH } from "./bundled-fixture.js";

describe("the pinned Caddy download", () => {
  it("installs the archive's Caddy when both digests match, and reuses it", async () => {
    const { env } = await createHome();
    const { releaseUrl, pin, binary, requests } = await createReleaseServer();
    const file = await provisionCaddy({ env, releaseUrl, pin });
    expect(file).toBe(provisionedCaddyPath(env));
    expect(await readFile(file)).toEqual(binary);
    expect((await stat(file)).mode & 0o777).toBe(0o755);
    expect(await readdir(path.dirname(file))).toEqual(["caddy"]);
    expect(await provisionCaddy({ env, releaseUrl, pin })).toBe(file);
    expect(requests).toEqual([RELEASE_PATH]);
    await writeFile(file, "changed");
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

  it("is searched after PATH, except on Linux, where only this copy may bind port 443", async () => {
    const { env, home } = await createHome();
    const { releaseUrl, pin } = await createReleaseServer();
    const own = await provisionCaddy({ env, releaseUrl, pin });
    expect(await findCaddy(env, "darwin")).toBe(own);
    const system = await installSystemCaddy(home);
    expect(await findCaddy(env, "darwin")).toBe(system);
    expect(await findCaddy(env, "linux")).toBe(own);
  });

  it("has digests for the platforms DevFn supports only", async () => {
    for (const platform of ["darwin", "linux"] as const) for (const arch of ["arm64", "x64"]) {
      expect(caddyPinFor(platform, arch)).toMatchObject({ archiveSha256: expect.stringMatching(/^[0-9a-f]{64}$/), binarySha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    }
    expect(caddyPinFor("win32", "x64")).toBeUndefined();
    await expect(provisionCaddy({ platform: "win32" })).rejects.toMatchObject({ code: "DEVFN_CADDY_PLATFORM_UNSUPPORTED" });
  });
});
