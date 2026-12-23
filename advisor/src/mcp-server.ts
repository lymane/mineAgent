import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AdvisorService } from "./advisor-service.js";
import { AimMcpDataSource } from "./aim-mcp-data-source.js";
import { KNOWN_INVENTORY_SCOPES, type GameDataSource } from "./contracts.js";
import { AdvisorError } from "./errors.js";
import { MockDataSource, type MockScenario } from "./mock-data-source.js";

const VALID_MOCK_SCENARIOS: readonly MockScenario[] = [
  "default",
  "same-name-alt",
  "same-name-alt-save",
  "no-quests",
  "lan-open",
];

const VALID_MOCK_SCENARIO_SET = new Set<string>(VALID_MOCK_SCENARIOS);

export type DataSourceMode = "mock" | "aim" | "bridge";

const VALID_DATA_SOURCE_MODES: readonly DataSourceMode[] = ["mock", "aim", "bridge"];

export function resolveDataSourceMode(raw?: string): DataSourceMode {
  if (raw === undefined) {
    return "mock";
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return "mock";
  }
  if (trimmed === "mock" || trimmed === "aim" || trimmed === "bridge") {
    return trimmed;
  }
  if (trimmed === "native_bridge") {
    return "bridge";
  }
  throw new AdvisorError(
    "INVALID_ARGUMENT",
    `Invalid MINEAGENT_DATA_SOURCE "${raw}". Expected one of: ${VALID_DATA_SOURCE_MODES.join(", ")}.`,
    { provided: raw, allowed: [...VALID_DATA_SOURCE_MODES] }
  );
}

export function resolveMockScenario(raw?: string): MockScenario {
  if (raw === undefined) {
    return "default";
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "default";
  }
  if (VALID_MOCK_SCENARIO_SET.has(trimmed)) {
    return trimmed as MockScenario;
  }
  throw new AdvisorError(
    "INVALID_ARGUMENT",
    `Invalid MINEAGENT_MOCK_SCENARIO "${raw}". Expected one of: ${VALID_MOCK_SCENARIOS.join(", ")}.`,
    { provided: raw, allowed: [...VALID_MOCK_SCENARIOS] }
  );
}

const TOOL_DEFINITIONS = [
  {
    name: "pack_get_profile",
    description:
      "Get the active singleplayer world identity (worldId, sessionId, dataRevision), MC/loader versions, mod list, recipe coverage notes, and available capabilities inside the top-level DataEnvelope. Call this first on new sessions, after context compaction, or when recovering from SESSION_EXPIRED to refresh worldId, sessionId, and dataRevision; worldId is computed from normalized instance+save paths and sessionId is valid only for the current private singleplayer world load (invalidated on world switch, restart, or opening to LAN). Fails with NOT_SINGLEPLAYER (stop and ask player to close LAN), SESSION_EXPIRED (re-call without stale sessionId), INVALID_ARGUMENT, BRIDGE_OFFLINE (report bridge disconnection without guessing state), or TIMEOUT (report timeout and retry conservatively).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description:
            "Optional active sessionId to verify against the current singleplayer world load. Omit on initial discovery or after SESSION_EXPIRED to retrieve the latest worldId, sessionId, and dataRevision.",
        },
      },
    },
  },
  {
    name: "world_get_player_context",
    description:
      "Get the player's current dimension, coordinates, main-hand item, block under crosshair (lookingAt, with optional face and dimension), gamePaused flag, and optional structured equipment slots (mainhand referencing selected hotbar slot, offhand, head, chest, legs, feet with durability and enchantments) inside the top-level DataEnvelope (worldId, sessionId, dataRevision). Coordinates and crosshair target are transient and valid only for the active singleplayer world and session; never reuse them after switching worlds. Fails with NOT_SINGLEPLAYER (stop and ask player to close LAN), SESSION_EXPIRED (re-call pack_get_profile to refresh sessionId and verify worldId), CAPABILITY_UNAVAILABLE (player.state missing; do not fabricate coordinates), INVALID_ARGUMENT, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description:
            "Active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the world was switched, restarted, or opened to LAN.",
        },
      },
    },
  },
  {
    name: "world_inspect_block",
    description:
      "Inspect the crosshair target block (when x/y/z are omitted) or explicit block coordinates read-only, returning server-verified dimension, distance, loaded state, deduplicated item/fluid/energy capability snapshots, skipReason for locked or ungenerated loot containers, and vanilla machine details (chest/double_chest, barrel, shulker_box, furnace/blast_furnace/smoker, hopper, dispenser/dropper) inside DataEnvelope (worldId, sessionId, dataRevision). Never force-loads chunks and never conclude whole-line failure from a single static snapshot. Fails with NOT_SINGLEPLAYER, SESSION_EXPIRED, CAPABILITY_UNAVAILABLE (world.inspect_block missing on legacy AIM), INVALID_ARGUMENT (partial or non-integer coordinates), BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description:
            "Active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the world changed or restarted.",
        },
        x: {
          type: "number",
          description: "Optional target block X integer coordinate (must be provided with y and z).",
        },
        y: {
          type: "number",
          description: "Optional target block Y integer coordinate (must be provided with x and z).",
        },
        z: {
          type: "number",
          description: "Optional target block Z integer coordinate (must be provided with x and y).",
        },
        dimension: {
          type: "string",
          description: "Optional target dimension ID (e.g. minecraft:overworld).",
        },
        expectedBlockId: {
          type: "string",
          description:
            "Optional previously observed block ID to detect block removal or replacement (sets resampled: true).",
        },
      },
    },
  },
  {
    name: "recipe_lookup",
    description:
      "Query active recipes by item ID or localized name, bound to worldId, sessionId, and dataRevision, returning coverage, unparsedCount, and per-recipe incomplete flags. dataRevision is bound to the current datapack/recipe state and becomes invalid after /reload; keep sessionId and dataRevision consistent across cursor pagination. Fails with SESSION_EXPIRED (stale sessionId/dataRevision or mid-flight reload/world switch; re-call pack_get_profile), NOT_SINGLEPLAYER, CAPABILITY_UNAVAILABLE (recipes.query missing), INVALID_ARGUMENT (invalid limit, cursor, or dataRevision), BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description:
            "Active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the session is no longer active.",
        },
        dataRevision: {
          type: "number",
          description:
            "Optional non-negative integer datapack revision from pack_get_profile to bind queries and pagination against /reload; stale values fail with SESSION_EXPIRED.",
        },
        itemKey: {
          type: "string",
          description:
            "Optional item ID (e.g. pack:iron_plate) or localized item name filter (e.g. 铁板).",
        },
        cursor: {
          type: "string",
          description:
            "Optional pagination cursor returned as nextCursor by a prior recipe_lookup call under the same sessionId and dataRevision.",
        },
        limit: {
          type: "number",
          description:
            "Optional positive integer page size within valid range 1..200 (default 20).",
        },
      },
    },
  },
  {
    name: "storage_get_inventory",
    description:
      "Get a transient single-turn inventory snapshot for a visibility scope (player_inventory or nearby containers when supported) along with complete and omittedScopes inside DataEnvelope (worldId, sessionId, dataRevision). For scope=\"nearby\", returns deduplicated storage sources (double chests counted once), separate machineSources and proxySources, coverage/unloadedDirections, and optional playerItems (never double-counted). Always check complete and omittedScopes (such as ae2_network, unloaded_chunks) before concluding items are absent. Fails with NOT_SINGLEPLAYER, SESSION_EXPIRED (re-call pack_get_profile), CAPABILITY_UNAVAILABLE (storage.snapshot or nearby missing), INVALID_ARGUMENT, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          description:
            `Optional known inventory visibility scope (${KNOWN_INVENTORY_SCOPES.join(", ")}); defaults to the data source's default visible scope. Unknown scopes return INVALID_ARGUMENT; unsupported scopes return CAPABILITY_UNAVAILABLE.`,
        },
        sessionId: {
          type: "string",
          description:
            "Active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the session is no longer active.",
        },
        itemId: {
          type: "string",
          description:
            "Optional exact item registry ID filter for scope=\"nearby\" (e.g. minecraft:iron_ingot).",
        },
        componentsKey: {
          type: "string",
          description:
            "Optional component hash filter distinguishing item variants for scope=\"nearby\".",
        },
        radiusXZ: {
          type: "number",
          description:
            "Optional horizontal search radius in blocks for scope=\"nearby\" (default 16, range 1..32).",
        },
        radiusY: {
          type: "number",
          description:
            "Optional vertical search radius in blocks for scope=\"nearby\" (default 8, range 1..16).",
        },
        cursor: {
          type: "string",
          description:
            "Optional scan continuation cursor from a previous truncated nearby scan batch.",
        },
        page: {
          type: "number",
          description:
            "Optional zero-based display page for nearby storage sources (default 0).",
        },
        limit: {
          type: "number",
          description:
            "Optional storage source display page size for scope=\"nearby\" (default 20, range 1..100).",
        },
        includePlayer: {
          type: "boolean",
          description:
            "Optional boolean for scope=\"nearby\"; when true, also returns playerItems separately from storage items.",
        },
      },
    },
  },
  {
    name: "bom_calculate",
    description:
      "Calculate recursive read-only bill of materials (steps, batch surplus, non-consumed catalysts, probabilistic byproducts, leaf materials, pendingConfirmation, and recipeSelections with usedPreferred/fallbackReason) bound to worldId, sessionId, and dataRevision. When useVisibleInventory is true, inspect inventoryComplete and omittedScopes; when useVisibleInventory is false, netDeficit is null (theoretical gross requirements only). Fails with INVALID_ARGUMENT, SESSION_EXPIRED (stale sessionId/dataRevision or mid-flight world/reload change; re-call pack_get_profile and re-verify recipes with recipe_lookup), NOT_SINGLEPLAYER, CAPABILITY_UNAVAILABLE, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      required: ["targetItemId", "quantity"],
      properties: {
        targetItemId: {
          type: "string",
          description: "Required non-empty target item ID (e.g. pack:iron_plate).",
        },
        targetComponentsKey: {
          type: "string",
          description:
            "Optional data-component/NBT key differentiating item variants of targetItemId (forming itemId#componentsKey).",
        },
        quantity: {
          type: "number",
          description: "Required finite non-negative target output quantity to calculate.",
        },
        sessionId: {
          type: "string",
          description:
            "Active sessionId from pack_get_profile; verified across recipe and inventory reads (SESSION_EXPIRED on mismatch).",
        },
        dataRevision: {
          type: "number",
          description:
            "Optional non-negative integer datapack revision from pack_get_profile; fails with SESSION_EXPIRED after /reload.",
        },
        useVisibleInventory: {
          type: "boolean",
          description:
            "Whether to deduct visible inventory once across branches (default true). Set false for theoretical calculation when inventory is unknown (returns netDeficit: null).",
        },
        inventoryScope: {
          type: "string",
          description:
            `Optional known inventory visibility scope used when useVisibleInventory is true (${KNOWN_INVENTORY_SCOPES.join(", ")}). Unknown scopes return INVALID_ARGUMENT; unsupported scopes return CAPABILITY_UNAVAILABLE.`,
        },
        preferredRecipes: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            "Optional one-shot map keyed by makeItemKey(itemId, componentsKey) (itemId or itemId#componentsKey) -> non-empty recipeId. Adopted vs fallback outcomes (recipe_not_found, output_mismatch, incomplete_recipe, cycle_conflict, satisfied_by_inventory, automated_stop, budget_limit, not_needed) are returned in recipeSelections.",
        },
        stopAtItems: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of item keys (makeItemKey format) where recursive expansion stops (e.g. already automated intermediates).",
        },
        maxSteps: {
          type: "number",
          description:
            "Optional non-negative integer cap on recipe expansions (default 200; exceeding sets truncated: true and budget_exceeded:*).",
        },
      },
    },
  },
  {
    name: "quest_plan_path",
    description:
      "Read-only query and optional filtering of team quest progress within DataEnvelope (worldId, sessionId, dataRevision), preserving Java long quest IDs strictly as strings and returning dependencyMode (\"all\" | \"any\"), totalNodeCount, and appliedFilters. Fails with NOT_FOUND (quest data absent or targetQuestId unknown; verify available quests or fall back to world archive/BOM), CAPABILITY_UNAVAILABLE (quest mod absent; fall back to recipe_lookup and bom_calculate), INVALID_ARGUMENT, NOT_SINGLEPLAYER, SESSION_EXPIRED (re-call pack_get_profile), BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description:
            "Active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the session is no longer active.",
        },
        targetQuestId: {
          type: "string",
          description:
            "Optional non-empty Java long quest ID string (must stay a string, never JS Number) to return its transitive prerequisite closure; unknown ID fails with NOT_FOUND.",
        },
        chapter: {
          type: "string",
          description: "Optional non-empty quest chapter name filter.",
        },
        frontierOnly: {
          type: "boolean",
          description:
            "Optional boolean; when true, includes only unlocked and uncompleted quest nodes (unlocked && !completed).",
        },
      },
    },
  },
];

const UI_TOOL_DEFINITIONS = [
  {
    name: "ui_jei_bookmark",
    description:
      "Add or remove a live item or recipe bookmark in the local Minecraft client JEI bookmark overlay (UI-only side effect; never modifies world/save state, entities, or inventories). Requires MineAgent Bridge with JEI enabled in a private singleplayer world. If recipeId is not found in JEI runtime categories and itemId is provided, falls back to bookmarking itemId and sets fallbackToItem: true. Fails with CAPABILITY_UNAVAILABLE, NOT_SINGLEPLAYER, SESSION_EXPIRED, INVALID_ARGUMENT, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["add", "remove"],
          description: 'Bookmark action: "add" or "remove".',
        },
        itemId: {
          type: "string",
          description:
            "Optional item ID (e.g. minecraft:iron_ingot). Required when recipeId is omitted; also used as fallback if recipeId is missing from JEI.",
        },
        recipeId: {
          type: "string",
          description:
            "Optional recipe registry ID (e.g. allthemods:universal_press) to bookmark the exact recipe.",
        },
        recipeType: {
          type: "string",
          description:
            "Optional JEI recipe type UID to narrow recipe lookup.",
        },
        sessionId: {
          type: "string",
          description:
            "Optional active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the world changed or restarted.",
        },
      },
    },
  },
  {
    name: "ui_highlight",
    description:
      "Display or clear a timed client-side wireframe outline around target block positions (e.g. both halves of a double chest) in the local Minecraft client (UI-only side effect; never modifies world/save state). Defaults to 15 seconds and auto-clears on expiry, dimension change, logout, LAN publish, or target block removal. Requires MineAgent Bridge with client rendering. Fails with CAPABILITY_UNAVAILABLE, NOT_SINGLEPLAYER, SESSION_EXPIRED, INVALID_ARGUMENT, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["highlight", "clear"],
          description: 'Outline action: "highlight" or "clear".',
        },
        dimension: {
          type: "string",
          description: 'Target dimension ID (required when action is "highlight").',
        },
        positions: {
          type: "array",
          description:
            'Array of 1..64 {x, y, z} integer block coordinates to outline (required when action is "highlight"; pass both halves for double chests).',
        },
        durationSeconds: {
          type: "number",
          description: "Optional outline duration in seconds (default 15, range 1..120).",
        },
        label: {
          type: "string",
          description: "Optional human-readable label associated with the highlight.",
        },
        color: {
          type: "string",
          description: "Optional #RRGGBB hex outline color (default #38BDF8).",
        },
        expectedBlockId: {
          type: "string",
          description:
            "Optional expected block registry ID to reject stale, removed, or replaced targets before highlighting.",
        },
        sessionId: {
          type: "string",
          description:
            "Optional active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the world changed or restarted.",
        },
      },
    },
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a string.`);
  }
  return val;
}

function optionalNonEmptyString(args: Record<string, unknown>, key: string): string | undefined {
  const val = optionalString(args, key);
  if (val === undefined) return undefined;
  if (val.trim().length === 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a non-empty string.`);
  }
  return val;
}

function requiredNonEmptyString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a non-empty string.`);
  }
  return val;
}

function requiredNonNegativeNumber(args: Record<string, unknown>, key: string): number {
  const val = args[key];
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a finite non-negative number.`);
  }
  return val;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a boolean.`);
  }
  return val;
}

function optionalInt(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isInteger(val)) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be an integer.`);
  }
  return val;
}

function optionalNonNegativeInt(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a non-negative integer.`);
  }
  return val;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isInteger(val) || val <= 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a positive integer.`);
  }
  return val;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be an array of strings.`);
  }
  return val;
}

function optionalPreferredRecipes(
  args: Record<string, unknown>,
  key: string
): Record<string, string> | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (!isPlainObject(val)) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a plain object mapping itemKey to recipeId.`);
  }
  const validated: Record<string, string> = {};
  for (const [entryKey, entryVal] of Object.entries(val)) {
    const trimmedKey = entryKey.trim();
    if (!trimmedKey) {
      throw new AdvisorError("INVALID_ARGUMENT", `"${key}" keys must be non-empty strings.`);
    }
    if (typeof entryVal !== "string" || entryVal.trim().length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", `"${key}.${entryKey}" must be a non-empty string.`);
    }
    validated[trimmedKey] = entryVal.trim();
  }
  return validated;
}

function asJsonResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

export interface CreateMcpServerOptions {
  enableClientUiTools?: boolean;
}

export function createMcpServer(service: AdvisorService, options?: CreateMcpServerOptions): Server {
  const enableClientUiTools = options?.enableClientUiTools ?? false;
  const server = new Server(
    { name: "mineagent-advisor", version: "0.2.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: enableClientUiTools ? [...TOOL_DEFINITIONS, ...UI_TOOL_DEFINITIONS] : TOOL_DEFINITIONS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: rawArgs } = req.params;

    try {
      service.assertToolAllowed(name);

      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        throw new AdvisorError("INVALID_ARGUMENT", "Tool arguments must be a plain JSON object.");
      }
      const args = rawArgs ?? {};

      switch (name) {
        case "pack_get_profile":
          return asJsonResult(await service.packGetProfile(optionalString(args, "sessionId")));
        case "world_get_player_context":
          return asJsonResult(await service.worldGetPlayerContext(optionalString(args, "sessionId")));
        case "world_inspect_block":
          return asJsonResult(
            await service.worldInspectBlock({
              sessionId: optionalString(args, "sessionId"),
              x: optionalInt(args, "x"),
              y: optionalInt(args, "y"),
              z: optionalInt(args, "z"),
              dimension: optionalNonEmptyString(args, "dimension"),
              expectedBlockId: optionalNonEmptyString(args, "expectedBlockId"),
            })
          );
        case "recipe_lookup":
          return asJsonResult(
            await service.recipeLookup({
              sessionId: optionalString(args, "sessionId"),
              dataRevision: optionalNonNegativeInt(args, "dataRevision"),
              itemKey: optionalString(args, "itemKey"),
              cursor: optionalString(args, "cursor"),
              limit: optionalPositiveInt(args, "limit"),
            })
          );
        case "storage_get_inventory":
          return asJsonResult(
            await service.storageGetInventory({
              scope: optionalString(args, "scope"),
              sessionId: optionalString(args, "sessionId"),
              itemId: optionalNonEmptyString(args, "itemId"),
              componentsKey: optionalNonEmptyString(args, "componentsKey"),
              radiusXZ: optionalInt(args, "radiusXZ"),
              radiusY: optionalInt(args, "radiusY"),
              cursor: optionalNonEmptyString(args, "cursor"),
              page: optionalNonNegativeInt(args, "page"),
              limit: optionalPositiveInt(args, "limit"),
              includePlayer: optionalBoolean(args, "includePlayer"),
            })
          );
        case "bom_calculate":
          return asJsonResult(
            await service.bomCalculate({
              targetItemId: requiredNonEmptyString(args, "targetItemId"),
              targetComponentsKey: optionalString(args, "targetComponentsKey"),
              quantity: requiredNonNegativeNumber(args, "quantity"),
              sessionId: optionalString(args, "sessionId"),
              dataRevision: optionalNonNegativeInt(args, "dataRevision"),
              useVisibleInventory: optionalBoolean(args, "useVisibleInventory"),
              inventoryScope: optionalString(args, "inventoryScope"),
              preferredRecipes: optionalPreferredRecipes(args, "preferredRecipes"),
              stopAtItems: optionalStringArray(args, "stopAtItems"),
              maxSteps: optionalNonNegativeInt(args, "maxSteps"),
            })
          );
        case "quest_plan_path":
          return asJsonResult(
            await service.questPlanPath({
              sessionId: optionalString(args, "sessionId"),
              targetQuestId: optionalNonEmptyString(args, "targetQuestId"),
              chapter: optionalNonEmptyString(args, "chapter"),
              frontierOnly: optionalBoolean(args, "frontierOnly"),
            })
          );
        case "ui_jei_bookmark": {
          const action = requiredNonEmptyString(args, "action");
          if (action !== "add" && action !== "remove") {
            throw new AdvisorError("INVALID_ARGUMENT", '"action" must be "add" or "remove".');
          }
          return asJsonResult(
            await service.uiJeiBookmark({
              action,
              itemId: optionalNonEmptyString(args, "itemId"),
              recipeId: optionalNonEmptyString(args, "recipeId"),
              recipeType: optionalNonEmptyString(args, "recipeType"),
              sessionId: optionalString(args, "sessionId"),
            })
          );
        }
        case "ui_highlight": {
          const action = requiredNonEmptyString(args, "action");
          if (action !== "highlight" && action !== "clear") {
            throw new AdvisorError("INVALID_ARGUMENT", '"action" must be "highlight" or "clear".');
          }
          const rawPositions = args.positions;
          if (rawPositions !== undefined && !Array.isArray(rawPositions)) {
            throw new AdvisorError("INVALID_ARGUMENT", '"positions" must be an array of {x, y, z} objects.');
          }
          return asJsonResult(
            await service.uiHighlight({
              action,
              dimension: optionalNonEmptyString(args, "dimension"),
              positions: rawPositions as Array<{ x: number; y: number; z: number }> | undefined,
              durationSeconds: optionalInt(args, "durationSeconds"),
              label: optionalNonEmptyString(args, "label"),
              color: optionalNonEmptyString(args, "color"),
              expectedBlockId: optionalNonEmptyString(args, "expectedBlockId"),
              sessionId: optionalString(args, "sessionId"),
            })
          );
        }
      }
    } catch (error) {
      if (error instanceof AdvisorError) {
        return asJsonResult({ error: error.toPayload() }, true);
      }
      return asJsonResult(
        { error: { code: "INVALID_ARGUMENT", message: error instanceof Error ? error.message : String(error) } },
        true
      );
    }
  });

  return server;
}

const isMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isMain) {
  let mode: DataSourceMode;
  try {
    mode = resolveDataSourceMode(process.env.MINEAGENT_DATA_SOURCE);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[mineagent-advisor] Startup failed: ${message}\n`);
    process.exit(1);
  }
  let source: GameDataSource;

  if (mode === "bridge") {
    const rawTimeout = process.env.MINEAGENT_BRIDGE_TIMEOUT_MS ?? process.env.MINEAGENT_AIM_TIMEOUT_MS;
    const timeoutMs = rawTimeout ? Number.parseInt(rawTimeout, 10) : undefined;
    source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: process.env.MINEAGENT_BRIDGE_URL ?? process.env.MINEAGENT_AIM_URL,
      token: process.env.MINEAGENT_BRIDGE_TOKEN ?? process.env.MINEAGENT_AIM_TOKEN,
      configPath: process.env.MINEAGENT_BRIDGE_CONFIG ?? process.env.MINEAGENT_AIM_CONFIG,
      activeJsonPath: process.env.MINEAGENT_BRIDGE_ACTIVE_JSON ?? process.env.MINEAGENT_AIM_ACTIVE_JSON,
      instancePath: process.env.MINEAGENT_INSTANCE_PATH,
      ...(timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
    });
  } else if (mode === "aim") {
    const rawTimeout = process.env.MINEAGENT_AIM_TIMEOUT_MS;
    const timeoutMs = rawTimeout ? Number.parseInt(rawTimeout, 10) : undefined;
    source = new AimMcpDataSource({
      bridgeMode: "aim",
      url: process.env.MINEAGENT_AIM_URL,
      token: process.env.MINEAGENT_AIM_TOKEN,
      configPath: process.env.MINEAGENT_AIM_CONFIG,
      activeJsonPath: process.env.MINEAGENT_AIM_ACTIVE_JSON,
      instancePath: process.env.MINEAGENT_INSTANCE_PATH,
      ...(timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
    });
  } else {
    let scenario: MockScenario;
    try {
      scenario = resolveMockScenario(process.env.MINEAGENT_MOCK_SCENARIO);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[mineagent-advisor] Startup failed: ${message}\n`);
      process.exit(1);
    }
    source = new MockDataSource(scenario);
  }

  const rawEnableUi = process.env.MINEAGENT_ENABLE_UI_TOOLS?.trim().toLowerCase();
  const enableClientUiTools =
    rawEnableUi === "1" || rawEnableUi === "true"
      ? true
      : rawEnableUi === "0" || rawEnableUi === "false"
        ? false
        : mode === "bridge" || mode === "aim";

  const service = new AdvisorService(source, undefined, { enableClientUiTools });
  const server = createMcpServer(service, { enableClientUiTools });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
