import { redactOAuthValue, type OAuthRedactionOptions } from "./vendor/oauth-core-0.2.2-redaction.js";
import { flatten, type Driver } from "../evaluate.js";

const TRUNCATION_MARKER = "…";

/** `@superfunctions/oauth-core` 0.2.2: the released `./redaction` source, vendored from its release tag. */
export const oauthDriver: Driver = {
  product: "oauth",
  mode: "redact",
  entries: ["oauth.redactOAuthValue"],
  implementation: "@superfunctions/oauth-core 0.2.2 (tag superfunctions-oauth-core-v0.2.2, vendored)",
  available: async () => true,
  run: async (testCase, input) => {
    const value = redactOAuthValue(input, testCase.context?.options as OAuthRedactionOptions | undefined);
    // A case that names `expect` also checks where an unchanged string value was cut: `truncatedAt` is N when the
    // value is exactly the input's first N characters followed by the marker, and null otherwise (an untruncated
    // value, or one redaction changed before the cut).
    const retained = typeof value === "string" && value.endsWith(TRUNCATION_MARKER) ? value.slice(0, -TRUNCATION_MARKER.length) : undefined;
    const truncated = typeof input === "string" && retained !== undefined && value !== input && retained.length < input.length && input.startsWith(retained);
    const details = testCase.expect === undefined ? undefined : { truncatedAt: truncated ? retained!.length : null };
    return { output: flatten(value), value, ...(details ? { details } : {}) };
  },
};
