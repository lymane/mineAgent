/**
 * Core data contracts for MineAgent advisor.
 * Upper layers (BOM, quest planner, MCP tools) depend ONLY on GameDataSource,
 * never directly on AIM or any concrete mod bridge.
 */

export type Capability =
  | "player.state"
  | "recipes.query"
  | "storage.snapshot"
  | "quests.progress"
  | "world.inspect_area"
  | "world.observe_diff"
  | "ui.jei_bookmark";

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

export interface PlayerContext {
  playerUuid: string;
  playerName: string;
  dimension: string;
  position: { x: number; y: number; z: number };
  mainHand: ItemStack | null;
  lookingAt: { blockId: string; x: number; y: number; z: number } | null;
  gamePaused: boolean;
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

export interface InventorySnapshot {
  scope: string; // e.g. "player_inventory", "base_chests", "ae2_network"
  items: ItemStack[];
  omittedScopes: string[];
  complete: boolean;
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
  queryRecipes(input: RecipeQueryInput): Promise<DataEnvelope<RecipeQueryResult>>;
  getInventory(scope?: string, sessionId?: string): Promise<DataEnvelope<InventorySnapshot>>;
  getQuestProgress(sessionId?: string): Promise<DataEnvelope<QuestProgress>>;
  pushJeiBookmark?(input: JeiBookmarkInput): Promise<DataEnvelope<JeiBookmarkResult>>;
}

/** Strict allow-list of read-only MCP tool names exposed by MineAgent. */
export const READ_ONLY_TOOL_NAMES = [
  "pack_get_profile",
  "world_get_player_context",
  "recipe_lookup",
  "storage_get_inventory",
  "bom_calculate",
  "quest_plan_path",
] as const;

export type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number];

/** Optional local client UI tool names (never modify world/save state). */
export const CLIENT_UI_TOOL_NAMES = ["ui_jei_bookmark"] as const;

export type ClientUiToolName = (typeof CLIENT_UI_TOOL_NAMES)[number];

export type ExposedToolName = ReadOnlyToolName | ClientUiToolName;
