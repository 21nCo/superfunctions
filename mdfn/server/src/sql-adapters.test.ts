import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveSqlCases, openLiveSqlDatabase, type LiveSqlDatabase } from "../../../packages/db/test-support/live-sql.js";
import { createMdfnService, getSchema, type MdfnService } from "./index";

const schemas = getSchema().schemas
  .filter(({ modelName }) => ["mdfnDocuments", "mdfnVersions", "mdfnReceipts"].includes(modelName))
  .map((table) => {
    // MySQL's unique indexes need bounded strings. Keep the declared column names.
    const fields = { ...table.fields };
    for (const name of ["id", "documentId", "idempotencyKey"]) {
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
      live = await openLiveSqlDatabase(entry, "mdfn", schemas as never);
      service = createMdfnService({ database: live.adapter as never, authorize: () => true });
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
      expect(await service.read(author, id)).toMatchObject({ markdown: won!.value.markdown, version: 2 });
      expect(await live.db.selectFrom("mdfn_versions").select("version").where("documentId", "=", id).orderBy("version").execute())
        .toEqual([{ version: 1 }, { version: 2 }]);
    }, 30_000);
  });
}
