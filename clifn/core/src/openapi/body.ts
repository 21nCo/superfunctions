import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { deref, derefSchema, derefWithDescription, isObject, ownField, type JsonObject } from "./params.js";
import { OpenApiCommandError, OpenApiGenerationError } from "./problems.js";

const JSON_TYPE = "application/json";
const PROBLEM_TYPE = "application/problem+json";

/** A media type without its parameters, lower case (`application/json; charset=utf-8` is `application/json`). */
export function mediaTypeEssence(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase();
}

export interface RequestBody {
  required: boolean;
  description?: string;
}

/**
 * Rejects a body schema that is a `oneOf`, wherever the body itself must match it: on any object of a `$ref` chain (3.1
 * allows keywords beside a `$ref`) and in every subschema an in-place applicator (`allOf`, `anyOf`, `if`, `then`,
 * `else`, `dependentSchemas`) applies to the body. A `oneOf` under `properties`, `items` or `not` is a field's, an item's
 * or a negation's, and is accepted. A `$dynamicRef` or `$recursiveRef` cannot be followed, so it is rejected too. `seen`
 * ends a recursive schema.
 */
function rejectOneOf(spec: JsonObject, schema: unknown, operationId: string, seen: Set<JsonObject>): void {
  const unsupported = (reason: string): OpenApiGenerationError =>
    new OpenApiGenerationError("CLIFN_OPENAPI_UNSUPPORTED_BODY", `a request body ${reason} is not supported`, operationId);
  const malformed = (keyword: string, shape: string): OpenApiGenerationError =>
    new OpenApiGenerationError("CLIFN_OPENAPI_INVALID_SPEC", `the request body's ${keyword} is not ${shape}`, operationId);
  derefSchema(spec, schema, operationId, "the request body's schema", (object) => {
    if (seen.has(object)) {
      return;
    }
    seen.add(object);
    if (ownField(object, "oneOf") !== undefined) {
      throw unsupported("schema with oneOf");
    }
    if (ownField(object, "$dynamicRef") !== undefined || ownField(object, "$recursiveRef") !== undefined) {
      throw unsupported("schema with $dynamicRef or $recursiveRef");
    }
    for (const keyword of ["allOf", "anyOf"] as const) {
      const members = ownField(object, keyword);
      if (members === undefined) {
        continue;
      }
      if (!Array.isArray(members)) {
        throw malformed(keyword, "an array");
      }
      for (const member of members) {
        rejectOneOf(spec, member, operationId, seen);
      }
    }
    for (const keyword of ["if", "then", "else"] as const) {
      const member = ownField(object, keyword);
      if (member !== undefined) {
        rejectOneOf(spec, member, operationId, seen);
      }
    }
    const dependentSchemas = ownField(object, "dependentSchemas");
    if (dependentSchemas !== undefined) {
      if (!isObject(dependentSchemas)) {
        throw malformed("dependentSchemas", "an object");
      }
      for (const member of Object.values(dependentSchemas)) {
        rejectOneOf(spec, member, operationId, seen);
      }
    }
  });
}

/**
 * Reads an operation's request body: `undefined` without one. Its content must be `application/json` alone and its
 * schema not a `oneOf`; anything else is rejected with its named error.
 */
export function readRequestBody(spec: JsonObject, operation: JsonObject, operationId: string): RequestBody | undefined {
  const requestBody = ownField(operation, "requestBody");
  if (requestBody === undefined) {
    return undefined;
  }
  const { value: body, description } = derefWithDescription(spec, requestBody, operationId, "the request body");
  const content = deref(spec, ownField(body, "content"), operationId, "the request body's content");
  const types = Object.keys(content);
  const unsupported = types.filter((type) => mediaTypeEssence(type) !== JSON_TYPE);
  if (types.length === 0 || unsupported.length > 0) {
    throw new OpenApiGenerationError(
      "CLIFN_OPENAPI_UNSUPPORTED_CONTENT_TYPE",
      `request body content ${unsupported.join(", ") || "(none)"} is not supported (only ${JSON_TYPE} is)`,
      operationId
    );
  }
  for (const type of types) {
    const media = deref(spec, content[type], operationId, `request body ${type}`);
    const schema = ownField(media, "schema");
    if (schema !== undefined) {
      rejectOneOf(spec, schema, operationId, new Set());
    }
  }
  return {
    required: ownField(body, "required") === true,
    ...(description === undefined ? {} : { description }),
  };
}

/**
 * Checks the operation's responses: a success (1xx to 3xx) may carry only `application/json`, an error (4xx, 5xx,
 * `default`) `application/json` or `application/problem+json`. A response without content is accepted.
 */
export function checkResponses(spec: JsonObject, operation: JsonObject, operationId: string): void {
  const declared = ownField(operation, "responses");
  if (declared === undefined) {
    return;
  }
  const responses = deref(spec, declared, operationId, "responses");
  for (const [status, value] of Object.entries(responses)) {
    if (isExtension(status)) {
      continue;
    }
    const response = deref(spec, value, operationId, `response ${status}`);
    const media = ownField(response, "content");
    if (media === undefined) {
      continue;
    }
    const isError = status === "default" || /^[45]/.test(status);
    const content = deref(spec, media, operationId, `response ${status}'s content`);
    for (const [type, media] of Object.entries(content)) {
      const essence = mediaTypeEssence(type);
      if (essence !== JSON_TYPE && !(isError && essence === PROBLEM_TYPE)) {
        throw new OpenApiGenerationError(
          "CLIFN_OPENAPI_UNSUPPORTED_CONTENT_TYPE",
          `response ${status} content ${type} is not supported`,
          operationId
        );
      }
      if (!isObject(media)) {
        throw new OpenApiGenerationError(
          "CLIFN_OPENAPI_INVALID_SPEC",
          `response ${status} content ${type} is not a media type object`,
          operationId
        );
      }
    }
  }
}

/** A specification extension (`x-...`), which the Paths and Responses objects may hold beside their entries. */
export function isExtension(key: string): boolean {
  return key.startsWith("x-");
}

/** The standard input a generated command may read its body from. */
export type BodyInput = NodeJS.ReadableStream & { isTTY?: boolean };

export interface ReadBodyOptions {
  /** `--data` as given: inline JSON, `@file` or `-` for stdin. */
  data: string | undefined;
  body: RequestBody;
  cwd: string;
  stdin: BodyInput;
}

/**
 * Where a JSON parser stopped, read only from the suffix its message ends with (`in JSON at position 12 (line 1 column
 * 13)`), so an error can point there without quoting the input: V8's other messages carry an excerpt of the input,
 * which may hold a secret or digits of its own, and end with `is not valid JSON` instead.
 */
const POSITION_SUFFIX = /\bJSON at position (\d+)(?: \(line \d+ column \d+\))?$/;

function parsePosition(error: unknown): string {
  const position = error instanceof Error ? POSITION_SUFFIX.exec(error.message)?.[1] : undefined;
  return position === undefined ? "" : ` (at position ${position})`;
}

export function parseJsonDocument(
  raw: string,
  invalid: (error: unknown) => Error,
  empty?: () => Error,
): unknown {
  // A byte order mark, as some Windows editors save one, is not part of the document.
  const text = raw.replace(/^\uFEFF/, "");
  if (empty && text.trim() === "") throw empty();
  try {
    return JSON.parse(text);
  } catch (error) {
    throw invalid(error);
  }
}

function parseJson(raw: string, source: string): unknown {
  return parseJsonDocument(raw,
    error => new OpenApiCommandError("CLIFN_OPENAPI_INVALID_DATA", source + " is not valid JSON" + parsePosition(error)),
    () => new OpenApiCommandError("CLIFN_OPENAPI_INVALID_DATA", source + " is empty; expected one JSON document"));
}

/** Resolves an inline JSON argument or reads its @file source, leaving stdin to the caller. */
export async function readJsonArgument(
  data: string, cwd: string, readFailed: (reason: string) => Error,
): Promise<string> {
  if (!data.startsWith("@")) return data;
  try {
    return await readFile(resolve(cwd, data.slice(1)), "utf8");
  } catch (error) {
    throw readFailed(isObject(error) && typeof error.code === "string" ? error.code : "read failed");
  }
}

/**
 * Reads stdin to its end as UTF-8. It always settles and removes its listeners on every outcome: a stdin that has
 * already ended or been destroyed has no body to give (`CLIFN_OPENAPI_MISSING_DATA`), and one that has failed, or errors
 * or closes before its end, gives `CLIFN_OPENAPI_INVALID_DATA`, never an unnamed failure or a wait that never ends.
 */
function readStdinText(stdin: BodyInput): Promise<string> {
  const stream = stdin as BodyInput & {
    readableEnded?: boolean;
    destroyed?: boolean;
    errored?: unknown;
    _readableState?: { errorEmitted?: unknown };
  };
  return new Promise((resolve, reject) => {
    // Read structurally (D6): a Node stream (18 and later) keeps the error it failed with in `errored`.
    if (stream.errored !== undefined && stream.errored !== null) {
      // An error the stream has not emitted yet (destroy(error) queues it) would be uncaught without a listener: one
      // listener takes it and removes itself. One already emitted needs none.
      if (stream._readableState?.errorEmitted !== true) {
        stream.once("error", () => undefined);
      }
      reject(new OpenApiCommandError("CLIFN_OPENAPI_INVALID_DATA", "stdin could not be read"));
      return;
    }
    if (stream.readableEnded === true || stream.destroyed === true) {
      reject(
        new OpenApiCommandError(
          "CLIFN_OPENAPI_MISSING_DATA",
          "stdin has already been read or closed; pass the body with --data <json> or --data @file."
        )
      );
      return;
    }
    const chunks: Buffer[] = [];
    const onData = (chunk: unknown): void => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    const settle = (error?: OpenApiCommandError): void => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      stream.removeListener("close", onClose);
      if (error === undefined) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      } else {
        reject(error);
      }
    };
    // The stream's own error message is not quoted: it may name a path or a peer.
    const onEnd = (): void => settle();
    const onError = (): void => settle(new OpenApiCommandError("CLIFN_OPENAPI_INVALID_DATA", "stdin could not be read"));
    const onClose = (): void =>
      settle(new OpenApiCommandError("CLIFN_OPENAPI_INVALID_DATA", "stdin closed before the end of its JSON document"));
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.on("close", onClose);
    // A stream paused by an earlier reader would never emit its data.
    stream.resume();
  });
}

async function readStdin(stdin: BodyInput): Promise<unknown> {
  return parseJson(await readStdinText(stdin), "stdin");
}

/**
 * The request body for one run: `--data <json>`, `--data @file` (relative to `cwd`) or `--data -` (stdin). Without
 * `--data`, a required body is read from stdin when it is not a terminal, and an optional body is left out, so a
 * command never waits on a stdin nobody writes to unless the body is required.
 */
export async function readBody({ data, body, cwd, stdin }: ReadBodyOptions): Promise<unknown> {
  if (data === undefined) {
    if (!body.required) {
      return undefined;
    }
    if (stdin.isTTY === true) {
      throw new OpenApiCommandError(
        "CLIFN_OPENAPI_MISSING_DATA",
        "This command needs a JSON body: pass --data <json>, --data @file or pipe it on stdin."
      );
    }
    return await readStdin(stdin);
  }
  if (data === "-") {
    return await readStdin(stdin);
  }
  const text = await readJsonArgument(data, cwd,
    reason => new OpenApiCommandError("CLIFN_OPENAPI_INVALID_DATA", "Cannot read --data " + data + " (" + reason + ")"));
  return parseJson(text, data.startsWith("@") ? "--data " + data : "--data");
}
