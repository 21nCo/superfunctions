import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "CliFn",
  liveOrigin: "https://clifn.com",
  install: "npm install @clifn/core",
  source: "https://github.com/21nCo/superfunctions/tree/dev/clifn",
});
