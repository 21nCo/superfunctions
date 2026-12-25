import type { DesignTokenThemeInput } from '@uifn/tokens';

type JsonScalar = null | boolean | number | string;
type JsonObject = { [key: string]: JsonValue };
export type JsonValue = JsonScalar | JsonValue[] | JsonObject;
export type ThemeTokenReference = { $token: string };
export type DesignProp = JsonScalar | JsonValue[] | (JsonObject & { $token?: never }) | ThemeTokenReference;

export interface DesignComponent {
  kind: 'component';
  primitive: string;
  props?: Record<string, DesignProp>;
  slots?: Record<string, DesignNode[]>;
}

export interface DesignText {
  kind: 'text';
  text: string;
}

export interface DesignAlternative {
  name: string;
  nodes: DesignNode[];
}

export interface DesignAlternativeGroup {
  kind: 'alternatives';
  slot: string;
  default: string;
  alternatives: DesignAlternative[];
}

export type DesignNode = DesignComponent | DesignText | DesignAlternativeGroup;

export interface DesignV1 {
  formatVersion: 1;
  catalogVersion: string;
  theme: DesignTokenThemeInput;
  nodes: DesignNode[];
}

/** The subset of the caller's canonical catalog that the format uses. */
export interface DesignCatalog {
  catalogVersion: string;
  primitives: readonly { id: string }[];
}

export interface DesignDiagnostic {
  /** JSON Pointer into the document. The empty pointer names the document root. */
  path: string;
  reason: string;
}

export type DesignFailure = { ok: false; diagnostics: DesignDiagnostic[] };
export type DesignResult<T> = { ok: true; design: T } | DesignFailure;
