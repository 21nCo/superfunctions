import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTemplate } from "../src/template.js";

/** What `symlink` fails with where the platform or the account may not create links, such as Windows by default. */
const LINKS_NOT_ALLOWED = new Set(["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "clifn-template-read-links-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("readTemplate on a template that holds links", () => {
  it("returns the regular file and leaves out a link to a file and a link to a folder", async ({ skip }) => {
    // The links' targets are outside the template, so only following or returning a link can add an entry.
    const template = path.join(root, "template");
    const outside = path.join(root, "outside");
    await mkdir(template);
    await mkdir(outside);
    await writeFile(path.join(template, "regular.txt"), "regular\n");
    await writeFile(path.join(outside, "target.txt"), "linked\n");
    try {
      await symlink(path.join(outside, "target.txt"), path.join(template, "linked-file.txt"), "file");
      await symlink(outside, path.join(template, "linked-folder"), "dir");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      skip(LINKS_NOT_ALLOWED.has(code), `links cannot be created here (${code})`);
      throw error;
    }

    expect(await readTemplate(template)).toEqual([{ path: "regular.txt", content: "regular\n" }]);
  });
});
