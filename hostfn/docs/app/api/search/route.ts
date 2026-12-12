import { createFromSource } from "fumadocs-core/search/server";
import { source } from "@/lib/source";

// A static search index, exported with the site and read by the browser (fumadocs static search).
export const revalidate = false;
export const dynamic = "force-static";
export const { staticGET: GET } = createFromSource(source);
