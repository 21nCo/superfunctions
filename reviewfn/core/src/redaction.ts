const keyPattern = /(token|secret|password|authorization|api[-_]?key|cookie)/i;
const credentialMarker = /\b(?:Bearer|token)/;
const whitespaceAndValue = /\s+[A-Za-z0-9._~+\/-]{8,}/;
const textCredentialPattern = new RegExp(`(${credentialMarker.source})${whitespaceAndValue.source}`, "gi");
const displayCredentialPattern = new RegExp(`${credentialMarker.source}(?=(${whitespaceAndValue.source}))`, "gi");
const skCredentialPattern = /\bsk-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;

export function collectSecrets(environment: NodeJS.ProcessEnv, explicit: readonly string[] = []): string[] {
  const values = Object.entries(environment).filter(([key, value]) => keyPattern.test(key) && Boolean(value)).map(([, value]) => value as string);
  return [...new Set([...explicit, ...values])].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length);
}

export function redactText(input: string, secrets: readonly string[]): string {
  let output = input;
  for (const secret of [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)) output = output.split(secret).join("[REDACTED]");
  output = output.replace(textCredentialPattern, "$1 [REDACTED]");
  output = output.replace(skCredentialPattern, "[REDACTED]");
  return output;
}

/** Redact the supported credential forms in public display text, including overlapping matches. */
export function redactDisplayText(input: string): string {
  let output = "";
  let cursor = 0;
  // A value can end with another credential marker. Match each marker in the original text
  // without consuming its value so it can still hide the value that follows it.
  for (const match of input.matchAll(displayCredentialPattern)) {
    const [marker, value] = match;
    const valueStart = match.index + marker.length;
    output += input.slice(cursor, valueStart) + " [REDACTED]";
    cursor = valueStart + value.length;
  }
  return (output + input.slice(cursor)).replace(skCredentialPattern, "[REDACTED]");
}

/** Display literal argv with the same credential patterns as text, including across argument boundaries. */
export function redactArgv(argv: readonly string[]): string[] {
  const line = redactDisplayText(argv.join(" "));
  const argumentsForDisplay = argv.map(redactDisplayText);
  return argumentsForDisplay.join(" ") === line ? argumentsForDisplay : [line];
}

/** Redact JSON values and keys without corrupting JSON syntax. Exact scalar credentials become redaction strings. */
export function redactJson<T>(input: T, secrets: readonly string[]): T {
  if ((input === null || typeof input === "number" || typeof input === "boolean") && secrets.some(secret => secret && secret === String(input))) return "[REDACTED]" as T;
  if (typeof input === "string") return redactText(input, secrets) as T;
  if (Array.isArray(input)) return input.map(value => redactJson(value, secrets)) as T;
  if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([key, value]) => [redactText(key, secrets), redactJson(value, secrets)])) as T;
  return input;
}
