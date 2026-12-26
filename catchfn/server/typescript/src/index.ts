import { CatchFnService, type CatchFnServiceConfig } from './service.js';
import { createCatchFnRouter } from './router.js';

export * from './service.js';
export * from './router.js';
export * from './types.js';

export interface CatchFnServerConfig extends CatchFnServiceConfig {
  // Add any server-specific config here
}

export function createCatchFnServer(config: CatchFnServerConfig) {
  const service = new CatchFnService(config);
  const router = createCatchFnRouter(service);

  return {
    service,
    router,
  };
}
