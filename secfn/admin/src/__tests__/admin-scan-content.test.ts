import { createSecFnServer } from "@secfn/server";
import {
  AdminError,
  createAdminCapabilityAdapter,
  createAdminDispatcher,
  createAdminRegistry,
  MemoryAdminAuditSink,
  MemoryAdminIdempotencyStore,
  type AdminCapabilityAdapter,
} from "@superfunctions/admin";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { describe, expect, it, vi } from "vitest";
import { createSecFnAdminAdapter, createSecFnDomainAdminService, secFnAdminCapability, type ScanContentInput } from "../index.js";

const operationId = "secfn.scanner.scan-content";
const context = {
  scope: { installationId: "installation_1", workspaceId: "workspace_1", projectId: "project_1" },
  actor: { id: "operator_1", type: "user" as const, permissions: ["*"] },
  requestId: "request_1",
  correlationId: "correlation_1",
  source: "console" as const,
  idempotencyKey: "idempotency_1",
};

const githubToken = "ghp_" + "abcdefghijklmnopqrstuvwxyz1234567890";
const openaiKey = "sk-" + "test-example-openai-key-value";
const keyMarker = (edge: "BEGIN" | "END") => `-----${edge} ` + "PRIVATE KEY-----";
const keyBody = ["test-private-key-body-1", "test-private-key-body-2"];
const input = {
  content: [
    "// settings",
    `const first = "${githubToken}";`,
    `const second = "${openaiKey}";`,
    keyMarker("BEGIN"),
    `Comment: example ${keyMarker("END")}`,
    ...keyBody,
    keyMarker("END"),
    "// end",
  ].join("\n"),
  path: "/srv/app/config.ts",
  displayPath: "config.ts",
};
const rawText = [githubToken, openaiKey, ...input.content.split("\n")];
const locations = [
  { ruleId: "secret.github_token", file: "config.ts", line: 2, column: 16, redactedMatch: "ghp_...7890" },
  { ruleId: "secret.openai_key", file: "config.ts", line: 3, column: 17, redactedMatch: "sk-t...alue" },
  { ruleId: "secret.private_key", file: "config.ts", line: 4, column: 1, redactedMatch: "----...----" },
];

type ScanData = { accepted: boolean; findings: Array<Record<string, unknown>>; findingCount: number };
type Finding = ReturnType<ReturnType<typeof createSecFnServer>["scanner"]["scanContent"]>[number];

// The scanner of these tests leaves the whole submitted text in every context,
// as a custom rule can.
function scanServer(change: (finding: Finding) => Finding = (finding) => ({ ...finding, context: input.content })) {
  const server = createSecFnServer({
    db: memoryAdapter(),
    encryption: { masterKey: "secfn-admin-scan-test-master-key" },
  });
  const scan = server.scanner.scanContent.bind(server.scanner);
  server.scanner.scanContent = (content, target) => scan(content, target).map(change);
  return server;
}

function scanService(server = scanServer()) {
  return createSecFnDomainAdminService({ server: async () => server, scope: async () => ({ tenantId: "project_1" }) });
}

// Dispatches one scan twice and returns everything a caller, the store and the audit trail receive.
async function dispatchScan(
  adapter: AdminCapabilityAdapter,
  policy?: Parameters<typeof createAdminDispatcher>[0]["policy"],
) {
  const idempotency = new MemoryAdminIdempotencyStore();
  const complete = vi.spyOn(idempotency, "complete");
  const audit = new MemoryAdminAuditSink();
  const dispatcher = createAdminDispatcher({
    registry: createAdminRegistry({ adapters: [adapter], enabledModules: ["secfn"] }),
    audit,
    idempotency,
    policy,
  });
  const request = { operationId, input, context };
  const result = await dispatcher.dispatch(request);
  const replay = await dispatcher.dispatch(request);
  return { result, replay, stored: complete.mock.calls.map(([, record]) => record), audit: audit.events };
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}

function expectNoRawText(value: unknown) {
  for (const string of strings(value)) {
    for (const raw of rawText) expect(string).not.toContain(raw);
  }
}

function expectListedFields(data: ScanData) {
  expect(data).toMatchObject({ accepted: true, findingCount: 3 });
  expect([...data.findings].sort((a, b) => Number(a.line) - Number(b.line))).toMatchObject(locations);
  for (const finding of data.findings) {
    expect(finding.context).toBe("[REDACTED]");
    expect(Object.keys(finding).sort()).toEqual([
      "column", "context", "file", "fingerprint", "id", "line", "message", "redactedMatch", "ruleId", "ruleName", "severity",
    ]);
  }
}

describe("secfn.scanner.scan-content", () => {
  it.each<[string, (finding: Finding) => Finding]>([
    ["the raw text as context", (finding) => ({ ...finding, context: input.content })],
    ["reformatted raw text as context", (finding) => ({ ...finding, context: input.content.replace(/^/gm, "> ") })],
    ["no match", ({ match: _match, ...finding }) => ({ ...finding, context: input.content })],
    ["no context", ({ context: _context, ...finding }) => finding],
    ["raw text in metadata", (finding) => ({ ...finding, metadata: { original: input.content } })],
  ])("returns only the listed fields from a direct call when a finding has %s", async (_name, change) => {
    const result = await scanService(scanServer(change)).scanContent(input, context);

    expectListedFields(result.data as ScanData);
    expectNoRawText(result);
  });

  it.each([
    ["the exported manifest", () => secFnAdminCapability],
    ["the manifest of the domain adapter", () => createSecFnAdminAdapter(scanService()).manifest],
  ])("masks the scanner's findings when a program binds its own handler to %s", async (_name, manifest) => {
    const server = scanServer();
    const adapter = createAdminCapabilityAdapter(manifest(), {
      ...createSecFnAdminAdapter(scanService(server)).handlers,
      [operationId]: async (request) => {
        const { content, path, displayPath } = request.input as ScanContentInput;
        const findings = server.scanner.scanContent(content, { path, displayPath });
        expect(findings[0]).toMatchObject({ match: expect.any(String), context: input.content });
        return { accepted: true, findings, findingCount: findings.length };
      },
    });
    const scan = await dispatchScan(adapter);

    expect(scan.stored).toHaveLength(1);
    expect(scan.replay).toMatchObject({ ok: true, meta: { idempotencyReplay: true } });
    for (const response of [scan.result, scan.replay, scan.stored[0]?.result]) {
      const { data } = response as { data: ScanData };
      expect(data).toMatchObject({ accepted: true, findingCount: 3 });
      expect([...data.findings].sort((a, b) => Number(a.line) - Number(b.line))).toMatchObject(
        locations.map((location) => ({ ...location, match: "[REDACTED]", context: "[REDACTED]" })),
      );
    }
    expectNoRawText(scan);
  });

  it.each(["domain", "custom"] as const)("returns, stores and replays only the listed fields of a %s service", async (kind) => {
    const service = scanService();
    if (kind === "custom") {
      const { data } = await service.scanContent(input, context);
      service.scanContent = async () => ({
        ok: true,
        data: { ...data, findings: (data as ScanData).findings.map((finding) => ({
          ...finding, context: input.content, match: githubToken, metadata: { original: keyBody[0] },
        })) },
        meta: { context: input.content, match: githubToken },
      });
    }
    const scan = await dispatchScan(createSecFnAdminAdapter(service));

    expect(scan.stored).toHaveLength(1);
    expect(scan.replay).toMatchObject({ meta: { idempotencyReplay: true } });
    for (const response of [scan.result, scan.replay, scan.stored[0]?.result]) {
      expectListedFields((response as { data: ScanData }).data);
    }
    expectNoRawText(scan);
  });

  it("masks policy context in the audit trail and the stored result", async () => {
    const scan = await dispatchScan(createSecFnAdminAdapter(scanService()), {
      authorize: () => ({ allowed: true, metadata: { context: input.content } }),
    });

    expect(scan.audit).toContainEqual(expect.objectContaining({ outcome: "succeeded", metadata: { context: "[REDACTED]" } }));
    expect(scan.stored).toMatchObject([{ audit: { metadata: { context: "[REDACTED]" } } }]);
    expectNoRawText(scan);
  });

  it.each(["domain", "custom", "generic", "policy"] as const)("masks the details of a %s error", async (source) => {
    const fail = () => {
      throw new AdminError("invalid_argument", "Test scan failed.", {
        details: { diagnostics: [{ context: input.content, match: githubToken, line: 2 }] },
      });
    };
    const server = scanServer();
    if (source === "domain") server.scanner.scanContent = fail;
    const service = scanService(server);
    if (source === "custom" || source === "generic") service.scanContent = async () => fail();
    const adapter = createSecFnAdminAdapter(service);
    const scan = await dispatchScan(
      source === "generic" ? createAdminCapabilityAdapter(secFnAdminCapability, adapter.handlers) : adapter,
      source === "policy" ? { authorize: fail } : undefined,
    );

    // A policy error stops the scan before anything is stored.
    expect(scan.stored).toHaveLength(source === "policy" ? 0 : 1);
    for (const response of [scan.result, scan.replay]) {
      expect(response).toMatchObject({ ok: false, error: {
        code: "invalid_argument",
        details: { diagnostics: [{ context: "[REDACTED]", match: "[REDACTED]", line: 2 }] },
      } });
    }
    expectNoRawText(scan);
  });
});
