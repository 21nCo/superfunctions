import { SendFnProviderDependencyError } from 'sendfn/errors';

export function loadProviderSdk<Sdk>(
  packageName: string,
  load: (onError: (error: unknown) => never) => Sdk,
): Sdk {
  return load((error) => {
    const missingPeer = error instanceof Error &&
      (error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND' &&
      (error.message.startsWith(`Cannot find module '${packageName}'`) ||
        error.message.startsWith(`Cannot find module '${packageName}/`));
    if (!missingPeer) throw error;
    throw new SendFnProviderDependencyError(packageName, error);
  });
}
