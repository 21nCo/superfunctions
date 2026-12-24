import type { IntrospectedRoute, PathsObject } from "../types.js";
import { openAPIReferenceContext, type OpenAPIReferenceMode } from "./reference-context.js";

const { arrayItemMode, childMode, entryMode, isMap, isReferenceObject } = openAPIReferenceContext;

/** The path and method a local `$ref` such as `#/paths/~1users/get/responses/200` points into. */
function referencedOperation(ref: string): { path: string; method?: string } | undefined {
  if (!ref.startsWith("#")) return undefined;
  let pointer = ref.slice(1);
  try {
    pointer = decodeURIComponent(pointer);
  } catch {
    // Not percent-encoded: read it as written.
  }
  const [root, section, path, method] = pointer
    .split("/")
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
  return root === "" && section === "paths" && path !== undefined ? { path, method } : undefined;
}

/** Calls `visit` for each `$ref` that resolves from the document root; literal data is not read. */
function visitReferences(value: unknown, mode: OpenAPIReferenceMode, visit: (ref: string) => void): void {
  if (typeof value !== "object" || value === null || mode === "literal") return;
  if (Array.isArray(value)) {
    for (const item of value) visitReferences(item, arrayItemMode(mode), visit);
    return;
  }

  const object = value as Record<string, unknown>;
  if (!isMap(mode)) {
    // A fragment inside a schema with its own `$id` resolves against that schema.
    if (typeof object.$id === "string") return;
    if (typeof object.$ref === "string") {
      visit(object.$ref);
      if (isReferenceObject(mode)) return;
    }
  }
  for (const [key, child] of Object.entries(object)) {
    visitReferences(child, entryMode(mode, key, child) ?? childMode(key, child), visit);
  }
}

/** Throws when a published operation references part of a route left out because it is internal. */
export function assertNoInternalReferences(paths: PathsObject, internalRoutes: IntrospectedRoute[]): void {
  if (internalRoutes.length === 0) return;

  for (const [path, item] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(item)) {
      visitReferences(operation, "node", (ref) => {
        const target = referencedOperation(ref);
        if (!target) return;

        const publishedItem = (Object.hasOwn(paths, target.path) ? paths[target.path] : {}) as Record<string, unknown>;
        if (target.method !== undefined && Object.hasOwn(publishedItem, target.method)) return;

        const internal = internalRoutes.find(
          (route) =>
            route.path === target.path &&
            (target.method === undefined || route.method.toLowerCase() === target.method)
        );
        if (!internal) return;

        throw new Error(
          `Published route ${method.toUpperCase()} ${path} references a schema of internal route ` +
            `${internal.method} ${internal.path} (${ref}). Internal routes are left out of the document. ` +
            "Define the shared schema on a published route and reference it there."
        );
      });
    }
  }
}
