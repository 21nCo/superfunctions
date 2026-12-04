/**
 * `@clifn/core/openapi` (CLI-47 slice A, CLI-51): commander commands generated from an OpenAPI 3.1 contract, calling
 * each operation through a host-supplied `call` and printing one JSON document in `--json` mode.
 */
export {
  commandsFromOpenApi,
  type CommandsFromOpenApiOptions,
  type OpenApiCall,
  type OpenApiCallInput,
  type OpenApiCallResponse,
  type OpenApiCommanderOption,
  type OpenApiProgram,
  type OpenApiProgramAncestor,
} from "./generate.js";
export type { BodyInput as OpenApiBodyInput } from "./body.js";
export type { QueryValue as OpenApiQueryValue } from "./params.js";
export {
  MAX_PROBLEM_DETAIL_LENGTH,
  OpenApiCommandError,
  OpenApiGenerationError,
  type OpenApiErrorCode,
} from "./problems.js";
