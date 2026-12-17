import { loadDocsSiteSource } from "$lib/server/docs-site-source";
import { railsSite } from "$lib/rails-site";
import { railsDocsHandle } from "../../../scripts/docs-site/rails/hooks";

export const handle = railsDocsHandle(railsSite, loadDocsSiteSource);
