import { existsSync } from "node:fs";
import path from "node:path";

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
