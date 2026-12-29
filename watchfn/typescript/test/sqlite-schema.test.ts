import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SQLITE_EVENTS_TABLE, createSqliteStorage, getSchema } from "../src/sqlite.js";

interface Column { name: string; type: string; notnull: number; pk: number }
interface Index { name: string; unique: number; origin: string }

/** The SQLite column type that the Superfunctions CLI maps each field type to. */
const COLUMN_TYPES: Record<string, string> = { number: "INTEGER", bigint: "BLOB", string: "TEXT", json: "TEXT" };

describe("getSchema of the SQLite storage", () => {
  it("returns version 1 and one table without a database", () => {
    const { version, schemas } = getSchema();
    expect(version).toBe(1);
    expect(schemas.map((table) => table.modelName)).toEqual(["watchfn_events"]);
  });

  it("returns a fresh description on every call", () => {
    getSchema().schemas[0].fields = {};
    expect(Object.keys(getSchema().schemas[0].fields)).not.toEqual([]);
  });

  it("keeps an edit of one column away from the other columns and later calls", () => {
    const untouched = structuredClone(getSchema());
    for (const name of Object.keys(untouched.schemas[0].fields)) {
      const edited = getSchema();
      const { [name]: field, ...others } = edited.schemas[0].fields;
      field.required = !field.required;
      field.type = "boolean";
      const { [name]: _, ...expected } = untouched.schemas[0].fields;
      expect(others, name).toEqual(expected);
      expect(getSchema(), name).toEqual(untouched);
    }
  });

  it("shares no object between two calls", () => {
    const objects = (value: unknown): object[] =>
      typeof value === "object" && value !== null ? [value, ...Object.values(value).flatMap(objects)] : [];
    const first = objects(getSchema());
    expect(new Set(first).size).toBe(first.length);
    const second = new Set(objects(getSchema()));
    expect(first.filter((object) => second.has(object))).toEqual([]);
  });

  describe("compared with the table that open() creates", () => {
    let sqlite: Database.Database;
    const [table] = getSchema().schemas;
    const columns = () => sqlite.pragma(`table_info(${SQLITE_EVENTS_TABLE})`) as Column[];
    const indexes = () => sqlite.pragma(`index_list(${SQLITE_EVENTS_TABLE})`) as Index[];
    const indexColumns = (name: string) => (sqlite.pragma(`index_info(${name})`) as { name: string }[]).map((column) => column.name);

    beforeEach(async () => {
      sqlite = new Database(":memory:");
      await createSqliteStorage({ adapter: drizzleAdapter({ db: drizzle(sqlite), dialect: "sqlite" }) }).open();
    });
    afterEach(() => sqlite.close());

    it("names every table", () => {
      const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!'").all();
      expect(tables).toEqual(getSchema().schemas.map(({ modelName }) => ({ name: modelName })));
    });

    it("has the same columns, types and required columns", () => {
      const described = Object.entries(table.fields).map(([name, field]) => ({
        name: field.fieldName ?? name,
        type: COLUMN_TYPES[field.type],
        required: field.required === true,
      }));
      // SQLite reports the integer primary key as nullable, although it always has a value.
      expect(described).toEqual(columns().map(({ name, type, notnull, pk }) => ({ name, type, required: notnull === 1 || pk > 0 })));
    });

    it("has the same unique columns", () => {
      // One list of columns per key, so that a key over several columns does not count as a unique column.
      const described = Object.entries(table.fields).filter(([, field]) => field.unique).map(([name]) => [name]);
      const primary = columns().filter(({ pk }) => pk > 0).map(({ name }) => name);
      const unique = indexes().filter(({ origin }) => origin === "u").map(({ name }) => indexColumns(name));
      expect(described.sort()).toEqual([primary, ...unique].sort());
    });

    it("has the same indexes", () => {
      const created = indexes().filter(({ origin }) => origin === "c").map(({ name, unique }) => ({ name, fields: indexColumns(name), unique: unique === 1 }));
      const described = (table.indexes ?? []).map(({ name, fields, unique }) => ({ name, fields, unique: unique === true }));
      const byName = (left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name);
      expect(described.sort(byName)).toEqual(created.sort(byName));
    });
  });
});
