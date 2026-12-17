import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { prepareIconBody } from "../src/generate/body.js";
import { generate } from "../src/generate/core.js";
import { fixtureSet } from "./fixtures/icon-set.js";

const color = "var(--iconfn-secondary-color, currentColor)";
const inherited = "var(--iconfn-secondary-color, inherit)";
const first = '<path d="M0 0h8v16H0z"';
const second = '<path d="M8 0h8v16H8z"';
const phosphor = `<g fill="currentColor">${first} opacity=".2"/>${second}/></g>`;
const solarBold = `${first} fill="currentColor" opacity=".5"/>${second} fill="currentColor"/>`;
const solarOpacityGroup = '<g fill="currentColor" opacity=".5" fill-rule="evenodd">';
const solarGroup = `${solarOpacityGroup}${first}/>${first} fill="currentColor"/></g>${second} fill="currentColor"/>`;
const solarOuterGroup = '<g fill="currentColor" fill-rule="evenodd" clip-rule="evenodd"><g opacity=".5">';
const expectedGroup = `${solarOpacityGroup}${first} fill="${inherited}"/>${first} fill="${color}"/></g>${second} fill="currentColor"/>`;
const solarLine = `<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5">${first} stroke-linejoin="round"/>${second} opacity=".5"/></g>`;

it.each([
  ["ph:mark-duotone", phosphor, `<g fill="currentColor">${first} opacity=".2" fill="${inherited}"/>${second}/></g>`],
  ["ph:flat-duotone", `${first} fill="currentColor" opacity=".2"/>${second} fill="currentColor"/>`,
    `${first} opacity=".2" fill="${color}"/>${second} fill="currentColor"/>`],
  ["solar:mark-bold-duotone", solarBold, `${first} opacity=".5" fill="${color}"/>${second} fill="currentColor"/>`],
  ["solar:grouped-bold-duotone", `<g fill="currentColor">${first} opacity=".5"/>${second}/></g>`,
    `<g fill="currentColor">${first} opacity=".5" fill="${inherited}"/>${second}/></g>`],
  ["solar:opacity-group-bold-duotone", solarGroup, expectedGroup],
  ["solar:nested-opacity-group-bold-duotone", `${solarOuterGroup}${first}/></g>${second}/></g>`,
    `${solarOuterGroup}${first} fill="${inherited}"/></g>${second}/></g>`],
  ["solar:mixed-group-bold-duotone", solarGroup.replace(' fill="currentColor"/></g>', ' fill="red"/></g>'),
    solarGroup.replace(' fill="currentColor"/></g>', ' fill="red"/></g>')],
  ["solar:mark-line-duotone", solarLine,
    `<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5">${first} stroke-linejoin="round"/>${second} opacity=".5" stroke="${inherited}"/></g>`],
  ["ph:mark-bold", phosphor, phosphor],
  ["fixture:mark-duotone", phosphor, phosphor],
  ["ph:unsupported-duotone", phosphor.replace('opacity=".2"', 'opacity=".3"'), phosphor.replace('opacity=".2"', 'opacity=".3"')],
  ["solar:explicit-bold-duotone", solarBold.replace('fill="currentColor"', 'fill="red"'), solarBold.replace('fill="currentColor"', 'fill="red"')],
  ["solar:unstyled-line-duotone", solarLine.replace('opacity=".5"', 'style="opacity:.5"'), solarLine.replace('opacity=".5"', 'style="opacity:.5"')],
])("preserves authored paint and adds only the verified secondary hook for %s", (ref, body, expected) => {
  expect(prepareIconBody(body, ref, "Mark", { secondaryColor: true }).body).toBe(expected);
  expect(prepareIconBody(body, ref, "Mark").body).toBe(body);
});

it("uses the same secondary color in plain, inline component and sprite variants", async () => {
  const project = mkdtempSync(join(tmpdir(), "iconfn-duotone-"));
  try {
    fixtureSet(project, "ph", "MIT", { icons: {
      "mark-duotone": { body: phosphor, width: 16, height: 16 },
    } }, "1.2.3");
    fixtureSet(project, "solar", "MIT", { icons: {
      "mark-bold-duotone": { body: solarGroup, width: 24, height: 24 },
    } }, "2.3.4");
    const config = join(project, "iconfn.config.json");
    writeFileSync(config, JSON.stringify({
      icons: [{ name: "Mark", default: "duotone", variants: { duotone: "ph:mark-duotone", bold: "solar:mark-bold-duotone" } }],
      targets: ["svg", "react", "svelte", "sprite"].map((framework) => ({ framework, outDir: framework })),
    }));
    await generate(config);
    for (const file of ["svg/Mark.svg", "react/Mark.tsx", "svelte/Mark.svelte", "sprite/sprite.svg"]) {
      const generated = readFileSync(join(project, file), "utf8").replaceAll(String.fromCharCode(92, 34), '"');
      expect(generated).toContain(`opacity=".2" fill="${inherited}"`);
      expect(generated).toMatch(/viewBox(?:"\s*:\s*"|=")0 0 16 16"/);
      if (file.startsWith("sprite/")) {
        expect(generated).toContain('id="mark--bold" viewBox="0 0 24 24"');
        expect(generated).toContain(expectedGroup);
      }
    }
    const licenses = JSON.parse(readFileSync(join(project, "sprite/iconfn-licenses.json"), "utf8")).icons;
    expect(licenses.map(({ icon, spdx }: { icon: string; spdx: string }) => [icon, spdx])).toEqual([
      ["ph:mark-duotone", "MIT"], ["solar:mark-bold-duotone", "MIT"],
    ]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
