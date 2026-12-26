import { readFileSync } from 'node:fs';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
export const schema = read('../schema/v1.json');
export const catalog = read('../../catalog/generated/catalog.json');
export const registry = read('../../registry/generated/catalog.json');
export const theme = read('../../theme/src/themes/uifn-light.json');
export const example = read('../examples/workspace-settings.uifn.json');
