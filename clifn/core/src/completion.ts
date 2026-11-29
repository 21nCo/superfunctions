/**
 * Shell completion scripts (CLI-15): bash (CLI-15), fish (CLI-41) and zsh (CLI-42) from a spec written by hand or read from
 * a commander or cac program (CLI-40).
 *
 * A `CompletionSpec` describes a program's subcommands and flags. `fromCommander` and `fromCac` read one from the
 * parser's own objects (D6: ask the tool) without importing either library, and `renderCompletion` turns it into a
 * script for one shell. Nothing here writes files (D11): the caller prints the script and the lines from
 * `completionInstructions`.
 */

export type CompletionShell = "bash" | "zsh" | "fish";

export interface CompletionOption {
  /** The long flag with its dashes, such as `--format`. */
  long?: string;
  /** The short flag with its dash, such as `-f`. */
  short?: string;
  description?: string;
  /** Whether the flag reads a value (`--format json`, `--format=json`). */
  takesValue: boolean;
  /** The values offered after the flag. */
  choices?: readonly string[];
  /**
   * The value may be left out (commander `[value]`, cac `[value]`): a following word that starts with `-` is
   * another flag, not the value. Defaults to `false`.
   */
  valueOptional?: boolean;
  /** Whether subcommands accept the flag too. Defaults to `true`; `false` offers it only at its own level. */
  inherited?: boolean;
}

export interface CompletionCommand {
  name: string;
  description?: string;
  aliases?: readonly string[];
  options: readonly CompletionOption[];
  /** Nested subcommands; up to three levels of commands are completed. */
  commands?: readonly CompletionCommand[];
}

export interface CompletionSpec {
  /** The program name the shell completes, such as `my-cli`. */
  name: string;
  commands: readonly CompletionCommand[];
  /** Flags of the program itself, offered at every level. */
  options: readonly CompletionOption[];
}

export type CompletionSkipKind = "command" | "alias" | "option" | "choice";
export type CompletionSkipReason = "invalid-name" | "duplicate" | "too-deep";

/**
 * A name left out of the script. A command left out takes its aliases, flags and subcommands with it, and each of
 * those names is reported too, with the command's reason (or `invalid-name` for a name outside the grammar, and
 * `duplicate` for a flag spelling repeated at its level), at each place a reused command object appears; inside a
 * command left out, one already on the path above it (kept levels included) is cut where it repeats. A command whose
 * own name is outside the grammar stays in the script under its first usable alias, and one with no usable alias is
 * left out the same way. A spec nested more than 32 commands deep once repeats are cut, or that would list
 * more than 100,000 entries, throws `CLIFN_COMPLETION_INVALID_SPEC`: these bounds keep listing a reused command object
 * at each place finite in time and memory.
 */
export interface CompletionSkip {
  kind: CompletionSkipKind;
  name: string;
  /** The command path it belongs to (the program itself is `[]`). */
  path: string[];
  reason: CompletionSkipReason;
}

export interface CompletionResult {
  script: string;
  skipped: CompletionSkip[];
}

export interface CompletionInstructionsOptions {
  /** The command that prints the script; defaults to `<name> completion <shell>`. */
  command?: string;
}

export type CompletionErrorCode =
  | "CLIFN_COMPLETION_UNSUPPORTED_PARSER"
  | "CLIFN_COMPLETION_INVALID_SPEC"
  | "CLIFN_COMPLETION_UNSUPPORTED_SHELL";

export class CompletionError extends Error {
  readonly code: CompletionErrorCode;

  constructor(code: CompletionErrorCode, message: string) {
    super(message);
    this.name = "CompletionError";
    this.code = code;
  }
}

/** Closed name grammar for commands, aliases, flags (without their dashes) and choices. */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]*$/;
const LONG_FLAG_PATTERN = /^--[A-Za-z0-9][A-Za-z0-9:_-]*$/;
const SHORT_FLAG_PATTERN = /^-[A-Za-z0-9][A-Za-z0-9:_-]*$/;
/** Commands below this many levels are left out. */
const MAX_DEPTH = 3;
/**
 * A spec with commands nested deeper than this, counting from the program once repeats are cut, is invalid.
 * With `MAX_SKIPPED` it bounds the time, stack and memory of reporting commands left out, which lists a reused command
 * object at each place it appears, so a small object graph could otherwise name exponentially many places.
 */
const MAX_SPEC_DEPTH = 32;
/** A spec that would list more names than this in `skipped` is invalid. */
const MAX_SKIPPED = 100_000;
const MAX_DESCRIPTION_LENGTH = 80;
const SHELLS: readonly CompletionShell[] = ["bash", "zsh", "fish"];

function isShell(value: unknown): value is CompletionShell {
  return typeof value === "string" && (SHELLS as readonly string[]).includes(value);
}

function assertShell(shell: unknown): asserts shell is CompletionShell {
  if (!isShell(shell)) {
    const shown = typeof shell === "string" ? JSON.stringify(shell) : `a value of type ${typeof shell}`;
    throw new CompletionError("CLIFN_COMPLETION_UNSUPPORTED_SHELL", `Unsupported shell ${shown}: expected bash, zsh or fish`);
  }
}

function assertProgramName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    const shown = typeof name === "string" ? JSON.stringify(name) : `a value of type ${typeof name}`;
    throw new CompletionError("CLIFN_COMPLETION_INVALID_SPEC", `Invalid program name ${shown}: expected ${NAME_PATTERN.source}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Parser adapters: structural reads of commander 11 to 15 and cac 6 objects.

/** The largest length a JavaScript array can have; a proxy claiming more is not an array the adapters read. */
const MAX_ARRAY_LENGTH = 2 ** 32 - 1;

function unsupported(parser: string, where: string, expected: string): CompletionError {
  return new CompletionError("CLIFN_COMPLETION_UNSUPPORTED_PARSER", `Unsupported ${parser} object: ${where} is not ${expected}`);
}

interface ParserReader {
  /** A property of an object, or `CLIFN_COMPLETION_UNSUPPORTED_PARSER` when it is not an object or the read throws. */
  read(target: unknown, key: string, where: string): unknown;
  /** The result of calling a method without arguments, failing like `read`. */
  call(target: unknown, key: string, where: string): unknown;
  array(value: unknown, where: string): readonly unknown[];
  string(value: unknown, where: string): string;
  optionalString(value: unknown, where: string): string | undefined;
  boolean(value: unknown, where: string): boolean;
  strings(value: unknown, where: string): string[];
}

function parserReader(parser: string): ParserReader {
  const reader: ParserReader = {
    read(target, key, where) {
      if ((typeof target !== "object" && typeof target !== "function") || target === null) {
        throw unsupported(parser, where, "an object");
      }
      try {
        return (target as Record<string, unknown>)[key];
      } catch {
        throw unsupported(parser, `${where}.${key}`, "readable");
      }
    },
    call(target, key, where) {
      const method = reader.read(target, key, where);
      if (typeof method !== "function") {
        throw unsupported(parser, `${where}.${key}`, "a function");
      }
      try {
        // `Reflect.apply` rather than `method.call`, which the parser's function object could replace with its own.
        return Reflect.apply(method as () => unknown, target, []);
      } catch {
        throw unsupported(parser, `${where}.${key}()`, "callable without arguments");
      }
    },
    array(value, where) {
      // Read by index rather than through `Symbol.iterator`, which an object can override to skip or invent entries.
      // Every step that can run parser code sits in its own `try`, and whatever that code throws is replaced, never
      // rethrown or inspected; the errors this reader raises are thrown outside those blocks.
      let isArray: boolean;
      try {
        // `Array.isArray` throws for a revoked proxy.
        isArray = Array.isArray(value);
      } catch {
        throw unsupported(parser, where, "readable");
      }
      if (!isArray) {
        throw unsupported(parser, where, "an array");
      }
      const length = reader.read(value, "length", where);
      if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > MAX_ARRAY_LENGTH) {
        throw unsupported(parser, `${where}.length`, "an array length");
      }
      const items: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        let present: boolean;
        try {
          present = Reflect.getOwnPropertyDescriptor(value as object, index) !== undefined;
        } catch {
          throw unsupported(parser, `${where}[${index}]`, "readable");
        }
        if (!present) {
          throw unsupported(parser, `${where}[${index}]`, "present (the array is sparse)");
        }
        items.push(reader.read(value, String(index), where));
      }
      return items;
    },
    string(value, where) {
      if (typeof value !== "string") {
        throw unsupported(parser, where, "a string");
      }
      return value;
    },
    optionalString(value, where) {
      return value === undefined ? undefined : reader.string(value, where);
    },
    boolean(value, where) {
      if (typeof value !== "boolean") {
        throw unsupported(parser, where, "a boolean");
      }
      return value;
    },
    strings(value, where) {
      return reader.array(value, where).map((item, index) => reader.string(item, `${where}[${index}]`));
    },
  };
  return reader;
}

/** One entry per spelling: the first long and short share one, and each further spelling gets its own. */
function spellingEntries(longs: string[], shorts: string[], base: Omit<CompletionOption, "long" | "short">): CompletionOption[] {
  const entries: CompletionOption[] = [];
  for (let i = 0; i < Math.max(longs.length, shorts.length); i += 1) {
    entries.push({
      ...(longs[i] === undefined ? {} : { long: longs[i] }),
      ...(shorts[i] === undefined ? {} : { short: shorts[i] }),
      ...base,
    });
  }
  return entries;
}

/**
 * Sorts a commander option's `long` and `short` fields by their dashes rather than by the field that holds them:
 * commander 11 and 12 store `--verbose, -v` as long `-v` and short `--verbose` (and a lone `-port` as long), and
 * commander 13 to 15 store the dual long `--ws, --workspace` as short `--ws` and long `--workspace`. A `--name`
 * spelling is a long and any other spelling that starts with one dash (`-c`, `-port`) a short, the field named for it
 * first. A spelling without a leading dash stays in its field, so the renderer reports it.
 */
function commanderSpellings(long: string | undefined, short: string | undefined): { longs: string[]; shorts: string[] } {
  const isLong = (flag: string | undefined): flag is string => flag?.startsWith("--") === true;
  const isShort = (flag: string | undefined): flag is string => flag !== undefined && /^-(?!-)/.test(flag);
  const other = (flag: string | undefined): flag is string => flag !== undefined && !flag.startsWith("-");
  return {
    longs: [...[long, short].filter(isLong), ...[long].filter(other)],
    shorts: [...[short, long].filter(isShort), ...[short].filter(other)],
  };
}

/**
 * Whether commander lets an ancestor that declares `spellings` parse `flag`. Under commander's default parsing each
 * command reads its own options anywhere in the words that follow it, before its subcommand sees them: the exact
 * spelling, or for a single-dash word longer than two characters (`-port`) the one-letter short it starts with (`-p`).
 */
function commanderParsedAbove(flag: string, spellings: ReadonlySet<string>): boolean {
  return spellings.has(flag) || (/^-[^-]./.test(flag) && spellings.has(flag.slice(0, 2)));
}

/** One commander option as read: its spellings sorted by their dashes, and the entry fields they share. */
interface CommanderOption {
  longs: string[];
  shorts: string[];
  hidden: boolean;
  base: Omit<CompletionOption, "long" | "short">;
}

/** The parser objects a commander program may list, at most; reading more throws `CLIFN_COMPLETION_INVALID_SPEC`. */
const MAX_PARSER_COMMANDS = 100_000;

/**
 * Reads a commander 11 to 15 program: `commands`, `options[].long/short/description/required/optional/argChoices/hidden`,
 * `name()`, `aliases()`, `description()` and `_hidden`. Hidden commands and hidden flags are left out, and an optional
 * `[value]` sets `valueOptional`. Each flag spelling is a long or a short by its dashes, whichever field holds it, and
 * a second long or short spelling gets its own entry with the same value, choices and description.
 *
 * The spec follows commander's default parsing, where a command parses its own flags in every word after it, so the
 * outermost command that declares a spelling (in a hidden flag too) parses it at every level below: a subcommand's
 * entry for that spelling is left out, and the ancestor's inherited entry applies there (none when the ancestor's flag
 * is hidden). A single-dash spelling longer than two characters, such as `-port`, is left out below an ancestor that
 * declares the one-letter `-p` it starts with, which commander tries first. `enablePositionalOptions()` and
 * `passThroughOptions()`, under which a subcommand parses its own flags, are not read. Two more parts of commander's
 * parsing are outside the fields read: a default command (`isDefault`), whose flags commander also accepts at the
 * program level, offers its flags under its own name only; and a variadic `<value...>` is described as taking one
 * value, so the words after its first value are completed as commands and flags, although commander reads them as
 * further values.
 *
 * A command object that appears more than once (a cycle included) becomes one spec command for each set of spellings
 * its ancestors declare, which `renderCompletion` bounds like any spec; a program nested more than 32 commands deep or
 * listing more than 100,000 commands that way throws `CLIFN_COMPLETION_INVALID_SPEC` as `renderCompletion` would. An
 * object of any other shape throws `CLIFN_COMPLETION_UNSUPPORTED_PARSER`.
 */
export function fromCommander(program: unknown): CompletionSpec {
  const reader = parserReader("commander");
  const { read, call } = reader;

  const readOptions = (command: unknown, where: string): CommanderOption[] =>
    reader.array(read(command, "options", where), `${where}.options`).map((option, index) => {
      const at = `${where}.options[${index}]`;
      const long = reader.optionalString(read(option, "long", at), `${at}.long`);
      const short = reader.optionalString(read(option, "short", at), `${at}.short`);
      const description = reader.string(read(option, "description", at), `${at}.description`);
      const required = reader.boolean(read(option, "required", at), `${at}.required`);
      const optional = reader.boolean(read(option, "optional", at), `${at}.optional`);
      const hidden = reader.boolean(read(option, "hidden", at), `${at}.hidden`);
      const argChoices = read(option, "argChoices", at);
      const choices = argChoices === undefined ? undefined : reader.strings(argChoices, `${at}.argChoices`);
      const { longs, shorts } = commanderSpellings(long, short);
      if (longs.length === 0 && shorts.length === 0) {
        throw unsupported("commander", at, "an option with a long or short flag");
      }
      return {
        longs,
        shorts,
        hidden,
        base: {
          ...(description === "" ? {} : { description }),
          takesValue: required || optional,
          ...(choices === undefined ? {} : { choices }),
          ...(optional && !required ? { valueOptional: true } : {}),
        },
      };
    });

  /** The entries a command offers: hidden flags and the spellings an ancestor parses are left out. */
  const entries = (options: CommanderOption[], above: ReadonlySet<string>): CompletionOption[] => {
    const kept = (flag: string): boolean => !commanderParsedAbove(flag, above);
    return options.flatMap((option) => (option.hidden ? [] : spellingEntries(option.longs.filter(kept), option.shorts.filter(kept), option.base)));
  };
  /** `above` with every spelling `options` declare, hidden flags included. */
  const withSpellings = (above: ReadonlySet<string>, options: CommanderOption[]): ReadonlySet<string> =>
    new Set([...above, ...options.flatMap((option) => [...option.longs, ...option.shorts])]);

  type Entry = { -readonly [K in keyof CompletionCommand]: CompletionCommand[K] };
  /**
   * The spec command read for each commander command object under each set of ancestor spellings (`null` for a hidden
   * one), since what it offers depends on what its ancestors parse.
   */
  const seen = new Map<unknown, Map<string, Entry | null>>();
  let listed = 0;
  const readCommands = (parent: unknown, where: string, depth: number, above: ReadonlySet<string>): CompletionCommand[] => {
    // A JSON array keeps a spelling that holds a newline or comma apart from a set of several spellings.
    const aboveKey = JSON.stringify([...above].sort(compareCodeUnits));
    return reader.array(read(parent, "commands", where), `${where}.commands`).flatMap((command, index) => {
      const known = seen.get(command)?.get(aboveKey);
      if (known !== undefined) {
        return known === null ? [] : [known];
      }
      const at = `${where}.commands[${index}]`;
      if (depth > MAX_SPEC_DEPTH) {
        // renderCompletion rejects such a spec too; stopping here keeps the read's stack bounded.
        throw invalidSpec(at, `nested at most ${MAX_SPEC_DEPTH} commands deep`);
      }
      listed += 1;
      if (listed > MAX_PARSER_COMMANDS) {
        throw invalidSpec(at, `one of at most ${MAX_PARSER_COMMANDS} commands`);
      }
      const hidden = reader.boolean(read(command, "_hidden", at), `${at}._hidden`);
      const name = reader.string(call(command, "name", at), `${at}.name()`);
      const aliases = reader.strings(call(command, "aliases", at), `${at}.aliases()`);
      const description = reader.string(call(command, "description", at), `${at}.description()`);
      const options = readOptions(command, at);
      const below = withSpellings(above, options);
      const byAbove = seen.get(command) ?? new Map<string, Entry | null>();
      seen.set(command, byAbove);
      if (hidden) {
        // Its subcommands are read so a malformed subtree throws, then the whole subtree is left out.
        byAbove.set(aboveKey, null);
        readCommands(command, at, depth + 1, below);
        return [];
      }
      const entry: Entry = {
        name,
        ...(description === "" ? {} : { description }),
        ...(aliases.length === 0 ? {} : { aliases }),
        options: entries(options, above),
      };
      // Recorded before its subcommands are read, so a command reached again through them is this same entry.
      byAbove.set(aboveKey, entry);
      const children = readCommands(command, at, depth + 1, below);
      if (children.length > 0) {
        entry.commands = children;
      }
      return [entry];
    });
  };

  const name = reader.string(call(program, "name", "program"), "program.name()");
  const options = readOptions(program, "program");
  const commands = readCommands(program, "program", 1, withSpellings(new Set(), options));
  return { name, commands, options: entries(options, new Set()) };
}

/** One cac option declaration, read from its `rawName` the way cac 6's `Option` constructor reads it. */
interface CacDeclaration {
  rawName: string;
  /** The flags as declared; a name written without dashes gets the dashes cac matches it with. */
  flags: string[];
  /** cac's option names: dashes and a `no-` prefix stripped, camelcased, shortest first. */
  names: string[];
  negated: boolean;
  /** `true` for a `<value>` anywhere in the name, `false` for a `[value]`, `undefined` for a boolean flag. */
  required: boolean | undefined;
  description: string;
}

/** cac's `camelcaseOptionName`: `out-path` becomes `outPath`, and only the part before the first `.` changes. */
function cacCamelcase(name: string): string {
  return name
    .split(".")
    .map((part, index) => (index === 0 ? part.replace(/([a-z])-([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase()) : part))
    .join(".");
}

/** Orders strings by their UTF-16 code units, as `Array.prototype.sort` does without a comparator. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/** Whether `char` ends a line for a regular expression's `.`, which matches any other character. */
function isLineTerminator(char: string): boolean {
  return char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029";
}

/**
 * cac's `removeBrackets` (`name.replace(/[<[].+/, "")`): the first `<` or `[` followed by a character on its line is
 * cut out together with the rest of that line, and the following lines stay.
 */
function cacRemoveBrackets(name: string): string {
  for (let start = 0; start < name.length - 1; start += 1) {
    if ((name[start] === "<" || name[start] === "[") && !isLineTerminator(name[start + 1])) {
      let end = start + 2;
      while (end < name.length && !isLineTerminator(name[end])) {
        end += 1;
      }
      return name.slice(0, start) + name.slice(end);
    }
  }
  return name;
}

/** The dashes cac matches a declared flag name with: as written, or `-x` for one letter and `--name` otherwise. */
function cacFlag(part: string): string {
  if (part.startsWith("-")) {
    return part;
  }
  return part.length === 1 ? `-${part}` : `--${part}`;
}

/** cac's `Option.required`: `true` for a `<` anywhere in the name, `false` for a `[`, `undefined` for a boolean. */
function cacRequired(raw: string): boolean | undefined {
  if (raw.includes("<")) {
    return true;
  }
  return raw.includes("[") ? false : undefined;
}

function cacDeclaration(rawName: string, description: string): CacDeclaration {
  const raw = rawName.replaceAll(".*", "");
  const parts = cacRemoveBrackets(raw)
    .trim()
    .split(",")
    .map((part) => part.trim());
  let negated = false;
  const names = parts
    .map((part) => {
      let name = part.replace(/^-{1,2}/, "");
      if (name.startsWith("no-")) {
        negated = true;
        name = name.slice(3);
      }
      return cacCamelcase(name);
    })
    // cac's own comparator, so names of equal length keep cac's order in this engine.
    .sort((a, b) => (a.length > b.length ? 1 : -1));
  const flags = parts.filter((part) => part !== "").map(cacFlag);
  return { rawName, flags, names, negated, required: cacRequired(raw), description };
}

type CacValue = "none" | "optional" | "required";

/**
 * How cac 6 parses each flag spelling in one parse context (the global declarations followed by one command's): mri
 * keeps the next word as the value unless the flag's name is in its boolean list, which cac builds from the first name
 * of each boolean declaration and mri widens through its alias map; after the parse, `Command.checkOptionValue`
 * rejects a flag left without a value when a declaration of an option it sets requires one.
 */
function cacValues(context: readonly CacDeclaration[]): (flag: string) => CacValue {
  // mri's alias map: cac links the names of each declaration, and mri then links every name back to the others.
  const alias: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const declaration of context) {
    if (declaration.names.length > 1) {
      alias[declaration.names[0]] = declaration.names.slice(1);
    }
  }
  for (const key of Object.keys(alias)) {
    const names = alias[key];
    names.forEach((name, index) => {
      const linked = names.concat(key);
      linked.splice(index, 1);
      alias[name] = linked;
    });
  }
  // cac's `getMriOptions`, then mri's widening of the boolean list through the alias map.
  const booleans: string[] = [];
  context.forEach((declaration, index) => {
    if (declaration.required !== undefined) {
      return;
    }
    const shadowed =
      declaration.negated &&
      context.some(
        (other, at) => at !== index && other.required !== undefined && other.names.some((name) => declaration.names.includes(name)),
      );
    if (!shadowed) {
      booleans.push(declaration.names[0]);
    }
  });
  for (let index = booleans.length - 1; index >= 0; index -= 1) {
    booleans.push(...[...(alias[booleans[index]] ?? [])].reverse());
  }
  return (flag) => {
    const dashes = /^-*/.exec(flag)?.[0].length ?? 0;
    if (flag.startsWith("no-", dashes)) {
      // mri sets the option to `false` and never reads a value.
      return "none";
    }
    const name = flag.replace(/^-{1,2}/, "");
    // A bare flag sets its name and the names mri links to it, camelcased by cac.
    const set = new Set([name, ...(alias[name] ?? [])].map(cacCamelcase));
    const requires = (declaration: CacDeclaration): boolean =>
      declaration.required === true && set.has(declaration.names.at(-1)?.split(".")[0] ?? "");
    if (context.some(requires)) {
      return "required";
    }
    return booleans.includes(name) ? "none" : "optional";
  };
}

/**
 * The completion entries for one declaration in one parse context: spellings that cac parses alike share entries,
 * the first long and short together and each further spelling on its own.
 */
function cacEntries(
  declaration: CacDeclaration,
  valueOf: (flag: string) => CacValue,
  offered: (flag: string) => boolean,
): CompletionOption[] {
  const about = declaration.description === "" ? {} : { description: declaration.description };
  if (declaration.flags.length === 0) {
    // Nothing usable in the name: keep it as written so the renderer reports it.
    if (!offered(declaration.rawName)) {
      return [];
    }
    const takesValue = declaration.required !== undefined;
    return [{ long: declaration.rawName, ...about, takesValue, ...(declaration.required === false ? { valueOptional: true } : {}) }];
  }
  const groups = new Map<CacValue, string[]>();
  for (const flag of declaration.flags.filter(offered)) {
    const value = valueOf(flag);
    groups.set(value, [...(groups.get(value) ?? []), flag]);
  }
  return [...groups].flatMap(([value, flags]) =>
    spellingEntries(
      flags.filter((flag) => flag.startsWith("--")),
      flags.filter((flag) => !flag.startsWith("--")),
      { ...about, takesValue: value !== "none", ...(value === "optional" ? { valueOptional: true } : {}) },
    ),
  );
}

/**
 * Reads a cac 6 program: `name`, `commands[].name/aliasNames/description/options`, `options[].rawName/description` and
 * `globalCommand`, describing each flag spelling as cac 6.7.14 parses it in each place:
 *
 * - Commands: cac runs the last declared command whose name or alias matches the word, so a name or alias several
 *   commands declare belongs to the last of them (a command left with no name becomes its first remaining alias, and
 *   one with none is left out). Each alias of a default command (a command whose name is empty) is a command with that
 *   command's flags.
 * - Program level: a bare invocation runs the last default command, so its flags are offered there with
 *   `inherited: false`, since the named commands do not accept them.
 * - Values: each place parses the global declarations together with the command's own (the last default command's at
 *   the program level), and a spelling takes a value when cac keeps the next word as its value; the value is optional
 *   unless cac then rejects the spelling without one. A global flag that parses differently in some command is offered
 *   at the program level with `inherited: false` and given to each command as it parses there.
 *
 * Where cac's behaviour is not one a completion can follow, the spec takes the nearest one: a flag that cac rejects in
 * every use (a value one declaration requires, a boolean in another) takes a value; a hyphenated boolean such as
 * `--dry-run`, which cac 6.7.14 gives the next word as its value, takes an optional value; a single-dash name longer
 * than one letter, which cac splits into one-letter flags, is described by its declaration; flags typed before the
 * command word are described as the program level parses them; without a default command, where cac runs and checks
 * nothing, program-level flags are described as the global declarations parse; and a command without an action, where
 * cac checks nothing either, is described as if it had one. An option's `config` (`default`, `type`) is not read. An
 * object of any other shape throws `CLIFN_COMPLETION_UNSUPPORTED_PARSER`.
 */
export function fromCac(cli: unknown): CompletionSpec {
  const reader = parserReader("cac");
  const { read } = reader;

  const readOptions = (command: unknown, where: string): CacDeclaration[] =>
    reader.array(read(command, "options", where), `${where}.options`).map((option, index) => {
      const at = `${where}.options[${index}]`;
      const rawName = reader.string(read(option, "rawName", at), `${at}.rawName`);
      // cac keeps an omitted option description as `undefined`.
      const description = reader.optionalString(read(option, "description", at), `${at}.description`) ?? "";
      return cacDeclaration(rawName, description);
    });

  const name = reader.string(read(cli, "name", "cli"), "cli.name");
  const globals = readOptions(read(cli, "globalCommand", "cli"), "cli.globalCommand");
  const declared: { name: string; description: string; aliases: string[]; options: CacDeclaration[] }[] = [];
  reader.array(read(cli, "commands", "cli"), "cli.commands").forEach((command, index) => {
    const at = `cli.commands[${index}]`;
    const commandName = reader.string(read(command, "name", at), `${at}.name`);
    const aliases = reader.strings(read(command, "aliasNames", at), `${at}.aliasNames`);
    const description = reader.string(read(command, "description", at), `${at}.description`);
    declared.push({ name: commandName, description, aliases, options: readOptions(command, at) });
  });

  // cac's command-match and default-command loops have no `break`: the last match runs.
  const owner = new Map<string, number>();
  let rootDefault: CacDeclaration[] = [];
  declared.forEach((command, index) => {
    for (const word of [command.name, ...command.aliases]) {
      owner.set(word, index);
    }
    if (command.name === "") {
      rootDefault = command.options;
    }
  });
  const places = declared.flatMap((command, index) => {
    const words = command.aliases.filter((alias) => owner.get(alias) === index);
    const values = cacValues([...globals, ...command.options]);
    const own = new Set(command.options.flatMap((option) => option.flags));
    const place = (word: string, aliases: string[]) => ({ word, aliases, command, values, own });
    if (command.name === "") {
      return words.map((alias) => place(alias, []));
    }
    const named = owner.get(command.name) === index ? [command.name, ...words] : words;
    return named.length === 0 ? [] : [place(named[0], named.slice(1))];
  });
  const rootValues = cacValues([...globals, ...rootDefault]);

  // A global flag stays inherited only when it parses the same way at the program level and in every command that
  // does not declare the spelling itself.
  const relocated = globals.filter((global) =>
    global.flags.some((flag) => places.some((place) => !place.own.has(flag) && place.values(flag) !== rootValues(flag))),
  );
  const everywhere = (): boolean => true;
  const globalFlags = new Set(globals.flatMap((global) => (global.flags.length === 0 ? [global.rawName] : global.flags)));
  const options = [
    ...globals.flatMap((global) =>
      cacEntries(global, rootValues, everywhere).map((entry) => (relocated.includes(global) ? { ...entry, inherited: false } : entry)),
    ),
    ...rootDefault.flatMap((option) => cacEntries(option, rootValues, (flag) => !globalFlags.has(flag)).map((entry) => ({ ...entry, inherited: false }))),
  ];
  const commands: CompletionCommand[] = places.map(({ word, aliases, command, values, own }) => ({
    name: word,
    ...(command.description === "" ? {} : { description: command.description }),
    ...(aliases.length === 0 ? {} : { aliases }),
    options: [
      ...command.options.flatMap((option) => cacEntries(option, values, everywhere)),
      ...relocated.flatMap((global) => cacEntries(global, values, (flag) => !own.has(flag))),
    ],
  }));
  return { name, commands, options };
}

// ---------------------------------------------------------------------------------------------------------------
// Normalisation.

interface Flag {
  long?: string;
  short?: string;
  description: string;
  /** `none`: a switch; `value`: always reads the next word; `optional`: reads it unless it starts with `-`. */
  value: "none" | "value" | "optional";
  choices: string[];
  inherited: boolean;
}

interface Level {
  /** Canonical command names from the program down to this level. */
  path: string[];
  /** `path` joined with `/`, which no name can contain. */
  key: string;
  name: string;
  aliases: string[];
  description: string;
  /** Flags defined at this level. */
  ownFlags: Flag[];
  children: Level[];
}

function invalidSpec(where: string, expected: string): CompletionError {
  return new CompletionError("CLIFN_COMPLETION_INVALID_SPEC", `Invalid completion spec: ${where} is not ${expected}`);
}

function specField(target: unknown, key: string, where: string): unknown {
  if (typeof target !== "object" || target === null) {
    throw invalidSpec(where, "an object");
  }
  return (target as Record<string, unknown>)[key];
}

function specStrings(value: unknown, where: string): string[] {
  if (value === undefined) {
    return [];
  }
  const items = Array.isArray(value) ? Array.from(value as unknown[]) : undefined;
  if (items === undefined || items.some((item) => typeof item !== "string")) {
    throw invalidSpec(where, "an array of strings");
  }
  return items as string[];
}

function specOptionalBoolean(value: unknown, where: string, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw invalidSpec(where, "a boolean");
  }
  return value;
}

function specOptionalString(value: unknown, where: string): string {
  if (value === undefined) {
    return "";
  }
  if (typeof value !== "string") {
    throw invalidSpec(where, "a string");
  }
  return value;
}

function specArray(value: unknown, where: string, optional = false): readonly unknown[] {
  if (optional && value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw invalidSpec(where, "an array");
  }
  // Holes are read as `undefined`, so a sparse slot fails like any other malformed entry.
  return Array.from(value as unknown[]);
}

/** First line, control characters as spaces, at most 80 characters. */
function normalizeDescription(text: string): string {
  const firstLine = text.split(/\r\n|[\n\r\u2028\u2029]/, 1)[0] ?? "";
  // eslint-disable-next-line no-control-regex
  const visible = firstLine.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
  const characters = Array.from(visible);
  return characters.length > MAX_DESCRIPTION_LENGTH
    ? characters.slice(0, MAX_DESCRIPTION_LENGTH).join("").trimEnd()
    : visible;
}

function normalizeFlags(options: unknown, where: string, path: string[], skipped: CompletionSkip[]): Flag[] {
  const own: Flag[] = [];
  const seen = new Set<string>();
  specArray(options, where).forEach((option, index) => {
    const at = `${where}[${index}]`;
    const long = specField(option, "long", at);
    const short = specField(option, "short", at);
    if (long !== undefined && typeof long !== "string") throw invalidSpec(`${at}.long`, "a string");
    if (short !== undefined && typeof short !== "string") throw invalidSpec(`${at}.short`, "a string");
    const description = normalizeDescription(specOptionalString(specField(option, "description", at), `${at}.description`));
    const takesValue = specField(option, "takesValue", at);
    if (typeof takesValue !== "boolean") throw invalidSpec(`${at}.takesValue`, "a boolean");
    const rawChoices = specStrings(specField(option, "choices", at), `${at}.choices`);
    const valueOptional = specOptionalBoolean(specField(option, "valueOptional", at), `${at}.valueOptional`, false);
    const inherited = specOptionalBoolean(specField(option, "inherited", at), `${at}.inherited`, true);

    const accept = (flag: string | undefined, pattern: RegExp): string | undefined => {
      if (flag === undefined) {
        return undefined;
      }
      if (!pattern.test(flag)) {
        skipped.push({ kind: "option", name: flag, path, reason: "invalid-name" });
        return undefined;
      }
      if (seen.has(flag)) {
        skipped.push({ kind: "option", name: flag, path, reason: "duplicate" });
        return undefined;
      }
      seen.add(flag);
      return flag;
    };
    const keptLong = accept(long, LONG_FLAG_PATTERN);
    const keptShort = accept(short, SHORT_FLAG_PATTERN);
    if (keptLong === undefined && keptShort === undefined) {
      if (long === undefined && short === undefined) {
        skipped.push({ kind: "option", name: "", path, reason: "invalid-name" });
      }
      return;
    }
    const choices: string[] = [];
    for (const choice of takesValue ? rawChoices : []) {
      if (!NAME_PATTERN.test(choice)) {
        skipped.push({ kind: "choice", name: choice, path, reason: "invalid-name" });
      } else if (!choices.includes(choice)) {
        choices.push(choice);
      }
    }
    own.push({
      ...(keptLong === undefined ? {} : { long: keptLong }),
      ...(keptShort === undefined ? {} : { short: keptShort }),
      description,
      value: !takesValue ? "none" : valueOptional ? "optional" : "value",
      choices,
      inherited,
    });
  });
  return own;
}

/** The reason a name inside a command left out is reported with: the command's, unless the name is outside the grammar. */
function droppedReason(name: string, reason: CompletionSkipReason): CompletionSkipReason {
  return NAME_PATTERN.test(name) ? reason : "invalid-name";
}

/**
 * Reports the flags and subcommands of a command left out of the script, none of which is emitted, so no grammar-valid
 * name goes missing without a `skipped` entry. A command object reused at several places is reported at each of them,
 * and one already on the path above it (kept levels included, given in `ancestors`) is cut where it repeats, before
 * its depth is checked or anything is reported. A command nested more than `MAX_SPEC_DEPTH` levels deep, or more than
 * `MAX_SKIPPED` entries in all, makes the spec invalid, so the walk's time, stack and memory stay bounded.
 */
function reportDropped(
  command: unknown,
  at: string,
  path: string[],
  reason: CompletionSkipReason,
  skipped: CompletionSkip[],
  ancestors: Set<unknown>,
): void {
  const added = !ancestors.has(command);
  ancestors.add(command);
  for (const flag of normalizeFlags(specField(command, "options", at), `${at}.options`, path, skipped)) {
    for (const name of flagNames(flag)) {
      skipped.push({ kind: "option", name, path, reason });
    }
  }
  assertSkippedBound(skipped);
  specArray(specField(command, "commands", at), `${at}.commands`, true).forEach((child, index) => {
    if (ancestors.has(child)) {
      return;
    }
    const childAt = `${at}.commands[${index}]`;
    const name = specField(child, "name", childAt);
    if (typeof name !== "string") throw invalidSpec(`${childAt}.name`, "a string");
    const aliases = specStrings(specField(child, "aliases", childAt), `${childAt}.aliases`);
    const childPath = [...path, name];
    if (childPath.length > MAX_SPEC_DEPTH) {
      throw invalidSpec(childAt, `nested at most ${MAX_SPEC_DEPTH} commands deep`);
    }
    skipped.push({ kind: "command", name, path, reason: droppedReason(name, reason) });
    for (const alias of aliases) {
      skipped.push({ kind: "alias", name: alias, path: childPath, reason: droppedReason(alias, reason) });
    }
    reportDropped(child, childAt, childPath, reason, skipped, ancestors);
  });
  if (added) {
    ancestors.delete(command);
  }
}

function assertSkippedBound(skipped: CompletionSkip[]): void {
  if (skipped.length > MAX_SKIPPED) {
    throw invalidSpec("the list of names left out", `at most ${MAX_SKIPPED} entries long`);
  }
}

function normalizeCommands(
  commands: unknown,
  where: string,
  parent: Level,
  depth: number,
  skipped: CompletionSkip[],
  /** The command objects of the kept levels above, outermost first. */
  keptPath: readonly unknown[],
): Level[] {
  const levels: Level[] = [];
  const words = new Set<string>();
  specArray(commands, where, true).forEach((command, index) => {
    const at = `${where}[${index}]`;
    const name = specField(command, "name", at);
    if (typeof name !== "string") throw invalidSpec(`${at}.name`, "a string");
    const rawAliases = specStrings(specField(command, "aliases", at), `${at}.aliases`);
    const validName = NAME_PATTERN.test(name);
    if (!validName) {
      skipped.push({ kind: "command", name, path: parent.path, reason: "invalid-name" });
    }
    const dropped: CompletionSkipReason | undefined =
      depth > MAX_DEPTH ? "too-deep" : validName && words.has(name) ? "duplicate" : undefined;
    if (dropped !== undefined) {
      // Each alias, flag and subcommand goes with its command and is reported with it.
      if (validName) {
        skipped.push({ kind: "command", name, path: parent.path, reason: dropped });
      }
      for (const alias of rawAliases) {
        skipped.push({ kind: "alias", name: alias, path: [...parent.path, name], reason: droppedReason(alias, dropped) });
      }
      reportDropped(command, at, [...parent.path, name], dropped, skipped, new Set(keptPath));
      return;
    }
    // A command whose own name is outside the grammar is completed under its first usable alias.
    const word = validName ? name : rawAliases.find((alias) => NAME_PATTERN.test(alias) && !words.has(alias));
    const path = [...parent.path, word ?? name];
    const aliases: string[] = [];
    if (word !== undefined) {
      words.add(word);
    }
    // The alias that stands in for the command is used once; a repeat of it is a duplicate like any other.
    let standIn = validName ? undefined : word;
    for (const alias of rawAliases) {
      if (alias === standIn) {
        standIn = undefined;
      } else if (!NAME_PATTERN.test(alias)) {
        skipped.push({ kind: "alias", name: alias, path, reason: "invalid-name" });
      } else if (words.has(alias)) {
        skipped.push({ kind: "alias", name: alias, path, reason: "duplicate" });
      } else {
        words.add(alias);
        aliases.push(alias);
      }
    }
    if (word === undefined) {
      // No name of the command can be completed, so its flags and subcommands are left out and reported with it.
      reportDropped(command, at, path, "invalid-name", skipped, new Set(keptPath));
      return;
    }
    const description = normalizeDescription(specOptionalString(specField(command, "description", at), `${at}.description`));
    const own = normalizeFlags(specField(command, "options", at), `${at}.options`, path, skipped);
    const level: Level = { path, key: path.join("/"), name: word, aliases, description, ownFlags: own, children: [] };
    level.children = normalizeCommands(specField(command, "commands", at), `${at}.commands`, level, depth + 1, skipped, [
      ...keptPath,
      command,
    ]);
    levels.push(level);
  });
  return levels;
}

function normalizeSpec(spec: unknown): { root: Level; skipped: CompletionSkip[] } {
  const name = specField(spec, "name", "spec");
  assertProgramName(name);
  const skipped: CompletionSkip[] = [];
  const own = normalizeFlags(specField(spec, "options", "spec"), "spec.options", [], skipped);
  const root: Level = { path: [], key: "", name, aliases: [], description: "", ownFlags: own, children: [] };
  root.children = normalizeCommands(specField(spec, "commands", "spec"), "spec.commands", root, 1, skipped, []);
  assertSkippedBound(skipped);
  return { root, skipped };
}

function allLevels(root: Level): Level[] {
  return [root, ...root.children.flatMap(allLevels)];
}

function flagNames(flag: Flag): string[] {
  return [flag.long, flag.short].filter((name): name is string => name !== undefined);
}

/** A shell-safe identifier for a name: letters and digits as they are, any other character as `_` plus its hex code. */
function identifier(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, (character) => `_${character.charCodeAt(0).toString(16)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// bash renderer.

/** POSIX single quotes. */
function posixQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function casePatterns(patterns: string[]): string {
  return patterns.map(posixQuote).join("|");
}

/**
 * Each flag a level defines itself, split into those its subcommands inherit and those offered only at the level.
 * bash's `_flag` and fish's `_definer` look a name up at the path's own level and then among the inherited
 * definitions from the path upwards, so each flag name at a level follows one definition: the level's own, else the
 * nearest ancestor's that passes down (the definition `splitFlags` follows).
 */
function ownFlagsBy(levels: Level[], inherited: boolean): { level: Level; flag: Flag }[] {
  return levels.flatMap((level) => level.ownFlags.filter((flag) => flag.inherited === inherited).map((flag) => ({ level, flag })));
}

/** `case` lines that set `kind` (and `choices`) for each flag, keyed `<path>|<flag>`. */
function bashFlagCases(entries: { level: Level; flag: Flag }[], indent: string): string[] {
  return entries.map(({ level, flag }) => {
    const kind = flag.value === "none" ? "flag" : flag.value;
    const choices = flag.choices.length > 0 ? `; choices=${posixQuote(flag.choices.join(" "))}` : "";
    return `${indent}${casePatterns(flagNames(flag).map((name) => `${level.key}|${name}`))}) kind=${kind}${choices} ;;`;
  });
}

/** `case` lines that set the bash variable `name` to the space-separated words of each level. */
function bashWordCases(levels: Level[], words: (level: Level) => string[], name: string, indent: string): string[] {
  return levels.flatMap((level) => {
    const list = words(level);
    return list.length === 0 ? [] : [`${indent}${posixQuote(level.key)}) ${name}=${posixQuote(list.join(" "))} ;;`];
  });
}

/** `body` between `open` and `close`, or nothing when `body` is empty. */
function wrapIfAny(body: string[], open: string, close: string): string[] {
  return body.length === 0 ? [] : [open, ...body, close];
}

/** Moves the bash variable `p` from a path to its parent path. */
function bashParentPath(indent: string): string[] {
  return [`${indent}case "$p" in`, `${indent}  */*) p="\${p%/*}" ;;`, `${indent}  *) p='' ;;`, `${indent}esac`];
}

function renderBash(root: Level): string {
  const fn = `_clifn_${identifier(root.name)}`;
  const levels = allLevels(root);
  const lines: string[] = [
    `# bash completion for ${root.name}, generated by @clifn/core. Works with bash 3.2 and later.`,
    ``,
    `# Sets kind (none, flag, value or optional) and choices for the flag $2 as the subcommand path $1 defines it, or`,
    `# else its nearest ancestor that passes the flag down.`,
    `${fn}_flag() {`,
    `  local p="$1"`,
    `  kind=none`,
    `  choices=''`,
    ...wrapIfAny(bashFlagCases(ownFlagsBy(levels, false), "    "), `  case "$p|$2" in`, `  esac`),
    `  while [ "$kind" = none ]; do`,
    `    case "$p|$2" in`,
    ...bashFlagCases(ownFlagsBy(levels, true), "      "),
    `    esac`,
    `    if [ -z "$p" ]; then`,
    `      return 0`,
    `    fi`,
    ...bashParentPath("    "),
    `  done`,
    `}`,
    ``,
    `${fn}() {`,
    `  local IFS=$' \\t\\n'`,
    `  local brk line known gap join word path opt eq kind choices cur rest words more p n i`,
    `  local -a w`,
    `  COMPREPLY=()`,
    `  # bash splits a word at ':' and '=' when COMP_WORDBREAKS holds them, and a run of them (as in 'a::b') is a part`,
    `  # of its own; join the parts of one word back up. A part made only of those characters, or one that follows such`,
    `  # a part, is joined when no blank comes before it on COMP_LINE (without COMP_LINE: always).`,
    `  brk=''`,
    `  case "$COMP_WORDBREAKS" in *:*) brk=':' ;; esac`,
    `  case "$COMP_WORDBREAKS" in *=*) brk="$brk=" ;; esac`,
    `  line="$COMP_LINE"`,
    `  known=0`,
    `  if [ -n "$line" ]; then`,
    `    known=1`,
    `  fi`,
    `  n=0`,
    `  i=0`,
    `  while [ "$i" -le "$COMP_CWORD" ]; do`,
    `    word="\${COMP_WORDS[i]}"`,
    `    gap=0`,
    `    if [ "$known" = 1 ]; then`,
    `      rest="\${line%%[![:blank:]]*}"`,
    `      line="\${line#"$rest"}"`,
    `      if [ -n "$rest" ]; then`,
    `        gap=1`,
    `      fi`,
    `      case "$line" in`,
    `        "$word"*) line="\${line#"$word"}" ;;`,
    `        *) known=0 ;;`,
    `      esac`,
    `    fi`,
    `    join=0`,
    `    if [ "$n" -ge 2 ] && [ "$gap" = 0 ] && [ -n "$brk" ]; then`,
    `      case "$word" in`,
    `        ''|*[!"$brk"]*) ;;`,
    `        *) join=1 ;;`,
    `      esac`,
    `      case "\${w[n-1]}" in`,
    `        *:) case "$brk" in *:*) join=1 ;; esac ;;`,
    `        *=) case "$brk" in *=*) join=1 ;; esac ;;`,
    `      esac`,
    `    fi`,
    `    if [ "$join" = 1 ]; then`,
    `      w[n-1]="\${w[n-1]}$word"`,
    `    else`,
    `      w[n]="$word"`,
    `      n=$((n + 1))`,
    `    fi`,
    `    i=$((i + 1))`,
    `  done`,
    `  cur="\${w[n-1]}"`,
    `  # COMP_WORDS keeps the quotes and backslashes the user typed. No name can hold them, so the words before the`,
    `  # cursor are compared with them removed; nothing is evaluated.`,
    `  i=1`,
    `  while [ "$i" -lt $((n - 1)) ]; do`,
    `    word=\${w[i]//\\'/}`,
    `    word=\${word//\\"/}`,
    `    w[i]=\${word//\\\\/}`,
    `    i=$((i + 1))`,
    `  done`,
    `  # Walk the words before the cursor: subcommands move the path, and a flag that reads a value skips it.`,
    `  path=''`,
    `  opt=''`,
    `  eq=''`,
    `  i=1`,
    `  while [ "$i" -lt $((n - 1)) ]; do`,
    `    word="\${w[i]}"`,
    `    case "$word" in`,
    `      --)`,
    `        return 0`,
    `        ;;`,
    `      -*)`,
    `        ${fn}_flag "$path" "$word"`,
    `        case "$kind" in`,
    `          value|optional)`,
    `            if [ $((i + 1)) -eq $((n - 1)) ]; then`,
    `              opt="$word"`,
    `            fi`,
    `            case "$kind|\${w[i+1]}" in`,
    `              'optional|-'*) ;;`,
    `              *) i=$((i + 1)) ;;`,
    `            esac`,
    `            ;;`,
    `        esac`,
    `        ;;`,
    `      *)`,
    `        case "$path|$word" in`,
  ];
  for (const level of levels) {
    for (const child of level.children) {
      lines.push(
        `          ${casePatterns([child.name, ...child.aliases].map((word) => `${level.key}|${word}`))}) path=${posixQuote(child.key)} ;;`,
      );
    }
  }
  lines.push(
    `        esac`,
    `        ;;`,
    `    esac`,
    `    i=$((i + 1))`,
    `  done`,
    `  if [ -n "$opt" ]; then`,
    `    ${fn}_flag "$path" "$opt"`,
    `    # A flag whose value may be left out is followed by another flag here.`,
    `    case "$kind|$cur" in`,
    `      'optional|-'*) opt='' ;;`,
    `    esac`,
    `  fi`,
    `  if [ -z "$opt" ]; then`,
    `    case "$cur" in`,
    `      -*=*)`,
    `        opt="\${cur%%=*}"`,
    `        eq="$opt="`,
    `        ${fn}_flag "$path" "$opt"`,
    `        ;;`,
    `    esac`,
    `  fi`,
    `  words=''`,
    `  if [ -n "$opt" ]; then`,
    `    # A flag's value: its choices, or bash's default completion when it has none.`,
    `    if [ "$kind" = none ] || [ "$kind" = flag ] || [ -z "$choices" ]; then`,
    `      return 0`,
    `    fi`,
    `    for word in $choices; do`,
    `      words="$words $eq$word"`,
    `    done`,
    `  else`,
    `    case "$cur" in`,
    `      -*)`,
    `        # The flags of this path, then those its ancestors pass down, nearest first.`,
    ...wrapIfAny(
      bashWordCases(levels, (level) => level.ownFlags.filter((flag) => !flag.inherited).flatMap(flagNames), "words", "          "),
      `        case "$path" in`,
      `        esac`,
    ),
    `        p="$path"`,
    `        while :; do`,
    `          case "$p" in`,
    ...bashWordCases(levels, (level) => level.ownFlags.filter((flag) => flag.inherited).flatMap(flagNames), "more", "            "),
    `            *) more='' ;;`,
    `          esac`,
    `          for word in $more; do`,
    `            case " $words " in`,
    `              *" $word "*) ;;`,
    `              *) words="$words $word" ;;`,
    `            esac`,
    `          done`,
    `          if [ -z "$p" ]; then`,
    `            break`,
    `          fi`,
    ...bashParentPath("          "),
    `        done`,
    `        ;;`,
    `      *)`,
    `        case "$path" in`,
    ...bashWordCases(levels, (level) => level.children.flatMap((child) => [child.name, ...child.aliases]), "words", "          "),
    `        esac`,
    `        ;;`,
    `    esac`,
    `  fi`,
    `  COMPREPLY=($(compgen -W "$words" -- "$cur"))`,
    `  # Readline replaces only the text after the last ':' or '=' it split at, so drop what comes before it.`,
    `  case "$brk" in`,
    `    ':=') rest="\${cur##*[=:]}" ;;`,
    `    ':') rest="\${cur##*:}" ;;`,
    `    '=') rest="\${cur##*=}" ;;`,
    `    *) rest="$cur" ;;`,
    `  esac`,
    `  if [ "$rest" != "$cur" ]; then`,
    `    word="\${cur%"$rest"}"`,
    `    i=0`,
    `    while [ "$i" -lt \${#COMPREPLY[@]} ]; do`,
    `      COMPREPLY[i]="\${COMPREPLY[i]#"$word"}"`,
    `      i=$((i + 1))`,
    `    done`,
    `  fi`,
    `  return 0`,
    `}`,
    ``,
    `complete -o default -F ${fn} ${root.name}`,
    ``,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// zsh renderer.

/**
 * The zsh 5.9 completion-system functions whose file does not complete a command of its own name: helpers such as
 * `_arguments`, `_describe`, `_files` and `_values`, type and context functions, widgets, and files named after
 * something other than their command. A program named `files` must not install a `_files`: that file would replace
 * the helper every other completion calls. Listing a name that is safe only changes where its script is saved.
 */
const ZSH_SYSTEM_FUNCTIONS: ReadonlySet<string> = new Set(
  (
    "SUSEconfig a2utils absolute_command_paths aliases all_labels all_matches alsa-utils alternative " +
    "approximate arch_archives arch_namespace arg_compile arguments arrays assign augeas autocd avahi " +
    "bash_completions baudrates be_name bind_addresses bittorrent bpf_filters brace_parameter bsd_disks " +
    "bsd_pkg cache_invalid call_function call_program canonical_paths capabilities cmdambivalent cmdstring " +
    "combination command_names comp_locale complete complete_debug complete_help complete_help_generic " +
    "complete_tag completers condition correct correct_filename correct_word ctags_tags date_formats dates " +
    "dbus deb_architectures deb_codenames deb_files deb_packages debbugs_bugnumber default delimiters " +
    "describe description dict_words diff_options dir_list directories directory_stack dispatch django " +
    "dns_types domains dpkg_source dvi dynamic_directory_name email_addresses equal expand expand_alias " +
    "expand_word extensions external_pwds fbsd_architectures fbsd_device_types file_descriptors file_flags " +
    "file_modes file_systems files find_net_interfaces first floppy functions fuse_arguments fuse_values " +
    "generic global_tags globflags globqual_delims globquals gnu_generic gnupod gnutls go graphicsmagick " +
    "groups guard have_glob_qual history history_complete_word history_modifiers hosts ignored imagemagick " +
    "in_vared init_d jails java_class jobs jobs_bg jobs_builtin jobs_fg kdeconnect kld ktrace_points " +
    "ld_debug libvirt lighttpd limits list list_files locales logical_volumes login_classes mac_applications " +
    "mac_files_for_application mailboxes main_complete match math math_params menu message mh mime_types " +
    "module_math_func modutils mondo monotone most_recent_file mtools multi_parts my_accounts myrepos " +
    "mysql_utils nbsd_architectures net_interfaces networkmanager newsgroups next_label next_tags normal " +
    "nothing numbers object_classes object_files obsd_architectures oldlist options options_set " +
    "options_unset opustools other_accounts parameter parameters patchutils path_commands path_files pbm pdf " +
    "perforce perl_basepods perl_modules pgids physical_volumes pick_variant pids pip pkg5 pkg_instance " +
    "ports postfix postgresql postscript precommand prefix printers process_names ps1234 pspdf psutils pydoc " +
    "python python_modules qemu read_comp redirect regex_arguments regex_words remote_files requested " +
    "retrieve_cache retrieve_mac_apps routing_domains routing_tables runit samba seafile selinux_contexts " +
    "selinux_roles selinux_types selinux_users sep_parts sequence services set_command setup signals " +
    "smartmontools ssh_hosts stgit store_cache sub_commands sublimetext subscript subversion " +
    "suffix_alias_files svcs_fmri sys_calls sysstat tags tar_archive tcpsys terminals texi texinfo tiff " +
    "tilde tilde_files time_zone toolchain-source topgit totd transmission ttys twisted uml umountable urls " +
    "user_admin user_at_host user_expand user_math_func users users_on value values vars vcs_info " +
    "vcs_info_hooks vnc volume_groups vorbis wakeup_capable_devices wanted watch-snoop webbrowser widgets " +
    "x_arguments x_borderwidth x_color x_colormapid x_cursor x_display x_extension x_font x_geometry " +
    "x_keysym x_locale x_modifier x_name x_resource x_selection_timeout x_title x_utils x_visual x_window " +
    "xft_fonts xmlsoft xscreensaver xt_arguments xt_session_id yodl yp zattr zcalc_line zfs_dataset zfs_pool " +
    "zftp zones"
  )
    .toLowerCase()
    .split(" "),
);

/**
 * The file on `fpath` that holds a program's completion, and the function zsh autoloads from it: `_<name>`, or
 * `__clifn_<name>` when `_<name>` is a zsh completion-system function. The names are compared without case, as on a
 * case-insensitive file system (the macOS default) `_Files` is the file `_files`. No program name maps to
 * `__clifn_…` otherwise, since a name starts with a letter or digit, and no function the script defines is named
 * after one of these files unless it holds that program's own completion, since `identifier` writes every `_` as
 * `_5f` and the list has no name containing `_5f`, `_2d` or `_3a`.
 */
function zshAutoloadName(name: string): string {
  return ZSH_SYSTEM_FUNCTIONS.has(name.toLowerCase()) ? `__clifn_${name}` : `_${name}`;
}

/** Text inside a zsh `_arguments` or `_describe` field: `\`, `:`, `[` and `]` are escaped with a backslash. */
function zshField(text: string): string {
  return text.replace(/[\\:[\]]/g, "\\$&");
}

interface ActiveFlag {
  name: string;
  flag: Flag;
}

/**
 * Each flag name in effect at each level with its one definition: the level's own, else the nearest ancestor's that
 * passes down (the lookup bash's `_flag` and fish's `_definer` make). Own names come first, then the inherited ones in
 * the parent's order. A definition that is not inherited shadows its name only at its own level.
 */
function zshActiveFlags(root: Level): Map<Level, ActiveFlag[]> {
  const result = new Map<Level, ActiveFlag[]>();
  const visit = (level: Level, inheritedFromParent: ActiveFlag[]): void => {
    const own = level.ownFlags.flatMap((flag) => flagNames(flag).map((name) => ({ name, flag })));
    const ownNames = new Set(own.map(({ name }) => name));
    result.set(level, [...own, ...inheritedFromParent.filter(({ name }) => !ownNames.has(name))]);
    // What the children inherit: this level's inherited definitions, then the ones passed to this level that it does
    // not redefine with a flag it passes down.
    const passedOwn = own.filter(({ flag }) => flag.inherited);
    const passedNames = new Set(passedOwn.map(({ name }) => name));
    const passed = [...passedOwn, ...inheritedFromParent.filter(({ name }) => !passedNames.has(name))];
    for (const child of level.children) {
      visit(child, passed);
    }
  };
  visit(root, []);
  return result;
}

function zshFlagSpec({ name, flag }: ActiveFlag): string {
  const help = flag.description === "" ? "" : `[${zshField(flag.description)}]`;
  // `--name=` takes the value after `=` or as the next word. _arguments reads a `-` at the end of a name, when the help
  // text or the value follows it, as "the value follows in the same word" and drops it from the name, and a backslash
  // before it stays part of the name. A `+` after such a name (`-x-+`: the value follows in the same word or as the
  // next one) keeps the `-` and completes the name as it is, where an `=` would be inserted with it; nothing follows a
  // bare name, whose `-` stays (and where a `+` would become part of the name).
  const long = flag.value !== "none" && name.startsWith("--");
  const suffix = long ? "=" : name.endsWith("-") && (help !== "" || flag.value !== "none") ? "+" : "";
  const spec = `${zshField(name)}${suffix}${help}`;
  if (flag.value === "none") {
    return posixQuote(spec);
  }
  const action = flag.choices.length > 0 ? `(${flag.choices.map(zshField).join(" ")})` : "_files";
  // `::` marks a value that may be left out.
  return posixQuote(`${spec}${flag.value === "optional" ? "::" : ":"}value:${action}`);
}

function renderZsh(root: Level): string {
  // Every function the script defines is `__clifn_<name>`, or a subcommand's numbered by position
  // (`__clifn_<name>_1_2`); `identifier` turns `_` into `_5f`, so no two programs share a name. None of them is a zsh
  // completion-system function or a program's `_<name>`, and the script calls the real `_arguments`, `_describe` and
  // `_files`. The file on fpath, `_<name>` unless that would shadow a zsh function, only calls the root function.
  const rootFn = `__clifn_${identifier(root.name)}`;
  const autoloadFn = zshAutoloadName(root.name);
  const functionNames = new Map<Level, string>([[root, rootFn]]);
  const number = (level: Level, suffix: string): void => {
    level.children.forEach((child, index) => {
      const childSuffix = `${suffix}_${index + 1}`;
      functionNames.set(child, `${rootFn}${childSuffix}`);
      number(child, childSuffix);
    });
  };
  number(root, "");
  const active = zshActiveFlags(root);

  const lines: string[] = [`#compdef ${root.name}`, `# zsh completion for ${root.name}, generated by @clifn/core.`];
  for (const level of allLevels(root)) {
    const fn = functionNames.get(level) as string;
    const parent = level.children.length > 0;
    const flags = active.get(level) ?? [];
    const specs = [
      ...flags.map(zshFlagSpec),
      ...(parent ? [posixQuote("1: :->command"), posixQuote("*:: :->argument")] : [posixQuote("*: :_files")]),
    ];
    const namesOf = (value: Flag["value"]): string[] => flags.filter(({ flag }) => flag.value === value).map(({ name }) => name);
    const valueNames = namesOf("value");
    const optionalNames = namesOf("optional");
    lines.push(
      ``,
      `${fn}() {`,
      `  local curcontext="$curcontext" state state_descr line ret=1 i`,
      `  typeset -A opt_args`,
      // zsh hands over the words as typed, quotes and backslashes included, and _arguments compares them as they are,
      // so the program's function reads the words before the cursor by their value (`(Q)` removes one level of quoting
      // and evaluates nothing) for every level: the subcommands' functions get these words.
      ...(level === root ? [`  words[2,CURRENT-1]=("\${(@Q)words[2,CURRENT-1]}")`] : []),
      // A standalone -- before the cursor ends the options, so every word after it is a file, never a flag or a
      // subcommand; a -- that is the value of the flag before it (`--format --`) does not. _arguments cannot tell
      // these apart (a spec for -- would win over the flag's value), so the words before the cursor are read here, as
      // bash reads them: a flag with a value reads the next word, one whose value may be left out reads it unless it
      // starts with -, and where there are subcommands the reading stops at the subcommand word, since the words
      // after it belong to the subcommand's function.
      `  for (( i = 2; i < CURRENT; i++ )); do`,
      `    case $words[i] in`,
      `      --)`,
      `        _files && ret=0`,
      `        return ret`,
      `        ;;`,
      ...(valueNames.length === 0 ? [] : [`      ${casePatterns(valueNames)})`, `        (( i++ ))`, `        ;;`]),
      ...(optionalNames.length === 0
        ? []
        : [
            `      ${casePatterns(optionalNames)})`,
            `        if [[ $words[i+1] != -* ]]; then`,
            `          (( i++ ))`,
            `        fi`,
            `        ;;`,
          ]),
      ...(parent ? [`      -?*)`, `        ;;`, `      *)`, `        break`, `        ;;`] : []),
      `    esac`,
      `  done`,
      // -C: states set curcontext. With subcommands, -A '-*': the words after the subcommand belong to the
      // subcommand's function, not to this level's flags. The standalone `:` ends _arguments' own switches, so a first
      // spec such as `-n` or `-Mode:...` is a flag, not one of them.
      `  _arguments -C${parent ? ` -A '-*'` : ""} : \\`,
      ...specs.map((spec, index) => `    ${spec}${index === specs.length - 1 ? " && ret=0" : " \\"}`),
    );
    if (parent) {
      const label = [root.name, ...level.path].join(" ");
      lines.push(
        `  case $state in`,
        `    command)`,
        `      local -a commands`,
        `      commands=(`,
        ...level.children.flatMap((child) =>
          [child.name, ...child.aliases].map(
            (word) =>
              `        ${posixQuote(child.description === "" ? zshField(word) : `${zshField(word)}:${zshField(child.description)}`)}`,
          ),
        ),
        `      )`,
        `      _describe -t commands ${posixQuote(`${label} command`)} commands && ret=0`,
        `      ;;`,
        `    argument)`,
        `      case $line[1] in`,
        ...level.children.flatMap((child) => [
          `        ${[child.name, ...child.aliases].map(posixQuote).join("|")})`,
          `          ${functionNames.get(child)} && ret=0`,
          `          ;;`,
        ]),
        `      esac`,
        `      ;;`,
        `  esac`,
      );
    }
    lines.push(`  return ret`, `}`);
  }
  // Autoloaded from its file it runs itself; sourced, even as `source _<name>` from that directory (which also puts the
  // file name on funcstack), it registers itself.
  lines.push(
    ``,
    `if [ "$funcstack[1]" = ${posixQuote(autoloadFn)} ] && [ "\${zsh_eval_context[-1]}" != file ]; then`,
    `  ${rootFn} "$@"`,
    `else`,
    `  compdef ${rootFn} ${root.name}`,
    `fi`,
    ``,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// fish renderer.

/** fish single quotes: only `\` and `'` are escaped. */
function fishQuote(text: string): string {
  return `'${text.replace(/[\\']/g, "\\$&")}'`;
}

/**
 * The flags whose names do not all resolve to them at the same levels. Each flag name at a level follows one
 * definition, the level's own or else the one the nearest ancestor passes down (the lookup bash's `_flag` and fish's
 * `_definer` make at completion time), so a flag is split when at some level some but not all of its names resolve to
 * it. That happens where a level redefines some of the names passed down, and below a level that passes down only part
 * of a flag: one that redefines a name with a flag it passes down and another with one it keeps (`inherited: false`).
 * One walk with a single map of the names passed down, restored on the way back up, keeps this linear in the number of
 * flag names rather than copying every inherited name into every level: a level checks only the flags its own names
 * shadow and the flags passed down in part, and each of the latter is either split (and never checked again) or has all
 * the names still passed down shadowed by the level's own names.
 */
function splitFlags(root: Level): Set<Flag> {
  const split = new Set<Flag>();
  const passed = new Map<string, Flag>();
  // How many of each flag's names `passed` maps to it, and the unsplit flags it maps some but not all of them to.
  const counts = new Map<Flag, number>();
  const partial = new Set<Flag>();
  const count = (flag: Flag, delta: number): void => {
    const next = (counts.get(flag) ?? 0) + delta;
    counts.set(flag, next);
    if (!split.has(flag) && next > 0 && next < flagNames(flag).length) {
      partial.add(flag);
    } else {
      partial.delete(flag);
    }
  };
  const check = (flag: Flag, ownNames: ReadonlySet<string>): void => {
    const names = flagNames(flag);
    const resolved = names.filter((name) => !ownNames.has(name) && passed.get(name) === flag).length;
    if (resolved > 0 && resolved < names.length) {
      split.add(flag);
      partial.delete(flag);
    }
  };
  const visit = (level: Level): void => {
    const ownNames = new Set(level.ownFlags.flatMap((flag) => flagNames(flag)));
    const candidates = new Set(partial);
    for (const name of ownNames) {
      const shadowed = passed.get(name);
      if (shadowed !== undefined) {
        candidates.add(shadowed);
      }
    }
    for (const flag of candidates) {
      if (!split.has(flag)) {
        check(flag, ownNames);
      }
    }
    const previous: [string, Flag | undefined][] = [];
    for (const flag of level.ownFlags.filter((candidate) => candidate.inherited)) {
      for (const name of flagNames(flag)) {
        const before = passed.get(name);
        previous.push([name, before]);
        passed.set(name, flag);
        if (before !== undefined) {
          count(before, -1);
        }
        count(flag, 1);
      }
    }
    for (const child of level.children) {
      visit(child);
    }
    for (const [name, flag] of previous.reverse()) {
      count(passed.get(name) as Flag, -1);
      if (flag === undefined) {
        passed.delete(name);
      } else {
        passed.set(name, flag);
        count(flag, 1);
      }
    }
  };
  visit(root);
  return split;
}

/** fish `case` lines printing `<path>|<kind>` for each flag, grouped by kind. */
function fishFlagCases(entries: { level: Level; flag: Flag }[], indent: string): string[] {
  return (["none", "value", "optional"] as const).flatMap((kind) => {
    const patterns = entries
      .filter(({ flag }) => flag.value === kind)
      .flatMap(({ level, flag }) => flagNames(flag).map((name) => fishQuote(`${level.key}|${name}`)));
    return patterns.length === 0
      ? []
      : [`${indent}case ${patterns.join(" ")}`, `${indent}    echo "$path|${kind}"`, `${indent}    return 0`];
  });
}

/** A single-dash flag longer than one character, which fish calls an old-style option (`complete -o`). */
function isOldStyle(name: string): boolean {
  return !name.startsWith("--") && name.length > 2;
}

function renderFish(root: Level): string {
  const prefix = `__clifn_${identifier(root.name)}`;
  const levels = allLevels(root);
  const split = splitFlags(root);
  const lines: string[] = [
    `# fish completion for ${root.name}, generated by @clifn/core.`,
    ``,
    `function ${prefix}_definer --description ${fishQuote("Print <path>|<kind> for the level that defines a flag at a subcommand path")}`,
    `    set -l path $argv[1]`,
    ...wrapIfAny(fishFlagCases(ownFlagsBy(levels, false), "        "), `    switch "$path|$argv[2]"`, `    end`),
    `    while true`,
    `        switch "$path|$argv[2]"`,
    ...fishFlagCases(ownFlagsBy(levels, true), "            "),
    `        end`,
    `        if test -z "$path"`,
    `            return 1`,
    `        end`,
    `        set path (string replace -r -- '/?[^/]*$' '' "$path")`,
    `    end`,
    `end`,
    ``,
    // A single-dash word that names no flag, such as -vp, is a group of flags (fish offers these, as the flag lines use
    // -s). Commander reads its first letter, when a flag without a value, and then the rest of the word again as a word
    // of its own (-p, a declared -op, or --out after -v-), by the level that defines that letter or one below it, never
    // by an ancestor, whose parse is over. A letter that takes a value, or that the spec does not hold there, ends the
    // reading (-p80, -xp).
    `function ${prefix}_group --description ${fishQuote(
      "Print the flag a group of one-letter flags such as -vp names at a subcommand path as commander reads it, and its <path>|<kind>",
    )}`,
    `    set -l path $argv[1]`,
    `    set -l rest $argv[2]`,
    `    set -l from ''`,
    `    while string match -qr -- '^-[^-].' "$rest"`,
    `        set -l kind (${prefix}_definer "$path" -(string sub -s 2 -l 1 -- "$rest"))`,
    `        test -z "$from"; or string match -q -- "$from|*" "$kind"; or string match -q -- "$from/*" "$kind"; or return 1`,
    `        string match -q -- '*|none' "$kind"; or return 1`,
    `        set from (string replace -r -- '[|][^|]*$' '' "$kind")`,
    `        set rest -(string sub -s 3 -- "$rest")`,
    `        set -l found (${prefix}_definer "$path" "$rest")`,
    `        if test -n "$found"; and begin; test -z "$from"; or string match -q -- "$from|*" "$found"; or string match -q -- "$from/*" "$found"; end`,
    `            printf '%s\\n' "$rest" "$found"`,
    `            return 0`,
    `        end`,
    `    end`,
    `    return 1`,
    `end`,
    ``,
    // The spec does not say which parser built it, so the walk reads the command line as commander does (c) or as
    // cac/mri does (m), and each condition below holds where either reading does: the cursor gets what each reading
    // would offer, and neither hides the other's. Both read a declared name such as -port whole first and end the flags
    // at a literal --. Commander reads a group with the helper above and takes the word after a flag with a required
    // value as that value even when it starts with - (-v-config --format, --config --). mri reads each letter of a
    // single-dash word as a flag and gives the last letter, like any flag it does not know, the next word unless that
    // starts with -, or the flag's word holds =; a switch, or a negation such as --no-color even when declared, takes none.
    `function ${prefix}_path --description ${fishQuote(
      `Print the ${root.name} subcommand path on the command line as commander (c) or cac (m) reads it, whether the word at the cursor is a value, and the flags it is a value of; fail after --`,
    )}`,
    `    set -l words (commandline -opc)`,
    `    set -e words[1]`,
    `    set -l path ''`,
    `    set -l flags`,
    `    set -l skip none`,
    `    for word in $words`,
    `        if test $skip = value; or begin; test $skip = optional; and not string match -q -- '-*' "$word"; end`,
    `            set skip none`,
    `            continue`,
    `        end`,
    `        set skip none`,
    `        if test "$word" = '--'`,
    `            return 1`,
    `        end`,
    `        if string match -q -- '-*' "$word"`,
    `            set flags "$word"`,
    `            set -l found (${prefix}_definer "$path" "$word")`,
    `            if test $argv[1] = m; and string match -qr -- '^-+no-' "$word"`,
    `                set found ''`,
    `            else if test -n "$found"`,
    `            else if test $argv[1] = c`,
    `                set -l read (${prefix}_group "$path" "$word"); and set flags $read[1]; and set found $read[2]`,
    `            else if not string match -q -- '*=*' "$word"`,
    `                string match -qr -- '^-[^-]' "$word"; and set flags -(string sub -s -1 -- "$word")`,
    `                set found (${prefix}_definer "$path" "$flags"); or set found '|optional'`,
    `            end`,
    `            string match -q -- '*|value' "$found"; and set skip value`,
    `            string match -q -- '*|optional' "$found"; and set skip optional`,
    `            test $argv[1] = m; and test $skip = value; and set skip optional`,
    `            continue`,
    `        end`,
    `        switch "$path|$word"`,
  ];
  for (const level of levels) {
    for (const child of level.children) {
      lines.push(
        `            case ${[child.name, ...child.aliases].map((word) => fishQuote(`${level.key}|${word}`)).join(" ")}`,
        `                set path ${fishQuote(child.key)}`,
      );
    }
  }
  lines.push(
    `        end`,
    `    end`,
    // printf, not echo: fish's echo reads a flag such as -n or -e as its own option.
    `    printf '%s\\n' "$path" $skip $flags`,
    `end`,
    ``,
    `function ${prefix}_at --description ${fishQuote(
      "Test whether a reading of the command line is at this subcommand path and the word at the cursor is not a value",
    )}`,
    `    for reading in c m`,
    `        set -l state (${prefix}_path $reading); or continue`,
    `        test "$state[1]" = "$argv[1]"; and test $state[2] = none; and return 0`,
    `    end`,
    `    return 1`,
    `end`,
    ``,
    `function ${prefix}_owns --description ${fishQuote("Test whether this subcommand path defines the flag at a reading's path")}`,
    `    for reading in c m`,
    `        set -l state (${prefix}_path $reading); or continue`,
    `        string match -q -- "$argv[1]|*" (${prefix}_definer "$state[1]" "$argv[2]"); and return 0`,
    `    end`,
    `    return 1`,
    `end`,
    ``,
    // A value commander requires is the word at the cursor even when it starts with -; one mri reads only when not.
    `function ${prefix}_value --description ${fishQuote(
      "Test whether the word at the cursor is, in a reading, the value of one of these flags this subcommand path defines",
    )}`,
    `    set -l cur (commandline -ct)`,
    `    for reading in c m`,
    `        set -l state (${prefix}_path $reading); or continue`,
    `        test $state[2] = value; or begin; test $state[2] = optional; and not string match -q -- '-*' "$cur"; end; or continue`,
    `        for flag in $state[3..-1]`,
    `            contains -- "$flag" $argv[2..-1]; and string match -q -- "$argv[1]|*" (${prefix}_definer "$state[1]" "$flag"); and return 0`,
    `        end`,
    `    end`,
    `    return 1`,
    `end`,
    ``,
    `function ${prefix}_ended --description ${fishQuote("Test whether a reading of the command line has passed a standalone --")}`,
    `    not ${prefix}_path c >/dev/null; or not ${prefix}_path m >/dev/null`,
    `end`,
    ``,
  );

  // Every line is gated on a function that fails once both readings pass a standalone --, so no flags, subcommands or
  // choices are offered there. Deliberately no unconditional `complete -c <name> -f` line: fish's default file
  // completion still applies after --, as bash's `complete -o default` does, and -F keeps it where only one reading has
  // passed one (-v-config --: commander reads -- as --config's value, mri as the end of the flags).
  const complete = (condition: string, parts: string[], description: string): string =>
    [
      `complete -c ${root.name} -n ${fishQuote(condition)}`,
      ...parts,
      ...(description === "" ? [] : [`-d ${fishQuote(description)}`]),
    ].join(" ");
  const at = (level: Level): string => (level.key === "" ? '""' : level.key);

  lines.push(complete(`${prefix}_ended`, ["-F"], ""));
  for (const level of levels) {
    for (const child of level.children) {
      for (const word of [child.name, ...child.aliases]) {
        lines.push(complete(`${prefix}_at ${at(level)}`, ["-f", `-a ${fishQuote(word)}`], child.description));
      }
    }
  }
  // A split flag (see splitFlags) gets one line per name gated on that name; one line gated on its first name
  // completes every name of any other flag.
  // The last letters of the old-style names at each level: its own, those it passes down, and those below it.
  type Ends = { own: Set<string>; passed: Set<string>; below: Set<string> };
  const ends = new Map<string, Ends>();
  for (const level of levels) {
    const names = level.ownFlags.flatMap((flag) => flagNames(flag).filter(isOldStyle).map((name) => ({ flag, last: name.slice(-1) })));
    const passed = names.filter(({ flag }) => flag.inherited);
    ends.set(level.key, { own: new Set(names.map(({ last }) => last)), passed: new Set(passed.map(({ last }) => last)), below: new Set() });
  }
  const endsAt = (key: string): Ends => ends.get(key) as Ends;
  // A child that redefines -x keeps the parent's -x from its own old-style names, and from those below it when its -x
  // passes down.
  const shortNames = (flags: Flag[]): Set<string> =>
    new Set(flags.flatMap((flag) => flagNames(flag)).filter((name) => !name.startsWith("--") && !isOldStyle(name)).map((name) => name.slice(1)));
  for (const level of [...levels].reverse()) {
    for (const child of level.children) {
      const atChild = shortNames(child.ownFlags);
      const belowChild = shortNames(child.ownFlags.filter((flag) => flag.inherited));
      [...endsAt(child.key).own].filter((last) => !atChild.has(last)).forEach((last) => endsAt(level.key).below.add(last));
      [...endsAt(child.key).below].filter((last) => !belowChild.has(last)).forEach((last) => endsAt(level.key).below.add(last));
    }
  }
  // A one-letter name of this flag that ends an old-style name in effect at some path where this flag is too: at its
  // level, passed down from an ancestor (at most three), or below it when the flag passes down.
  const endsOldStyle = (level: Level, flag: Flag, name: string): boolean => {
    const last = name.slice(1);
    return (
      !name.startsWith("--") &&
      !isOldStyle(name) &&
      (endsAt(level.key).own.has(last) ||
        (flag.inherited && endsAt(level.key).below.has(last)) ||
        level.path.some((_, depth) => endsAt(level.path.slice(0, depth).join("/")).passed.has(last)))
    );
  };
  for (const level of levels) {
    for (const flag of level.ownFlags) {
      // A flag line holds while this level's definition is the one in effect at the command line's path.
      // A flag with a name that ends an old-style name (see below) also gets a line per name.
      const groups =
        split.has(flag) || flagNames(flag).some((name) => endsOldStyle(level, flag, name))
          ? flagNames(flag).map((name) => [name])
          : [flagNames(flag)];
      const choices = flag.choices.length > 0 ? [`-a ${fishQuote(flag.choices.join(" "))}`] : [];
      // The flag's choices, or files when it has none.
      const values = choices.length > 0 ? ["-f", ...choices] : ["-F"];
      for (const names of groups) {
        const parts = names.map((name) =>
          name.startsWith("--") ? `-l ${fishQuote(name.slice(2))}` : `${isOldStyle(name) ? "-o" : "-s"} ${fishQuote(name.slice(1))}`,
        );
        // -r (-x is -r -f) reads the next word as a required value, and fish then offers that flag's values alone and
        // no group running past it (-fv). After a group whose last letter fish reads as such a flag, commander may read
        // a declared old-style name instead (-vop: -v -op, where fish and mri read -v -o -p), so a one-letter name that
        // ends an old-style name at a path it shares gets no -r on its own line, and the value line offers both; there
        // fish may offer a group running past it. A flag whose value may be left out has no
        // -r either, so a following word that starts with - completes as a flag; without -r fish offers the values in
        // --name=value and -nvalue form and after an old-style name, and the value line after a separate flag or a group.
        if (flag.value === "value" && !names.some((name) => endsOldStyle(level, flag, name))) {
          parts.push(...(choices.length > 0 ? ["-x", ...choices] : ["-r", "-F"]));
        } else if (flag.value !== "none") {
          parts.push(...values);
        }
        lines.push(complete(`${prefix}_owns ${at(level)} ${names[0]}`, parts, flag.description));
        if (flag.value !== "none") {
          lines.push(complete(`${prefix}_value ${at(level)} ${names.join(" ")}`, values, flag.description));
        }
      }
    }
  }
  lines.push(``);
  return lines.join("\n");
}

/**
 * Renders the completion script for one shell. Names outside the grammar, duplicates and commands below the third
 * level are left out of the script and listed in `skipped`; a command whose name is outside the grammar is completed
 * under its first usable alias. A spec nested more than 32 commands deep once repeats are cut, or that would
 * list more than 100,000 `skipped` entries, throws `CLIFN_COMPLETION_INVALID_SPEC` (see `CompletionSkip`).
 */
export function renderCompletion(spec: CompletionSpec, shell: CompletionShell): CompletionResult {
  assertShell(shell);
  const { root, skipped } = normalizeSpec(spec);
  const script = shell === "bash" ? renderBash(root) : shell === "zsh" ? renderZsh(root) : renderFish(root);
  return { script, skipped };
}

/** The lines that tell a user where to put the script. Nothing is written. */
export function completionInstructions(
  name: string,
  shell: CompletionShell,
  options: CompletionInstructionsOptions = {},
): string[] {
  assertProgramName(name);
  assertShell(shell);
  const command = options.command ?? `${name} completion ${shell}`;
  switch (shell) {
    case "bash":
      return [
        `To load ${name} completions in every new bash shell (with bash-completion 2), save the script:`,
        `  mkdir -p ~/.local/share/bash-completion/completions`,
        `  ${command} > ~/.local/share/bash-completion/completions/${name}`,
        `Or source it from ~/.bashrc:`,
        `  eval "$(${command})"`,
      ];
    case "zsh": {
      const file = zshAutoloadName(name);
      const why = file === `_${name}` ? "" : ` (not _${name}, which would replace zsh's own _${name})`;
      return [
        `To load ${name} completions in zsh, save the script as ${file}${why} in a directory on your fpath:`,
        `  mkdir -p ~/.zfunc`,
        `  ${command} > ~/.zfunc/${file}`,
        `Then add these lines to ~/.zshrc, before any existing compinit call, and start a new shell:`,
        `  fpath=(~/.zfunc $fpath)`,
        `  autoload -Uz compinit && compinit`,
      ];
    }
    case "fish":
      return [
        `To load ${name} completions in fish, save the script:`,
        `  mkdir -p ~/.config/fish/completions`,
        `  ${command} > ~/.config/fish/completions/${name}.fish`,
      ];
  }
}
