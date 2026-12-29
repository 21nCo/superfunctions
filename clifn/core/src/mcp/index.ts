/**
 * Generate Commander commands from an MCP tool registry with a host-supplied `call`, so one set of tool definitions
 * serves MCP clients and the command line.
 */
export {
  commandsFromMcpRegistry,
  type CommandsFromMcpRegistryOptions,
  type McpCallResultLike,
  type McpImage,
  type McpInput,
  type McpProgram,
  type McpRegistryLike,
  type McpToolLike,
} from "./generate.js";
export {
  McpCommandError,
  McpGenerationError,
  type McpCommandErrorCode,
  type McpGenerationErrorCode,
} from "./errors.js";
