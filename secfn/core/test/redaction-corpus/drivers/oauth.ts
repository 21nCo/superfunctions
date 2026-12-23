import { redactOAuthValue, type OAuthRedactionOptions } from "./vendor/oauth-core-0.2.2-redaction.js";
import { flatten, holdsUnknownMarker, readPath, type Driver, type DriverRun } from "../evaluate.js";
import type { RedactionCase } from "../schema.js";

type OAuthRedactor = (input: unknown, options?: OAuthRedactionOptions) => unknown;

const TRUNCATION_MARKER = "…";
// The vendored redactor's `maxStringLength` when a caller sets none.
const DEFAULT_MAX_STRING_LENGTH = 2_048;

/**
 * N when the value is exactly the input's first N characters followed by the truncation marker, and null otherwise (an
 * untruncated value, or one redaction changed before the cut). A caller's `redactionMarker` can end in the truncation
 * marker too, so the same redaction without a length limit must also be longer than the limit.
 */
function truncatedAt(input: unknown, value: unknown, options: OAuthRedactionOptions | undefined, redactor: OAuthRedactor): number | null {
  if (typeof input !== "string" || typeof value !== "string" || value === input || !value.endsWith(TRUNCATION_MARKER)) return null;
  const retained = value.slice(0, -TRUNCATION_MARKER.length);
  if (retained.length >= input.length || !input.startsWith(retained)) return null;
  const unlimited = redactor(input, { ...options, maxStringLength: Infinity });
  const limit = options?.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH;
  return typeof unlimited === "string" && unlimited.length > limit ? retained.length : null;
}

/**
 * Product-specific facts for OAuth cases that declare `expect`: the fields that carry the caller's marker, and where an
 * unchanged string value was cut (left out only when the case asks for marked fields alone).
 */
export function oauthDetails(testCase: RedactionCase, input: unknown, value: unknown, redactor: OAuthRedactor = redactOAuthValue): Record<string, unknown> | undefined {
  if (testCase.expect === undefined) return undefined;
  const details: Record<string, unknown> = {};
  if ("truncatedAt" in testCase.expect || !("marked" in testCase.expect)) {
    details.truncatedAt = truncatedAt(input, value, testCase.context?.options as OAuthRedactionOptions | undefined, redactor);
  }
  if ("marked" in testCase.expect && typeof testCase.expect.marked === "object" && testCase.expect.marked !== null) {
    details.marked = Object.fromEntries(Object.keys(testCase.expect.marked).map((path) => {
      const field = readPath(value, path);
      return [path, typeof field === "string" && !holdsUnknownMarker(field) ? field : null];
    }));
  }
  return details;
}

export function createOAuthDriver(
  redactor: OAuthRedactor = redactOAuthValue,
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
      // Finding where a value was cut can take a second redaction, so the details are read after the timed run.
      const lateDetails = testCase.expect === undefined ? undefined : () => oauthDetails(testCase, input, value, redactor) ?? {};
      return { output: flatten(value), value, ...(lateDetails ? { lateDetails } : {}) };
    },
  };
}

/** `@superfunctions/oauth-core` 0.2.2: the released `./redaction` source, vendored from its release tag. */
export const oauthDriver: Driver = createOAuthDriver();
