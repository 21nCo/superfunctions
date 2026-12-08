import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "LogFn",
  liveOrigin: "https://logfn.com",
  install: "git clone https://github.com/21nCo/superfunctions.git && cd superfunctions && npm ci && npm run build --workspace @logfn/core && npm pack --workspace @logfn/core",
  source: "https://github.com/21nCo/superfunctions/tree/dev/logfn",
});
