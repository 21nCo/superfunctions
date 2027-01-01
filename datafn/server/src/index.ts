export {
  DATAFN_REQUEST_ACTIONS,
  DATAFN_REQUEST_PROTOCOL_VERSION,
  DATAFN_REQUEST_PROTOCOL_VERSIONS,
  DATAFN_STRUCTURAL_SELECTOR_POSITIONS,
  collectStructuralResourceSelectors,
  extractStructuralResourceSelectors,
  isDatafnRequestAction,
  parseDatafnRequest,
} from "@datafn/core";
export type {
  DatafnRequestAction,
  DatafnRequestProtocolVersion,
  DatafnResourceSelector,
  ParsedDatafnMutation,
  ParsedDatafnQuery,
  ParsedDatafnRequest,
  ParsedDatafnTransactStep,
  StructuralResourceSelection,
} from "@datafn/core";

// Re-export server factory and types
export { datafn } from "./app.js";
export type { DatafnApp, DatafnAppConfig, DatafnAppServerConfig } from "./app.js";
export { createDatafnServer } from "./server.js";
export { DatafnExecutorError } from "./executor.js";
export type { DatafnExecutor, DatafnExecutorAction } from "./executor.js";
export type {
  DatafnRouteHeaderEntries,
  DatafnRouteHeaderInput,
  DatafnRouteHeaders,
  DatafnRouteHookInput,
  DatafnRouteHooks,
  DatafnRouteResponseHook,
  DatafnPluginAuthorizationInput,
  DatafnPluginAuthorizationResult,
  DatafnComposableRoute,
  DatafnPluginRoutePlacement,
  DatafnPluginRoutePlacementResult,
  DatafnAuthorizationResult,
  DatafnServerComposablePlugin,
  DatafnServerConfig,
  DatafnServer,
} from "./server.js";
export type { DatafnKvKeyAllowlist } from "./kv-key-access.js";
export type { RateLimitConfig } from "./core-types.js";
export type { DatafnRevisionsConfig } from "./execution/revisions.js";
export type {
  DataFnAction,
  DataFnAuthorizationDeniedEvent,
  DataFnAuthorizationDeniedMetadata,
  DataFnEvent,
  DataFnEventMap,
  DataFnEventType,
  DataFnPayloadRejectedEvent,
  DataFnPayloadRejectedMetadata,
  DataFnRateLimitedEvent,
  DataFnRateLimitedMetadata,
  DataFnRateLimitNearEvent,
  DataFnRateLimitNearMetadata,
  DataFnRequestEventMetadata,
  DataFnRequestFailedEvent,
  DataFnRequestFailedMetadata,
  DataFnRetentionPruneFailedEvent,
  DataFnRetentionPruneFailedMetadata,
  DataFnRetentionPrunedEvent,
  DataFnRetentionPrunedMetadata,
  DataFnNamespaceErasedEvent,
  DataFnNamespaceErasedMetadata,
} from "./events.js";
export {
  createDatafnPublicLinksPlugin,
  withDatafnPublicLinksSchema,
  readDatafnPublicLinkToken,
  resolveDatafnPublicLink,
  DatafnPublicLinkInputError,
} from "./plugins/public-links.js";
export type {
  CreateDatafnPublicLinkInput,
  DatafnPublicLinkAuthorizationInput,
  DatafnPublicLinkGrant,
  DatafnPublicLinkPrincipal,
  DatafnPublicLinkRecord,
  DatafnPublicLinksPlugin,
  DatafnPublicLinksPluginConfig,
  DatafnPublicLinkShareLevel,
  DatafnPublicLinkShareScope,
} from "./plugins/public-links.js";
export {
  createDatafnMultiRegionPlugin,
  datafnMultiRegionPlugin,
} from "./plugins/multi-region.js";
export type {
  DatafnMultiRegionDirectory,
  DatafnMultiRegionPluginConfig,
  DatafnMultiRegionRuntimeConfig,
  DatafnPermissionDirectoryGrant,
  DatafnGatewayCellRegistry,
  DatafnGatewayDispatcher,
  DatafnGatewayRouter,
  DatafnGatewayRouterConfig,
  DatafnNamespaceMigrationContext,
  DatafnNamespaceMigrationHooks,
  DatafnNamespaceMigrationState,
  DatafnNamespacePlacement,
  DatafnPlacementDirectoryAdapter,
  DatafnPlacementRuntimeConfig,
  DatafnPlacementState,
  DatafnRoutingAssertionClaims,
  DatafnRoutingAssertionSigner,
  DatafnRoutingAssertionVerifier,
  DatafnRoutingReplayStore,
  DatafnRoutingEvent,
  DatafnRoutingEventType,
} from "./plugins/multi-region.js";
export {
  DATAFN_MULTI_REGION_CAPABILITY,
  DATAFN_ROUTING_ASSERTION_HEADER,
  DATAFN_ROUTING_INTERNAL_HEADERS,
  DatafnRoutingError,
  claimDatafnNamespacePlacement,
  createConditionalKvDatafnPlacementDirectory,
  createDatafnGatewayRouter,
  createDatafnHmacRoutingAssertions,
  createMemoryDatafnPlacementDirectory,
  createMemoryDatafnRoutingReplayStore,
  migrateDatafnNamespace,
  validateDatafnRoutingBodyLimit,
  validateDatafnPlacement,
  withDatafnRoutingAssertion,
} from "./plugins/multi-region.js";
export type {
  DatafnPlacementConstraint,
  DatafnPlacementConstraintContext,
  DatafnPlacementDecision,
  DatafnPlacementDecisionSource,
  DatafnPlacementLocation,
  DatafnPlacementRankingInput,
  DatafnPlacementRegionCandidate,
  DatafnPlacementSelectionInput,
} from "./placement-policy.js";
export {
  rankDatafnPlacementRegions,
  readDatafnCloudflarePlacementLocation,
  selectDatafnPlacementRegion,
} from "./placement-policy.js";
export {
  DatafnNamespaceStorageError,
  POSTGRES_NAMESPACE_STORAGE_CATALOG_SQL,
  POSTGRES_NAMESPACE_STORAGE_INDEX_SQL,
  assertInternalNamespaceStorageMetadataComplete,
  composeNamespaceStoragePlan,
  drainNamespaceStorage,
  inspectPostgresNamespaceStorage,
  namespacedInternalTableRoles,
  quotePostgresIdentifier,
  resolveNamespaceStoragePlan,
  selectNamespaceStorageEntries,
} from "./namespace-storage.js";
export type {
  ApplicationNamespaceStorageEntry,
  DatafnNamespaceStorageErrorCode,
  NamespaceStorageCatalog,
  NamespaceStorageCatalogRelation,
  NamespaceStorageEntry,
  NamespaceStoragePlan,
  PostgresNamespaceStorageQuery,
} from "./namespace-storage.js";
export { DatafnNamespaceEraseError } from "./namespace-erase.js";
export type {
  DatafnNamespaceEraseErrorCode,
  DatafnNamespaceEraseOptions,
  DatafnNamespaceEraseResult,
} from "./namespace-erase.js";
// Durable commit events: transactional delete capture and sealed delivery
export {
  COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE,
  COMMIT_EVENTS_UNAVAILABLE_MESSAGE,
  commitEventNamespaceKey,
  DatafnCommitEventsError,
  datafnCommitEventsPlugin,
  ensureCommitEventTables,
  takeCommitEventFence,
} from "./execution/commit-events.js";
export type {
  CommitDeleteContext,
  CommitEventInput,
  CommitEventJson,
  DatafnCommitEventsConfig,
  DatafnCommitEventsErrorCode,
  DatafnCommitEventsPlugin,
} from "./execution/commit-events.js";
export {
  createCommitEventDrainer,
  drainCommitEvents,
  MAX_COMMIT_EVENT_DELAY_MS,
} from "./execution/commit-event-delivery.js";
export type {
  CommitEventDrainer,
  DatafnAuthorizedCommitEvent,
  DatafnCommitEvent,
  DatafnCommitEventDecision,
  DrainCommitEventsOptions,
  DrainCommitEventsResult,
} from "./execution/commit-event-delivery.js";
export { MIN_COMMIT_EVENT_SECRET_LENGTH } from "./execution/commit-event-seal.js";

export { drainNamespacePermissionDirectoryOutbox } from "./execution/mutation/permission-directory-outbox.js";

export type {
  PolicySearchCandidate,
  PolicySearchRequest,
  SearchMode,
  SearchPolicyCapabilities,
  SearchProvider,
} from "./search-provider.js";
export type { SearchPolicy, SearchSourcePolicy } from "./execution/search/search-policy.js";

// Re-export status types
export type { StatusResult } from "./routes/status.js";

// Re-export cross-resource search types
export type { SearchResult, SearchResultItem, CrossResourceSearchParams } from "./execution/search/cross-resource.js";

// Re-export sequence store types for secondary database support
export type {
  SequenceStore,
  SequenceStorePolicy,
} from "./execution/sync/sequence-store.js";
export {
  createSequenceStore,
  AtomicSequenceStore,
  DatabaseSequenceStore,
  ChainedSequenceStore,
} from "./execution/sync/sequence-store.js";

// Re-export inherited-inactivity recompute (one-shot backfill for existing rows)
export {
  recomputeAncestorInactive,
  recomputeAncestorInactiveAll,
  ancestorInactiveResources,
} from "./execution/migration/ancestor-inactive.js";
export type {
  AncestorInactiveCursor,
  RecomputeAncestorInactiveOptions,
  RecomputeAncestorInactiveResult,
  RecomputeAncestorInactiveAllResult,
} from "./execution/migration/ancestor-inactive.js";
export { resolveQualifiedGrantRecipient } from "./execution/auth/principal-resolver.js";
export type { QualifiedGrantRecipient } from "./execution/auth/principal-resolver.js";
export {
  ADD_GRANT_IDENTITY_SQL,
  ADD_GRANT_INCARNATION_SQL,
  classifyLegacyGrantIdentities,
  readLegacyGrantClassification,
  readStoredLegacyGrantClassification,
} from "./execution/migration/grant-identity.js";
export type {
  ClassifyLegacyGrantIdentitiesOptions,
  LegacyGrantClassification,
  LegacyGrantClassificationResult,
  QualifiedRecordGrantIdentity,
  ReadLegacyGrantClassificationOptions,
  ReadStoredLegacyGrantClassificationOptions,
} from "./execution/migration/grant-identity.js";
export * from "./regional-tickets.js";
