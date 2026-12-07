const source = new URL("../../src/", import.meta.url);

// Follow production .js specifiers to the TypeScript source in the dependency-free contract test.
export function resolve(specifier, context, nextResolve) {
  if (context.parentURL?.startsWith(source.href) && specifier.startsWith(".") && specifier.endsWith(".js")) {
    return nextResolve(specifier.slice(0, -3) + ".ts", context);
  }
  return nextResolve(specifier, context);
}
