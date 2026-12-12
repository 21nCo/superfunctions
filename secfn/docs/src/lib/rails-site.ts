import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "SecFn",
  liveOrigin: "https://secfn.com",
  install: "npm install @secfn/server @secfn/runtime @superfunctions/db",
  source: "https://github.com/21nCo/superfunctions/tree/dev/secfn",
});
