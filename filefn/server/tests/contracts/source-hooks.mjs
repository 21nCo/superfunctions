/**
 * Lets Node's own test runner load FileFn from source, before anything is
 * installed or built: a relative `./x.js` import resolves to `./x.ts`, and an
 * `@superfunctions/*` import to that package's source in this repository.
 */
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

// Each package by name, all dependencies of this one, so that Turbo hashes what these tests read.
const packages = {
  db: new URL('../../../../packages/db/', import.meta.url),
  http: new URL('../../../../packages/http/', import.meta.url),
  observability: new URL('../../../../packages/observability/', import.meta.url),
  storage: new URL('../../../../packages/storage/', import.meta.url),
};

// This package's source re-exports types without `type`, which Node can't erase. FileFn takes only this from it.
const rateLimiterStub = 'data:text/javascript,export function createRateLimiter() { throw new Error("not used here"); }';

function sourceOf(specifier, parentURL) {
  if (/^\.\.?\//.test(specifier) && specifier.endsWith('.js') && parentURL) {
    return new URL(specifier.replace(/\.js$/, '.ts'), parentURL);
  }
  const [, name, subpath] = /^@superfunctions\/([^/]+)(\/.+)?$/.exec(specifier) ?? [];
  const root = packages[name];
  if (!root) return undefined;
  const { exports } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const target = exports[`.${subpath ?? ''}`];
  return new URL((target.import ?? target.default ?? target).replace('./dist/', './src/').replace(/\.js$/, '.ts'), root);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@superfunctions/middleware') return { url: rateLimiterStub, shortCircuit: true };
    const source = sourceOf(specifier, context.parentURL);
    return source && existsSync(fileURLToPath(source))
      ? { url: source.href, shortCircuit: true }
      : nextResolve(specifier, context);
  },
  // The sources use constructor parameter properties, which `--experimental-strip-types` alone refuses.
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return nextLoad(url, context);
    const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' });
    return { format: 'module', source, shortCircuit: true };
  },
});
