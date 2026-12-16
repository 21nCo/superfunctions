import { redirect } from "@sveltejs/kit";

// This page was renamed; keep old links working.
export const GET = () => redirect(308, "/docs/admin/operator-console");
