import type { Router } from '@superfunctions/http';
import { toSvelteKitHandler, toSvelteKitHandlers } from '@superfunctions/http-sveltekit';
import type { RequestHandler } from '@sveltejs/kit';

declare const router: Router;

export const handler: RequestHandler = toSvelteKitHandler(router);
export const handlers: Record<
  'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD',
  RequestHandler
> = toSvelteKitHandlers(router);
