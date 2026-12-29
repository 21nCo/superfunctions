import type { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import {
  McpFnRegistry,
  type McpFnServer,
  type createMcpFnServer,
} from "../src/index.js";

// Every way to close an HTTP session, against what the other sessions do, on
// the SDK transport. A close is described by who makes it, what the host's
// wrapper does (it waits for the parent's close before or after the wrapped
// protocol.close() or server close()) and what the onsessionclosed hook does.

type Trigger = "own" | "protocol" | "DELETE" | "expiry" | "open";
type Action = Trigger | "parent";
type Phase = "same" | "entry" | "transport" | "hook";
interface SessionPlan {
  trigger: Trigger;
  wrap: "none" | "before" | "after" | "closeBefore" | "closeAfter";
  /** The hook waits for the parent's close. */
  hookParent?: boolean;
  /** The hook closes the next session. */
  peer?: "own" | "DELETE";
  throws?: "before" | "after" | "hook" | "transport";
  /** The protocol.close() wrapper returns without closing anything. */
  skips?: boolean;
  mode?: "initializing" | "busy";
}
/** What happens, and at which moment of the first session's close. */
interface Step { on: number; action: Action; phase: Phase }
export interface CloseCase { group: string; id: string; sessions: SessionPlan[]; steps: Step[] }
export interface CloseResult {
  problems: string[];
  /** Closes that returned before the hook of a session they close had finished. */
  early: string[];
}

const phases: Phase[] = ["same", "entry", "transport", "hook"];
const wraps: SessionPlan["wrap"][] = ["none", "before", "after", "closeBefore", "closeAfter"];
const plans = (triggers: Trigger[]) => triggers.flatMap((trigger) =>
  wraps.flatMap((wrap) => [false, true].map((hookParent): SessionPlan => ({ trigger, wrap, hookParent }))));
const describePlan = (plan: SessionPlan) => [
  plan.trigger, plan.wrap, plan.hookParent && "hookParent", plan.peer && `peer-${plan.peer}`, plan.throws && `throws-${plan.throws}`, plan.skips && "skips", plan.mode,
].filter(Boolean).join("/");

export function closeCases(): CloseCase[] {
  const all: CloseCase[] = [];
  const add = (group: string, sessions: SessionPlan[], steps: Step[], note = "") => {
    all.push({ group, id: `${group}: ${sessions.map(describePlan).join(" + ")} ${note}`.trim(), sessions, steps });
  };
  const step = (on: number, action: Action, phase: Phase = "same"): Step => ({ on, action, phase });
  const closes = plans(["own", "protocol", "DELETE", "expiry"]);
  const opens = plans(["open"]);
  const open = opens[0]!;
  for (const a of closes) {
    const first = step(0, a.trigger);
    for (const b of closes) {
      for (const phase of phases) add("two closes", [a, b], [first, step(1, b.trigger, phase)], `@${phase}`);
      for (const phase of ["same", "transport"] as const) {
        add("two closes and the parent's", [a, b], [first, step(1, b.trigger), step(0, "parent", phase)], `@${phase}`);
      }
    }
    for (const b of opens) {
      add("one close", [a, b], [first]);
      for (const phase of phases) {
        add("a close, then the parent's", [a, b], [first, step(0, "parent", phase)], `@${phase}`);
        add("the parent's close, then one", [b, a], [step(0, "parent"), step(1, a.trigger, phase)], `@${phase}`);
      }
    }
    for (const throws of ["before", "after", "hook", "transport"] as const) {
      const failing = { ...a, throws };
      add("a close that throws", [failing, failing], [first, step(1, a.trigger)]);
      add("a close that throws", [failing, open], [first]);
    }
    const skipping = { ...a, skips: true };
    add("a wrapper that skips the close", [skipping, skipping], [first, step(1, a.trigger)]);
    add("a wrapper that skips the close", [skipping, open], [first]);
    for (const phase of phases) {
      for (const action of ["own", "protocol", "DELETE", "parent"] as const) {
        add("closed twice", [a, open], [first, step(0, action, phase)], `${action}@${phase}`);
      }
      const parents = [step(0, "parent", phase), step(0, "parent", phase)];
      add("two parent closes", [a, open], [first, ...parents], `@${phase}`);
      add("two parent closes", [a, a], [first, step(1, a.trigger), ...parents], `@${phase}`);
    }
    for (const mode of ["initializing", "busy"] as const) add("other session not idle", [a, { ...open, mode }], [first]);
    if (a.hookParent) continue;
    for (const peer of ["own", "DELETE"] as const) {
      const closer = { ...a, peer };
      add("hook closes the other", [closer, closer], [first, step(1, a.trigger)]);
      add("hook closes the other", [closer, a], [first, step(1, a.trigger)]);
      add("hook closes the other", [closer, open], [first]);
      add("hooks close in a ring", [closer, closer, closer], [first, step(1, a.trigger), step(2, a.trigger)]);
      add("hooks close in a ring", [closer, closer, closer], [first], "one starts");
    }
  }
  const mixed = [
    ...plans(["own"]).filter((plan) => !plan.hookParent || !plan.wrap.startsWith("close")),
    ...plans(["DELETE", "expiry", "protocol"]).filter((plan) => plan.wrap === "before"),
  ];
  for (const a of mixed) for (const b of mixed) for (const c of mixed) {
    add("three closes", [a, b, c], [a, b, c].map((plan, i) => step(i, plan.trigger)));
  }
  return all;
}

// Whether a close of this session must, may or may not reject. "may": the
// transport throws once, and here another close can be the one that meets it.
function rejection(name: string, { throws, wrap }: SessionPlan): "must" | "may" | "never" {
  if (!throws || !["own", "protocol", "DELETE"].includes(name)) return "never";
  if (name === "DELETE") return "must";
  if (throws === "hook") return "never";
  const parentFirst = wrap === "before" || (name === "own" && wrap === "closeBefore");
  return throws === "transport" && parentFirst ? "may" : "must";
}
const failure = (at: NonNullable<SessionPlan["throws"]>) => new Error(`test failure: ${at}`);
const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number) => new Promise<void>((resolve) => { realSetTimeout(resolve, ms); });

// Idle timers are recorded, so a case expires a session when it wants to. Each
// case has its own idle limit, which tells its timers from the others'.
const IDLE_UNIT_MS = 100_000;
const idleTimers = new Map<number, Array<() => void>>();
let nextIdleKey = 20;
export function recordIdleTimers(): () => void {
  globalThis.setTimeout = ((callback: () => void, delay = 0, ...args: []) => {
    if (delay > IDLE_UNIT_MS * 10) idleTimers.get(Math.ceil(delay / IDLE_UNIT_MS))?.push(callback);
    return realSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout;
  return () => { globalThis.setTimeout = realSetTimeout; };
}
function expireNow(timer: () => void) {
  const now = performance.now;
  performance.now = () => now.call(performance) + 1e10;
  try { timer(); } finally { performance.now = now; }
}

export async function runCloseCase(createServer: typeof createMcpFnServer, { sessions, steps }: CloseCase, limitMs: number): Promise<CloseResult> {
  const problems = new Set<string>();
  const early = new Set<string>();
  const idleKey = nextIdleKey++;
  const timers: Array<() => void> = [];
  idleTimers.set(idleKey, timers);
  const reached = new Map<Phase, () => void>();
  const moments = new Map(phases.map((phase) => [phase, new Promise<void>((resolve) => reached.set(phase, resolve))]));
  const mark = (index: number, phase: Phase) => { if (index === 0) reached.get(phase)!(); };
  const hookRuns = sessions.map(() => 0);
  const hookDone = sessions.map(() => false);
  const children: McpFnServer<undefined>[] = [];
  const expiry: Array<() => void> = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });

  const registry = new McpFnRegistry().register({
    name: "wait",
    description: "Waits until the case ends.",
    inputSchema: { type: "object" },
    handler: async () => {
      await held;
      return { content: [] };
    },
  });
  const server = createServer({ info: { name: "close-cases", version: "1.0.0" }, registry });
  let parentClosesStarted = 0;
  let parentClosesRunning = 0;
  const closeParent = async () => {
    parentClosesStarted += 1;
    parentClosesRunning += 1;
    try {
      await server.close();
    } catch (error) {
      problems.add(`parent rejects: ${String(error)}`);
    } finally {
      parentClosesRunning -= 1;
    }
  };
  const dispatched = sessions.map(() => 0);
  let nextId = 0;
  const handler = await server.createWebStandardHandler({
    maxSessions: sessions.length,
    sessionIdleTimeoutMs: idleKey * IDLE_UNIT_MS,
    enableJsonResponse: true,
    sessionIdGenerator: () => `session-${nextId++}`,
    onsessioninitialized: async (id) => {
      if (sessions[indexOf(id)]?.mode === "initializing") await held;
    },
    onsessionclosed: async (id) => {
      const index = indexOf(id);
      const plan = sessions[index];
      if (!plan) return;
      hookRuns[index]! += 1;
      mark(index, "hook");
      await sleep(1);
      try {
        const next = (index + 1) % sessions.length;
        if (plan.hookParent) await closeParent();
        if (plan.peer === "own") await closed("hook's own", children[next]!.close(), [next]);
        if (plan.peer === "DELETE") await closed("hook's DELETE", send("DELETE", `session-${next}`), [next]);
        if (plan.throws === "hook") throw failure("hook");
      } finally {
        hookDone[index] = true;
      }
    },
    configureRequestServer: (child) => {
      const index = children.push(child) - 1;
      const plan = sessions[index];
      if (!plan) return;
      const closeProtocol = child.protocol.close.bind(child.protocol);
      child.protocol.close = async () => {
        mark(index, "entry");
        if (plan.skips) return;
        if (plan.throws === "before") throw failure("before");
        if (plan.wrap === "before") await closeParent();
        await closeProtocol();
        if (plan.wrap === "after") await closeParent();
        if (plan.throws === "after") throw failure("after");
      };
      const closeServer = child.close.bind(child);
      child.close = async () => {
        if (plan.wrap === "closeBefore") await closeParent();
        await closeServer();
        if (plan.wrap === "closeAfter") await closeParent();
      };
    },
  });
  function indexOf(id: string) { return Number(id.slice("session-".length)); }
  function send(method: string, sessionId?: string, body?: unknown) {
    return handler(new Request("http://127.0.0.1:8080/mcp", {
      method,
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-11-25" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));
  }
  const initialize = () => send("POST", undefined, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "client", version: "1.0.0" } },
  });
  const ping = (index: number) => send("POST", `session-${index}`, { jsonrpc: "2.0", id: 3, method: "ping" });

  const work: Array<[string, Promise<unknown>]> = [];
  const calls: Array<[string, Promise<unknown>]> = [];
  for (const [index, plan] of sessions.entries()) {
    if (plan.mode === "initializing") {
      calls.push(["initialize", initialize()]);
      await sleep(2);
      continue;
    }
    if ((await initialize()).status !== 200) problems.add("setup");
    expiry[index] = timers.at(-1)!;
    const transport = children[index]!.protocol.transport as WebStandardStreamableHTTPServerTransport;
    const closeTransport = transport.close.bind(transport);
    transport.close = async () => {
      mark(index, "transport");
      await sleep(1);
      await closeTransport();
      if (plan.throws === "transport") throw failure("transport");
    };
    const handle = transport.handleRequest.bind(transport);
    transport.handleRequest = (request, options) => {
      if (request.method === "POST") dispatched[index]! += 1;
      return handle(request, options);
    };
    if (plan.mode === "busy") {
      calls.push(["call", send("POST", `session-${index}`, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wait", arguments: {} } })]);
      await sleep(2);
    }
  }

  // As before 0.4.1: calling a protocol.close() wrapper that closes nothing
  // leaves the session open until something else closes it.
  const staysOpen = (index: number) => {
    const { trigger, throws, skips } = sessions[index]!;
    return trigger === "protocol" && (throws === "before" || skips === true);
  };
  const closesStarted = sessions.map(() => 0);
  // Once a close has settled, the sessions it closes answer nothing any more,
  // also while their hooks still run.
  const closed = async (name: string, closing: Promise<unknown>, indexes: number[]) => {
    const only = indexes.length === 1 ? indexes[0]! : undefined;
    if (only !== undefined) closesStarted[only]! += 1;
    const plan = only === undefined ? undefined : sessions[only]!;
    const rejects = plan ? rejection(name, plan) : "never";
    try {
      const result = await closing;
      if (rejects === "must") problems.add(`${name} does not reject`);
      if (result instanceof Response && result.status !== 200) {
        // Something else closed the session first, or the parent is closing.
        const { status } = result;
        const late = status === 404 && (closesStarted[only!]! > 1 || parentClosesStarted > 0);
        const refused = status === 503 && parentClosesStarted > 0 && (await result.text()).includes("Server closed");
        if (!late && !refused) problems.add(`${name} gets ${status}`);
      }
    } catch (error) {
      if (rejects === "never" || !String(error).includes(failure(plan!.throws!).message)) problems.add(`${name} rejects: ${String(error)}`);
    }
    await Promise.all(indexes.map(async (index) => {
      // An expiry has no caller that waits for it.
      if (!hookDone[index] && name !== "expiry") early.add(`${name}, session ${index}`);
      const before = dispatched[index];
      const started = parentClosesStarted;
      const parentRuns = parentClosesRunning > 0;
      let response: Response;
      try {
        response = await ping(index);
      } catch (error) {
        problems.add(`session ${index} probe after ${name} rejects: ${String(error)}`);
        return;
      }
      const overlapsParent = parentRuns || parentClosesStarted > started;
      if (staysOpen(index) && parentClosesStarted === 0) {
        if (response.status !== 200) problems.add(`session ${index} answers ${response.status} though nothing closed it`);
        return;
      }
      const refused = response.status === 404
        || (response.status === 503 && overlapsParent && (await response.text()).includes("Server closed"));
      if (!refused || dispatched[index] !== before) problems.add(`session ${index} answers ${response.status} after ${name}`);
    }));
  };
  const everySession = sessions.map((_plan, index) => index);
  await Promise.all(steps.map(async ({ on, action, phase }) => {
    // A close that hangs early never reaches the later moments.
    if (phase !== "same") await Promise.race([moments.get(phase), sleep(60)]);
    if (action === "own") work.push([`own ${on}`, closed("own", children[on]!.close(), [on])]);
    else if (action === "protocol") work.push([`protocol ${on}`, closed("protocol", children[on]!.protocol.close(), [on])]);
    else if (action === "DELETE") work.push([`DELETE ${on}`, closed("DELETE", send("DELETE", `session-${on}`), [on])]);
    else if (action === "expiry") {
      expireNow(expiry[on]!);
      work.push([`expiry ${on}`, closed("expiry", Promise.resolve(), [on])]);
    }
    else work.push(["parent", closed("parent", closeParent(), everySession)]);
  }));

  const settle = async ([label, promise]: [string, Promise<unknown>]) => {
    let done = false;
    const failed = (error: unknown) => { problems.add(`${label} fails: ${String(error)}`); };
    await Promise.race([promise.catch(failed).then(() => { done = true; }), sleep(limitMs)]);
    if (!done) problems.add(`${label} hangs`);
  };
  if (sessions.some((plan) => plan.mode === "initializing")) {
    await sleep(10);
    release();
  }
  await Promise.all(work.map(settle));
  release();
  await Promise.all(calls.map(settle));

  // The closes of the case itself must clean up, before the last parent close
  // could do it for them. A hook that closes the next session adds that one.
  const cleaned = () => {
    if (parentClosesStarted > 0) return everySession;
    const targets = new Set(steps.map(({ on }) => on).filter((on) => !staysOpen(on)));
    for (const index of targets) if (sessions[index]!.peer) targets.add((index + 1) % sessions.length);
    return [...targets];
  };
  const hooksFinish = async (indexes: () => number[]) => {
    const deadline = performance.now() + (problems.size > 0 ? 20 : limitMs);
    while (performance.now() < deadline && !indexes().every((index) => hookDone[index])) await sleep(2);
    await sleep(3);
  };
  await hooksFinish(cleaned);
  const targets = cleaned();
  for (const index of targets) {
    if (hookRuns[index] !== 1 || !hookDone[index]) problems.add(`hook ${index} ran ${hookRuns[index]} times, finished ${hookDone[index]}, before the last parent close`);
    const { status } = await initialize();
    if (status !== 200) problems.add(`the place of session ${index} is not free before the last parent close: ${status}`);
  }
  const untargeted = everySession.filter((index) => !targets.includes(index));
  await Promise.all(untargeted.map(async (index) => {
    const probe = ping(index).then(({ status }) => {
      if (status !== 200) problems.add(`untargeted session ${index} answers ${status} before the last parent close`);
    }, (error) => { problems.add(`untargeted session ${index} probe rejects: ${String(error)}`); });
    await settle([`untargeted session ${index} probe`, probe]);
  }));
  // Only now: one session could still close while the probe of another one waits.
  for (const index of untargeted) {
    if (hookRuns[index] !== 0) problems.add(`untargeted session ${index} hook ran ${hookRuns[index]} times before the last parent close`);
  }

  await settle(["last parent close", server.close()]);
  await hooksFinish(() => everySession);
  hookRuns.forEach((runs, index) => { if (runs !== 1) problems.add(`hook ${index} ran ${runs} times`); });
  for (let place = 0; place < sessions.length; place += 1) {
    const { status } = await initialize();
    if (status !== 200) problems.add(`new session ${place} gets ${status}`);
  }
  await settle(["final close", server.close()]);
  idleTimers.delete(idleKey);
  return { problems: [...problems], early: [...early] };
}

/** Runs the cases side by side and returns the ones with problems. */
export async function failingCloseCases(createServer: typeof createMcpFnServer, cases: CloseCase[], limitMs: number): Promise<Array<{ id: string; problems: string[] }>> {
  const failures: Array<{ id: string; problems: string[] }> = [];
  const queue = [...cases];
  await Promise.all(Array.from({ length: 80 }, async () => {
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { problems } = await runCloseCase(createServer, next, limitMs);
      if (problems.length > 0) failures.push({ id: next.id, problems });
    }
  }));
  return failures;
}
