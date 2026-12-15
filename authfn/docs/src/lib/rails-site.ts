import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "AuthFn",
  liveOrigin: "https://authfn.com",
  install: "npm install authfn @authfn/password @superfunctions/db",
  source: "https://github.com/21nCo/superfunctions/tree/dev/authfn",
});
