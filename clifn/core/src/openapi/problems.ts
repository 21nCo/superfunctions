/**
 * Named errors of the OpenAPI command generator and the mapping of HTTP problem responses (RFC 9457) to cliFn's stable
 * error codes and exit codes.
 */

export type OpenApiErrorCode =
  | "CLIFN_OPENAPI_INVALID_SPEC"
  | "CLIFN_OPENAPI_UNKNOWN_INCLUDE"
  | "CLIFN_OPENAPI_UNSUPPORTED_OPERATION"
  | "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER"
  | "CLIFN_OPENAPI_UNSUPPORTED_CONTENT_TYPE"
  | "CLIFN_OPENAPI_UNSUPPORTED_BODY"
  | "CLIFN_OPENAPI_UNSUPPORTED_CALLBACK"
  | "CLIFN_OPENAPI_NAME_CONFLICT"
  | "CLIFN_OPENAPI_SEALED_COMMAND";

/** Thrown by `commandsFromOpenApi` when the spec, the selection or one selected operation cannot be generated. */
export class OpenApiGenerationError extends Error {
  readonly code: OpenApiErrorCode;
  /** The operation ID (or include entry) the error is about, when there is one. */
  readonly operationId?: string;

  constructor(code: OpenApiErrorCode, message: string, operationId?: string) {
    super(operationId === undefined ? message : `${operationId}: ${message}`);
    this.name = "OpenApiGenerationError";
    this.code = code;
    if (operationId !== undefined) {
      this.operationId = operationId;
    }
  }
}

/**
 * A failure of a generated command before or after the call: bad `--data`, a required query flag not given, an operand
 * beyond the path parameters, a run while another generated command of the program is running, a generated flag that a
 * command it was nested under after generation claims, or a response that is not one. `addCommand` throws three of them
 * synchronously when it would nest a command that holds generated commands: `CLIFN_OPENAPI_REPARENT` (it already has a
 * parent), `CLIFN_OPENAPI_BUSY` (its parse is in flight) and `CLIFN_OPENAPI_SEALED_COMMAND` (a command above it cannot
 * be guarded).
 *
 * When an overlapping parse is refused, `parse` throws and `parseAsync` rejects with `CLIFN_OPENAPI_BUSY` and
 * exit code 2. The caller gets that code on the error and the process exit code stays under the host's control.
 */
export class OpenApiCommandError extends Error {
  readonly code:
    | "CLIFN_OPENAPI_INVALID_DATA"
    | "CLIFN_OPENAPI_MISSING_DATA"
    | "CLIFN_OPENAPI_MISSING_QUERY"
    | "CLIFN_OPENAPI_UNEXPECTED_ARGUMENT"
    | "CLIFN_OPENAPI_BUSY"
    | "CLIFN_OPENAPI_NAME_CONFLICT"
    | "CLIFN_OPENAPI_REPARENT"
    | "CLIFN_OPENAPI_SEALED_COMMAND"
    | "CLIFN_OPENAPI_INVALID_RESPONSE";
  readonly exitCode: number;

  constructor(code: OpenApiCommandError["code"], message: string) {
    super(message);
    this.name = "OpenApiCommandError";
    this.code = code;
    // Usage errors exit 2; a response the host's `call` returned in the wrong shape exits 1.
    this.exitCode = code === "CLIFN_OPENAPI_INVALID_RESPONSE" ? 1 : 2;
  }
}

/** A problem response mapped to the stable code, exit code and the detail to print. */
export interface MappedProblem {
  code: string;
  status: number;
  detail: string;
  exitCode: number;
}

interface ProblemClass {
  code: string;
  exitCode: number;
  description: string;
}

/**
 * Stable codes by HTTP status. Exit codes: 3 invalid input (400, 422), 4 not allowed (401, 403), 5 not found, 6 conflict,
 * 7 rate limited, 8 server error, 1 any other failure.
 */
const PROBLEM_CLASSES: Readonly<Record<number, ProblemClass>> = Object.freeze({
  400: { code: "CLIFN_HTTP_BAD_REQUEST", exitCode: 3, description: "The request was not valid." },
  401: { code: "CLIFN_HTTP_UNAUTHORIZED", exitCode: 4, description: "The request needs authentication." },
  403: { code: "CLIFN_HTTP_FORBIDDEN", exitCode: 4, description: "The request is not allowed." },
  404: { code: "CLIFN_HTTP_NOT_FOUND", exitCode: 5, description: "The resource was not found." },
  409: { code: "CLIFN_HTTP_CONFLICT", exitCode: 6, description: "The request conflicts with the resource's state." },
  422: { code: "CLIFN_HTTP_UNPROCESSABLE", exitCode: 3, description: "The request failed validation." },
  429: { code: "CLIFN_HTTP_RATE_LIMITED", exitCode: 7, description: "Too many requests; try again later." },
});

const SERVER_ERROR: ProblemClass = {
  code: "CLIFN_HTTP_SERVER_ERROR",
  exitCode: 8,
  description: "The server failed to handle the request.",
};
const OTHER_FAILURE: ProblemClass = { code: "CLIFN_HTTP_FAILURE", exitCode: 1, description: "The request failed." };

/** The longest detail printed; a longer one is cut and ends with an ellipsis. */
export const MAX_PROBLEM_DETAIL_LENGTH = 4096;

function classify(status: number): ProblemClass {
  if (Object.hasOwn(PROBLEM_CLASSES, status)) {
    return PROBLEM_CLASSES[status];
  }
  return status >= 500 ? SERVER_ERROR : OTHER_FAILURE;
}

function readText(body: unknown, key: "detail" | "title"): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return undefined;
  }
  try {
    const value: unknown = (body as Record<string, unknown>)[key];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  } catch {
    // A throwing getter leaves the member unusable; the fallback is used.
    return undefined;
  }
}

/**
 * Maps a response with a status of 400 or more to its stable code and exit code. The detail is the problem's `detail`,
 * else its `title`, else the code's fixed description; the response's own status is used, never the body's.
 */
export function mapProblem(status: number, body: unknown): MappedProblem {
  const problemClass = classify(status);
  let detail = readText(body, "detail") ?? readText(body, "title") ?? problemClass.description;
  if (detail.length > MAX_PROBLEM_DETAIL_LENGTH) {
    const prefix = detail.slice(0, MAX_PROBLEM_DETAIL_LENGTH - 1);
    // A UTF-16 slice can end between the two code units of an astral character.
    detail = `${prefix.replace(/[\uD800-\uDBFF]$/u, "")}…`;
  }
  return { code: problemClass.code, status, detail, exitCode: problemClass.exitCode };
}

/**
 * The `--json` document of a problem: one line, `{"ok":false,"error":{"code","message","status","detail"}}`. It keeps
 * the result document's `ok` and `error.code`/`error.message` (CLI-22) and adds the response's status and detail.
 */
export function problemDocument(problem: MappedProblem): string {
  // Written as text around JSON-encoded strings and a number, never by serializing an object, so nothing inherited
  // (such as an `Object.prototype.toJSON`) can change the document, as with the result document's writer.
  const code = JSON.stringify(String(problem.code));
  const detail = JSON.stringify(String(problem.detail));
  const status = JSON.stringify(Number(problem.status));
  return `{"ok":false,"error":{"code":${code},"message":${detail},"status":${status},"detail":${detail}}}\n`;
}

/** C0 and C1 controls, DEL, line and paragraph separators and bidirectional formatting characters. */
// eslint-disable-next-line no-control-regex
const TERMINAL_CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Server text made safe for a terminal: each control character becomes a visible escape (`\x1b`, `\u202e`), so a
 * detail can neither move the cursor, recolour the terminal nor reorder the line.
 */
export function terminalSafe(text: string): string {
  return text.replace(TERMINAL_CONTROL, (char) => {
    const code = char.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

/** The text-mode line of a problem, written to stderr, with the server's detail made terminal-safe. */
export function problemText(problem: MappedProblem): string {
  return `Error: ${terminalSafe(problem.detail)} (${problem.code}, HTTP ${problem.status})\n`;
}
