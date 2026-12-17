import { isObject, ownField, type QueryParameter, type QueryValue } from "./params.js";
import { OpenApiCommandError, OpenApiGenerationError, type MappedProblem } from "./problems.js";

export interface Paging {
  cursorParam: string;
  nextField: string;
}

export const pagingControls = [
  { flag: "all", attribute: "all", syntax: "--all", description: "Follow cursors and collect all items" },
  { flag: "max-pages", attribute: "maxPages", syntax: "--max-pages [count]", description: "Page limit for --all (default: 10)" },
] as const;

export function readPaging(config: unknown, operationId: string): Paging | undefined {
  if (config === undefined) {
    return undefined;
  }
  if (isObject(config)) {
    const entry = ownField(config, operationId);
    if (entry === undefined) {
      return undefined;
    }
    if (isObject(entry)) {
      const cursorParam = ownField(entry, "cursorParam");
      const nextField = ownField(entry, "nextField");
      if (
        typeof cursorParam === "string" && cursorParam.trim() !== "" &&
        typeof nextField === "string" && nextField.trim() !== "" && nextField !== "items"
      ) {
        return { cursorParam, nextField };
      }
    }
  }
  throw new OpenApiGenerationError(
    "CLIFN_OPENAPI_INVALID_SPEC",
    "paging needs an operation entry with a non-empty cursorParam and nextField distinct from items",
    operationId
  );
}

export function pageQuery(query: QueryParameter[], paging: Paging, operationId: string): QueryParameter[] {
  const cursor = query.find((parameter) => parameter.name === paging.cursorParam);
  if (cursor && cursor.type !== "string") {
    throw new OpenApiGenerationError(
      "CLIFN_OPENAPI_UNSUPPORTED_PARAMETER",
      "the cursor query parameter must have a string schema",
      operationId
    );
  }
  const cursorOption: QueryParameter = {
    name: paging.cursorParam,
    type: "string",
    ...cursor,
    required: false,
    flag: "cursor",
    attribute: "cursor",
    description: cursor?.description ?? "Start at this cursor",
  };
  const pagingOptions = [cursorOption, ...pagingControls];
  for (const parameter of query) {
    if (parameter !== cursor && pagingOptions.some(({ flag, attribute }) =>
      flag === parameter.flag || attribute === parameter.attribute
    )) {
      throw new OpenApiGenerationError(
        "CLIFN_OPENAPI_NAME_CONFLICT",
        `query parameter ${parameter.name} conflicts with the paging flags`,
        operationId
      );
    }
  }
  return cursor ? query.map((parameter) => parameter === cursor ? cursorOption : parameter) : [...query, cursorOption];
}

export function pageLimit(value: unknown): number {
  if (value === undefined) {
    return 10;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const limit = Number(value);
    if (Number.isSafeInteger(limit) && limit > 0) {
      return limit;
    }
  }
  throw Object.assign(new Error("--max-pages needs a positive safe integer."), {
    code: "CLIFN_OPENAPI_INVALID_PAGE_LIMIT",
    exitCode: 2,
  });
}

export type CallResult = { kind: "data"; data: unknown; truncatedAt?: number } | { kind: "problem"; problem: MappedProblem };

/** Collect items in server order. Any failed page replaces the whole result. */
export async function collectPages(
  request: (query: Record<string, QueryValue>) => Promise<CallResult>,
  query: Record<string, QueryValue>,
  { cursorParam, nextField }: Paging,
  limit: number
): Promise<CallResult> {
  const items: unknown[] = [];
  let nextQuery = { ...query };
  for (let count = 0; count < limit; count += 1) {
    const result = await request(nextQuery);
    if (result.kind === "problem") {
      return result;
    }
    const page = result.data;
    const batch = isObject(page) ? ownField(page, "items") : undefined;
    if (!isObject(page) || !Array.isArray(batch)) {
      throw new OpenApiCommandError("CLIFN_OPENAPI_INVALID_RESPONSE", "A paged response must contain an items array.");
    }
    for (const item of batch) {
      items.push(item);
    }
    const cursor = ownField(page, nextField);
    if (cursor === undefined || cursor === null || cursor === "") {
      break;
    }
    if (typeof cursor !== "string") {
      throw new OpenApiCommandError("CLIFN_OPENAPI_INVALID_RESPONSE", "A next cursor must be a string.");
    }
    if (count + 1 === limit) {
      return { kind: "data", data: items, truncatedAt: limit };
    }
    nextQuery = { ...query, [cursorParam]: cursor };
  }
  return { kind: "data", data: items };
}
