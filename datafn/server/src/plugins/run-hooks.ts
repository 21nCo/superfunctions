/**
 * Plugin hook runner for server-side plugins
 * Delegates to shared @datafn/core hook runner with env: "server"
 */

import type { DatafnPlugin, DatafnHookContext, HookError } from "../core-types.js";
import { runBeforeHook, runAfterHook } from "@datafn/core";
import { describeError, logWithoutFailing, type DatafnLogger } from "../logger.js";
import type { DatafnServerComposablePlugin } from "../server.js";

export type { HookError };

/** Expose one read on the shared request context for the duration of its rule. */
export async function withQueryRuleBody<T>(
  context: { parsedBody?: unknown } | undefined,
  read: unknown,
  run: () => Promise<T>,
): Promise<T> {
  if (!context) return run();
  const previous = context.parsedBody;
  context.parsedBody = read;
  try {
    return await run();
  } finally {
    context.parsedBody = previous;
  }
}

export function invalidCombinedRead(
  read: unknown,
  index: number | undefined,
): { code: "DFQL_INVALID"; message: string; details: { path: string } } | undefined {
  if (index === undefined || (read !== null && typeof read === "object" && !Array.isArray(read))) return;
  return {
    code: "DFQL_INVALID",
    message: "Invalid DFQL: a combined request requires one query object per read",
    details: { path: `[${index}]` },
  };
}

export async function runBeforeQuery(
  query: unknown,
  ctx: { schema: DatafnHookContext["schema"]; context?: unknown },
  plugins: DatafnPlugin[],
  combinedReadIndex?: number,
): Promise<{ ok: true; query: unknown } | { ok: false; error: HookError }> {
  const hookCtx: DatafnHookContext = { env: "server", schema: ctx.schema, context: ctx.context };
  const groups = combinedReadIndex === undefined ? [plugins] : plugins.map((plugin) => [plugin]);
  let current = query;
  for (const group of groups) {
    const result = await runBeforeHook(group, "server", "beforeQuery", hookCtx, current);
    if (!result.ok) return result;
    const error = invalidCombinedRead(result.value, combinedReadIndex);
    if (error) return { ok: false, error };
    current = result.value;
  }
  return { ok: true, query: current };
}

export async function runBeforeSearch(
  search: unknown,
  ctx: { plugins: DatafnPlugin[]; schema: any; context?: unknown },
  plugins: DatafnPlugin[],
): Promise<{ ok: true; search: unknown } | { ok: false; error: HookError }> {
  const hookCtx: DatafnHookContext = { env: "server", schema: ctx.schema, context: ctx.context };
  const result = await runBeforeHook(plugins, "server", "beforeSearch", hookCtx, search);
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, search: result.value };
}

export async function runAfterQuery(
  query: unknown,
  result: unknown,
  ctx: { schema: DatafnHookContext["schema"]; context?: unknown },
  plugins: DatafnServerComposablePlugin[],
  logger?: DatafnLogger,
  hookName: "afterQuery" | "afterQueryList" = "afterQuery",
): Promise<unknown> {
  const hookCtx: DatafnHookContext = { env: "server", ...ctx };
  let current = result;
  const filtered = plugins.filter((p) => p.runsOn.includes("server"));
  for (const plugin of filtered) {
    const hook = plugin[hookName] as ((ctx: DatafnHookContext, query: unknown, result: unknown) => unknown) | undefined;
    if (!hook) continue;
    try {
      const returned = await hook(hookCtx, query, current);
      if (returned !== undefined) current = returned;
    } catch (err) {
      logWithoutFailing(logger, "error", `Plugin ${hookName} error`, {
        plugin: plugin.name,
        error: describeError(err),
        operation: "plugin",
      }, {
        message: "Query result hook logger failed",
        context: { plugin: plugin.name, operation: hookName },
      });
    }
  }
  return current;
}

export async function runBeforeMutation(
  mutation: unknown,
  ctx: { plugins: DatafnPlugin[]; schema: any },
  plugins: DatafnPlugin[],
): Promise<{ ok: true; mutation: unknown } | { ok: false; error: HookError }> {
  const hookCtx: DatafnHookContext = { env: "server", schema: ctx.schema };
  const result = await runBeforeHook(plugins, "server", "beforeMutation", hookCtx, mutation);
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, mutation: result.value };
}

export async function runAfterMutation(
  mutation: unknown,
  result: unknown,
  ctx: { plugins: DatafnPlugin[]; schema: any },
  plugins: DatafnPlugin[],
): Promise<void> {
  const hookCtx: DatafnHookContext = { env: "server", schema: ctx.schema };
  await runAfterHook(plugins, "server", "afterMutation", hookCtx, mutation, result);
}

export async function runBeforeSync(
  phase: "seed" | "clone" | "pull" | "push" | "reconcile",
  payload: unknown,
  ctx: { plugins: DatafnPlugin[]; schema: any },
  plugins: DatafnPlugin[],
): Promise<{ ok: true; payload: unknown } | { ok: false; error: HookError }> {
  const hookCtx: DatafnHookContext = { env: "server", schema: ctx.schema };
  const result = await runBeforeHook(plugins, "server", "beforeSync", hookCtx, payload, [phase]);
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, payload: result.value };
}

export async function runAfterSync(
  phase: "seed" | "clone" | "pull" | "push" | "reconcile",
  payload: unknown,
  result: unknown,
  ctx: { plugins: DatafnPlugin[]; schema: any },
  plugins: DatafnPlugin[],
): Promise<void> {
  const hookCtx: DatafnHookContext = { env: "server", schema: ctx.schema };
  await runAfterHook(plugins, "server", "afterSync", hookCtx, payload, result, [phase]);
}
