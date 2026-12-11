import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "FileFn",
  liveOrigin: "https://filefn.com",
  install: "npm install @filefn/server @filefn/client @superfunctions/db @superfunctions/storage-local",
  source: "https://github.com/21nCo/superfunctions/tree/dev/filefn",
});
