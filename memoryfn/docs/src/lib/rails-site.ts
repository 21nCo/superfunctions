import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "MemoryFn",
  liveOrigin: "https://memoryfn.com",
  install: "npm install @memoryfn/core",
  source: "https://github.com/21nCo/superfunctions/tree/dev/memoryfn",
});
