import { QueryOptions, QueryResult } from "./types";
import { StorageAdapter } from "../storage/types";

function comparableValue(value: unknown): number | string | undefined {
  const normalized = value instanceof Date ? value.getTime() : value;
  if (typeof normalized === "string") return normalized;
  if (typeof normalized === "number" && Number.isFinite(normalized)) return normalized;
  return undefined;
}

function compareRangeValues(left: unknown, right: unknown): number {
  const first = comparableValue(left);
  const second = comparableValue(right);
  if (typeof first === "number" && typeof second === "number") {
    return first - second;
  }
  if (typeof first === "string" && typeof second === "string") {
    return first < second ? -1 : first > second ? 1 : 0;
  }
  return Number.NaN;
}

export class QueryEngine {
  private storage: StorageAdapter;

  constructor(storage: StorageAdapter) {
    this.storage = storage;
  }

  async execute(options: QueryOptions): Promise<QueryResult> {
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 0)) {
      throw new RangeError("WatchFn query: limit must be a non-negative integer");
    }
    const start = Date.now();
    let data = [...(await this.storage.getAll?.() ?? [])];

    // 1. Filter by metric
    if (options.metric) {
      data = data.filter((e) => e.name === options.metric || e.type === options.metric);
    }

    // 2. Filter by where clause
    if (options.where) {
      data = data.filter((e) => this.matches(e, options.where!));
    }

    if (options.orderBy) {
      const { field, direction } = options.orderBy;
      data.sort((a, b) => {
        const first = comparableValue(this.getFieldValue(a, field));
        const second = comparableValue(this.getFieldValue(b, field));
        if (first === undefined) return second === undefined ? 0 : 1;
        if (second === undefined) return -1;
        if (typeof first !== typeof second) return typeof first === "number" ? -1 : 1;
        return (direction === "asc" ? 1 : -1) * compareRangeValues(first, second);
      });
    }

    if (options.limit !== undefined) {
      data = data.slice(0, options.limit);
    }

    return {
      data,
      meta: {
        count: data.length,
        timeMs: Date.now() - start,
      },
    };
  }

  private matches(event: any, filters: any): boolean {
    for (const [field, filter] of Object.entries(filters)) {
      const value = this.getFieldValue(event, field);
      
      if (typeof filter !== "object" || filter === null || filter instanceof RegExp) {
        if (value !== filter) return false;
      } else {
        const f = filter as any;
        // Operator logic
        if ("eq" in f && value !== f.eq) return false;
        if ("neq" in f && value === f.neq) return false;
        if ("gt" in f && !(compareRangeValues(value, f.gt) > 0)) return false;
        if ("gte" in f && !(compareRangeValues(value, f.gte) >= 0)) return false;
        if ("lt" in f && !(compareRangeValues(value, f.lt) < 0)) return false;
        if ("lte" in f && !(compareRangeValues(value, f.lte) <= 0)) return false;
        if ("contains" in f && !String(value).includes(f.contains)) return false;
        if ("exists" in f && f.exists === (value === undefined || value === null)) return false;
      }
    }
    return true;
  }

  private getFieldValue(event: any, path: string): any {
    if (path.startsWith("properties.")) {
        return event.properties?.[path.split(".")[1]];
    }
    return event[path] ?? event.properties?.[path];
  }
}
