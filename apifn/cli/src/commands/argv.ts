/** The token rules `apifn check` and `apifn mcp` share when they read the raw argv themselves. */

export const SHORT_FLAGS = new Set(["-h", "-v"]);

/** cac accepts `--baseSpec` for `--base-spec`; compare names in kebab case. */
export function kebab(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/**
 * True when `next`, the token after a value option, is that option's separate value: anything but
 * a `--` option or a short flag, so `--spec -odd.yml` names a path like `--spec=-odd.yml` does,
 * while `--spec --help` is a missing value.
 */
export function isSeparateValue(next: string | undefined): next is string {
  return next !== undefined && !next.startsWith("--") && !SHORT_FLAGS.has(next);
}

/**
 * `argv` with each separate value attached to its option (`--spec -odd.yml` -> `--spec=-odd.yml`)
 * for the options `takesValue` accepts; `spell` rewrites any other plain `--name` token.
 */
export function attachSeparateValues(
  argv: string[],
  takesValue: (name: string) => boolean,
  spell: (token: string, name: string) => string = (token) => token
): string[] {
  const attached: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const plain = token.startsWith("--") && !token.includes("=");
    const name = kebab(token.slice(2));
    if (plain && takesValue(name) && isSeparateValue(argv[i + 1])) {
      attached.push(`${token}=${argv[i + 1]}`);
      i += 1;
    } else {
      attached.push(plain ? spell(token, name) : token);
    }
  }
  return attached;
}
