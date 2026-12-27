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
 * Names the timezone each period of a query, or of a batch, is read in: the
 * clause's own, else the configured one, else UTC, with "user" resolved at the
 * period's instant. A date given as text becomes the instant this device reads
 * in it. Works on a copy; ranges and groupings stay as they are.
 */
export function nameQueryTimezones<T>(query: T, config: DatafnTemporalConfig): T {
  if (Array.isArray(query)) {
    return query.map((entry) => nameQueryTimezones(entry, config)) as T;
  }
  if (!unnamedPeriods(query).length) return query;

  const { temporal, resource } = query as Record<string, unknown>;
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
      ? temporal.map(nameTimezone)
      : nameTimezone(temporal as DatafnTemporalClause),
  };
}

/** Whether nameQueryTimezones() resolves "user" for the query or one of a batch. */
export function readsUserTimezone(query: unknown, config: DatafnTemporalConfig): boolean {
  if (Array.isArray(query)) return query.some((entry) => readsUserTimezone(entry, config));
  return unnamedPeriods(query).some((clause) => periodTimezone(clause, config) === "user");
}

function unnamedPeriods(query: unknown): DatafnTemporalClause[] {
  return getTemporalClauses(query ?? {}).filter(isUnnamedPeriod);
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
