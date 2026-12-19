import type { Product, RedactionCase } from "../schema.js";
import { apifnCases } from "./apifn.js";
import { catchfnCases } from "./catchfn.js";
import { logfnCases } from "./logfn.js";
import { nosCases } from "./nos.js";
import { nucleumCases } from "./nucleum.js";
import { probefnCases } from "./probefn.js";
import { reviewfnCases } from "./reviewfn.js";
import { oauthCases } from "./oauth.js";
import { searchfnCases } from "./searchfn.js";
import { secfnCases } from "./secfn.js";

export const casesByProduct: Record<Product, RedactionCase[]> = {
  oauth: oauthCases,
  searchfn: searchfnCases,
  secfn: secfnCases,
  nos: nosCases,
  logfn: logfnCases,
  catchfn: catchfnCases,
  reviewfn: reviewfnCases,
  probefn: probefnCases,
  nucleum: nucleumCases,
  apifn: apifnCases,
};

export const allCases: RedactionCase[] = Object.values(casesByProduct).flat();
