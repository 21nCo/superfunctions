import ts from "typescript";

import { createSecurityScanner } from "../../src/scanner/scanner.js";

/**
 * Committed literals in a case file that a secret scanner would flag. Two checks run:
 *
 * - the `@secfn/core` scanner over the file's text, for real credential formats;
 * - a generic credential-assignment check over every string literal: a credential-named field or
 *   `name=value` / `name: value` assignment whose literal value is not obviously fake. Generic password
 *   detectors flag such values whatever they say, so a made-up value either reads as fake (`test-…`)
 *   or is assembled at runtime (`fake("pwd-", "private")`, `${…}`), which keeps the case input the same.
 */
/** A flagged literal, by line and the field or rule name; the value itself is never reported. */
export interface SecretLiteral {
  line: number;
  rule: "scanner" | "credential-assignment";
  name: string;
}

// Words in a field or key name that make its literal value a credential.
const SECRET_NAME_WORDS = new Set(["token", "tokens", "secret", "secrets", "password", "passwords", "passwd", "pwd", "pass",
  "passphrase", "key", "apikey", "privatekey", "accesskey", "secretkey", "signingkey", "clientsecret", "auth", "authorization",
  "credential", "credentials", "signature", "bearer", "jwt", "cookie"]);
// Credential words often fused into one word (PGPASSWORD, accesstoken, dbsecret).
const FUSED_SECRET = /password|passwd|secret|token|credential|apikey|privatekey|pwd$/;
// `key` names that hold data, not credentials (cacheKey, publicKey, keyId).
const NON_CREDENTIAL_KEY_WORDS = new Set(["cache", "public", "idempotency", "sort", "partition", "primary", "foreign", "object",
  "storage", "id", "ids", "row", "map", "lookup", "dedupe", "hash", "group", "column", "field", "item", "list", "query", "route",
  "path", "event", "message", "index", "lock", "file", "bucket", "name", "type", "value", "values"]);
// Self-describing made-up values, as the repository's fixture rule asks for.
// A fake word starts a word, so `contestwinner` does not read as fake.
const FAKE_WORDS = /(?<![a-z])(?:test|fake|dummy|example|sample|placeholder|redacted|changeme|change-me|mock|stub|fixture|xxxx|your[-_]|not[-_]?a[-_]?real|invalid|demo)/i;
const SCHEME = /^(?:bearer|basic|digest|token|dpop|negotiate|ntlm|aws4-hmac-sha256)$/i;
// Code a case file quotes as scanner input: a type or an environment reference, not a literal credential.
const CODE_VALUE = /^(?:string|number|boolean|unknown|any|null|undefined|true|false|Record|Array|process\.env\.[\w$]+)$/;
// A token that is itself an assignment (`username=`), not a credential after a scheme word; base64 padding (`abc==`) is not.
const ASSIGNMENT_TOKEN = /^[A-Za-z_][\w-]{0,63}=(?!=)/;
const VALUE = String.raw`[^\s"'\x60,;&|()<>{}[\]\\]{1,200}`;
const ASSIGNMENT = new RegExp(String.raw`([A-Za-z_][\w-]{0,63})["']?[ \t]{0,4}[:=](?!=)[ \t]{0,4}["'\x60]?(${VALUE})(\(?)`, "g");
const NEXT_TOKEN = new RegExp(String.raw`^[ \t]+(${VALUE})([ \t]*=(?!=))?`);
const MIN_LENGTH = 6;

export function isSecretName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((word) => word !== "key" && (SECRET_NAME_WORDS.has(word) || FUSED_SECRET.test(word)))) return true;
  return words.includes("key") && !words.some((word) => NON_CREDENTIAL_KEY_WORDS.has(word));
}

/** The committed part of a value under a credential name, when it would read as a real credential. */
function credentialLiteral(value: string): string | undefined {
  // Text from `${` on is assembled at runtime; the value pattern stops at its brace and keeps the `$`.
  const literal = value.split("${")[0].replace(/\$$/, "");
  return literal.length >= MIN_LENGTH && !CODE_VALUE.test(literal) && !FAKE_WORDS.test(literal) ? literal : undefined;
}

/**
 * Names of the `name=value` and `name: value` assignments in one string whose value is a credential-shaped
 * literal. Each value is scanned again, so an assignment inside another one's value (a URL's query after
 * `https:`, a JSON value after `"value":`) is checked too.
 */
export function credentialAssignments(text: string): string[] {
  const found: string[] = [];
  const pattern = new RegExp(ASSIGNMENT.source, "g");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [whole, name, first, call] = match;
    const end = match.index + whole.length;
    pattern.lastIndex = end - call.length - first.length;
    if (call || !isSecretName(name)) continue;
    let value = first;
    if (SCHEME.test(first)) {
      // A scheme word is not the credential; the token after it is, unless that token is an assignment of its own.
      const next = NEXT_TOKEN.exec(text.slice(end));
      if (!next || next[2] || ASSIGNMENT_TOKEN.test(next[1])) continue;
      value = next[1];
    }
    if (credentialLiteral(value) !== undefined) found.push(name);
  }
  return found;
}

const literalText = (node: ts.Node): string | undefined =>
  ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.text : undefined;

/** Credential-shaped literals in one TypeScript case file, by line. */
export function findSecretLiterals(fileName: string, source: string): SecretLiteral[] {
  const found: SecretLiteral[] = [];
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const visit = (node: ts.Node): void => {
    const text = literalText(node);
    if (text !== undefined) {
      for (const name of credentialAssignments(text)) found.push({ line: lineOf(node), rule: "credential-assignment", name });
    }
    // A credential-named field holding a string literal: `{ password: "…" }`.
    if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.initializer)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : undefined;
      if (name !== undefined && isSecretName(name) && credentialLiteral(node.initializer.text) !== undefined) {
        found.push({ line: lineOf(node), rule: "credential-assignment", name });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  for (const finding of createSecurityScanner().scanContent(source, { path: fileName })) {
    found.push({ line: finding.line, rule: "scanner", name: finding.ruleId });
  }
  return found;
}
