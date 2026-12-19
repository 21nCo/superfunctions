import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function isInside(relativePath: string): boolean {
  return relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

async function gitExecutable(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const binary = process.platform === "win32" ? "git.exe" : "git";
  for (const directory of (env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, binary);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

export async function resolveRepositoryManifest(configPath: string, worktreeStart: string) {
  // Discover the checkout on disk even when invoked by a Git hook with a repo override.
  const env = { ...process.env };
  for (const variable of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE"]) delete env[variable];
  // Trust is checked before the manifest loads, so the checkout cannot supply Git through a relative PATH entry.
  const executable = await gitExecutable(env);
  if (!executable) return undefined;
  const git = async (cwd: string, ...args: string[]) => {
    return (await execFileAsync(executable, ["-C", cwd, ...args], { env, timeout: 5000 })).stdout;
  };
  const gitPath = async (cwd: string, flag: string) => (await git(cwd, "rev-parse", flag)).replace(/\n$/, "");

  try {
    const manifestDirectory = await realpath(path.dirname(configPath));
    const manifestPath = path.join(manifestDirectory, path.basename(configPath));
    const canonicalPath = await realpath(manifestPath);
    const start = await realpath(worktreeStart);
    const worktree = await realpath(await gitPath(start, "--show-toplevel"));
    const relativePath = path.relative(worktree, manifestPath);
    if (!isInside(relativePath) || !isInside(path.relative(worktree, canonicalPath))) return undefined;
    if (start !== manifestDirectory &&
      worktree !== await realpath(await gitPath(manifestDirectory, "--show-toplevel"))) return undefined;

    const commonDirectory = await gitPath(start, "--git-common-dir");
    const repositoryIdentity = await realpath(path.resolve(start, commonDirectory));
    // Only Git's registered checkout paths share grants.
    const worktrees = await git(start, "worktree", "list", "--porcelain", "-z");
    for (const field of worktrees.split("\0")) {
      if (!field.startsWith("worktree ")) continue;
      const registeredPath = await realpath(field.slice("worktree ".length)).catch(() => undefined);
      if (registeredPath === worktree) return { repositoryIdentity, relativePath, canonicalPath };
    }
  } catch {
    // Without a verified checkout, trust stays bound to the original path.
  }
  return undefined;
}
