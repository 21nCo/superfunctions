import type { Product, RedactionCase } from "../schema.js";
import { nosCases } from "./nos.js";
import { oauthCases } from "./oauth.js";
import { searchfnCases } from "./searchfn.js";
import { secfnCases } from "./secfn.js";

export const casesByProduct: Record<Product, RedactionCase[]> = {
  oauth: oauthCases,
  searchfn: searchfnCases,
  secfn: secfnCases,
  nos: nosCases,
};

export const allCases: RedactionCase[] = Object.values(casesByProduct).flat();
