import { createStreamingRedactor, type ManagedProcess, type OrphanedProcessGroup, type ProcessSupervisor } from "@devfn/processes";

import { commandHasCredentials } from "./endpoints.js";

const REDACTED = "[REDACTED]";
const MAX_COMMAND_CHARACTERS = 200;
const MAX_COMMAND_INSPECTION_LENGTH = 64 * 1024;

export async function describeOrphan(supervisor: ProcessSupervisor, managed: ManagedProcess, secretEnv: readonly string[] = []): Promise<OrphanedProcessGroup | undefined> {
  const values = secretEnv.flatMap((key) => process.env[key] ? [process.env[key]!] : []);
  return await supervisor.describeOrphan(managed, (command) => {
    // Old receipts and launches with secretEnv cannot establish the values
    // the child originally inherited, which could appear anywhere in argv.
    if (managed.inspectOrphanArguments !== true || command.length > MAX_COMMAND_INSPECTION_LENGTH) return REDACTED;
    let safe = command;
    if (commandHasCredentials(command)) {
      const executable = managed.command[0];
      if (!executable || (command !== executable && !command.startsWith(`${executable} `)) || commandHasCredentials(executable)) return REDACTED;
      safe = `${executable} ${REDACTED}`;
    }
    if (values.length) {
      const input = safe;
      safe = "";
      const redactor = createStreamingRedactor(values, (part) => { safe += part; });
      redactor.push(input);
      redactor.end();
    }
    safe = safe.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "?");
    return [...safe].slice(0, MAX_COMMAND_CHARACTERS).join("");
  });
}

export function orphanSummary(orphan: OrphanedProcessGroup): string {
  const group = `Process group ${orphan.processGroup}`;
  if (orphan.listingError) return `${group}: member listing unavailable (${orphan.listingError}).`;
  const members = orphan.members.map(({ pid, command }) => `${pid} ${command}`).join(", ");
  return `${group}: ${members}${orphan.truncated ? ", more members omitted" : ""}. Verify each PID still belongs to this runtime before stopping it.`;
}
