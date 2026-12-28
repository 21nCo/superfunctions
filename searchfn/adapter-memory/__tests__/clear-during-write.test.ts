import { describe, expect, it } from "vitest";
import { MemoryAdapter } from "../src/index";

describe("code of the app during a write", () => {
  const put = (adapter: MemoryAdapter, ids: string[], version = 1) => adapter.index({
    resource: "docs", documents: ids.map((id) => ({ id, version, fields: { title: "orchid" } })),
  });
  const find = (adapter: MemoryAdapter) => adapter.search({ resource: "docs", query: "orchid" });

  /** An adapter whose pipeline runs `act` while the document "acts" is written. */
  const acting = (act: (adapter: MemoryAdapter) => Promise<void>) => {
    const adapter: MemoryAdapter = new MemoryAdapter({ pipeline: { customStages: [{
      name: "act",
      execute(tokens, { documentId }) {
        if (documentId === "acts") void act(adapter);
        return tokens;
      },
    }] } });
    return adapter;
  };

  it("stores the documents whose turn comes after a stage clears the resource", async () => {
    const adapter = acting((self) => self.clear("docs"));
    await put(adapter, ["last"], 5);
    await put(adapter, ["before", "acts", "last"]);
    expect(await find(adapter)).toEqual(["acts", "last"]);
  });

  it("rejects a write when a stage disposes the adapter", async () => {
    const adapter = acting((self) => self.dispose());
    await expect(put(adapter, ["acts"])).rejects.toMatchObject({ code: "SEARCH_ADAPTER_DISPOSED" });
    await adapter.initialize({ resources: [] });
    expect(await find(adapter)).toEqual([]);
  });
});
