import type { OrphanedProcessGroup } from "@devfn/processes";

export function orphanSummary(orphan: OrphanedProcessGroup): string {
  const group = `Process group ${orphan.processGroup}`;
  if (orphan.listingError) return `${group}: member listing unavailable (${orphan.listingError}).`;
  const members = orphan.members.map(({ pid, program }) => program ? `${pid} ${program}` : String(pid)).join(", ");
  return `${group}: ${members}${orphan.truncated ? ", more members omitted" : ""}. Verify each PID still belongs to this runtime before stopping it.`;
}
