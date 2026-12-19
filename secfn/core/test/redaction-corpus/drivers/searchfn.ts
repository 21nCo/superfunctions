import { redactSensitive, redactSensitiveString } from "../../../../../searchfn/adapter-contracts/src/redaction.js";
import { flatten, type Driver } from "../evaluate.js";

// The adapter wrappers re-export this shared implementation. Read it from source
// so the corpus can run in affected CI without an adapter build.
export const searchfnDriver: Driver = {
  product: "searchfn",
  mode: "redact",
  entries: ["searchfn.redactSensitive", "searchfn.redactSensitiveString"],
  implementation: "@searchfn/adapter-contracts (src/redaction.ts on dev)",
  available: async () => true,
  run: async (testCase, input) => {
    const value: unknown = testCase.entry === "searchfn.redactSensitiveString"
      ? redactSensitiveString(input as string)
      : redactSensitive(input);
    return { output: flatten(value), value };
  },
};
