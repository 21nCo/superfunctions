import { defineRailsSite } from "../../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "MailFn",
  liveOrigin: "https://mailfn.com",
  install: "npm install mailfn",
  source: "https://github.com/21nCo/superfunctions/tree/dev/mailfn",
});
