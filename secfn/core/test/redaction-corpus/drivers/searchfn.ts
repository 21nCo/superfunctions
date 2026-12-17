import { redactSensitive, redactSensitiveString } from "../../../../../searchfn/adapter-meilisearch/src/internal/redaction.js";
import { flatten, type Driver } from "../evaluate.js";

/**
 * The released SearchFn redactor: `@searchfn/adapter-meilisearch` 0.1.1 and `@searchfn/adapter-postgres` 0.2.0
 * ship the same `src/internal/redaction.ts`, unchanged on `dev` since those release tags. The shared
 * `@searchfn/adapter-contracts` helper on `next` is not released, so its behavior is `intended` here.
 */
export const searchfnDriver: Driver = {
  product: "searchfn",
  mode: "redact",
  entries: ["searchfn.redactSensitive", "searchfn.redactSensitiveString"],
  implementation: "@searchfn/adapter-meilisearch 0.1.1 / @searchfn/adapter-postgres 0.2.0 (src/internal/redaction.ts on dev)",
  available: async () => true,
  run: async (testCase, input) => {
    const value: unknown = testCase.entry === "searchfn.redactSensitiveString"
      ? redactSensitiveString(input as string)
      : redactSensitive(input);
    return { output: flatten(value), value };
  },
};
