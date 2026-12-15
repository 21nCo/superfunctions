import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "UIFn",
  liveOrigin: "https://uifn.dev",
  install: "npm install @uifn/components-svelte @uifn/components",
  source: "https://github.com/21nCo/superfunctions/tree/dev/uifn",
});
