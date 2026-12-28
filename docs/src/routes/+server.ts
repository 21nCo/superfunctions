import { redirect } from "@sveltejs/kit";

// The product page lives on the product site; this app serves only /docs.
export const GET = () => redirect(307, "/docs");
