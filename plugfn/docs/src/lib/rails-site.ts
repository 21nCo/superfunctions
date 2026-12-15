import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "PlugFn",
  liveOrigin: "https://plugfn.com",
  install: "npm install plugfn @plugfn/providers @superfunctions/db @superfunctions/http",
  source: "https://github.com/21nCo/superfunctions/tree/dev/plugfn",
});
