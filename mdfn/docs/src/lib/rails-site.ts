import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "MdFn",
  liveOrigin: "https://mdfn.dev",
  install: "npm install @mdfn/facade",
  source: "https://github.com/21nCo/superfunctions/tree/dev/mdfn",
});
