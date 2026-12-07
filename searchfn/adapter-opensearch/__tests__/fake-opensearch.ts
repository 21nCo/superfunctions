import { vi, type MockInstance } from "vitest";

/**
 * In-process stand-in for the OpenSearch REST endpoints the adapter calls, installed over
 * `globalThis.fetch`. Bulk `index` and `delete` replace or drop a document. Bulk `update` items
 * are the adapter's scripted upserts; the fake applies what those Painless scripts do (the
 * live-cluster tests in opensearch.test.ts run the scripts themselves):
 * - with `params.doc`, replace the source unless `params.version` is not higher than the stored
 *   `__searchfn_revision`, keeping the newest version known;
 * - without it, replace the source with a tombstone at the newest version known under the same
 *   rule, or drop the document when no version is known either way.
 * Search is a plain word match over each document's text fields, ordered by id, with the
 * request's tombstone post filter applied.
 */
export const REVISION = "__searchfn_revision";
export const DELETED = "__searchfn_deleted";

interface StoredIndex {
  mappings: Record<string, unknown>;
  docs: Map<string, Record<string, unknown>>;
}

interface BulkAction {
  _index: string;
  _id: string;
}

export interface FakeOpenSearch {
  readonly indices: Map<string, StoredIndex>;
  /** Every bulk item the adapter sent: its action name, action metadata and body line. */
  readonly bulkItems: Array<{ kind: string; action: Record<string, unknown>; body?: Record<string, unknown> }>;
  restore(): void;
}

function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function words(text: string): string[] {
  return text.toLowerCase().split(/\W+/).filter(Boolean);
}

interface ScriptedUpsert {
  script: { params: { doc?: Record<string, unknown>; version: number | null } };
}

/** Returns the new source, `null` to drop the document, or undefined for a no-op. */
function applyScript(
  stored: Record<string, unknown> | undefined,
  body: ScriptedUpsert,
): Record<string, unknown> | null | undefined {
  const { doc, version } = body.script.params;
  const held = stored?.[REVISION] as number | undefined;
  if (version !== null && held !== undefined && version <= held) return undefined;
  if (!doc) {
    if (version === null && held === undefined) return stored ? null : undefined;
    return { [REVISION]: version ?? held, [DELETED]: true };
  }
  const kept = version ?? held;
  return { ...doc, ...(kept === undefined ? {} : { [REVISION]: kept }) };
}

export function installFakeOpenSearch(): FakeOpenSearch {
  const indices = new Map<string, StoredIndex>();
  const bulkItems: FakeOpenSearch["bulkItems"] = [];

  const getIndex = (name: string): StoredIndex => {
    let index = indices.get(name);
    if (!index) {
      index = { mappings: {}, docs: new Map() };
      indices.set(name, index);
    }
    return index;
  };

  function applyBulkItem(kind: string, action: BulkAction, body?: Record<string, unknown>) {
    // Like the engine, a delete never auto-creates its index; index and update do.
    if (kind === "delete" && !indices.has(action._index)) {
      return { status: 404, error: { type: "index_not_found_exception" } };
    }
    const index = getIndex(action._index);
    const stored = index.docs.get(action._id);
    if (kind === "index") {
      index.docs.set(action._id, body ?? {});
      return { status: stored ? 200 : 201 };
    }
    if (kind === "delete") {
      index.docs.delete(action._id);
      return { status: stored ? 200 : 404 };
    }
    const next = applyScript(stored, body as unknown as ScriptedUpsert);
    if (next === undefined) return { status: 200, result: "noop" };
    if (next === null) {
      index.docs.delete(action._id);
      return { status: 200, result: "deleted" };
    }
    index.docs.set(action._id, next);
    return { status: stored ? 200 : 201 };
  }

  function bulk(body: string): Response {
    const lines = body.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const items: Array<Record<string, unknown>> = [];
    for (let i = 0; i < lines.length; i++) {
      const [kind] = Object.keys(lines[i]);
      const action = lines[i][kind] as BulkAction & Record<string, unknown>;
      const itemBody = kind === "delete" ? undefined : lines[++i];
      bulkItems.push({ kind, action, body: itemBody });
      items.push({ [kind]: { _index: action._index, _id: action._id, ...applyBulkItem(kind, action, itemBody) } });
    }
    const errors = items.some((item) => Object.values(item).some((result) => (result as { error?: unknown }).error));
    return json(200, { errors, items });
  }

  function search(indexName: string, body: string): Response {
    const index = indices.get(indexName);
    if (!index) return json(404, { error: { type: "index_not_found_exception" } });
    const request = JSON.parse(body) as { size?: number; query?: unknown; post_filter?: unknown };
    const queryJson = JSON.stringify(request.query ?? {});
    const queryText = queryJson.match(/"query":"([^"]*)"/)?.[1] ?? "";
    const terms = words(queryText);
    // multi_match fields ("*" or names, boosts stripped) and the metadata `terms` filters.
    const fieldsMatch = queryJson.match(/"fields":(\[[^\]]*\])/);
    const fields = fieldsMatch ? (JSON.parse(fieldsMatch[1]) as string[]).map((f) => f.split("^")[0]) : ["*"];
    const filters = [...queryJson.matchAll(/"terms":\{"(__ns|__region)":(\[[^\]]*\])\}/g)].map(
      ([, field, values]) => ({ field, values: JSON.parse(values) as string[] }),
    );
    const excludesTombstones = JSON.stringify(request.post_filter ?? {}).includes(DELETED);
    const hits = [...index.docs.entries()]
      .filter(([, source]) => !(excludesTombstones && source[DELETED] === true))
      .filter(([, source]) => filters.every(({ field, values }) => values.includes(String(source[field]))))
      .filter(([, source]) =>
        Object.entries(source).some(
          ([field, value]) =>
            !field.startsWith("__") &&
            (fields.includes("*") || fields.includes(field)) &&
            typeof value === "string" &&
            words(value).some((w) => terms.includes(w)),
        ),
      )
      .map(([id]) => id)
      .sort()
      .slice(0, request.size ?? 10)
      .map((id) => ({ _id: id, _score: 1 }));
    return json(200, { hits: { hits } });
  }

  const fetchSpy: MockInstance = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const segments = url.pathname.split("/").filter(Boolean);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : "";

    if (segments[0] === "_bulk") return bulk(body);
    const [indexName, action] = segments;
    if (method === "HEAD") return json(indices.has(indexName) ? 200 : 404);
    if (method === "PUT" && action === undefined) {
      const parsed = JSON.parse(body) as { mappings?: { properties?: Record<string, unknown> } };
      getIndex(indexName).mappings = { ...parsed.mappings?.properties };
      return json(200, { acknowledged: true });
    }
    if (method === "PUT" && action === "_mapping") {
      const parsed = JSON.parse(body) as { properties?: Record<string, unknown> };
      Object.assign(getIndex(indexName).mappings, parsed.properties);
      return json(200, { acknowledged: true });
    }
    if (action === "_search") return search(indexName, body);
    if (action === "_refresh") return json(indices.has(indexName) ? 200 : 404, {});
    if (method === "GET" && action === undefined) {
      const index = indices.get(indexName);
      if (!index) return json(404, { error: { type: "index_not_found_exception" } });
      return json(200, { [indexName]: { mappings: { properties: index.mappings } } });
    }
    if (action === "_delete_by_query") {
      const index = indices.get(indexName);
      if (!index) return json(404, { error: { type: "index_not_found_exception" } });
      const deleted = index.docs.size;
      index.docs.clear();
      return json(200, { deleted });
    }
    return json(400, { error: { type: "unsupported_fake_request", reason: `${method} ${url.pathname}` } });
  });

  return {
    indices,
    bulkItems,
    restore: () => fetchSpy.mockRestore(),
  };
}
