import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

function read(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

function schemaKeys(schema: unknown): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  const fields = Object.entries(schema);
  return fields.flatMap(([key, value]) => [
    ...(key === "properties" ? Object.keys(value) : []),
    ...schemaKeys(value),
  ]);
}

it("documents every configuration key and CLI flag in the SDK and bare READMEs", () => {
  const schema = JSON.parse(read("../schema/iconfn.config.schema.json"));
  const flags = Array.from(read("../src/command.ts").matchAll(/--[a-z][a-z-]*/g), ([flag]) => flag);
  const keys = [...new Set(schemaKeys(schema))];
  expect(keys).toContain("targets");
  expect(flags).toContain("--version");
  for (const file of ["../README.md", "../../bare/README.md"]) {
    const readme = read(file);
    expect(keys.filter((key) => !readme.includes(`\`${key}\``)), file).toEqual([]);
    expect([...new Set(flags)].filter((flag) => !readme.includes(flag)), file).toEqual([]);
  }
});
