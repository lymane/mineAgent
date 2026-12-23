import { randomUUID } from "node:crypto";
import type {
  Capability,
  DataEnvelope,
  GameDataSource,
  InventorySnapshot,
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
    "recipes.query",
    "storage.snapshot",
    "quests.progress",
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
      capabilities: defaultCapabilities,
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
      capabilities: ["player.state", "recipes.query", "storage.snapshot"],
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

  constructor(scenario: MockScenario = "default") {
    this.currentScenario = scenario;
    this.state = buildScenario(scenario, createMockSessionId());
  }

  /** Simulates switching worlds/saves and invalidating the previous sessionId. */
  switchScenario(scenario: MockScenario): string {
    this.currentScenario = scenario;
    this.state = buildScenario(scenario, createMockSessionId());
    return this.state.sessionId;
  }

  /** Simulates restarting/reloading the same world: worldId stays identical, sessionId updates. */
  restartWorld(): string {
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
      lookingAt: { blockId: "pack:metal_press", x: 14, y: 64, z: -8 },
      gamePaused: false,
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

  async getInventory(scope?: string, sessionId?: string): Promise<DataEnvelope<InventorySnapshot>> {
    const requestedScope = normalizeInventoryScope(scope, "scope");
    this.assertSession(sessionId);
    this.assertCapability("storage.snapshot");
    const supportedScope = this.state.inventory.scope;
    if (requestedScope !== undefined && requestedScope !== supportedScope) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Inventory scope "${requestedScope}" is not available in mock scenario "${this.currentScenario}" (supported scope: "${supportedScope}").`,
        {
          requestedScope,
          supportedScopes: [supportedScope],
          scenario: this.currentScenario,
        }
      );
    }
    return this.wrap(structuredClone(this.state.inventory));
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
