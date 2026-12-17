import { fake, type CaseOrigin, type CaseStatus, type HiddenSpec, type RedactionCase, type SafeSpec } from "../schema.js";

const DEV = { repository: "21nCo/superfunctions", ref: "dev@adeb479e0" } as const;
const NEXT = { repository: "21nCo/super-functions.next", ref: "next@325838584" } as const;
const devScanner = (test: string): CaseOrigin => ({ ...DEV, source: "secfn:scanner.test.ts", file: "secfn/core/src/__tests__/scanner.test.ts", test });
const devSize = (test: string): CaseOrigin => ({ ...DEV, source: "secfn:scanner-size.test.ts", file: "secfn/core/src/__tests__/scanner-size.test.ts", test });
const nextScanner = (test: string): CaseOrigin => ({ ...NEXT, source: "secfn:next:scanner.test.ts", file: "secfn/core/src/__tests__/scanner.test.ts", test });
const nextCli = (test: string): CaseOrigin => ({ ...NEXT, source: "secfn:next:cli/run.test.ts", file: "secfn/cli/src/run.test.ts", test });

function secfn(
  id: string, origin: CaseOrigin, status: CaseStatus, input: unknown, hidden: HiddenSpec[], safe: SafeSpec[] = [],
  bounds?: RedactionCase["bounds"],
): RedactionCase {
  return { id: `secfn/${id}`, origin, status, product: "secfn", entry: "secfn.scanner", input, hidden, safe, ...(bounds ? { bounds } : {}) };
}

// Every credential-shaped value is assembled at runtime from obviously fake parts.
const OPENAI = fake("sk-", "test1234567890abcdefghijklmnopqrstuvwxyz");
const OPENAI_2 = fake("sk-", "test0987654321zyxwvutsrqponmlkjihgfedcba");
const AWS = fake("AKIA", "IOSFODNN7EXAMPLE");
const AWS_2 = fake("AKIA", "I44QH8DHBEXAMPLE");
const GITHUB = fake("ghp_", "TestFakeToken0123456789abcdefghijklmnop");
const GENERIC = fake("TestFake", "Key0123456789abcdXYZ==");
const BEGIN = (label: string) => fake("-----BEGIN ", label, "-----");
const END = (label: string) => fake("-----END ", label, "-----");
const PEM_BODY = ["test-private-key-body-line-one", "test-private-key-body-line-two"];
const PGP_BODY = ["test-pgp-armored-body-line-one", "test-pgp-armored-body-line-two"];

export const secfnCases: RedactionCase[] = [
  secfn("openai-key", devScanner("detects default secret rules in content"), "shipped",
    { build: () => `const key = '${OPENAI}';` }, [OPENAI], ["const key"]),
  secfn("aws-key-sarif", devScanner("renders SARIF output"), "shipped", { build: () => AWS }, [AWS]),
  secfn("aws-key-json-omission", devScanner("omits plaintext matches and context from JSON reports"), "shipped",
    { build: () => `aws_access_key_id = ${AWS}` }, [AWS], ["aws_access_key_id"]),
  secfn("size-exact-limit", devSize("bounds reads even for growing files and closes the handle"), "shipped",
    { build: () => `${AWS}\n` }, [AWS], [], { inputLength: 21 }),
  secfn("next-json-never-raw", nextScanner("never serializes the raw matched secret in JSON output"), "intended",
    { build: () => `export const key = '${OPENAI}';` }, [OPENAI]),
  secfn("next-neighboring-snippets", nextScanner("scrubs neighboring findings' secrets out of every context snippet"), "intended",
    { build: () => `const a = '${OPENAI}';\nconst b = '${OPENAI_2}';\n` }, [OPENAI, OPENAI_2], ["const a", "const b"]),
  secfn("next-pem-block", nextScanner("never emits private-key material from a PEM block in any output"), "intended",
    { build: () => `# deploy key\n${BEGIN("PRIVATE KEY")}\n${PEM_BODY.join("\n")}\n${END("PRIVATE KEY")}\nconst after = 1;\n` }, PEM_BODY, ["const after = 1;"]),
  secfn("next-pem-escaped-line", nextScanner("never emits private-key material from a PEM block in any output"), "intended",
    { build: () => `KEY="${[BEGIN("RSA PRIVATE KEY"), ...PEM_BODY, END("RSA PRIVATE KEY")].join("\\n")}"\n` }, PEM_BODY),
  secfn("next-overlap-key-longer", nextScanner("redacts partly overlapping matches whole, whichever match is longer"), "intended",
    { build: () => `api_key=${GENERIC}${fake("postgres:", "//usr:test-pw@hst")}\nconst x = 1;\n` }, [GENERIC, "usr:test-pw@hst"]),
  secfn("next-overlap-url-longer", nextScanner("redacts partly overlapping matches whole, whichever match is longer"), "intended",
    { build: () => `api_key=${GENERIC}${fake("postgres:", "//admin:TestLongPassword123@db.example.com/app")}\nconst x = 1;\n` },
    [GENERIC, "admin:TestLongPassword123", "TestLongPassword123@db.example.com"]),
  secfn("next-pgp-armored-body", nextScanner("never emits a PGP-armored private-key body through a neighboring finding's context"), "intended", {
    build: () => [`aws = ${AWS}`, BEGIN("PGP PRIVATE KEY BLOCK"), ...PGP_BODY, END("PGP PRIVATE KEY BLOCK"), `aws2 = ${AWS_2}`, ""].join("\n"),
  }, [AWS, AWS_2, ...PGP_BODY]),
  secfn("next-cli-json-findings", nextCli("scans a path and emits JSON findings"), "intended",
    { build: () => `const token = '${GITHUB}';\n` }, [GITHUB], ["const token"]),
  secfn("next-cli-private-key", nextCli("keeps baselined and private-key secrets out of JSON output"), "intended",
    { build: () => `${BEGIN("RSA PRIVATE KEY")}\ntest-cli-key-body\n${END("RSA PRIVATE KEY")}\n` }, ["test-cli-key-body"]),
];
