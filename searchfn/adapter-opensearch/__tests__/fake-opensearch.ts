import { vi, type MockInstance } from "vitest";

/**
 * In-process stand-in for the OpenSearch REST endpoints the adapter calls, installed over
 * `globalThis.fetch`. Bulk writes follow OpenSearch's documented external-versioning rules: a
 * `version_type=external` index or delete applies only when its version is higher than the stored
 * one (or the delete tombstone's), and otherwise fails that item with a 409 version conflict.
 * Search is a plain word match over the stored source, ordered by id.
 */
interface StoredIndex {
  settings: Record<string, unknown>;
  docs: Map<string, Record<string, unknown>>;
  /** Current version per id, including delete tombstones. */
  versions: Map<string, number>;
}

interface BulkAction {
  _index: string;
  _id: string;
  version?: number;
  version_type?: string;
}

export interface FakeOpenSearch {
  readonly indices: Map<string, StoredIndex>;
  readonly bulkActions: BulkAction[];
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

export function installFakeOpenSearch(): FakeOpenSearch {
  const indices = new Map<string, StoredIndex>();
  const bulkActions: BulkAction[] = [];

  const getIndex = (name: string): StoredIndex => {
    let index = indices.get(name);
    if (!index) {
      index = { settings: {}, docs: new Map(), versions: new Map() };
      indices.set(name, index);
    }
    return index;
  };

  function applyBulkItem(kind: "index" | "delete", action: BulkAction, source?: Record<string, unknown>) {
    bulkActions.push(action);
    const index = getIndex(action._index);
    const held = index.versions.get(action._id);
    const external = action.version_type === "external";
    if (external && held !== undefined && (action.version ?? 0) <= held) {
      return {
        status: 409,
        error: { type: "version_conflict_engine_exception", reason: "version conflict" },
      };
    }
    const next = external ? (action.version ?? 0) : (held ?? 0) + 1;
    if (kind === "index") {
      index.docs.set(action._id, source ?? {});
      index.versions.set(action._id, next);
      return { status: held === undefined ? 201 : 200 };
    }
    const existed = index.docs.delete(action._id);
    if (external || existed) index.versions.set(action._id, next);
    return { status: existed ? 200 : 404 };
  }

  function bulk(body: string): Response {
    const lines = body.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const items: Array<Record<string, unknown>> = [];
    for (let i = 0; i < lines.length; i++) {
      const kind = "index" in lines[i] ? "index" : "delete";
      const action = lines[i][kind] as BulkAction;
      const source = kind === "index" ? lines[++i] : undefined;
      const result = applyBulkItem(kind, action, source);
      items.push({ [kind]: { _index: action._index, _id: action._id, ...result } });
    }
    const errors = items.some((item) => Object.values(item).some((r) => (r as { error?: unknown }).error));
    return json(200, { errors, items });
  }

  function search(indexName: string, body: string): Response {
    const index = indices.get(indexName);
    if (!index) return json(404, { error: { type: "index_not_found_exception" } });
    const request = JSON.parse(body) as { size?: number; query?: unknown };
    const queryText = JSON.stringify(request.query ?? {}).match(/"query":"([^"]*)"/)?.[1] ?? "";
    const terms = words(queryText);
    const hits = [...index.docs.entries()]
      .filter(([, source]) =>
        Object.entries(source).some(
          ([field, value]) =>
            !field.startsWith("__") && typeof value === "string" && words(value).some((w) => terms.includes(w)),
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
      const parsed = JSON.parse(body) as { settings?: Record<string, unknown> };
      getIndex(indexName).settings = { ...parsed.settings };
      return json(200, { acknowledged: true });
    }
    if (method === "PUT" && action === "_settings") {
      const parsed = JSON.parse(body) as { index?: Record<string, unknown> };
      Object.assign(getIndex(indexName).settings, parsed.index);
      return json(200, { acknowledged: true });
    }
    if (method === "PUT" && action === "_mapping") return json(200, { acknowledged: true });
    if (action === "_search") return search(indexName, body);
    if (action === "_delete_by_query") {
      const index = indices.get(indexName);
      if (!index) return json(404, { error: { type: "index_not_found_exception" } });
      // Like the engine, the query deletes documents under internal versioning and keeps versions.
      for (const id of index.docs.keys()) index.versions.set(id, (index.versions.get(id) ?? 0) + 1);
      const deleted = index.docs.size;
      index.docs.clear();
      return json(200, { deleted });
    }
    return json(400, { error: { type: "unsupported_fake_request", reason: `${method} ${url.pathname}` } });
  });

  return {
    indices,
    bulkActions,
    restore: () => fetchSpy.mockRestore(),
  };
}
