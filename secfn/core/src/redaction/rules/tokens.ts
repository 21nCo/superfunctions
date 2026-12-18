/**
 * Provider tokens: credentials recognizable by their own format, whatever name (if any) they are written under.
 * The detection rules of SecFn's scanner (`secfn/core/src/scanner/rules.ts`), without its entropy filter, since a
 * redactor hides a low-entropy look-alike rather than reports it, plus the provider prefixes nos detects.
 */

import type { Work } from "../work.js";
import type { Finding } from "./keys.js";

/**
 * Each pattern's first group (or the whole match) is the credential. A token starts only where no character of its own
 * alphabet precedes it (a look-behind, not `\b`), so a run of repeated prefixes (`xoxb-xoxb-…`) is read once, not
 * once per prefix: every pattern is linear in the text.
 */
const TOKEN_PATTERNS: readonly RegExp[] = [
  // AWS access key IDs (long-term and temporary).
  /(?<![A-Za-z0-9])((?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9])/g,
  // An AWS secret access key under its own name.
  /aws[_-]?secret[_-]?access[_-]?key[ \t]*[=:][ \t]*['"]?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
  // GitHub tokens and fine-grained personal access tokens.
  /(?<![A-Za-z0-9_])(gh[pousr]_[A-Za-z0-9_]{16,255})(?![A-Za-z0-9_])/g,
  /(?<![A-Za-z0-9_])(github_pat_[A-Za-z0-9_]{22,255})(?![A-Za-z0-9_])/g,
  // OpenAI and Anthropic style keys (ReviewFn's display pattern takes 8 characters after `sk-`).
  /(?<![A-Za-z0-9_-])(sk-[A-Za-z0-9_-]{8,})/g,
  // Stripe secret and restricted keys, and Stripe-format webhook signing secrets (`value=whsec_…` too: `=` before the
  // prefix is an assignment, and a match never starts inside another, so the scan stays linear).
  /(?<![A-Za-z0-9_])((?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,})/g,
  /(?<![A-Za-z0-9_+/])(whsec_[A-Za-z0-9+/=]{16,})/g,
  // Slack tokens.
  /(?<![A-Za-z0-9-])(xox[abposr]-[A-Za-z0-9-]{10,})/g,
  // Google OAuth access tokens and API keys.
  /(?<![A-Za-z0-9_.-])(ya29\.[A-Za-z0-9_.-]{20,})/g,
  /(?<![A-Za-z0-9_-])(AIza[0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])/g,
  // GitLab and npm tokens.
  /(?<![A-Za-z0-9_-])(glpat-[A-Za-z0-9_-]{20,})/g,
  /(?<![A-Za-z0-9_])(npm_[A-Za-z0-9]{36})(?![A-Za-z0-9_])/g,
  // JSON Web Tokens (header and payload both JSON objects).
  /(?<![A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)/g,
];

/** Every provider token in text. */
export function tokenFindings(text: string, work: Work): Finding[] {
  const found: Finding[] = [];
  for (const pattern of TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    work.step(text.length);
    for (const match of text.matchAll(pattern)) {
      const value = match[1] ?? match[0];
      const start = match.index! + match[0].lastIndexOf(value);
      found.push({ span: [start, start + value.length], capture: true });
    }
  }
  return found;
}
