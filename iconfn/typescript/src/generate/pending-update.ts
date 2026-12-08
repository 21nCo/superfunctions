import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generatedBy } from "./headers.js";

const readyName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.ready$/;

interface PendingRecord {
  owner: string;
  ready: string;
}

function owned(record: PendingRecord, contents: string): boolean {
  return lstatSync(record.owner, { throwIfNoEntry: false })?.isFile() === true &&
    readFileSync(record.owner, "utf8") === contents;
}

function recordPaths(stem: string): PendingRecord {
  return { owner: `${stem}.owner`, ready: `${stem}.ready` };
}

export function pendingUpdate(directory: string, configName: string) {
  const digest = createHash("sha256").update(configName).digest("hex");
  const prefix = `.iconfn-${digest}.pending-`;
  const contents = `# ${generatedBy}\n${JSON.stringify(configName)}\n`;
  const records = readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix) || !readyName.test(entry.name.slice(prefix.length))) return [];
    const record = recordPaths(join(directory, entry.name.slice(0, -".ready".length)));
    return owned(record, contents) ? [record] : [];
  });
  return { directory, prefix, contents, records };
}

type PendingUpdate = ReturnType<typeof pendingUpdate>;

export function startPendingUpdate({ directory, prefix, contents }: PendingUpdate): PendingRecord {
  const record = recordPaths(join(directory, prefix + randomUUID()));
  // The staging file is ignored until an exclusive mkdir publishes readiness.
  // Both entries live in the project's shared directory so another authorized
  // writer can retire them without writing inside the first writer's directory.
  writeFileSync(record.owner, contents, { flag: "wx" });
  try {
    mkdirSync(record.ready);
  } catch (error) {
    if (owned(record, contents)) unlinkSync(record.owner);
    throw error;
  }
  return record;
}

export function clearPendingUpdate(pending: PendingUpdate, records: PendingRecord[]): void {
  for (const record of records) {
    if (!owned(record, pending.contents)) continue;
    unlinkSync(record.owner);
    try {
      rmdirSync(record.ready);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }
}
