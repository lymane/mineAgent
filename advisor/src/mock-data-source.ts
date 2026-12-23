import { randomUUID } from "node:crypto";
import type {
  BlockInspectInput,
  BlockInspectResult,
  Capability,
  DataEnvelope,
  GameDataSource,
  HighlightInput,
  HighlightResult,
  InventoryQueryOptions,
  InventorySnapshot,
  ItemStack,
  NearbyContainerSource,
  PackProfile,
  PlayerContext,
  QuestProgress,
  RecipeQueryInput,
  RecipeQueryResult,
  RecipeRecord,
  WorldIdentity,
} from "./contracts.js";
import { AdvisorError } from "./errors.js";
import { normalizeInventoryScope } from "./inventory-scope.js";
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
];

const LOCALIZED_NAMES: Record<string, string[]> = {
  "pack:iron_plate": ["铁板", "iron plate"],
  "pack:iron_gear": ["铁齿轮", "iron gear"],
  "minecraft:iron_ingot": ["铁锭", "iron ingot"],
};

interface ScenarioState {
  sessionId: string;
  dataRevision: number;
  world: WorldIdentity;
  capabilities: Capability[];
  recipes: RecipeRecord[];
  inventory: InventorySnapshot;
  quests: QuestProgress | null;
}

function createMockSessionId(): string {
  return `mock-session-${randomUUID()}`;
}

function buildScenario(scenario: MockScenario, sessionId: string): ScenarioState {
  const defaultCapabilities: Capability[] = [
    "player.state",
    "player.equipment",
    "world.inspect_block",
    "recipes.query",
    "storage.snapshot",
    "storage.nearby",
    "quests.progress",
    "ui.highlight",
  ];

  const baseWorld: WorldIdentity = {
    instancePath: "C:/MC/instances/TechPack-1.21.1",
    savePath: "saves/My Tech World",
    displayName: "My Tech World",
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
        "recipes.query",
        "storage.snapshot",
        "quests.progress",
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
        "recipes.query",
        "storage.snapshot",
        "storage.nearby",
        "ui.highlight",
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
      items: [{ itemId: "minecraft:iron_ingot", count: 5, displayName: "铁锭" }],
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

  constructor(scenario: MockScenario = "default") {
    this.currentScenario = scenario;
    this.state = buildScenario(scenario, createMockSessionId());
  }

  /** Simulates switching worlds/saves and invalidating the previous sessionId. */
  switchScenario(scenario: MockScenario): string {
    this.currentScenario = scenario;
    this.activeHighlightCount = 0;
    this.state = buildScenario(scenario, createMockSessionId());
    return this.state.sessionId;
  }

  /** Simulates restarting/reloading the same world: worldId stays identical, sessionId updates. */
  restartWorld(): string {
    this.activeHighlightCount = 0;
    this.state = buildScenario(this.currentScenario, createMockSessionId());
    return this.state.sessionId;
  }

  /** Simulates a /reload datapack change bumping dataRevision. */
  bumpDataRevision(): number {
    this.state.dataRevision += 1;
    return this.state.dataRevision;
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
    if (!this.state.capabilities.includes(cap)) {
      throw new AdvisorError("CAPABILITY_UNAVAILABLE", `Capability "${cap}" is not available.`, {
        available: this.state.capabilities,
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
    return this.wrap({
      world: { ...this.state.world },
      mcVersion: "1.21.1",
      loader: "neoforge",
      loaderVersion: "21.1.233",
      mods: [
        { id: "minecraft", version: "1.21.1" },
        { id: "neoforge", version: "21.1.233" },
        ...(this.state.capabilities.includes("quests.progress")
          ? [{ id: "ftbquests", version: "2101.1.0" }]
          : []),
      ],
      capabilities: [...this.state.capabilities],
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
    options?: InventoryQueryOptions
  ): Promise<DataEnvelope<InventorySnapshot>> {
    const requestedScope = normalizeInventoryScope(scope, "scope");
    this.assertSession(sessionId);
    this.assertCapability("storage.snapshot");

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
            scannedCandidates: 5,
            skippedCandidates: 0,
            skippedSources: [],
            truncated: false,
            completeWithinScope: false,
            samplingWindow: { startedAt: now, completedAt: now },
            stats: { slices: 1, maxSliceMs: 0.42, totalMs: 0.85 },
          },
          sources: storageSources.slice(start, end),
          machineSources,
          proxySources,
          ...(options?.includePlayer
            ? { playerItems: structuredClone(this.state.inventory.items.filter(matchesFilter)) }
            : {}),
          pagination: {
            page,
            pageSize: limit,
            totalSources: storageSources.length,
            hasMorePages: end < storageSources.length,
          },
          scanCursor: null,
          hasMoreBatches: false,
          warnings: [],
        },
      });
    }

    const supportedScope = this.state.inventory.scope;
    if (requestedScope !== undefined && requestedScope !== supportedScope) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Inventory scope "${requestedScope}" is not available in mock scenario "${this.currentScenario}" (supported scope: "${supportedScope}").`,
        {
          requestedScope,
          supportedScopes: this.state.capabilities.includes("storage.nearby")
            ? [supportedScope, "nearby"]
            : [supportedScope],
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
      return "minecraft:air";
    };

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
    return this.wrap(structuredClone(this.state.quests));
  }
}
