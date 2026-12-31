export function resolveLockEntry(
  packages: Record<string, { link?: boolean; resolved?: string } | undefined>,
  from: string,
  packageName: string,
): string | undefined;
