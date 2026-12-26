import { readFileSync, writeFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import standaloneCode from 'ajv/dist/standalone/index.js';

const schema = JSON.parse(readFileSync(new URL('../schema/v1.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({
  strict: true,
  allErrors: true,
  ownProperties: true,
  allowUnionTypes: true,
  code: { source: true },
});
// Compile at build time so validation in a browser needs no dynamic code generation.
const output = standaloneCode(ajv, ajv.compile(schema));
writeFileSync(new URL('../src/validate-schema-v1.generated.cjs', import.meta.url), output);
