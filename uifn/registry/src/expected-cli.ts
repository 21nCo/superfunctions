export interface CliPackage { name: string; version: string }

/**
 * The bare `uifn` package's bin sets BARE_EXPECTED_CLI to `@uifn/registry@<version>`
 * before handing off to this CLI. When it names this package at a different version,
 * report the mismatch instead of running a CLI the front door did not pin.
 */
export function expectedCliMismatch(pkg: CliPackage, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const expected = env.BARE_EXPECTED_CLI;
  if (!expected?.startsWith(`${pkg.name}@`)) return undefined;
  if (expected === `${pkg.name}@${pkg.version}`) { delete env.BARE_EXPECTED_CLI; return undefined; }
  return `expected ${pkg.name} ${expected.slice(pkg.name.length + 1)}, found ${pkg.version}; run npx ${expected}`;
}

export function isVersionRequest(argv: string[]): boolean {
  return argv[0] === '--version' || argv[0] === '-v' || argv[0] === 'version';
}
