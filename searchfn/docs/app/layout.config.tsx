import {
  createBaseLayoutOptions,
  type DocsGitConfig,
} from "@superfunctions/docs-theme";

export const gitConfig: DocsGitConfig = {
  user: "21nCo",
  repo: "superfunctions",
  branch: "dev",
};

export function baseOptions() {
  return createBaseLayoutOptions("SearchFn", gitConfig);
}
