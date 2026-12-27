/**
 * Core router implementation
 */

import type {
  Router,
  RouterMiss,
  RouterOptions,
  Route,
  Middleware,
  MatchedRoute,
} from './types.js';
import { compilePattern, matchPath, normalizePath, joinPaths, type CompiledPattern } from './path-matcher.js';
import { createRouteContext, mergeContexts } from './context.js';
import { executeMiddlewareChain, combineMiddleware } from './middleware.js';
import { BadRequestError, RouterError, NotFoundError, MethodNotAllowedError } from './errors.js';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

interface CompiledRouteEntry<TContext> {
  route: Route<TContext>;
  compiledPattern: CompiledPattern;
  fullPath: string;
}

class InvalidPathEncodingError extends BadRequestError {
  constructor() {
    super('Invalid path encoding', 'INVALID_PATH_ENCODING');
  }
}

function matchRoutePath<TContext>(entry: CompiledRouteEntry<TContext>, path: string) {
  const decodeParams = entry.route.decodeParams;
  try {
    return matchPath(entry.compiledPattern, path, decodeParams);
  } catch (error) {
    if (error instanceof URIError) throw new InvalidPathEncodingError();
    throw error;
  }
}

/**
 * Create a framework-agnostic HTTP router
 */
export function createRouter<TContext = any>(
  options: RouterOptions<TContext>
): Router<TContext> {
  const {
    routes,
    middleware: globalMiddleware = [],
    context: contextFactory,
    onError,
    onRouteMiss,
    basePath = '/',
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  } = options;

  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError('maxBodyBytes must be a non-negative integer');
  }

  // Pre-compile all route patterns
  const compiledRoutes: CompiledRouteEntry<TContext>[] = routes.map((route) => {
    const fullPath = joinPaths(basePath, route.path);
    return {
      route,
      compiledPattern: compilePattern(fullPath),
      fullPath,
    };
  });

  /**
   * Match a route by method and path
   */
  function match(
    method: string,
    path: string,
    requestLookup = false,
  ): MatchedRoute<TContext> | null {
    const normalizedPath = normalizePath(path);

    for (const entry of compiledRoutes) {
      if (entry.route.method !== method) {
        continue;
      }

      const pathMatch = requestLookup
        ? matchRoutePath(entry, normalizedPath)
        : matchPath(entry.compiledPattern, normalizedPath, entry.route.decodeParams);
      if (pathMatch.matched) {
        return {
          route: entry.route,
          params: pathMatch.params,
        };
      }
    }

    return null;
  }

  /**
   * Collect the HTTP methods registered for a path (regardless of method).
   * Used to distinguish "no such path" (404) from "wrong method" (405).
   */
  function allowedMethodsForPath(path: string): string[] {
    const normalizedPath = normalizePath(path);
    const methods = new Set<string>();
    for (const entry of compiledRoutes) {
      if (matchRoutePath(entry, normalizedPath).matched) {
        methods.add(entry.route.method);
      }
    }
    return [...methods];
  }

  async function handleError(
    error: unknown,
    request: Request,
    routeMiss?: RouterMiss
  ): Promise<Response> {
    const respond = onRouteMiss && routeMiss
      ? (error: Error, request: Request) => onRouteMiss(error, request, routeMiss)
      : onError;
    if (respond) {
      try {
        const response = await respond(error as Error, request);
        if (error instanceof MethodNotAllowedError && error.allowedMethods.length > 0) {
          const headers = new Headers(response.headers);
          headers.set('Allow', error.allowedMethods.join(', '));
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }
        return response;
      } catch {
        return Response.json(
          { error: 'Internal Server Error' },
          { status: 500 }
        );
      }
    }

    if (error instanceof RouterError) {
      return error.toResponse();
    }

    // Shared middleware packages expose HTTP-shaped errors without taking a
    // dependency on this package's RouterError class. Honor only explicit,
    // valid error status metadata; arbitrary exceptions remain generic 500s.
    const httpError = error as {
      isHttpError?: unknown;
      message?: unknown;
      code?: unknown;
      statusCode?: unknown;
    };
    if (
      httpError?.isHttpError === true &&
      Number.isInteger(httpError?.statusCode) &&
      (httpError.statusCode as number) >= 400 &&
      (httpError.statusCode as number) <= 599
    ) {
      return Response.json(
        {
          error: typeof httpError.message === 'string' ? httpError.message : 'Request failed',
          ...(typeof httpError.code === 'string' ? { code: httpError.code } : {}),
        },
        { status: httpError.statusCode as number },
      );
    }

    console.error('Router error:', error);
    return Response.json(
      { error: 'Internal Server Error' },
      { status: 500 }
    );
  }

  /**
   * Handle an incoming request
   */
  async function handle(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method;

      const matched = match(method, path, true);

      if (!matched) {
        // Distinguish an unknown path (404) from a known path invoked with an
        // unsupported method (405 + Allow header, per RFC 7231).
        const allowed = allowedMethodsForPath(path);
        if (allowed.length > 0) {
          const error = new MethodNotAllowedError(
            `Method ${method} not allowed for ${path}`,
            undefined,
            allowed
          );
          return handleError(error, request, 'method-not-allowed');
        }
        return handleError(new NotFoundError(`Route not found: ${method} ${path}`), request, 'not-found');
      }

      // Create route context
      const routeContext = createRouteContext(request, matched.params, { maxBodyBytes });

      // Create user context
      let userContext: TContext;
      if (contextFactory !== undefined) {
        if (typeof contextFactory === 'function') {
          userContext = await (contextFactory as (request: Request) => Promise<TContext> | TContext)(request);
        } else {
          userContext = contextFactory;
        }
      } else {
        userContext = {} as TContext;
      }

      // Merge contexts
      const fullContext = mergeContexts(userContext, routeContext);

      // Combine global and route-specific middleware
      const allMiddleware = combineMiddleware(
        globalMiddleware,
        matched.route.middleware
      );

      // Execute middleware chain + handler
      const response = await executeMiddlewareChain(
        allMiddleware,
        request,
        fullContext,
        async () => matched.route.handler(request, fullContext),
        (error) => handleError(error, request),
      );

      return response;
    } catch (error) {
      // Keep request decoding failures out of the server error hook.
      if (error instanceof InvalidPathEncodingError) return error.toResponse();
      return handleError(error, request);
    }
  }

  /**
   * Get all routes
   */
  function getRoutes(): Route<TContext>[] {
    return routes;
  }

  /**
   * Add a route dynamically
   */
  function addRoute(route: Route<TContext>): void {
    routes.push(route);
    const fullPath = joinPaths(basePath, route.path);
    compiledRoutes.push({
      route,
      compiledPattern: compilePattern(fullPath),
      fullPath,
    });
  }

  /**
   * Add middleware dynamically
   */
  function use(middleware: Middleware<TContext>): void {
    globalMiddleware.push(middleware);
  }

  // Create router object
  const router: Router<TContext> = {
    handle,
    getRoutes,
    addRoute,
    use,
    match: (method, path) => match(method, path),
    handler: handle, // Alias for convenience
  };

  return router;
}
