type Row = Record<string, any>;

/** Key of a row whose id was already taken by another namespace. An object, so it never equals an id. */
class SharedIdKey {
  constructor(readonly id: unknown) {}
}

/**
 * The rows of one table in insertion order. A row is stored under its id, or
 * under a `SharedIdKey` when a row of another namespace already holds that id.
 */
export class MemoryRows extends Map<unknown, Row> {
  readonly #sharedKeys = new Map<unknown, Set<SharedIdKey>>();

  /**
   * The free key for a new row, or undefined when its id is taken: by any row
   * of the table, or with a namespace column by a row of the same namespace.
   */
  freeKey(row: Row, namespaceColumn: string | undefined): unknown {
    const sharedKeys = this.#sharedKeys.get(row.id);
    if (namespaceColumn === undefined) return this.has(row.id) || sharedKeys ? undefined : row.id;
    for (const key of [row.id, ...(sharedKeys ?? [])]) {
      const holder = this.get(key);
      if (holder && holder[namespaceColumn] === row[namespaceColumn]) return undefined;
    }
    return this.has(row.id) ? new SharedIdKey(row.id) : row.id;
  }

  override set(key: unknown, row: Row): this {
    if (key instanceof SharedIdKey) {
      const sharedKeys = this.#sharedKeys.get(key.id) ?? new Set();
      this.#sharedKeys.set(key.id, sharedKeys.add(key));
    }
    return super.set(key, row);
  }

  override delete(key: unknown): boolean {
    if (key instanceof SharedIdKey) {
      const sharedKeys = this.#sharedKeys.get(key.id);
      sharedKeys?.delete(key);
      if (sharedKeys?.size === 0) this.#sharedKeys.delete(key.id);
    }
    return super.delete(key);
  }

  override clear(): void {
    this.#sharedKeys.clear();
    super.clear();
  }
}
