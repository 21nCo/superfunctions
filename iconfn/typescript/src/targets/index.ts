import type { IconFnConfig } from "../config.js";
import type { LicenseManifestEntry } from "../license.js";
import type { ResolvedIcon } from "../resolve.js";
import { emitReact } from "./react.js";
import { emitSvg } from "./svg.js";
import { emitSvelte } from "./svelte.js";
import { emitSprite } from "./sprite.js";

export interface GeneratedFile {
  path: string;
  contents: string;
}

export interface PreparedIcon {
  name: string;
  icon: ResolvedIcon;
  instanceParts: readonly string[];
  tokenStroke: boolean;
  rootStroke: boolean;
  license: LicenseManifestEntry;
}

export type Emitter = (icons: readonly PreparedIcon[], options: Pick<IconFnConfig, "spriteUrl">) => GeneratedFile[];

type Framework = IconFnConfig["targets"][number]["framework"];
export const emitters: Partial<Record<Framework, Emitter>> = { react: emitReact, svg: emitSvg, svelte: emitSvelte, sprite: emitSprite };
