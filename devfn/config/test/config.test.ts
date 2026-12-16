import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { classifyLegacyDarwinIdentity, classifyProcessIdentity, processBirthSignature, processIdentityStatus, discoverProject, renderDevFnConfig, isCredentialKey, loadTrustedDevFnConfig, trustProject, validateDevFnConfig, validateDevFnPolicy } from "../src/index.js";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

// Removed after each test, whether it passes, fails or times out.
const tempDir = temporaryDirectories(afterEach);

describe("DevFn configuration", () => {
  it("validates resource kinds, targets and namespaces without reading secrets", () => {
    const base = (resource: Record<string, unknown>, extra: Record<string, unknown> = {}) => validateDevFnConfig({ version: 1, project: { id: "fixture" },
      ports: { db: {} }, services: { db: { adapter: "compose", service: "db", ports: { db: 5432 } } },
      resources: { data: resource }, profiles: { default: { services: ["db"] } }, ...extra });
    const local = { node: "db", port: "db", scheme: "postgres", secrets: { password: "DB_PASSWORD" } };
    expect(base({ kind: "database", targets: { local } }).resources?.data).toEqual({ kind: "database", targets: { local } });
    expect(() => base({ kind: "queue", targets: { local } })).toThrow("kind must be one of");
    expect(() => base({ kind: "database" })).toThrow("at least one target");
    expect(() => base({ kind: "service", targets: { local }, namespace: { sharing: "shared" } })).toThrow("unavailable for service resources");
    expect(() => base({ kind: "broker", targets: { local } })).toThrow("at least one topic");
    expect(() => base({ kind: "cache", targets: { local }, topics: ["jobs"] })).toThrow("not a field of cache resources");
    expect(() => base({ kind: "browser", targets: { local } })).toThrow("browser metadata has no targets");
    expect(() => base({ kind: "database", targets: { local }, namespace: { sharing: "sometimes" } })).toThrow("isolated or shared");
    expect(() => base({ kind: "database", targets: { local }, namespace: { level: "schema" } })).toThrow("required exactly when level is schema");
    expect(() => base({ kind: "database", targets: { local }, namespace: { base: "Bad-Name" } })).toThrow("valid database namespace base");
    expect(() => base({ kind: "database", targets: { local: { ...local, secrets: { password: "DEVFN_SECRET" } } } })).toThrow("reserved for DevFn startup");
    expect(() => base({ kind: "database", targets: { local: { ...local, path: "/app" } } })).toThrow("cannot name a database");
    expect(() => base({ kind: "database", targets: { remote: { url: "postgres://db.example.test/app" } } })).toThrow("explicit port");
    expect(() => base({ kind: "database", targets: { remote: { url: "postgres://db.example.test:5432/app" } } })).toThrow("cannot name a database");
    const authenticatedService = new URL("https://api.example.test");
    authenticatedService.username = "test-user";
    expect(() => base({ kind: "service", targets: { remote: { url: authenticatedService.href } } })).toThrow("must not embed credentials");
    expect(() => base({ kind: "service", targets: { local: { node: "db", port: "db", host: "0.0.0.0" } } })).toThrow("not a local target field");
    expect(() => base({ kind: "service", targets: { local } }, { processes: { app: { adapter: "command", command: ["app"], resources: ["data", "data"] } } })).toThrow("each entry once");
  });

  it("validates finite task contracts and keeps tasks from serving", () => {
    const base = (task: unknown, process: Record<string, unknown> = {}) => validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { web: {} },
      processes: { setup: { adapter: "command", command: ["setup"], task, ...process } }, profiles: { default: { processes: ["setup"] } } });
    expect(base({}).processes?.setup.task).toEqual({ rerun: "on-change", idempotent: false, retries: 0, timeoutMs: 600_000 });
    expect(base({ rerun: "always", idempotent: true, retries: 2, timeoutMs: 1000, inputs: ["migrations", "schema.sql"] }).processes?.setup.task)
      .toEqual({ rerun: "always", idempotent: true, retries: 2, timeoutMs: 1000, inputs: ["migrations", "schema.sql"] });
    expect(() => base(null)).toThrow("must be an object");
    expect(() => base({ rerun: "sometimes" })).toThrow("on-change, always or once");
    // Only an omitted policy defaults; null is no policy and is rejected, never run as on-change.
    for (const field of ["rerun", "idempotent", "retries", "timeoutMs"]) expect(() => base({ [field]: null }), field).toThrow(field);
    expect(() => base({ idempotent: "yes" })).toThrow("must be a boolean");
    expect(() => base({ rerun: "always" })).toThrow("requires idempotent: true");
    expect(() => base({ retries: 1 })).toThrow("never repeated automatically");
    expect(() => base({ retries: 6, idempotent: true })).toThrow("retries");
    expect(() => base({ timeoutMs: 0 })).toThrow("timeoutMs");
    expect(() => base({ inputs: ["../outside"] })).toThrow("inside the repository");
    expect(() => base({ inputs: ["a", "a"] })).toThrow("each entry once");
    expect(() => base({}, { ports: ["web"] })).toThrow("cannot be declared by a task");
    expect(() => base({}, { health: { type: "tcp", port: "web" } })).toThrow("cannot be declared by a task");
    expect(() => base({}, { exposure: "public" })).toThrow("cannot be public for a task");
    const service = (extra: Record<string, unknown>) => validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { db: {} },
      services: { seed: { adapter: "compose", service: "seed", task: {}, ...extra } }, profiles: { default: { services: ["seed"] } } });
    expect(service({}).services?.seed.task?.rerun).toBe("on-change");
    expect(() => service({ persistent: true })).toThrow("cannot be declared by a task");
    expect(() => service({ ports: { db: 5432 } })).toThrow("cannot be declared by a task");
    // A task has no ports, so it can never provide a resource target.
    expect(() => validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { db: {} },
      processes: { setup: { adapter: "command", command: ["setup"], task: {} } },
      resources: { data: { kind: "database", targets: { local: { node: "setup", port: "db" } } } }, profiles: { default: { processes: ["setup"] } } })).toThrow("not an exposed port");
    expect(validateDevFnConfig({ version: 1, project: { id: "fixture" }, processes: { app: { adapter: "command", command: ["app"] } }, profiles: { default: {} } }).processes?.app).not.toHaveProperty("task");
  });

  it("reports the manifest version before task contracts and keeps a task in loaded manifests", async () => {
    expect(() => validateDevFnConfig({ version: 2, processes: { migrate: { task: {} } } })).toThrow("config.version must be 1.");
    const root = await mkdtemp(path.join(tmpdir(), "devfn-task-config-"));
    try {
      const stateDir = path.join(root, "state");
      const configPath = path.join(root, "devfn.config.json");
      await writeFile(configPath, JSON.stringify({ version: 1, project: { id: "fixture" }, profiles: { default: {} },
        processes: { migrate: { adapter: "command", command: ["migrate"], task: { rerun: "once" } } } }));
      await trustProject(root, configPath, stateDir);
      const loaded = await loadTrustedDevFnConfig({ cwd: root, configPath, stateDir });
      expect(loaded.config.processes?.migrate.task).toEqual({ rerun: "once", idempotent: false, retries: 0, timeoutMs: 600_000 });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("accepts only selected proxy routes as tunnel routes and keeps provider credentials out of the manifest", () => {
    const base = { version: 1, project: { id: "fixture" }, ports: { web: {} }, hostnames: { web: { target: "web" }, admin: { target: "web", profiles: ["default"] } } };
    const profile = (tunnel: unknown, proxy = true) => validateDevFnConfig({ ...base, profiles: { default: { proxy: true }, share: { proxy, tunnel } } });
    expect(profile({ binding: "preview", routes: ["web"] }).profiles.share.tunnel).toEqual({ binding: "preview", routes: ["web"] });
    expect(() => profile({ binding: "preview", routes: ["web"] }, false)).toThrow("requires proxy: true");
    expect(() => profile({ binding: "preview", routes: ["admin"] })).toThrow("not a hostname route of this profile");
    expect(() => profile({ binding: "preview", routes: [] })).toThrow("each public route once");
    expect(() => profile({ binding: "preview", routes: ["web"], apiToken: "x" })).toThrow("belong to the machine binding");
    expect(() => profile({ binding: "Preview", routes: ["web"] })).toThrow("registered tunnel binding name");
  });

  it("treats a recorded process as gone only when its PID is absent or a readable birth signature differs", () => {
    expect(classifyProcessIdentity(false, "birth")).toBe("exited");
    expect(classifyProcessIdentity(true, "birth", "birth")).toBe("running");
    expect(classifyProcessIdentity(true, "birth", "other")).toBe("identity-mismatch");
    expect(classifyProcessIdentity(true, "birth", undefined)).toBe("unverified");
    expect(classifyProcessIdentity(true, undefined, "birth")).toBe("unverified");
    // Signatures read in different formats cannot be compared.
    expect(classifyProcessIdentity(true, "darwin:Fri Oct  9 22:05:33 2026", "darwin-utc:Fri Oct  9 22:05:33 2026")).toBe("unverified");
  });

  it.skipIf(process.platform !== "darwin")("reads the same birth signature whatever time zone and locale DevFn runs in", async () => {
    const saved = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL };
    const baseline = await processBirthSignature(process.pid);
    try {
      expect(baseline).toBeTruthy();
      for (const [TZ, LC_ALL] of [["UTC", "C"], ["Pacific/Kiritimati", "fr_FR.UTF-8"], ["America/Los_Angeles", "ja_JP.UTF-8"]]) {
        Object.assign(process.env, { TZ, LC_ALL });
        expect(await processBirthSignature(process.pid)).toBe(baseline);
        expect(await processIdentityStatus(process.pid, baseline)).toBe("running");
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  it("decides a legacy darwin signature by the record's UTC time, never by caller-rendered text", () => {
    const recordedAt = "2026-10-09T18:00:05.000Z";
    // The recorded process started before its record was written.
    expect(classifyLegacyDarwinIdentity("Fri Oct  9 18:00:00 2026", recordedAt)).toBe("running");
    expect(classifyLegacyDarwinIdentity("Thu Oct  8 09:00:00 2026", recordedAt)).toBe("running");
    // A PID reused by a process born an hour later renders as 18:00 in a
    // caller one hour behind UTC, matching the legacy text; its pinned UTC
    // start after the record proves it is another process.
    expect(classifyLegacyDarwinIdentity("Fri Oct  9 19:00:00 2026", recordedAt)).toBe("identity-mismatch");
    // Within the clock tolerance, unparseable readings and records without a time prove nothing.
    expect(classifyLegacyDarwinIdentity("Fri Oct  9 18:00:06 2026", recordedAt)).toBe("unverified");
    expect(classifyLegacyDarwinIdentity("ven.  9 oct 18:00:00 2026", recordedAt)).toBe("unverified");
    expect(classifyLegacyDarwinIdentity("Fri Oct  9 18:00:00 2026", undefined)).toBe("unverified");
    expect(classifyLegacyDarwinIdentity("Fri Oct  9 18:00:00 2026", "not a time")).toBe("unverified");
    expect(classifyLegacyDarwinIdentity(undefined, recordedAt)).toBe("unverified");
  });

  it.skipIf(process.platform !== "darwin")("judges a live legacy signature by its record time whatever the caller's time zone", async () => {
    const saved = process.env.TZ;
    const lstart = async (TZ: string) => (await promisify(execFile)("ps", ["-o", "lstart=", "-p", String(process.pid)], { env: { ...process.env, TZ, LC_ALL: "C" } })).stdout.trim();
    try {
      // Recorded by an earlier release in a caller one hour behind UTC.
      const legacy = `darwin:${await lstart("UTC+1")}`;
      for (const TZ of ["UTC+1", "UTC", "Pacific/Kiritimati"]) {
        process.env.TZ = TZ;
        expect(await processIdentityStatus(process.pid, legacy, new Date().toISOString())).toBe("running");
        // Equal text alone, without a record time, no longer identifies it.
        expect(await processIdentityStatus(process.pid, legacy)).toBe("unverified");
        // A record written before this process started belonged to another one.
        expect(await processIdentityStatus(process.pid, legacy, new Date(Date.now() - 3_600_000 - process.uptime() * 1000).toISOString())).toBe("identity-mismatch");
      }
    } finally {
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
  });

  it("rejects case-colliding allowlist and secret keys at schema validation", () => {
    const base = { version: 1, project: { id: "x" }, profiles: { default: {} } };
    expect(() => validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], envAllowlist: ["MODE", "mode"] } } }))
      .toThrow(/colliding environment keys/);
    expect(() => validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"],
      envAllowlist: ["API_TOKEN", "api_token"], secretEnv: ["API_TOKEN", "api_token"] } } }))
      .toThrow(/colliding environment keys/);
    expect(isCredentialKey("API_KEYS")).toBe(true);
    expect(isCredentialKey("THEME")).toBe(false);
  });
  it("classifies credential aliases across separators, case boundaries and documented compact qualifiers", () => {
    for (const alias of ["key", "pass", "passcode", "passphrase", "pwd", "auth", "sig", "token", "secret", "password", "cred", "credential", "creds"]) {
      for (const separator of ["_", "-", "."]) expect(isCredentialKey(`db${separator}${alias}`)).toBe(true);
      for (const prefix of ["DB", "db", "Db"]) {
        expect(isCredentialKey(`${prefix}${alias.toUpperCase()}`)).toBe(true);
        expect(isCredentialKey(`${prefix}${alias[0].toUpperCase()}${alias.slice(1)}`)).toBe(true);
        expect(isCredentialKey(`${prefix}USER${alias.toUpperCase()}`)).toBe(true);
      }
      expect(isCredentialKey(`api_${alias}_value`)).toBe(true);
    }
    for (const ordinary of ["MONKEY", "compass", "PASSAGE", "KEYSTONE", "DB_MODE", "DATABASE", "authority", "tokenize", "task_status_enabled"]) {
      expect(isCredentialKey(ordinary)).toBe(false);
    }
    for (const alias of ["password", "pass", "pwd"]) {
      for (const name of [`PG${alias.toUpperCase()}`, `pg${alias}`, `Pg${alias[0].toUpperCase()}${alias.slice(1)}`, `pg_${alias}`]) {
        expect(isCredentialKey(name)).toBe(true);
      }
    }
    for (const ordinary of ["PGPORT", "PGHOST", "PGDATABASE", "PGUSER", "PAGE", "PAGING"]) expect(isCredentialKey(ordinary)).toBe(false);
  });

  it("classifies numbered credential keys without treating ordinary numbered keys as secrets", () => {
    for (const key of ["PASSWORD1", "API_TOKEN2", "AUTHORIZATION2", "DB_PASS3", "DBSIG4", "session-id_5"]) {
      expect(isCredentialKey(key)).toBe(true);
    }
    for (const key of ["PAGE1", "DB_MODE2", "PGPORT3", "REQUEST_ID4"]) expect(isCredentialKey(key)).toBe(false);
    const base = { version: 1, project: { id: "x" }, profiles: { default: {} } };
    for (const key of ["PASSWORD1", "API_TOKEN2", "AUTHORIZATION2"]) {
      expect(() => validateDevFnConfig({ ...base, profiles: { default: { environment: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(() => validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], env: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(() => validateDevFnConfig({ ...base, services: { app: { adapter: "compose", service: "app", env: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], envAllowlist: [key], secretEnv: [key] } } }).processes?.app.secretEnv).toEqual([key]);
    }
  });
  it("rejects compact credential suffixes in literal maps while retaining ordinary keys and secret inheritance", () => {
    const base = { version: 1, project: { id: "x" }, profiles: { default: {} } };
    for (const key of ["MYPASSWORD", "GITHUBTOKEN", "requestSecret2"]) {
      expect(isCredentialKey(key)).toBe(true);
      expect(() => validateDevFnConfig({ ...base, profiles: { default: { environment: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(() => validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], env: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(() => validateDevFnConfig({ ...base, services: { app: { adapter: "compose", service: "app", env: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], envAllowlist: [key], secretEnv: [key] } } }).processes?.app.secretEnv).toEqual([key]);
    }
    for (const key of ["MONKEY", "compass", "PAGE2", "GITHUBISSUE"]) expect(isCredentialKey(key)).toBe(false);
  });
  it("classifies compact API and access keys with arbitrary qualifiers", () => {
    const base = { version: 1, project: { id: "x" }, profiles: { default: {} } };
    for (const key of ["MYAPIKEY", "GITHUBAPIKEY2", "MYACCESSKEY", "githubAccessKey3"]) {
      expect(isCredentialKey(key)).toBe(true);
      expect(() => validateDevFnConfig({ ...base, profiles: { default: { environment: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(() => validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], env: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(() => validateDevFnConfig({ ...base, services: { app: { adapter: "compose", service: "app", env: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], envAllowlist: [key], secretEnv: [key] } } }).processes?.app.secretEnv).toEqual([key]);
    }
    for (const key of ["MONKEY", "APIKEYSTONE", "ACCESSKEYBOARD", "GITHUBISSUE", "PAGE2"]) expect(isCredentialKey(key)).toBe(false);
  });
  it("classifies compact secret keys and access key IDs before accepting literals", () => {
    const base = { version: 1, project: { id: "x" }, profiles: { default: {} } };
    for (const key of ["GITHUBSECRETKEY", "githubSecretKey2", "GITHUBACCESSKEYID", "githubAccessKeyId3"]) {
      expect(isCredentialKey(key)).toBe(true);
      expect(() => validateDevFnConfig({ ...base, profiles: { default: { environment: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
    }
    for (const key of ["GITHUBISSUE", "SECRETKEYSTONE", "ACCESSKEYBOARD", "PAGE2"]) expect(isCredentialKey(key)).toBe(false);
  });
  it("treats passkeys as credentials in literals and inherited secret declarations", () => {
    const base = { version: 1, project: { id: "x" }, profiles: { default: {} } };
    for (const key of ["PASSKEY", "MY_PASSKEY", "GITHUBPASSKEY2"]) {
      expect(isCredentialKey(key)).toBe(true);
      expect(() => validateDevFnConfig({ ...base, profiles: { default: { environment: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(() => validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], env: { [key]: "SYNTHETIC_DO_NOT_USE" } } } })).toThrow(/secret/);
      expect(validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], envAllowlist: [key], secretEnv: [key] } } }).processes?.app.secretEnv).toEqual([key]);
    }
    for (const key of ["COMPASS", "PASSAGE", "NODE_ENV"]) expect(isCredentialKey(key)).toBe(false);
  });
  it("validates named ports, processes, services, profiles, and hostnames", () => {
    const config = validateDevFnConfig({
      version: 1,
      project: { id: "sample" },
      ports: { app: { preferred: 3200, range: [3200, 3299], env: "PORT" }, db: { preferred: 5432, exact: true, internal: 5432 } },
      processes: { app: { adapter: "npm", script: "dev", ports: ["app"], dependsOn: ["db"], health: { type: "http", port: "app", path: "/health" } } },
      services: { db: { adapter: "compose", service: "postgres", ports: { db: 5432 }, persistent: true } },
      profiles: { default: { processes: ["app"], services: ["db"] } },
      hostnames: { app: { target: "app" } },
    });
    expect(config.project.id).toBe("sample");
    expect(config.services?.db.persistent).toBe(true);
  });

  it("rejects unsafe paths and dangling references", () => {
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, runtimeDir: "../outside", profiles: { default: {} } })).toThrow(/inside the repository/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, profiles: { default: { processes: ["missing"] } } })).toThrow(/unknown process/);
  });

  it("rejects colliding lifecycle names and unsafe hostnames", () => {
    expect(() => validateDevFnConfig({
      version: 1, project: { id: "x" }, ports: { app: {} },
      processes: { shared: { adapter: "command", command: ["node"], ports: ["app"] } },
      services: { shared: { adapter: "compose", service: "app", ports: { app: 3000 } } },
      profiles: { default: {} },
    })).toThrow(/both a process and a service/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { app: {} }, profiles: { default: {} }, hostnames: { app: { target: "app", hostname: "safe.localhost\n:80" } } })).toThrow(/\.localhost/);
  });

  it("accepts only documented hostname placeholders", () => {
    const config = validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { app: {} }, profiles: { default: {} }, hostnames: { app: { target: "app", hostname: "app-{instance}-{project}.localhost" } } });
    expect(config.hostnames?.app.hostname).toBe("app-{instance}-{project}.localhost");
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { app: {} }, profiles: { default: {} }, hostnames: { app: { target: "app", hostname: "app-{unknown}.localhost" } } })).toThrow(/only/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "bad_project" }, ports: { app: {} }, profiles: { default: {} }, hostnames: { app: { target: "app", hostname: "{project}.localhost" } } })).toThrow(/invalid/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "{instance}" }, ports: { app: {} }, profiles: { default: {} }, hostnames: { app: { target: "app", hostname: "{project}.localhost" } } })).toThrow(/invalid/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { app: {} }, profiles: { default: {} }, hostnames: { bad_name: { target: "app" } } })).toThrow(/invalid/);
  });

  it("rejects registered host labels that cannot fit a worktree alias during config validation", () => {
    const base = { version: 1, project: { id: "x" }, ports: { app: {} }, profiles: { default: {} } };
    expect(validateDevFnConfig({ ...base, hostnames: { app: { target: "app", domain: "dev.example.test", host: "a".repeat(40) } } }).hostnames?.app.host).toHaveLength(40);
    expect(() => validateDevFnConfig({ ...base, hostnames: { app: { target: "app", domain: "dev.example.test", host: "a".repeat(41) } } }))
      .toThrow(/host requires a registered domain and one DNS label of at most 40 characters/);
  });

  it("rejects lifecycle names that cannot be used as safe runtime filenames", () => {
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, services: { "../outside": { adapter: "compose", service: "app" } }, profiles: { default: {} } })).toThrow(/unsupported|only letters/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, services: { "worker\n": { adapter: "compose", service: "app" } }, profiles: { default: {} } })).toThrow(/only letters/);
  });

  it("validates structured organization policy", () => {
    expect(validateDevFnPolicy({ version: 1, fallbackRange: [4000, 4999], ports: [{ name: "postgres", port: 5432, kind: "protected" }] }).ports).toHaveLength(1);
  });

  it("requires explicit redaction metadata for inherited secrets", () => {
    const base = { version: 1, project: { id: "x" }, profiles: { default: { processes: ["app"] } } };
    expect(() => validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], envAllowlist: ["API_TOKEN"] } } })).toThrow(/secretEnv/);
    expect(validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], envAllowlist: ["API_TOKEN"], secretEnv: ["API_TOKEN"] } } }).processes?.app.secretEnv).toEqual(["API_TOKEN"]);
  });

  it("rejects qualified credential literals consistently while allowing declared host secrets", () => {
    const marker = "synthetic-sentinel";
    const base = { version: 1, project: { id: "x" }, profiles: { default: {} } };
    for (const key of ["DB_PRIVATE_KEY", "DB_CREDENTIALS", "DB_PASSWD", "DB_PWD", "DBPWD", "dbPwd", "DBAUTHKEY", "DBKEY", "DBAUTH", "dbAuth", "DBKey", "DBAuth", "DBPwd", "DbKey", "dbKEY", "dbkey", "DB_PASS", "DBSIG", "DBSig", "DbSig", "apiPass", "USER_SIG", "PGPASSWORD", "PgPassword", "pg_pass"]) {
      for (const location of ["profile", "process", "service"] as const) {
        const config = location === "profile"
          ? { ...base, profiles: { default: { environment: { [key]: marker } } } }
          : location === "process"
            ? { ...base, processes: { app: { adapter: "command", command: ["node"], env: { [key]: marker } } } }
            : { ...base, services: { app: { adapter: "compose", service: "app", env: { [key]: marker } } } };
        let message = "";
        try { validateDevFnConfig(config); } catch (error) { message = (error as Error).message; }
        expect(message).toMatch(/secret/);
        expect(message).not.toContain(marker);
      }
      expect(() => validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], envAllowlist: [key] } } })).toThrow(/secretEnv/);
      expect(validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], envAllowlist: [key], secretEnv: [key] } } }).processes?.app.secretEnv).toEqual([key]);
      expect(validateDevFnConfig({ ...base, services: { app: { adapter: "compose", service: "app", envAllowlist: [key], secretEnv: [key] } } }).services?.app.secretEnv).toEqual([key]);
    }
  });

  it("permits HOST only on an explicitly public native process", () => {
    const base = { version: 1, project: { id: "x" }, profiles: { default: { processes: ["app"] } } };
    const process = { adapter: "command", command: ["node"], env: { HOST: "0.0.0.0" }, envAllowlist: ["HOST"] };
    expect(() => validateDevFnConfig({ ...base, processes: { app: process } })).toThrow(/reserved/);
    expect(validateDevFnConfig({ ...base, processes: { app: { ...process, exposure: "public" } } }).processes?.app).toMatchObject(process);
    expect(validateDevFnConfig({ ...base, processes: { app: { adapter: "command", command: ["node"], exposure: "public", envAllowlist: ["HOST"] } } }).processes?.app.envAllowlist).toEqual(["HOST"]);
    expect(() => validateDevFnConfig({ ...base, profiles: { default: { environment: { HOST: "0.0.0.0" } } } })).toThrow(/reserved/);
  });

  it("requires an implicit default profile and private output modes", () => {
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, profiles: { one: {} } })).toThrow(/profiles.default/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, profiles: { default: {} }, environmentOutputs: [{ path: ".devfn/out", mode: 0o644 }] })).toThrow(/group or other/);
  });

  it("rejects contradictory ephemeral blocks and colliding port environment names", () => {
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { callback: { ephemeral: true, block: "oauth" } }, profiles: { default: {} } })).toThrow(/part of a block/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { "api-http": {}, api_http: {} }, profiles: { default: {} } })).toThrow(/DEVFN_PORT_API_HTTP/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { "": { env: "EMPTY_OWNER" }, app: { env: "EMPTY_OWNER" } }, profiles: { default: {} } })).toThrow(/Port name/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { app: { env: "SHARED_PORT" }, admin: { env: "SHARED_PORT" } }, profiles: { default: {} } })).toThrow(/SHARED_PORT/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { app: { env: "DEVFN_PROJECT_ID" } }, profiles: { default: {} } })).toThrow(/reserved DEVFN_/);
  });

  it("rejects non-boolean exact and ephemeral flags", () => {
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { app: { preferred: 4100, exact: "true" } }, profiles: { default: {} } })).toThrow(/ports\.app\.exact must be a boolean/);
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, ports: { app: { ephemeral: 1 } }, profiles: { default: {} } })).toThrow(/ports\.app\.ephemeral must be a boolean/);
  });

  it("rejects non-boolean profile proxy flags", () => {
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, profiles: { default: { proxy: "false" } } })).toThrow(/profiles\.default\.proxy must be a boolean/);
  });

  it("rejects non-boolean prerequisite optional flags", () => {
    expect(() => validateDevFnConfig({ version: 1, project: { id: "x" }, profiles: { default: {} }, prerequisites: [{ command: "missing", optional: "true" }] })).toThrow(/prerequisites\[0\]\.optional must be a boolean/);
  });

  it("rejects TCP and HTTP readiness checks on UDP allocations", () => {
    expect(() => validateDevFnConfig({
      version: 1, project: { id: "x" }, ports: { socket: { protocol: "udp" } },
      processes: { app: { adapter: "command", command: ["node"], ports: ["socket"], health: { type: "tcp", port: "socket" } } },
      profiles: { default: { processes: ["app"] } },
    })).toThrow(/requires TCP port socket/);
    expect(() => validateDevFnConfig({
      version: 1, project: { id: "x" }, ports: { socket: { protocol: "udp" } },
      services: { app: { adapter: "compose", service: "app", ports: { socket: 3000 }, health: { type: "http", port: "socket" } } },
      profiles: { default: { services: ["app"] } },
    })).toThrow(/requires TCP port socket/);
  });

  it("rejects UDP hostname targets active in proxy-enabled profiles", () => {
    expect(() => validateDevFnConfig({
      version: 1, project: { id: "x" }, ports: { socket: { protocol: "udp" } },
      profiles: { default: { proxy: true } }, hostnames: { socket: { target: "socket" } },
    })).toThrow(/cannot target UDP port socket/);
    expect(validateDevFnConfig({
      version: 1, project: { id: "x" }, ports: { socket: { protocol: "udp" } },
      profiles: { default: {}, proxied: { proxy: true } }, hostnames: { socket: { target: "socket", profiles: ["default"] } },
    }).hostnames?.socket.target).toBe("socket");
  });

  it("does not map unsupported package managers to npm", async () => {
    const root = tempDir("devfn-yarn-");
    await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
    await writeFile(path.join(root, "yarn.lock"), "");
    const result = await discoverProject(root);
    expect(result.config.processes).toEqual({});
    expect(result.config.prerequisites).toEqual([]);
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: "package-manager", confidence: "proposed" }));
  });

  describe("dev-server scripts", () => {
    const health = { type: "http", port: "app", path: "/", timeoutMs: 60_000 };
    const discover = async (script: string, extra: Record<string, unknown> = {}, lock?: string) => {
      const root = tempDir("devfn-dev-server-");
      await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "sample", scripts: { dev: script }, ...extra }));
      if (lock) await writeFile(path.join(root, lock), "");
      return discoverProject(root);
    };
    const npmScript = { adapter: "npm", script: "dev", ports: ["app"], health };
    const vite = (...args: string[]) => ({ adapter: "command", command: ["npm", "exec", "--offline", "--", "vite", ...args, "--port", "{{env.PORT}}", "--strictPort"], ports: ["app"], health });

    it.each([
      ["vite", ["--host", "127.0.0.1"]],
      ["vite dev", ["dev", "--host", "127.0.0.1"]],
      ["vite serve", ["serve", "--host", "127.0.0.1"]],
      ["vite --host", ["--host", "127.0.0.1"]],
      ["vite --host 0.0.0.0 --open", ["--open", "--host", "127.0.0.1"]],
      ["vite dev --mode=staging --host=0.0.0.0", ["dev", "--mode=staging", "--host", "127.0.0.1"]],
    ])("passes the leased port to %s on loopback", async (script, args) => {
      const result = await discover(script);
      expect(result.config.processes.app).toEqual(vite(...args));
      expect(result.config.ports.app).toEqual({ preferred: 3000, range: [3000, 3099], env: "PORT" });
      expect(renderDevFnConfig(result.config, result.findings)).toContain("// REVIEW: Ready means an HTTP 200 on / at the app port");
      expect(validateDevFnConfig(JSON.parse(JSON.stringify(result.config)))).toBeDefined();
    });

    it("uses the Corepack pnpm exec form", async () => {
      expect((await discover("vite", {}, "pnpm-lock.yaml")).config.processes.app).toEqual({ ...vite(), command: ["corepack", "pnpm", "exec", "vite", "--host", "127.0.0.1", "--port", "{{env.PORT}}", "--strictPort"], env: { COREPACK_ENABLE_NETWORK: "0" } });
    });

    it.each([
      "vite --port 5173", "vite -p 5173", "vite --port=5173", "vite -p5173", "vite && echo x", "vite || x", "vite | cat", "vite; x", "vite $X", "vite `x`", "vite > log",
      "vite build", "vite ./app", "FOO=1 vite", "vite --strictPort", "vite --mode staging build", "vite --host= localhost", "vite dev --host 127.0.0.1 build", "vite 'a b'", "vite --", "vite --config vite[1].ts",
    ])("leaves %s unchanged", async (script) => {
      expect((await discover(script)).config.processes.app).toEqual(npmScript);
    });

    it.each(["next dev", "next start", "next dev --turbo"])("runs %s on loopback and keeps its script, because Next reads PORT", async (script) => {
      const result = await discover(script);
      expect(result.config.processes.app).toEqual({ ...npmScript, command: ["--hostname", "127.0.0.1"] });
      expect(result.findings).not.toContainEqual(expect.objectContaining({ source: "framework default" }));
    });

    it.each(["next dev -p 4000", "next dev -p4000", "next dev -p+4000", "next dev --port 4000", "next dev -H 0.0.0.0", "next dev --hostname=0.0.0.0", "next build"])("leaves %s unchanged", async (script) => {
      expect((await discover(script)).config.processes.app).toEqual(npmScript);
    });

    it.each([["predev", "vite"], ["postdev", "next dev"], ["predev", "next dev"]])("leaves a script with a %s hook to the package manager (%s)", async (hook, script) => {
      expect((await discover(script, { scripts: { dev: script, [hook]: "node setup.js" } })).config.processes.app).toEqual(npmScript);
    });

    it("leaves other servers with PORT and the port proposal", async () => {
      const result = await discover("node server.js");
      expect(result.config.processes.app).toEqual({ adapter: "npm", script: "dev", ports: ["app"], health });
      expect(result.findings).toContainEqual(expect.objectContaining({ source: "framework default", confidence: "proposed" }));
      expect(renderDevFnConfig(result.config, result.findings)).toContain("REVIEW: The initial app port 3000");
    });
  });

  it("honors unsupported package-manager declarations without lockfiles", async () => {
    const root = tempDir("devfn-bun-");
    await writeFile(path.join(root, "package.json"), JSON.stringify({ packageManager: "bun@1.2.0", scripts: { dev: "vite" } }));
    expect((await discoverProject(root)).config.processes).toEqual({});
  });

  it("rejects commented dynamic imports in trusted executable manifests", async () => {
    const root = tempDir("devfn-trusted-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "devfn.config.mjs");
    await writeFile(configPath, 'await import /* comment */ ("node:fs");\nexport default { version: 1, project: { id: "x" }, profiles: { default: {} } };\n');
    await trustProject(root, configPath, stateDir);
    await expect(loadTrustedDevFnConfig({ cwd: root, configPath, stateDir })).rejects.toThrow(/self-contained/);
  });

  it("rejects CommonJS require property access in trusted manifests", async () => {
    const root = tempDir("devfn-trusted-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "devfn.config.cjs");
    await writeFile(configPath, 'module.require("node:fs");\nmodule.exports = { version: 1, project: { id: "x" }, profiles: { default: {} } };\n');
    await trustProject(root, configPath, stateDir);
    await expect(loadTrustedDevFnConfig({ cwd: root, configPath, stateDir })).rejects.toThrow(/self-contained/);
  });

  it("evaluates declarative TypeScript manifests in a restricted context", async () => {
    const root = tempDir("devfn-trusted-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "devfn.config.ts");
    await writeFile(configPath, 'const project: string = "restricted"; export default { version: 1 as const, project: { id: project }, profiles: { default: {} } };\n');
    await trustProject(root, configPath, stateDir);
    expect((await loadTrustedDevFnConfig({ cwd: root, configPath, stateDir })).config.project.id).toBe("restricted");
  });

  it("does not expose host code generation or built-in module access to trusted manifests", async () => {
    for (const expression of [
      (marker: string) => `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(marker)}, "1")`,
      () => 'eval("globalThis.escaped = true")',
      () => 'Function("return process")()',
      () => 'module["re" + "quire"]("node:fs")',
    ]) {
      const root = tempDir("devfn-restricted-");
      const stateDir = path.join(root, "state");
      const configPath = path.join(root, "devfn.config.ts");
      const marker = path.join(root, "escape");
      await writeFile(configPath, `${expression(marker)}; export default { version: 1, project: { id: "x" }, profiles: { default: {} } };\n`);
      await trustProject(root, configPath, stateDir);
      await expect(loadTrustedDevFnConfig({ cwd: root, configPath, stateDir })).rejects.toThrow(/restricted context/);
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("keeps scheduled manifest microtasks inside the evaluation timeout", async () => {
    const root = tempDir("devfn-microtasks-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "devfn.config.ts");
    await writeFile(configPath, 'Promise.resolve().then(() => { const deadline = Date.now() + 1500; while (Date.now() < deadline) {} }); export default { version: 1, project: { id: "x" }, profiles: { default: {} } };\n');
    await trustProject(root, configPath, stateDir);
    await expect(loadTrustedDevFnConfig({ cwd: root, configPath, stateDir })).rejects.toThrow(/restricted context/);
  });

  it("loads JSON only from a matching trusted snapshot", async () => {
    const root = tempDir("devfn-json-trusted-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "devfn.config.json");
    await writeFile(configPath, JSON.stringify({ version: 1, project: { id: "x" }, profiles: { default: {} } }));
    await expect(loadTrustedDevFnConfig({ cwd: root, configPath, stateDir })).rejects.toThrow(/not trusted/);
    await trustProject(root, configPath, stateDir);
    expect((await loadTrustedDevFnConfig({ cwd: root, configPath, stateDir })).config.project.id).toBe("x");
    await writeFile(configPath, JSON.stringify({ version: 1, project: { id: "changed" }, profiles: { default: {} } }));
    await expect(loadTrustedDevFnConfig({ cwd: root, configPath, stateDir })).rejects.toThrow(/not trusted/);
  });

  it.each(["choosing", "ticket"])("serializes concurrent recovery of a dead holder's .%s entry", async (phase) => {
    const root = tempDir("devfn-stale-trust-");
    const stateDir = path.join(root, "state");
    const first = path.join(root, "first.json");
    const second = path.join(root, "second.json");
    await mkdir(stateDir);
    await writeFile(first, "first");
    await writeFile(second, "second");
    await mkdir(path.join(stateDir, "trust.lock"));
    await writeFile(path.join(stateDir, "trust.lock", `stale.${phase}`), JSON.stringify({ token: "stale", number: 1, pid: 2_147_483_647, createdAt: new Date(Date.now() - 6_000).toISOString() }));
    await Promise.all([trustProject(root, first, stateDir), trustProject(root, second, stateDir)]);
    const state = JSON.parse(await readFile(path.join(stateDir, "trust.json"), "utf8")) as { records: Array<{ configPath: string }> };
    expect(state.records.map((record) => record.configPath).sort()).toEqual([first, second].sort());
  });

  it("retires a stale corrupt trust-lock ticket", async () => {
    const root = tempDir("devfn-ownerless-ticket-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "devfn.config.json");
    const lockPath = path.join(stateDir, "trust.lock");
    await mkdir(lockPath, { recursive: true });
    const choosingPath = path.join(lockPath, "abandoned.choosing");
    await writeFile(choosingPath, "");
    await utimes(choosingPath, new Date(0), new Date(0));
    await writeFile(configPath, "ownerless");
    await expect(trustProject(root, configPath, stateDir)).resolves.toBeUndefined();
    await expect(access(choosingPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed on a fresh corrupt trust-lock ticket", async () => {
    const root = tempDir("devfn-fresh-ownerless-ticket-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "devfn.config.json");
    const lockPath = path.join(stateDir, "trust.lock");
    await mkdir(lockPath, { recursive: true });
    await writeFile(path.join(lockPath, "active.choosing"), "");
    await writeFile(configPath, "ownerless");
    await expect(trustProject(root, configPath, stateDir)).rejects.toThrow(/JSON/);
  });

  it("recovers stale tickets when a PID has been reused", async () => {
    const root = tempDir("devfn-reused-pid-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "devfn.config.json");
    const lockPath = path.join(stateDir, "trust.lock");
    await mkdir(lockPath, { recursive: true });
    await writeFile(path.join(lockPath, "reused.ticket"), JSON.stringify({ token: "reused", number: 1, pid: process.pid, birthSignature: `${(await processBirthSignature(process.pid))!.split(":")[0]}:different-process`, createdAt: "2000-01-01T00:00:00.000Z" }));
    await writeFile(configPath, "reused");
    await expect(trustProject(root, configPath, stateDir)).resolves.toBeUndefined();
  });

  /** A trust lock holding one ticket from another command, and a manifest to trust. */
  async function heldTrustLock(prefix: string, ticket: Record<string, unknown>) {
    const root = tempDir(prefix);
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "devfn.config.json");
    await mkdir(path.join(stateDir, "trust.lock"), { recursive: true });
    await writeFile(path.join(stateDir, "trust.lock", "held.ticket"), JSON.stringify({ token: "held", number: 1, ...ticket }));
    await writeFile(configPath, prefix);
    return { root, stateDir, configPath };
  }

  it("keeps live and unverifiable tickets, and preserves the window for tickets without a valid PID", async () => {
    const live = await heldTrustLock("devfn-live-ticket-", { pid: process.pid, birthSignature: await processBirthSignature(process.pid), createdAt: "2000-01-01T00:00:00.000Z" });
    const unverifiable = await heldTrustLock("devfn-unverified-ticket-", { pid: process.pid, createdAt: "2000-01-01T00:00:00.000Z" });
    // Older than the dead-holder window, but no holder can be verified.
    const createdAt = new Date(Date.now() - 60_000).toISOString();
    const invalid = await heldTrustLock("devfn-invalid-pid-", { pid: 2_147_483_648, createdAt });
    const holderless = await heldTrustLock("devfn-holderless-ticket-", { createdAt });
    await Promise.all([live, unverifiable, invalid, holderless].map(async ({ root, stateDir, configPath }) => {
      await expect(trustProject(root, configPath, stateDir)).rejects.toThrow(/Timed out acquiring trust-state lock/);
      expect(await readFile(path.join(stateDir, "trust.lock", "held.ticket"), "utf8")).toContain("\"held\"");
    }));
  }, 30_000);

  it.each([null, 0, 1.5, 2_147_483_648])("retires a five-minute-old trust ticket with invalid PID %s", async (pid) => {
    const { root, stateDir, configPath } = await heldTrustLock("devfn-invalid-pid-", { pid, createdAt: new Date(Date.now() - 301_000).toISOString() });
    await expect(trustProject(root, configPath, stateDir)).resolves.toBeUndefined();
    await expect(access(path.join(stateDir, "trust.lock", "held.ticket"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 15_000);
});
