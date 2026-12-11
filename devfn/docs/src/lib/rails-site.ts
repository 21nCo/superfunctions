import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "DevFn",
  liveOrigin: "https://devfn.dev",
  install: "npm install --save-dev @devfn/cli",
  source: "https://github.com/21nCo/superfunctions/tree/dev/devfn",
});
