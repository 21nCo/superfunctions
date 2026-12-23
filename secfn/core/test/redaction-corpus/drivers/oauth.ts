import { redactOAuthValue, type OAuthRedactionOptions } from "./vendor/oauth-core-0.2.2-redaction.js";
import { flatten, type Driver } from "../evaluate.js";

const TRUNCATION_MARKER = "…";
// The vendored redactor's `maxStringLength` when a caller sets none.
const DEFAULT_MAX_STRING_LENGTH = 2_048;

/**
 * N when the value is exactly the input's first N characters followed by the truncation marker, and null otherwise (an
 * untruncated value, or one redaction changed before the cut). A caller's `redactionMarker` can end in the truncation
 * marker too, so the same redaction without a length limit must also be longer than the limit.
 */
function truncatedAt(input: unknown, value: unknown, options: OAuthRedactionOptions | undefined): number | null {
  if (typeof input !== "string" || typeof value !== "string" || value === input || !value.endsWith(TRUNCATION_MARKER)) return null;
  const retained = value.slice(0, -TRUNCATION_MARKER.length);
  if (retained.length >= input.length || !input.startsWith(retained)) return null;
  const unlimited = redactOAuthValue(input, { ...options, maxStringLength: Infinity });
  const limit = options?.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH;
  return typeof unlimited === "string" && unlimited.length > limit ? retained.length : null;
}

/** `@superfunctions/oauth-core` 0.2.2: the released `./redaction` source, vendored from its release tag. */
export const oauthDriver: Driver = {
  product: "oauth",
  mode: "redact",
  entries: ["oauth.redactOAuthValue"],
  implementation: "@superfunctions/oauth-core 0.2.2 (tag superfunctions-oauth-core-v0.2.2, vendored)",
  available: async () => true,
  run: async (testCase, input) => {
    const options = testCase.context?.options as OAuthRedactionOptions | undefined;
    const value = redactOAuthValue(input, options);
    // A case that names `expect` also checks where an unchanged string value was cut. That can take a second redaction,
    // so it runs after the timed one.
    const lateDetails = testCase.expect === undefined ? undefined : () => ({ truncatedAt: truncatedAt(input, value, options) });
    return { output: flatten(value), value, ...(lateDetails ? { lateDetails } : {}) };
  },
};
