/** The `superfunctions` field of a package.json. Keys this package does not know are kept. */
export interface SuperfunctionsField {
  initFunction?: string;
  schemaVersion?: number;
  libraryNames?: string[];
  namespace?: string;
  fn?: unknown;
  lint?: unknown;
  [key: string]: unknown;
}

/** Read the whole field as written, or undefined when it is missing or not an object. */
export function readSuperfunctionsField(pkgJson: unknown): SuperfunctionsField | undefined {
  const field = (pkgJson as { superfunctions?: unknown } | null | undefined)?.superfunctions;
  return typeof field === 'object' && field !== null && !Array.isArray(field)
    ? field as SuperfunctionsField
    : undefined;
}
