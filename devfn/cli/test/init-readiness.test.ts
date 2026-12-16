import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
afterAll(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

// Dev server stubs with their frameworks' defaults. `vite` honors --host and --port, ignores PORT and, as Vite does on many machines,
// listens on the IPv6 loopback address without --host. `next` needs PORT and listens on every interface without --hostname.
const SERVERS = {
  vite: `#!/usr/bin/env node
import http from "node:http";
const option = (name) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
http.createServer((_request, response) => { response.writeHead(200); response.end("ok"); }).listen(Number(option("--port") ?? 5173), option("--host") ?? "::1");
`,
  next: `#!/usr/bin/env node
import http from "node:http";
if (!process.env.PORT) throw new Error("PORT is required");
const index = process.argv.indexOf("--hostname");
http.createServer((_request, response) => { response.writeHead(200); response.end("ok"); }).listen(Number(process.env.PORT), index > 0 ? process.argv[index + 1] : "0.0.0.0");
`,
};

async function fixture(script: string, bin: string, body: string): Promise<{ cwd: string; stateDir: string }> {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "devfn-init-ready-")));
  roots.push(parent);
  const cwd = path.join(parent, "app");
  await mkdir(path.join(cwd, "node_modules", ".bin"), { recursive: true });
  await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "init-ready", scripts: { dev: script } }));
  await writeFile(path.join(cwd, "node_modules", ".bin", bin), body);
  await chmod(path.join(cwd, "node_modules", ".bin", bin), 0o755);
  await execFileAsync("git", ["init", cwd]);
  return { cwd, stateDir: path.join(parent, "state") };
}

async function run(cwd: string, stateDir: string, ...args: string[]) {
  let output = "";
  const code = await runCli([...args, "--trust", "--json", "--state-dir", stateDir], { cwd, stdout: (text) => { output += text; }, stderr: () => undefined });
  return { code, value: JSON.parse(output) as Record<string, any> };
}

describe("devfn init manifests run a real dev server", () => {
  // Ready proves the leased port and the loopback host reached the server: each stub's default differs from both.
  for (const [name, script] of [["vite", "vite"], ["vite", "vite --host 0.0.0.0"], ["next", "next dev"]] as const) {
    it(`reaches ready on the leased port and publishes its URL for ${script}`, async () => {
      const { cwd, stateDir } = await fixture(script, name, SERVERS[name]);
      expect((await run(cwd, stateDir, "init", "--yes")).code).toBe(0);
      try {
        const up = await run(cwd, stateDir, "up");
        expect(up.code, JSON.stringify(up.value)).toBe(0);
        expect(up.value.state).toBe("ready");
        const leased = up.value.allocations[0].port as number;
        if (name === "vite") expect(leased).not.toBe(5173);
        const url = await run(cwd, stateDir, "url", "app");
        expect(url.value.url).toBe(`http://127.0.0.1:${leased}`);
        expect(await (await fetch(url.value.url)).text()).toBe("ok");
      } finally { await run(cwd, stateDir, "down"); }
    }, 60_000);
  }

  it("does not report ready for a server that never answers HTTP", async () => {
    const { cwd, stateDir } = await fixture("vite", "vite", `#!/usr/bin/env node\nsetInterval(() => undefined, 1000);\n`);
    expect((await run(cwd, stateDir, "init", "--yes")).code).toBe(0);
    const manifest = path.join(cwd, "devfn.config.ts");
    await writeFile(manifest, (await readFile(manifest, "utf8")).replace("60000", "1500"));
    try {
      const up = await run(cwd, stateDir, "up");
      expect(up.code).not.toBe(0);
      expect(JSON.stringify(up.value.error)).toContain("Readiness check timed out after 1500 ms");
    } finally { await run(cwd, stateDir, "down"); }
  }, 60_000);
});
