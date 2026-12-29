export function isOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

export const mutatingRequests = new Set(["create", "renew", "extend", "stop", "apply", "workspaceApply"]);
