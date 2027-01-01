import { drizzleAdapter as published } from '@superfunctions/db/adapters/drizzle';
import { drizzleAdapter as workspace } from '../../../../../packages/db/src/adapters/drizzle/index.js';

// Both the Node SQLite and workerd D1 suites use these fixtures. Static imports
// let the Workers test pool load the package without accessing Node's filesystem.
export const drizzleVariants = [
  { source: 'workspace', drizzleAdapter: workspace },
  { source: 'npm 0.4.4', drizzleAdapter: published }
];
