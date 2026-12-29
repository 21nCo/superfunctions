export function isOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

export const mutatingRequests = new Set(["create", "renew", "extend", "stop", "apply", "workspaceApply"]);

// Core admits 64 MiB of file bytes, up to 10,000 entries and 4,095 UTF-8 bytes per path.
// Allow Base64 rounding per file, JSON fields per entry, and the allocation envelope.
export const workspaceApplyWireLimit = Math.ceil(64 * 1024 * 1024 * 4 / 3) + 10_000 * (4095 + 4 + 64) + 1024;
