import type { Driver } from "../evaluate.js";
import { nosDriver } from "./nos.js";
import { oauthDriver } from "./oauth.js";
import { searchfnDriver } from "./searchfn.js";
import { secfnDriver } from "./secfn.js";

export const drivers: Driver[] = [oauthDriver, searchfnDriver, secfnDriver, nosDriver];
