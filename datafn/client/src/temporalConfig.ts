import {
  createTimezoneResolver,
  getTemporalClauses,
  resolveTemporalInputMs,
  type DatafnTemporalClause,
  type DatafnTemporalConfig,
  type DatafnTimezoneChangeRecord,
} from "@datafn/core";

export type DatafnClientTemporalConfig = DatafnTemporalConfig & {
  detectTimezone?: () => string | undefined;
};

export function createClientTemporalConfig(
  temporal: DatafnClientTemporalConfig | undefined,
  timezoneChanges: readonly Partial<DatafnTimezoneChangeRecord>[] = [],
): DatafnTemporalConfig {
  const registryTimezoneResolver = createTimezoneResolver(timezoneChanges, {
    defaultTimezone: () => resolveTemporalFallbackTimezone(temporal),
  });

  return {
    ...temporal,
    timezoneResolver: (input) => {
      const configuredTimezone = normalizeUserTimezoneAlias(
        temporal?.timezoneResolver?.(input),
      );
      return (
        configuredTimezone ??
        registryTimezoneResolver(input) ??
        resolveConfiguredTimezone(temporal) ??
        resolveDetectedTimezone(temporal) ??
        "UTC"
      );
    },
  };
}

/**
 * The timezones the periods and groupings of a query, or of a batch, are read
 * in, with the instants this device reads in its dates given as text. Undefined
 * when a timezone is the user's and `changes` are not known yet.
 */
export function queryTimezoneKey(
  query: unknown,
  temporal: DatafnClientTemporalConfig = {},
  changes?: readonly DatafnTimezoneChangeRecord[],
): string | undefined {
  try {
    const queries = (Array.isArray(query) ? query : [query]).map((entry) => entry ?? {});
    const clauses = queries.flatMap(getTemporalClauses);
    if (!clauses.length) return "";
    const groups = clauses.filter(({ groupBy }) => groupBy);
    const isUserGroup = groups.some((clause) => periodTimezone(clause, temporal) === "user");
    if (!changes && (isUserGroup || readsUserTimezone(queries, temporal))) return undefined;

    const config = createClientTemporalConfig(temporal, changes);
    return JSON.stringify([
      nameQueryTimezones(queries, config).flatMap(getTemporalClauses).map(({ timezone }) => timezone),
      groups.map((clause) => periodTimezone(clause, temporal)),
      // Only dates the caller gave: the current time would change the key on each read.
      clauses.map(({ period, range }) =>
        [period?.at, range?.start, range?.end].map((date) => instantOfText(date).at)),
      // Each group is cut in the timezone of its own time. The app's resolver is
      // left out: it may need the record, which only the grouping itself has.
      isUserGroup && [
        changes!.map(({ effectiveFrom, timezone }) => [effectiveFrom, timezone]),
        fallbackTimezoneKey(temporal),
      ],
    ]);
  } catch {
    // The read of the query reports the error.
    return "failed";
  }
}

/**
 * Names the timezone each period of a query, or of a batch, is read in: the
 * clause's own, else the configured one, else UTC, with "user" resolved at the
 * period's instant. A date given as text becomes the instant this device reads
 * in it. A week, also of a grouping, gets the configured first day unless it
 * has its own. Works on a copy; the rest of ranges and groupings stays as it is.
 */
export function nameQueryTimezones<T>(query: T, config: DatafnTemporalConfig): T {
  if (Array.isArray(query)) {
    return query.map((entry) => nameQueryTimezones(entry, config)) as T;
  }
  const lacksWeekStart = (clause: DatafnTemporalClause): boolean =>
    config.weekStartsOn !== undefined &&
    typeof clause?.field === "string" &&
    clause.weekStartsOn === undefined &&
    (clause.period?.scale === "week" || clause.groupBy?.scale === "week");
  if (!getTemporalClauses(query ?? {}).some((clause) => isUnnamedPeriod(clause) || lacksWeekStart(clause))) {
    return query;
  }

  const { temporal, resource } = query as Record<string, unknown>;
  const nameClause = (clause: DatafnTemporalClause): DatafnTemporalClause =>
    nameTimezone(lacksWeekStart(clause) ? { ...clause, weekStartsOn: config.weekStartsOn } : clause);
  const nameTimezone = (clause: DatafnTemporalClause): DatafnTemporalClause => {
    if (!isUnnamedPeriod(clause)) return clause;
    const { at, scale } = clause.period;
    let timezone = periodTimezone(clause, config);
    if (timezone === "user") {
      timezone =
        config.timezoneResolver?.({
          instant: resolveTemporalInputMs(at ?? Date.now()),
          field: clause.field,
          resource: typeof resource === "string" ? resource : undefined,
          scale,
        }) || configuredTimezone(config);
    }
    return { ...clause, timezone, period: { ...clause.period, ...instantOfText(at) } };
  };
  return {
    ...query,
    temporal: Array.isArray(temporal)
      ? temporal.map(nameClause)
      : nameClause(temporal as DatafnTemporalClause),
  };
}

/** Whether nameQueryTimezones() resolves "user" for the query or one of a batch. */
export function readsUserTimezone(query: unknown, config: DatafnTemporalConfig): boolean {
  if (Array.isArray(query)) return query.some((entry) => readsUserTimezone(entry, config));
  return unnamedPeriods(query).some((clause) => periodTimezone(clause, config) === "user");
}

/** Whether a query with these dates waits for the timezone changes before it is sent to the server. */
export function waitsForTimezoneChanges(query: unknown, temporal?: DatafnClientTemporalConfig): boolean {
  try {
    return !!temporal && readsUserTimezone(query, temporal);
  } catch {
    return false;
  }
}

/** The timezone of dates before the first change. An error here is not yet one of the query: the changes may cover all dates. */
function fallbackTimezoneKey(temporal: DatafnClientTemporalConfig): string | undefined {
  try {
    return resolveTemporalFallbackTimezone(temporal);
  } catch {
    return "failed";
  }
}

function unnamedPeriods(query: unknown): DatafnTemporalClause[] {
  return getTemporalClauses(query ?? {}).filter(isUnnamedPeriod);
}

/**
 * Whether a query groups by the user's timezone with the app's own function.
 * That function may answer differently at any time, and may need the record, so
 * no key can tell whether a result still holds.
 */
export function groupsByAppTimezone(query: unknown, temporal: DatafnTemporalConfig | undefined): boolean {
  if (!temporal?.timezoneResolver) return false;
  try {
    return getTemporalClauses(query ?? {}).some((clause) =>
      clause.groupBy !== undefined && periodTimezone(clause, temporal) === "user");
  } catch {
    // The read of the query reports the error.
    return true;
  }
}

function periodTimezone(clause: DatafnTemporalClause, config: DatafnTemporalConfig): string {
  return (clause.timezone ?? configuredTimezone(config)) || "user";
}

function configuredTimezone({ timezone }: DatafnTemporalConfig): string {
  return (typeof timezone === "function" ? timezone() : timezone) || "UTC";
}

function isUnnamedPeriod(
  clause: DatafnTemporalClause,
): clause is DatafnTemporalClause & Required<Pick<DatafnTemporalClause, "period">> {
  if (typeof clause?.field !== "string" || !clause.period || clause.range || clause.groupBy) return false;
  // Any other timezone or instant is for the validation of the query to refuse.
  if (clause.timezone !== undefined && clause.timezone !== "" && clause.timezone !== "user") return false;
  const { at } = clause.period;
  return at == null || typeof at === "string" || typeof at === "number" || at instanceof Date;
}

/** Text without an offset means another instant on a device in another timezone. */
function instantOfText(at: unknown): { at?: string } {
  if (typeof at !== "string") return {};
  const instant = new Date(resolveTemporalInputMs(at));
  return Number.isNaN(instant.getTime()) ? {} : { at: instant.toISOString() };
}

function resolveTemporalFallbackTimezone(
  temporal: DatafnClientTemporalConfig | undefined,
): string | undefined {
  return (
    resolveDetectedTimezone(temporal) ??
    resolveConfiguredTimezone(temporal) ??
    "UTC"
  );
}

function resolveConfiguredTimezone(
  temporal: DatafnClientTemporalConfig | undefined,
): string | undefined {
  const timezone =
    typeof temporal?.timezone === "function"
      ? temporal.timezone()
      : temporal?.timezone;
  return normalizeUserTimezoneAlias(timezone);
}

function resolveDetectedTimezone(
  temporal: DatafnClientTemporalConfig | undefined,
): string | undefined {
  const detected = temporal?.detectTimezone?.();
  if (detected) return detected;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function normalizeUserTimezoneAlias(timezone: string | undefined): string | undefined {
  return timezone && timezone !== "user" ? timezone : undefined;
}
