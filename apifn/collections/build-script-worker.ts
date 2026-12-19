import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export async function buildScriptWorkerUrl(): Promise<string> {
  const { outputFiles: [worker] } = await build({
    entryPoints: [fileURLToPath(new URL("./src/runner/script-worker.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    write: false,
  });
  // Consumers may bundle the runner into another directory or a single file.
  // Embed the built entry so moving the runner cannot lose its deadline worker.
  return `data:text/javascript;base64,${Buffer.from(worker.contents).toString("base64")}`;
}
