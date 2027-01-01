import { publicOrigin } from "virtual:superfunctions-docs";
import { defineRailsSite } from "../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "Superfunctions",
  liveOrigin: publicOrigin,
  source: "https://github.com/21nCo/superfunctions",
});
