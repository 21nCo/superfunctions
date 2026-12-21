import { createRouter } from "@superfunctions/http";
import type { WatchFn } from "../core/watch-fn";
import { HttpHandlers } from "./handlers";

export function createWatchFnRouter(watch: WatchFn) {
  const handlers = new HttpHandlers(watch);

  return createRouter({
    routes: [
      {
        path: "/health",
        method: "GET",
        handler: () => handlers.health(),
      },
      {
        path: "/ingest",
        method: "POST",
        handler: (req) => handlers.ingest(req),
      },
    ],
  });
}
