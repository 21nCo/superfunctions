import { redirect } from "@sveltejs/kit";

// This page was removed; send old links to the closest current page.
export const GET = () => redirect(308, "/docs/reference/configuration");
