import { Command } from "commander";
import { commandsFromOpenApi, type OpenApiCallInput, type OpenApiProgram } from "@clifn/core/openapi";

// commander's own Command fits the structural program type, so cliFn never imports commander (D6).
const program = new Command("demo");
expectTypeOf(program).toMatchTypeOf<OpenApiProgram>();

const groups = commandsFromOpenApi(
  {},
  {
    program,
    include: ["Items"],
    call: async (operationId: string, input: OpenApiCallInput) => ({ status: 200, data: { operationId, input } }),
  }
);
// The groups come back as the host's own command type.
expectTypeOf(groups).toEqualTypeOf<Command[]>();

// @ts-expect-error a response needs an HTTP status
commandsFromOpenApi({}, { program, include: [], call: () => ({ data: [] }) });
