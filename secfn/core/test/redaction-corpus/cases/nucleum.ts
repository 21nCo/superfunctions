import { fake, type HiddenSpec, type RedactionCase, type SafeSpec } from "../schema.js";

/**
 * Nucleum PostHog capture (TIDY-712 card acceptance). The candidate `07b67ce2a`, its earlier repairs and its local
 * suite are not reachable here, so every case is rebuilt from the card and is `intended`; the Nucleum migration
 * reconciles them. No Nucleum implementation runs here, so these cases have no floor. Consent gating, route, replay
 * and autocapture policy, and project-token handling stay with Nucleum.
 */
const ORIGIN = { source: "nucleum:TIDY-712", repository: "21nCo/nucleum", ref: "07b67ce2a", card: "TIDY-712", reconstructed: true } as const;

function nucleum(id: string, input: unknown, hidden: HiddenSpec[], safe: SafeSpec[]): RedactionCase {
  return { id: `nucleum/${id}`, origin: ORIGIN, status: "intended", product: "nucleum", entry: "nucleum.captureEvent", input, hidden, safe };
}

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const event = (properties: Record<string, unknown>) => ({ event: "$pageview", properties: { $host: "app.example.test", ...properties } });

export const nucleumCases: RedactionCase[] = [
  nucleum("public-link-fragment", event({ $current_url: "https://app.example.test/share/doc-42#key=test-public-link-fragment" }),
    ["test-public-link-fragment"], ["https://app.example.test/share/doc-42", { path: "properties.$host" }]),
  nucleum("oauth-code-state", event({ $current_url: "https://app.example.test/oauth/callback?code=test-oauth-code-value&state=test-oauth-state-value&provider=github" }),
    ["test-oauth-code-value", "test-oauth-state-value"], ["provider=github", "/oauth/callback"]),
  nucleum("access-session-token", event({ $current_url: "https://app.example.test/home?access_token=test-access-token-value&session_token=test-session-token-value&tab=inbox" }),
    ["test-access-token-value", "test-session-token-value"], ["tab=inbox"]),
  nucleum("relative-redirect", event({ $pathname: "/login?next=/share/doc-7?token=test-relative-redirect-token", $referrer: "/signup" }),
    ["test-relative-redirect-token"], ["/share/doc-7", { path: "properties.$referrer" }]),
  nucleum("encoded-redirect", event({ $current_url: "https://app.example.test/login?next=%2Fshare%3Ftoken%3Dtest-encoded-once%26mode%3Dview&back=%252Fshare%253Ftoken%253Dtest-encoded-twice" }),
    ["test-encoded-once", "test-encoded-twice"], ["%26mode%3Dview"]),
  nucleum("look-alikes", event({ $current_url: "https://app.example.test/review?code_review=open&state_name=California&tokenizer=word&session_count=3" }),
    [], ["code_review=open", "state_name=California", "tokenizer=word", "session_count=3"]),
  nucleum("error-message", { event: "$exception", properties: { $exception_message: "fetch failed for https://api.example.test/v1/me?access_token=test-error-access-token (status 401)", $exception_type: "TypeError" } },
    ["test-error-access-token"], ["fetch failed for https://api.example.test/v1/me", "(status 401)", { path: "properties.$exception_type" }]),
  nucleum("basic-bare", { build: () => event({ debug_header: `Basic ${base64(fake("test-user", ":", "test-password"))}` }) },
    [base64(fake("test-user", ":", "test-password"))], [{ path: "properties.$host" }]),
  nucleum("basic-decoded", { build: () => event({ $exception_message: `upstream rejected credentials ${fake("test-user", ":", "test-password")} for /sync` }) },
    [fake("test-user", ":", "test-password")], ["upstream rejected credentials", "for /sync"]),
  nucleum("bearer-bare", { build: () => event({ debug_header: `Bearer ${fake("test-api", "-token")}` }) },
    [fake("test-api", "-token")], [{ path: "properties.$host" }]),
  nucleum("bearer-decoded", { build: () => event({ $exception_message: `request with bearer ${fake("test-decoded", "-bearer-value")} expired`, $exception_type: "AuthError" }) },
    [fake("test-decoded", "-bearer-value")], ["request with bearer", "expired", { path: "properties.$exception_type" }]),
];
