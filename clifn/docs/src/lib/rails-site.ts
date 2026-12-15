import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "CliFn",
  liveOrigin: "https://clifn.com",
  install: "npm create @clifn@latest my-cli -- --yes",
  source: "https://github.com/21nCo/superfunctions/tree/dev/clifn",
});
