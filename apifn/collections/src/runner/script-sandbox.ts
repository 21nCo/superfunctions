import { executeCollectionTestScript } from "./collection-script.js";
import type { ExecuteTestScriptOptions, ScriptExecutionError } from "./script-vm.js";

export { executePreRequestScript, SCRIPT_TIMEOUT_MS } from "./script-vm.js";
export type {
  ExecutePreRequestScriptOptions,
  ExecuteTestScriptOptions,
  ScriptExecutionError,
  ScriptRequestContext,
  ScriptResponseContext,
} from "./script-vm.js";

/**
 * Runs a trusted test script under the worker deadline. The response reaches the
 * worker through a bounded transport and only the script's own edits come back.
 */
export function executeTestScript(options: ExecuteTestScriptOptions): Promise<{ error?: ScriptExecutionError }> {
  return executeCollectionTestScript(options);
}
