export type DatafnSignalCacheOptions = {
  idleTtlMs?: number;
  keepAlive?: boolean;
  /**
   * How long (ms) a successful read stays fresh. A reader that returns within
   * this time gets the cached result without a new request, unless a local
   * write may have changed it. Changes made on another device are not seen
   * until the time passes or a sync brings them in. Must not exceed
   * `idleTtlMs`, after which the cached result is dropped. Default: 0, which
   * re-reads on every return.
   */
  staleTimeMs?: number;
};

export type DatafnSignalOptions = {
  disableOptimistic?: boolean;
  cache?: DatafnSignalCacheOptions;
};
