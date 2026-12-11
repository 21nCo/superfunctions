import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "FileFn",
  liveOrigin: "https://filefn.com",
  install: "npm install @filefn/client",
  source: "https://github.com/21nCo/superfunctions/tree/dev/filefn",
});
