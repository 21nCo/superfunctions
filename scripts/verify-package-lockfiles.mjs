#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The ApiFn reusable workflow owns a separate CLI install lock. Nested leftovers remain on `dev` until
// #180 (botfn) and #183 (searchfn client) land.
export const ALLOWED_PACKAGE_LOCKFILES = [
  "package-lock.json",
  ".github/apifn-cli-install/package-lock.json",
  "botfn/bot-discord/package-lock.json",
  "searchfn/client/package-lock.json",
];

const GIT_BINARIES = ["/usr/bin/git", "/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"];

export function gitBinary() {
  const candidates = [process.env.GIT_BINARY, ...GIT_BINARIES].filter(
    (candidate) => typeof candidate === "string" && path.isAbsolute(candidate)
  );
  const binary = candidates.find((candidate) => existsSync(candidate));
  if (!binary) {
    throw new Error("git not found: set GIT_BINARY to an absolute path or install git in a standard directory");
  }
  return binary;
}

export function trackedPackageLockfiles(cwd = process.cwd()) {
  return execFileSync(gitBinary(), ["ls-files", "-z", "--", "package-lock.json", "**/package-lock.json"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
    .split("\0")
    .filter(Boolean)
    .sort();
}

export function disallowedPackageLockfiles(tracked, allowed = ALLOWED_PACKAGE_LOCKFILES) {
  const allow = new Set(allowed);
  return tracked.filter((file) => !allow.has(file));
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tracked = trackedPackageLockfiles();
  const pnpm = existsSync("package.json") &&
    JSON.parse(readFileSync("package.json", "utf8")).packageManager?.startsWith("pnpm@");
  if (pnpm) {
    const lockfile = execFileSync(gitBinary(), ["ls-files", "--", "pnpm-lock.yaml"], { encoding: "utf8" }).trim();
    if (lockfile !== "pnpm-lock.yaml") fail("error: root pnpm-lock.yaml must stay tracked");
    if (tracked.includes("package-lock.json")) fail("error: remove the former root package-lock.json");
  } else if (!tracked.includes("package-lock.json")) {
    fail("error: root package-lock.json must stay tracked");
  }
  const extra = disallowedPackageLockfiles(tracked);
  if (extra.length > 0) {
    fail(
      `error: nested package-lock.json must not be tracked (root lock is source of truth):\n${extra
        .map((file) => `  ${file}`)
        .join("\n")}`
    );
  }
}
