import { createRequire } from "node:module";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveSqlCases, openLiveSqlDatabase, type LiveSqlDatabase } from "../../../packages/db/test-support/live-sql.js";
import { createMdfnService, getSchema, type MdfnService } from "./index";

const publishedAdapters = createRequire(import.meta.url).resolve("@superfunctions/db/adapters");

const schemas = getSchema().schemas
  .map((table) => {
    // MySQL's unique indexes need bounded strings. Keep the declared column names.
    const fields = { ...table.fields };
    for (const name of ["id", "documentId", "idempotencyKey", "documentGeneration", "cursorKey"]) {
      if (fields[name]) fields[name] = { ...fields[name], maxLength: 191 };
    }
    return { ...table, fields };
  });

for (const entry of liveSqlCases) {
  describe.runIf(entry.available)(`mdfn documents on ${entry.name}`, () => {
    const author = { id: "test-author", tenantId: "test-tenant" };
    let live: LiveSqlDatabase;
    let service: MdfnService;

    beforeAll(async () => {
      const fixture = await openLiveSqlDatabase(entry, "mdfn", schemas as never, (statement) =>
        entry.dialect === "mysql" ? statement.replace(/^  update TEXT/m, "  `update` TEXT") : statement, publishedAdapters);
      // Match the restrictive foreign key emitted by the generated Drizzle schema.
      await fixture.db.schema.alterTable("mdfn_collaboration_updates")
        .addForeignKeyConstraint("mdfn_collab_document_fk", ["documentId"], "mdfn_documents", ["id"])
        .execute().catch(async (error) => {
          await fixture.close();
          throw error;
        });
      live = fixture;
      service = createMdfnService({ database: live.adapter, authorize: () => true });
    }, 90_000);
    afterAll(async () => { await live?.close(); }, 90_000);

    const create = (title: string) => service.create(author, { title, markdown: "# Before", sidecar: {} });

    it("saves a document at its current version and refuses the same version again", async () => {
      const { id } = await create("versions");
      const edit = { expectedVersion: 1, markdown: "# After", idempotencyKey: "test-edit" };
      const saved = await service.update(author, id, edit);
      expect(saved).toMatchObject({ id, markdown: "# After", version: 2 });
      expect(await service.read(author, id)).toMatchObject({ markdown: "# After", version: 2 });
      expect(await service.update(author, id, edit)).toMatchObject({ id, version: 2 });
      await expect(service.update(author, id, { expectedVersion: 1, markdown: "# Late" }))
        .rejects.toMatchObject({ code: "MDFN_VERSION_CONFLICT" });
    }, 30_000);

    it("saves a sidecar at its current version", async () => {
      const { id } = await create("sidecar");
      const sidecar = { assets: [{ id: "asset-1", mediaType: "image/png", name: "proof.png" }] };
      expect(await service.update(author, id, { expectedVersion: 1, sidecar, changeSource: "sidecar" })).toMatchObject({ id, version: 2 });
      expect(await service.read(author, id)).toMatchObject({ version: 2, markdown: "# Before", sidecar });
    }, 30_000);

    it("lets exactly one of two edits at the same version through", async () => {
      const { id } = await create("race");
      const results = await Promise.allSettled(["# First", "# Second"].map((markdown) => service.update(author, id, { expectedVersion: 1, markdown })));
      const [won, ...others] = results.filter((result) => result.status === "fulfilled");
      expect(won?.value).toMatchObject({ id, version: 2 });
      expect(others).toEqual([]);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: { code: "MDFN_VERSION_CONFLICT", status: 409 },
      });
      expect(await service.read(author, id)).toMatchObject({ markdown: won!.value.markdown, version: 2 });
      expect(await live.db.selectFrom("mdfn_versions").select("version").where("documentId", "=", id).orderBy("version").execute())
        .toEqual([{ version: 1 }, { version: 2 }]);
    }, 30_000);

    it.runIf(entry.dialect === "mysql")("rolls back a stale save against a case-equivalent replacement generation", async () => {
      await sql`alter table mdfn_documents modify collaborationGeneration text collate utf8mb4_general_ci not null`.execute(live.db);
      const adapter: LiveSqlDatabase["adapter"] = {
        ...live.adapter,
        transaction: (callback) => live.adapter.transaction((storage) => callback({
          ...storage,
          async updateMany(params) {
            const replaced = await live.db.updateTable("mdfn_documents")
              .set({ collaborationGeneration: "generation-a", ownerId: "new-owner", tenantId: "new-tenant", markdown: "# Replacement" })
              .where("collaborationGeneration", "=", "Generation-A").executeTakeFirst();
            expect(replaced.numUpdatedRows).toBe(1n);
            return storage.updateMany(params);
          },
        })),
      };
      const writer = createMdfnService({ database: adapter, authorize: () => true, createCollaborationGeneration: () => "Generation-A" });
      const { id } = await writer.create(author, { markdown: "# Original" });
      await expect(writer.update(author, id, { expectedVersion: 1, markdown: "# Stale", idempotencyKey: "test-stale" }))
        .rejects.toMatchObject({ code: "MDFN_VERSION_CONFLICT", status: 409 });
      await expect(live.db.selectFrom("mdfn_documents").selectAll().where("id", "=", id).executeTakeFirst())
        .resolves.toMatchObject({ collaborationGeneration: "generation-a", ownerId: "new-owner", tenantId: "new-tenant", markdown: "# Replacement", version: 1 });
      await expect(live.db.selectFrom("mdfn_versions").select("version").where("documentId", "=", id).execute()).resolves.toEqual([{ version: 1 }]);
      await expect(live.db.selectFrom("mdfn_receipts").select("id").where("documentId", "=", id).execute()).resolves.toEqual([]);
    }, 30_000);

    it.runIf(entry.orm === "prisma").each(["save", "delete"] as const)(
      "clears every revision and receipt when %s locks the document first",
      async (first) => {
        const { id } = await create("save and delete");
        await service.appendCollaborationUpdate(author, id, "first update");
        const edit = { expectedVersion: 1, markdown: "# Saved", idempotencyKey: "test-racing-save" };
        let signalLocked!: () => void;
        const locked = new Promise<void>((resolve) => { signalLocked = resolve; });
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        const holdDocumentLock = async () => {
          signalLocked();
          await released;
        };
        const adapter: LiveSqlDatabase["adapter"] = {
          ...live.adapter,
          transaction: (callback) => live.adapter.transaction((storage) => callback({
            ...storage,
            async updateMany(params) {
              const count = await storage.updateMany(params);
              if (first === "save" && params.model === "mdfnDocuments") await holdDocumentLock();
              return count;
            },
            async delete(params) {
              await storage.delete(params);
              if (first === "delete" && params.model === "mdfnDocuments") await holdDocumentLock();
            },
          })),
        };
        const holder = createMdfnService({ database: adapter, authorize: () => true });
        const run = (action: "save" | "delete", target: MdfnService) => action === "save"
          ? target.update(author, id, edit) : target.delete(author, id);
        const started = run(first, holder);
        let waiting: Promise<PromiseSettledResult<unknown>[]> | undefined;
        try {
          await Promise.race([locked, started.then(() => { throw new Error("First write finished without a lock"); })]);
          waiting = Promise.allSettled([run(first === "save" ? "delete" : "save", service)]);
          await expect.poll(async () => {
            const locks = entry.dialect === "mysql"
              ? sql`select 1 from information_schema.innodb_trx
                  join information_schema.processlist on id = trx_mysql_thread_id
                  where trx_state = 'LOCK WAIT' and db = database() and trx_query like '%mdfn_documents%'`
              : sql`select 1 from pg_stat_activity where datname = current_database()
                  and wait_event_type = 'Lock' and query like '%mdfn_documents%'`;
            const { rows } = await locks.execute(live.db);
            return rows.length;
          }, { interval: 250, timeout: 3_000 }).toBe(1);
        } finally {
          release();
          await Promise.allSettled([started, waiting]);
        }
        if (first === "save") {
          await expect(started).resolves.toMatchObject({ id, version: 2 });
          expect(await waiting).toEqual([{ status: "fulfilled", value: undefined }]);
        } else {
          await expect(started).resolves.toBeUndefined();
          expect(await waiting).toEqual([{ status: "rejected", reason: expect.objectContaining({ code: "MDFN_VERSION_CONFLICT", status: 409 }) }]);
        }
        await expect(service.read(author, id)).rejects.toMatchObject({ code: "MDFN_DOCUMENT_NOT_FOUND" });
        const related = (table: string) => live.db.selectFrom(table).select("id").where("documentId", "=", id).execute();
        expect({
          updates: await related("mdfn_collaboration_updates"),
          versions: await related("mdfn_versions"),
          receipts: await related("mdfn_receipts"),
        }).toEqual({ updates: [], versions: [], receipts: [] });
      },
      30_000,
    );

    it.runIf(entry.orm === "prisma")(
      "rolls back the delete when a collaboration update arrives after cleanup",
      async (context) => {
        // Read committed lets the insert reach the gap in MySQL before the document delete.
        if (entry.dialect === "mysql") {
          const { rows: [session] } = await sql<{ isolation: string }>`select @@transaction_isolation as isolation`.execute(live.db);
          if (session?.isolation !== "READ-COMMITTED") context.skip();
        }
        const fixture = live;
        const writer = createMdfnService({ database: fixture.adapter, authorize: () => true });
        const { id } = await writer.create(author, { markdown: "# Before", sidecar: {} });
        await writer.appendCollaborationUpdate(author, id, "first update");
        const edit = { expectedVersion: 1, markdown: "# Saved", idempotencyKey: "test-before-delete" };
        await writer.update(author, id, edit);
        const adapter: LiveSqlDatabase["adapter"] = {
          ...fixture.adapter,
          transaction: (callback) => fixture.adapter.transaction((storage) => callback({
            ...storage,
            async deleteMany(params) {
              const count = await storage.deleteMany(params);
              if (params.model === "mdfnCollaborationUpdates") {
                await writer.appendCollaborationUpdate(author, id, "second update");
              }
              return count;
            },
          })),
        };
        const deleter = createMdfnService({ database: adapter, authorize: () => true });
        await expect(deleter.delete(author, id)).rejects.toMatchObject({ code: "P2003" });
        expect(await writer.read(author, id)).toMatchObject({ version: 2, markdown: "# Saved" });
        expect(await writer.collaborationUpdates(author, id)).toMatchObject({ updates: ["first update", "second update"] });
        expect((await writer.versions(author, id)).versions.map(({ version }) => version)).toEqual([2, 1]);
        await expect(writer.update(author, id, edit)).resolves.toMatchObject({ version: 2 });
        await writer.delete(author, id);
        await expect(writer.read(author, id)).rejects.toMatchObject({ code: "MDFN_DOCUMENT_NOT_FOUND" });
      },
      30_000,
    );
  });
}
