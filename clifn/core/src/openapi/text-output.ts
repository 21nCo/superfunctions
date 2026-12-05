import { createOutput } from "../output.js";
import { serializeJson } from "../output-json.js";
import { isObject } from "./params.js";
import { terminalSafe } from "./problems.js";

function textValue(value: unknown): string {
  return terminalSafe(typeof value === "string" ? value : JSON.stringify(value));
}

export function writeTextResult(result: unknown, stdout?: (text: string) => void): void {
  if (result === undefined) {
    return;
  }
  // Choose the layout from the shared output serializer's projection, including nulls for array holes.
  const data: unknown = JSON.parse(serializeJson(result));
  const write = stdout ?? ((text: string) => process.stdout.write(text));
  if (Array.isArray(data) && data.every(isObject)) {
    const keys = new Set(data.flatMap(Object.keys));
    const output = createOutput({ stdout: write });
    if (keys.size === 0) {
      output.table({ columns: ["value"], rows: data.map(() => ({ value: "{}" })) });
      return;
    }
    // Escape literal backslashes too, so a control character and its literal escape remain distinct columns.
    const headers = new Map([...keys].map((key) => [key, terminalSafe(key.replaceAll("\\", "\\\\"))]));
    const rows = data.map((row) => {
      const cells = Object.create(null) as Record<string, string>;
      for (const [key, value] of Object.entries(row)) {
        cells[headers.get(key)!] = textValue(value);
      }
      return cells;
    });
    output.table({ columns: [...headers.values()], rows });
    return;
  }
  const entries = isObject(data) ? Object.entries(data) : [];
  write(entries.length > 0
    ? entries.map(([key, value]) => `${terminalSafe(key)}: ${textValue(value)}\n`).join("")
    : `value: ${textValue(data)}\n`);
}
