import { describe, expect, it } from "vitest";

import { proxyLines } from "../src/index.js";

describe("status proxy lines", () => {
  it("names a running, supervised Caddy in one line", () => {
    expect(proxyLines({ caddy: "running", pid: 4242, supervisor: "watching", recentRestarts: 0, exits: [], logPath: "/state/caddy.log" }))
      .toEqual(["proxy caddy: running (pid 4242), supervisor watching"]);
  });

  it("shows restarts, the last exit and the log after Caddy exited", () => {
    expect(proxyLines({ caddy: "running", pid: 4343, supervisor: "watching", recentRestarts: 1, logPath: "/state/caddy.log",
      exits: [{ at: "2026-01-01T00:00:00.000Z", detail: "Caddy was stopped by SIGKILL.", restartedPid: 4343 }] })).toEqual([
      "proxy caddy: running (pid 4343), supervisor watching, 1 restart in the last hour",
      "proxy last exit: 2026-01-01T00:00:00.000Z: Caddy was stopped by SIGKILL. Restarted as pid 4343.",
      "proxy log: /state/caddy.log",
    ]);
  });

  it("shows a Caddy that stays down and why supervision stopped", () => {
    const lines = proxyLines({ caddy: "down", pid: 4444, supervisor: "gave-up", reason: "Caddy exited 6 times within 10 minutes.", recentRestarts: 5, logPath: "/state/caddy.log",
      exits: [{ at: "2026-01-01T00:00:00.000Z", detail: "Caddy exited with code 1." }] });
    expect(lines[0]).toBe("proxy caddy: down, supervisor gave-up, 5 restarts in the last hour; Caddy exited 6 times within 10 minutes.");
    expect(lines.at(-1)).toBe("proxy log: /state/caddy.log");
  });

  it("prints nothing without proxy state", () => {
    expect(proxyLines(undefined)).toEqual([]);
  });
});
