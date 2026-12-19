import { SendFnProviderDependencyError } from 'sendfn/errors';

export function loadProviderSdk<Sdk>(
  packageName: string,
  load: (onError: (error: unknown) => never) => Sdk,
): Sdk {
  return load((error) => {
    if (!(error instanceof Error)) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    const missingModule = code === 'MODULE_NOT_FOUND' &&
      (error.message.startsWith(`Cannot find module '${packageName}'`) ||
        error.message.startsWith(`Cannot find module '${packageName}/`));
    // An installed package whose exports map lacks a modular entry point is also unusable.
    const missingExport = code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' &&
      error.message.replace(/\\/g, '/').includes(`/${packageName}/package.json`);
    if (!missingModule && !missingExport) throw error;
    throw new SendFnProviderDependencyError(packageName, error);
  });
}
