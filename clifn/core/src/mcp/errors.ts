/** Named errors of the MCP command generator and of the commands it generates. */

export type McpGenerationErrorCode = "CLIFN_MCP_INVALID_TOOL" | "CLIFN_MCP_NAME_CONFLICT";

/** Thrown by `commandsFromMcpRegistry` when a tool or the command name chosen for it cannot be generated. */
export class McpGenerationError extends Error {
  readonly code: McpGenerationErrorCode;
  /** The tool the error is about, when it has a usable name. */
  readonly toolName?: string;

  constructor(code: McpGenerationErrorCode, message: string, toolName?: string) {
    super(toolName === undefined ? message : `${toolName}: ${message}`);
    this.name = "McpGenerationError";
    this.code = code;
    if (toolName !== undefined) {
      this.toolName = toolName;
    }
  }
}

export type McpCommandErrorCode =
  | "CLIFN_MCP_INVALID_INPUT"
  | "CLIFN_MCP_INPUT_CONFLICT"
  | "CLIFN_MCP_MISSING_OPTION"
  | "CLIFN_MCP_UNEXPECTED_ARGUMENT"
  | "CLIFN_MCP_INVALID_RESULT"
  | "CLIFN_MCP_TOOL_ERROR";

const RUN_FAILURES: ReadonlySet<McpCommandErrorCode> = new Set(["CLIFN_MCP_INVALID_RESULT", "CLIFN_MCP_TOOL_ERROR"]);

/**
 * A failure of a generated command. The usage errors (bad or conflicting `--input`, a required option not given, an
 * operand) exit 2 before the tool is called. `CLIFN_MCP_TOOL_ERROR` (the tool returned `isError`) and
 * `CLIFN_MCP_INVALID_RESULT` (the host's `call` returned no result object) exit 1.
 */
export class McpCommandError extends Error {
  readonly code: McpCommandErrorCode;
  readonly exitCode: number;

  constructor(code: McpCommandErrorCode, message: string) {
    super(message);
    this.name = "McpCommandError";
    this.code = code;
    this.exitCode = RUN_FAILURES.has(code) ? 1 : 2;
  }
}
