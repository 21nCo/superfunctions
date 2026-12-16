import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANCHOR, ANCHOR_FILE, checkForward, forwardCommand, parseListeners443, parseNetstat443, privilegedPlan, renderAnchorRules, renderInstallScript,
  renderLaunchDaemonPlist, renderLoaderScript, renderUndoScript, resolveForwardPort, validateForwardPort,
} from "../src/forward-443.js";
import { runCli } from "../src/index.js";

const shellSyntaxOk = (script: string) => spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
const pfctlLines = (script: string) => script.split("\n").filter((line) => /\bpfctl\b/.test(line) && !line.trim().startsWith("#"));

describe("forward-443 anchor rules", () => {
  it("redirects only loopback port 443 on lo0 to the DevFn HTTPS port", () => {
    expect(renderAnchorRules({ httpsPort: 8443, ipv6: false }).split("\n").filter((line) => line && !line.startsWith("#"))).toEqual([
      "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 8443",
    ]);
    expect(renderAnchorRules({ httpsPort: 9443, ipv6: true }).split("\n").filter((line) => line && !line.startsWith("#"))).toEqual([
      "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 9443",
      "rdr on lo0 inet6 proto tcp from any to ::1 port 443 -> ::1 port 9443",
    ]);
  });

  it.each(["443", 80, "1023", "65536", "8443x", "", "-1", "8443; rm -rf /", "0x2000"])("rejects port %j", (value) => {
    expect(() => validateForwardPort(value)).toThrow(/HTTPS port/);
  });

  it("takes the port from --https-port, then DEVFN_PROXY_HTTPS_PORT, then the macOS default", async () => {
    const stateDir = path.join(tmpdir(), "devfn-forward-443-no-such-state");
    await expect(resolveForwardPort({ httpsPort: "9000", env: { DEVFN_PROXY_HTTPS_PORT: "9100" }, stateDir })).resolves.toBe(9000);
    await expect(resolveForwardPort({ env: { DEVFN_PROXY_HTTPS_PORT: "9100" }, stateDir })).resolves.toBe(9100);
    await expect(resolveForwardPort({ env: {}, stateDir })).resolves.toBe(8443);
  });

  it("rejects DevFn's public origin port", async () => {
    await expect(resolveForwardPort({ httpsPort: "8444", env: {}, stateDir: path.join(tmpdir(), "devfn-forward-443-no-such-state") })).rejects.toThrow(/public origin/);
  });
});

describe("forward-443 privileged scripts", () => {
  const options = { httpsPort: 8443, ipv6: true };
  const install = renderInstallScript(options);
  const undo = renderUndoScript();

  it.each([["install", install], ["undo", undo], ["loader", renderLoaderScript()]])("%s is valid shell", (_name, script) => {
    const result = shellSyntaxOk(script);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("never edits pf.conf, flushes globally, or disables pf, and scopes every pfctl rule change to its anchor", () => {
    for (const script of [install, undo, renderLoaderScript()]) {
      expect(script).not.toMatch(/pf\.conf/);
      expect(script).not.toMatch(/-F\s+(all|states|Sources|info|Tables|osfp|Reset)\b/);
      expect(script).not.toMatch(/pfctl\s+-d\b|pfctl\s+-F\b|pfctl\s+-f\b|pfctl\s+-e\b/);
      for (const line of pfctlLines(script)) {
        const loadsOrFlushes = /(\s-f\s|\s-F\s)/.test(line);
        if (loadsOrFlushes) expect(line).toContain(`-a ${ANCHOR} `);
      }
    }
    expect(pfctlLines(undo).filter((line) => /\s-F\s/.test(line)).map((line) => /-F\s+(\w+)/.exec(line)?.[1]).sort()).toEqual(["nat", "rules"]);
  });

  it("enables pf by reference and keeps its token", () => {
    const loader = renderLoaderScript();
    expect(loader).toContain("pfctl -E");
    expect(loader).toContain("pfctl -a com.apple/com.superfunctions.devfn -f " + ANCHOR_FILE);
    expect(undo).toContain('pfctl -X "$token"');
  });

  it("checks the main ruleset before and after and refuses a ruleset that skips com.apple anchors", () => {
    expect(install).toContain('rdr-anchor "com.apple/*"');
    expect(install).toContain("snapshot() { pfctl -sn 2>/dev/null && pfctl -sr 2>/dev/null; }");
    expect(install).toContain("before=$(snapshot)");
    expect(install).toContain("after=$(snapshot)");
    expect(install.indexOf('rdr-anchor "com.apple/*"')).toBeLessThan(install.indexOf("install -m 0644"));
    expect(install).toContain("set skip on lo0");
  });

  it("embeds the generated files verbatim and nothing else from the caller", () => {
    expect(install).toContain(renderAnchorRules(options));
    expect(install).toContain("-> 127.0.0.1 port 8443");
    expect(install).not.toContain("@@");
    expect(undo).not.toContain("@@");
  });

  it("describes a LaunchDaemon that only runs the loader at boot", () => {
    const plist = renderLaunchDaemonPlist();
    expect(plist.match(/<string>/g)).toHaveLength(4);
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).not.toContain("KeepAlive");
    expect(plist).toContain("<string>/Library/PrivilegedHelperTools/com.superfunctions.devfn-pf-load</string>");
  });

  it("uses exactly one privileged invocation per command", async () => {
    const plan = privilegedPlan(install);
    expect(plan.argv.filter((part) => part.endsWith("sudo"))).toHaveLength(1);
    expect(plan.argv.slice(0, 5)).toEqual(["/usr/bin/sudo", "--", "/bin/sh", "-c", install]);
    expect(install).not.toMatch(/\bsudo\b/);
    const dry = await forwardCommand({ action: "install", httpsPort: "8443", ipv6: false, dryRun: true, stateDir: path.join(tmpdir(), "devfn-forward-443-no-such-state"), env: {} });
    expect(dry.exitCode).toBe(0);
    expect(dry.result.script).toContain("-> 127.0.0.1 port 8443");
    expect(dry.result.script).not.toContain("::1 port");
  });
});

describe("forward-443 install safety", () => {
  const install = renderInstallScript({ httpsPort: 8443, ipv6: false });

  it("uses translation-only redirects so existing filter rules still apply", () => {
    expect(renderAnchorRules({ httpsPort: 8443, ipv6: true })).not.toMatch(/\bpass\b/);
  });

  it("keeps the root-run loader out of user-controllable directories and does not re-own shared ones", () => {
    expect(install).not.toContain("/usr/local");
    expect(install).toContain("[ -d /Library/PrivilegedHelperTools ] || install -d");
    expect(install).not.toMatch(/^install -d/m);
  });

  it("rolls back from the first persistent change until verification passes", () => {
    expect(install.indexOf("armed=1")).toBeGreaterThan(install.indexOf("pfctl -n -a"));
    expect(install.indexOf("armed=1")).toBeLessThan(install.indexOf("install -m 0644"));
    expect(install.lastIndexOf("armed=0")).toBeGreaterThan(install.indexOf('[ "$before" != "$after" ]'));
    expect(install).toContain("devfn_undo || echo");
    expect(install.indexOf('rmdir "$lock"')).toBeGreaterThan(install.indexOf("devfn_undo || echo"));
    expect(install.indexOf("trap cleanup EXIT")).toBeLessThan(install.indexOf("mktemp -d"));
  });

  it("keeps the recorded pf token unless its release is confirmed", () => {
    const loader = renderLoaderScript();
    expect(loader).toContain("cannot list pf references");
    expect(loader).toContain('if [ "$reuse" -eq 0 ] && pfctl -X "$token"');
  });

  it("makes undo fail, keeping the token and files, while the job or rules remain", () => {
    const undo = renderUndoScript();
    expect(undo).toContain("launchctl print system/com.superfunctions.devfn.pf");
    expect(undo).toContain("pfctl -a com.apple/com.superfunctions.devfn -sn 2>/dev/null) || ! anchor_rules=$(pfctl -a com.apple/com.superfunctions.devfn -sr");
    expect(undo).toContain("pfctl -s References");
    expect(undo).toContain("devfn_undo || exit 1");
    expect(undo.indexOf("return 1")).toBeLessThan(undo.indexOf("rm -f"));
  });
});

describe("forward-443 serialization and signals", () => {
  it.each([["install", renderInstallScript({ httpsPort: 8443, ipv6: false })], ["undo", renderUndoScript()]])("%s takes a lock and rolls back on signals", (_name, script) => {
    expect(script).toContain('mkdir "$lock"');
    expect(script).toContain("trap 'exit 1' INT TERM HUP");
  });
});

describe("forward-443 command", () => {
  it("prints the rules without privileges", async () => {
    const lines: string[] = [];
    const code = await runCli(["forward-443", "print", "--https-port", "9443", "--no-ipv6", "--json"], { stdout: (text) => lines.push(text) });
    expect(code).toBe(0);
    expect(JSON.parse(lines.join(""))).toMatchObject({ ok: true, httpsPort: 9443, ipv6: false, anchor: ANCHOR });
  });

  it("rejects an unknown action and a bad port", async () => {
    const errors: string[] = [];
    expect(await runCli(["forward-443", "wipe"], { stderr: (text) => errors.push(text) })).toBe(1);
    expect(await runCli(["forward-443", "install", "--https-port", "443", "--dry-run"], { stderr: (text) => errors.push(text) })).toBe(1);
    expect(errors.join("")).toMatch(/install\|check\|undo/);
    expect(errors.join("")).toMatch(/cannot be redirected/);
  });
});

describe("forward-443 check", () => {
  const header = "COMMAND  PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME\n";
  it("parses lsof output and flags non-loopback listeners", () => {
    const listeners = parseListeners443(`${header}Caddy 101 ar 10u IPv4 0xaaaa 0t0 TCP 127.0.0.1:443 (LISTEN)\nCaddy 101 ar 11u IPv6 0xbbbb 0t0 TCP [::1]:443 (LISTEN)\nnginx 202 ar 6u IPv4 0xcccc 0t0 TCP *:443 (LISTEN)\nnginx 202 ar 7u IPv4 0xdddd 0t0 TCP 192.0.2.10:443 (LISTEN)\n`);
    expect(listeners.map((listener) => [listener.command, listener.address, listener.loopback])).toEqual([
      ["Caddy", "127.0.0.1", true], ["Caddy", "::1", true], ["nginx", "*", false], ["nginx", "192.0.2.10", false],
    ]);
  });

  it("reads the machine-wide netstat inventory", () => {
    const listeners = parseNetstat443("Active Internet connections (including servers)\nProto Recv-Q Send-Q  Local Address          Foreign Address        (state)\ntcp4       0      0  127.0.0.1.443          *.*                    LISTEN\ntcp6       0      0  ::1.443                *.*                    LISTEN\ntcp46      0      0  *.443                  *.*                    LISTEN\ntcp4       0      0  192.0.2.10.8443        *.*                    LISTEN\ntcp4       0      0  127.0.0.1.443          127.0.0.1.50000        ESTABLISHED\n");
    expect(listeners.map((listener) => [listener.address, listener.loopback])).toEqual([["127.0.0.1", true], ["::1", true], ["*", false]]);
  });

  it("treats a direct loopback listener as inconclusive", async () => {
    const result = await checkForward("preview.localhost", async (address) => ({ address, ok: true, status: 404 }), async () => ({ listeners: [{ command: "server", address: "127.0.0.1", loopback: true }] }));
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(/directly on loopback/);
  });

  it("passes when the forward answers and only loopback listens", async () => {
    const result = await checkForward("preview.localhost", async (address) => ({ address, ok: true, status: 200, trusted: true }), async () => ({ listeners: [] }));
    expect(result).toMatchObject({ ok: true, curl: "curl https://preview.localhost", problems: [] });
  });

  it("fails when the forward does not answer or a wide listener exists", async () => {
    const down = await checkForward("preview.localhost", async (address) => ({ address, ok: false, error: "ECONNREFUSED" }), async () => ({ listeners: [] }));
    expect(down.ok).toBe(false);
    expect(down.problems[0]).toMatch(/ECONNREFUSED/);
    const wide = await checkForward("preview.localhost", async (address) => ({ address, ok: true, status: 404 }), async () => ({ listeners: [{ command: "nginx", address: "*", loopback: false }] }));
    expect(wide.ok).toBe(false);
    expect(wide.problems.join(" ")).toMatch(/Non-loopback listener.*nginx/);
  });

  it("rejects a host that is not a hostname", async () => {
    await expect(checkForward("a b; id")).rejects.toThrow(/hostname/);
  });
});
