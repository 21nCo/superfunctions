import { redactHeaders, redactObject, redactString, redactUrl } from "../../../../../catchfn/typescript/src/utils/redaction.js";
import { flatten, type Driver } from "../evaluate.js";

/** `context.options` of a CatchFn case: the extra patterns or query names the caller passes. */
interface CatchFnOptions {
  patterns?: RegExp[];
  params?: string[];
}

/** catchfn 0.3.0: `src/utils/redaction.ts` on dev, unchanged since the release. */
export const catchfnDriver: Driver = {
  product: "catchfn",
  mode: "redact",
  entries: ["catchfn.redactObject", "catchfn.redactString", "catchfn.redactUrl", "catchfn.redactHeaders"],
  implementation: "catchfn 0.3.0 (catchfn/typescript/src/utils/redaction.ts on dev)",
  available: async () => true,
  run: async (testCase, input) => {
    const options = (testCase.context?.options ?? {}) as CatchFnOptions;
    const value: unknown = testCase.entry === "catchfn.redactObject" ? redactObject(input, options.patterns)
      : testCase.entry === "catchfn.redactString" ? redactString(input as string)
        : testCase.entry === "catchfn.redactUrl" ? redactUrl(input as string, options.params)
          : redactHeaders(input as Record<string, string>);
    return { output: flatten(value), value };
  },
};
