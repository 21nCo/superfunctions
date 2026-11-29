import { createProjectConfig, type RunnerActionResult, type RunnerContext } from "@clifn/core";

export interface ConfigGetInput {
  appName: string;
  key: string;
}

export interface ConfigSetInput extends ConfigGetInput {
  value: string;
}

/** Settings live in `config.json` in this CLI's per-user config directory (`~/.config/<app>` or `$XDG_CONFIG_HOME/<app>`; `%APPDATA%\<app>` on Windows). */
function openConfig(appName: string, ctx: RunnerContext) {
  return createProjectConfig({ appName, env: ctx.env });
}

export function configGet({ appName, key }: ConfigGetInput, ctx: RunnerContext): RunnerActionResult {
  const store = openConfig(appName, ctx);
  const value = store.get(key) ?? null;
  ctx.output.info(value === null ? `${key} is not set` : `${key} = ${JSON.stringify(value)}`);
  return { data: { key, value, path: store.path } };
}

export function configSet({ appName, key, value }: ConfigSetInput, ctx: RunnerContext): RunnerActionResult {
  const store = openConfig(appName, ctx);
  store.set(key, value);
  ctx.output.success(`Saved ${key} in ${store.path}`);
  return { data: { key, value, path: store.path } };
}
