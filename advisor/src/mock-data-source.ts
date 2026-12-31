import { createHash, randomUUID } from "node:crypto";
import type {
  BlockInspectInput,
  BlockInspectResult,
  Capability,
  CommandSafetyTier,
  DataEnvelope,
  DeviceSummaryEntry,
  DimensionBounds,
  GameDataSource,
  HighlightInput,
  HighlightResult,
  ImportedFrontierEntry,
  InventoryReadOptions,
  InventorySnapshot,
  ItemStack,
  MapImportFrontiersInput,
  MapImportFrontiersResult,
  MapOverlayDataSourceInput,
  MapOverlayResult,
  NearbyContainerSource,
  NetworkInventoryBridgeInput,
  NetworkInventoryBridgeResult,
  NetworkInventoryDetails,
  NetworkJobsBridgeInput,
  NetworkJobsBridgeResult,
  NetworkPatternEntry,
  NetworkPatternsBridgeInput,
  NetworkPatternsBridgeResult,
  OmittedScopeReason,
  PackProfile,
  PlayerContext,
  PrivateQuestBridgeInput,
  PrivateQuestBridgeResult,
  PrivateQuestUpsertItemResult,
  QuestNode,
  QuestProgress,
  QuestTaskInfo,
  RecipeQueryInput,
  RecipeQueryResult,
  RecipeRecord,
  RegionDeviceEntry,
  RegionInspectRegionMeta,
  RegionInventoryDetails,
  RegionScanResult,
  ResolvedRegionTarget,
  RunCommandBridgeInput,
  RunCommandResult,
  ScanRegionInput,
  StorageNetworkBridgeInput,
  StorageNetworkBridgeResult,
  StorageNetworkEntry,
  UnverifiedSourceDetail,
  WaypointRecord,
  WorldIdentity,
} from "./contracts.js";
import { AdvisorError } from "./errors.js";
import {
  mergeItemStacks,
  networkInventoryIncompleteReasons,
  normalizeInventoryScope,
  readAllNetworkInventoryPages,
} from "./inventory-scope.js";
import { isBlockInGeometry, isBlockInPolygonXZ } from "./regions.js";
import { computeWorkspaceId } from "./workspace.js";

export type MockScenario =
  | "default"
  | "same-name-alt"
  | "same-name-alt-save"
  | "no-quests"
  | "lan-open";

const BASE_RECIPES: RecipeRecord[] = [
  {
    recipeId: "pack:iron_plate_batch",
    process: "pack:metal_press",
    machine: "metal_press",
    inputs: [
      {
        tag: "#c:ingots/iron",
        candidates: ["minecraft:iron_ingot", "modern_industrialization:iron_ingot"],
        amount: 3,
      },
      {
        itemId: "pack:press_die",
        candidates: ["pack:press_die"],
        amount: 1,
        catalyst: true,
      },
    ],
    outputs: [
      { itemId: "pack:iron_plate", amount: 4 },
      { itemId: "pack:iron_dust", amount: 1, chance: 0.25 },
    ],
    source: "runtime:RecipeManager",
    sourceNotes: "Overridden by kubejs/server_scripts/plates.js",
  },
  {
    recipeId: "pack:iron_gear_basic",
    process: "minecraft:crafting_shaped",
    inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 4 }],
    outputs: [{ itemId: "pack:iron_gear", amount: 1 }],
    source: "runtime:RecipeManager",
  },
  {
    recipeId: "pack:iron_gear_press",
    process: "pack:metal_press",
    machine: "metal_press",
    inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 4 }],
    outputs: [{ itemId: "pack:iron_gear", amount: 2 }],
    source: "runtime:RecipeManager",
  },
  {
    recipeId: "pack:cycle_a_from_b",
    process: "pack:converter",
    inputs: [{ itemId: "pack:cycle_b", candidates: ["pack:cycle_b"], amount: 1 }],
    outputs: [{ itemId: "pack:cycle_a", amount: 1 }],
    source: "runtime:RecipeManager",
  },
  {
    recipeId: "pack:cycle_b_from_a",
    process: "pack:converter",
    inputs: [{ itemId: "pack:cycle_a", candidates: ["pack:cycle_a"], amount: 1 }],
    outputs: [{ itemId: "pack:cycle_b", amount: 1 }],
    source: "runtime:RecipeManager",
  },
  {
    recipeId: "minecraft:hopper",
    process: "minecraft:crafting_shaped",
    inputs: [
      { itemId: "minecraft:iron_ingot", candidates: ["minecraft:iron_ingot"], amount: 5 },
      { itemId: "minecraft:chest", candidates: ["minecraft:chest"], amount: 1 },
    ],
    outputs: [{ itemId: "minecraft:hopper", amount: 1 }],
    source: "runtime:RecipeManager",
  },
];

const LOCALIZED_NAMES: Record<string, string[]> = {
  "pack:iron_plate": ["铁板", "iron plate"],
  "pack:iron_gear": ["铁齿轮", "iron gear"],
  "minecraft:iron_ingot": ["铁锭", "iron ingot"],
  "minecraft:hopper": ["漏斗", "hopper"],
};

interface MockPrivateTaskState {
  id: string;
  type: "item" | "checkmark";
  title?: string;
  itemId?: string;
  count: number;
  consumeItems: boolean;
  progress: number;
  completed: boolean;
}

interface MockPrivateQuestState {
  id: string;
  key: string;
  title: string;
  subtitle: string;
  description: string[];
  dependencyMode: "all" | "any";
  dependencies: string[];
  tasks: MockPrivateTaskState[];
  completed: boolean;
  completedAt: string | null;
}

interface MockPrivateChapterState {
  chapterId: string;
  chapterTitle: string;
  quests: MockPrivateQuestState[];
}

interface ScenarioState {
  sessionId: string;
  dataRevision: number;
  world: WorldIdentity;
  capabilities: Capability[];
  recipes: RecipeRecord[];
  inventory: InventorySnapshot;
  quests: QuestProgress | null;
}

export interface MockDataSourceOptions {
  mapModsEnabled?: boolean;
  saveFingerprint?: string;
  allowCommands?: boolean;
  includePlacedBackpack?: boolean;
}

export interface MockRegionScanFaults {
  barrelFault?: "unloaded_chunk" | "locked_container";
  forceAllChunksUnloaded?: boolean;
  playerInventoryUnreadable?: boolean;
}

const DEFAULT_MOCK_DIMENSIONS: DimensionBounds[] = [
  { id: "minecraft:overworld", minY: -64, maxY: 319 },
  { id: "minecraft:the_nether", minY: 0, maxY: 255 },
  { id: "minecraft:the_end", minY: 0, maxY: 255 },
];

const DEFAULT_MOCK_FRONTIERS: ImportedFrontierEntry[] = [
  {
    sourceFrontierId: "11111111-2222-3333-4444-555555555555",
    name: "Base Warehouse Boundary",
    dimension: "minecraft:overworld",
    color: "#38BDF8",
    frontierType: "GLOBAL",
    shapeType: "VERTEX",
    vertices: [
      { x: 96, z: -24 },
      { x: 112, z: -24 },
      { x: 112, z: -12 },
      { x: 96, z: -12 },
    ],
    importable: true,
  },
  {
    sourceFrontierId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    name: "Chunk Claim Perimeter",
    dimension: "minecraft:overworld",
    color: "#F59E0B",
    frontierType: "PERSONAL",
    shapeType: "CHUNK",
    chunkCount: 4,
    importable: false,
    reason: "Only VERTEX frontiers can be directly imported as polygon regions.",
  },
];

function createMockSessionId(): string {
  return `mock-session-${randomUUID()}`;
}

function buildScenario(
  scenario: MockScenario,
  sessionId: string,
  saveFingerprint?: string
): ScenarioState {
  const defaultCapabilities: Capability[] = [
    "player.state",
    "player.equipment",
    "world.inspect_block",
    "world.inspect_area",
    "world.run_command",
    "recipes.query",
    "storage.snapshot",
    "storage.nearby",
    "storage.regions",
    "storage.ae2",
    "storage.patterns",
    "storage.crafting_jobs",
    "quests.progress",
    "quests.private",
    "ui.highlight",
    "ui.map_overlay",
    "ui.map_import",
  ];

  const baseWorld: WorldIdentity = {
    instancePath: "C:/MC/instances/TechPack-1.21.1",
    savePath: "saves/My Tech World",
    displayName: "My Tech World",
    ...(saveFingerprint ? { saveFingerprint } : {}),
    isSingleplayer: true,
    openToLan: false,
  };

  if (scenario === "same-name-alt") {
    return {
      sessionId,
      dataRevision: 1,
      world: {
        ...baseWorld,
        instancePath: "C:/MC/instances/OtherPack-1.21.1",
        savePath: "saves/My Tech World",
      },
      capabilities: [
        "player.state",
        "world.inspect_area",
        "recipes.query",
        "storage.snapshot",
        "storage.regions",
        "quests.progress",
        "quests.private",
      ],
      recipes: BASE_RECIPES,
      inventory: {
        scope: "base_chests",
        items: [
          { itemId: "minecraft:iron_ingot", count: 10, displayName: "铁锭" },
          { itemId: "pack:iron_plate", count: 2, displayName: "铁板" },
        ],
        omittedScopes: ["ae2_network"],
        complete: false,
      },
      quests: {
        teamId: "team-alt",
        teamName: "Alt Save Team",
        nodes: [],
      },
    };
  }

  if (scenario === "same-name-alt-save") {
    return {
      sessionId,
      dataRevision: 1,
      world: {
        ...baseWorld,
        instancePath: "C:/MC/instances/TechPack-1.21.1",
        savePath: "saves/backup/My Tech World",
        displayName: "My Tech World",
      },
      capabilities: defaultCapabilities,
      recipes: BASE_RECIPES,
      inventory: {
        scope: "player_inventory",
        items: [{ itemId: "minecraft:iron_ingot", count: 8, displayName: "铁锭" }],
        omittedScopes: ["ae2_network"],
        complete: false,
      },
      quests: {
        teamId: "team-backup",
        teamName: "Backup Save Team",
        nodes: [],
      },
    };
  }

  if (scenario === "no-quests") {
    return {
      sessionId,
      dataRevision: 1,
      world: baseWorld,
      capabilities: [
        "player.state",
        "player.equipment",
        "world.inspect_block",
        "world.inspect_area",
        "recipes.query",
        "storage.snapshot",
        "storage.nearby",
        "storage.regions",
        "ui.highlight",
        "ui.map_overlay",
        "ui.map_import",
      ],
      recipes: BASE_RECIPES,
      inventory: {
        scope: "player_inventory",
        items: [{ itemId: "minecraft:iron_ingot", count: 5, displayName: "铁锭" }],
        omittedScopes: [],
        complete: true,
      },
      quests: null,
    };
  }

  if (scenario === "lan-open") {
    return {
      sessionId,
      dataRevision: 1,
      world: { ...baseWorld, openToLan: true },
      capabilities: defaultCapabilities,
      recipes: BASE_RECIPES,
      inventory: {
        scope: "player_inventory",
        items: [],
        omittedScopes: [],
        complete: true,
      },
      quests: null,
    };
  }

  return {
    sessionId,
    dataRevision: 3,
    world: baseWorld,
    capabilities: defaultCapabilities,
    recipes: BASE_RECIPES,
    inventory: {
      scope: "player_inventory",
      items: [
        { itemId: "minecraft:iron_ingot", count: 5, displayName: "铁锭" },
        { itemId: "minecraft:chest", count: 8, displayName: "箱子" },
      ],
      omittedScopes: ["ae2_network"],
      complete: false,
    },
    quests: {
      teamId: "team-1",
      teamName: "Solo Builder",
      nodes: [
        {
          id: "7382910485719283745",
          title: "第一台压片机",
          chapter: "工业起步",
          completed: true,
          unlocked: true,
          dependencyMode: "all",
          dependencies: [],
        },
        {
          id: "7382910485719283746",
          title: "铁板量产",
          chapter: "工业起步",
          completed: false,
          unlocked: true,
          dependencyMode: "all",
          dependencies: ["7382910485719283745"],
        },
        {
          id: "7382910485719283747",
          title: "铁齿轮加工",
          chapter: "工业起步",
          completed: false,
          unlocked: false,
          dependencyMode: "all",
          dependencies: ["7382910485719283746"],
        },
        {
          id: "7382910485719283748",
          title: "AE2 仓储网络",
          chapter: "自动化进阶",
          completed: false,
          unlocked: false,
          dependencyMode: "all",
          dependencies: ["7382910485719283747"],
        },
        {
          id: "7382910485719283749",
          title: "基础供电检查",
          chapter: "自动化进阶",
          completed: false,
          unlocked: true,
          dependencyMode: "any",
          dependencies: [],
        },
      ],
    },
  };
}

export class MockDataSource implements GameDataSource {
  readonly kind = "mock" as const;
  private currentScenario: MockScenario;
  private state: ScenarioState;
  private activeHighlightCount = 0;
  private mapModsEnabled: boolean;
  private allowCommands: boolean;
  private placedBackpackEnabled: boolean;
  private customSaveFingerprint?: string;
  private shownMapRegions: ResolvedRegionTarget[] = [];
  private shownMapWaypoints: WaypointRecord[] = [];
  private mockFrontiers: ImportedFrontierEntry[] = structuredClone(DEFAULT_MOCK_FRONTIERS);
  private regionScanFaults?: MockRegionScanFaults;
  private networkStorageBusProxyMode = false;
  /** Per-save isolated MineAgent private chapter store (keyed by worldId). */
  private privateChaptersByWorld = new Map<string, MockPrivateChapterState>();
  private mockIdCounter = 0n;
  private failNextPrivateQuestWrite = false;
  private mockCorruptedReasonByWorld = new Map<string, string>();
  private mockRemovedItems = new Set<string>();
  private scanCursors = new Map<
    string,
    {
      sessionId: string;
      dataRevision: number;
      dimension: string;
      regionsRevision: number;
      regionsSignature: string;
      remainingChunks: Array<{ cx: number; cz: number }>;
      seenIds: Set<string>;
      expiresAtMs: number;
    }
  >();

  constructor(scenario: MockScenario = "default", options?: MockDataSourceOptions) {
    this.currentScenario = scenario;
    this.mapModsEnabled = options?.mapModsEnabled ?? true;
    this.allowCommands = options?.allowCommands ?? true;
    this.placedBackpackEnabled = options?.includePlacedBackpack ?? false;
    this.customSaveFingerprint = options?.saveFingerprint;
    this.state = buildScenario(scenario, createMockSessionId(), this.customSaveFingerprint);
  }

  /** Test hook to toggle allowCommands on MockDataSource. */
  setAllowCommands(enabled: boolean): void {
    this.allowCommands = enabled;
  }

  /** Test hook for #42: include a placed sophisticatedbackpacks:gold_backpack without altering default M6/M8/M9 fixture totals. */
  setPlacedBackpackEnabled(enabled: boolean): void {
    this.placedBackpackEnabled = enabled;
    this.scanCursors.clear();
  }

  /** Simulates switching worlds/saves and invalidating the previous sessionId. */
  switchScenario(scenario: MockScenario): string {
    this.currentScenario = scenario;
    this.activeHighlightCount = 0;
    this.shownMapRegions = [];
    this.shownMapWaypoints = [];
    this.regionScanFaults = undefined;
    this.scanCursors.clear();
    this.state = buildScenario(scenario, createMockSessionId(), this.customSaveFingerprint);
    return this.state.sessionId;
  }

  /** Fault-injection hook for testing M9 partial/unreadable region scans (B4). */
  setRegionScanFaults(faults: MockRegionScanFaults | undefined): void {
    this.regionScanFaults = faults ? { ...faults } : undefined;
    this.scanCursors.clear();
  }

  /** Test hook for M11 Storage Bus proxy controller overlap simulation. */
  setNetworkStorageBusProxyMode(enabled: boolean): void {
    this.networkStorageBusProxyMode = enabled;
  }

  /** Simulates restarting/reloading the same world: worldId stays identical, sessionId updates. */
  restartWorld(): string {
    this.activeHighlightCount = 0;
    this.shownMapRegions = [];
    this.shownMapWaypoints = [];
    this.scanCursors.clear();
    this.state = buildScenario(this.currentScenario, createMockSessionId(), this.customSaveFingerprint);
    return this.state.sessionId;
  }

  /** Simulates uninstalling/installing map mods (JourneyMap & MapFrontiers). */
  setMapModsEnabled(enabled: boolean): void {
    this.mapModsEnabled = enabled;
    if (!enabled) {
      this.shownMapRegions = [];
      this.shownMapWaypoints = [];
    }
  }

  /** Simulates same-path world recreation with a new saveFingerprint (rotates sessionId). */
  setSaveFingerprint(fingerprint: string | undefined): string {
    this.customSaveFingerprint = fingerprint;
    this.activeHighlightCount = 0;
    this.shownMapRegions = [];
    this.shownMapWaypoints = [];
    this.scanCursors.clear();
    this.state = buildScenario(this.currentScenario, createMockSessionId(), this.customSaveFingerprint);
    return this.state.sessionId;
  }

  setMockFrontiers(frontiers: ImportedFrontierEntry[]): void {
    this.mockFrontiers = structuredClone(frontiers);
  }

  getMapOverlayState(): { regions: ResolvedRegionTarget[]; waypoints: WaypointRecord[] } {
    return {
      regions: structuredClone(this.shownMapRegions),
      waypoints: structuredClone(this.shownMapWaypoints),
    };
  }

  /** Simulates a /reload datapack change bumping dataRevision. */
  bumpDataRevision(): number {
    this.state.dataRevision += 1;
    this.scanCursors.clear();
    return this.state.dataRevision;
  }

  /** Alias for bumpDataRevision() simulating /reload invalidating scan cursors. */
  reloadData(): number {
    return this.bumpDataRevision();
  }

  /** Simulates opening or closing LAN on the active world. */
  setOpenToLan(openToLan: boolean): void {
    this.state.world = { ...this.state.world, openToLan };
    if (openToLan) {
      this.scanCursors.clear();
    }
  }

  getCurrentWorldId(): string {
    return computeWorkspaceId(this.state.world);
  }

  getCurrentSessionId(): string {
    return this.state.sessionId;
  }

  getCurrentDataRevision(): number {
    return this.state.dataRevision;
  }

  private getEffectiveCapabilities(): Capability[] {
    let caps = [...this.state.capabilities];
    if (!this.mapModsEnabled) {
      caps = caps.filter((c) => c !== "ui.map_overlay" && c !== "ui.map_import");
    }
    if (!this.allowCommands || !this.state.world.isSingleplayer || this.state.world.openToLan) {
      caps = caps.filter((c) => c !== "world.run_command");
    }
    return caps;
  }

  private assertSession(sessionId?: string): void {
    if (!this.state.world.isSingleplayer || this.state.world.openToLan) {
      throw new AdvisorError(
        "NOT_SINGLEPLAYER",
        "World queries are disabled outside private singleplayer sessions."
      );
    }
    if (sessionId !== undefined && sessionId !== this.state.sessionId) {
      throw new AdvisorError("SESSION_EXPIRED", `Session "${sessionId}" is no longer active.`, {
        activeWorldId: this.getCurrentWorldId(),
        activeSessionId: this.state.sessionId,
      });
    }
  }

  private assertCapability(cap: Capability): void {
    const caps = this.getEffectiveCapabilities();
    if (!caps.includes(cap)) {
      throw new AdvisorError("CAPABILITY_UNAVAILABLE", `Capability "${cap}" is not available.`, {
        available: caps,
      });
    }
  }

  private wrap<T>(data: T): DataEnvelope<T> {
    return {
      worldId: this.getCurrentWorldId(),
      sessionId: this.state.sessionId,
      dataRevision: this.state.dataRevision,
      source: this.kind,
      sampledAt: new Date().toISOString(),
      data,
    };
  }

  async getProfile(sessionId?: string): Promise<DataEnvelope<PackProfile>> {
    this.assertSession(sessionId);
    const caps = this.getEffectiveCapabilities();
    return this.wrap({
      world: { ...this.state.world },
      mcVersion: "1.21.1",
      loader: "neoforge",
      loaderVersion: "21.1.233",
      mods: [
        { id: "minecraft", version: "1.21.1" },
        { id: "neoforge", version: "21.1.233" },
        ...(caps.includes("quests.progress")
          ? [{ id: "ftbquests", version: "2101.1.0" }]
          : []),
        ...(caps.includes("ui.map_overlay")
          ? [{ id: "journeymap", version: "6.0.11" }]
          : []),
        ...(caps.includes("ui.map_import")
          ? [{ id: "mapfrontiers", version: "3.0.0-beta.15" }]
          : []),
      ],
      capabilities: caps,
      dimensions: structuredClone(DEFAULT_MOCK_DIMENSIONS),
      coverage: {
        recipes: "full_snapshot",
        notes: ["Mock dataset with Tag candidates, catalyst, probabilistic output, and cycle sample."],
      },
    });
  }

  async getPlayerContext(sessionId?: string): Promise<DataEnvelope<PlayerContext>> {
    this.assertSession(sessionId);
    this.assertCapability("player.state");
    return this.wrap({
      playerUuid: "00000000-0000-0000-0000-000000000001",
      playerName: "Player",
      dimension: "minecraft:overworld",
      position: { x: 12, y: 64, z: -8 },
      mainHand: { itemId: "minecraft:iron_ingot", count: 5, displayName: "铁锭" },
      lookingAt: {
        blockId: "minecraft:furnace",
        x: 14,
        y: 64,
        z: -8,
        face: "north",
        dimension: "minecraft:overworld",
      },
      gamePaused: false,
      equipment: {
        available: true,
        selectedHotbarSlot: 0,
        slots: [
          {
            slot: "mainhand",
            status: "occupied",
            hotbarSlot: 0,
            referencesHotbarSlot: true,
            item: {
              itemId: "minecraft:iron_ingot",
              count: 5,
              displayName: "铁锭",
              damageable: false,
              damage: null,
              maxDamage: null,
              remainingDurability: null,
              enchantments: [],
            },
          },
          { slot: "offhand", status: "empty", item: null },
          {
            slot: "head",
            status: "occupied",
            item: {
              itemId: "minecraft:diamond_helmet",
              count: 1,
              damageable: true,
              damage: 40,
              maxDamage: 363,
              remainingDurability: 323,
              enchantments: [{ id: "minecraft:protection", level: 4 }],
            },
          },
          {
            slot: "chest",
            status: "occupied",
            item: {
              itemId: "minecraft:iron_chestplate",
              count: 1,
              damageable: true,
              damage: 210,
              maxDamage: 240,
              remainingDurability: 30,
              enchantments: [{ id: "minecraft:unbreaking", level: 1 }],
            },
          },
          { slot: "legs", status: "empty", item: null },
          { slot: "feet", status: "empty", item: null },
        ],
      },
    });
  }

  async inspectBlock(input: BlockInspectInput): Promise<DataEnvelope<BlockInspectResult>> {
    this.assertSession(input.sessionId);
    this.assertCapability("world.inspect_block");

    const playerDim = "minecraft:overworld";
    const eyeX = 12;
    const eyeY = 65.62;
    const eyeZ = -8;

    const isCrosshair = input.x === undefined || input.y === undefined || input.z === undefined;
    const x = isCrosshair ? 14 : input.x!;
    const y = isCrosshair ? 64 : input.y!;
    const z = isCrosshair ? -8 : input.z!;
    const dim = input.dimension ?? playerDim;
    const targetSource = isCrosshair ? "crosshair" : "coordinates";
    const face = isCrosshair ? "north" : null;

    if (isCrosshair && input.dimension !== undefined && input.dimension !== playerDim) {
      return this.wrap({
        targetSource,
        targetFound: false,
        reason: "crosshair_dimension_mismatch",
        message:
          "Requested dimension conflicts with the crosshair target or player's current dimension; re-aim or pass explicit x/y/z coordinates.",
        dimension: playerDim,
        position: { x, y, z },
        face,
        sameDimension: false,
        distance: null,
        loaded: false,
        blockId: null,
        capabilities: [],
        itemViews: [],
        fluidViews: [],
        energyViews: [],
        machine: null,
      });
    }

    const sameDimension = dim === playerDim;
    const distance = sameDimension
      ? Math.round(Math.hypot(x + 0.5 - eyeX, y + 0.5 - eyeY, z + 0.5 - eyeZ) * 100) / 100
      : null;

    if (x === 999 && y === 64 && z === 999) {
      return this.wrap({
        targetSource,
        targetFound: false,
        reason: "chunk_unloaded",
        message: "Target block chunk is not currently loaded.",
        dimension: dim,
        position: { x, y, z },
        face,
        sameDimension,
        distance,
        loaded: false,
        blockId: null,
        capabilities: [],
        itemViews: [],
        fluidViews: [],
        energyViews: [],
        machine: null,
      });
    }

    const withResample = (res: BlockInspectResult): DataEnvelope<BlockInspectResult> => {
      if (input.expectedBlockId && res.blockId && input.expectedBlockId !== res.blockId) {
        return this.wrap({
          ...res,
          resampled: true,
          previousBlockId: input.expectedBlockId,
        });
      }
      return this.wrap(res);
    };

    // Double chest halves (101,64,-18) and (102,64,-18) return identical canonical snapshot.
    if ((x === 101 || x === 102) && y === 64 && z === -18) {
      const canonicalId = `double_chest:${dim}:101,64,-18|102,64,-18`;
      const halves = [
        { x: 101, y: 64, z: -18 },
        { x: 102, y: 64, z: -18 },
      ];
      return withResample({
        targetSource,
        targetFound: true,
        reason: null,
        message: null,
        dimension: dim,
        position: { x, y, z },
        face,
        sameDimension,
        distance,
        loaded: true,
        blockId: "minecraft:chest",
        blockName: "Chest",
        hasBlockEntity: true,
        resampled: false,
        skipped: false,
        capabilities: ["items"],
        itemViews: [
          {
            source: "double_chest",
            relation: "primary",
            canonicalId,
            sides: ["unsided"],
            totalSlots: 54,
            occupiedSlots: 2,
            partial: false,
            items: [{ itemId: "minecraft:iron_ingot", count: 16 }],
            slots: [
              { slot: 0, itemId: "minecraft:iron_ingot", count: 7 },
              { slot: 27, itemId: "minecraft:iron_ingot", count: 9 },
            ],
          },
        ],
        fluidViews: [],
        energyViews: [],
        machine: {
          kind: "double_chest",
          facing: "north",
          chestType: x === 101 ? "left" : "right",
          doubleChest: {
            canonicalId,
            halves,
            partnerLoaded: true,
            partial: false,
          },
        },
      });
    }

    if (x === 104 && y === 64 && z === -18) {
      return withResample({
        targetSource,
        targetFound: true,
        reason: null,
        message: null,
        dimension: dim,
        position: { x, y, z },
        face,
        sameDimension,
        distance,
        loaded: true,
        blockId: "minecraft:hopper",
        blockName: "Hopper",
        hasBlockEntity: true,
        resampled: false,
        skipped: false,
        capabilities: ["items"],
        itemViews: [
          {
            source: "item_handler",
            relation: "primary",
            sides: ["unsided"],
            totalSlots: 5,
            occupiedSlots: 1,
            items: [{ itemId: "minecraft:iron_ore", count: 2 }],
            slots: [{ slot: 0, itemId: "minecraft:iron_ore", count: 2 }],
          },
        ],
        fluidViews: [],
        energyViews: [],
        machine: {
          kind: "hopper",
          facing: "down",
          enabled: false,
          redstoneLocked: true,
          transferCooldown: 0,
        },
      });
    }

    if (x === 105 && y === 64 && z === -18) {
      return withResample({
        targetSource,
        targetFound: true,
        reason: null,
        message: null,
        dimension: dim,
        position: { x, y, z },
        face,
        sameDimension,
        distance,
        loaded: true,
        blockId: "minecraft:dispenser",
        blockName: "Dispenser",
        hasBlockEntity: true,
        resampled: false,
        skipped: false,
        capabilities: ["items"],
        itemViews: [
          {
            source: "item_handler",
            relation: "primary",
            sides: ["unsided"],
            totalSlots: 9,
            occupiedSlots: 1,
            items: [{ itemId: "minecraft:arrow", count: 16 }],
            slots: [{ slot: 0, itemId: "minecraft:arrow", count: 16 }],
          },
        ],
        fluidViews: [],
        energyViews: [],
        machine: {
          kind: "dispenser",
          facing: "north",
          triggered: false,
        },
      });
    }

    if (x === 106 && y === 64 && z === -18) {
      return withResample({
        targetSource,
        targetFound: true,
        reason: null,
        message: null,
        dimension: dim,
        position: { x, y, z },
        face,
        sameDimension,
        distance,
        loaded: true,
        blockId: "minecraft:chest",
        blockName: "Locked Chest",
        hasBlockEntity: true,
        resampled: false,
        skipped: true,
        skipReason: "locked_container",
        capabilities: [],
        itemViews: [],
        fluidViews: [],
        energyViews: [],
        machine: {
          kind: "chest",
          facing: "north",
          chestType: "single",
        },
        warnings: ["Skipped reading container contents: locked_container"],
      });
    }

    if (x === 107 && y === 64 && z === -18) {
      return withResample({
        targetSource,
        targetFound: true,
        reason: null,
        message: null,
        dimension: dim,
        position: { x, y, z },
        face,
        sameDimension,
        distance,
        loaded: true,
        blockId: "minecraft:lever",
        blockName: "Lever",
        hasBlockEntity: false,
        resampled: false,
        skipped: false,
        capabilities: [],
        itemViews: [],
        fluidViews: [],
        energyViews: [],
        machine: {
          kind: "lever",
          facing: "north",
          powered: true,
          attachFace: "wall",
        },
      });
    }

    if (x === 108 && y === 64 && z === -18) {
      return withResample({
        targetSource,
        targetFound: true,
        reason: null,
        message: null,
        dimension: dim,
        position: { x, y, z },
        face,
        sameDimension,
        distance,
        loaded: true,
        blockId: "sophisticatedbackpacks:gold_backpack",
        blockName: "Gold Backpack",
        hasBlockEntity: true,
        resampled: false,
        skipped: false,
        capabilities: ["items", "fluids", "energy"],
        itemViews: [
          {
            source: "item_handler",
            relation: "primary",
            sides: ["unsided"],
            totalSlots: 81,
            occupiedSlots: 2,
            items: [
              { itemId: "minecraft:iron_ingot", count: 12, displayName: "铁锭" },
              { itemId: "minecraft:redstone", count: 16, displayName: "Redstone Dust" },
            ],
            slots: [
              { slot: 0, itemId: "minecraft:iron_ingot", count: 12, displayName: "铁锭" },
              { slot: 1, itemId: "minecraft:redstone", count: 16, displayName: "Redstone Dust" },
            ],
          },
        ],
        fluidViews: [],
        energyViews: [],
        machine: { kind: "generic_container" },
      });
    }

    if (x === 14 && y === 64 && z === -8) {
      return withResample({
        targetSource,
        targetFound: true,
        reason: null,
        message: null,
        dimension: dim,
        position: { x, y, z },
        face,
        sameDimension,
        distance,
        loaded: true,
        blockId: "minecraft:furnace",
        blockName: "Furnace",
        hasBlockEntity: true,
        resampled: false,
        skipped: false,
        capabilities: ["items"],
        itemViews: [
          {
            source: "vanilla_container",
            relation: "primary",
            sides: ["unsided"],
            totalSlots: 3,
            occupiedSlots: 1,
            items: [{ itemId: "minecraft:iron_ore", count: 4 }],
            slots: [{ slot: 0, itemId: "minecraft:iron_ore", count: 4 }],
          },
        ],
        fluidViews: [],
        energyViews: [],
        machine: {
          kind: "furnace",
          facing: "west",
          lit: false,
          input: { slot: 0, itemId: "minecraft:iron_ore", count: 4 },
          fuel: null,
          output: null,
          outputFull: false,
          burnTimeRemaining: 0,
          burnTimeTotal: 0,
          cookProgress: 0,
          cookTimeTotal: 200,
        },
      });
    }

    if (input.expectedBlockId && input.expectedBlockId !== "minecraft:air") {
      return this.wrap({
        targetSource,
        targetFound: false,
        reason: "block_removed",
        message: "Target block was removed or is now air; re-aim or refresh coordinates.",
        dimension: dim,
        position: { x, y, z },
        face,
        sameDimension,
        distance,
        loaded: true,
        blockId: "minecraft:air",
        blockName: "Air",
        hasBlockEntity: false,
        resampled: true,
        previousBlockId: input.expectedBlockId,
        capabilities: [],
        itemViews: [],
        fluidViews: [],
        energyViews: [],
        machine: { kind: "generic_block" },
      });
    }

    return withResample({
      targetSource,
      targetFound: true,
      reason: null,
      message: null,
      dimension: dim,
      position: { x, y, z },
      face,
      sameDimension,
      distance,
      loaded: true,
      blockId: "minecraft:air",
      blockName: "Air",
      hasBlockEntity: false,
      resampled: false,
      skipped: false,
      capabilities: [],
      itemViews: [],
      fluidViews: [],
      energyViews: [],
      machine: { kind: "generic_block" },
    });
  }

  async queryRecipes(input: RecipeQueryInput): Promise<DataEnvelope<RecipeQueryResult>> {
    this.assertSession(input.sessionId);
    this.assertCapability("recipes.query");

    if (input.dataRevision !== undefined && input.dataRevision !== this.state.dataRevision) {
      throw new AdvisorError(
        "SESSION_EXPIRED",
        `Recipe revision ${input.dataRevision} is stale; current revision is ${this.state.dataRevision}.`,
        {
          activeWorldId: this.getCurrentWorldId(),
          activeSessionId: this.state.sessionId,
          currentDataRevision: this.state.dataRevision,
        }
      );
    }

    const q = input.itemKey?.trim().toLowerCase();
    const matched = q
      ? this.state.recipes.filter((r) =>
          r.outputs.some((o) => {
            const idMatch = o.itemId.toLowerCase().includes(q);
            const names = LOCALIZED_NAMES[o.itemId] ?? [];
            return idMatch || names.some((n) => n.toLowerCase().includes(q));
          })
        )
      : this.state.recipes;

    const offset = input.cursor ? Number.parseInt(input.cursor, 10) || 0 : 0;
    const limit = Math.max(1, Math.min(input.limit ?? 20, 200));
    const page = matched.slice(offset, offset + limit);
    const nextCursor = offset + limit < matched.length ? String(offset + limit) : null;

    return this.wrap({
      items: structuredClone(page),
      nextCursor,
      coverage: "full_snapshot",
      unparsedCount: 0,
    });
  }

  async getInventory(
    scope?: string,
    sessionId?: string,
    options?: InventoryReadOptions
  ): Promise<DataEnvelope<InventorySnapshot>> {
    const requestedScope = normalizeInventoryScope(scope, "scope");
    this.assertSession(sessionId);
    this.assertCapability("storage.snapshot");

    if (requestedScope === "ae2_network" || requestedScope === "storage_network") {
      const networkInput: NetworkInventoryBridgeInput = {
        sessionId,
        ...(options?.networkIds ? { networkIds: options.networkIds } : {}),
        ...(options?.itemId ? { itemId: options.itemId } : {}),
        ...(options?.componentsKey ? { componentsKey: options.componentsKey } : {}),
        ...(options?.query ? { query: options.query } : {}),
        ...(options?.page !== undefined ? { page: options.page } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      };
      const netEnvelope = options?.drainNetworkPages
        ? await readAllNetworkInventoryPages((page, limit) => this.readNetworkInventory({ ...networkInput, page, limit }))
        : await this.readNetworkInventory(networkInput);
      const net = netEnvelope.data;
      const playerItems =
        options?.includePlayer === true
          ? this.state.inventory.items.filter((it) => {
              if (options.itemId && it.itemId !== options.itemId) return false;
              if (options.componentsKey && it.componentsKey !== options.componentsKey) return false;
              return true;
            })
          : undefined;
      const omittedScopeReasons: OmittedScopeReason[] = [
        { scope: "containers", reason: "Physical world containers outside AE2/RS storage network are not scanned in ae2_network scope." },
        { scope: "backpacks", reason: "Carried or nested backpacks are excluded from storage network snapshot." },
      ];
      if (!options?.includePlayer) {
        omittedScopeReasons.push({ scope: "player_inventory", reason: "Player inventory was not requested (includePlayer=false)." });
      }
      const details: NetworkInventoryDetails = {
        networkKind: net.networkKind,
        networkIds: net.networks.map((n) => n.networkId),
        networks: net.networks,
        items: net.items,
        fluids: net.fluids,
        otherStacksSummary: net.otherStacksSummary,
        pagination: net.pagination,
        coverage: net.coverage,
        ...(net.stats ? { stats: net.stats } : {}),
      };
      const networkIncompleteReasons = networkInventoryIncompleteReasons(net);
      if (networkIncompleteReasons.length > 0) {
        omittedScopeReasons.push({ scope: "ae2_network", reason: networkIncompleteReasons.join(" ") });
      }
      return this.wrap({
        scope: requestedScope,
        items: mergeItemStacks(net.items, playerItems),
        fluids: net.fluids,
        otherStacksSummary: net.otherStacksSummary,
        omittedScopes: omittedScopeReasons.map((r) => r.scope),
        omittedScopeReasons,
        complete: networkIncompleteReasons.length === 0,
        network: details,
      });
    }

    if (requestedScope === "regions") {
      this.assertCapability("storage.regions");
      const resolvedRegions = options?.resolvedRegions;
      if (!resolvedRegions || resolvedRegions.length === 0) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          'regionIds / resolvedRegions must be a non-empty array when scope is "regions".'
        );
      }

      const drainAll = options?.cursor === undefined;
      const displayPage = options?.page ?? 0;
      const displayLimit = options?.limit ?? 20;

      const seenStorage = new Map<string, NearbyContainerSource>();
      const seenMachines = new Map<string, NearbyContainerSource>();
      const seenProxies = new Map<string, NearbyContainerSource>();
      const unloadedDirSet = new Set<string>();
      const skippedSources: Array<{ position: { x: number; y: number; z: number }; blockId?: string; skipReason: string }> = [];
      const unverifiedDetails: UnverifiedSourceDetail[] = [];
      const warnings: string[] = [];

      let firstScan: RegionScanResult | null = null;
      let nextCursor: string | undefined = options?.cursor;
      let requestedChunks = 0;
      let loadedChunks = 0;
      let unloadedChunks = 0;
      let scannedCandidates = 0;
      let skippedCandidates = 0;
      let unverifiedSources = 0;
      let slices = 0;
      let maxSliceMs = 0;
      let totalMs = 0;
      let lastCompletedAt = new Date().toISOString();
      let truncated = false;
      let finalScanCursor: string | null = null;
      let finalHasMoreBatches = false;

      const mergeSrc = (map: Map<string, NearbyContainerSource>, src: NearbyContainerSource) => {
        const prev = map.get(src.sourceId);
        if (!prev) {
          map.set(src.sourceId, structuredClone(src));
          return;
        }
        const ids = new Set<string>([...(prev.regionIds ?? []), ...(src.regionIds ?? [])]);
        prev.regionIds = [...ids];
      };

      for (let batch = 0; batch < (drainAll ? 16 : 1); batch += 1) {
        const scanEnv = await this.scanRegion({
          sessionId: this.state.sessionId,
          regionsRevision: options?.regionsRevision ?? 0,
          regions: resolvedRegions,
          mode: "inventory",
          ...(options?.itemId !== undefined ? { itemId: options.itemId } : {}),
          ...(options?.componentsKey !== undefined ? { componentsKey: options.componentsKey } : {}),
          ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
          page: drainAll ? 0 : displayPage,
          limit: drainAll ? 256 : displayLimit,
        });
        const payload = scanEnv.data;
        if (!firstScan) firstScan = payload;

        for (const s of payload.sources ?? []) mergeSrc(seenStorage, s);
        for (const s of payload.machineSources ?? []) mergeSrc(seenMachines, s);
        for (const s of payload.proxySources ?? []) mergeSrc(seenProxies, s);
        for (const d of payload.coverage.unloadedDirections) unloadedDirSet.add(d);
        for (const w of payload.warnings ?? []) {
          if (!warnings.includes(w)) warnings.push(w);
        }
        for (const sk of payload.coverage.skippedSources ?? []) skippedSources.push(sk);
        for (const uv of payload.coverage.unverifiedSourceDetails ?? []) unverifiedDetails.push(uv);

        requestedChunks += payload.coverage.requestedChunks;
        loadedChunks += payload.coverage.loadedChunks;
        unloadedChunks += payload.coverage.unloadedChunks;
        scannedCandidates += payload.coverage.scannedCandidates;
        skippedCandidates += payload.coverage.skippedCandidates;
        unverifiedSources += payload.coverage.unverifiedSources;
        slices += payload.coverage.stats?.slices ?? 0;
        maxSliceMs = Math.max(maxSliceMs, payload.coverage.stats?.maxSliceMs ?? 0);
        totalMs += payload.coverage.stats?.totalMs ?? 0;
        lastCompletedAt = payload.coverage.samplingWindow.completedAt;
        finalScanCursor = payload.scanCursor;
        finalHasMoreBatches = payload.hasMoreBatches;
        truncated = payload.coverage.truncated || finalHasMoreBatches;

        if (!drainAll || !finalHasMoreBatches || !finalScanCursor) {
          break;
        }
        nextCursor = finalScanCursor;
      }

      const allStorage = [...seenStorage.values()];
      const allMachines = [...seenMachines.values()];
      const allProxies = [...seenProxies.values()];

      const useUpstreamItems = !drainAll && Array.isArray(firstScan?.items);
      const agg = new Map<string, ItemStack>();
      if (useUpstreamItems) {
        for (const it of firstScan?.items ?? []) {
          const key = it.componentsKey ? `${it.itemId}#${it.componentsKey}` : it.itemId;
          const prev = agg.get(key);
          if (prev) prev.count += it.count;
          else agg.set(key, { ...it });
        }
      } else {
        for (const src of allStorage) {
          for (const it of src.items) {
            const key = it.componentsKey ? `${it.itemId}#${it.componentsKey}` : it.itemId;
            const prev = agg.get(key);
            if (prev) prev.count += it.count;
            else agg.set(key, { ...it });
          }
        }
      }

      const matchesFilter = (item: ItemStack): boolean => {
        if (options?.itemId && item.itemId !== options.itemId) return false;
        if (options?.componentsKey && item.componentsKey !== options.componentsKey) return false;
        return true;
      };

      const playerReadable =
        options?.includePlayer === true && !this.regionScanFaults?.playerInventoryUnreadable;
      const playerItems = playerReadable
        ? structuredClone(this.state.inventory.items.filter(matchesFilter))
        : undefined;

      const omittedScopeReasons: OmittedScopeReason[] = [
        {
          scope: "ae2_network",
          reason: "AE2/RS storage networks are not directly readable by region container scan.",
        },
        {
          scope: "backpacks",
          reason: "Carried or nested backpacks are excluded from region container scan.",
        },
        {
          scope: "machine_slots",
          reason: "Machine input, fuel, and output slots are excluded from storage inventory by default.",
        },
        {
          scope: "proxy_controllers",
          reason: "Suspected storage proxy controllers are excluded to prevent double-counting.",
        },
        {
          scope: "worn_equipment",
          reason: "Worn armor and offhand equipment are excluded from inventory stock.",
        },
      ];
      if (unloadedChunks > 0) {
        omittedScopeReasons.push({
          scope: "unloaded_chunks",
          reason: `${unloadedChunks} intersecting chunk(s) were unloaded and not force-loaded.`,
        });
      }
      if (unverifiedSources > 0) {
        omittedScopeReasons.push({
          scope: "unverified_sources",
          reason: `${unverifiedSources} cross-boundary or partner-unloaded container source(s) could not be fully verified.`,
        });
      }
      if (skippedCandidates > 0) {
        omittedScopeReasons.push({
          scope: "skipped_containers",
          reason: `${skippedCandidates} candidate container(s) were skipped during scan (e.g. locked or ungenerated loot).`,
        });
      }
      if (options?.includePlayer === true && !playerReadable) {
        omittedScopeReasons.push({
          scope: "player_inventory",
          reason: "Player inventory could not be read during this query.",
        });
      }

      const start = Math.min(displayPage * displayLimit, allStorage.length);
      const end = Math.min(start + displayLimit, allStorage.length);
      const displaySources = drainAll && !options?.includeNetworks ? allStorage.slice(start, end) : allStorage;
      const totalSources = drainAll
        ? allStorage.length
        : (firstScan?.pagination.totalSources ?? allStorage.length);
      const hasMorePages = drainAll
        ? !options?.includeNetworks && end < allStorage.length
        : Boolean(firstScan?.pagination.hasMorePages);

      const samplingWindow = {
        startedAt: firstScan?.coverage.samplingWindow.startedAt ?? lastCompletedAt,
        completedAt: lastCompletedAt,
      };
      const regionMeta: RegionInspectRegionMeta[] = resolvedRegions.map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        dimension: r.dimension,
      }));
      const regionsDetails: RegionInventoryDetails = {
        regionIds: resolvedRegions.map((r) => r.id),
        regionsRevision: firstScan?.regionsRevision ?? (options?.regionsRevision ?? 0),
        regions: regionMeta,
        coverage: {
          requestedChunks,
          loadedChunks,
          unloadedChunks,
          unloadedDirections: [...unloadedDirSet],
          scannedCandidates,
          skippedCandidates,
          skippedSources,
          unverifiedSources,
          ...(unverifiedDetails.length > 0 ? { unverifiedSourceDetails: unverifiedDetails } : {}),
          ordinaryBlocksNote:
            firstScan?.coverage.ordinaryBlocksNote ??
            "Chunk block-entity scan covers block entities only; ordinary blocks without block entities require point inspection via world_inspect_block.",
          truncated,
          completeWithinScope:
            unloadedChunks === 0 &&
            skippedCandidates === 0 &&
            unverifiedSources === 0 &&
            !finalHasMoreBatches,
          samplingWindow,
          stats: {
            slices,
            maxSliceMs,
            totalMs: Math.round(totalMs * 100) / 100,
          },
        },
        sources: displaySources,
        machineSources: allMachines,
        proxySources: allProxies,
        ...(playerItems !== undefined ? { playerItems } : {}),
        pagination: {
          page: displayPage,
          pageSize: displayLimit,
          totalSources,
          hasMorePages,
        },
        scanCursor: finalScanCursor,
        hasMoreBatches: finalHasMoreBatches,
        ...(warnings.length > 0 ? { warnings } : {}),
        samplingWindow,
      };

      return this.wrap({
        scope: "regions",
        items: [...agg.values()],
        omittedScopes: omittedScopeReasons.map((r) => r.scope),
        omittedScopeReasons,
        complete: false,
        regions: regionsDetails,
      });
    }

    if (requestedScope === "nearby") {
      if (!this.state.capabilities.includes("storage.nearby")) {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          `Inventory scope "nearby" is not available in mock scenario "${this.currentScenario}" (supported scope: "${this.state.inventory.scope}").`,
          {
            requestedScope,
            supportedScopes: [this.state.inventory.scope],
            scenario: this.currentScenario,
          }
        );
      }

      const itemIdFilter = options?.itemId;
      const compFilter = options?.componentsKey;
      const matchesFilter = (item: ItemStack): boolean => {
        if (itemIdFilter && item.itemId !== itemIdFilter) return false;
        if (compFilter && item.componentsKey !== compFilter) return false;
        return true;
      };

      const filterSource = (src: NearbyContainerSource): NearbyContainerSource | null => {
        const filtered = src.items.filter(matchesFilter);
        if ((itemIdFilter || compFilter) && filtered.length === 0) return null;
        return { ...src, items: filtered };
      };

      const rawStorage: NearbyContainerSource[] = [
        {
          sourceId: "double_chest:minecraft:overworld:101,64,-18|102,64,-18",
          category: "storage",
          blockId: "minecraft:chest",
          blockName: "Chest",
          kind: "double_chest",
          positions: [
            { x: 101, y: 64, z: -18 },
            { x: 102, y: 64, z: -18 },
          ],
          distance: 89.57,
          direction: "east",
          items: [{ itemId: "minecraft:iron_ingot", count: 16, displayName: "铁锭" }],
          totalSlots: 54,
          occupiedSlots: 2,
          partial: false,
          crossesBoundary: false,
        },
        {
          sourceId: "chest:minecraft:overworld:102,67,-18",
          category: "storage",
          blockId: "minecraft:chest",
          blockName: "Chest",
          kind: "chest",
          positions: [{ x: 102, y: 67, z: -18 }],
          distance: 90.57,
          direction: "east",
          items: [{ itemId: "minecraft:iron_ingot", count: 11, displayName: "铁锭" }],
          totalSlots: 27,
          occupiedSlots: 1,
        },
        {
          sourceId: "barrel:minecraft:overworld:104,64,-18",
          category: "storage",
          blockId: "minecraft:barrel",
          blockName: "Barrel",
          kind: "barrel",
          positions: [{ x: 104, y: 64, z: -18 }],
          distance: 92.54,
          direction: "east",
          items: [{ itemId: "minecraft:iron_ingot", count: 7, displayName: "铁锭" }],
          totalSlots: 27,
          occupiedSlots: 1,
        },
        ...(this.placedBackpackEnabled
          ? [
              {
                sourceId: "backpack:minecraft:overworld:108,64,-18",
                category: "storage" as const,
                blockId: "sophisticatedbackpacks:gold_backpack",
                blockName: "Gold Backpack",
                kind: "backpack",
                positions: [{ x: 108, y: 64, z: -18 }],
                distance: 96.52,
                direction: "east",
                items: [
                  { itemId: "minecraft:iron_ingot", count: 12, displayName: "铁锭" },
                  { itemId: "minecraft:redstone", count: 16, displayName: "Redstone Dust" },
                ],
                totalSlots: 81,
                occupiedSlots: 2,
              },
            ]
          : []),
      ];

      const rawMachines: NearbyContainerSource[] = [
        {
          sourceId: "furnace:minecraft:overworld:104,67,-18",
          category: "machine",
          blockId: "minecraft:furnace",
          blockName: "Furnace",
          kind: "furnace",
          positions: [{ x: 104, y: 67, z: -18 }],
          distance: 92.55,
          direction: "east",
          items: [{ itemId: "minecraft:iron_ingot", count: 3, displayName: "铁锭" }],
          totalSlots: 3,
          occupiedSlots: 1,
        },
      ];

      const rawProxies: NearbyContainerSource[] = [
        {
          sourceId: "proxy_controller:minecraft:overworld:106,64,-18",
          category: "proxy_controller",
          blockId: "functionalstorage:storage_controller",
          blockName: "Storage Controller",
          kind: "proxy_controller",
          positions: [{ x: 106, y: 64, z: -18 }],
          distance: 94.53,
          direction: "east",
          items: [{ itemId: "minecraft:iron_ingot", count: 34, displayName: "铁锭" }],
          totalSlots: 300,
          occupiedSlots: 3,
          exclusionReason: "suspected_proxy_controller",
        },
      ];

      const storageSources = rawStorage
        .map(filterSource)
        .filter((s): s is NearbyContainerSource => s !== null);
      const machineSources = rawMachines
        .map(filterSource)
        .filter((s): s is NearbyContainerSource => s !== null);
      const proxySources = rawProxies
        .map(filterSource)
        .filter((s): s is NearbyContainerSource => s !== null);

      const agg = new Map<string, ItemStack>();
      for (const src of storageSources) {
        for (const it of src.items) {
          const key = it.componentsKey ? `${it.itemId}#${it.componentsKey}` : it.itemId;
          const prev = agg.get(key);
          if (prev) prev.count += it.count;
          else agg.set(key, { ...it });
        }
      }

      const radiusXZ = options?.radiusXZ ?? 16;
      const radiusY = options?.radiusY ?? 8;
      const page = options?.page ?? 0;
      const limit = options?.limit ?? 20;
      const start = Math.min(page * limit, storageSources.length);
      const end = Math.min(start + limit, storageSources.length);
      const now = new Date().toISOString();

      return this.wrap({
        scope: "nearby",
        items: [...agg.values()],
        omittedScopes: ["ae2_network", "backpacks", "unloaded_chunks", "machine_slots", "proxy_controllers"],
        complete: false,
        nearby: {
          bounds: {
            dimension: "minecraft:overworld",
            origin: { x: 12, y: 64, z: -8 },
            minX: 12 - radiusXZ,
            maxX: 12 + radiusXZ,
            minY: 64 - radiusY,
            maxY: 64 + radiusY,
            minZ: -8 - radiusXZ,
            maxZ: -8 + radiusXZ,
          },
          coverage: {
            requestedChunks: 9,
            loadedChunks: 8,
            unloadedChunks: 1,
            unloadedDirections: ["east"],
            scannedCandidates: this.placedBackpackEnabled ? 6 : 5,
            skippedCandidates: 0,
            skippedSources: [],
            truncated: false,
            completeWithinScope: false,
            samplingWindow: { startedAt: now, completedAt: now },
            stats: { slices: 1, maxSliceMs: 0.42, totalMs: 0.85 },
          },
          sources: options?.includeNetworks ? storageSources : storageSources.slice(start, end),
          machineSources,
          proxySources,
          ...(options?.includePlayer
            ? { playerItems: structuredClone(this.state.inventory.items.filter(matchesFilter)) }
            : {}),
          pagination: {
            page,
            pageSize: limit,
            totalSources: storageSources.length,
            hasMorePages: !options?.includeNetworks && end < storageSources.length,
          },
          scanCursor: null,
          hasMoreBatches: false,
          warnings: [],
        },
      });
    }

    const supportedScope = this.state.inventory.scope;
    const supportedScopes: string[] = [supportedScope];
    if (this.state.capabilities.includes("storage.nearby")) supportedScopes.push("nearby");
    if (this.state.capabilities.includes("storage.regions")) supportedScopes.push("regions");
    if (requestedScope !== undefined && requestedScope !== supportedScope) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Inventory scope "${requestedScope}" is not available in mock scenario "${this.currentScenario}" (supported scope: "${supportedScope}").`,
        {
          requestedScope,
          supportedScopes,
          scenario: this.currentScenario,
        }
      );
    }
    return this.wrap(structuredClone(this.state.inventory));
  }

  async highlightBlocks(input: HighlightInput): Promise<DataEnvelope<HighlightResult>> {
    this.assertSession(input.sessionId);
    this.assertCapability("ui.highlight");

    if (input.action === "clear") {
      const clearedCount = this.activeHighlightCount;
      this.activeHighlightCount = 0;
      return this.wrap({
        ok: true,
        action: "clear",
        active: false,
        clearedCount,
        dimension: null,
        positions: [],
        durationSeconds: null,
        expiresAt: null,
        label: null,
        color: null,
        reason: null,
        note: null,
      });
    }

    const dim = input.dimension ?? "minecraft:overworld";
    if (dim !== "minecraft:overworld") {
      return this.wrap({
        ok: false,
        action: "highlight",
        active: false,
        dimension: dim,
        reason: "dimension_mismatch",
        note: `Player is currently in minecraft:overworld, not ${dim}.`,
      });
    }

    const rawPositions = input.positions ?? [];
    const expected = input.expectedBlockId?.trim() || null;
    const validPositions: Array<{ x: number; y: number; z: number }> = [];
    const invalidPositions: Array<{
      x: number;
      y: number;
      z: number;
      reason: string;
      actualBlockId?: string | null;
      expectedBlockId?: string | null;
    }> = [];

    const mockBlockAt = (x: number, y: number, z: number): string | null => {
      if (x === 999 && y === 64 && z === 999) return null; // unloaded chunk
      if ((x === 101 || x === 102) && y === 64 && z === -18) return "minecraft:chest";
      if (x === 102 && y === 67 && z === -18) return "minecraft:chest";
      if (x === 104 && y === 64 && z === -18) return "minecraft:barrel";
      if (x === 104 && y === 67 && z === -18) return "minecraft:furnace";
      if (x === 14 && y === 64 && z === -8) return "minecraft:furnace";
      if (x === 105 && y === 64 && z === -18) return "minecraft:dispenser";
      if (x === 106 && y === 64 && z === -18) return "minecraft:chest";
      if (x === 107 && y === 64 && z === -18) return "minecraft:lever";
      if (x === 108 && y === 64 && z === -18) return "sophisticatedbackpacks:gold_backpack";
      return "minecraft:air";
    };

    const seeThrough = input.seeThrough ?? true;

    for (const p of rawPositions) {
      const actualId = mockBlockAt(p.x, p.y, p.z);
      if (actualId === null) {
        invalidPositions.push({
          x: p.x,
          y: p.y,
          z: p.z,
          reason: "chunk_unloaded",
          actualBlockId: null,
          expectedBlockId: expected,
        });
        continue;
      }
      if (actualId === "minecraft:air") {
        invalidPositions.push({
          x: p.x,
          y: p.y,
          z: p.z,
          reason: "block_removed",
          actualBlockId: actualId,
          expectedBlockId: expected,
        });
        continue;
      }
      if (expected !== null && expected !== actualId) {
        invalidPositions.push({
          x: p.x,
          y: p.y,
          z: p.z,
          reason: "block_replaced",
          actualBlockId: actualId,
          expectedBlockId: expected,
        });
        continue;
      }
      validPositions.push({ x: p.x, y: p.y, z: p.z });
    }

    if (validPositions.length === 0) {
      this.activeHighlightCount = 0;
      return this.wrap({
        ok: false,
        action: "highlight",
        active: false,
        dimension: dim,
        positions: [],
        invalidPositions,
        durationSeconds: null,
        expiresAt: null,
        label: input.label ?? null,
        color: null,
        seeThrough,
        reason: invalidPositions[0]?.reason ?? "invalid_target",
        note: "No valid loaded target blocks remained to highlight.",
      });
    }

    const durationSeconds = input.durationSeconds ?? 15;
    this.activeHighlightCount = validPositions.length;
    return this.wrap({
      ok: true,
      action: "highlight",
      active: true,
      dimension: dim,
      positions: validPositions,
      ...(invalidPositions.length > 0 ? { invalidPositions, partial: true } : {}),
      durationSeconds,
      expiresAt: new Date(Date.now() + durationSeconds * 1000).toISOString(),
      label: input.label ?? null,
      color: input.color ?? "#38BDF8",
      seeThrough,
      reason: null,
      note: null,
    });
  }

  async getQuestProgress(sessionId?: string): Promise<DataEnvelope<QuestProgress>> {
    this.assertSession(sessionId);
    this.assertCapability("quests.progress");
    if (!this.state.quests) {
      throw new AdvisorError("NOT_FOUND", "No quest progress data available.");
    }
    const worldId = computeWorkspaceId(this.state.world);
    const packNodes = structuredClone(this.state.quests.nodes);
    const privateChapter = this.privateChaptersByWorld.get(worldId);
    const privateNodes = privateChapter ? this.materializeMockPrivateNodes(privateChapter, packNodes) : [];
    return this.wrap({
      teamId: this.state.quests.teamId,
      teamName: this.state.quests.teamName,
      privateChapterId: privateChapter?.chapterId ?? null,
      privateChapterTitle: privateChapter?.chapterTitle ?? null,
      ...(this.mockCorruptedReasonByWorld.has(worldId)
        ? { privateChapterError: this.mockCorruptedReasonByWorld.get(worldId)! }
        : {}),
      nodes: [...packNodes, ...privateNodes],
    });
  }

  /** Test hook simulating write failure on next private quest upsert/remove. */
  setFailNextPrivateQuestWrite(fail: boolean): void {
    this.failNextPrivateQuestWrite = fail;
  }

  /** Test hook simulating corrupted/unreadable private_quests.json for a save. */
  setMockPrivateQuestFileCorrupted(reason: string | null, worldId?: string): void {
    const targetWorld = worldId ?? computeWorkspaceId(this.state.world);
    if (reason === null) this.mockCorruptedReasonByWorld.delete(targetWorld);
    else this.mockCorruptedReasonByWorld.set(targetWorld, reason);
  }

  /** Test hook simulating items removed by a modpack update. */
  setMockRemovedItems(itemIds: string[]): void {
    this.mockRemovedItems = new Set(itemIds);
  }

  /** Test hook simulating a pack quest removed by a modpack update. */
  removeMockPackQuest(questId: string): boolean {
    if (!this.state.quests) return false;
    const idx = this.state.quests.nodes.findIndex((n) => n.id === questId);
    if (idx < 0) return false;
    this.state.quests.nodes.splice(idx, 1);
    return true;
  }

  /** Test hook simulating offline/manual completion inside FTB Quests (item auto-detect or player checkmark). */
  completeMockQuestManually(questId: string, worldId?: string): boolean {
    const targetWorld = worldId ?? computeWorkspaceId(this.state.world);
    const chapter = this.privateChaptersByWorld.get(targetWorld);
    if (chapter) {
      const q = chapter.quests.find((entry) => entry.id === questId);
      if (q) {
        const now = new Date().toISOString();
        for (const t of q.tasks) {
          t.progress = t.count;
          t.completed = true;
        }
        q.completed = true;
        q.completedAt = now;
        return true;
      }
    }
    if (this.state.quests) {
      const pq = this.state.quests.nodes.find((n) => n.id === questId);
      if (pq) {
        pq.completed = true;
        pq.unlocked = true;
        return true;
      }
    }
    return false;
  }

  private nextMockQuestId(): string {
    this.mockIdCounter += 1n;
    return (8_100_000_000_000_000_000n + this.mockIdCounter).toString();
  }

  private computeMockDefinitionHash(q: MockPrivateQuestState): string {
    return createHash("sha256")
      .update(
        JSON.stringify({
          id: q.id,
          key: q.key,
          title: q.title,
          subtitle: q.subtitle ?? "",
          description: q.description ?? [],
          dependencyMode: q.dependencyMode ?? "all",
          dependencies: q.dependencies,
          tasks: q.tasks.map((t) => ({
            id: t.id,
            type: t.type,
            title: t.title ?? "",
            itemId: t.itemId ?? null,
            count: t.count,
            consumeItems: t.consumeItems,
          })),
        }),
        "utf8"
      )
      .digest("hex");
  }

  private normalizeMockCriterionText(raw: string | undefined): string {
    if (!raw) return "";
    return raw
      .replace(/\u3000/g, " ")
      .trim()
      .replace(/\s+/g, " ")
      .replace(/[。.,，；;！!？?：:、]+$/g, "")
      .trim();
  }

  private normalizeMockCriterionLines(lines: string[] | undefined): string[] {
    if (!lines || lines.length === 0) return [];
    return lines
      .map((l) => this.normalizeMockCriterionText(l))
      .filter((l) => l.length > 0);
  }

  private materializeMockPrivateNodes(chapter: MockPrivateChapterState, packNodes: QuestNode[]): QuestNode[] {
    const knownIds = new Set<string>([
      ...packNodes.map((n) => n.id),
      ...chapter.quests.map((q) => q.id),
    ]);
    const completedSet = new Set<string>(packNodes.filter((n) => n.completed).map((n) => n.id));
    for (const q of chapter.quests) {
      if (q.completed && q.tasks.length > 0 && q.tasks.every((t) => t.completed)) {
        completedSet.add(q.id);
      } else if (q.tasks.length > 0 && q.tasks.every((t) => t.completed)) {
        q.completed = true;
        completedSet.add(q.id);
      } else {
        q.completed = false;
        q.completedAt = null;
      }
    }
    return chapter.quests.map((q) => {
      const resolvedDeps = q.dependencies.filter((d) => knownIds.has(d));
      const missingDeps = q.dependencies.filter((d) => !knownIds.has(d));
      const missingItems = q.tasks
        .filter((t) => t.type === "item" && t.itemId && this.mockRemovedItems.has(t.itemId))
        .map((t) => `${t.itemId} ×${t.count}`);
      const blockedByDeps =
        (q.dependencyMode === "all" && missingDeps.length > 0) ||
        (q.dependencyMode === "any" && resolvedDeps.length === 0 && missingDeps.length > 0);
      const blockedByMissingRefs = blockedByDeps || missingItems.length > 0;
      const depsSatisfied =
        resolvedDeps.length === 0
          ? !blockedByDeps
          : q.dependencyMode === "any"
            ? resolvedDeps.some((d) => completedSet.has(d))
            : !blockedByDeps && resolvedDeps.every((d) => completedSet.has(d));
      const unlocked = q.completed || (!blockedByDeps && depsSatisfied);
      const warnings: string[] = [];
      if (missingDeps.length > 0) {
        warnings.push(
          `缺少前置任务，已保留原始定义${blockedByDeps ? "并锁定等待修复" : ""}: ${missingDeps.join(", ")}`
        );
      }
      if (missingItems.length > 0) {
        warnings.push(`缺少物品定义，已阻止自动完成（未替换为石头）: ${missingItems.join(", ")}`);
      }
      const tasks: QuestTaskInfo[] = q.tasks.map((t) => {
        const missingItem = t.type === "item" && Boolean(t.itemId && this.mockRemovedItems.has(t.itemId));
        return {
          id: t.id,
          type: t.type,
          ...(t.title ? { title: t.title } : {}),
          progress: t.progress,
          maxProgress: t.count,
          completed: t.completed,
          ...(t.itemId ? { itemId: t.itemId } : {}),
          count: t.count,
          consumeItems: t.consumeItems,
          ...(missingItem ? { missingItem: true } : {}),
        };
      });
      return {
        id: q.id,
        title: q.title,
        subtitle: q.subtitle,
        description: [...q.description],
        chapter: chapter.chapterTitle,
        chapterId: chapter.chapterId,
        isPrivate: true,
        key: q.key,
        definitionHash: this.computeMockDefinitionHash(q),
        completed: q.completed,
        unlocked,
        dependencyMode: q.dependencyMode,
        dependencies: [...q.dependencies],
        ...(missingDeps.length > 0 ? { missingDependencies: missingDeps } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(blockedByMissingRefs ? { blockedByMissingRefs: true } : {}),
        tasks,
      };
    });
  }

  async privateQuestAction(
    input: PrivateQuestBridgeInput
  ): Promise<DataEnvelope<PrivateQuestBridgeResult>> {
    this.assertSession(input.sessionId);
    this.assertCapability("quests.progress");
    this.assertCapability("quests.private");
    if (!this.state.quests) {
      throw new AdvisorError("NOT_FOUND", "No quest progress data available.");
    }

    const worldId = computeWorkspaceId(this.state.world);
    const corruptedReason = this.mockCorruptedReasonByWorld.get(worldId);
    if (corruptedReason) {
      throw new AdvisorError(
        "CONFLICT",
        `CONFLICT: existing private_quests.json is corrupted or unreadable (${corruptedReason}). Original file has been preserved untouched; please inspect, repair, or manually remove it to recover.`
      );
    }

    const packNodes = this.state.quests.nodes;
    const snapshot = (
      action: PrivateQuestBridgeInput["action"],
      extra?: Partial<PrivateQuestBridgeResult>
    ): DataEnvelope<PrivateQuestBridgeResult> => {
      const ch = this.privateChaptersByWorld.get(worldId) ?? null;
      return this.wrap({
        action,
        teamId: this.state.quests!.teamId,
        teamName: this.state.quests!.teamName,
        chapterId: ch?.chapterId ?? null,
        chapterTitle: ch?.chapterTitle ?? null,
        quests: ch ? this.materializeMockPrivateNodes(ch, packNodes) : [],
        ...extra,
      });
    };

    if (input.action === "get") {
      return snapshot("get");
    }

    if (input.action === "upsert") {
      const existingCh = this.privateChaptersByWorld.get(worldId);
      const ch: MockPrivateChapterState = existingCh
        ? structuredClone(existingCh)
        : {
            chapterId: this.nextMockQuestId(),
            chapterTitle: input.chapterTitle?.trim() || "MineAgent 私人任务",
            quests: [],
          };
      if (input.chapterTitle?.trim()) {
        ch.chapterTitle = input.chapterTitle.trim();
      }

      const keyToId = new Map<string, string>(ch.quests.map((q) => [q.key, q.id]));
      const results: PrivateQuestUpsertItemResult[] = [];
      const rawDepsByQuestId = new Map<string, string[]>();
      const prevSigByQuestId = new Map<string, string>();
      const isNewByQuestId = new Map<string, boolean>();
      const touchedQuestIds = new Set<string>();
      const declaredBatchKeys = new Set<string>();

      const sigOf = (q: MockPrivateQuestState) =>
        JSON.stringify({
          title: q.title,
          subtitle: q.subtitle ?? "",
          description: q.description ?? [],
          dependencyMode: q.dependencyMode ?? "all",
          dependencies: q.dependencies,
          tasks: q.tasks.map((t) => ({
            type: t.type,
            title: t.title ?? "",
            itemId: t.itemId ?? null,
            count: t.count,
            consumeItems: t.consumeItems,
          })),
        });

      const isTaskChanged = (
        oldTask: MockPrivateTaskState,
        newItemId: string | undefined,
        newCount: number,
        newConsumeItems: boolean,
        newTitle: string | undefined,
        questCriteriaChanged: boolean
      ): boolean => {
        if (oldTask.type === "item") {
          return (
            (oldTask.itemId ?? null) !== (newItemId ?? null) ||
            oldTask.count !== newCount ||
            oldTask.consumeItems !== newConsumeItems
          );
        }
        return (
          questCriteriaChanged ||
          this.normalizeMockCriterionText(oldTask.title) !== this.normalizeMockCriterionText(newTitle)
        );
      };

      const touchedQuests: MockPrivateQuestState[] = [];
      for (const spec of input.quests ?? []) {
        const reqKey = spec.key?.trim() || undefined;
        if (reqKey) {
          if (declaredBatchKeys.has(reqKey)) {
            throw new AdvisorError("INVALID_ARGUMENT", `Duplicate quest key "${reqKey}" in upsert batch.`);
          }
          declaredBatchKeys.add(reqKey);
        }
        const normTitle = spec.title.trim().toLowerCase().replace(/\s+/g, " ");
        let existing: MockPrivateQuestState | undefined;
        if (spec.id) {
          const existingById = ch.quests.find((q) => q.id === spec.id);
          if (!existingById) {
            if (packNodes.some((n) => n.id === spec.id)) {
              throw new AdvisorError("INVALID_ARGUMENT", `Cannot modify pack quest ${spec.id}.`);
            }
            throw new AdvisorError(
              "NOT_FOUND",
              `Private quest id "${spec.id}" not found (it may have been removed); omit id to create a new quest.`
            );
          }
          if (reqKey) {
            const existingByKey = ch.quests.find((q) => q.key === reqKey);
            if (existingByKey && existingByKey.id !== existingById.id) {
              throw new AdvisorError("INVALID_ARGUMENT", "Quest id and key refer to different private quests.");
            }
          }
          existing = existingById;
        } else if (reqKey) {
          existing = ch.quests.find((q) => q.key === reqKey);
          // Explicit key mismatch creates a new quest instead of overwriting another quest with the same title.
        } else {
          const titleMatches = ch.quests.filter(
            (q) => q.title.trim().toLowerCase().replace(/\s+/g, " ") === normTitle
          );
          if (titleMatches.length > 1) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              `Multiple private quests share title "${spec.title}"; specify key or id.`
            );
          }
          existing = titleMatches[0];
        }
        if (existing && touchedQuestIds.has(existing.id)) {
          throw new AdvisorError("INVALID_ARGUMENT", `Duplicate quest target in upsert batch: ${existing.id}`);
        }

        const isNew = !existing;
        const prevTasks = existing ? existing.tasks : [];
        const questCriteriaChanged =
          !isNew &&
          (this.normalizeMockCriterionText(existing!.title) !== this.normalizeMockCriterionText(spec.title) ||
            JSON.stringify(this.normalizeMockCriterionLines(existing!.description)) !==
              JSON.stringify(this.normalizeMockCriterionLines(spec.description)));

        const claimedOldIds = new Set<string>();
        const assigned: Array<MockPrivateTaskState | null> = new Array(spec.tasks.length).fill(null);

        // Phase 1: validate and claim explicit task IDs strictly 1:1.
        for (let idx = 0; idx < spec.tasks.length; idx += 1) {
          const ts = spec.tasks[idx]!;
          const explicitId = ts.id?.trim();
          if (!explicitId) continue;
          if (claimedOldIds.has(explicitId)) {
            throw new AdvisorError("INVALID_ARGUMENT", `Duplicate task id "${explicitId}" in quest "${spec.title}".`);
          }
          const ot = prevTasks.find((pt) => pt.id === explicitId);
          if (!ot) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              `Task id "${explicitId}" does not belong to quest "${spec.title}".`
            );
          }
          if (ot.type !== ts.type) {
            throw new AdvisorError("INVALID_ARGUMENT", `Cannot change task type while reusing task id "${explicitId}".`);
          }
          const itemId = ts.type === "item" ? ts.itemId : undefined;
          const count = ts.type === "item" ? Math.max(1, ts.count ?? 1) : 1;
          const consumeItems = ts.consumeItems === true;
          if (isTaskChanged(ot, itemId, count, consumeItems, ts.title, questCriteriaChanged)) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              `Cannot reuse task id "${explicitId}" when task criteria changed.`
            );
          }
          claimedOldIds.add(ot.id);
          assigned[idx] = {
            id: ot.id,
            type: ts.type,
            ...(ts.title ? { title: ts.title } : {}),
            ...(itemId ? { itemId } : {}),
            count,
            consumeItems,
            progress: ot.progress,
            completed: ot.completed,
          };
        }

        // Phase 2: match tasks without explicit IDs strictly 1:1 only if semantically unchanged.
        for (let idx = 0; idx < spec.tasks.length; idx += 1) {
          if (assigned[idx]) continue;
          const ts = spec.tasks[idx]!;
          const itemId = ts.type === "item" ? ts.itemId : undefined;
          const count = ts.type === "item" ? Math.max(1, ts.count ?? 1) : 1;
          const consumeItems = ts.consumeItems === true;
          let matched: MockPrivateTaskState | undefined;
          const posCandidate = prevTasks[idx];
          if (
            posCandidate &&
            !claimedOldIds.has(posCandidate.id) &&
            posCandidate.type === ts.type &&
            !isTaskChanged(posCandidate, itemId, count, consumeItems, ts.title, questCriteriaChanged)
          ) {
            matched = posCandidate;
          }
          if (!matched) {
            matched = prevTasks.find(
              (ot) =>
                !claimedOldIds.has(ot.id) &&
                ot.type === ts.type &&
                !isTaskChanged(ot, itemId, count, consumeItems, ts.title, questCriteriaChanged)
            );
          }
          if (matched) claimedOldIds.add(matched.id);
          assigned[idx] = {
            id: matched?.id ?? this.nextMockQuestId(),
            type: ts.type,
            ...(ts.title ? { title: ts.title } : {}),
            ...(itemId ? { itemId } : {}),
            count,
            consumeItems,
            progress: matched?.progress ?? 0,
            completed: matched?.completed ?? false,
          };
        }

        const newTasks = assigned as MockPrivateTaskState[];
        const allTasksDone = newTasks.length > 0 && newTasks.every((t) => t.completed);

        if (isNew) {
          const id = this.nextMockQuestId();
          const key = reqKey || `q_${id}`;
          existing = {
            id,
            key,
            title: spec.title.trim(),
            subtitle: spec.subtitle ?? "",
            description: [...(spec.description ?? [])],
            dependencyMode: spec.dependencyMode ?? "all",
            dependencies: [],
            tasks: newTasks,
            completed: false,
            completedAt: null,
          };
          ch.quests.push(existing);
          prevSigByQuestId.set(existing.id, "");
          isNewByQuestId.set(existing.id, true);
        } else {
          prevSigByQuestId.set(existing!.id, sigOf(existing!));
          isNewByQuestId.set(existing!.id, false);
          existing!.title = spec.title.trim();
          existing!.subtitle = spec.subtitle ?? "";
          existing!.description = [...(spec.description ?? [])];
          existing!.dependencyMode = spec.dependencyMode ?? "all";
          if (reqKey) existing!.key = reqKey;
          existing!.tasks = newTasks;
          if (!allTasksDone) {
            existing!.completed = false;
            existing!.completedAt = null;
          }
        }
        touchedQuestIds.add(existing!.id);
        keyToId.set(existing!.key, existing!.id);
        rawDepsByQuestId.set(existing!.id, [...(spec.dependencies ?? [])]);
        touchedQuests.push(existing!);
      }

      const packIds = new Set(packNodes.map((n) => n.id));
      const privateIds = new Set(ch.quests.map((q) => q.id));
      for (const q of touchedQuests) {
        const rawDeps = rawDepsByQuestId.get(q.id) ?? [];
        const resolved: string[] = [];
        for (const dep of rawDeps) {
          const targetId = keyToId.get(dep) ?? dep;
          if (targetId === q.id) {
            throw new AdvisorError("INVALID_ARGUMENT", `Quest "${q.title}" cannot depend on itself.`);
          }
          if (!packIds.has(targetId) && !privateIds.has(targetId)) {
            throw new AdvisorError("INVALID_ARGUMENT", `Dependency quest id not found: ${dep}`);
          }
          if (!resolved.includes(targetId)) resolved.push(targetId);
        }
        q.dependencies = resolved;
        const isNew = isNewByQuestId.get(q.id) === true;
        const status = isNew ? "created" : prevSigByQuestId.get(q.id) === sigOf(q) ? "unchanged" : "updated";
        results.push({ id: q.id, key: q.key, title: q.title, status });
      }

      if (this.failNextPrivateQuestWrite) {
        this.failNextPrivateQuestWrite = false;
        throw new AdvisorError("CONFLICT", "Simulated private_quests.json write failure during upsert.");
      }
      this.privateChaptersByWorld.set(worldId, ch);
      return snapshot("upsert", { results });
    }

    if (input.action === "remove") {
      const existingCh = this.privateChaptersByWorld.get(worldId);
      if (!existingCh) throw new AdvisorError("NOT_FOUND", "No MineAgent private quests exist in this save.");
      const byIdIdx = input.questId ? existingCh.quests.findIndex((q) => q.id === input.questId) : -1;
      const byKeyIdx = input.questKey ? existingCh.quests.findIndex((q) => q.key === input.questKey) : -1;

      let idx: number;
      if (input.questId && input.questKey) {
        if (byIdIdx >= 0 && byKeyIdx >= 0) {
          if (byIdIdx !== byKeyIdx) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              "questId and questKey refer to different private quests; refusing to remove."
            );
          }
          idx = byIdIdx;
        } else if (byIdIdx >= 0 || byKeyIdx >= 0) {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            "questId and questKey do not match the same private quest; refusing to remove."
          );
        } else {
          if (packNodes.some((n) => n.id === input.questId)) {
            throw new AdvisorError("INVALID_ARGUMENT", `Cannot remove pack quest ${input.questId}.`);
          }
          throw new AdvisorError("NOT_FOUND", "Private quest not found.");
        }
      } else {
        idx = input.questId ? byIdIdx : byKeyIdx;
        if (idx < 0) {
          if (input.questId && packNodes.some((n) => n.id === input.questId)) {
            throw new AdvisorError("INVALID_ARGUMENT", `Cannot remove pack quest ${input.questId}.`);
          }
          throw new AdvisorError("NOT_FOUND", "Private quest not found.");
        }
      }

      const working = structuredClone(existingCh);
      const [removed] = working.quests.splice(idx, 1);
      for (const q of working.quests) {
        q.dependencies = q.dependencies.filter((d) => d !== removed!.id);
      }
      if (this.failNextPrivateQuestWrite) {
        this.failNextPrivateQuestWrite = false;
        throw new AdvisorError("CONFLICT", "Simulated private_quests.json write failure during remove.");
      }
      this.privateChaptersByWorld.set(worldId, working);
      return snapshot("remove", {
        removedQuestId: removed!.id,
        removedQuestKey: removed!.key,
        removedTitle: removed!.title,
      });
    }

    // complete_checkmark
    if (!input.confirmed) {
      throw new AdvisorError("INVALID_ARGUMENT", "confirmed=true is required for complete_checkmark.");
    }
    const ch = this.privateChaptersByWorld.get(worldId);
    if (!ch) throw new AdvisorError("NOT_FOUND", "No MineAgent private chapter exists in this save.");
    const quest = ch.quests.find((q) => q.id === input.questId);
    if (!quest) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `Quest "${input.questId}" is not in the current save's MineAgent private chapter.`
      );
    }
    const materialized = this.materializeMockPrivateNodes(ch, packNodes).find((n) => n.id === quest.id)!;
    if (materialized.blockedByMissingRefs) {
      throw new AdvisorError(
        "CONFLICT",
        "Quest has missing dependencies or missing item definitions; fix before completing."
      );
    }
    if (
      input.expectedDefinitionHash !== undefined &&
      input.expectedDefinitionHash !== materialized.definitionHash
    ) {
      throw new AdvisorError(
        "CONFLICT",
        "CONFLICT: private quest definition changed since confirmation; re-verify criteria and re-confirm."
      );
    }
    const task = input.taskId
      ? quest.tasks.find((t) => t.id === input.taskId)
      : quest.tasks.find((t) => t.type === "checkmark");
    if (!task) {
      throw new AdvisorError("NOT_FOUND", "Target checkmark task not found.");
    }
    if (task.type !== "checkmark") {
      throw new AdvisorError("INVALID_ARGUMENT", "Only checkmark tasks support assisted completion.");
    }
    if (!materialized.unlocked) {
      throw new AdvisorError("CONFLICT", "Quest dependencies are not yet complete.");
    }
    const alreadyCompleted = task.completed;
    if (!alreadyCompleted) {
      task.progress = task.count;
      task.completed = true;
      if (quest.tasks.every((t) => t.completed)) {
        quest.completed = true;
        quest.completedAt = new Date().toISOString();
      }
    }
    return snapshot("complete_checkmark", {
      applied: !alreadyCompleted,
      alreadyCompleted,
      questId: quest.id,
      taskId: task.id,
      taskCompleted: task.completed,
      questCompleted: quest.completed,
      progress: task.progress,
      completedAt: quest.completedAt,
    });
  }

  async mapOverlay(input: MapOverlayDataSourceInput): Promise<DataEnvelope<MapOverlayResult>> {
    this.assertSession(input.sessionId);
    this.assertCapability("ui.map_overlay");

    if (input.action === "clear") {
      const clearedCount = this.shownMapRegions.length + this.shownMapWaypoints.length;
      this.shownMapRegions = [];
      this.shownMapWaypoints = [];
      return this.wrap({
        ok: true,
        action: "clear",
        shownRegions: 0,
        shownWaypoints: 0,
        clearedCount,
      });
    }

    const floorY = input.activeFloorY;
    const regions = (input.regions ?? []).filter((r) => {
      if (floorY === undefined) return true;
      return r.geometry.minY <= floorY && floorY <= r.geometry.maxY;
    });
    const waypoints = input.waypoints ?? [];
    this.shownMapRegions = structuredClone(regions);
    this.shownMapWaypoints = structuredClone(waypoints);
    return this.wrap({
      ok: true,
      action: "show",
      shownRegions: regions.length,
      shownWaypoints: waypoints.length,
    });
  }

  async importMapFrontiers(
    input: MapImportFrontiersInput
  ): Promise<DataEnvelope<MapImportFrontiersResult>> {
    this.assertSession(input.sessionId);
    this.assertCapability("ui.map_import");
    const dimFilter = input.dimension?.trim();
    const frontiers = dimFilter
      ? this.mockFrontiers.filter((f) => f.dimension === dimFilter)
      : this.mockFrontiers;
    return this.wrap({
      ok: true,
      dimensionFilter: dimFilter ?? null,
      frontiers: structuredClone(frontiers),
    });
  }

  async scanRegion(input: ScanRegionInput): Promise<DataEnvelope<RegionScanResult>> {
    this.assertSession(input.sessionId);
    this.assertCapability("world.inspect_area");

    if (!input.regions || input.regions.length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", "regions must be a non-empty array.");
    }

    const dimension = input.regions[0]!.dimension;
    for (const r of input.regions) {
      if (r.dimension !== dimension) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          "All regions in scanRegion must belong to the same dimension.",
          { reason: "cross_dimension_regions" }
        );
      }
    }

    const regionsSignature = JSON.stringify(
      input.regions.map((r) => ({ id: r.id, dimension: r.dimension, geometry: r.geometry }))
    );

    const isPolygonIntersectingChunk = (
      vertices: ReadonlyArray<{ x: number; z: number }>,
      cx: number,
      cz: number
    ): boolean => {
      const bx0 = cx * 16;
      const bx1 = bx0 + 15;
      const bz0 = cz * 16;
      const bz1 = bz0 + 15;
      const dx0 = cx * 32 + 1;
      const dx1 = cx * 32 + 31;
      const dz0 = cz * 32 + 1;
      const dz1 = cz * 32 + 31;

      // 1. Any doubled polygon vertex inside/on the doubled block-center box [32*cx+1..32*cx+31] x [32*cz+1..32*cz+31]
      for (const v of vertices) {
        const vx2 = v.x * 2;
        const vz2 = v.z * 2;
        if (vx2 >= dx0 && vx2 <= dx1 && vz2 >= dz0 && vz2 <= dz1) return true;
      }

      // 2. Any of the 4 doubled box corners inside/on polygon via block centers (16*cx,16*cz)..(16*cx+15,16*cz+15)
      const chunkCorners: Array<[number, number]> = [
        [bx0, bz0],
        [bx1, bz0],
        [bx1, bz1],
        [bx0, bz1],
      ];
      for (const [bx, bz] of chunkCorners) {
        if (isBlockInPolygonXZ(vertices, bx, bz)) {
          return true;
        }
      }

      // 3. Any doubled polygon edge (2*ax,2*az)->(2*bx,2*bz) intersects any of the 4 doubled box edges
      const cross = (ax: number, az: number, bx: number, bz: number, px: number, pz: number) =>
        (BigInt(bx) - BigInt(ax)) * (BigInt(pz) - BigInt(az)) -
        (BigInt(bz) - BigInt(az)) * (BigInt(px) - BigInt(ax));
      const onSeg = (ax: number, az: number, bx: number, bz: number, px: number, pz: number) =>
        Math.min(ax, bx) <= px && px <= Math.max(ax, bx) && Math.min(az, bz) <= pz && pz <= Math.max(az, bz);
      const segHit = (
        ax: number,
        az: number,
        bx: number,
        bz: number,
        cx2: number,
        cz2: number,
        dx: number,
        dz: number
      ): boolean => {
        const o1 = cross(ax, az, bx, bz, cx2, cz2);
        const o2 = cross(ax, az, bx, bz, dx, dz);
        const o3 = cross(cx2, cz2, dx, dz, ax, az);
        const o4 = cross(cx2, cz2, dx, dz, bx, bz);
        if (((o1 > 0n && o2 < 0n) || (o1 < 0n && o2 > 0n)) && ((o3 > 0n && o4 < 0n) || (o3 < 0n && o4 > 0n))) {
          return true;
        }
        if (o1 === 0n && onSeg(ax, az, bx, bz, cx2, cz2)) return true;
        if (o2 === 0n && onSeg(ax, az, bx, bz, dx, dz)) return true;
        if (o3 === 0n && onSeg(cx2, cz2, dx, dz, ax, az)) return true;
        if (o4 === 0n && onSeg(cx2, cz2, dx, dz, bx, bz)) return true;
        return false;
      };

      const boxEdges: Array<[number, number, number, number]> = [
        [dx0, dz0, dx1, dz0],
        [dx1, dz0, dx1, dz1],
        [dx1, dz1, dx0, dz1],
        [dx0, dz1, dx0, dz0],
      ];
      for (let i = 0; i < vertices.length; i += 1) {
        const a = vertices[i]!;
        const b = vertices[(i + 1) % vertices.length]!;
        const ax2 = a.x * 2;
        const az2 = a.z * 2;
        const bx2 = b.x * 2;
        const bz2 = b.z * 2;
        for (const [ex0, ez0, ex1, ez1] of boxEdges) {
          if (segHit(ax2, az2, bx2, bz2, ex0, ez0, ex1, ez1)) return true;
        }
      }
      return false;
    };

    const enumerateAllChunks = (): Array<{ cx: number; cz: number }> => {
      const chunkMap = new Map<string, { cx: number; cz: number }>();
      for (const r of input.regions) {
        const bbox = r.geometry.kind === "cuboid" ? r.geometry : r.geometry.bbox;
        const minCx = Math.floor(bbox.minX / 16);
        const maxCx = Math.floor(bbox.maxX / 16);
        const minCz = Math.floor(bbox.minZ / 16);
        const maxCz = Math.floor(bbox.maxZ / 16);
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          for (let cz = minCz; cz <= maxCz; cz += 1) {
            if (r.geometry.kind === "polygon" && !isPolygonIntersectingChunk(r.geometry.vertices, cx, cz)) {
              continue;
            }
            const key = `${cx},${cz}`;
            if (!chunkMap.has(key)) chunkMap.set(key, { cx, cz });
          }
        }
      }
      return [...chunkMap.values()].sort((a, b) => {
        const da = Math.hypot(a.cx * 16 + 8 - 12, a.cz * 16 + 8 + 8);
        const db = Math.hypot(b.cx * 16 + 8 - 12, b.cz * 16 + 8 + 8);
        return da - db || a.cx - b.cx || a.cz - b.cz;
      });
    };

    const MAX_CHUNKS_PER_BATCH = 64;
    let remainingChunks: Array<{ cx: number; cz: number }>;
    let seenIds: Set<string>;

    if (input.cursor !== undefined) {
      const cont = this.scanCursors.get(input.cursor);
      if (
        !cont ||
        Date.now() >= cont.expiresAtMs ||
        cont.sessionId !== this.state.sessionId ||
        cont.dataRevision !== this.state.dataRevision ||
        cont.dimension !== dimension ||
        cont.regionsSignature !== regionsSignature
      ) {
        if (cont) this.scanCursors.delete(input.cursor);
        throw new AdvisorError(
          "SESSION_EXPIRED",
          `Scan cursor "${input.cursor}" is invalid or expired (region edit, reload, or dimension change).`,
          {
            activeWorldId: this.getCurrentWorldId(),
            activeSessionId: this.state.sessionId,
            currentDataRevision: this.state.dataRevision,
          }
        );
      }
      if (cont.regionsRevision !== input.regionsRevision) {
        this.scanCursors.delete(input.cursor);
        throw new AdvisorError(
          "CONFLICT",
          `Scan cursor invalidated by region revision change (${cont.regionsRevision} -> ${input.regionsRevision}).`,
          {
            reason: "revision_conflict",
            expectedRevision: cont.regionsRevision,
            currentRevision: input.regionsRevision,
          }
        );
      }
      remainingChunks = cont.remainingChunks;
      seenIds = cont.seenIds;
      this.scanCursors.delete(input.cursor);
    } else {
      remainingChunks = enumerateAllChunks();
      seenIds = new Set<string>();
    }

    const batchChunks = remainingChunks.slice(0, MAX_CHUNKS_PER_BATCH);
    const nextRemainingChunks = remainingChunks.slice(MAX_CHUNKS_PER_BATCH);
    const batchChunkSet = new Set(batchChunks.map((c) => `${c.cx},${c.cz}`));

    const isChunkLoaded = (cx: number, cz: number): boolean => {
      if (this.regionScanFaults?.forceAllChunksUnloaded) return false;
      // Simulate unloaded chunk east of x=128 (cx >= 8) and at (999, 64, 999)
      if (cx >= 8) return false;
      if (cx === Math.floor(999 / 16) && cz === Math.floor(999 / 16)) return false;
      return true;
    };

    let loadedChunks = 0;
    let unloadedChunks = 0;
    const unloadedDirSet = new Set<string>();
    for (const c of batchChunks) {
      if (isChunkLoaded(c.cx, c.cz)) {
        loadedChunks += 1;
      } else {
        unloadedChunks += 1;
        unloadedDirSet.add("east");
      }
    }

    interface MockWorldDevice {
      device: Omit<RegionDeviceEntry, "regionIds" | "distance" | "crossesBoundary">;
      items: ItemStack[];
      totalSlots: number;
      occupiedSlots: number;
      exclusionReason?: string;
    }

    const mockDevices: MockWorldDevice[] =
      this.currentScenario === "same-name-alt" || dimension !== "minecraft:overworld"
        ? []
        : [
            {
              device: {
                sourceId: "double_chest:minecraft:overworld:101,64,-18|102,64,-18",
                blockId: "minecraft:chest",
                blockName: "Chest",
                kind: "double_chest",
                category: "storage",
                positions: [
                  { x: 101, y: 64, z: -18 },
                  { x: 102, y: 64, z: -18 },
                ],
                facing: "north",
                capabilities: ["items"],
                summary: { totalSlots: 54, occupiedSlots: 2 },
                adjacentDevices: [
                  {
                    position: { x: 103, y: 64, z: -18 },
                    blockId: "minecraft:hopper",
                    blockName: "Hopper",
                    direction: "east",
                    relation: "position_adjacent",
                  },
                ],
                partial: false,
              },
              items: [{ itemId: "minecraft:iron_ingot", count: 16, displayName: "铁锭" }],
              totalSlots: 54,
              occupiedSlots: 2,
            },
            {
              device: {
                sourceId: "hopper:minecraft:overworld:103,64,-18",
                blockId: "minecraft:hopper",
                blockName: "Hopper",
                kind: "hopper",
                category: "storage",
                positions: [{ x: 103, y: 64, z: -18 }],
                facing: "east",
                capabilities: ["items"],
                summary: { totalSlots: 5, occupiedSlots: 0 },
                adjacentDevices: [
                  {
                    position: { x: 102, y: 64, z: -18 },
                    blockId: "minecraft:chest",
                    blockName: "Chest",
                    direction: "west",
                    relation: "position_adjacent",
                  },
                  {
                    position: { x: 104, y: 64, z: -18 },
                    blockId: "minecraft:barrel",
                    blockName: "Barrel",
                    direction: "east",
                    relation: "verified_connected",
                  },
                ],
              },
              items: [],
              totalSlots: 5,
              occupiedSlots: 0,
            },
            {
              device: {
                sourceId: "barrel:minecraft:overworld:104,64,-18",
                blockId: "minecraft:barrel",
                blockName: "Barrel",
                kind: "barrel",
                category: "storage",
                positions: [{ x: 104, y: 64, z: -18 }],
                facing: "up",
                capabilities: ["items"],
                summary: { totalSlots: 27, occupiedSlots: 1 },
                adjacentDevices: [
                  {
                    position: { x: 103, y: 64, z: -18 },
                    blockId: "minecraft:hopper",
                    blockName: "Hopper",
                    direction: "west",
                    relation: "verified_connected",
                  },
                ],
              },
              items: [{ itemId: "minecraft:iron_ingot", count: 7, displayName: "铁锭" }],
              totalSlots: 27,
              occupiedSlots: 1,
            },
            {
              device: {
                sourceId: "proxy_controller:minecraft:overworld:106,64,-18",
                blockId: "functionalstorage:storage_controller",
                blockName: "Storage Controller",
                kind: "proxy_controller",
                category: "proxy_controller",
                positions: [{ x: 106, y: 64, z: -18 }],
                facing: "north",
                capabilities: ["items"],
                summary: { totalSlots: 300, occupiedSlots: 3 },
                adjacentDevices: [],
              },
              items: [{ itemId: "minecraft:iron_ingot", count: 34, displayName: "铁锭" }],
              totalSlots: 300,
              occupiedSlots: 3,
              exclusionReason: "suspected_proxy_controller",
            },
            {
              device: {
                sourceId: "chest:minecraft:overworld:102,67,-18",
                blockId: "minecraft:chest",
                blockName: "Chest",
                kind: "chest",
                category: "storage",
                positions: [{ x: 102, y: 67, z: -18 }],
                facing: "north",
                capabilities: ["items"],
                summary: { totalSlots: 27, occupiedSlots: 1 },
                adjacentDevices: [],
              },
              items: [{ itemId: "minecraft:iron_ingot", count: 11, displayName: "铁锭" }],
              totalSlots: 27,
              occupiedSlots: 1,
            },
            {
              device: {
                sourceId: "furnace:minecraft:overworld:104,67,-18",
                blockId: "minecraft:furnace",
                blockName: "Furnace",
                kind: "furnace",
                category: "machine",
                positions: [{ x: 104, y: 67, z: -18 }],
                facing: "west",
                capabilities: ["items"],
                summary: { totalSlots: 3, occupiedSlots: 1 },
                adjacentDevices: [
                  {
                    position: { x: 105, y: 67, z: -18 },
                    blockId: "minecraft:smoker",
                    blockName: "Smoker",
                    direction: "east",
                    relation: "position_adjacent",
                  },
                ],
              },
              items: [{ itemId: "minecraft:iron_ingot", count: 3, displayName: "铁锭" }],
              totalSlots: 3,
              occupiedSlots: 1,
            },
            {
              device: {
                sourceId: "smoker:minecraft:overworld:105,67,-18",
                blockId: "minecraft:smoker",
                blockName: "Smoker",
                kind: "smoker",
                category: "machine",
                positions: [{ x: 105, y: 67, z: -18 }],
                facing: "north",
                capabilities: ["items"],
                summary: { totalSlots: 3, occupiedSlots: 0 },
                adjacentDevices: [
                  {
                    position: { x: 104, y: 67, z: -18 },
                    blockId: "minecraft:furnace",
                    blockName: "Furnace",
                    direction: "west",
                    relation: "position_adjacent",
                  },
                ],
              },
              items: [],
              totalSlots: 3,
              occupiedSlots: 0,
            },
            {
              device: {
                sourceId: "double_chest:minecraft:overworld:127,64,-18|128,64,-18",
                blockId: "minecraft:chest",
                blockName: "Chest",
                kind: "double_chest",
                category: "storage",
                positions: [
                  { x: 127, y: 64, z: -18 },
                  { x: 128, y: 64, z: -18 },
                ],
                facing: "north",
                capabilities: ["items"],
                summary: { totalSlots: 54, occupiedSlots: 1 },
                adjacentDevices: [],
                partial: true,
                unverified: true,
                unverifiedReason: "partner_chunk_unloaded",
              },
              items: [{ itemId: "minecraft:iron_ingot", count: 8, displayName: "铁锭" }],
              totalSlots: 54,
              occupiedSlots: 1,
            },
            ...(this.placedBackpackEnabled
              ? [
                  {
                    device: {
                      sourceId: "backpack:minecraft:overworld:108,64,-18",
                      blockId: "sophisticatedbackpacks:gold_backpack",
                      blockName: "Gold Backpack",
                      kind: "backpack",
                      category: "storage" as const,
                      positions: [{ x: 108, y: 64, z: -18 }],
                      facing: "north",
                      capabilities: ["items" as const, "fluids" as const, "energy" as const],
                      summary: { totalSlots: 81, occupiedSlots: 2 },
                      adjacentDevices: [],
                    },
                    items: [
                      { itemId: "minecraft:iron_ingot", count: 12, displayName: "铁锭" },
                      { itemId: "minecraft:redstone", count: 16, displayName: "Redstone Dust" },
                    ],
                    totalSlots: 81,
                    occupiedSlots: 2,
                  },
                ]
              : []),
          ];

    const matchedDevices: RegionDeviceEntry[] = [];
    const matchedStorage: NearbyContainerSource[] = [];
    const matchedMachines: NearbyContainerSource[] = [];
    const matchedProxies: NearbyContainerSource[] = [];
    const skippedSources: Array<{
      position: { x: number; y: number; z: number };
      blockId?: string;
      skipReason: string;
    }> = [];
    const unverifiedSourceDetails: UnverifiedSourceDetail[] = [];
    const warnings: string[] = [];

    for (const entry of mockDevices) {
      const { device } = entry;
      if (seenIds.has(device.sourceId)) continue;

      // Primary half or loaded position must lie in one of this batch's loaded chunks
      const loadedAnchor = device.positions.find((p) => {
        const cx = Math.floor(p.x / 16);
        const cz = Math.floor(p.z / 16);
        return batchChunkSet.has(`${cx},${cz}`) && isChunkLoaded(cx, cz);
      });
      if (!loadedAnchor) continue;

      const matchedRegionIds: string[] = [];
      let inRegionHalves = 0;
      for (const pos of device.positions) {
        if (input.regions.some((r) => isBlockInGeometry(r.geometry, pos))) {
          inRegionHalves += 1;
        }
      }
      if (inRegionHalves === 0) continue;

      if (
        this.regionScanFaults?.barrelFault &&
        device.sourceId === "barrel:minecraft:overworld:104,64,-18"
      ) {
        seenIds.add(device.sourceId);
        if (this.regionScanFaults.barrelFault === "unloaded_chunk") {
          unloadedChunks += 1;
          unloadedDirSet.add("east");
          unverifiedSourceDetails.push({
            sourceId: device.sourceId,
            position: { x: 104, y: 64, z: -18 },
            blockId: device.blockId,
            reason: "chunk_unloaded",
          });
          warnings.push(
            "Barrel at (104, 64, -18) could not be read because its chunk is unloaded."
          );
        } else {
          skippedSources.push({
            position: { x: 104, y: 64, z: -18 },
            blockId: device.blockId,
            skipReason: "locked_container",
          });
          warnings.push("Skipped container minecraft:barrel at (104, 64, -18): locked_container.");
        }
        continue;
      }

      for (const r of input.regions) {
        if (device.positions.some((pos) => isBlockInGeometry(r.geometry, pos))) {
          matchedRegionIds.push(r.id);
        }
      }

      seenIds.add(device.sourceId);

      const crossesBoundary =
        device.positions.length === 2 && inRegionHalves < device.positions.length;

      if (input.deviceFilter) {
        if (input.deviceFilter.blockId && device.blockId !== input.deviceFilter.blockId) continue;
        if (input.deviceFilter.kind && device.kind !== input.deviceFilter.kind) continue;
        if (input.deviceFilter.category && device.category !== input.deviceFilter.category) continue;
      }

      const dist =
        Math.round(
          Math.hypot(loadedAnchor.x + 0.5 - 12, loadedAnchor.y + 0.5 - 65.62, loadedAnchor.z + 0.5 + 8) *
            100
        ) / 100;

      const devOut: RegionDeviceEntry = {
        ...structuredClone(device),
        regionIds: matchedRegionIds,
        distance: dist,
        ...(crossesBoundary ? { crossesBoundary: true } : {}),
      };
      matchedDevices.push(devOut);

      if (devOut.unverified) {
        unverifiedSourceDetails.push({
          sourceId: devOut.sourceId,
          position: devOut.positions[1] ?? devOut.positions[0]!,
          blockId: devOut.blockId,
          reason: devOut.unverifiedReason ?? "partner_chunk_unloaded",
        });
        warnings.push(
          `Double chest at (${devOut.positions[0]!.x}, ${devOut.positions[0]!.y}, ${devOut.positions[0]!.z}) has an unloaded partner half (${devOut.unverifiedReason ?? "partner_chunk_unloaded"}).`
        );
      }

      const itemFilterMatches = (item: ItemStack) => {
        if (input.itemId && item.itemId !== input.itemId) return false;
        if (input.componentsKey && item.componentsKey !== input.componentsKey) return false;
        return true;
      };
      const filteredItems = entry.items.filter(itemFilterMatches);
      if ((!input.itemId && !input.componentsKey) || filteredItems.length > 0) {
        const srcOut: NearbyContainerSource = {
          sourceId: devOut.sourceId,
          category: devOut.category,
          blockId: devOut.blockId,
          blockName: devOut.blockName,
          kind: devOut.kind,
          positions: structuredClone(devOut.positions),
          distance: dist,
          direction: "east",
          items: structuredClone(filteredItems),
          totalSlots: entry.totalSlots,
          occupiedSlots: entry.occupiedSlots,
          ...(devOut.partial !== undefined ? { partial: devOut.partial } : {}),
          ...(crossesBoundary ? { crossesBoundary: true } : {}),
          ...(devOut.unverified ? { unverified: true, unverifiedReason: devOut.unverifiedReason } : {}),
          regionIds: matchedRegionIds,
          ...(entry.exclusionReason ? { exclusionReason: entry.exclusionReason } : {}),
        };
        if (devOut.category === "storage") matchedStorage.push(srcOut);
        else if (devOut.category === "machine") matchedMachines.push(srcOut);
        else matchedProxies.push(srcOut);
      }
    }

    matchedDevices.sort((a, b) => {
      if (a.distance !== b.distance) return a.distance - b.distance;
      const pa = a.positions[0]!;
      const pb = b.positions[0]!;
      return pa.x - pb.x || pa.y - pb.y || pa.z - pb.z || a.sourceId.localeCompare(b.sourceId);
    });

    const summaryMap = new Map<string, DeviceSummaryEntry>();
    for (const d of matchedDevices) {
      const key = `${d.blockId}\0${d.kind}\0${d.category}`;
      const prev = summaryMap.get(key);
      if (prev) prev.count += 1;
      else {
        summaryMap.set(key, {
          blockId: d.blockId,
          ...(d.blockName ? { blockName: d.blockName } : {}),
          kind: d.kind,
          category: d.category,
          count: 1,
        });
      }
    }
    const deviceSummary = [...summaryMap.values()].sort(
      (a, b) =>
        b.count - a.count ||
        a.blockId.localeCompare(b.blockId) ||
        a.kind.localeCompare(b.kind) ||
        a.category.localeCompare(b.category)
    );

    const agg = new Map<string, ItemStack>();
    for (const s of matchedStorage) {
      for (const it of s.items) {
        const key = it.componentsKey ? `${it.itemId}#${it.componentsKey}` : it.itemId;
        const prev = agg.get(key);
        if (prev) prev.count += it.count;
        else agg.set(key, { ...it });
      }
    }

    const page = input.page ?? 0;
    const limit = input.limit ?? 20;
    const devStart = Math.min(page * limit, matchedDevices.length);
    const devEnd = Math.min(devStart + limit, matchedDevices.length);
    const srcStart = Math.min(page * limit, matchedStorage.length);
    const srcEnd = Math.min(srcStart + limit, matchedStorage.length);

    let scanCursor: string | null = null;
    const hasMoreBatches = nextRemainingChunks.length > 0;
    if (hasMoreBatches) {
      scanCursor = `mock_region_cursor_${randomUUID().slice(0, 8)}`;
      this.scanCursors.set(scanCursor, {
        sessionId: this.state.sessionId,
        dataRevision: this.state.dataRevision,
        dimension,
        regionsRevision: input.regionsRevision,
        regionsSignature,
        remainingChunks: nextRemainingChunks,
        seenIds,
        expiresAtMs: Date.now() + 30_000,
      });
    }

    const now = new Date().toISOString();
    const ordinaryBlocksNote =
      "Chunk block-entity scan covers block entities only; ordinary blocks without block entities require point inspection via world_inspect_block.";

    return this.wrap({
      regionsRevision: input.regionsRevision,
      dimension,
      coverage: {
        requestedChunks: batchChunks.length,
        loadedChunks,
        unloadedChunks,
        unloadedDirections: [...unloadedDirSet],
        scannedCandidates: matchedDevices.length + skippedSources.length,
        skippedCandidates: skippedSources.length,
        skippedSources,
        unverifiedSources: unverifiedSourceDetails.length,
        ...(unverifiedSourceDetails.length > 0 ? { unverifiedSourceDetails } : {}),
        ordinaryBlocksNote,
        truncated: hasMoreBatches,
        completeWithinScope:
          unloadedChunks === 0 &&
          skippedSources.length === 0 &&
          unverifiedSourceDetails.length === 0 &&
          !hasMoreBatches,
        samplingWindow: { startedAt: now, completedAt: now },
        stats: { slices: 1, maxSliceMs: 0.4, totalMs: 0.8 },
      },
      deviceSummary,
      devices: matchedDevices.slice(devStart, devEnd),
      ...(input.mode === "inventory"
        ? {
            items: [...agg.values()],
            sources: matchedStorage.slice(srcStart, srcEnd),
            machineSources: matchedMachines,
            proxySources: matchedProxies,
          }
        : {}),
      pagination: {
        page,
        pageSize: limit,
        totalDevices: matchedDevices.length,
        ...(input.mode === "inventory" ? { totalSources: matchedStorage.length } : {}),
        hasMorePages:
          input.mode === "devices"
            ? devEnd < matchedDevices.length
            : srcEnd < matchedStorage.length,
      },
      scanCursor,
      hasMoreBatches,
      warnings,
    });
  }

  async listNetworks(
    input: StorageNetworkBridgeInput
  ): Promise<DataEnvelope<StorageNetworkBridgeResult>> {
    this.assertSession(input.sessionId);
    if (!this.getEffectiveCapabilities().includes("storage.ae2")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Active mock scenario does not support "storage.ae2".',
        { requiredCapability: "storage.ae2" }
      );
    }

    const mainNet: StorageNetworkEntry = {
      networkId: "ae2:minecraft:overworld:112,66,-20",
      networkKind: "ae2",
      pivot: { dimension: "minecraft:overworld", x: 112, y: 66, z: -20 },
      energy: {
        powered: true,
        storedPower: 1_250_000,
        maxStoredPower: 1_600_000,
        avgPowerUsage: 42.5,
        avgPowerInjection: 120,
        idlePowerUsage: 38,
      },
      pathing: {
        booting: false,
        controllerState: "CONTROLLER_ONLINE",
        channelMode: "DEFAULT",
        usedChannels: 12,
      },
      summary: {
        nodeCount: 28,
        unloadedNodes: 0,
        driveCount: 1,
        storageBusCount: 1,
        patternProviderCount: 2,
        craftingCpuCount: 2,
      },
      storageBuses: [
        {
          busPos: { dimension: "minecraft:overworld", x: 109, y: 65, z: -18 },
          side: "south",
          online: true,
          targetPos: { dimension: "minecraft:overworld", x: 109, y: 65, z: -17 },
          targetBlockId: "minecraft:barrel",
          targetLoaded: true,
        },
      ],
      discoverySources: ["nearby"],
      partialNetworkVisibility: false,
    };

    const subNet: StorageNetworkEntry = {
      networkId: "ae2:minecraft:overworld:140,66,-20",
      networkKind: "ae2",
      pivot: { dimension: "minecraft:overworld", x: 140, y: 66, z: -20 },
      energy: {
        powered: false,
        storedPower: 0,
        maxStoredPower: 0,
        avgPowerUsage: 0,
        avgPowerInjection: 0,
        idlePowerUsage: 4,
      },
      pathing: {
        booting: false,
        controllerState: "CONTROLLER_CONFLICT",
        channelMode: "DEFAULT",
        usedChannels: 0,
      },
      summary: {
        nodeCount: 4,
        unloadedNodes: 0,
        driveCount: 0,
        storageBusCount: 0,
        patternProviderCount: 1,
        craftingCpuCount: 0,
      },
      storageBuses: [],
      discoverySources: ["nearby"],
      partialNetworkVisibility: false,
    };

    let discoveryMode: "anchor" | "regions" | "nearby" = "nearby";
    let networks = [mainNet, subNet];
    if (input.x !== undefined && input.y !== undefined && input.z !== undefined) {
      discoveryMode = "anchor";
      const match = networks.filter(
        (n) =>
          n.pivot &&
          n.pivot.x === input.x &&
          n.pivot.y === input.y &&
          n.pivot.z === input.z &&
          (!input.dimension || n.pivot.dimension === input.dimension)
      );
      networks = match.length > 0 ? match : [mainNet];
    } else if (input.regions && input.regions.length > 0) {
      discoveryMode = "regions";
      const regionTag = `region:${input.regions[0]!.id}`;
      networks = networks.map((n) => ({ ...n, discoverySources: [regionTag] }));
    }

    return this.wrap({
      networkKind: "ae2",
      discoveryMode,
      coverage: {
        requestedChunks: 9,
        loadedChunks: 9,
        unloadedChunks: 0,
        partialNetworkVisibility: false,
      },
      networks,
    });
  }

  async readNetworkInventory(
    input: NetworkInventoryBridgeInput
  ): Promise<DataEnvelope<NetworkInventoryBridgeResult>> {
    this.assertSession(input.sessionId);
    if (!this.getEffectiveCapabilities().includes("storage.ae2")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Active mock scenario does not support "storage.ae2".',
        { requiredCapability: "storage.ae2" }
      );
    }

    const networksRes = await this.listNetworks(input);
    const allNetworks = networksRes.data.networks.map((n) => {
      if (n.networkId === "ae2:minecraft:overworld:112,66,-20") {
        return {
          ...n,
          storageBuses: [
            this.networkStorageBusProxyMode
              ? {
                  busPos: { dimension: "minecraft:overworld", x: 109, y: 65, z: -18 },
                  side: "south",
                  online: true,
                  priority: 0,
                  accessMode: "READ_WRITE",
                  targetPos: { dimension: "minecraft:overworld", x: 109, y: 65, z: -17 },
                  targetBlockId: "functionalstorage:storage_controller",
                  targetLoaded: true,
                  targetIsProxyController: true,
                }
              : {
                  busPos: { dimension: "minecraft:overworld", x: 109, y: 65, z: -18 },
                  side: "south",
                  online: true,
                  priority: 0,
                  accessMode: "READ_WRITE",
                  targetPos: { dimension: "minecraft:overworld", x: 101, y: 64, z: -18 },
                  targetBlockId: "minecraft:chest",
                  targetLoaded: true,
                  targetIsProxyController: false,
                },
          ],
        };
      }
      return n;
    });

    const filteredNetworks =
      input.networkIds && input.networkIds.length > 0
        ? allNetworks.filter((n) => input.networkIds!.includes(n.networkId))
        : allNetworks;

    const rawItems: Array<ItemStack & { countExact?: string }> = [
      { itemId: "minecraft:iron_ingot", count: 160, displayName: "Iron Ingot" },
      { itemId: "ae2:silicon", count: 64, displayName: "Silicon" },
      { itemId: "ae2:certus_quartz_crystal", count: 3_000_000_000, displayName: "Certus Quartz Crystal" },
      { itemId: "minecraft:redstone", count: 42, displayName: "Redstone Dust" },
    ];

    const filteredItems = rawItems.filter((it) => {
      if (input.itemId && it.itemId !== input.itemId) return false;
      if (input.componentsKey && it.componentsKey !== input.componentsKey) return false;
      if (input.query) {
        const q = input.query.toLowerCase();
        if (!it.itemId.toLowerCase().includes(q) && !(it.displayName ?? "").toLowerCase().includes(q)) {
          return false;
        }
      }
      return true;
    });

    const page = input.page ?? 0;
    const limit = input.limit ?? 50;
    const start = Math.min(page * limit, filteredItems.length);
    const end = Math.min(start + limit, filteredItems.length);

    return this.wrap({
      networkKind: "ae2",
      discoveryMode: networksRes.data.discoveryMode,
      dataRevision: this.state.dataRevision,
      networks: filteredNetworks,
      items: filteredItems.slice(start, end),
      fluids:
        input.itemId || input.componentsKey
          ? []
          : [{ fluidId: "minecraft:water", amount: 10_000, displayName: "Water" }],
      otherStacksSummary:
        input.itemId || input.componentsKey
          ? []
          : [{ keyType: "appmek:chemical", distinctKeys: 1, samples: ["mekanism:hydrogen x4000"] }],
      pagination: {
        page,
        pageSize: limit,
        totalItems: filteredItems.length,
        hasMorePages: end < filteredItems.length,
      },
      coverage: {
        requestedChunks: 9,
        loadedChunks: 9,
        unloadedChunks: 0,
        partialNetworkVisibility: false,
        truncated: false,
        snapshotEntryCount: filteredItems.length,
        snapshotCap: 5000,
      },
      stats: { snapshotMs: 0.4, totalMs: 0.9 },
    });
  }

  async readNetworkPatterns(
    input: NetworkPatternsBridgeInput
  ): Promise<DataEnvelope<NetworkPatternsBridgeResult>> {
    this.assertSession(input.sessionId);
    if (!this.getEffectiveCapabilities().includes("storage.patterns")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Active mock scenario does not support "storage.patterns".',
        { requiredCapability: "storage.patterns" }
      );
    }

    const patterns: NetworkPatternEntry[] = [
      {
        networkId: "ae2:minecraft:overworld:112,66,-20",
        patternKind: "crafting",
        canSubstitute: true,
        canSubstituteFluids: false,
        primaryOutputKey: "pack:iron_plate",
        inputs: [{ kind: "item", itemId: "minecraft:iron_ingot", count: 2 }],
        outputs: [{ kind: "item", itemId: "pack:iron_plate", count: 1 }],
        providerPos: { dimension: "minecraft:overworld", x: 118, y: 67, z: -24 },
        providerName: "ME Pattern Provider",
        providerBlockId: "ae2:pattern_provider",
        priority: 0,
        blockingMode: false,
        targets: [
          {
            dimension: "minecraft:overworld",
            x: 119,
            y: 67,
            z: -24,
            side: "east",
            targetLoaded: true,
            targetBlockId: "ae2:molecular_assembler",
          },
        ],
      },
      {
        networkId: "ae2:minecraft:overworld:112,66,-20",
        patternKind: "processing",
        primaryOutputKey: "ae2:logic_processor",
        inputs: [
          { kind: "item", itemId: "ae2:printed_logic_processor", count: 1 },
          { kind: "item", itemId: "minecraft:redstone", count: 1 },
          { kind: "item", itemId: "ae2:printed_silicon", count: 1 },
        ],
        outputs: [{ kind: "item", itemId: "ae2:logic_processor", count: 1 }],
        providerPos: { dimension: "minecraft:overworld", x: 118, y: 67, z: -25 },
        providerName: "Extended Pattern Provider",
        providerBlockId: "extendedae:ex_pattern_provider",
        priority: 0,
        blockingMode: true,
        targets: [
          {
            dimension: "minecraft:overworld",
            x: 119,
            y: 67,
            z: -25,
            side: "east",
            targetLoaded: true,
            targetBlockId: "ae2:inscriber",
            targetTotalSlots: 4,
            targetOccupiedSlots: 4,
          },
        ],
      },
    ];

    const filtered = patterns.filter((p) => {
      if (input.networkIds && input.networkIds.length > 0 && !input.networkIds.includes(p.networkId)) {
        return false;
      }
      if (input.patternKind && p.patternKind !== input.patternKind) return false;
      if (input.outputItemId && !p.outputs.some((o) => o.itemId === input.outputItemId || o.fluidId === input.outputItemId)) {
        return false;
      }
      if (input.inputItemId && !p.inputs.some((i) => i.itemId === input.inputItemId || i.fluidId === input.inputItemId)) {
        return false;
      }
      return true;
    });

    const page = input.page ?? 0;
    const limit = input.limit ?? 50;
    const start = Math.min(page * limit, filtered.length);
    const end = Math.min(start + limit, filtered.length);

    return this.wrap({
      networkKind: "ae2",
      discoveryMode: "nearby",
      dataRevision: this.state.dataRevision,
      patterns: filtered.slice(start, end),
      duplicatePatterns: [],
      pagination: {
        page,
        pageSize: limit,
        totalPatterns: filtered.length,
        hasMorePages: end < filtered.length,
      },
      coverage: {
        requestedChunks: 9,
        loadedChunks: 9,
        unloadedChunks: 0,
        partialNetworkVisibility: false,
      },
      patternsMs: 0.3,
    });
  }

  async readNetworkJobs(
    input: NetworkJobsBridgeInput
  ): Promise<DataEnvelope<NetworkJobsBridgeResult>> {
    this.assertSession(input.sessionId);
    if (!this.getEffectiveCapabilities().includes("storage.crafting_jobs")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Active mock scenario does not support "storage.crafting_jobs".',
        { requiredCapability: "storage.crafting_jobs" }
      );
    }

    return this.wrap({
      networkKind: "ae2",
      discoveryMode: "nearby",
      dataRevision: this.state.dataRevision,
      cpus: [
        {
          networkId: "ae2:minecraft:overworld:112,66,-20",
          cpuIndex: 1,
          name: "主合成核心 #1",
          availableStorage: 65536,
          coProcessors: 4,
          selectionMode: "ANY",
          busy: true,
          job: {
            target: { kind: "item", itemId: "ae2:cell_component_16k", count: 4 },
            totalItems: 40,
            progress: 28,
            elapsedSeconds: 192.5,
          },
          cantStoreItems: false,
          suspended: false,
          stalledSeconds: 192.0,
          waitingFor: [
            {
              kind: "item",
              itemId: "ae2:logic_processor",
              count: 8,
              providers: [
                {
                  providerPos: { dimension: "minecraft:overworld", x: 118, y: 67, z: -25 },
                  providerName: "Extended Pattern Provider",
                  targets: [
                    {
                      dimension: "minecraft:overworld",
                      x: 119,
                      y: 67,
                      z: -25,
                      side: "east",
                      targetLoaded: true,
                      targetBlockId: "ae2:inscriber",
                      targetTotalSlots: 4,
                      targetOccupiedSlots: 4,
                    },
                  ],
                },
              ],
            },
          ],
          pendingOutputs: [{ kind: "item", itemId: "ae2:cell_component_16k", count: 4 }],
        },
        {
          networkId: "ae2:minecraft:overworld:112,66,-20",
          cpuIndex: 2,
          name: "CPU-2",
          availableStorage: 16384,
          coProcessors: 1,
          selectionMode: "ANY",
          busy: false,
          job: null,
          cantStoreItems: false,
          suspended: false,
          stalledSeconds: 0,
          waitingFor: [],
          pendingOutputs: [],
        },
      ],
      suspectPositions: [
        {
          dimension: "minecraft:overworld",
          x: 118,
          y: 67,
          z: -25,
          reason: "waiting_for:ae2:logic_processor",
          label: "Extended Pattern Provider",
        },
      ],
      coverage: {
        requestedChunks: 9,
        loadedChunks: 9,
        unloadedChunks: 0,
        partialNetworkVisibility: false,
      },
    });
  }

  async runCommand(input: RunCommandBridgeInput): Promise<DataEnvelope<RunCommandResult>> {
    this.assertSession(input.sessionId);
    this.assertCapability("world.run_command");

    const trimmed = typeof input.command === "string" ? input.command.trim() : "";
    const normalizedCommand = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
    if (
      normalizedCommand.length === 0 ||
      normalizedCommand.length > 1024 ||
      normalizedCommand.startsWith("/") ||
      /^\s/.test(normalizedCommand) ||
      /[;\r\n\0]/.test(normalizedCommand)
    ) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        "Command is invalid (must be non-empty, <= 1024 chars, single optional leading '/', and free of ';', newlines, or control characters)."
      );
    }

    const tokens = normalizedCommand.split(/\s+/);
    const stripNs = (token: string): string => {
      const lower = token.toLowerCase();
      return lower.startsWith("minecraft:") ? lower.slice("minecraft:".length) : lower;
    };
    const rootCommand = stripNs(tokens[0]!);

    const blockedCommands = new Set([
      "publish",
      "stop",
      "op",
      "deop",
      "ban",
      "ban-ip",
      "pardon",
      "pardon-ip",
      "whitelist",
      "kick",
      "save-off",
    ]);

    if (blockedCommands.has(rootCommand)) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `Command "${rootCommand}" is unconditionally blocked for private singleplayer safety.`
      );
    }

    if (rootCommand === "execute") {
      for (let i = 1; i < tokens.length - 1; i += 1) {
        if (tokens[i]!.toLowerCase() === "run") {
          let subToken = tokens[i + 1]!;
          if (subToken.startsWith("/")) {
            subToken = subToken.slice(1);
          }
          if (subToken.startsWith("/")) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              "Nested execute subcommand must not start with multiple leading '/'."
            );
          }
          const sub = stripNs(subToken);
          if (blockedCommands.has(sub)) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              `Nested execute subcommand "${sub}" is unconditionally blocked for private singleplayer safety.`
            );
          }
        }
      }
    }

    const isTier1Safe = (): boolean => {
      if (rootCommand === "reload" && tokens.length === 1) return true;
      if (rootCommand === "seed" && tokens.length === 1) return true;
      if (rootCommand === "list" && (tokens.length === 1 || (tokens.length === 2 && tokens[1]!.toLowerCase() === "uuids"))) {
        return true;
      }
      if (rootCommand === "time" && tokens.length >= 2 && tokens[1]!.toLowerCase() === "query") return true;
      if (rootCommand === "gamerule" && tokens.length === 2) return true;
      if (rootCommand === "difficulty" && tokens.length === 1) return true;
      if (rootCommand === "locate" && tokens.length >= 2) return true;
      if (rootCommand === "tps" && tokens.length === 1) return true;
      if (rootCommand === "neoforge" && tokens.length >= 2 && tokens[1]!.toLowerCase() === "tps") return true;
      return false;
    };

    const tier: CommandSafetyTier = isTier1Safe() ? "safe_whitelist" : "confirmation_required";
    if (tier === "confirmation_required") {
      if (input.confirmed !== true || typeof input.confirmationToken !== "string" || input.confirmationToken.trim().length === 0) {
        throw new AdvisorError(
          "CONFLICT",
          "Confirmation required for Tier 2 command; complete world_run_command confirmation flow first."
        );
      }
    }

    if (rootCommand === "reload") {
      const nextRev = this.bumpDataRevision();
      return this.wrap({
        executed: true,
        requiresConfirmation: false,
        tier,
        normalizedCommand,
        rootCommand,
        success: true,
        returnValue: 1,
        output: ["Reloading!"],
        dataRevisionAfter: nextRev,
        message: "Executed /reload.",
      });
    }

    if (rootCommand === "seed") {
      return this.wrap({
        executed: true,
        requiresConfirmation: false,
        tier,
        normalizedCommand,
        rootCommand,
        success: true,
        returnValue: 1,
        output: ["Seed: [4242424242]"],
        dataRevisionAfter: this.state.dataRevision,
        message: "Executed /seed.",
      });
    }

    if (rootCommand === "time") {
      return this.wrap({
        executed: true,
        requiresConfirmation: false,
        tier,
        normalizedCommand,
        rootCommand,
        success: true,
        returnValue: 6000,
        output: ["The time is 6000"],
        dataRevisionAfter: this.state.dataRevision,
        message: `Executed /${normalizedCommand}.`,
      });
    }

    if (rootCommand === "give") {
      const target = tokens[1] ?? "Player";
      const itemPart = tokens.slice(2).join(" ") || "minecraft:stone";
      return this.wrap({
        executed: true,
        requiresConfirmation: false,
        tier,
        normalizedCommand,
        rootCommand,
        success: true,
        returnValue: 1,
        output: [`Gave ${itemPart} to ${target}`],
        dataRevisionAfter: this.state.dataRevision,
        message: `Executed /${normalizedCommand}.`,
      });
    }

    if (rootCommand === "setblock") {
      const coords = tokens.slice(1, 4).join(", ") || "target";
      return this.wrap({
        executed: true,
        requiresConfirmation: false,
        tier,
        normalizedCommand,
        rootCommand,
        success: true,
        returnValue: 1,
        output: [`Changed the block at ${coords}`],
        dataRevisionAfter: this.state.dataRevision,
        message: `Executed /${normalizedCommand}.`,
      });
    }

    return this.wrap({
      executed: true,
      requiresConfirmation: false,
      tier,
      normalizedCommand,
      rootCommand,
      success: true,
      returnValue: 1,
      output: [`Executed /${normalizedCommand}`],
      dataRevisionAfter: this.state.dataRevision,
      message: `Executed /${normalizedCommand}.`,
    });
  }
}
