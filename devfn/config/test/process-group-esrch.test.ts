import { describe, test } from "vitest";

import { processGroupStatus } from "../src/process-identity.js";
import { registerProcessGroupCases } from "./process-group-esrch.cases.mjs";

describe.sequential("Linux process group scan", () => {
  registerProcessGroupCases(test, processGroupStatus);
});
