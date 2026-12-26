const lockWaitMs = 10_000;

/** How many of this module's flows each report already holds, by absolute path. */
const savedFlows = new Map<string, number>();

const hasCode = (error: unknown, code: string) => (error as { code?: unknown } | null)?.code === code;

function readFlows(json: string, path: string): unknown[] {
  let report: { schemaVersion?: unknown; flows?: unknown } | null = null;
  try {
    report = JSON.parse(json);
  } catch {
    // Reported below without quoting the file.
  }
  if (report?.schemaVersion !== 1 || !Array.isArray(report.flows)) {
    throw new Error(`${path} is not a request count report. Delete it and run the tests again.`);
  }
  return report.flows;
}

/**
 * Add the flows this module has not saved yet to the report at `path`.
 * `<path>.lock` admits one writer at a time. The new report is written there
 * and renamed into place, so a reader never sees half a file.
 */
export async function addToReport(path: string, flows: readonly unknown[]): Promise<void> {
  // Keep browser bundlers from resolving Node built-ins for the testing entry.
  const filesystem = "node:fs/promises";
  const paths = "node:path";
  const [{ mkdir, open, readFile, rename, rm }, { dirname, resolve }] = await Promise.all([
    import(/* @vite-ignore */ filesystem) as Promise<typeof import("node:fs/promises")>,
    import(/* @vite-ignore */ paths) as Promise<typeof import("node:path")>,
  ]);
  const target = resolve(path);
  const lock = `${target}.lock`;
  await mkdir(dirname(target), { recursive: true });

  const giveUpAt = performance.now() + lockWaitMs;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  while (!file) {
    try {
      file = await open(lock, "wx");
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      if (performance.now() >= giveUpAt) {
        throw new Error(`${lock} is still there after ${lockWaitMs} ms. Delete it if no test run is using it.`);
      }
      await new Promise((retry) => setTimeout(retry, 10));
    }
  }

  try {
    const existing = await readFile(target, "utf8").catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    });
    const added = flows.slice(existing === undefined ? 0 : savedFlows.get(target));
    const report = {
      schemaVersion: 1,
      flows: [...(existing === undefined ? [] : readFlows(existing, path)), ...added],
    };
    const total = flows.length;
    await file.writeFile(JSON.stringify(report, null, 2) + "\n", "utf8");
    await file.close();
    await rename(lock, target);
    savedFlows.set(target, total);
  } catch (error) {
    await file.close().catch(() => {});
    await rm(lock, { force: true });
    throw error;
  }
}
