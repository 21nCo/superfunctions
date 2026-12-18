/**
 * `@secfn/core/redaction`: the shared redaction engine core, safe for browsers and servers (no Node built-ins).
 */

export { createRedactionContext, redactText, DEFAULT_MARKER, type RedactionContext, type RedactionContextOptions } from "./context.js";
