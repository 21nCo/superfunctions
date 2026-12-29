import { RunFnError } from "./errors.js";
import { readAdapterSecrets } from "./secrets.js";
import type { AdapterCapabilities, RunFnAdapter } from "./types.js";

const requiredMethods = ["create", "get", "list", "stop"] as const;
const capabilityMethods = {
  deadline: [],
  renew: ["renew"],
  exec: ["exec"],
  upload: ["upload"],
  download: ["download"],
  archiveUpload: ["archiveUpload"],
  archiveDownload: ["archiveDownload"],
  persistent: ["extend"],
  privateForward: ["forward"],
  portUrl: ["portUrl"],
  pause: ["pause", "resume"],
  snapshots: ["createSnapshot", "listSnapshots", "deleteSnapshot"],
  supervisedService: ["applyService", "serviceStatus", "serviceLogs"],
  workspaceApply: ["applyWorkspace", "workspaceStatus"],
} as const satisfies Record<Exclude<keyof AdapterCapabilities, "snapshotContents">, readonly (keyof RunFnAdapter)[]>;

export function adapterContractFailures(adapter: RunFnAdapter): string[] {
  const failures: string[] = [];
  if (typeof adapter.name !== "string" || !/^[a-z\d][a-z\d._-]*$/i.test(adapter.name)) {
    failures.push("name");
  }
  for (const limit of ["maxLifeMs", "maxExecMs"] as const) {
    const value = adapter.limits?.[limit];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) failures.push(limit);
  }
  if (!readAdapterSecrets(adapter.secrets)) {
    failures.push("secrets");
  }
  for (const method of requiredMethods) {
    if (typeof adapter[method] !== "function") failures.push(method);
  }
  if (!adapter.capabilities || typeof adapter.capabilities !== "object" || Array.isArray(adapter.capabilities)) {
    failures.push("capabilities");
  } else {
    const snapshotContents = adapter.capabilities.snapshotContents;
    if (adapter.capabilities.snapshots === true
      ? snapshotContents !== "filesystem" && snapshotContents !== "filesystem-and-memory"
      : snapshotContents !== undefined) failures.push("snapshotContents");
    for (const capability of Object.keys(capabilityMethods) as (keyof typeof capabilityMethods)[]) {
      const enabled = adapter.capabilities[capability];
      if ((enabled !== undefined && typeof enabled !== "boolean") ||
        capabilityMethods[capability].some((method) => (typeof adapter[method] === "function") !== (enabled === true))) {
        failures.push(capability);
      }
    }
  }
  return failures;
}

export function providerRegistry(adapters: readonly RunFnAdapter[]): ReadonlyMap<string, RunFnAdapter> {
  const providers = new Map<string, RunFnAdapter>();
  for (const adapter of adapters) {
    if (adapterContractFailures(adapter).length || providers.has(adapter.name)) {
      throw new RunFnError("INVALID_INPUT");
    }
    providers.set(adapter.name, adapter);
  }
  return providers;
}
