import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "ExtFn",
  liveOrigin: "https://extfn.com",
  install: "npm install @extfn/core @extfn/vite @extfn/cli vite@^7",
  source: "https://github.com/21nCo/superfunctions/tree/dev/extfn",
});
