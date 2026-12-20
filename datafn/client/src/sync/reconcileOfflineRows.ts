import {
  endpointList,
  findRelationMatch,
  normalizeRelationPayload,
  getJoinStoreKey,
  getRelationKeyName,
  type DatafnSchema,
} from "@datafn/core";
import type { DatafnRemoteAdapter } from "../client.js";
import type { DatafnChangelogEntry, DatafnStorageAdapter } from "../storage.js";
import type { DatafnE2eeConfig } from "../e2ee.js";
import { decryptPullResultForE2ee } from "../e2ee.js";
import { unwrapRemoteSuccess } from "../remote/unwrap.js";
import type { CloneResult, PullResultCanonical } from "./apply.js";

export function changelogTarget(entry: DatafnChangelogEntry) {
  const { resource, id } = entry.mutation;
  return typeof resource === "string" && typeof id === "string"
    ? { resource, id, key: JSON.stringify([resource, id]) }
    : null;
}

/** The server changed between pages of one repair read. Retry the read. */
export class OfflineRepairCheckpointMoved extends Error {
  constructor() {
    super("The server changed while an offline repair was reading");
  }
}

function edgeKey(from: unknown, to: unknown): string {
  return JSON.stringify([from, to]);
}

interface OfflineRepair {
  /** Records whose queued delete removed every edge they had. */
  edgeIds: Set<string>;
  /** Edges that queued relation edits named, as `[store, from, to]`. */
  edgePairs: Set<string>;
  changes: PullResultCanonical;
  targets: Set<string>;
  tables: Set<string>;
  joinEndpoints: Map<string, [string, string]>;
  resources: string[];
}

export function relatedRepairTables(schema: DatafnSchema, resources: string[]): Set<string> {
  // Include both ends of relations before replaying younger edits. A mutation
  // on an inverse endpoint or a cascade ancestor can overwrite a repaired row.
  const connected = new Set(resources);
  const tables = new Set<string>();
  const local = new Set(schema.resources.filter((resource) => !resource.isRemoteOnly).map(({ name }) => name));
  const relations = schema.relations ?? [];
  let previousSize: number;
  do {
    previousSize = connected.size;
    for (const relation of relations) {
      const endpoints = [...endpointList(relation.from), ...endpointList(relation.to)]
        .filter((resource) => local.has(resource));
      if (!endpoints.some((resource) => connected.has(resource))) continue;
      for (const resource of endpoints) {
        connected.add(resource);
        tables.add(resource);
      }
    }
  } while (connected.size > previousSize);

  return tables;
}

function repairTargets(schema: DatafnSchema, entries: readonly DatafnChangelogEntry[]) {
  const definitions = new Map(schema.resources.filter((resource) => !resource.isRemoteOnly)
    .map((resource) => [resource.name, resource]));
  const targets = new Map<string, NonNullable<ReturnType<typeof changelogTarget>>>();
  for (const entry of entries) {
    const target = changelogTarget(entry);
    if (target && definitions.has(target.resource)) targets.set(target.key, target);
    // Records a delete removed locally are repaired even if a schema change dropped their relation.
    for (const key of entry.cascades ?? []) {
      const [resource, id] = JSON.parse(key) as [string, string];
      if (definitions.has(resource)) targets.set(key, { resource, id, key });
    }
  }
  return {
    definitions,
    targets,
    tables: relatedRepairTables(schema, [...targets.values()].map(({ resource }) => resource)),
  };
}

function joinEndpointMap(schema: DatafnSchema) {
  const joinEndpoints = new Map<string, [string, string]>();
  for (const relation of schema.relations ?? []) {
    if (relation.type !== "many-many") continue;
    for (const from of endpointList(relation.from)) for (const to of endpointList(relation.to)) {
      joinEndpoints.set(getJoinStoreKey(from, getRelationKeyName(relation, to), to), [from, to]);
    }
  }
  return joinEndpoints;
}

/**
 * Summarizes the local state a repair snapshot will replace: the outbox and the
 * rows it touches. A different summary at apply time means a local write, pull
 * or clear happened during the read, so the snapshot cannot be applied.
 */
export async function fingerprintRepairScope(
  storage: DatafnStorageAdapter,
  schema: DatafnSchema,
  repairs: readonly DatafnChangelogEntry[],
  outbox: readonly DatafnChangelogEntry[],
): Promise<string> {
  let hash = 0xcbf29ce484222n;
  const add = (value: unknown) => {
    for (const char of JSON.stringify(value) ?? "") hash = ((hash ^ BigInt(char.charCodeAt(0))) * 0x100000001b3n) & 0xffffffffffffffffn;
  };
  const { targets, tables } = repairTargets(schema, repairs);
  // Only entries that touch what the repair replaces; an unrelated edit must not discard its read.
  for (const entry of outbox) {
    const target = changelogTarget(entry);
    if (target && !targets.has(target.key) && !tables.has(target.resource) && !repairs.some(({ seq }) => seq === entry.seq)) continue;
    add([entry.seq, entry.mutationId, entry.settled, entry.repairPending, entry.staging]);
  }
  for (const table of [...tables].sort()) for (const row of await storage.listRecords(table)) add([table, row]);
  for (const { resource, id } of targets.values()) if (!tables.has(resource)) add([resource, await storage.getRecord(resource, id)]);
  for (const [store, [from, to]] of joinEndpointMap(schema)) {
    if (tables.has(from) || tables.has(to)) for (const row of await storage.listJoinRows(store)) add([store, row]);
  }
  // A pull can move a cursor without changing a row (the server write equals the local value).
  const cursorKeys = [...new Set([...tables, ...[...targets.values()].map(({ resource }) => resource),
    ...[...joinEndpointMap(schema)].filter(([, [from, to]]) => tables.has(from) || tables.has(to)).map(([store]) => store)])].sort();
  for (const key of cursorKeys) add([key, await storage.getCursor(key).catch(() => null)]);
  return hash.toString(16);
}

export async function readOfflineRepair(
  schema: DatafnSchema,
  e2ee: DatafnE2eeConfig | undefined,
  remote: Pick<DatafnRemoteAdapter, "query" | "clone">,
  entries: readonly DatafnChangelogEntry[],
  clientId: string,
  assertCurrent: () => void,
): Promise<OfflineRepair> {
  const { definitions, targets, tables } = repairTargets(schema, entries);

  const changes: PullResultCanonical = {
    ok: true, records: Object.create(null), deleted: Object.create(null), joins: Object.create(null), cursors: {},
  };
  const serverJoins = new Map<string, Map<string, Record<string, unknown>>>();
  const joinEndpoints = joinEndpointMap(schema);
  // One checkpoint per table: every page, and a final look at the start,
  // must report the same server position. Otherwise the pages mix states.
  const checkpoints = new Map<string, string>();
  const readPage = async (table: string, afterId: string | null, limit = 100) => {
    assertCurrent();
    const snapshot: CloneResult = unwrapRemoteSuccess(await remote.clone({
      clientId, tables: [table], includeJoins: true, strictPage: true, page: {
        table, afterId, limit,
      },
    }));
    const cursor = snapshot.cursors?.[table];
    if (!snapshot.ok || snapshot.completePage !== true || !Array.isArray(snapshot.data?.[table]) || typeof cursor !== "string") {
      throw new Error("Invalid server snapshot while reconciling offline relations");
    }
    // Edges move under their join store's own cursor, so those count too.
    for (const [key, position] of Object.entries(snapshot.cursors)) {
      if (key !== table && !joinEndpoints.has(key)) continue;
      if (checkpoints.get(key) !== undefined && checkpoints.get(key) !== position) throw new OfflineRepairCheckpointMoved();
      checkpoints.set(key, position);
    }
    for (const [key, rows] of Object.entries(snapshot.joins ?? {})) {
      if (!joinEndpoints.has(key)) continue;
      const joinRows = serverJoins.get(key) ?? new Map();
      for (const row of rows) joinRows.set(edgeKey(row.from, row.to), row);
      serverJoins.set(key, joinRows);
    }
    return snapshot;
  };
  for (const table of tables) {
    let afterId: string | null = null;
    const markers = new Set<string>();
    const records: Record<string, unknown>[] = [];
    do {
      const snapshot = await readPage(table, afterId);
      records.push(...snapshot.data[table]);
      const next: string | null = snapshot.next?.[table] ?? null;
      if (next !== null) {
        if (typeof next !== "string" || markers.has(next)) {
          throw new Error("Invalid server snapshot cursor while reconciling offline relations");
        }
        markers.add(next);
      }
      afterId = next;
    } while (afterId !== null);
    changes.records[table] = records;
  }
  for (const table of tables) await readPage(table, null, 1);

  for (const { resource, id } of targets.values()) {
    if (!tables.has(resource)) {
      assertCurrent();
      const { data } = unwrapRemoteSuccess<{ data: Record<string, unknown>[] }>(await remote.query({
        resource, version: definitions.get(resource)!.version, filters: { id: { eq: id } }, limit: 1,
        metadata: { includeTrashed: true, includeArchived: true, includeAncestorInactive: true },
      }));
      if (!Array.isArray(data) || data.length > 1 || (data.length === 1 && data[0]?.id !== id)) {
        throw new Error("Invalid server response while reconciling an offline mutation");
      }
      (changes.records[resource] ??= []).push(...data);
    }
    if (!changes.records[resource]?.some((row) => row.id === id)) {
      (changes.deleted[resource] ??= []).push(id);
    }
  }

  for (const [store, rows] of serverJoins) {
    changes.joins![store] = { upsert: [...rows.values()], delete: [] };
  }
  const decrypted = await decryptPullResultForE2ee(schema, e2ee, changes) as PullResultCanonical;
  const edgeIds = new Set(entries.flatMap((entry) => {
    const target = changelogTarget(entry);
    return target && entry.mutation.operation === "delete" ? [target.id] : [];
  }));
  const edgePairs = new Set<string>();
  for (const entry of entries) {
    const target = changelogTarget(entry);
    if (!target || typeof entry.mutation.relations !== "object" || entry.mutation.relations === null) continue;
    for (const [name, payload] of Object.entries(entry.mutation.relations as Record<string, unknown>)) {
      // Only that relation's own join stores can hold the edge it names, in the
      // direction the edit wrote it (a relation between a resource and itself has both).
      const match = findRelationMatch(schema, target.resource, name);
      if (match?.relation.type !== "many-many") continue;
      const { relation, direction } = match;
      const edgeStores = (otherId: string) => direction === "forward"
        ? endpointList(relation.to).map((to) => ({ store: getJoinStoreKey(target.resource, getRelationKeyName(relation, to), to), from: target.id, to: otherId }))
        : endpointList(relation.from).map((from) => ({ store: getJoinStoreKey(from, getRelationKeyName(relation, target.resource), target.resource), from: otherId, to: target.id }));
      try {
        for (const { toId } of normalizeRelationPayload(payload)) {
          for (const { store, from, to } of edgeStores(toId)) edgePairs.add(JSON.stringify([store, from, to]));
        }
      } catch {
        // A stale payload names no edge.
      }
    }
  }
  return { edgeIds, edgePairs, changes: decrypted, targets: new Set(targets.keys()), tables, joinEndpoints, resources: [...new Set([...tables, ...[...targets.values()].map(({ resource }) => resource)])] };
}


export async function includeMissingSnapshotRows(storage: DatafnStorageAdapter, repair: OfflineRepair): Promise<void> {
  // Only rows a queued edit could have created go: a local row the server never
  // had and no edit explains (an import) is not repair's to delete.
  for (const table of repair.tables) {
    const present = new Set(repair.changes.records[table].map((row) => row.id));
    repair.changes.deleted[table] = (await storage.listRecords(table)).map((row) => row.id)
      .filter((id): id is string => typeof id === "string" && !present.has(id) && repair.targets.has(JSON.stringify([table, id])));
  }
  for (const [store, [from, to]] of repair.joinEndpoints) {
    if (!repair.tables.has(from) && !repair.tables.has(to)) continue;
    const changes = (repair.changes.joins![store] ??= { upsert: [], delete: [] });
    const present = new Set(changes.upsert.map((row) => edgeKey(row.from, row.to)));
    for (const row of await storage.listJoinRows(store)) {
      if (typeof row.from !== "string" || typeof row.to !== "string") continue;
      if (!present.has(edgeKey(row.from, row.to)) && (repair.edgeIds.has(row.from) || repair.edgeIds.has(row.to) || repair.edgePairs.has(JSON.stringify([store, row.from, row.to])))) {
        changes.delete.push({ from: row.from, to: row.to });
      }
    }
  }
}
