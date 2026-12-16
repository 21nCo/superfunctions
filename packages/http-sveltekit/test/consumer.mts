import type { Router } from '@superfunctions/http';
import { toSvelteKitHandler, toSvelteKitHandlers } from '@superfunctions/http-sveltekit';
import type { RequestHandler } from '@sveltejs/kit';

// Kit generates this root layout type for apps with an optional route parameter.
declare module '$app/types' {
  interface AppTypes {
    LayoutParams(): { '/': { id?: string | undefined } };
  }
}

declare const router: Router;

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD';

type RouteHandlers<Handler> = {
  handler: Handler;
  handlers: Record<HttpMethod, Handler>;
};

const routeHandlers = {
  handler: toSvelteKitHandler(router),
  handlers: toSvelteKitHandlers(router),
};

routeHandlers satisfies RouteHandlers<RequestHandler>;
routeHandlers satisfies RouteHandlers<RequestHandler<{ id?: string | undefined }, '/api/[[id]]'>>;
routeHandlers satisfies RouteHandlers<RequestHandler<{ id: string }, '/api/[id]'>>;
