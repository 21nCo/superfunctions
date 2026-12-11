import type { RunnerActionResult, RunnerContext } from "@clifn/core";

export interface HelloInput {
  name: string;
}

/** Returns its result as `data`: `--json` prints it in the result document; text mode prints the message. */
export function hello({ name }: HelloInput, ctx: RunnerContext): RunnerActionResult {
  const message = `Hello, ${name}!`;
  ctx.output.info(message);
  return { data: { message } };
}
