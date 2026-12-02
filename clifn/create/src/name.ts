import { builtinModules } from "node:module";
import { CreateError } from "./errors.js";

/** npm's limit on a whole package name, scope included. */
export const MAX_NAME_LENGTH = 214;

/** The longest command name the starter derives; `@clifn/core` allows 64 characters in an app name. */
export const MAX_BIN_LENGTH = 64;

/** The command name for a package name with no letter or digit, such as `@_/_` or `@acme/-`. */
export const FALLBACK_BIN = "cli";

/** Appended to a command name that Windows reserves for a device, such as `con` or `com1`. */
export const DEVICE_NAME_SUFFIX = "-cli";

/**
 * Win32 device names, which core refuses as an app name on Windows (`isWin32AliasedSegment` in `@clifn/core`). A
 * derived command holds only `a-z`, `0-9`, `-` and `_`, so the whole command is the stem and the superscript digits
 * core also checks cannot occur.
 */
const WIN32_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * npm's rules for a new package name (those of `validate-npm-package-name` with `validForNewPackages`), as a closed
 * set. The whole name is lowercase, at most 214 characters and does not start with `.`, `-` or `_`; an unscoped name is
 * not `node_modules`, `favicon.ico` or a Node.js core module. The name after the optional `@scope/` holds only
 * lowercase letters, digits, `-`, `.` and `_` and does not start with `.`; the scope may also hold the other
 * characters `encodeURIComponent` leaves alone (`~`, `!`, `*`, `'`, `(` and `)`), which npm no longer allows in the name.
 */
const SCOPED_PATTERN = /^@([^/]+)\/([^/]+)$/;
const SCOPE_PATTERN = /^[a-z0-9._~!*'()-]+$/;
const PART_PATTERN = /^[a-z0-9._-]+$/;

const RESERVED_NAMES = new Set(["node_modules", "favicon.ico"]);
// npm compares the whole name with Node's list as it stands, `node:` prefixes included.
const CORE_MODULES = new Set(builtinModules);

function invalid(name: string, reason: string): CreateError {
  return new CreateError("CLIFN_CREATE_INVALID_NAME", `Invalid package name ${JSON.stringify(name)}: ${reason}`, {
    details: { name, reason },
  });
}

export interface PackageName {
  /** The package name, exactly as given. */
  name: string;
  /**
   * The command name: {@link commandName} of the part after the scope, or of the scope when that leaves nothing, or
   * `cli` when neither has a letter or digit, with `-cli` appended when that is a Windows device name (`con-cli`).
   */
  bin: string;
}

/**
 * The command name for the unscoped part of a package name: every character other than a lowercase letter, digit,
 * `-` or `_` becomes `-`, leading characters are dropped up to the first letter or digit, and the result is cut to 64
 * characters. That is what core's shell completion (letters, digits, `-`, `_`) and its config and cache directories (a
 * leading letter or digit, at most 64 characters) can use. Returns `""` when no letter or digit remains; the caller
 * then falls back as {@link PackageName.bin} says.
 */
export function commandName(part: string): string {
  return part
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, MAX_BIN_LENGTH);
}

/** Checks `name` against npm's rules for new packages and derives its command name; throws `CLIFN_CREATE_INVALID_NAME`. */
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
  if (/^[._-]/.test(name)) {
    throw invalid(name, "it starts with ., - or _");
  }
  let part = name;
  let scope = "";
  const scoped = SCOPED_PATTERN.exec(name);
  if (scoped !== null) {
    let unscoped: string;
    [, scope, unscoped] = scoped;
    if (!SCOPE_PATTERN.test(scope)) {
      throw invalid(name, "its scope may hold only lowercase letters, digits and - . _ ~ ! * ' ( )");
    }
    part = unscoped;
  } else if (name.startsWith("@")) {
    throw invalid(name, "a scoped name is @scope/name");
  } else {
    if (RESERVED_NAMES.has(name)) {
      throw invalid(name, `${name} is reserved`);
    }
    if (CORE_MODULES.has(name)) {
      throw invalid(name, `${name} is a Node.js core module`);
    }
  }
  if (!PART_PATTERN.test(part)) {
    throw invalid(name, "the name after any @scope/ may hold only lowercase letters, digits, -, . and _");
  }
  if (part.startsWith(".")) {
    throw invalid(name, "the name after the scope starts with .");
  }
  const bin = commandName(part) || commandName(scope) || FALLBACK_BIN;
  // The command also names the config and cache directories, which Windows cannot create under a device name.
  return { name, bin: WIN32_DEVICE_NAME.test(bin) ? `${bin}${DEVICE_NAME_SUFFIX}` : bin };
}
