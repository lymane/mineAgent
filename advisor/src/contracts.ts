/**
 * Core data contracts for MineAgent advisor.
 * Upper layers (BOM, quest planner, MCP tools) depend ONLY on GameDataSource,
 * never directly on AIM or any concrete mod bridge.
 */

export type Capability =
  | "player.state"
  | "player.equipment"
  | "recipes.query"
  | "storage.snapshot"
  | "storage.nearby"
  | "storage.regions"
  | "storage.ae2"
  | "storage.rs"
  | "storage.patterns"
  | "storage.crafting_jobs"
  | "storage.pattern_outputter"
  | "quests.progress"
  | "quests.private"
  | "world.inspect_block"
  | "world.inspect_area"
  | "world.observe_diff"
  | "world.run_command"
  | "ui.jei_bookmark"
  | "ui.highlight"
  | "ui.map_overlay"
  | "ui.map_import";

export type DataSourceKind = "mock" | "aim_mcp" | "native_bridge";

export type RecipeCoverage = "standard_only" | "partial_modded" | "full_snapshot";

export interface EnvelopeMeta {
  worldId: string;
  sessionId: string;
  dataRevision: number;
  source: DataSourceKind;
  sampledAt: string; // ISO-8601
}

export interface DataEnvelope<T> extends EnvelopeMeta {
  data: T;
}

export interface ModInfo {
  id: string;
  version: string;
}

export interface WorldIdentity {
  instancePath: string;
  savePath: string;
  displayName: string;
  /** Optional stable fingerprint (e.g. world seed + dir creation time) to detect same-path world recreation. */
  saveFingerprint?: string;
  /** Distinguish per-load session from persistent save identity. */
  isSingleplayer: boolean;
  openToLan: boolean;
}

export type WorldPathKey = Pick<WorldIdentity, "instancePath" | "savePath" | "saveFingerprint">;

export interface DimensionBounds {
  id: string;
  minY: number;
  maxY: number;
}

export interface PackProfile {
  world: WorldIdentity;
  mcVersion: string;
  loader: "neoforge" | "fabric" | "forge" | "unknown";
  loaderVersion: string;
  mods: ModInfo[];
  capabilities: Capability[];
  dimensions?: DimensionBounds[];
  coverage: {
    recipes: RecipeCoverage;
    notes?: string[];
  };
  activeSession?: PlayLogLiveSessionInfo;
  playLog?: PlayLogProfileSummary;
}

export type PlayLogTimingPolicy = "exclude_singleplayer_pause";
export type PlayLogSessionStatus = "active" | "pending_summary" | "saved" | "skipped";
export type PlayLogExitKind = "normal_exit" | "abnormal_exit";

export interface PlayLogLiveSessionInfo {
  startedAt: string;
  timingPolicy: PlayLogTimingPolicy;
  wallDurationSeconds: number;
  activePlaySeconds: number;
  pausedSeconds: number;
  paused?: boolean;
  sessionsDir?: string;
}

export interface PlayLogProfileSummary {
  pendingSummaryCount: number;
  pendingSessionIds: string[];
  latestSavedSessionId?: string;
  latestSavedAt?: string;
}

export interface PlayLogQuestItem {
  id: string;
  title: string;
  chapter: string;
}

export interface PlayLogQuestProgress {
  available: boolean;
  teamId?: string;
  teamName?: string;
  newlyCompleted: PlayLogQuestItem[];
  reopened?: PlayLogQuestItem[];
  totalCompletedCount?: number;
  totalQuestCount?: number;
  note?: string;
}

export interface PlayLogResolvedIssue {
  topic?: string;
  cause: string;
  resolution: string;
}

export interface PlayLogDraftNotes {
  completedItems: string[];
  issuesResolved: PlayLogResolvedIssue[];
  openIssues: string[];
  nextSteps: string[];
  updatedAt?: string;
}

export interface PlayLogSessionRecord {
  sessionId: string;
  worldId: string;
  status: PlayLogSessionStatus;
  exitKind?: PlayLogExitKind;
  endTimeUncertain: boolean;
  startedAt: string;
  lastHeartbeatAt?: string;
  endedAt: string | null;
  timingPolicy: PlayLogTimingPolicy;
  wallDurationSeconds: number | null;
  activePlaySeconds: number | null;
  pausedSeconds: number | null;
  serverTicksElapsed?: number;
  dataRevision?: number;
  questProgress?: PlayLogQuestProgress;
  draftNotes?: PlayLogDraftNotes;
  summary?: string;
  completedItems: string[];
  issuesResolved: PlayLogResolvedIssue[];
  openIssues: string[];
  nextSteps: string[];
  skipReason?: string;
  savedAt?: string;
  worldArchiveMarkdownLine?: string;
}

export interface BridgeSessionEventFile {
  schemaVersion: 1;
  sessionId: string;
  worldId?: string;
  instancePath?: string;
  saveFolder?: string;
  savePath?: string;
  displayName?: string;
  saveFingerprint?: string;
  mcVersion?: string;
  bridgeVersion?: string;
  openedToLan?: boolean;
  status: "active" | "ended_normal";
  startedAt: string;
  lastHeartbeatAt?: string;
  endedAt?: string | null;
  timingPolicy?: PlayLogTimingPolicy;
  wallDurationSeconds?: number | null;
  activePlaySeconds?: number | null;
  pausedSeconds?: number | null;
  serverTicksElapsed?: number;
  dataRevision?: number;
  questProgress?: PlayLogQuestProgress;
}

export interface WorldPlayLogArchive {
  schemaVersion: 1;
  worldId: string;
  instancePath: string;
  savePath: string;
  displayName: string;
  saveFingerprint?: string;
  revision: number;
  updatedAt: string;
  sessions: PlayLogSessionRecord[];
}

export interface PlayLogListInput {
  sessionId?: string;
  worldId?: string;
  status?: "all" | PlayLogSessionStatus;
  query?: string;
  limit?: number;
  order?: "newest_first" | "oldest_first";
}

export interface PlayLogListResult {
  worldId: string;
  revision: number;
  timingPolicy: PlayLogTimingPolicy;
  activeSession: PlayLogSessionRecord | null;
  pendingSummaries: PlayLogSessionRecord[];
  entries: PlayLogSessionRecord[];
  totalSavedCount: number;
  skippedCount: number;
  offlineMode?: boolean;
}

export interface PlayLogEditInput {
  sessionId?: string;
  worldId?: string;
  action: "note" | "save_summary" | "skip";
  targetSessionId?: string;
  mode?: "append" | "replace";
  expectedRevision?: number;
  summary?: string;
  completedItems?: string[];
  issuesResolved?: PlayLogResolvedIssue[];
  openIssues?: string[];
  nextSteps?: string[];
  questProgress?: PlayLogQuestProgress;
  overwriteExisting?: boolean;
  reason?: string;
}

export interface PlayLogEditResult {
  worldId: string;
  revision: number;
  action: "note" | "save_summary" | "skip";
  duplicate: boolean;
  session: PlayLogSessionRecord;
  worldArchiveMarkdownLine?: string;
  offlineMode?: boolean;
}

export interface ItemStack {
  itemId: string;
  count: number;
  displayName?: string;
  /** Data components that affect matching/equality (e.g. NBT/component hash). */
  componentsKey?: string;
}

export type EquipmentSlotName =
  | "mainhand"
  | "offhand"
  | "head"
  | "chest"
  | "legs"
  | "feet";

export interface ItemEnchantmentInfo {
  id: string;
  level: number;
}

export interface EquipmentItemInfo {
  itemId: string;
  count: number;
  displayName?: string;
  componentsKey?: string;
  damageable: boolean;
  unbreakable?: boolean;
  damage: number | null;
  maxDamage: number | null;
  remainingDurability: number | null;
  enchantments: ItemEnchantmentInfo[];
}

export interface EquipmentSlotSnapshot {
  slot: EquipmentSlotName;
  status: "empty" | "occupied" | "unreadable";
  item: EquipmentItemInfo | null;
  hotbarSlot?: number;
  referencesHotbarSlot?: boolean;
  reason?: string;
}

export interface PlayerEquipmentSnapshot {
  available: boolean;
  selectedHotbarSlot: number | null;
  slots: EquipmentSlotSnapshot[];
  reason?: string;
}

export interface BlockPos3 {
  x: number;
  y: number;
  z: number;
}

export interface BlockInspectInput {
  sessionId?: string;
  x?: number;
  y?: number;
  z?: number;
  dimension?: string;
  expectedBlockId?: string;
}

export interface BlockSlotItem {
  slot: number;
  itemId: string;
  count: number;
  displayName?: string;
  componentsKey?: string;
}

export interface BlockItemView {
  source: "double_chest" | "item_handler" | "vanilla_container";
  relation: "primary" | "deduplicated" | "unverified_distinct";
  canonicalId?: string;
  sides: string[];
  totalSlots: number;
  occupiedSlots: number;
  partial?: boolean;
  truncated?: boolean;
  items: ItemStack[];
  slots: BlockSlotItem[];
}

export interface BlockFluidTank {
  tank: number;
  fluidId: string | null;
  amount: number;
  capacity: number;
}

export interface BlockFluidView {
  source: "fluid_handler";
  relation: "primary" | "deduplicated" | "unverified_distinct";
  sides: string[];
  tanks: BlockFluidTank[];
}

export interface BlockEnergyView {
  source: "energy_storage";
  relation: "primary" | "deduplicated" | "unverified_distinct";
  sides: string[];
  stored: number;
  capacity: number;
  canExtract: boolean;
  canReceive: boolean;
}

export interface BlockMachineDetails {
  kind:
    | "furnace"
    | "blast_furnace"
    | "smoker"
    | "chest"
    | "double_chest"
    | "barrel"
    | "shulker_box"
    | "hopper"
    | "dispenser"
    | "dropper"
    | "lever"
    | "generic_container"
    | "generic_block"
    | "pattern_outputter";
  instanceId?: string;
  blankPatterns?: number;
  status?: string;
  batch?: PatternOutputterBatchStatus;
  facing?: string | null;
  powered?: boolean | null;
  attachFace?: string | null;
  lit?: boolean | null;
  input?: BlockSlotItem | null;
  fuel?: BlockSlotItem | null;
  output?: BlockSlotItem | null;
  outputFull?: boolean | null;
  burnTimeRemaining?: number | null;
  burnTimeTotal?: number | null;
  cookProgress?: number | null;
  cookTimeTotal?: number | null;
  chestType?: string | null;
  doubleChest?: {
    canonicalId: string;
    halves: BlockPos3[];
    partnerLoaded: boolean;
    partial: boolean;
    partnerSkippedReason?: string | null;
  };
  open?: boolean | null;
  enabled?: boolean | null;
  redstoneLocked?: boolean | null;
  transferCooldown?: number | null;
  triggered?: boolean | null;
  notes?: string[];
}

export interface BlockInspectResult {
  targetSource: "crosshair" | "coordinates";
  targetFound: boolean;
  reason: string | null;
  message: string | null;
  dimension: string | null;
  position: BlockPos3 | null;
  face?: string | null;
  sameDimension?: boolean;
  distance?: number | null;
  loaded: boolean;
  blockId: string | null;
  blockName?: string;
  hasBlockEntity?: boolean;
  resampled?: boolean;
  previousBlockId?: string | null;
  skipped?: boolean;
  skipReason?: string;
  capabilities: Array<"items" | "fluids" | "energy">;
  itemViews: BlockItemView[];
  fluidViews: BlockFluidView[];
  energyViews: BlockEnergyView[];
  machine: BlockMachineDetails | null;
  ae2?: Record<string, unknown>;
  warnings?: string[];
}

export interface PlayerContext {
  playerUuid: string;
  playerName: string;
  dimension: string;
  position: { x: number; y: number; z: number };
  mainHand: ItemStack | null;
  lookingAt: {
    blockId: string;
    x: number;
    y: number;
    z: number;
    face?: string;
    dimension?: string;
  } | null;
  gamePaused: boolean;
  equipment?: PlayerEquipmentSnapshot;
}

export interface RecipeIngredient {
  /** Either a concrete itemId or a tag such as "#c:ingots/iron". */
  itemId?: string;
  tag?: string;
  candidates: string[];
  amount: number;
  componentsKey?: string;
  /** Catalyst is required to run the recipe but not consumed. */
  catalyst?: boolean;
}

export interface RecipeOutput {
  itemId: string;
  amount: number;
  componentsKey?: string;
  /** 0..1 probability; omitted or 1 means guaranteed output. */
  chance?: number;
}

export interface RecipeRecord {
  recipeId: string;
  process: string; // e.g. "minecraft:crafting_shaped", "create:pressing"
  machine?: string;
  inputs: RecipeIngredient[];
  outputs: RecipeOutput[];
  /** Where this recipe came from, e.g. "runtime:RecipeManager", "kubejs/server_scripts/plates.js". */
  source: string;
  sourceNotes?: string;
  /** True when recipe structure could not be fully parsed. */
  incomplete?: boolean;
}

export interface RecipeQueryInput {
  sessionId?: string;
  dataRevision?: number;
  itemKey?: string; // itemId or localized name query
  cursor?: string;
  limit?: number;
}

export interface RecipeQueryResult {
  items: RecipeRecord[];
  nextCursor: string | null;
  coverage: RecipeCoverage;
  unparsedCount: number;
}

export const KNOWN_INVENTORY_SCOPES = [
  "player_inventory",
  "nearby",
  "regions",
  "base_chests",
  "containers",
  "ae2_network",
  "storage_network",
  "rs_network",
  "backpacks",
] as const;

export type KnownInventoryScope = (typeof KNOWN_INVENTORY_SCOPES)[number];

export interface InventoryQueryOptions {
  itemId?: string;
  componentsKey?: string;
  query?: string;
  radiusXZ?: number;
  radiusY?: number;
  regionIds?: string[];
  regionsRevision?: number;
  resolvedRegions?: ResolvedRegionTarget[];
  networkIds?: string[];
  includeNetworks?: boolean;
  cursor?: string;
  page?: number;
  limit?: number;
  includePlayer?: boolean;
}

export interface InventoryReadOptions extends InventoryQueryOptions {
  drainNetworkPages?: boolean;
}

export interface InventoryQueryInput extends InventoryQueryOptions {
  scope?: string;
  sessionId?: string;
}

export interface NearbyContainerSource {
  sourceId: string;
  category: "storage" | "machine" | "proxy_controller";
  blockId: string;
  blockName?: string;
  kind: string;
  positions: BlockPos3[];
  distance: number;
  direction: string;
  items: ItemStack[];
  totalSlots?: number;
  occupiedSlots?: number;
  partial?: boolean;
  crossesBoundary?: boolean;
  unverified?: boolean;
  unverifiedReason?: string;
  regionIds?: string[];
  hasUnverifiedDistinctViews?: boolean;
  exclusionReason?: string;
}

export type RegionContainerSource = NearbyContainerSource;

export interface NearbyScanBounds {
  dimension: string;
  origin: BlockPos3;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface NearbyScanCoverage {
  requestedChunks: number;
  loadedChunks: number;
  unloadedChunks: number;
  unloadedDirections: string[];
  scannedCandidates: number;
  skippedCandidates: number;
  skippedSources?: Array<{
    position: BlockPos3;
    blockId?: string;
    skipReason: string;
  }>;
  truncated: boolean;
  completeWithinScope: boolean;
  samplingWindow: {
    startedAt: string;
    completedAt: string;
  };
  stats?: {
    slices: number;
    maxSliceMs: number;
    totalMs: number;
  };
}

export interface NearbyInventoryDetails {
  bounds: NearbyScanBounds;
  coverage: NearbyScanCoverage;
  sources: NearbyContainerSource[];
  machineSources: NearbyContainerSource[];
  proxySources: NearbyContainerSource[];
  playerItems?: ItemStack[];
  pagination: {
    page: number;
    pageSize: number;
    totalSources: number;
    hasMorePages: boolean;
  };
  scanCursor: string | null;
  hasMoreBatches: boolean;
  warnings?: string[];
}

export interface OmittedScopeReason {
  scope: string;
  reason: string;
}

export interface RegionInventoryDetails {
  regionIds: string[];
  regionsRevision: number;
  regions: RegionInspectRegionMeta[];
  coverage: RegionScanCoverage;
  sources: RegionContainerSource[];
  machineSources: RegionContainerSource[];
  proxySources: RegionContainerSource[];
  playerItems?: ItemStack[];
  pagination: {
    page: number;
    pageSize: number;
    totalSources: number;
    hasMorePages: boolean;
  };
  scanCursor: string | null;
  hasMoreBatches: boolean;
  warnings?: string[];
  samplingWindow: SamplingWindow;
}

export interface InventoryCoverageSummary {
  status: "complete" | "partial" | "unreadable";
  completeWithinScope: boolean;
  unloadedChunks: number;
  unloadedDirections: string[];
  skippedCandidates: number;
  unverifiedSources: number;
  omittedScopeReasons: OmittedScopeReason[];
  missingScopeSummary?: string;
}

export type UnresolvedRecipeDetail = {
  itemKey: string;
  verificationSteps: string[];
} & (
  | { recipeId: string; reason: "unparsed_recipe" | "invalid_output" | "cycle_external" }
  | { recipeId: null; reason: "recipe_lookup_incomplete" }
);

export interface BomUncertainty {
  mode: "exact" | "provisional_partial" | "unknown_inventory" | "unresolved_recipes";
  isProvisional: boolean;
  message: string;
  unresolvedRecipes: UnresolvedRecipeDetail[];
}

export interface NetworkFluidStack {
  fluidId: string;
  amount: number;
  amountExact?: string;
  displayName?: string;
}

export interface NetworkOtherStackSummary {
  keyType: string;
  distinctKeys: number;
  samples: string[];
}

export interface NetworkDeduplicatedSource {
  sourceId: string;
  blockId: string;
  positions: BlockPos3[];
  networkId: string;
  busPos: StorageNetworkPos;
  targetPos: StorageNetworkPos;
  reason: "exact_target_match";
}

export interface NetworkPotentialOverlap {
  busPos: StorageNetworkPos;
  targetPos: StorageNetworkPos;
  targetBlockId: string | null;
  networkId: string;
  reason: "potential_controller_overlap";
  candidatePhysicalSourceIds: string[];
  message: string;
}

export interface NetworkOverlapReport {
  deduplicatedSources: NetworkDeduplicatedSource[];
  potentialOverlaps: NetworkPotentialOverlap[];
  hasPotentialControllerOverlap: boolean;
}

export interface NetworkInventoryDetails {
  networkKind: StorageNetworkKind;
  networkIds: string[];
  networks: StorageNetworkEntry[];
  items: Array<ItemStack & { countExact?: string }>;
  fluids: NetworkFluidStack[];
  otherStacksSummary: NetworkOtherStackSummary[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    hasMorePages: boolean;
  };
  coverage: {
    requestedChunks: number;
    loadedChunks: number;
    unloadedChunks: number;
    partialNetworkVisibility: boolean;
    truncated: boolean;
    snapshotEntryCount: number;
    snapshotCap: number;
    pageReadIncomplete?: string;
  };
  stats?: {
    snapshotMs: number;
    totalMs: number;
  };
}

export interface InventorySnapshot {
  scope: string; // e.g. "player_inventory", "nearby", "regions", "base_chests", "ae2_network"
  items: Array<ItemStack & { countExact?: string }>;
  fluids?: NetworkFluidStack[];
  otherStacksSummary?: NetworkOtherStackSummary[];
  omittedScopes: string[];
  omittedScopeReasons?: OmittedScopeReason[];
  complete: boolean;
  nearby?: NearbyInventoryDetails;
  regions?: RegionInventoryDetails;
  network?: NetworkInventoryDetails;
  overlapReport?: NetworkOverlapReport;
}

export interface HighlightInvalidPosition {
  x: number;
  y: number;
  z: number;
  reason: string;
  actualBlockId?: string | null;
  expectedBlockId?: string | null;
}

export interface HighlightInput {
  action: "highlight" | "clear";
  dimension?: string;
  positions?: BlockPos3[];
  durationSeconds?: number;
  label?: string;
  color?: string;
  expectedBlockId?: string;
  seeThrough?: boolean;
  sessionId?: string;
}

export interface HighlightResult {
  ok: boolean;
  action: "highlight" | "clear";
  active: boolean;
  dimension?: string | null;
  positions?: BlockPos3[];
  invalidPositions?: HighlightInvalidPosition[];
  partial?: boolean;
  durationSeconds?: number | null;
  expiresAt?: string | null;
  clearedCount?: number;
  label?: string | null;
  color?: string | null;
  seeThrough?: boolean;
  reason?: string | null;
  note?: string | null;
}

export interface QuestTaskInfo {
  /** Java long task ID kept strictly as a string. */
  id: string;
  type: "item" | "checkmark" | "other";
  rawType?: string;
  title?: string;
  progress: number;
  maxProgress: number;
  completed: boolean;
  itemId?: string;
  count?: number;
  consumeItems?: boolean;
  missingItem?: boolean;
}

export interface QuestNode {
  /** Java long IDs MUST be kept as strings to preserve precision in JS. */
  id: string;
  title: string;
  subtitle?: string;
  description?: string[];
  chapter: string;
  chapterId?: string;
  isPrivate?: boolean;
  key?: string;
  definitionHash?: string;
  completed: boolean;
  started?: boolean;
  unlocked: boolean;
  dependencyMode: "all" | "any";
  dependencies: string[];
  missingDependencies?: string[];
  warnings?: string[];
  blockedByMissingRefs?: boolean;
  tasks?: QuestTaskInfo[];
}

export interface QuestProgress {
  teamId: string;
  teamName: string;
  privateChapterId?: string | null;
  privateChapterTitle?: string | null;
  privateChapterError?: string | null;
  nodes: QuestNode[];
}

export interface QuestPlanInput {
  sessionId?: string;
  targetQuestId?: string;
  chapter?: string;
  frontierOnly?: boolean;
  privateOnly?: boolean;
}

export interface QuestPlanFilters {
  targetQuestId?: string;
  chapter?: string;
  frontierOnly?: boolean;
  privateOnly?: boolean;
}

export interface QuestPlanResult extends QuestProgress {
  totalNodeCount: number;
  appliedFilters: QuestPlanFilters;
}

export interface PrivateQuestTaskSpec {
  id?: string;
  type: "item" | "checkmark";
  title?: string;
  itemId?: string;
  count?: number;
  consumeItems?: boolean;
}

export interface PrivateQuestUpsertSpec {
  id?: string;
  key?: string;
  title: string;
  subtitle?: string;
  description?: string[];
  iconItemId?: string;
  x?: number;
  y?: number;
  dependencyMode?: "all" | "any";
  dependencies?: string[];
  tasks: PrivateQuestTaskSpec[];
}

export type PrivateQuestManageAction = "get" | "upsert" | "remove" | "complete_checkmark";

export interface PrivateQuestBridgeInput {
  action: PrivateQuestManageAction;
  sessionId?: string;
  locale?: string;
  chapterTitle?: string;
  quests?: PrivateQuestUpsertSpec[];
  questId?: string;
  questKey?: string;
  taskId?: string;
  confirmed?: boolean;
  expectedDefinitionHash?: string;
}

export interface PrivateQuestUpsertItemResult {
  id: string;
  key: string;
  title: string;
  status: "created" | "updated" | "unchanged";
}

export interface PrivateQuestBridgeResult {
  action: PrivateQuestManageAction;
  teamId: string;
  teamName: string;
  chapterId: string | null;
  chapterTitle: string | null;
  quests: QuestNode[];
  results?: PrivateQuestUpsertItemResult[];
  removedQuestId?: string;
  removedQuestKey?: string;
  removedTitle?: string;
  applied?: boolean;
  alreadyCompleted?: boolean;
  questId?: string;
  taskId?: string;
  taskCompleted?: boolean;
  questCompleted?: boolean;
  progress?: number;
  completedAt?: string | null;
}

export interface PrivateQuestManageInput {
  action: PrivateQuestManageAction;
  sessionId?: string;
  locale?: string;
  chapterTitle?: string;
  quests?: PrivateQuestUpsertSpec[];
  questId?: string;
  questKey?: string;
  taskId?: string;
  /** Evidence verified via live tools before requesting checkmark completion. */
  evidenceSummary?: string[];
  /** Remaining criteria that could NOT be verified automatically. Non-empty blocks checkmark completion. */
  unverifiedChecks?: string[];
  /** Must be explicitly true (with valid confirmationToken) to complete a checkmark task. */
  playerConfirmed?: boolean;
  confirmationToken?: string;
}

export interface PrivateQuestManageResult {
  action: PrivateQuestManageAction;
  teamId: string;
  teamName: string;
  chapterId: string | null;
  chapterTitle: string | null;
  quests: QuestNode[];
  results?: PrivateQuestUpsertItemResult[];
  removedQuestId?: string;
  removedQuestKey?: string;
  removedTitle?: string;
  status?: "ok" | "completed" | "already_completed" | "insufficient_evidence" | "confirmation_required";
  applied?: boolean;
  requiresConfirmation?: boolean;
  confirmationToken?: string;
  verifiedByReadback?: boolean;
  targetQuest?: QuestNode;
  targetTaskId?: string;
  evidenceSummary?: string[];
  unverifiedChecks?: string[];
  readback?: {
    questId: string;
    taskId: string;
    taskCompleted: boolean;
    questCompleted: boolean;
    progress: number;
    completedAt: string | null;
  };
  note?: string;
}

export interface JeiBookmarkInput {
  action: "add" | "remove";
  itemId?: string;
  recipeId?: string;
  recipeType?: string;
  sessionId?: string;
}

export interface JeiBookmarkResult {
  ok: boolean;
  action: "add" | "remove";
  applied: boolean;
  alreadyPresent: boolean;
  targetKind: "item" | "recipe";
  resolvedId: string;
  recipeType?: string;
  fallbackToItem: boolean;
  note?: string;
}

export type RegionType = "storage" | "production" | "workspace" | "custom";

export interface RegionBoundsCuboid {
  kind: "cuboid";
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface RegionVertexXZ {
  x: number;
  z: number;
}

export interface RegionBoundsPolygon {
  kind: "polygon";
  vertices: RegionVertexXZ[];
  minY: number;
  maxY: number;
  bbox: { minX: number; maxX: number; minZ: number; maxZ: number };
}

export type RegionGeometry = RegionBoundsCuboid | RegionBoundsPolygon;

export interface RegionRecord {
  id: string;
  name: string;
  type: RegionType;
  dimension: string;
  geometry: RegionGeometry;
  color?: string;
  notes?: string;
  source?: {
    backend: "manual" | "mapfrontiers";
    externalId?: string;
    importedAt?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface WaypointRecord {
  id: string;
  name: string;
  dimension: string;
  position: BlockPos3;
  color?: string;
  notes?: string;
  source?: {
    backend: "manual" | "player_position" | "crosshair" | "inspected_block" | "journeymap";
    blockId?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface WorldRegionsArchive {
  schemaVersion: 1;
  worldId: string;
  instancePath: string;
  savePath: string;
  displayName: string;
  saveFingerprint?: string;
  revision: number;
  updatedAt: string;
  regions: RegionRecord[];
  waypoints: WaypointRecord[];
}

export interface ResolvedRegionTarget {
  id: string;
  name: string;
  type: RegionType;
  dimension: string;
  geometry: RegionGeometry;
  color?: string;
}

export interface RegionBoundsSummary {
  dimension: string;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface RegionListItem extends RegionRecord {
  duplicateNameCount: number;
  boundsSummary: RegionBoundsSummary;
}

export interface UnmergedArchiveInfo {
  worldId: string;
  displayName: string;
  instancePath: string;
  savePath: string;
  saveFingerprint?: string;
  revision: number;
  regionCount: number;
  waypointCount: number;
}

export interface RegionListInput {
  sessionId?: string;
  kind?: "all" | "regions" | "waypoints";
  name?: string;
  type?: string;
  dimension?: string;
}

export interface RegionListResult {
  worldId: string;
  revision: number;
  fingerprintMismatch: boolean;
  regions: RegionListItem[];
  waypoints: WaypointRecord[];
  ambiguousNames: string[];
  unmergedMatchingArchives?: UnmergedArchiveInfo[];
}

export interface RegionEditInput {
  sessionId?: string;
  expectedRevision: number;
  target: "region" | "waypoint" | "archive";
  action: "create" | "update" | "delete" | "confirm_fingerprint" | "reset_archive";
  id?: string;
  name?: string;
  type?: string;
  dimension?: string;
  shape?: "cuboid" | "polygon";
  cornerA?: { x: number; y: number; z: number };
  cornerB?: { x: number; y: number; z: number };
  vertices?: Array<{ x: number; z: number }>;
  minY?: number;
  maxY?: number;
  color?: string;
  notes?: string;
  source?: {
    backend: "manual" | "mapfrontiers" | "player_position" | "crosshair" | "inspected_block" | "journeymap";
    externalId?: string;
    importedAt?: string;
    blockId?: string;
  };
  position?: { x: number; y: number; z: number };
  fromPlayerPosition?: boolean;
  fromCrosshair?: boolean;
  sourceWorldId?: string;
  confirmFingerprintChange?: boolean;
  confirmReset?: boolean;
}

export interface RegionEditResult {
  revision: number;
  action: "create" | "update" | "delete" | "confirm_fingerprint" | "reset_archive";
  target: "region" | "waypoint" | "archive";
  region?: RegionRecord;
  waypoint?: WaypointRecord;
  deletedId?: string;
  invalidatedScanCursors: true;
}

export interface MapOverlayDataSourceInput {
  sessionId?: string;
  action: "show" | "clear";
  activeFloorY?: number;
  regions?: ResolvedRegionTarget[];
  waypoints?: WaypointRecord[];
}

export interface MapOverlayResult {
  ok: boolean;
  action: "show" | "clear";
  shownRegions: number;
  shownWaypoints: number;
  clearedCount?: number;
  note?: string;
}

export interface MapImportFrontiersInput {
  sessionId?: string;
  dimension?: string;
}

export interface ImportedFrontierEntry {
  sourceFrontierId: string;
  name: string;
  dimension: string;
  color?: string;
  frontierType: "GLOBAL" | "PERSONAL" | string;
  shapeType: string;
  vertices?: Array<{ x: number; z: number }>;
  chunkCount?: number;
  importable: boolean;
  reason?: string;
}

export interface MapImportFrontiersResult {
  ok: boolean;
  dimensionFilter?: string | null;
  frontiers: ImportedFrontierEntry[];
}

export interface UiMapOverlayInput {
  sessionId?: string;
  action: "show" | "clear" | "import_frontiers";
  regionIds?: string[];
  waypointIds?: string[];
  activeFloorY?: number;
  includeWaypoints?: boolean;
  dimension?: string;
}

export type UiMapOverlayResult = MapOverlayResult | MapImportFrontiersResult;

export interface SamplingWindow {
  startedAt: string;
  completedAt: string;
}

export interface UnverifiedSourceDetail {
  sourceId: string;
  position: BlockPos3;
  blockId?: string;
  reason: string;
}

export interface RegionScanCoverage extends NearbyScanCoverage {
  unverifiedSources: number;
  unverifiedSourceDetails?: UnverifiedSourceDetail[];
  ordinaryBlocksNote: string;
}

export interface DeviceSummaryEntry {
  blockId: string;
  blockName?: string;
  kind: string;
  category: "storage" | "machine" | "proxy_controller";
  count: number;
}

export interface AdjacentDeviceEntry {
  position: BlockPos3;
  blockId: string;
  blockName?: string;
  direction: string;
  relation: "position_adjacent" | "verified_connected";
}

export interface RegionDeviceSummary {
  totalSlots?: number;
  occupiedSlots?: number;
  fluidTanks?: number;
  energyStored?: number;
  energyCapacity?: number;
}

export interface RegionDeviceEntry {
  sourceId: string;
  blockId: string;
  blockName?: string;
  kind: string;
  category: "storage" | "machine" | "proxy_controller";
  positions: BlockPos3[];
  regionIds: string[];
  distance: number;
  facing: string | null;
  capabilities: Array<"items" | "fluids" | "energy">;
  summary?: RegionDeviceSummary;
  adjacentDevices: AdjacentDeviceEntry[];
  partial?: boolean;
  crossesBoundary?: boolean;
  unverified?: boolean;
  unverifiedReason?: string;
}

export interface RegionDeviceFilter {
  blockId?: string;
  kind?: string;
  category?: "storage" | "machine" | "proxy_controller";
}

export interface ScanRegionInput {
  sessionId?: string;
  regionsRevision: number;
  regions: ResolvedRegionTarget[];
  mode: "devices" | "inventory";
  deviceFilter?: RegionDeviceFilter;
  itemId?: string;
  componentsKey?: string;
  cursor?: string;
  page?: number;
  limit?: number;
}

export interface RegionScanResult {
  regionsRevision: number;
  dimension: string;
  coverage: RegionScanCoverage;
  deviceSummary?: DeviceSummaryEntry[];
  devices?: RegionDeviceEntry[];
  items?: ItemStack[];
  sources?: RegionContainerSource[];
  machineSources?: RegionContainerSource[];
  proxySources?: RegionContainerSource[];
  pagination: {
    page: number;
    pageSize: number;
    totalDevices?: number;
    totalSources?: number;
    hasMorePages: boolean;
  };
  scanCursor: string | null;
  hasMoreBatches: boolean;
  warnings?: string[];
}

export interface RegionInspectInput {
  sessionId?: string;
  regionIds: string[];
  deviceFilter?: RegionDeviceFilter;
  page?: number;
  limit?: number;
  cursor?: string;
}

export interface RegionInspectRegionMeta {
  id: string;
  name: string;
  type: RegionType;
  dimension: string;
}

export interface RegionInspectResult {
  regionsRevision: number;
  regions: RegionInspectRegionMeta[];
  samplingWindow: SamplingWindow;
  ordinaryBlocksNote: string;
  deviceSummary: DeviceSummaryEntry[];
  devices: RegionDeviceEntry[];
  pagination: {
    page: number;
    pageSize: number;
    totalDevices: number;
    hasMorePages: boolean;
  };
  coverage: RegionScanCoverage;
  scanCursor: string | null;
  hasMoreBatches: boolean;
  warnings?: string[];
}

export type StorageNetworkKind = "ae2" | "rs2";

export interface StorageNetworkPos extends BlockPos3 {
  dimension: string;
}

export interface StorageNetworkBusSummary {
  busPos: StorageNetworkPos;
  side: string;
  online: boolean;
  priority?: number;
  accessMode?: string;
  targetPos?: StorageNetworkPos;
  targetBlockId?: string | null;
  targetLoaded?: boolean;
  targetIsProxyController?: boolean;
}

export interface StorageNetworkEntry {
  networkId: string;
  networkKind: StorageNetworkKind;
  name?: string;
  aliasMatchedBy?: "networkId" | "pivot";
  pivotChanged?: boolean;
  pivot: StorageNetworkPos | null;
  energy: {
    powered?: boolean;
    storedPower?: number;
    maxStoredPower?: number;
    avgPowerUsage?: number;
    avgPowerInjection?: number;
    idlePowerUsage?: number;
  };
  pathing: {
    booting?: boolean;
    controllerState?: string;
    channelMode?: string;
    usedChannels?: number;
  };
  summary: {
    nodeCount: number;
    unloadedNodes: number;
    driveCount: number;
    storageBusCount: number;
    patternProviderCount: number;
    craftingCpuCount: number;
  };
  storageBuses: StorageNetworkBusSummary[];
  discoverySources: string[];
  partialNetworkVisibility: boolean;
}

export interface StorageNetworkBridgeInput {
  sessionId?: string;
  radiusXZ?: number;
  x?: number;
  y?: number;
  z?: number;
  dimension?: string;
  regions?: ResolvedRegionTarget[];
}

export interface StorageNetworkBridgeResult {
  networkKind: StorageNetworkKind;
  discoveryMode: "anchor" | "regions" | "nearby";
  coverage: {
    requestedChunks: number;
    loadedChunks: number;
    unloadedChunks: number;
    partialNetworkVisibility: boolean;
  };
  networks: StorageNetworkEntry[];
}

export interface StorageNetworkAliasRecord {
  networkId: string;
  networkKind: StorageNetworkKind;
  name: string;
  pivot: StorageNetworkPos;
  createdAt: string;
  updatedAt: string;
}

export interface WorldNetworkAliasArchive {
  schemaVersion: 1;
  worldId: string;
  revision: number;
  updatedAt: string;
  aliases: StorageNetworkAliasRecord[];
}

export interface StorageNetworkListInput {
  sessionId?: string;
  action?: "list" | "bind_alias" | "delete_alias";
  regionIds?: string[];
  x?: number;
  y?: number;
  z?: number;
  dimension?: string;
  radiusXZ?: number;
  networkId?: string;
  name?: string;
  expectedRevision?: number;
}

export interface StorageNetworkListResult {
  worldId: string;
  aliasRevision: number;
  action: "list" | "bind_alias" | "delete_alias";
  discoveryMode?: "anchor" | "regions" | "nearby";
  coverage?: {
    requestedChunks: number;
    loadedChunks: number;
    unloadedChunks: number;
    partialNetworkVisibility: boolean;
  };
  networks: StorageNetworkEntry[];
  aliases: StorageNetworkAliasRecord[];
}

export interface NetworkInventoryBridgeInput extends StorageNetworkBridgeInput {
  networkIds?: string[];
  itemId?: string;
  componentsKey?: string;
  query?: string;
  page?: number;
  limit?: number;
}

export interface NetworkInventoryBridgeResult {
  networkKind: StorageNetworkKind;
  discoveryMode: "anchor" | "regions" | "nearby";
  dataRevision?: number;
  networks: StorageNetworkEntry[];
  items: Array<ItemStack & { countExact?: string }>;
  fluids: NetworkFluidStack[];
  otherStacksSummary: NetworkOtherStackSummary[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    hasMorePages: boolean;
  };
  coverage: {
    requestedChunks: number;
    loadedChunks: number;
    unloadedChunks: number;
    partialNetworkVisibility: boolean;
    truncated: boolean;
    snapshotEntryCount: number;
    snapshotCap: number;
    pageReadIncomplete?: string;
  };
  stats?: {
    snapshotMs: number;
    totalMs: number;
  };
}

export type NetworkPatternKind = "crafting" | "processing" | "smithing" | "stonecutting" | "other";

export interface NetworkPatternStack {
  kind: string;
  itemId?: string;
  fluidId?: string;
  id?: string;
  componentsKey?: string;
  count: number;
  countExact?: string;
  displayName?: string;
  candidates?: string[];
}

export interface NetworkPatternTarget {
  dimension: string;
  x: number;
  y: number;
  z: number;
  side: string;
  targetLoaded?: boolean;
  targetBlockId?: string;
  targetTotalSlots?: number;
  targetOccupiedSlots?: number;
}

export interface NetworkPatternEntry {
  networkId: string;
  patternKind: NetworkPatternKind;
  patternClass?: string;
  canSubstitute?: boolean;
  canSubstituteFluids?: boolean;
  primaryOutputKey?: string;
  inputs: NetworkPatternStack[];
  outputs: NetworkPatternStack[];
  providerPos: StorageNetworkPos | null;
  providerName?: string;
  providerBlockId?: string;
  priority: number;
  blockingMode: boolean;
  targets: NetworkPatternTarget[];
}

export interface NetworkDuplicatePattern {
  outputKey: string;
  count: number;
  providerPositions: StorageNetworkPos[];
}

export interface NetworkPatternsBridgeInput extends StorageNetworkBridgeInput {
  networkIds?: string[];
  outputItemId?: string;
  inputItemId?: string;
  patternKind?: NetworkPatternKind;
  page?: number;
  limit?: number;
}

export interface NetworkPatternsBridgeResult {
  networkKind: StorageNetworkKind;
  discoveryMode: "anchor" | "regions" | "nearby";
  dataRevision?: number;
  patterns: NetworkPatternEntry[];
  duplicatePatterns: NetworkDuplicatePattern[];
  pagination: {
    page: number;
    pageSize: number;
    totalPatterns: number;
    hasMorePages: boolean;
  };
  coverage: {
    requestedChunks: number;
    loadedChunks: number;
    unloadedChunks: number;
    partialNetworkVisibility: boolean;
  };
  patternsMs?: number;
}

export interface PatternGapCoveredEntry {
  itemKey: string;
  patternKind: NetworkPatternKind;
  providerPositions: StorageNetworkPos[];
}

export interface PatternGapMissingEntry {
  order: number;
  patternKind: "crafting" | "processing";
  recipeId: string;
  process: string;
  machineHint?: string;
  inputs: Array<{ itemId: string; componentsKey?: string; count: number }>;
  outputs: Array<{ itemId: string; componentsKey?: string; count: number }>;
  dedupStatus: "missing" | "duplicate_conflict" | "covered";
}

export interface PatternGapBaseMaterial {
  itemKey: string;
  required: number;
  inNetwork: number | null;
  observedInNetwork?: number;
}

export interface PatternGapPlan {
  schemaVersion: 1;
  networkId: string;
  networkKind: StorageNetworkKind;
  target: {
    itemId: string;
    componentsKey?: string;
    quantity: number;
  };
  coveredByExistingPatterns: PatternGapCoveredEntry[];
  missingPatterns: PatternGapMissingEntry[];
  unresolvedRecipes: UnresolvedRecipeDetail[];
  baseMaterials: PatternGapBaseMaterial[];
  duplicatePatterns: NetworkDuplicatePattern[];
  inventoryIncompleteReason?: string;
  patternsIncompleteReason?: string;
  routeChoices?: Array<{
    itemKey: string;
    recommendedRecipeId: string;
    options: Array<Pick<RecipeRecord, "recipeId" | "process" | "inputs" | "outputs" | "machine">>;
  }>;
}

export interface StorageNetworkPatternsInput {
  sessionId?: string;
  dataRevision?: number;
  action?: "list" | "analyze_gaps";
  networkId?: string;
  networkIds?: string[];
  outputItemId?: string;
  inputItemId?: string;
  patternKind?: NetworkPatternKind;
  page?: number;
  limit?: number;
  targetItemId?: string;
  targetComponentsKey?: string;
  quantity?: number;
  verifyExistingChain?: boolean;
  preferredRecipes?: Record<string, string>;
  stopAtItems?: string[];
  reviewRoutes?: boolean;
}

export interface StorageNetworkPatternsResult {
  action: "list" | "analyze_gaps";
  list?: NetworkPatternsBridgeResult;
  gapPlan?: PatternGapPlan;
}

export interface NetworkJobWaitingItem extends NetworkPatternStack {
  providers: Array<{
    providerPos?: StorageNetworkPos;
    providerName?: string;
    targets: NetworkPatternTarget[];
  }>;
}

export interface NetworkCraftingCpuEntry {
  networkId: string;
  cpuIndex: number;
  name: string;
  availableStorage: number;
  coProcessors: number;
  selectionMode: string;
  busy: boolean;
  job: {
    target: NetworkPatternStack;
    totalItems: number;
    progress: number;
    elapsedSeconds: number;
  } | null;
  cantStoreItems: boolean;
  suspended: boolean;
  stalledSeconds: number;
  waitingFor: NetworkJobWaitingItem[];
  pendingOutputs: NetworkPatternStack[];
}

export interface NetworkJobsBridgeInput extends StorageNetworkBridgeInput {
  networkIds?: string[];
}

export interface NetworkJobsBridgeResult {
  networkKind: StorageNetworkKind;
  discoveryMode: "anchor" | "regions" | "nearby";
  dataRevision?: number;
  cpus: NetworkCraftingCpuEntry[];
  suspectPositions: Array<StorageNetworkPos & { reason: string; label?: string }>;
  coverage: {
    requestedChunks: number;
    loadedChunks: number;
    unloadedChunks: number;
    partialNetworkVisibility: boolean;
  };
}

export interface StorageNetworkJobsInput {
  sessionId?: string;
  networkId?: string;
  networkIds?: string[];
  radiusXZ?: number;
  x?: number;
  y?: number;
  z?: number;
  dimension?: string;
}

export type CommandSafetyTier = "safe_whitelist" | "confirmation_required";

export interface RunCommandInput {
  command: string;
  sessionId?: string;
  confirmed?: boolean;
  confirmationToken?: string;
}

export interface RunCommandBridgeInput {
  command: string;
  sessionId?: string;
  confirmed?: boolean;
  confirmationToken?: string;
}

export interface RunCommandResult {
  executed: boolean;
  requiresConfirmation: boolean;
  tier: CommandSafetyTier;
  normalizedCommand: string;
  rootCommand: string;
  confirmationToken?: string;
  expiresAt?: string;
  impactSummary?: string;
  success?: boolean;
  returnValue?: number;
  output?: string[];
  dataRevisionAfter?: number;
  message: string;
}

export type PatternOutputterAction = "list" | "status" | "preview" | "confirm" | "stop";

export interface PatternOutputterCandidate {
  recipeId: string;
  outputs?: PatternGapMissingEntry["outputs"];
  patternKind?: "crafting" | "processing";
  machineHint?: string;
}

export interface PatternOutputterInput {
  action: PatternOutputterAction;
  sessionId?: string;
  dataRevision?: number;
  dimension?: string;
  x?: number;
  y?: number;
  z?: number;
  networkId?: string;
  instanceId?: string;
  previewId?: string;
  batchId?: string;
  radiusXZ?: number;
  targetItemId?: string;
  targetComponentsKey?: string;
  quantity?: number;
  preferredRecipes?: Record<string, string>;
  selectedRecipeIds?: string[];
  includePreviouslyEmitted?: boolean;
}

export interface PatternOutputterBridgeInput {
  action: PatternOutputterAction;
  sessionId?: string;
  dataRevision?: number;
  dimension?: string;
  x?: number;
  y?: number;
  z?: number;
  networkId?: string;
  instanceId?: string;
  previewId?: string;
  batchId?: string;
  radiusXZ?: number;
  candidates?: PatternOutputterCandidate[];
  selectedRecipeIds?: string[];
  includePreviouslyEmitted?: boolean;
}

export interface PatternOutputterBatchStatus {
  batchId: string;
  playerId: string;
  networkId: string;
  status: string;
  processed: number;
  total: number;
  emitted: number;
  alreadyAvailable: number;
}

export interface PatternOutputterMachineStatus {
  kind: string;
  instanceId: string;
  blankPatterns: number;
  occupiedOutputSlots: number;
  status: string;
  dimension?: string;
  x?: number;
  y?: number;
  z?: number;
  batch?: PatternOutputterBatchStatus;
  receipt?: PatternOutputterBatchStatus;
}

export interface PatternOutputterResult {
  gapPlan?: PatternGapPlan;
  machines?: PatternOutputterMachineStatus[];
  kind?: string;
  instanceId?: string;
  blankPatterns?: number;
  occupiedOutputSlots?: number;
  status?: string;
  dimension?: string;
  x?: number;
  y?: number;
  z?: number;
  batch?: PatternOutputterBatchStatus;
  receipt?: PatternOutputterBatchStatus;
  previewId?: string;
  networkId?: string;
  requiredBlankPatterns?: number;
  toEmit?: Array<Record<string, unknown>>;
  routeSelectionRequired?: boolean;
  routeSelectionMessage?: string;
  covered?: Array<{ recipeId: string; reason: string }>;
  skipped?: Array<{ recipeId: string; reason: string }>;
  duplicate?: boolean;
  stopped?: boolean;
}

export interface GameDataSource {
  readonly kind: DataSourceKind;

  getProfile(sessionId?: string): Promise<DataEnvelope<PackProfile>>;
  getPlayerContext(sessionId?: string): Promise<DataEnvelope<PlayerContext>>;
  inspectBlock?(input: BlockInspectInput): Promise<DataEnvelope<BlockInspectResult>>;
  queryRecipes(input: RecipeQueryInput): Promise<DataEnvelope<RecipeQueryResult>>;
  getInventory(
    scope?: string,
    sessionId?: string,
    options?: InventoryReadOptions
  ): Promise<DataEnvelope<InventorySnapshot>>;
  getQuestProgress(sessionId?: string): Promise<DataEnvelope<QuestProgress>>;
  privateQuestAction?(input: PrivateQuestBridgeInput): Promise<DataEnvelope<PrivateQuestBridgeResult>>;
  pushJeiBookmark?(input: JeiBookmarkInput): Promise<DataEnvelope<JeiBookmarkResult>>;
  highlightBlocks?(input: HighlightInput): Promise<DataEnvelope<HighlightResult>>;
  mapOverlay?(input: MapOverlayDataSourceInput): Promise<DataEnvelope<MapOverlayResult>>;
  importMapFrontiers?(input: MapImportFrontiersInput): Promise<DataEnvelope<MapImportFrontiersResult>>;
  scanRegion?(input: ScanRegionInput): Promise<DataEnvelope<RegionScanResult>>;
  listNetworks?(input: StorageNetworkBridgeInput): Promise<DataEnvelope<StorageNetworkBridgeResult>>;
  readNetworkInventory?(
    input: NetworkInventoryBridgeInput
  ): Promise<DataEnvelope<NetworkInventoryBridgeResult>>;
  readNetworkPatterns?(
    input: NetworkPatternsBridgeInput
  ): Promise<DataEnvelope<NetworkPatternsBridgeResult>>;
  readNetworkJobs?(
    input: NetworkJobsBridgeInput
  ): Promise<DataEnvelope<NetworkJobsBridgeResult>>;
  runCommand?(input: RunCommandBridgeInput): Promise<DataEnvelope<RunCommandResult>>;
  patternOutputter?(
    input: PatternOutputterBridgeInput
  ): Promise<DataEnvelope<PatternOutputterResult>>;
}

/** Strict allow-list of read-only MCP tool names exposed by MineAgent. */
export const READ_ONLY_TOOL_NAMES = [
  "pack_get_profile",
  "world_get_player_context",
  "world_inspect_block",
  "recipe_lookup",
  "storage_get_inventory",
  "storage_network_list",
  "storage_network_patterns",
  "storage_network_jobs",
  "bom_calculate",
  "quest_plan_path",
  "region_list",
  "region_inspect",
  "playlog_list",
] as const;

export type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number];

/** Local Advisor workspace archive write tools (never mutate Minecraft world/save state). */
export const LOCAL_ARCHIVE_TOOL_NAMES = ["region_edit", "playlog_edit"] as const;

export type LocalArchiveToolName = (typeof LOCAL_ARCHIVE_TOOL_NAMES)[number];

/** Optional local client UI tool names (never modify world/save state). */
export const CLIENT_UI_TOOL_NAMES = [
  "ui_jei_bookmark",
  "ui_highlight",
  "ui_map_overlay",
] as const;

export type ClientUiToolName = (typeof CLIENT_UI_TOOL_NAMES)[number];

/** Optional singleplayer-only command execution tool names. */
export const COMMAND_TOOL_NAMES = ["world_run_command"] as const;

export type CommandToolName = (typeof COMMAND_TOOL_NAMES)[number];

/** Optional singleplayer-only ME Pattern Outputter tool names. */
export const PATTERN_OUTPUTTER_TOOL_NAMES = ["pattern_outputter"] as const;

export type PatternOutputterToolName = (typeof PATTERN_OUTPUTTER_TOOL_NAMES)[number];

/** Optional singleplayer-only private FTB Quests management tool names. */
export const PRIVATE_QUEST_TOOL_NAMES = ["quest_private_manage"] as const;

export type PrivateQuestToolName = (typeof PRIVATE_QUEST_TOOL_NAMES)[number];

export type ExposedToolName =
  | ReadOnlyToolName
  | LocalArchiveToolName
  | ClientUiToolName
  | CommandToolName
  | PatternOutputterToolName
  | PrivateQuestToolName;
