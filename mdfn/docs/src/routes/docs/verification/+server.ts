import { redirect } from "@sveltejs/kit";

// This page was replaced by the testing guide; keep old links working.
export const GET = () => redirect(308, "/docs/testing");
