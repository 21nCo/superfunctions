---
title: "Quick start"
description: "Create CatchFn's collectors, start them and collect the evidence they captured."
---

```ts
import { BreadcrumbCollector, ConsoleCollector, ErrorCollector, NetworkCollector, WebSocketCollector, type EvidenceEvent } from "catchfn";

const consoleCollector = new ConsoleCollector(100); // keeps the newest 100 events
const network = new NetworkCollector(20, { blockUrls: ["/health"] });
const breadcrumbs = new BreadcrumbCollector(50);
const errors = new ErrorCollector(50);
const sockets = new WebSocketCollector(100);

consoleCollector.start();
network.start();
errors.start();
sockets.start();
breadcrumbs.addNavigation("/cart", "/checkout");

// Later: the last 30 seconds of evidence, oldest first across collectors.
const since = Date.now() - 30_000;
const events = [consoleCollector, network, breadcrumbs, errors, sockets]
  .flatMap<EvidenceEvent>((collector) => collector.collect({ since }))
  .sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq);

consoleCollector.stop();
network.stop();
errors.stop();
sockets.stop();
```
