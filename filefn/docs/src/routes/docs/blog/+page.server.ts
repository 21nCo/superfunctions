import { loadDocsSiteSource } from "$lib/server/docs-site-source";
import { loadBlogIndex, productBlogPath } from "../../../../../../scripts/docs-site/blog";
import type { PageServerLoad } from "./$types";

export const load = (async () => loadBlogIndex(await loadDocsSiteSource(), { emptyRedirect: productBlogPath })) satisfies PageServerLoad;
