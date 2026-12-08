---
title: "Svelte target"
description: "Set a target's framework to \"svelte\" to generate typed Svelte components."
---

Set a target's `framework` to `"svelte"` to generate typed Svelte components. The
Svelte target requires Svelte 5.20 or later. Icon components with SVG IDs use
Svelte's `$props.id()` to keep their references consistent between server output
and hydration.

Instances within one Svelte root get distinct IDs automatically. If you combine
independently server-rendered roots in one document, pass a distinct `idNamespace`
prop to the icons with SVG IDs in each root. Use the same value on the server and
client, for example `idNamespace="sidebar"` for icons in the sidebar root.
