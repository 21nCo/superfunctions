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
// Self-describing made-up values, as the repository's fixture rule asks for. A marker is a whole word, so
// `contestwinner` and `testament` do not read as fake.
const FAKE_WORDS = /(?<![a-z])(?:test|fake|dummy|example|sample|placeholder|redacted|changeme|change-me|mock|stub|fixture|xxxx|your|not[-_]?a[-_]?real|invalid|demo)(?![a-z])/i;
const SCHEME = /^(?:bearer|basic|digest|token|dpop|negotiate|ntlm|aws4-hmac-sha256)$/i;
// Code a case file quotes as scanner input (`token: string`, `apiKey: process.env.API_KEY`): an unquoted type or
// environment reference, not a literal credential.
const CODE_VALUE = /^(?:string|number|boolean|unknown|any|null|undefined|true|false|Record|Array|process\.env\.[\w$]+)$/;
// A token that is itself an assignment (`username=`), not a credential after a scheme word; base64 padding (`abc==`) is not.
const ASSIGNMENT_TOKEN = /^[A-Za-z_][\w-]{0,63}=(?!=)/;
// A token that may instead be a base64 credential with one `=` pad, when it ends its value: whole groups of four, with
// a last character that one pad allows. An empty parameter (`username=`, `realm=`) does not have that form.
const PADDED_TOKEN = /^(?:[\w-]{4})*[\w-]{2}[AEIMQUYcgkosw048]=$/;
// Schemes whose credentials are a parameter list, so a trailing `=` is always an empty parameter (`Digest network=`).
const PARAMETER_SCHEME = /^(?:digest|aws4-hmac-sha256)$/i;
const VALUE = String.raw`[^\s"'\x60,;&|()<>{}[\]\\]{1,200}`;
const ASSIGNMENT = new RegExp(String.raw`([A-Za-z_][\w-]{0,63})["']?[ \t]{0,4}[:=](?!=)[ \t]{0,4}(["'\x60]?)(${VALUE})?(\(?)`, "g");
const NEXT_TOKEN = new RegExp(String.raw`^[ \t]+(${VALUE})([ \t]*=(?!=))?`);
const MIN_LENGTH = 6;
const MAX_QUOTED = 500;

export function isSecretName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((word) => word !== "key" && (SECRET_NAME_WORDS.has(word) || FUSED_SECRET.test(word)))) return true;
  return words.includes("key") && !words.some((word) => NON_CREDENTIAL_KEY_WORDS.has(word));
}

/** Whether a value under a credential name would read as a real credential; `code` allows an unquoted type or env reference. */
function isCredentialValue(value: string, code: boolean): boolean {
  // Text from `${` on is assembled at runtime; an unquoted value stops at its brace and keeps the `$`.
  const literal = value.split("${")[0].replace(/\$$/, "");
  return literal.length >= MIN_LENGTH && !(code && CODE_VALUE.test(literal)) && !FAKE_WORDS.test(literal);
}

/** The quoted value starting at `start`, up to its unescaped closing quote or the line end. */
function quotedValue(text: string, start: number, quote: string): string {
  let index = start;
  while (index < text.length && index - start < MAX_QUOTED && text[index] !== quote && text[index] !== "\n") index += text[index] === "\\" ? 2 : 1;
  return text.slice(start, Math.min(index, text.length));
}

/** Whether nothing follows `end` in its line or quoted value; `continues` says that more of the value follows the text. */
function endsValue(text: string, end: number, quote: string, continues: boolean): boolean {
  const rest = text.slice(end).replace(/^[ \t]+/, "");
  if (rest === "") return !continues;
  return /^[\r\n]/.test(rest) || (quote !== "" && rest.startsWith(quote));
}

/**
 * Names of the `name=value` and `name: value` assignments in one string whose value is a credential-shaped
 * literal. A quoted value is read whole, escapes included. The value of an assignment that is not reported is
 * scanned again, so an assignment inside it (a URL's query after `https:`, a JSON value after `"value":`) is
 * checked too; a reported value is skipped, so no part of it is printed as a name. `continues` says that runtime
 * assembly adds to the text, so an `=` at its end starts a value and is not base64 padding.
 */
export function credentialAssignments(text: string, continues = false): string[] {
  const found: string[] = [];
  const pattern = new RegExp(ASSIGNMENT.source, "g");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [whole, name, quote, bare = "", call] = match;
    const valueStart = match.index + whole.length - call.length - bare.length;
    pattern.lastIndex = valueStart;
    // Only an unquoted value is code: `password=read()` is a call, `password="opaque(pass)"` a literal.
    if ((call && quote === "") || !isSecretName(name)) continue;
    const quoted = quote === "" ? undefined : quotedValue(text, valueStart, quote);
    const raw = quoted ?? bare;
    const valueEnd = valueStart + raw.length;
    const [first, ...rest] = raw.split(/[ \t]+/);
    let value = raw;
    if (SCHEME.test(first)) {
      // A scheme word is not the credential; the token after it is, unless that token is an assignment of its own.
      const next = quoted === undefined ? NEXT_TOKEN.exec(text.slice(valueEnd)) : undefined;
      const token = quoted === undefined ? next?.[1] : rest[0];
      if (token === undefined || next?.[2]) continue;
      const tokenEnd = quoted === undefined ? valueEnd + next![0].length : valueStart + raw.indexOf(token, first.length) + token.length;
      const padded = !PARAMETER_SCHEME.test(first) && PADDED_TOKEN.test(token) && endsValue(text, tokenEnd, quote, continues);
      if (ASSIGNMENT_TOKEN.test(token) && !padded) continue;
      value = quoted === undefined ? token : rest.join(" ");
    }
    if (isCredentialValue(value, quoted === undefined)) {
      found.push(name);
      pattern.lastIndex = Math.max(valueEnd, valueStart + 1);
    }
  }
  return found;
}

/** The tag of the template a part belongs to, if it has one. */
function templateTag(node: ts.Node): ts.Expression | undefined {
  let template: ts.Node = node;
  if (ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) template = node.parent.parent;
  else if (ts.isTemplateHead(node)) template = node.parent;
  return ts.isTaggedTemplateExpression(template.parent) ? template.parent.tag : undefined;
}

/** Whether a node only wraps an expression without changing its value: parentheses, a type assertion, `satisfies` or `!`. */
function isWrapper(node: ts.Node): node is ts.ParenthesizedExpression | ts.AssertionExpression | ts.SatisfiesExpression | ts.NonNullExpression {
  return ts.isParenthesizedExpression(node) || ts.isAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node);
}

function unwrap(node: ts.Expression): ts.Expression {
  return isWrapper(node) ? unwrap(node.expression) : node;
}

/** Whether a tag is the built-in `String.raw`, also when written `String["raw"]` or wrapped, as in `(String).raw`. */
function isStringRaw(tag: ts.Expression): boolean {
  const access = unwrap(tag);
  if (!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) return false;
  const member = ts.isPropertyAccessExpression(access) ? access.name.text : startText(access.argumentExpression);
  const receiver = unwrap(access.expression);
  return member === "raw" && ts.isIdentifier(receiver) && receiver.text === "String";
}

function isPlus(node: ts.Node): node is ts.BinaryExpression {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
}

function isFakeCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "fake";
}

/** The expression joined after a literal at runtime: the next `+` operand or the next `fake(…)` argument. */
function nextPart(node: ts.Node): ts.Expression | undefined {
  const { parent } = node;
  if (isPlus(parent)) return parent.left === node ? parent.right : nextPart(parent);
  if (isFakeCall(parent)) return parent.arguments[parent.arguments.indexOf(node as ts.Expression) + 1] ?? nextPart(parent);
  const joins = isWrapper(parent) || ts.isTemplateExpression(parent) || (ts.isTemplateSpan(parent) && parent.literal === node);
  return joins ? nextPart(parent) : undefined;
}

/** The literal text a joined part starts with, or "" when it starts with a runtime value. */
function startText(part: ts.Expression): string {
  const node = unwrap(part);
  if (isPlus(node)) return startText(node.left);
  if (isFakeCall(node) && node.arguments.length > 0) return startText(node.arguments[0]);
  if (ts.isTemplateExpression(node)) return node.head.text;
  return ts.isStringLiteralLike(node) ? node.text : "";
}

/** Whether a literal's last value goes on in the next part: a `${…}`, or a joined part that does not start with whitespace. */
function continuesValue(node: ts.Node): boolean {
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) return true;
  const next = nextPart(node);
  return next !== undefined && !/^\s/.test(startText(next));
}

/** The texts a literal can produce: `String.raw` reads the raw text, and another tag may read the cooked or the raw one. */
function literalTexts(node: ts.Node): string[] {
  if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
    const tag = templateTag(node);
    const raw = node.rawText ?? node.text;
    if (tag === undefined) return [node.text];
    return isStringRaw(tag) || raw === node.text ? [raw] : [node.text, raw];
  }
  return ts.isStringLiteral(node) ? [node.text] : [];
}

/** Credential-shaped literals in one TypeScript case file, by line. */
export function findSecretLiterals(fileName: string, source: string): SecretLiteral[] {
  const found: SecretLiteral[] = [];
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  // A field value already reported is not scanned again, so no part of it is printed as a name.
  const reported = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    const [names = [], rawNames = []] = reported.has(node) ? [] : literalTexts(node).map((text) => credentialAssignments(text, continuesValue(node)));
    // A name found in both texts of a tagged template is one finding.
    for (const name of [...names, ...rawNames.filter((rawName) => !names.includes(rawName))]) {
      found.push({ line: lineOf(node), rule: "credential-assignment", name });
    }
    // A credential-named field holding a string literal: `{ password: "…" }`.
    if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.initializer)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : undefined;
      if (name !== undefined && isSecretName(name) && isCredentialValue(node.initializer.text, false)) {
        found.push({ line: lineOf(node), rule: "credential-assignment", name });
        reported.add(node.initializer);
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
