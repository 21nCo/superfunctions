import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "WatchFn",
  liveOrigin: "https://watchfn.com",
  install: "git clone https://github.com/21nCo/superfunctions.git",
  source: "https://github.com/21nCo/superfunctions/tree/dev/watchfn",
});
