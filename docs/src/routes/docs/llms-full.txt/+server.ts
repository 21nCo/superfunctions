import { docsLlmsResponse } from "$lib/server/docs-site-source";

export const prerender = true;

export const GET = () => docsLlmsResponse("llmsFullTxt");
