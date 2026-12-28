import { railsDocsConfig } from "../scripts/docs-site/rails/docs-config.mjs";

const config = railsDocsConfig({
  product: "superfunctions",
  title: "Superfunctions",
  description: "Choose a function or look up a shared package for your application.",
});

config.site.editLink.pattern = "https://github.com/21nCo/superfunctions/edit/dev/docs/{path}";
config.site.showFooter = false;
config.navigation.topNav = [
  { label: "Overview", href: "/docs" },
  { label: "Functions", href: "/docs/functions" },
  { label: "Packages", href: "/docs/packages" },
];

export default config;
