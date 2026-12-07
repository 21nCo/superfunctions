import type { IconFnConfig } from "../config.js";
import type { LicenseManifestEntry } from "../license.js";
import type { ResolvedIcon } from "../resolve.js";
import { emitSvg } from "./svg.js";

export interface GeneratedFile {
  path: string;
  contents: string;
}

export interface PreparedIcon {
  name: string;
  icon: ResolvedIcon;
  license: LicenseManifestEntry;
}

export type Emitter = (icons: readonly PreparedIcon[]) => GeneratedFile[];

type Framework = IconFnConfig["targets"][number]["framework"];
export const emitters: Partial<Record<Framework, Emitter>> = { svg: emitSvg };
