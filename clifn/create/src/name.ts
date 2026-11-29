import { builtinModules } from "node:module";
import { CreateError } from "./errors.js";

/** npm's limit on a whole package name, scope included. */
export const MAX_NAME_LENGTH = 214;

/**
 * npm's package name rules for a new package, as a closed set: lowercase letters, digits and the URL-safe `-`, `.`,
 * `_` and `~`, with an optional `@scope/`; neither the scope nor the name starts with `.` or `_`. Uppercase, spaces,
 * `!*'()` and every other character are refused, as npm refuses them for new packages.
 */
const PART = "[a-z0-9~-][a-z0-9._~-]*";
const NAME_PATTERN = new RegExp(`^(?:@(${PART})/)?(${PART})$`);

/**
 * The command name the CLI is installed as: the name without its scope. It also names the CLI's config and cache
 * directories and its completion functions, so it must start with a letter or digit, hold only lowercase letters,
 * digits, `-` and `_`, and be at most 64 characters.
 */
const BIN_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const RESERVED_NAMES = new Set(["node_modules", "favicon.ico"]);
const CORE_MODULES = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

function invalid(name: string, reason: string): CreateError {
  return new CreateError("CLIFN_CREATE_INVALID_NAME", `Invalid package name ${JSON.stringify(name)}: ${reason}`, {
    details: { name, reason },
  });
}

export interface PackageName {
  name: string;
  /** The unscoped part, used as the command name. */
  bin: string;
}

/** Checks `name` against npm's rules and returns it with its command name; throws `CLIFN_CREATE_INVALID_NAME`. */
export function parsePackageName(name: string): PackageName {
  if (name.length === 0) {
    throw invalid(name, "it is empty");
  }
  if (name.length > MAX_NAME_LENGTH) {
    throw invalid(name, `it is longer than ${MAX_NAME_LENGTH} characters`);
  }
  if (name !== name.toLowerCase()) {
    throw invalid(name, "it has uppercase letters");
  }
  if (name.startsWith(".") || name.startsWith("_")) {
    throw invalid(name, "it starts with . or _");
  }
  const match = NAME_PATTERN.exec(name);
  if (match === null) {
    if (name.startsWith("@")) {
      const slash = name.indexOf("/");
      if (slash <= 1 || slash === name.length - 1) {
        throw invalid(name, "a scoped name is @scope/name");
      }
      if (/^[._]/.test(name.slice(1)) || /^[._]/.test(name.slice(slash + 1))) {
        throw invalid(name, "its scope or name starts with . or _");
      }
    }
    throw invalid(name, "it may hold only lowercase letters, digits, -, ., _ and ~ (and @scope/)");
  }
  const bin = match[2];
  if (RESERVED_NAMES.has(bin)) {
    throw invalid(name, `${bin} is reserved`);
  }
  if (match[1] === undefined && CORE_MODULES.has(bin)) {
    throw invalid(name, `${bin} is a Node.js core module`);
  }
  if (!BIN_PATTERN.test(bin)) {
    throw invalid(
      name,
      `its command name ${JSON.stringify(bin)} must start with a letter or digit and hold at most 64 lowercase letters, digits, - and _`,
    );
  }
  return { name, bin };
}
