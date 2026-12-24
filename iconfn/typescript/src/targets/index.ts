import type { RootWidth } from "../component-tokens.js";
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

export interface PreparedArtwork {
  icon: ResolvedIcon;
  instanceParts: readonly string[];
  tokenStroke: boolean;
  /** A component body whose stroke token is enabled through scoped CSS. */
  scopedStroke?: boolean;
  revealedParts?: readonly string[];
  visibleScopedStroke?: boolean;
  rootWidth?: RootWidth;
  timedIds?: boolean;
  license: LicenseManifestEntry;
}

export interface PreparedIcon extends PreparedArtwork {
  name: string;
  family?: {
    default: string;
    variants: Record<string, PreparedArtwork>;
  };
}

export type Emitter = (icons: readonly PreparedIcon[], options: {
  spriteUrl?: string;
  extensionlessImports?: boolean;
}) => GeneratedFile[];

type Framework = IconFnConfig["targets"][number]["framework"];
export const emitters: Partial<Record<Framework, Emitter>> = { react: emitReact, svg: emitSvg, svelte: emitSvelte, sprite: emitSprite };
