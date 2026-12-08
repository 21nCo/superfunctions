import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "WatchFn",
  liveOrigin: "https://watchfn.com",
  install: "git clone https://github.com/21nCo/superfunctions.git && cd superfunctions && npm ci && npx turbo run build --filter=@watchfn/core... && npm pack --workspace @watchfn/core --workspace @superfunctions/http --workspace @superfunctions/observability --workspace @superfunctions/db",
  source: "https://github.com/21nCo/superfunctions/tree/dev/watchfn",
});
