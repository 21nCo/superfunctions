import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const docs = new URL("../content/docs/", import.meta.url);
const read = (path) => readFileSync(new URL(path, docs), "utf8");
const codeBlocks = (markdown) => [...markdown.matchAll(/^```ts\b[^\n]*\n([\s\S]*?)^```$/gm)].map((match) => match[1]);
const parse = (code) => ts.createSourceFile("block.ts", code, ts.ScriptTarget.Latest, true);

const changedPages = [
  "adapters/index.md",
  "adapters/mail/index.md",
  "adapters/mail/sendfn.md",
  "plugins/email-otp.md",
];

/** Every documented `AuthFnDeliveryRequest`, on any page, with its field names. */
const documentedRequests = readdirSync(docs, { recursive: true })
  .filter((path) => path.endsWith(".md"))
  .flatMap((path) => codeBlocks(read(path)).flatMap((code) => parse(code).statements
    .filter((node) => ts.isInterfaceDeclaration(node) && node.name.text === "AuthFnDeliveryRequest")
    .map((node) => ({ path: path.replaceAll("\\", "/"), fields: node.members.map((member) => member.name?.getText()) }))));

test("SendFn is the first mail adapter and shows the provider list", () => {
  const { pages } = JSON.parse(read("adapters/mail/meta.json"));
  assert.deepEqual(pages.slice(0, 2), ["index", "sendfn"]);

  const firstRow = read("adapters/mail/index.md").match(/^\| --- \| --- \|\n(.*)$/m)?.[1];
  assert.match(firstRow ?? "", /\(\.\/sendfn\)/);

  const code = codeBlocks(read("adapters/mail/sendfn.md")).join("\n");
  assert.match(code, /createSendFnDeliveryProvider\(/);
  assert.match(code, /emailProviders: \[\s*cloudflareEmailAdapter\([\s\S]*?resendAdapter\(/);
});

test("every documented delivery request lists its own and its inherited fields", () => {
  assert.deepEqual(documentedRequests.map(({ path }) => path).sort(), ["adapters/mail/index.md", "plugins/email-otp.md"]);
  for (const { path, fields } of documentedRequests) {
    for (const field of [
      "channel", "challengeId", "purpose", "email", "code", "metadata",
      "kind", "to", "userId", "subject", "text", "html",
    ]) assert.ok(fields.includes(field), `${path} does not list ${field}`);
  }
});

test("the message resolver and its import are documented", () => {
  const page = read("plugins/email-otp.md");
  assert.match(page, /pluginRuntime\.emailOtp\.message/);
  assert.match(page, /import type \{ AuthFnDeliveryMessageResolver \} from 'authfn';/);
});

for (const path of changedPages) {
  test(`every ts block on ${path} parses`, () => {
    for (const code of codeBlocks(read(path))) {
      const errors = parse(code).parseDiagnostics.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n"));
      assert.deepEqual(errors, [], code);
    }
  });
}
