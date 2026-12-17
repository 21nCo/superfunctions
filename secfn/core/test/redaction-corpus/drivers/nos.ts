import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { Driver } from "../evaluate.js";

type DetectSecrets = (line: string) => Array<{ rule: string; match: string }>;

/** A nos checkout holding `secret-detectors.mjs`; nos is private, so CI checks the committed floor alone. */
const nosDirectory = (): string | undefined => {
  const directory = process.env.NOS_AUTOMATIONS_DIR;
  return directory && existsSync(join(directory, "secret-detectors.mjs")) ? directory : undefined;
};

/** Git blob of `secret-detectors.mjs` at the recorded nos revision; a different file is refused, so floors stay attributable. */
const PINNED_BLOB = "2c952c4232c790fede92ff5ba5a91962ebbe1df8";

function gitBlob(path: string): string {
  const content = readFileSync(path);
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

let detect: DetectSecrets | undefined;

export const nosDriver: Driver = {
  product: "nos",
  mode: "detect",
  entries: ["nos.detectSecrets"],
  implementation: "thyaravind/nos secret-detectors.mjs (detectSecrets), recorded at 0cdbb19e",
  available: async () => nosDirectory() !== undefined,
  run: async (_testCase, input) => {
    if (!detect) {
      const directory = nosDirectory();
      if (!directory) throw new Error("NOS_AUTOMATIONS_DIR does not name a nos checkout");
      const blob = gitBlob(join(directory, "secret-detectors.mjs"));
      if (blob !== PINNED_BLOB) throw new Error(`secret-detectors.mjs is blob ${blob}, not the recorded ${PINNED_BLOB} (0cdbb19e)`);
      const loaded = await import(pathToFileURL(join(directory, "secret-detectors.mjs")).href) as { detectSecrets: DetectSecrets };
      detect = loaded.detectSecrets;
    }
    return { findings: detect(input as string).map((hit) => hit.match), output: "" };
  },
};
