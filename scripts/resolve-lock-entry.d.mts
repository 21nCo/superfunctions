export function resolveLockEntry(
  packages: Record<string, { link?: boolean; resolved?: string; targets?: Record<string, string> } | undefined>,
  from: string,
  packageName: string,
): string | undefined;
