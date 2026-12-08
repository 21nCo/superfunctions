import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "LogFn",
  liveOrigin: "https://logfn.com",
  install: "npm install @logfn/core",
  source: "https://github.com/21nCo/superfunctions/tree/dev/logfn",
});
