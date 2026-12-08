import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import type { GrantOptions } from "./device.js";
import { CliAuthError, clientForm, composeAbortSignal, postForm, tokenResponse, type OAuthTokens } from "./oauth.js";

export const loopbackPath = "/oauth/callback";

const loopbackHost = "127.0.0.1";
const exec = promisify(execFile);
const browserTimeoutMs = 5 * 60 * 1000;

export async function openSystemBrowser(url: string): Promise<void> {
  const options = { timeout: 10_000, windowsHide: true };
  if (process.platform === "win32") {
    await exec("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:CLIFN_BROWSER_URL",
    ], { ...options, env: { ...process.env, CLIFN_BROWSER_URL: url } });
  } else {
    await exec(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [url], options);
  }
}

export async function browserGrant(
  options: GrantOptions,
  openBrowser: (url: string) => void | Promise<void>,
): Promise<OAuthTokens> {
  const { fetcher, client, endpoints, scopes, signal } = options;
  if (!endpoints.authorize) {
    throw new CliAuthError("unsupported_flow", "The OAuth issuer does not support browser login.");
  }
  const timeout = AbortSignal.timeout(browserTimeoutMs);
  const { signal: waitSignal, dispose } = composeAbortSignal(signal, timeout);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  let redirectUri = "";
  let finish!: (result: { code: string } | { error: CliAuthError }) => void;
  const callback = new Promise<Parameters<typeof finish>[0]>((resolve) => { finish = resolve; });
  let received = false;
  const server = createServer((req, res) => {
    res.setHeader("Connection", "close");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    const target = req.url ?? "";
    const [path, query] = target.split(/\?(.*)/su);
    if (req.method !== "GET" || path !== loopbackPath || received ||
        req.headers.host !== new URL(redirectUri).host) {
      res.writeHead(404).end("OAuth callback not found.");
      return;
    }
    const params = new URLSearchParams(query);
    const codes = params.getAll("code");
    const errors = params.getAll("error");
    const issuers = params.getAll("iss");
    if (params.getAll("state").length !== 1 || params.get("state") !== state ||
        (endpoints.responseIssuer && issuers.length !== 1) ||
        (issuers.length > 0 && (issuers.length !== 1 || issuers[0] !== client.issuer)) ||
        codes.length + errors.length !== 1 || (!codes[0] && !errors[0])) {
      res.writeHead(400).end("Invalid OAuth callback.");
      return;
    }

    received = true;
    if (codes[0]) {
      res.end("Authorization received. Return to the CLI.", () => finish({ code: codes[0] }));
    } else {
      res.end("Authorization was declined. Return to the CLI.", () => finish({
        error: new CliAuthError("access_denied", "OAuth browser authorization was declined."),
      }));
    }
  });
  const cancel = () => finish({ error: timeout.aborted
    ? new CliAuthError("browser_timeout", "The OAuth browser callback timed out.")
    : new CliAuthError("cancelled", "OAuth browser login cancelled.") });
  waitSignal.addEventListener("abort", cancel, { once: true });

  try {
    try {
      waitSignal.throwIfAborted();
      server.listen(0, loopbackHost);
      await once(server, "listening", { signal: waitSignal });
    } catch {
      if (waitSignal.aborted) throw new CliAuthError("cancelled", "OAuth browser login cancelled.");
      throw new CliAuthError("listener_failed", "The OAuth loopback listener could not start.");
    }
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new CliAuthError("listener_failed", "The OAuth loopback listener has no port.");
    }
    redirectUri = `http://${loopbackHost}:${address.port}${loopbackPath}`;
    const authorizationUrl = new URL(endpoints.authorize);
    const fields = clientForm(client, {
      response_type: "code",
      redirect_uri: redirectUri,
      scope: scopes.join(" "),
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    for (const [key, value] of fields) authorizationUrl.searchParams.set(key, value);

    // Wait for either a callback or a launch failure. A host-supplied opener
    // may stay pending while the browser finishes the callback.
    const browserFailure = Promise.resolve().then(() => openBrowser(authorizationUrl.href)).then(
      () => callback,
      () => ({ error: new CliAuthError("browser_open_failed", "The OAuth authorization page could not be opened.") }),
    );
    const result = await Promise.race([callback, browserFailure]);
    if ("error" in result) throw result.error;
    const requestedAt = Date.now();
    const data = await postForm(fetcher, endpoints.token, clientForm(client, {
      grant_type: "authorization_code",
      code: result.code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }), signal);
    return tokenResponse(data, scopes, requestedAt);
  } finally {
    waitSignal.removeEventListener("abort", cancel);
    dispose();
    server.close();
    server.closeAllConnections();
  }
}
