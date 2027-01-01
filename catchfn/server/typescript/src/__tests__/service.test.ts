import { describe, expect, it } from "vitest";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { CatchFnService } from "../service.js";
import { createCatchFnRouter } from "../router.js";
const report = (id = "one", timestamp = 1) => ({id, timestamp, title:"Bug", severity:"high" as const, tags:["ui_%"]});

describe("CatchFn persistence and HTTP contracts", () => {
  it("round trips JSON, prevents scope crossing, and enforces duplicate identity", async () => {
    const db = memoryAdapter();
    const first = new CatchFnService({db, app:"first"});
    const second = new CatchFnService({db, app:"second"});
    const value = {...report(), metadata:{nested:[1,true,{foo:"bar"}], token:"secret"}};
    const saved = await first.createBug(value);
    expect(saved.metadata?.token).toBe("[REDACTED]");
    expect(await first.getBug("one")).toEqual(saved);
    expect(await first.createBug(value)).toEqual(saved);
    await expect(first.createBug({...value,title:"different"})).rejects.toThrow(/already exists/);
    expect(await second.getBug("one")).toBeNull();
    expect(await second.listBugs()).toEqual([]);
    expect(await first.listBugs(50,0,{tags:["ui_%"]})).toHaveLength(1);
    expect(await first.listBugs(50,0,{tags:["ui"]})).toHaveLength(0);
  });
  it("uses received time for retention and keeps cleanup scoped", async () => {
    let now = 0;
    const db = memoryAdapter();
    const first = new CatchFnService({db,app:"first",now:()=>now});
    const second = new CatchFnService({db,app:"second",now:()=>now});
    await first.createBug(report("first",9999999999999));
    await second.createBug(report("second",9999999999999));
    now = 3 * 86400000;
    expect(await first.cleanup(1)).toBe(1);
    expect(await first.getBug("first")).toBeNull();
    expect(await second.getBug("second")).not.toBeNull();
  });
  it("rejects invalid data and pagination before persistence", async () => {
    const service = new CatchFnService({db:memoryAdapter()});
    await expect(service.createBug({...report(),title:" "})).rejects.toThrow(/Invalid/);
    await expect(service.listBugs(-1)).rejects.toThrow(/pagination/);
    // 201 is allowed: the admin package reads one row past its longest page of 200.
    await expect(service.listBugs(202)).rejects.toThrow(/pagination/);
    await expect(service.cleanup(-1)).rejects.toThrow(/retentionDays/);
  });
  it("accepts explicit null description and tags, as the Python writer does", async () => {
    const service = new CatchFnService({db:memoryAdapter()});
    const saved = await service.createBug({id:"nulls", timestamp:1, title:"Bug", severity:"low", description:null, tags:null} as never);
    expect(saved).toMatchObject({id:"nulls", description:null, tags:null});
  });
  it("rejects a blank app scope instead of serving unscoped", () => {
    for (const app of ["", "   "]) expect(() => new CatchFnService({db:memoryAdapter(), app})).toThrow(/app scope/);
  });
  it("rejects nested shapes the Python server cannot read back from the shared table", async () => {
    const service = new CatchFnService({db:memoryAdapter()});
    await expect(service.createBug({...report(), breadcrumbs:[{type:"click", timestamp:1}]} as never)).rejects.toThrow(/Invalid/);
    await expect(service.createBug({...report("two"), integration:{issueId:"1", attempt:2}} as never)).rejects.toThrow(/Invalid/);
    await expect(service.createBug({...report("three"), networkRequests:[{url:"/x", method:"GET", status:"200", timestamp:1}]} as never)).rejects.toThrow(/Invalid/);
  });
  it("reads rows written before the payload column existed", async () => {
    const db = memoryAdapter();
    await db.create({model:"catchfn_bugs", data:{id:"legacy", app:"default", timestamp:5, receivedAt:6, severity:"low", tags:"", title:"Old bug"}});
    const service = new CatchFnService({db});
    expect(await service.getBug("legacy")).toMatchObject({id:"legacy", title:"Old bug", severity:"low"});
    expect((await service.getBug("legacy") as unknown as Record<string, unknown>).receivedAt).toBeUndefined();
  });
  it("matches tags exactly, including tags that differ only by case or wildcard characters", async () => {
    const service = new CatchFnService({db:memoryAdapter()});
    await service.createBug({...report("a"), tags:["aa@"]});
    await service.createBug({...report("b"), tags:["aaZ"]});
    expect((await service.listBugs(50,0,{tags:["aa@"]})).map(bug => bug.id)).toEqual(["a"]);
    expect((await service.listBugs(50,0,{tags:["aa?"]}))).toEqual([]);
  });
  it("keeps its app scope when the caller's config object changes later", async () => {
    const db = memoryAdapter();
    const config: {db: typeof db; app?: string} = {db, app:"first"};
    const first = new CatchFnService(config);
    await new CatchFnService({db, app:"second"}).createBug(report("theirs"));
    delete config.app;
    expect(await first.getBug("theirs")).toBeNull();
    expect(await first.listBugs()).toEqual([]);
  });
  it("rejects an empty tag filter and decodes legacy projections", async () => {
    const db = memoryAdapter();
    await db.create({model:"catchfn_bugs", data:{id:"legacy", app:"first", timestamp:5, receivedAt:6, severity:"low", tags:"", issueId:null, title:"Old bug"}});
    const service = new CatchFnService({db, app:"first"});
    expect(await service.getBug("legacy")).toEqual({id:"legacy", app:{name:"first"}, timestamp:5, severity:"low", title:"Old bug"});
    await expect(service.listBugs(50,0,{tags:[""]})).rejects.toThrow(/tag/);
  });
  it("keeps the shared router's 404 and 405 statuses", async () => {
    const router = createCatchFnRouter(new CatchFnService({db:memoryAdapter()}), {authorize:()=>true});
    expect((await router.handle(new Request("http://local/unknown"))).status).toBe(404);
    expect((await router.handle(new Request("http://local/bugs", {method:"DELETE"}))).status).toBe(405);
  });
  it("checks auth and classifies malformed body, conflict, and oversized requests", async () => {
    const service = new CatchFnService({db:memoryAdapter()});
    const router = createCatchFnRouter(service,{authorize:req=>req.headers.get("authorization")==="Bearer test",maxBodyBytes:1024});
    const send = (body: string, authorized = true) => router.handle(new Request("http://local/bugs", {method:"POST",headers:{"content-type":"application/json",...(authorized?{authorization:"Bearer test"}:{})},body}));
    expect((await send(JSON.stringify(report()),false)).status).toBe(401);
    expect((await send("{")).status).toBe(400);
    expect((await send(JSON.stringify(report()))).status).toBe(201);
    expect((await send(JSON.stringify({...report(),title:"conflict"}))).status).toBe(409);
    expect((await send(JSON.stringify({...report(),title:"x".repeat(2048)}))).status).toBe(413);
    expect((await router.handle(new Request("http://local/bugs?limit=1oops",{headers:{authorization:"Bearer test"}}))).status).toBe(400);
  });
});
