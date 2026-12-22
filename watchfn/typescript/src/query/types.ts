export type QueryOperator = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains" | "exists";

export interface QueryFilter {
  [field: string]: any | { [op in QueryOperator]?: any };
}

export interface QueryOptions {
  metric?: string;
  where?: QueryFilter;
  orderBy?: { field: string; direction: "asc" | "desc" };
  limit?: number;
}

export interface QueryResult {
  data: any[];
  meta: {
    count: number;
    timeMs: number;
  };
}
