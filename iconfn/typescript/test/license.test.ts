import { describe, expect, it } from "vitest";
import { buildManifest, checkLicenses, classifyLicense, renderNotices, type ResolvedIcon } from "../src/index.js";

function icon(prefix: string, spdx?: string, name = "example"): ResolvedIcon {
  return {
    prefix, name, body: "<path/>", width: 24, height: 24,
    set: {
      name: `Example ${prefix}`,
      package: "@iconify/json",
      version: "1.0.0",
      author: { name: "Example author", url: "https://example.com/artist" },
      license: spdx === undefined ? undefined : {
        title: `Example ${spdx} license`, spdx, url: "https://example.com/license",
      },
    },
  };
}

describe("classifyLicense", () => {
  it.each([
    ["MIT", "permissive"],
    ["ISC", "permissive"],
    ["Apache-2.0", "permissive"],
    ["BSD-2-Clause", "permissive"],
    ["BSD-3-Clause", "permissive"],
    ["CC0-1.0", "permissive"],
    ["Unlicense", "permissive"],
    ["CC-BY-3.0", "attribution"],
    ["CC-BY-4.0", "attribution"],
    ["OFL-1.1", "attribution"],
    ["CC-BY-SA-4.0", "restricted"],
    ["CC-BY-SA-3.0-IGO", "restricted"],
    ["CC-BY-SA-2.0-UK", "restricted"],
    ["CC-BY-SA-99.99", "refused"],
    ["GPL-3.0", "restricted"],
    ["GPL-3.0-only", "restricted"],
    ["LGPL-2.1-or-later", "restricted"],
    ["AGPL-3.0-only", "refused"],
    ["MPL-2.0", "restricted"],
    ["CC-BY-NC-4.0", "refused"],
    ["LicenseRef-example", "refused"],
    ["MIT OR Apache-2.0", "refused"],
    ["", "refused"],
    [undefined, "refused"],
  ])("classifies %j as %s", (spdx, expected) => {
    expect(classifyLicense(spdx)).toBe(expected);
  });
});

describe("checkLicenses", () => {
  it("reports all violations and identifies which licenses can be added", () => {
    const violations = checkLicenses([
      icon("permissive", "MIT"),
      icon("credited", "CC-BY-4.0"),
      icon("restricted", "GPL-3.0"),
      icon("missing"),
      icon("empty", ""),
      icon("custom", "LicenseRef-example"),
    ], {});
    expect(violations.map(({ spdx }) => spdx)).toEqual(["GPL-3.0", null, null, "LicenseRef-example"]);
    expect(violations[0]).toEqual({
      icon: "restricted:example", set: "Example restricted", spdx: "GPL-3.0",
      message: 'restricted:example (set "Example restricted", SPDX "GPL-3.0") is not allowed. Add "GPL-3.0" to allowLicenses to use it.',
    });
    expect(violations[1].message).not.toContain("allowLicenses");
  });

  it.each([
    "GPL-3.0", "AGPL-3.0-only", "MIT OR Apache-2.0", "LicenseRef-example",
    "DocumentRef-NC-Archive:LicenseRef-Permissive", "MIT WITH DocumentRef-NC-Archive:AdditionRef-Example",
    "DocumentRef-Not-For-Commercial-Use:LicenseRef-Example",
    "LicenseRef-Non AND Commercial-Terms", "LicenseRef-Non OR Commercial-Terms",
    "LicenseRef-Non WITH Commercial-Terms",
  ])(
    "allows an exact opt-in for %s", (spdx) => {
      const icons = [icon("fixture", spdx)];
      expect(checkLicenses(icons, { allowLicenses: [spdx.toLowerCase(), "MIT", "Apache-2.0"] })).toHaveLength(1);
      expect(checkLicenses(icons, { allowLicenses: [spdx] })).toEqual([]);
    },
  );

  it.each([
    "CC-BY-NC-4.0", "(CC-BY-NC-SA-4.0 OR MIT)", "PolyForm-Noncommercial-1.0.0",
    "MIT OR NCGL-UK-2.0", "Creative Commons Attribution-NonCommercial 4.0 International",
    "MIT OR (not for commercial use)", "not-for-commercial-use", "MIT OR not_for_commercial_use",
    "Not_For_Commercial_Use_v1.0", "MIT OR not–for–commercial–use", "NOASSERTION", "MIT OR NOASSERTION", "UNLICENSED", "MIT AND UNLICENSED", " ",
  ])(
    "refuses %j even when listed",
    (spdx) => {
      const violations = checkLicenses([icon("fixture", spdx)], { allowLicenses: [spdx] });
      expect(violations).toHaveLength(1);
      expect(violations[0].message).not.toContain("allowLicenses");
    },
  );
  it("identifies a known free-text title without treating it as a published SPDX identifier", () => {
    const fixture = icon("fixture");
    fixture.set.license = { title: "Apache License, Version 2.0" };
    const allowLicenses = ["Apache-2.0"];
    expect(checkLicenses([fixture], { allowLicenses })[0]).toMatchObject({
      spdx: null, message: expect.stringContaining("confirm and publish Apache-2.0 in license.spdx"),
    });
    expect(buildManifest([fixture])[0].spdx).toBeNull();
  });

  it("identifies known terms without choosing a license from a compound expression", () => {
    const spdx = "(MIT OR GPL-3.0-only) AND LicenseRef-example";
    const fixture = icon("fixture", spdx);
    const result = checkLicenses([fixture], { allowLicenses: ["MIT", "GPL-3.0-only", "LicenseRef-example"] });
    expect(result[0]).toMatchObject({
      spdx, message: expect.stringContaining("The published value includes recognized terms MIT, GPL-3.0-only."),
    });
    expect(checkLicenses([fixture], { allowLicenses: [spdx] })).toEqual([]);
    expect(buildManifest([fixture], { allowLicenses: [spdx] })[0]).toMatchObject({ spdx, attributionRequired: true });
  });

});

describe("license manifest and notices", () => {
  it.each([undefined, "", " "])("records missing SPDX metadata as null for %j", (spdx) => {
    const icons = [icon("fixture", spdx)];
    expect(checkLicenses(icons, {})[0].spdx).toBeNull();
    expect(buildManifest(icons)[0].spdx).toBeNull();
  });

  it("records each icon in order and groups attribution by set inside the aggregate package", () => {
    const manifest = buildManifest([
      icon("share-alike", "CC-BY-SA-4.0"),
      icon("credited", "CC-BY-4.0", "second"),
      icon("permissive", "MIT"),
      icon("credited", "CC-BY-4.0", "first"),
      icon("fonts", "OFL-1.1"),
    ]);
    expect(manifest.map(({ icon, attributionRequired }) => [icon, attributionRequired])).toEqual([
      ["credited:first", true], ["credited:second", true], ["fonts:example", true],
      ["permissive:example", false], ["share-alike:example", false],
    ]);
    expect(manifest[0]).toEqual({
      icon: "credited:first", set: "Example credited", package: "@iconify/json", version: "1.0.0",
      spdx: "CC-BY-4.0", licenseTitle: "Example CC-BY-4.0 license", licenseUrl: "https://example.com/license",
      author: "Example author", authorUrl: "https://example.com/artist", attributionRequired: true,
    });
    expect(renderNotices(manifest)).toBe([
      "Example credited", "Author: Example author", "Author URL: https://example.com/artist",
      "License: Example CC-BY-4.0 license",
      "License URL: https://example.com/license", "Icons: credited:first, credited:second", "",
      "Example fonts", "Author: Example author", "Author URL: https://example.com/artist",
      "License: Example OFL-1.1 license",
      "License URL: https://example.com/license", "Icons: fonts:example", "",
    ].join("\n"));
    expect(renderNotices(buildManifest([icon("permissive", "MIT")]))).toBe("");
  });

  it("keeps attribution for licenses explicitly accepted by the project", () => {
    const allowLicenses = ["CC-BY-SA-4.0", "MIT AND CC-BY-4.0", "CC0-1.0 OR Unlicense", "CC0-1.0 or Unlicense"];
    const icons = allowLicenses.map((spdx, index) => icon(`opted-in-${index}`, spdx));
    expect(checkLicenses(icons, { allowLicenses })).toEqual([]);
    const manifest = buildManifest(icons, { allowLicenses });
    expect(manifest.map(({ attributionRequired }) => attributionRequired)).toEqual([true, true, false, false]);
    expect(renderNotices(manifest)).toContain("Icons: opted-in-0:example");
    expect(renderNotices(manifest)).toContain("Icons: opted-in-1:example");
  });
});
