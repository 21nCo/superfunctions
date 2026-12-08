---
title: "Pick icons from installed sets"
description: "Search looks at icon and alias names, categories and tags in local Iconify packages."
---

```sh
npx @iconfn/cli search arrow --set lucide --limit 10
npx @iconfn/cli add lucide:arrow-left lucide:arrow-right
npx @iconfn/cli add lucide:arrow-up --name ScrollToTop --generate
npx @iconfn/cli list --json
```

Search looks at icon and alias names, categories and tags in local Iconify
packages. It ranks exact names first, followed by prefixes, substrings and
category or tag matches. When a query matches a set's own tags or category, that set's usable icons
also rank at the category rank, unless their names match at a higher rank. Within each rank, names sort alphabetically. The
default limit is 20.

Add checks the icon and its license, sorts the configured icons by reference
and skips duplicates. It only generates files when you pass `--generate`.
Use `--name` with one icon to set its component name. All three commands
accept `--config path` to resolve sets and configured icons from that project.
When the config path is a symlink, `add` updates the file it points to.

The [CLI output schema](https://github.com/21nCo/superfunctions/blob/dev/iconfn/typescript/schema/cli-output.schema.json) describes the JSON
contract for `search --json` and `list --json`. Search returns `results` with
each icon's reference, set name and license category; a set without license
metadata reports `refused`. List returns `sets` with each installed set's version,
count of primary icons and license, and `configuredIcons` with each configured
reference and component name. In list output, a set without license metadata has
`license: null`, and a missing SPDX identifier or URL is `null`.
