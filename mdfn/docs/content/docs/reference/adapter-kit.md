---
title: "@mdfn/adapter-kit"
description: "A subscribe-and-snapshot bridge for binding a controller to any UI framework."
---

```sh
npm install @mdfn/adapter-kit
```

The Svelte and Solid packages are built on this bridge; the React package subscribes to the controller directly and returns the same snapshot shape. Use it directly to bind MdFn to another framework or a plain store. It gives you a cached snapshot and a change signal, which is the shape most framework stores expect.

```ts
import { createAdapterBridge } from "@mdfn/adapter-kit";

const bridge = createAdapterBridge(controller);
const stop = bridge.subscribe(() => {
  const { markdown, dirty, canUndo } = bridge.getSnapshot();
  render(markdown, dirty, canUndo);
});
bridge.replaceSource("# Replaced\n");
stop();
bridge.destroy();
```

## `createAdapterBridge(controller)`

| Member | Notes |
| --- | --- |
| `getSnapshot()` | `{ state, version, markdown, dirty, canUndo, canRedo }`. The same object is returned until the controller changes, so it works with `useSyncExternalStore`. |
| `subscribe(listener)` | `listener()` runs after each change. Returns an unsubscribe function. |
| `replaceSource(markdown, source = "adapter")` | Replaces the whole source in one transaction. |
| `markSaved()`, `undo()`, `redo()` | Pass through to the controller. |
| `destroy()` | Stops listening to the controller. The controller itself stays alive. Calling `destroy()` again does nothing; any other call after `destroy()` throws. |

## Comparing adapters

`recordSemanticTrace(framework, vectorId, controller, run)` records each state (version, markdown, selection, diagnostic codes) while `run(controller)` executes. `compareAdapterTraces(reference, traces)` returns the frameworks whose traces differ from the reference. Use them to check that your own adapter produces the same states as the built-in ones.
