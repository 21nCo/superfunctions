import { previewOrigin } from "virtual:superfunctions-docs";
import { defineRailsSite } from "../../../scripts/docs-site/rails/site";

export const railsSite = defineRailsSite({
  name: "Superfunctions",
  liveOrigin: previewOrigin,
  source: "https://github.com/21nCo/superfunctions",
});
