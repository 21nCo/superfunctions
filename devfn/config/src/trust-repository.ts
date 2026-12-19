import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const withoutNewline = (value: string) => value.replace(/\n$/, "");

interface FileIdentity { path: string; signature: string }
export interface WorktreeBinding { common: FileIdentity; checkout: FileIdentity }

async function fileIdentity(filePath: string): Promise<FileIdentity> {
  const metadata = await lstat(filePath, { bigint: true });
  // A linked worktree's .git entry is a file, whose pointer can change in place.
  const revision = metadata.isFile() ? `:${metadata.ctimeNs}` : "";
  return { path: filePath, signature: `${metadata.ino}:${metadata.birthtimeNs}${revision}` };
}

export async function isCurrentWorktree(binding: WorktreeBinding): Promise<boolean> {
  const current = await Promise.all([binding.common, binding.checkout].map(isCurrentFile));
  return current.every(Boolean);
}

async function isCurrentFile(entry: FileIdentity): Promise<boolean> {
  if (!entry?.path || !entry.signature) return false;
  return (await fileIdentity(entry.path).catch(() => undefined))?.signature === entry.signature;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function checkoutRoot(start: string): Promise<string | undefined> {
  let current = path.resolve(start);
  while (true) {
    try {
      await lstat(path.join(current, ".git"));
      return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function selectedCheckoutRoot(configPath: string, worktree: string): Promise<string | undefined> {
  let current = path.dirname(path.resolve(configPath));
  let selected: string | undefined;
  while (true) {
    if (await realpath(current) === worktree) selected = current;
    const parent = path.dirname(current);
    if (parent === current) return selected;
    current = parent;
  }
}

async function gitExecutable(worktree: string): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  for (const file of ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git", "/bin/git"]) {
    const candidate = await realpath(file).catch(() => undefined);
    if (!candidate || isInside(worktree, candidate)) continue;
    if (await stat(candidate).then((value) => value.isFile(), () => false) &&
      await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

async function isRegisteredWorktree(
  worktree: string, gitDirectory: string, commonDirectory: string, git: (...args: string[]) => Promise<string>,
): Promise<boolean> {
  const entry = path.join(worktree, ".git");
  if (gitDirectory === commonDirectory) {
    if (entry === commonDirectory) return true;
    // A separate primary Git directory can name its checkout in the repository's config.
    const configured = await git("config", "--local", "--path", "--get", "core.worktree");
    return await realpath(path.resolve(gitDirectory, configured)) === worktree;
  }

  if (path.dirname(gitDirectory) !== path.join(commonDirectory, "worktrees")) return false;
  // Each linked worktree's Git metadata records the path back to its .git file.
  const backlink = withoutNewline(await readFile(path.join(gitDirectory, "gitdir"), "utf8"));
  return await realpath(path.resolve(gitDirectory, backlink)) === entry;
}

async function discoverBinding(worktree: string, checkout: FileIdentity): Promise<WorktreeBinding | undefined> {
  // A checkout cannot supply Git through PATH, and inherited Git overrides do not select the checkout.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
  const executable = await gitExecutable(worktree);
  if (!executable) return undefined;
  const git = async (...args: string[]) => withoutNewline((await execFileAsync(executable, ["-C", worktree, ...args], { env, timeout: 5000 })).stdout);

  if (await realpath(await git("rev-parse", "--show-toplevel")) !== worktree) return undefined;
  const gitDirectory = await realpath(await git("rev-parse", "--absolute-git-dir"));
  const repositoryIdentity = await realpath(path.resolve(worktree, await git("rev-parse", "--git-common-dir")));
  if (!await isRegisteredWorktree(worktree, gitDirectory, repositoryIdentity, git)) return undefined;

  return { common: await fileIdentity(repositoryIdentity), checkout };
}

export async function resolveRepositoryManifest(configPath: string, canonicalPath: string, worktreeStart: string) {
  const worktree = await checkoutRoot(await realpath(worktreeStart));
  if (!worktree || !isInside(worktree, canonicalPath)) return undefined;

  const checkout = await fileIdentity(path.join(worktree, ".git")).catch(() => undefined);
  const containingWorktree = await checkoutRoot(path.dirname(canonicalPath));
  if (containingWorktree && containingWorktree !== worktree && isInside(worktree, containingWorktree)) return undefined;
  const manifestWorktree = await selectedCheckoutRoot(configPath, worktree);
  const binding = checkout && containingWorktree === worktree && await discoverBinding(worktree, checkout).catch(() => undefined);
  if (!manifestWorktree || !binding || !await isCurrentWorktree(binding)) {
    throw new Error(`Unable to verify the Git worktree at ${worktree}. Check the checkout metadata before trusting its manifest.`);
  }
  return { binding, relativePath: path.relative(manifestWorktree, configPath) };
}
