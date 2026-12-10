---
title: "License policy"
description: "Each output directory contains iconfn-licenses.json, with one entry per icon and its set, package, version, SPDX identifier, author, license links and attributionRequired flag."
---

| License metadata | Generation policy |
| --- | --- |
| MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, CC0-1.0, Unlicense | Allowed by default. |
| CC-BY-3.0, CC-BY-4.0, OFL-1.1 | Allowed by default with attribution recorded. |
| CC-BY-SA, GPL, LGPL, MPL-2.0 and other declared terms | Require an exact `allowLicenses` entry. Compound expressions are matched as published. |
| Missing license identifiers, `NONE`, `NOASSERTION`, `unknown`, `unlicensed`, and non-commercial terms | Always refused. |
| Declared `LicenseRef-*` on a local set | Accepted with the declared author and attribution recorded. |

Each output directory contains `iconfn-licenses.json`, with one entry per icon
and its set, package, version, SPDX identifier, author, license links and
`attributionRequired` flag. `ICON-NOTICES.txt` lists the sets requiring
attribution. Generated artwork files also identify their source in comments.
When redistributing icons, include the license text and notices required by the
upstream terms. IconFn reports license metadata as published by each set. It
does not provide legal advice.

IconFn can recognize some published license titles and individual terms in a
compound SPDX value for diagnostics. Confirm a title with the set maintainer
and use the published SPDX identifier. Approval for a compound value uses the
full published value in `allowLicenses`.
