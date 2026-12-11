import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "ApiFn",
  liveOrigin: "https://apifn.dev",
  install: "npm install --save-dev @apifn/cli",
  source: "https://github.com/21nCo/superfunctions/tree/dev/apifn",
});
