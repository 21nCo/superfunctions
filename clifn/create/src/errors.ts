export type CreateErrorCode =
  | "CLIFN_CREATE_USAGE"
  | "CLIFN_CREATE_INVALID_NAME"
  | "CLIFN_CREATE_INVALID_DESCRIPTION"
  | "CLIFN_CREATE_TARGET_NOT_EMPTY"
  | "CLIFN_CREATE_TARGET_NOT_DIRECTORY"
  | "CLIFN_CREATE_TARGET_CONFLICT";

/** A failure the runner reports with exit code 1, by its `code` in JSON mode and its message in text mode. */
export class CreateError extends Error {
  readonly code: CreateErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: CreateErrorCode, message: string, options: { details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = "CreateError";
    this.code = code;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}
