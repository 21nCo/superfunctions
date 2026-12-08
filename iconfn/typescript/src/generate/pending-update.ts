import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { generatedBy } from "./headers.js";

const ownerName = "owner.txt";
const readyPrefix = "ready-";
const recordName = /^update-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function readinessPath(record: string): string {
  return join(dirname(record), readyPrefix + basename(record));
}

function owned(directory: string, contents: string): boolean {
  const path = join(directory, ownerName);
  return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true &&
    lstatSync(path, { throwIfNoEntry: false })?.isFile() === true && readFileSync(path, "utf8") === contents;
}

export function pendingUpdate(configDir: string, configName: string) {
  const digest = createHash("sha256").update(configName).digest("hex");
  const path = join(configDir, `.iconfn-${digest}.pending`);
  const contents = `# ${generatedBy}\n${JSON.stringify(configName)}\n`;
  const directory = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (directory && !directory.isDirectory()) {
    throw new Error(`IconFn cannot use the pending-update path ${path}: an unrelated entry already exists.`);
  }
  const records = directory ? readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || !entry.name.startsWith(readyPrefix)) return [];
    const name = entry.name.slice(readyPrefix.length);
    if (!recordName.test(name)) return [];
    const record = join(path, name);
    return owned(record, contents) ? [record] : [];
  }) : [];
  return { path, contents, directory, records };
}

type PendingUpdate = ReturnType<typeof pendingUpdate>;

function removeEmpty(directory: string): void {
  try {
    rmdirSync(directory);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
}

export function startPendingUpdate(pending: PendingUpdate) {
  const { path, contents, directory: previous } = pending;
  if (previous) {
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!current?.isDirectory() || current.dev !== previous.dev || current.ino !== previous.ino) {
      throw new Error(`IconFn pending-update directory ${path} changed after preflight. Retry generation.`);
    }
  } else {
    mkdirSync(path);
  }
  const directory = join(path, `update-${randomUUID()}`);
  mkdirSync(directory);
  const owner = join(directory, ownerName);
  // Publish readiness next to the staging directory so discovery does not
  // open abandoned staging directories. Exclusive mkdir works without links.
  writeFileSync(owner, contents, { flag: "wx" });
  mkdirSync(readinessPath(directory));
  return { directory, createdContainer: !previous };
}

export function clearPendingUpdate(
  pending: PendingUpdate, records: string[], createdContainer = false,
): void {
  for (const record of records) {
    if (!owned(record, pending.contents)) continue;
    unlinkSync(join(record, ownerName));
    removeEmpty(readinessPath(record));
    removeEmpty(record);
  }
  if (createdContainer) removeEmpty(pending.path);
}
