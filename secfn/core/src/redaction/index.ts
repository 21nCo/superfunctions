/**
 * The shared redaction engine core, safe for browsers and servers (no Node built-ins).
 */

export { createRedactionContext, redactText, DEFAULT_MARKER, type RedactionContext, type RedactionContextOptions } from "./context.js";
export { RedactionSourceError } from "./http/headers.js";
