import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { processBirthSignature } from "@devfn/processes";
import { attach, ensurePlainNames, planPlainNames, setUpPlainNames, type SetupSystem } from "../src/attach.js";
import { findCaddy, provisionedCaddyPath } from "../src/bundled/provision.js";
import { createProxyFixture, generateSelfSignedCert, startUpstreamServer, tempDir } from "./attach-fixture.js";
import { createHome, createReleaseServer, installSystemCaddy } from "./bundled-fixture.js";

const FORWARD_RULE = "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 8445\n";

/** A machine whose sudo, keychain and certificate tools only record what they were asked to do. */
async function createMachine(platform: "darwin" | "linux" | "win32", { answers = [true] as Array<boolean | undefined>, tools = ["getcap", "setcap", "certutil", "update-ca-certificates"], caddy = true } = {}) {
  const { home, env } = await createHome();
  const release = await createReleaseServer();
  const authority = (await generateSelfSignedCert("authority.localhost", tempDir("devfn-bundled-ca-"), true)).cert;
  const caDirectory = platform === "darwin" ? path.join(home, "Library", "Application Support", "Caddy") : path.join(home, ".local", "share", "caddy");
  const store = path.join(home, "ca-store");
  await mkdir(store);
  if (caddy) await installSystemCaddy(home);
  const ran: string[][] = [];
  const questions: string[] = [];
  const warnings: string[] = [];
  const nss = new Map<string, string>();
  const machine = { keychain: false, capability: false, capabilityFlags: "ep", sudoStatus: 0 as number | null, forwardWorks: true, beforeSudo: undefined as (() => void) | undefined };
  const system: Partial<SetupSystem> = {
    platform, arch: "arm64", uid: 501, tty: true, releaseUrl: release.releaseUrl, pin: release.pin,
    trustStores: [{ directory: store, update: ["update-ca-certificates"] }],
    unprivilegedPortStart: () => 1024,
    answersOn443: async () => machine.forwardWorks,
    warn: (message) => { warnings.push(message); },
    find: async (command) => tools.includes(command) ? `/test/${command}` : undefined,
    ask: async (question) => { questions.push(question); return answers.shift(); },
    async capture(argv) {
      const [command, action] = argv;
      const option = (name: string) => argv[argv.indexOf(name) + 1]!;
      if (action === "validate") {
        await mkdir(path.join(caDirectory, "pki", "authorities", "local"), { recursive: true });
        await writeFile(path.join(caDirectory, "pki", "authorities", "local", "root.crt"), authority);
      } else if (action === "verify-cert") return { status: machine.keychain ? 0 : 1, stdout: "" };
      else if (command!.endsWith("getcap")) return { status: 0, stdout: machine.capability && argv[1] === provisionedCaddyPath(env) ? `${argv[1]} cap_net_bind_service=${machine.capabilityFlags}\n` : "" };
      else if (action === "-L") return nss.has(option("-d")) ? { status: 0, stdout: nss.get(option("-d"))! } : { status: 255, stdout: "" };
      else if (action === "-A" && !option("-d").includes("read-only")) nss.set(option("-d"), await readFile(option("-i"), "utf8"));
      return { status: 0, stdout: "" };
    },
    async run(argv) {
      ran.push([...argv]);
      if (argv[1] === "add-trusted-cert") { machine.keychain = true; return 0; }
      machine.beforeSudo?.();
      if (machine.sudoStatus !== 0) return machine.sudoStatus;
      const script = argv.at(-1)!;
      if (script.includes("pfctl")) machine.forwardWorks = true;
      if (script.includes("pfctl")) await writeFile(env.DEVFN_FORWARD_ANCHOR_FILE!, FORWARD_RULE);
      if (script.includes("setcap ")) machine.capability = true;
      const pem = /DEVFN_CA_EOF'\n([\s\S]*?)DEVFN_CA_EOF/.exec(script)?.[1];
      if (pem) await writeFile(path.join(store, "devfn-local-ca-501.crt"), pem);
      return 0;
    },
  };
  const options = { env, stateDir: path.join(home, "state"), system };
  return {
    home, env, release, machine, ran, questions, warnings, nss, store, authority, options,
    ensure: async (interactive = true, extra: { signal?: AbortSignal } = {}) => await ensurePlainNames({ app: "demo", interactive, ...options, ...extra }),
    record: async () => JSON.parse(await readFile(path.join(home, ".local", "share", "devfn", "setup.json"), "utf8")) as Record<string, unknown>,
  };
}

const scriptOf = (argv: string[]) => {
  expect(argv.slice(0, 4)).toEqual(["/usr/bin/sudo", "--", "/bin/sh", "-c"]);
  expect(argv).toHaveLength(5);
  expect(spawnSync("/bin/sh", ["-n"], { input: argv[4], encoding: "utf8" })).toMatchObject({ status: 0, stderr: "" });
  return argv[4]!;
};

describe("first-run setup on macOS", () => {
  it("asks once, then runs exactly the port 443 forward and the certificate trust", async () => {
    const { ensure, questions, ran, release, record, home } = await createMachine("darwin");
    expect(await ensure()).toEqual({ ready: true });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatch(/https:\/\/demo\.localhost[\s\S]*1\. Forward port 443[\s\S]*2\. Trust the certificate authority[\s\S]*sudo/);
    expect(ran).toHaveLength(2);
    expect(scriptOf(ran[0]!)).toContain("pfctl");
    expect(scriptOf(ran[0]!)).not.toMatch(/security|setcap|certutil/);
    expect(ran[1]!.slice(0, 2)).toEqual(["/usr/bin/security", "add-trusted-cert"]);
    expect(ran[1]!.at(-1)).toBe(path.join(home, "Library", "Application Support", "Caddy", "pki", "authorities", "local", "root.crt"));
    expect(release.requests).toEqual([]);
    expect(await record()).toMatchObject({ answer: "accepted", state: "completed" });
    expect(await ensure()).toEqual({ ready: true });
    expect(questions).toHaveLength(1);
    expect(ran).toHaveLength(2);
  });

  it("downloads Caddy only after the user agrees", async () => {
    const { ensure, questions, release, env } = await createMachine("darwin", { caddy: false, answers: [undefined, true] });
    expect(await ensure()).toMatchObject({ ready: false, reason: expect.stringContaining("not answered") });
    expect(release.requests).toEqual([]);
    expect(await ensure()).toEqual({ ready: true });
    expect(questions[1]).toContain("1. Download Caddy");
    expect(await readFile(provisionedCaddyPath(env))).toEqual(release.binary);
  });

  it("offers the forward again when it is installed but does not reach the running proxy", async () => {
    const { ensure, machine, options, questions } = await createMachine("darwin", { answers: [true, true] });
    expect(await ensure()).toEqual({ ready: true });
    machine.forwardWorks = false;
    expect(await ensure()).toEqual({ ready: true }); // Nothing runs that could show it.
    await mkdir(options.stateDir);
    await writeFile(path.join(options.stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature: await processBirthSignature(process.pid) }));
    const serve = async (route: object) => await writeFile(path.join(options.stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [{ id: "a:web", instanceId: "a", targetHost: "127.0.0.1", targetPort: 7377, tls: "internal", updatedAt: new Date().toISOString(), ...route }] }));
    await serve({ hostname: "app.example.test", exposure: "public", publicDomain: "example.test" });
    expect(await ensure()).toEqual({ ready: true }); // A tunnel's origin is never served on 443.
    await serve({ hostname: "other.localhost" });
    expect(await ensure()).toEqual({ ready: false, reason: "Port 443 does not reach DevFn's proxy. To set the forward up again, run: npx @devfn/cli forward-443 install" });
    expect(await setUpPlainNames({ interactive: true, ...options })).toEqual({ ready: true });
    expect(questions[1]).toMatch(/1\. Forward port 443/);
    expect(questions[1]).not.toContain("2. ");
  });

  it("keeps a decline until devfn setup asks again", async () => {
    const { ensure, questions, ran, record, options } = await createMachine("darwin", { answers: [false, true] });
    const declined = { ready: false, reason: expect.stringContaining("npx @devfn/cli setup") };
    expect(await ensure()).toMatchObject(declined);
    expect(await ensure()).toMatchObject(declined);
    expect(questions).toHaveLength(1);
    expect(ran).toEqual([]);
    expect(await record()).toMatchObject({ answer: "declined" });
    expect(await setUpPlainNames({ interactive: true, ...options })).toEqual({ ready: true });
    expect(questions).toHaveLength(2);
  });

  it("records a failed step and does not ask at the next start", async () => {
    const { ensure, questions, machine, record } = await createMachine("darwin");
    machine.sudoStatus = 1;
    expect(await ensure()).toMatchObject({ ready: false, reason: expect.stringContaining("administrator step did not finish") });
    expect(await record()).toMatchObject({ answer: "accepted", state: "failed" });
    expect(await ensure()).toMatchObject({ ready: false, reason: expect.stringContaining("failed earlier") });
    expect(questions).toHaveLength(1);
  });

  it("asks again after an interrupted setup, for the missing steps only", async () => {
    const { ensure, questions, machine, ran, record } = await createMachine("darwin", { answers: [true, true] });
    const abort = new AbortController();
    machine.beforeSudo = () => abort.abort();
    expect(await ensure(true, { signal: abort.signal })).toMatchObject({ ready: false, reason: expect.stringContaining("cancelled") });
    expect(await record()).toMatchObject({ state: "started" });
    expect(await ensure()).toEqual({ ready: true });
    expect(questions[1]).not.toContain("Forward port 443");
    expect(ran.map((argv) => argv[0])).toEqual(["/usr/bin/sudo", "/usr/bin/security"]);
  });

  it("asks once when two apps start together", async () => {
    const { ensure, questions } = await createMachine("darwin", { answers: [true, true] });
    const results = await Promise.all([ensure(), ensure()]);
    expect(results).toContainEqual({ ready: true });
    expect(questions).toHaveLength(1);
  });

  it.each([
    ["the app did not opt in", false, {}],
    ["there is no terminal", true, { tty: false }],
  ])("never asks when %s, and records nothing", async (_case, interactive, change) => {
    const { ensure, options, questions, home } = await createMachine("darwin");
    Object.assign(options.system, change);
    expect(await ensure(interactive)).toMatchObject({ ready: false, reason: expect.stringContaining("not set up") });
    expect(questions).toEqual([]);
    expect((await readdir(home)).sort()).toEqual(["bin", "ca-store"]);
  });
});

describe("first-run setup on Linux", () => {
  it("gives only DevFn's own Caddy the capability and trusts the certificate, in one sudo", async () => {
    const { ensure, ran, env, release, store, authority, nss, home, questions } = await createMachine("linux");
    await mkdir(path.join(home, ".mozilla", "firefox", "test.default"), { recursive: true });
    await writeFile(path.join(home, ".mozilla", "firefox", "test.default", "cert9.db"), "");
    expect(await ensure()).toEqual({ ready: true });
    expect(questions[0]).toMatch(/1\. Download Caddy[\s\S]*2\. Let DevFn's own copy[\s\S]*3\. Trust/);
    expect(ran).toHaveLength(1);
    const script = scriptOf(ran[0]!);
    expect(script).toContain(`caddy='${provisionedCaddyPath(env)}'`);
    expect(script).toContain(release.pin.binarySha256);
    expect(script.match(/^setcap .*$/gm)).toEqual(['setcap cap_net_bind_service=+ep "$caddy"']);
    expect(script).not.toMatch(/pfctl|sysctl/);
    expect((await readFile(path.join(store, "devfn-local-ca-501.crt"), "utf8")).trim()).toBe(authority.trim());
    expect([...nss.keys()].sort()).toEqual([`sql:${path.join(home, ".mozilla", "firefox", "test.default")}`, `sql:${path.join(home, ".pki", "nssdb")}`]);
    expect(await ensure()).toEqual({ ready: true });
    expect(ran).toHaveLength(1);
  });

  it("leaves the system's Caddy in use when the administrator step fails, and warns about a Firefox it cannot set up", async () => {
    const { ensure, machine, env, home, release, options, warnings } = await createMachine("linux", { answers: [true, true] });
    const profile = path.join(home, ".mozilla", "firefox", "read-only");
    await mkdir(profile, { recursive: true });
    await writeFile(path.join(profile, "cert9.db"), "");
    machine.sudoStatus = 1;
    expect(await ensure()).toMatchObject({ ready: false });
    expect(await findCaddy(env, "linux", release.pin)).toBe(path.join(home, "bin", "caddy"));
    machine.sudoStatus = 0;
    expect(await setUpPlainNames({ interactive: true, ...options })).toEqual({ ready: true });
    expect(await findCaddy(env, "linux", release.pin)).toBe(provisionedCaddyPath(env));
    expect(warnings).toEqual([expect.stringContaining(profile)]);
  });

  it("runs no step that the user was not shown, and counts only a capability in effect", async () => {
    const { ensure, machine, ran, options, store, authority, nss } = await createMachine("linux", { answers: [true, true] });
    expect(await ensure()).toEqual({ ready: true });
    await rm(path.join(store, "devfn-local-ca-501.crt"));
    const ask = options.system.ask!;
    options.system.ask = async (question) => { machine.capabilityFlags = "p"; return await ask(question); };
    expect(await setUpPlainNames({ interactive: true, ...options })).toMatchObject({ ready: false, reason: expect.stringContaining("a step you were not shown") });
    expect(ran).toHaveLength(1);
    machine.capabilityFlags = "ep";
    await writeFile(path.join(store, "devfn-local-ca-501.crt"), authority);
    nss.clear();
    options.system.ask = async () => { await rm(path.join(store, "devfn-local-ca-501.crt")); return true; }; // Now it would need sudo.
    expect(await setUpPlainNames({ interactive: true, ...options })).toMatchObject({ ready: false, reason: expect.stringContaining("a step you were not shown") });
    expect(ran).toHaveLength(1);
  });

  it("leaves the capability out where any program may use port 443", async () => {
    const { ensure, ran, options, release } = await createMachine("linux");
    options.system.unprivilegedPortStart = () => 80;
    expect(await ensure()).toEqual({ ready: true });
    expect(scriptOf(ran[0]!)).not.toContain("setcap");
    expect(release.requests).toEqual([]);
  });

  it.each([
    ["certutil is missing", { tools: ["getcap", "setcap", "update-ca-certificates"] }, "certutil"],
    ["setcap is missing", { tools: ["certutil", "update-ca-certificates"] }, "setcap"],
  ])("does not ask when %s", async (_case, change, reason) => {
    const { ensure, questions } = await createMachine("linux", change);
    expect(await ensure()).toMatchObject({ ready: false, reason: expect.stringContaining(reason) });
    expect(questions).toEqual([]);
  });
});

describe("planPlainNames and the fallback", () => {
  it.each(["darwin", "linux"] as const)("prints the scripts of the listed steps on %s and changes nothing", async (platform) => {
    const { options, home, ran, questions, release } = await createMachine(platform);
    const plan = await planPlainNames(options);
    expect(plan.steps.map((step) => step.id)).toEqual(platform === "darwin" ? ["forward", "trust"] : ["caddy", "bind", "trust"]);
    scriptOf(["/usr/bin/sudo", "--", "/bin/sh", "-c", plan.script!]);
    for (const step of plan.steps) if (step.script) expect(plan.script).toContain(step.script);
    expect([ran, questions, release.requests]).toEqual([[], [], []]);
    expect((await readdir(home)).sort()).toEqual(["bin", "ca-store"]);
  });

  it("lists nothing once everything is there", async () => {
    const { options, ensure } = await createMachine("linux");
    await ensure();
    expect(await planPlainNames(options)).toEqual({ steps: [] });
  });

  it("is unavailable on Windows and to root, without a prompt", async () => {
    const windows = await createMachine("win32");
    expect(await windows.ensure()).toMatchObject({ ready: false, reason: expect.stringContaining("Windows") });
    const root = await createMachine("darwin");
    root.options.system.uid = 0;
    expect(await root.ensure()).toMatchObject({ ready: false, reason: expect.stringContaining("not as root") });
    expect([...windows.questions, ...root.questions]).toEqual([]);
  });

  it("opens the app on its own port without touching DevFn's state when plain names are not ready", async () => {
    const stateDir = path.join(tempDir("devfn-bundled-state-"), "state");
    const app = { name: "demo", port: 7377, stateDir, plainNames: { ready: false, reason: "test reason" } } as const;
    const handle = await attach(app);
    expect(handle).toMatchObject({ fallback: true, url: "http://demo.localhost:7377", reason: "test reason" });
    await handle.release();
    await expect(readdir(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(attach({ ...app, name: "Not valid" })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID" });
    await expect(attach({ ...app, healthPath: "no-slash" })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID" });
    await expect(attach({ ...app, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "DEVFN_ROUTE_UNHEALTHY" });
    const { options: { system, ...rest } } = await createMachine("darwin");
    expect(await setUpPlainNames({ ...rest, system: { ...system, tty: false } })).toMatchObject({ ready: false, reason: expect.stringContaining("in a terminal") });
    await expect(ensurePlainNames({ app: "Not valid" })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID" });
  });

  it("falls back when the name is held or its route fails, and still throws when cancelled", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const app = { name: "demo", port: upstream.port, stateDir: fixture.stateDir, plainNames: { ready: true } } as const;
    const first = await attach(app);
    expect(first.fallback).toBeUndefined();
    expect(await attach(app)).toMatchObject({ fallback: true, url: `http://demo.localhost:${upstream.port}`, reason: expect.stringContaining("is held by attach process") });
    await first.release();
    expect(await attach({ ...app, healthExpectedStatus: 204, healthTimeoutMs: 300 })).toMatchObject({ fallback: true, reason: expect.stringContaining("health check") });
    await expect(attach({ ...app, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "DEVFN_ROUTE_UNHEALTHY" });
  });

  it("falls back when the download cannot be verified", async () => {
    const { ensure, release, env } = await createMachine("darwin", { caddy: false });
    release.respond(200, Buffer.from("tampered"));
    expect(await ensure()).toMatchObject({ ready: false, reason: expect.stringContaining("checksum") });
    await expect(readFile(provisionedCaddyPath(env))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
