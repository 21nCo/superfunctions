export const hostPrerequisites = {
  HOST_LINUX_LOGIN: "The SSH host requires a dedicated non-root Linux login with systemd-safe paths.",
  HOST_NODE_VERSION: "The SSH host requires Node.js 20.19 or later on the SSH login's PATH.",
  HOST_CGROUP_V2: "The SSH host requires cgroup v2.",
  HOST_LINGER: "The SSH login requires lingering to be enabled.",
  HOST_USER_MANAGER: "The SSH host's systemd user manager is not running or is unavailable.",
  HOST_FLOCK: "The SSH host requires flock on the SSH login's PATH.",
} as const;

export function isOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

export const mutatingRequests = new Set(["create", "renew", "extend", "stop", "apply", "workspaceApply"]);

// Core admits 64 MiB of file bytes, up to 10,000 entries and 4,095 UTF-8 bytes per path.
// Allow Base64 rounding per file, JSON fields per entry, and the allocation envelope.
export const workspaceApplyWireLimit = Math.ceil(64 * 1024 * 1024 * 4 / 3) + 10_000 * (4095 + 4 + 64) + 1024;
