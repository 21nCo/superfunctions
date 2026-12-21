import { redactOAuthValue, type OAuthRedactionOptions } from "./vendor/oauth-core-0.2.2-redaction.js";
import { flatten, readPath, type Driver, type DriverRun } from "../evaluate.js";
import type { RedactionCase } from "../schema.js";

const TRUNCATION_MARKER = "…";

/** Product-specific facts for OAuth cases that declare `expect`: truncation cut point and caller-marker fields. */
export function oauthDetails(testCase: RedactionCase, input: unknown, value: unknown): Record<string, unknown> | undefined {
  if (testCase.expect === undefined) return undefined;
  const details: Record<string, unknown> = {};
  if ("truncatedAt" in testCase.expect) {
    // `truncatedAt` is N when the value is exactly the input's first N characters followed by the marker, and null
    // otherwise (an untruncated value, or one redaction changed before the cut).
    const retained = typeof value === "string" && value.endsWith(TRUNCATION_MARKER) ? value.slice(0, -TRUNCATION_MARKER.length) : undefined;
    const truncated = typeof input === "string" && retained !== undefined && value !== input && retained.length < input.length && input.startsWith(retained);
    details.truncatedAt = truncated ? retained!.length : null;
  }
  if ("marked" in testCase.expect && typeof testCase.expect.marked === "object" && testCase.expect.marked !== null) {
    const marker = (testCase.context?.options as OAuthRedactionOptions | undefined)?.redactionMarker;
    details.marked = Object.fromEntries(Object.keys(testCase.expect.marked).map((path) => {
      const field = readPath(value, path);
      return [path, typeof marker === "string" && typeof field === "string" && field.includes(marker)];
    }));
  }
  return details;
}

export function createOAuthDriver(
  redactor: (input: unknown, options?: OAuthRedactionOptions) => unknown = redactOAuthValue,
  implementation = "@superfunctions/oauth-core 0.2.2 (tag superfunctions-oauth-core-v0.2.2, vendored)",
): Driver {
  return {
    product: "oauth",
    mode: "redact",
    entries: ["oauth.redactOAuthValue"],
    implementation,
    available: async () => true,
    run: async (testCase, input): Promise<DriverRun> => {
      const value = redactor(input, testCase.context?.options as OAuthRedactionOptions | undefined);
      const details = oauthDetails(testCase, input, value);
      return { output: flatten(value), value, ...(details ? { details } : {}) };
    },
  };
}

/** `@superfunctions/oauth-core` 0.2.2: the released `./redaction` source, vendored from its release tag. */
export const oauthDriver: Driver = createOAuthDriver();
