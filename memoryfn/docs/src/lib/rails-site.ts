import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "MemoryFn",
  liveOrigin: "https://memoryfn.com",
  install: "git clone https://github.com/21nCo/superfunctions.git && cd superfunctions/memoryfn/typescript && npm install && npm run build",
  source: "https://github.com/21nCo/superfunctions/tree/dev/memoryfn",
});
