import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const docs = new URL("../content/docs/", import.meta.url);
const read = (path) => readFileSync(new URL(path, docs), "utf8").replaceAll("\r\n", "\n");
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

test("the Worker setup requires verifying the sender domain with both providers", () => {
  const setup = read("adapters/mail/sendfn.md").split("## Cloudflare Email first, Resend as the fallback\n")[1] ?? "";
  const beforeExample = setup.split("\n```ts")[0];
  assert.match(beforeExample, /[Vv]erify the sender domain in `email\.from` with both Cloudflare Email and Resend/);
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

test("the Cloudflare recipient plan restriction does not trigger Resend fallback", () => {
  const section = read("adapters/mail/sendfn.md").split("## When the fallback is used\n")[1]?.split("\n## ")[0] ?? "";
  assert.match(section, /Workers Free[^\n]*only[^\n]*verified destination addresses[^\n]*other recipients[^\n]*Workers Paid/);
  assert.match(section, /`E_RECIPIENT_PLAN_RESTRICTED`[^\n]*SendFn does not try Resend/);
});

test("the database-backed SendFn setup includes its peers, database and sender config", () => {
  const section = read("adapters/mail/sendfn.md").split("## Store what was sent\n")[1]?.split("\n## ")[0] ?? "";
  assert.match(section, /npm install sendfn @superfunctions\/db@[^\s`]+ zod@[^\s`]+/);
  assert.match(section, /add `database`/);
  assert.match(section, /email: \{ fromEmail: 'auth@acme\.example', fromName: 'AcmeApp' \}/);
});

test("the database-backed SendFn setup requires its schema before switching", () => {
  const section = read("adapters/mail/sendfn.md").split("## Store what was sent\n")[1]?.split("\n## ")[0] ?? "";
  assert.match(section, /Before switching[^\n]*apply the schema returned by `getSchema\(\)` from `sendfn` to the configured database/);
  assert.match(section, /\]\(https:\/\/sendfn\.com\/docs\/persistence-and-events#tables\)/);
});

test("both resolver guides require delivery providers to use the resolved copy", () => {
  const sections = [
    read("adapters/mail/index.md").split("## Templating\n")[1]?.split("\n## ")[0],
    read("plugins/email-otp.md").split("### Message resolver\n")[1]?.split("\n## ")[0],
  ];
  for (const section of sections) {
    assert.match(section ?? "", /provider must use the request's `subject`, `text` and `html`/);
  }
});

test("the password reset resolver documents the reset-password purpose", () => {
  assert.match(read("plugins/email-otp.md"), /`pluginRuntime\.password\.otp\.message`[^\n]*handles? `reset-password`/);
});

test("the Worker setup names sendfn 0.1.0 or later for emailProviders and drops build from source", () => {
  const page = read("adapters/mail/sendfn.md");
  const section = page.split("## Cloudflare Email first, Resend as the fallback\n")[1]?.split("\n## ")[0] ?? "";
  assert.match(section, /`emailProviders`[^\n]*`sendfn` 0\.1\.0\b[^\n]*or later/);
  assert.doesNotMatch(page, /build from source/i);
  assert.doesNotMatch(page, /after 0\.0\.8\b/i);
});

for (const path of changedPages) {
  test(`every ts block on ${path} parses`, () => {
    for (const code of codeBlocks(read(path))) {
      const errors = parse(code).parseDiagnostics.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n"));
      assert.deepEqual(errors, [], code);
    }
  });
}
