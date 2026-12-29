export type LintAdoption = string | { fn: string; paths?: string[] };

export type LintDecline = { reason: string; issue?: string } | { reason?: string; issue: string };

export interface LintException {
  rule: string;
  paths: string[];
  issue: string;
  /** Expiry date in YYYY-MM-DD form. */
  expires?: string;
}

const severities = ['error', 'warn', 'info', 'off'] as const;
const ratchetScopes = ['adopted', 'all'] as const;

export type LintSeverity = typeof severities[number];

export interface LintConfig {
  adopt?: LintAdoption[];
  decline?: Record<string, LintDecline>;
  scopes?: Record<string, string[]>;
  adapterDirs?: string[];
  allow?: Record<string, string[]>;
  exceptions?: LintException[];
  rules?: Record<string, LintSeverity>;
  ratchet?: { scope?: typeof ratchetScopes[number]; baseline?: string };
  versionLag?: { maxMinorsBehind?: number; ignore?: string[] };
  packs?: string[];
}

export interface LintConfigError {
  /** JSON Pointer relative to the full config (for example, /lint/adopt/0). */
  path: string;
  message: string;
}

type Validator = (value: unknown, path: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function pointer(path: string, key: string): string {
  return `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

function ownValue(input: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(input, key) ? input[key] : undefined;
}

function isDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/** Validate the optional lint value as read from superfunctions.config. */
export function validateLintConfig(value: unknown): LintConfigError[] {
  const errors: LintConfigError[] = [];
  if (value === undefined) return errors;

  function check(test: (value: unknown) => boolean, message: string): Validator {
    return (input, path) => {
      if (!test(input)) errors.push({ path, message });
    };
  }

  function array(item: Validator): Validator {
    return (input, path) => {
      if (!Array.isArray(input)) {
        errors.push({ path, message: 'Expected an array.' });
        return;
      }
      for (let index = 0; index < input.length; index++) {
        item(input[index], `${path}/${index}`);
      }
    };
  }

  function record(entries: (input: Record<string, unknown>, path: string) => void): Validator {
    return (input, path) => {
      if (isRecord(input)) entries(input, path);
      else errors.push({ path, message: 'Expected an object.' });
    };
  }

  function dictionary(entry: Validator): Validator {
    return record((input, path) => {
      for (const [key, item] of Object.entries(input)) entry(item, pointer(path, key));
    });
  }

  function object(fields: Record<string, Validator>, required: readonly string[] = []): Validator {
    return record((input, path) => {
      for (const key of Object.keys(input)) {
        if (!Object.hasOwn(fields, key)) {
          errors.push({ path: pointer(path, key), message: `Unknown key "${key}".` });
        }
      }
      for (const [key, validate] of Object.entries(fields)) {
        const item = ownValue(input, key);
        if (item !== undefined || required.includes(key)) validate(item, pointer(path, key));
      }
    });
  }

  function oneOf(options: readonly string[]): Validator {
    return check(input => typeof input === 'string' && options.includes(input), `Expected one of: ${options.join(', ')}.`);
  }

  const string = check(input => typeof input === 'string' && input.trim().length > 0, 'Expected a non-empty string.');
  const strings = array(string);
  const issue = check(input => typeof input === 'string' && /^[A-Z][A-Z0-9]+-\d+$/.test(input), 'Expected an issue key such as SFNS-357.');
  const scopedAdoption = object({ fn: string, paths: strings }, ['fn']);
  const decline = object({ reason: string, issue });

  const lint = object({
    adopt: array((item, path) => (typeof item === 'string' ? string : scopedAdoption)(item, path)),
    decline: dictionary((item, path) => {
      decline(item, path);
      if (isRecord(item) && ownValue(item, 'reason') === undefined && ownValue(item, 'issue') === undefined) {
        errors.push({ path, message: 'Expected a reason or an issue key.' });
      }
    }),
    scopes: dictionary(strings),
    adapterDirs: strings,
    allow: dictionary(strings),
    exceptions: array(object({
      rule: string,
      paths: strings,
      issue,
      expires: check(isDate, 'Expected a date in YYYY-MM-DD form.'),
    }, ['rule', 'paths', 'issue'])),
    rules: dictionary(oneOf(severities)),
    ratchet: object({ scope: oneOf(ratchetScopes), baseline: string }),
    versionLag: object({
      maxMinorsBehind: check(input => typeof input === 'number' && Number.isSafeInteger(input) && input >= 0, 'Expected a non-negative integer.'),
      ignore: strings,
    }),
    packs: strings,
  });
  lint(value, '/lint');
  return errors;
}
