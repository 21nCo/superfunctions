import { readFileSync, writeFileSync } from 'node:fs';
import { stylingHooksMarkdown } from './src/styling-hooks.mjs';

const catalog = JSON.parse(readFileSync(new URL('./generated/catalog.json', import.meta.url), 'utf8'));
const reference = new URL('../docs/reference/styling-hooks.md', import.meta.url);

writeFileSync(reference, stylingHooksMarkdown(catalog));
