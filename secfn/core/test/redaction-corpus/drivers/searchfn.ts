import { flatten, type Driver } from "../evaluate.js";
import { redactSensitive, redactSensitiveString } from "./vendor/searchfn-redaction.js";

/** `@searchfn/adapter-contracts` redaction as shipped from `next` (vendored verbatim; see the file header). */
export const searchfnDriver: Driver = {
  product: "searchfn",
  mode: "redact",
  entries: ["searchfn.redactSensitive", "searchfn.redactSensitiveString"],
  implementation: "21nCo/super-functions.next next@7767cc5e8 searchfn/adapter-contracts/src/redaction.ts",
  available: async () => true,
  run: async (testCase, input) => ({
    output: flatten(testCase.entry === "searchfn.redactSensitiveString"
      ? redactSensitiveString(input as string)
      : redactSensitive(input)),
  }),
};
