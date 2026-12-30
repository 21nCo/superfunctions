export type DatafnSignalCacheOptions = {
  idleTtlMs?: number;
  keepAlive?: boolean;
  /**
   * How long (ms) a successful read stays fresh. A reader that returns within
   * this time gets the cached result without a new request, unless this
   * client wrote anything since. Changes made on another device may stay unseen
   * until the time passes. Should not exceed `idleTtlMs`, after which a signal
   * without subscribers is dropped. Default: 0, which changes nothing: table
   * and relation signals re-read on every return, batch signals after writes.
   */
  staleTimeMs?: number;
};

export type DatafnSignalOptions = {
  disableOptimistic?: boolean;
  cache?: DatafnSignalCacheOptions;
};
