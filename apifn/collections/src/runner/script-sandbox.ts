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
 * Runs a trusted test script under the worker deadline. Caller-owned objects
 * are trusted for one own-key listing. Data sent to the worker, script results,
 * and the edits applied back to caller objects have transport budgets.
 */
export function executeTestScript(options: ExecuteTestScriptOptions): Promise<{ error?: ScriptExecutionError }> {
  return executeCollectionTestScript(options);
}
