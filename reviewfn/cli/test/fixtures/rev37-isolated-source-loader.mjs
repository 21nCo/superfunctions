import { resolve as resolveCore } from "../../../core/test/fixtures/rev37-source-loader.mjs";

// Load the adapter's actual core primitives without loading the package barrel and its npm dependencies.
export function resolve(specifier, context, nextResolve) {
  if (specifier === "@superfunctions/reviewfn-core") {
    return nextResolve(new URL("./rev37-isolated-core.mjs", import.meta.url).href, context);
  }
  return resolveCore(specifier, context, nextResolve);
}
