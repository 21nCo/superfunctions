import { ROUTE_HEALTH_DEFAULT_TIMEOUT_MS, type DevFnConfig } from "@devfn/config";
import { clientListenerPorts } from "@devfn/ports";
import { probeRoute, waitForRouteHealth, type ProxyRoute, type RouteProbeInput, type RouteProbeResult } from "@devfn/proxy";

/** One configured route check and the proxy route it is made through. */
export interface RouteCheckTarget { name: string; routeId: string; probe: RouteProbeInput }

/** What `status` reports for a route. `not-configured` routes keep the behavior they had before route checks existed. */
export interface RouteHealthReport {
  name: string;
  hostname: string;
  health: "healthy" | "unhealthy" | "not-configured";
  /** The observation of an unhealthy check. */
  state?: RouteProbeResult["state"];
  message: string;
  status?: number;
}

/** The request path of a check: the route's own path joined with the check path, so a check can only reach what the route serves. */
function checkPath(route: Pick<ProxyRoute, "path" | "match">, healthPath: string | undefined): string {
  const routePath = route.path ?? "/";
  if (route.match === "exact") return routePath;
  return !healthPath || healthPath === "/" ? routePath : `${routePath.replace(/\/$/, "")}${healthPath}`;
}

/** The proxy routes of one configured route: its own id for a local hostname, one per alias for a registered domain. */
function routesOf(name: string, domain: string | undefined, instanceId: string, routes: readonly Omit<ProxyRoute, "updatedAt">[]): Array<Omit<ProxyRoute, "updatedAt">> {
  const id = `${instanceId}:${name}`;
  return routes.filter((route) => route.exposure !== "public" && (domain ? route.id.startsWith(`${id}:`) && /^\d+$/.test(route.id.slice(id.length + 1)) : route.id === id));
}

/** Every checked route of the selected profile, probed through the proxy at the ports clients use: with the 443 forward installed that is 443, never the listener port. */
export function routeCheckTargets(config: DevFnConfig, profile: string, instanceId: string, routes: readonly Omit<ProxyRoute, "updatedAt">[],
  ports: { httpPort: number; httpsPort: number }): RouteCheckTarget[] {
  const targets: RouteCheckTarget[] = [];
  for (const [name, spec] of Object.entries(config.hostnames ?? {})) {
    if (!spec.health || (spec.profiles && !spec.profiles.includes(profile))) continue;
    for (const route of routesOf(name, spec.domain, instanceId, routes)) {
      targets.push({ name, routeId: route.id, probe: { hostname: route.hostname, tls: route.tls, path: checkPath(route, spec.health.path), expectedStatus: spec.health.expectedStatus ?? 200,
        timeoutMs: spec.health.timeoutMs ?? ROUTE_HEALTH_DEFAULT_TIMEOUT_MS, ...clientListenerPorts(ports) } });
    }
  }
  return targets;
}

/** The first route that stays unhealthy until its wait ends, or undefined when every checked route answered as configured. */
export async function waitForRouteChecks(targets: readonly RouteCheckTarget[], signal?: AbortSignal): Promise<{ target: RouteCheckTarget; result: RouteProbeResult } | undefined> {
  const results = await Promise.all(targets.map(async (target) => ({ target, result: await waitForRouteHealth(target.probe, { signal }) })));
  return results.find((item) => !item.result.ok);
}

/** One report per selected route: the observed check result, or that none is configured. */
export async function reportRouteHealth(config: DevFnConfig, profile: string, instanceId: string, routes: readonly Omit<ProxyRoute, "updatedAt">[],
  ports: { httpPort: number; httpsPort: number }): Promise<RouteHealthReport[]> {
  const checked = new Map(routeCheckTargets(config, profile, instanceId, routes, ports).map((target) => [target.routeId, target]));
  const pending: Array<Promise<RouteHealthReport>> = [];
  for (const [name, spec] of Object.entries(config.hostnames ?? {})) {
    if (spec.profiles && !spec.profiles.includes(profile)) continue;
    for (const route of routesOf(name, spec.domain, instanceId, routes)) {
      const target = checked.get(route.id);
      pending.push(target ? probeReport(target).then((report) => ({ name, hostname: route.hostname, ...report }))
        : Promise.resolve({ name, hostname: route.hostname, health: "not-configured" as const, message: "No route check is configured." }));
    }
  }
  return await Promise.all(pending);
}

async function probeReport(target: RouteCheckTarget): Promise<Pick<RouteHealthReport, "health" | "state" | "message" | "status">> {
  // One attempt gets the route's whole configured budget, so a route that answers within it is never reported unhealthy; routes are probed in parallel.
  const result = await probeRoute(target.probe);
  return { health: result.ok ? "healthy" : "unhealthy", state: result.state, message: result.message, ...(result.status === undefined ? {} : { status: result.status }) };
}
