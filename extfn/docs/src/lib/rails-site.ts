import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "ExtFn",
  liveOrigin: "https://extfn.com",
  install: "npm install @extfn/core @extfn/vite @extfn/cli",
  source: "https://github.com/21nCo/superfunctions/tree/dev/extfn",
});
