import { redactOAuthValue, type OAuthRedactionOptions } from "../../../../../packages/oauth-core/src/redaction.js";
import { flatten, type Driver } from "../evaluate.js";

/** `@superfunctions/oauth-core` 0.2.2: the workspace source on `dev` is the released `./redaction` entry. */
export const oauthDriver: Driver = {
  product: "oauth",
  mode: "redact",
  entries: ["oauth.redactOAuthValue"],
  implementation: "@superfunctions/oauth-core 0.2.2 (packages/oauth-core/src/redaction.ts)",
  available: async () => true,
  run: async (testCase, input) => {
    const value = redactOAuthValue(input, testCase.context?.options as OAuthRedactionOptions | undefined);
    return { output: flatten(value), value };
  },
};
