import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "IconFn",
  liveOrigin: "https://iconfn.com",
  install: "npm install --save-dev @iconfn/cli @iconify-json/lucide",
  source: "https://github.com/21nCo/superfunctions/tree/dev/iconfn",
});
