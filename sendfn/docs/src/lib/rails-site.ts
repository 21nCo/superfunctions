import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "SendFn",
  liveOrigin: "https://sendfn.com",
  install: "npm install sendfn @superfunctions/db @superfunctions/http",
  source: "https://github.com/21nCo/superfunctions/tree/dev/sendfn",
});
