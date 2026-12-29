import type { Handle } from "@sveltejs/kit";
import { workbenchBootScript, workbenchFirstPaintCss } from "@uifn/examples-shared";

// Applies the saved appearance before the first paint, as the Svelte workbench does.
const appearanceHead = `<script>${workbenchBootScript()}</script><style>${workbenchFirstPaintCss()}</style>`;

export const handle: Handle = ({ event, resolve }) => resolve(event, {
  transformPageChunk: ({ html }) => html.replace("%uifn.appearance%", () => appearanceHead),
});
