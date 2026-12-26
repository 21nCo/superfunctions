import { redactArgv, redactDisplayText } from "../../src/redaction.js";

export const messages: string[] = ["exit=1"].map(redactDisplayText);
export const commands: string[][] = [["fixture-check"]].map(redactArgv);
export const masked: [string, string[]] = [redactDisplayText("exit=1", ["test-value"]), redactArgv(["fixture-check"], ["test-value"])];
