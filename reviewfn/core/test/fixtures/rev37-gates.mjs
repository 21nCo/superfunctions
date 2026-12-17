import { readFileSync } from "node:fs";

/** @typedef {import("../../src/panel/types.js").PanelGate} PanelGate */
/** @type {{ trusted: [PanelGate, PanelGate], added: PanelGate }} */
const fixture = JSON.parse(readFileSync(new URL("./rev37-gates.json", import.meta.url), "utf8"));

export const { trusted, added } = fixture;
