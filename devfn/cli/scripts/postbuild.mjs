import { chmod, copyFile } from "node:fs/promises";

await chmod(new URL("../dist/index.js", import.meta.url), 0o755);
await copyFile(new URL("../../../clifn/core/src/windows-file.mjs", import.meta.url), new URL("../dist/windows-file.mjs", import.meta.url));
