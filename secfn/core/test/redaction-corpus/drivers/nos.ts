import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { Driver } from "../evaluate.js";

type DetectSecrets = (line: string) => Array<{ rule: string; match: string }>;

/** A nos checkout holding `secret-detectors.mjs`; nos is private, so CI checks the committed floor alone. */
const nosDirectory = (): string | undefined => {
  const directory = process.env.NOS_AUTOMATIONS_DIR;
  return directory && existsSync(join(directory, "secret-detectors.mjs")) ? directory : undefined;
};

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
      const loaded = await import(pathToFileURL(join(directory, "secret-detectors.mjs")).href) as { detectSecrets: DetectSecrets };
      detect = loaded.detectSecrets;
    }
    return { findings: detect(input as string).map((hit) => hit.match), output: "" };
  },
};
