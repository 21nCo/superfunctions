import { test } from "node:test";

import { processGroupStatus } from "../src/process-identity.ts";
import { registerProcessGroupCases } from "./process-group-esrch.cases.mjs";

registerProcessGroupCases(test, processGroupStatus);
