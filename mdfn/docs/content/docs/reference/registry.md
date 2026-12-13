---
title: "@mdfn/registry"
description: "Register extensions once and pick named editor profiles from them."
---

```sh
npm install @mdfn/registry @mdfn/extensions @mdfn/facade
```

A registry holds the extensions your host allows and named profiles that pick from them. Use it when different documents or tenants need different syntax, so every service resolves the same profile the same way.

```ts
import { createRegistry } from "@mdfn/registry";
import { authoringExtensions } from "@mdfn/extensions";
import { createMdfn } from "@mdfn/facade";

const registry = createRegistry({
  extensions: authoringExtensions,
  profiles: [{ name: "notes", version: "1", extensions: ["gfm", "directive/callout"] }],
});

const profile = registry.profile("notes");
const editor = createMdfn({ markdown: "", markdownOptions: { extensions: profile.registry } });
```

## `createRegistry({ extensions?, profiles? })`

Returns an `MdfnRegistry`:

| Method | Notes |
| --- | --- |
| `registerExtension(extension)` | Throws if the name exists, or if adding it breaks a dependency or conflict rule. |
| `registerProfile(profile)` | Throws if the name exists or a listed extension isn't registered. |
| `profile(name)` | The profile plus `registry`, the resolved extension set. Dependencies are pulled in, so `"gfm"` brings `"commonmark"`. Throws if the profile is missing. |
| `extension(name)` | The registered extension, or `undefined`. |
| `listExtensions()`, `listProfiles()` | Frozen lists. |

A profile is `{ name, version, extensions, description?, rawHtml? }`, where `rawHtml` is `"disabled"` or `"sanitized"`. The registry stores this setting; your renderer applies it.
