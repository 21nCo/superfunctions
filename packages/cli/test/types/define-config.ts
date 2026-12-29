import { defineConfig, type LintConfig, type LintOnlyConfig, type SuperfunctionsConfig } from '../../src/index.js';

const lint: LintConfig = { adopt: ['webhooks'] };
const lintOnly: LintOnlyConfig = defineConfig({ lint: { adopt: ['webhooks'] } });
const schema: SuperfunctionsConfig = defineConfig({ adapter: { type: 'kysely' } });
const schemaWithLint: SuperfunctionsConfig = defineConfig({ adapter: { type: 'kysely' }, lint });
const schemaFromJson = defineConfig(JSON.parse('{"adapter":{"type":"kysely"}}'));
void [lintOnly.lint.adopt, schema.adapter.type, schemaWithLint.adapter.type, schemaFromJson.adapter.type];

// @ts-expect-error A config needs an adapter or a lint section.
defineConfig({});
