import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "LangFn",
  liveOrigin: "https://langfn.com",
  install: "npm install langfn",
  source: "https://github.com/21nCo/superfunctions/tree/dev/langfn",
});
