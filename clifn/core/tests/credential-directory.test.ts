import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCredentialStore } from "../src/credentials.js";
import { classifyRunnerError } from "../src/errors.js";
import * as root from "../src/index.js";

const posix = process.platform !== "win32";
const profile = { backend: "https://example.test", key: "test-api-key" };

let workspace: string;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "clifn-credential-dir-"));
});
afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

function thrown(action: () => unknown): Error & { code?: unknown } {
  try {
    action();
  } catch (error) {
    return error as Error & { code?: unknown };
  }
  throw new Error("expected the action to throw");
}

describe("credentials directory", () => {
  it("rejects a symbolic link to a directory and writes nothing through it", () => {
    const target = join(workspace, "elsewhere");
    mkdirSync(target);
    const link = join(workspace, "config");
    symlinkSync(target, link, "dir");
    const store = createCredentialStore(join(link, "credentials"));

    const error = thrown(() => store.setProfile("default", profile));
    expect(error.code).toBe("CLIFN_CREDENTIAL_DIRECTORY_SYMLINK");
    expect(error.message).toBe("CLIFN_CREDENTIAL_DIRECTORY_SYMLINK");
    expect(readdirSync(target)).toEqual([]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it.each(["//", "/./", "/.//./"])("rejects a linked directory spelled with %j before the file name", (spelling) => {
    const target = join(workspace, "elsewhere");
    mkdirSync(target);
    const link = join(workspace, "config");
    symlinkSync(target, link, "dir");
    const store = createCredentialStore(`${link}${spelling}credentials`);

    expect(thrown(() => store.setProfile("default", profile)).code).toBe("CLIFN_CREDENTIAL_DIRECTORY_SYMLINK");
    expect(readdirSync(target)).toEqual([]);
  });

  it.runIf(posix)("keeps an existing directory mode when the path has extra separators", () => {
    const dir = join(workspace, "config");
    mkdirSync(dir);
    chmodSync(dir, 0o750);
    createCredentialStore(`${dir}//./credentials`).setProfile("default", profile);

    expect(statSync(dir).mode & 0o777).toBe(0o750);
    expect(createCredentialStore(join(dir, "credentials")).getProfile("default")).toEqual(profile);
  });

  it("rejects a dangling symbolic link without creating its target", () => {
    const target = join(workspace, "missing");
    const link = join(workspace, "config");
    symlinkSync(target, link, "dir");
    const store = createCredentialStore({ path: join(link, "credentials") });

    expect(thrown(() => store.setProfile("default", profile)).code).toBe("CLIFN_CREDENTIAL_DIRECTORY_SYMLINK");
    expect(existsSync(target)).toBe(false);
  });

  it("reports a file at the directory path as ENOTDIR", () => {
    const file = join(workspace, "config");
    writeFileSync(file, "test-content");
    const store = createCredentialStore(join(file, "credentials"));

    expect(thrown(() => store.setProfile("default", profile)).code).toBe("ENOTDIR");
    expect(readFileSync(file, "utf8")).toBe("test-content");
  });

  it.runIf(posix)("keeps the mode of an existing real directory", () => {
    const dir = join(workspace, "config");
    mkdirSync(dir);
    chmodSync(dir, 0o750);
    const store = createCredentialStore(join(dir, "credentials"));

    store.setProfile("default", profile);
    expect(store.getProfile("default")).toEqual(profile);
    expect(statSync(dir).mode & 0o777).toBe(0o750);
    expect(statSync(join(dir, "credentials")).mode & 0o777).toBe(0o600);
  });

  it.runIf(posix)("creates a missing directory with mode 0700", () => {
    const dir = join(workspace, "nested", "config");
    const store = createCredentialStore(join(dir, "credentials"));

    store.setProfile("default", profile);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("lets cooperating processes create the same directory at once", async () => {
    const dir = join(workspace, "shared", "config");
    const source = fileURLToPath(new URL("../src/credentials.ts", import.meta.url));
    // Each process retries only on a busy lock, so every profile lands once the directory exists.
    const script = `
      import { createJiti } from "jiti";
      const [source, path, name] = process.argv.slice(1);
      const jiti = createJiti(source, { fsCache: false });
      const { createCredentialStore } = await jiti.import(source);
      const store = createCredentialStore(path);
      for (let attempt = 0; ; attempt += 1) {
        try {
          store.setProfile(name, { backend: "https://example.test", key: "test-api-key" });
          break;
        } catch (error) {
          if (error.code !== "CLIFN_CREDENTIAL_STORE_BUSY" || attempt > 500) throw error;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
    `;
    const names = ["one", "two", "three", "four"];
    const results = await Promise.all(
      names.map(
        (name) =>
          new Promise<{ code: number | null; stderr: string }>((resolve) => {
            const child = spawn(
              process.execPath,
              ["--input-type=module", "-e", script, source, join(dir, "credentials"), name],
              { env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "ignore", "pipe"] },
            );
            let stderr = "";
            child.stderr.on("data", (chunk) => (stderr += chunk));
            child.on("close", (code) => resolve({ code, stderr }));
          }),
      ),
    );

    for (const result of results) expect(result.code, result.stderr).toBe(0);
    expect(createCredentialStore(join(dir, "credentials")).listProfiles().sort()).toEqual([...names].sort());
    if (posix) expect(statSync(dir).mode & 0o777).toBe(0o700);
  }, 30_000);
});

describe("credential error codes", () => {
  it("adds a code to a busy store while keeping its message and the lock-open cause", () => {
    const path = join(workspace, "credentials");
    writeFileSync(`${path}.lock`, "other-writer");
    const error = thrown(() => createCredentialStore(path).setProfile("default", profile));

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("CLIFN_CREDENTIAL_STORE_BUSY");
    expect(error.message).toBe("CLIFN_CREDENTIAL_STORE_BUSY");
    expect((error.cause as NodeJS.ErrnoException).code).toBe("EEXIST");
  });

  it.runIf(posix)("adds a code to a symbolic link credentials file", () => {
    const target = join(workspace, "target");
    writeFileSync(target, "[default]\nbackend=https://example.test\nkey=test-api-key\n");
    const path = join(workspace, "credentials");
    symlinkSync(target, path);
    const error = thrown(() => createCredentialStore(path).getProfile("default"));

    expect(error.code).toBe("CLIFN_CREDENTIAL_SYMLINK");
    expect(error.message).toBe("CLIFN_CREDENTIAL_SYMLINK");
  });

  it.each(["", "__proto__", "constructor", "prototype"])("adds a code to the invalid profile name %j", (name) => {
    const error = thrown(() => createCredentialStore(join(workspace, "credentials")).setProfile(name, profile));

    expect(error.code).toBe("CLIFN_INVALID_PROFILE_NAME");
    expect(error.message).toBe("CLIFN_INVALID_PROFILE_NAME");
  });

  it("keeps the fixed runner descriptions for coded credential errors", () => {
    const path = join(workspace, "credentials");
    writeFileSync(`${path}.lock`, "other-writer");
    const busy = thrown(() => createCredentialStore(path).setProfile("default", profile));

    expect(classifyRunnerError(busy).error).toEqual({
      code: "CLIFN_CREDENTIAL_STORE_BUSY",
      message: "The credential store is locked by another writer; try again when it has finished.",
    });
    expect(classifyRunnerError(Object.assign(new Error("CLIFN_CREDENTIAL_DIRECTORY_SYMLINK"), { code: "CLIFN_CREDENTIAL_DIRECTORY_SYMLINK" })).error).toEqual({
      code: "CLIFN_CREDENTIAL_DIRECTORY_SYMLINK",
      message: "The credentials directory is a symbolic link, so it was not used.",
    });
    // A caller's own code with a different message keeps that message.
    expect(classifyRunnerError(Object.assign(new Error("custom text"), { code: "CLIFN_CREDENTIAL_STORE_BUSY" })).error).toEqual({
      code: "CLIFN_CREDENTIAL_STORE_BUSY",
      message: "custom text",
    });
  });

  it("exports the credential store from the package root", () => {
    expect(root.createCredentialStore).toBe(createCredentialStore);
  });
});
