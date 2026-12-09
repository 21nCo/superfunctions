import { setTimeout as delay } from "node:timers/promises";
import {
  CliAuthError, OAuthRequestError, clientForm, composeAbortSignal, isOpaqueCredential, oauthUrl, postForm, postTokenForm,
  type HandleTokenExchange, type OAuthClient, type OAuthEndpoints,
} from "./oauth.js";

export interface DevicePrompt {
  verificationUri: string;
  userCode: string;
}

export interface GrantOptions {
  client: OAuthClient;
  scopes: string[];
  fetcher: typeof fetch;
  endpoints: OAuthEndpoints;
  signal?: AbortSignal;
}

export async function deviceGrant<Result>(
  options: GrantOptions, prompt: (details: DevicePrompt) => void, handleExchange: HandleTokenExchange<Result>,
): Promise<Result> {
  const { fetcher, client, endpoints, scopes, signal } = options;
  if (!endpoints.device) {
    throw new CliAuthError("unsupported_flow", "The OAuth issuer does not support device login.");
  }
  const startedAt = performance.now();
  const data = await postForm(fetcher, endpoints.device, clientForm(client, { scope: scopes.join(" ") }), signal);
  const { device_code, user_code, verification_uri, expires_in, interval = 5 } = data;
  if (!isOpaqueCredential(device_code) || typeof user_code !== "string" || !/^[\x21-\x7e]{1,128}$/u.test(user_code) ||
      typeof expires_in !== "number" || !Number.isSafeInteger(expires_in) || expires_in <= 0 ||
      typeof interval !== "number" || !Number.isSafeInteger(interval) || interval <= 0) {
    throw new CliAuthError("invalid_response", "The OAuth device authorization response is invalid.");
  }
  const verificationUri = oauthUrl(verification_uri, new URL(client.issuer).protocol === "http:").href;
  if (signal?.aborted) throw new CliAuthError("cancelled", "OAuth device login cancelled.");
  prompt({ verificationUri, userCode: user_code });

  const deadline = startedAt + expires_in * 1000;
  let pollInterval = interval * 1000;
  let nextDelay = pollInterval;
  const form = clientForm(client, {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code,
  });
  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new CliAuthError("expired_token", "The OAuth device code expired.");
    // Node timers shorten delays above the signed 32-bit limit to 1 ms.
    const wait = Math.min(nextDelay, remaining);
    for (let left = wait; left > 0; left -= 2_147_483_647) {
      await delay(Math.min(left, 2_147_483_647), undefined, { signal }).catch(() => {
        throw new CliAuthError("cancelled", "OAuth device login cancelled.");
      });
    }
    if (wait >= remaining || performance.now() >= deadline) {
      throw new CliAuthError("expired_token", "The OAuth device code expired.");
    }
    const expires = AbortSignal.timeout(Math.min(Math.max(0, Math.ceil(deadline - performance.now())), 2_147_483_647));
    const poll = composeAbortSignal(signal, expires);
    let exchanged = false;
    try {
      return await handleExchange(async () => {
        const requestedAt = Date.now();
        const data = await postTokenForm(fetcher, endpoints.token, form, poll.signal);
        exchanged = true;
        return { data, requestedAt };
      });
    } catch (error) {
      if (exchanged) throw error;
      if (performance.now() >= deadline) throw new CliAuthError("expired_token", "The OAuth device code expired.");
      if (!(error instanceof OAuthRequestError)) throw error;
      if (error.code === "slow_down" || error.status === 429) pollInterval += 5000;
      else if (error.code === "request_timeout") pollInterval *= 2;
      else if (error.code !== "authorization_pending") throw error;
      nextDelay = Math.max(pollInterval, error.retryAfterMs ?? 0);
    } finally {
      poll.dispose();
    }
  }
}
