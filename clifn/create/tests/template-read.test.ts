import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { compareCodeUnits, readTemplate, type TemplateFile } from "../src/template.js";

/** Reads in progress, each of which holds one file open, and the most there were at once. */
const reads = vi.hoisted(() => ({ open: 0, most: 0, total: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = async (...args: Parameters<typeof actual.readFile>) => {
    reads.total += 1;
    reads.open += 1;
    reads.most = Math.max(reads.most, reads.open);
    try {
      return await actual.readFile(...args);
    } finally {
      reads.open -= 1;
    }
  };
  return { ...actual, readFile };
});

const FOLDERS = ["", "docs", "src", "src/commands", "src/commands/nested", "test"];
const FILES_PER_FOLDER = 10;

let root: string;
let result: TemplateFile[];
const expected: TemplateFile[] = [];

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "clifn-template-read-"));
  for (const folder of FOLDERS) {
    await mkdir(path.join(root, folder), { recursive: true });
    for (let index = 0; index < FILES_PER_FOLDER; index += 1) {
      const file = path.posix.join(folder, `file-${index}.txt`);
      const content = `content of ${file}\n`;
      await writeFile(path.join(root, file), content);
      expected.push({ path: file, content });
    }
  }
  result = await readTemplate(root);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("readTemplate on a template of 60 files in several folders", () => {
  it("has at most one file open at a time", () => {
    expect(reads).toEqual({ open: 0, most: 1, total: 60 });
  });

  it("returns every file with its content, sorted by path", () => {
    expect(result).toHaveLength(60);
    expect(result).toEqual(expected.sort((a, b) => compareCodeUnits(a.path, b.path)));
  });
});
