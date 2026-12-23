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
  | "quests.progress"
  | "world.inspect_block"
  | "world.inspect_area"
  | "world.observe_diff"
  | "ui.jei_bookmark"
  | "ui.highlight";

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

export interface PackProfile {
  world: WorldIdentity;
  mcVersion: string;
  loader: "neoforge" | "fabric" | "forge" | "unknown";
  loaderVersion: string;
  mods: ModInfo[];
  capabilities: Capability[];
  coverage: {
    recipes: RecipeCoverage;
    notes?: string[];
  };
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
    | "generic_container"
    | "generic_block";
  facing?: string | null;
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
  "rs_network",
  "backpacks",
] as const;

export type KnownInventoryScope = (typeof KNOWN_INVENTORY_SCOPES)[number];

export interface InventoryQueryOptions {
  itemId?: string;
  componentsKey?: string;
  radiusXZ?: number;
  radiusY?: number;
  cursor?: string;
  page?: number;
  limit?: number;
  includePlayer?: boolean;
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
  hasUnverifiedDistinctViews?: boolean;
  exclusionReason?: string;
}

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

export interface InventorySnapshot {
  scope: string; // e.g. "player_inventory", "nearby", "base_chests", "ae2_network"
  items: ItemStack[];
  omittedScopes: string[];
  complete: boolean;
  nearby?: NearbyInventoryDetails;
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
  reason?: string | null;
  note?: string | null;
}

export interface QuestNode {
  /** Java long IDs MUST be kept as strings to preserve precision in JS. */
  id: string;
  title: string;
  chapter: string;
  completed: boolean;
  unlocked: boolean;
  dependencyMode: "all" | "any";
  dependencies: string[];
}

export interface QuestProgress {
  teamId: string;
  teamName: string;
  nodes: QuestNode[];
}

export interface QuestPlanInput {
  sessionId?: string;
  targetQuestId?: string;
  chapter?: string;
  frontierOnly?: boolean;
}

export interface QuestPlanFilters {
  targetQuestId?: string;
  chapter?: string;
  frontierOnly?: boolean;
}

export interface QuestPlanResult extends QuestProgress {
  totalNodeCount: number;
  appliedFilters: QuestPlanFilters;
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

export interface GameDataSource {
  readonly kind: DataSourceKind;

  getProfile(sessionId?: string): Promise<DataEnvelope<PackProfile>>;
  getPlayerContext(sessionId?: string): Promise<DataEnvelope<PlayerContext>>;
  inspectBlock?(input: BlockInspectInput): Promise<DataEnvelope<BlockInspectResult>>;
  queryRecipes(input: RecipeQueryInput): Promise<DataEnvelope<RecipeQueryResult>>;
  getInventory(
    scope?: string,
    sessionId?: string,
    options?: InventoryQueryOptions
  ): Promise<DataEnvelope<InventorySnapshot>>;
  getQuestProgress(sessionId?: string): Promise<DataEnvelope<QuestProgress>>;
  pushJeiBookmark?(input: JeiBookmarkInput): Promise<DataEnvelope<JeiBookmarkResult>>;
  highlightBlocks?(input: HighlightInput): Promise<DataEnvelope<HighlightResult>>;
}

/** Strict allow-list of read-only MCP tool names exposed by MineAgent. */
export const READ_ONLY_TOOL_NAMES = [
  "pack_get_profile",
  "world_get_player_context",
  "world_inspect_block",
  "recipe_lookup",
  "storage_get_inventory",
  "bom_calculate",
  "quest_plan_path",
] as const;

export type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number];

/** Optional local client UI tool names (never modify world/save state). */
export const CLIENT_UI_TOOL_NAMES = ["ui_jei_bookmark", "ui_highlight"] as const;

export type ClientUiToolName = (typeof CLIENT_UI_TOOL_NAMES)[number];

export type ExposedToolName = ReadOnlyToolName | ClientUiToolName;
