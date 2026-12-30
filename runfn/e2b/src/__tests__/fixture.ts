import type { ConnectionOpts, SandboxInfo, SandboxOpts, SnapshotInfo } from "e2b";
import { makeAdapter, type E2BOptions } from "../index.js";
import type { E2BSandbox, GuestProcess, SandboxDetail, SandboxHandle } from "../sdk.js";

export const apiKey = "test-api-key";
export const trafficToken = "test-traffic-token";
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
const guestHome = "/home/test-guest";

export interface Call {
  readonly method: string;
  readonly args: readonly unknown[];
}

export interface Box {
  readonly id: string;
  readonly template: string;
  readonly metadata: Record<string, string>;
  state: "running" | "paused";
  endAt: number;
  pausedExpiresAt?: number;
  pausedRetentionMs?: number;
  killOnTimeout: boolean;
  autoResume: boolean;
  publicTraffic: boolean;
}

export interface RunOptions {
  background?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  cwd?: string;
  envs?: Record<string, string>;
  onStdout?: (data: string) => void | Promise<void>;
  onStderr?: (data: string) => void | Promise<void>;
}

/** Runs before the fake answers a control call. Throw to refuse it, or call next and then throw to lose the answer. */
export type Intercept = (call: Call, next: () => unknown) => unknown;

export function bytes(text: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/** A paginator with one item on each page. */
function pager<T>(items: readonly T[], start = 0) {
  let offset = start;
  return {
    get hasNext() { return offset === start || offset < items.length; },
    get nextToken() { return offset < items.length && offset > start ? `test-page-${offset}` : undefined; },
    async nextItems() {
      const page = items.slice(offset, offset + 1);
      offset++;
      return page;
    },
  };
}

export function setup({ options, idempotency = true, intercept }: {
  options?: Partial<E2BOptions>;
  idempotency?: boolean;
  intercept?: Intercept;
} = {}) {
  const calls: Call[] = [];
  const connections: ConnectionOpts[] = [];
  const boxes = new Map<string, Box>();
  const snapshots: SnapshotInfo[] = [];
  const created = new Map<string, string>();
  const files = new Map<string, string>();
  const stages = new Set<string>();
  let sequence = 0;
  const state = {
    intercept,
    includeExpiredPaused: false,
    async run(line: string, { onStdout }: RunOptions) {
      if (line === "exec -- 'printf' '%s' 'runfn suite'") await onStdout?.("runfn suite");
      const args = [...line.matchAll(/'([^']*)'/g)].map(match => match[1]);
      if (line.includes('mkdir -- "$1"') && line.includes("pwd -P")) {
        stages.add(args.at(-2)!);
        await onStdout?.(guestHome + "\n");
      }
      if (line.includes('mv -fT -- "$source" "$leaf"')) {
        const [stage, name, path] = args.slice(-4);
        const staged = guestHome + "/" + stage + "/" + name;
        files.set(path, files.get(staged)!);
        files.delete(staged);
        await onStdout?.("runfn published\n");
      }
      if (line.includes("cp -P --reflink=auto")) {
        const [stage, name, path] = args.slice(-4);
        files.set(guestHome + "/" + stage + "/" + name, files.get(path) ?? "");
        await onStdout?.("runfn staged\n");
      }
      if (line.includes('rm -f -- "$1/$2"')) {
        files.delete(guestHome + "/" + args.slice(-2).join("/"));
        stages.delete(args.at(-2)!);
      }
      return { exitCode: 0 };
    },
    kill: async (_pid: number) => true,
  };

  async function record<T>(method: string, args: readonly unknown[], next: () => T): Promise<T> {
    const call = { method, args };
    calls.push(call);
    return await (state.intercept ? state.intercept(call, next) : next()) as T;
  }

  function alive(id: string): Box | undefined {
    const box = boxes.get(id);
    if (state.includeExpiredPaused && box?.state === "paused") return box;
    if (box && (box.state === "paused" ? box.pausedExpiresAt ?? Infinity : box.endAt) > Date.now()) return box;
    boxes.delete(id);
    return undefined;
  }

  function handle(id: string, traffic?: string): SandboxHandle {
    const commands = {
      async run(line: string, request: RunOptions): Promise<GuestProcess | { exitCode: number }> {
        calls.push({ method: "run", args: [line, request] });
        if (!request.background) return state.run(line, request);
        const result = Promise.resolve().then(() => state.run(line, request));
        result.catch(() => {});
        return { pid: 42, wait: () => result, disconnect: async () => {} };
      },
      async kill(pid: number) {
        calls.push({ method: "killProcess", args: [pid] });
        return state.kill(pid);
      },
    };
    return {
      sandboxId: id,
      trafficAccessToken: traffic,
      getHost: (port) => `${port}-${id}.e2b.example.test`,
      commands: commands as unknown as SandboxHandle["commands"],
      files: {
        async read(path) {
          return await record("read", [path], () => bytes(files.get(path) ?? ""));
        },
        async write(path, source) {
          return await record("write", [path, source], async () => {
            files.set(path, await new Response(source).text());
            return { path, name: path.split("/").at(-1)! };
          });
        },
      },
    };
  }

  function add(template: string, metadata: Record<string, string>, timeoutMs: number): Box {
    const box: Box = {
      id: `test-box-${++sequence}`, template, metadata, state: "running", endAt: Date.now() + timeoutMs,
      killOnTimeout: true, autoResume: false, publicTraffic: false,
    };
    boxes.set(box.id, box);
    return box;
  }

  function detail(box: Box): SandboxDetail {
    const { id, template: _template, ...rest } = box;
    return { ...rest, sandboxId: id, guest: box.state === "running" ? handle(id) : undefined };
  }

  const sdk: E2BSandbox = {
    create: (template, request: SandboxOpts) => record("create", [template, request], () => {
      const prior = idempotency ? created.get(request.idempotencyKey!) : undefined;
      if (prior) return { sandboxId: prior, guest: handle(prior, trafficToken) };
      const box = add(template, { ...request.metadata }, request.timeoutMs!);
      created.set(request.idempotencyKey!, box.id);
      return { sandboxId: box.id, guest: handle(box.id, trafficToken) };
    }),
    getInfo: (id) => record("getInfo", [id], () => {
      const box = alive(id);
      return box ? detail(box) : null;
    }),
    list(request) {
      const call = { method: "list", args: [request] };
      calls.push(call);
      const terms = Object.entries(request?.query?.metadata ?? {});
      const items = [...boxes.keys()].map(alive).filter((box): box is Box =>
        box !== undefined && terms.every(([key, value]) => box.metadata[key] === value));
      const pages = pager(items.map(box => ({
        sandboxId: box.id, metadata: box.metadata, state: box.state, endAt: new Date(box.endAt),
        pausedExpiresAt: box.pausedExpiresAt === undefined ? undefined : new Date(box.pausedExpiresAt),
      }) as SandboxInfo));
      return {
        get hasNext() { return pages.hasNext; },
        get nextToken() { return pages.nextToken; },
        async nextItems() {
          return await (state.intercept ? state.intercept(call, pages.nextItems) : pages.nextItems()) as SandboxInfo[];
        },
      };
    },
    kill: (id) => record("kill", [id], () => boxes.delete(id)),
    setTimeout: (id, ms, request) => record("setTimeout", [id, ms, request], () => {
      alive(id)!.endAt = Date.now() + ms;
    }),
    setPausedRetention: (id, ms, request) => record("setPausedRetention", [id, ms, request], () => {
      const box = alive(id)!;
      box.pausedRetentionMs = ms ?? undefined;
      if (box.state === "paused") box.pausedExpiresAt = ms === null ? undefined : Date.now() + ms;
    }),
    pause: (id, request) => record("pause", [id, request], () => {
      const box = alive(id)!;
      box.state = "paused";
      box.pausedExpiresAt = box.pausedRetentionMs === undefined ? undefined : Date.now() + box.pausedRetentionMs;
      return true;
    }),
    connect: (id, request) => record("connect", [id, request], () => {
      const box = alive(id)!;
      box.state = "running";
      box.pausedExpiresAt = undefined;
      box.endAt = Date.now() + request.timeoutMs;
      return { sandboxId: id, guest: handle(id, trafficToken) };
    }),
    createSnapshot: (id, request) => record("createSnapshot", [id, request], () => {
      const snapshot = { snapshotId: `test-team/${request!.name}:default`, names: [`test-team/${request!.name}:default`] };
      snapshots.push(snapshot);
      return snapshot;
    }),
    listSnapshots(request) {
      calls.push({ method: "listSnapshots", args: [request] });
      const items = snapshots.filter(({ snapshotId }) => request?.name === undefined || snapshotId === request.name);
      return pager(items, request?.nextToken ? Number(request.nextToken.slice("test-page-".length)) : 0);
    },
    deleteSnapshot: (id) => record("deleteSnapshot", [id], () => {
      const index = snapshots.findIndex(({ snapshotId }) => snapshotId === id);
      if (index >= 0) snapshots.splice(index, 1);
      return index >= 0;
    }),
  };

  const connect = () => makeAdapter({ apiKey, ...options }, connection => {
    connections.push(connection);
    return sdk;
  });
  return {
    adapter: connect(),
    /** A second adapter on the same account, as another process would have. */
    connect, add, boxes, calls, connections, files, stages, snapshots, state, sdk,
    count: (method: string) => calls.filter(call => call.method === method).length,
    last: (method: string) => calls.filter(call => call.method === method).at(-1)?.args ?? [],
  };
}
