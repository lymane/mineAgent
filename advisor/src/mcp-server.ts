import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AdvisorService } from "./advisor-service.js";
import { AimMcpDataSource } from "./aim-mcp-data-source.js";
import {
  KNOWN_INVENTORY_SCOPES,
  type GameDataSource,
  type PlayLogResolvedIssue,
  type PlayLogSessionRecord,
  type RegionDeviceFilter,
  type RegionEditInput,
} from "./contracts.js";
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
      "Get a transient single-turn inventory snapshot for a visibility scope (player_inventory, nearby containers, or saved regions when supported) along with complete, omittedScopes, and omittedScopeReasons inside DataEnvelope (worldId, sessionId, dataRevision). For scope=\"nearby\" or \"regions\" (requiring regionIds), returns deduplicated storage sources (double chests and overlapping regions counted once), separate machineSources and proxySources, coverage/unloadedDirections/samplingWindow, and optional playerItems when includePlayer=true (never double-counted). Always check complete, coverage, and omittedScopes before concluding items are absent. Fails with NOT_SINGLEPLAYER, SESSION_EXPIRED (re-call pack_get_profile), CAPABILITY_UNAVAILABLE, NOT_FOUND, CONFLICT, INVALID_ARGUMENT, BRIDGE_OFFLINE, or TIMEOUT.",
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
            "Optional exact item registry ID filter for scope=\"nearby\" or \"regions\" (e.g. minecraft:iron_ingot).",
        },
        componentsKey: {
          type: "string",
          description:
            "Optional component hash filter distinguishing item variants for scope=\"nearby\" or \"regions\".",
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
        regionIds: {
          type: "array",
          items: { type: "string" },
          description:
            'Required non-empty list of saved region IDs from region_list when scope is "regions" (rejected with INVALID_ARGUMENT for other scopes).',
        },
        cursor: {
          type: "string",
          description:
            "Optional scan continuation cursor from a previous truncated nearby or region scan batch.",
        },
        page: {
          type: "number",
          description:
            "Optional zero-based display page for nearby or region storage sources (default 0).",
        },
        limit: {
          type: "number",
          description:
            "Optional storage source display page size for scope=\"nearby\" or \"regions\" (default 20, range 1..100).",
        },
        includePlayer: {
          type: "boolean",
          description:
            'Optional boolean for scope="nearby" or "regions" (default false); when true, returns playerItems separately from storage items. Cannot be false for "player_inventory".',
        },
        networkIds: {
          type: "array",
          items: { type: "string" },
          description:
            'Optional list of storage networkId strings for scope="ae2_network" / "storage_network" or when includeNetworks=true.',
        },
        includeNetworks: {
          type: "boolean",
          description:
            'Optional boolean for scope="nearby" or "regions" (default false); when true, merges discovered AE2/RS storage networks with Storage Bus overlap deduplication.',
        },
        query: {
          type: "string",
          description:
            'Optional case-insensitive item/fluid ID or display name filter for scope="ae2_network" / "storage_network".',
        },
      },
    },
  },
  {
    name: "storage_network_list",
    description:
      "Discover loaded AE2/RS2 storage networks read-only (never force-loads chunks) inside DataEnvelope (worldId, sessionId, dataRevision), returning distinct networks with networkId, networkKind, pivot, energy/channel/controller health, drive/storageBus/patternProvider/CPU counts, storageBuses targets, and persistent world-isolated aliases (action=\"list\" | \"bind_alias\" | \"delete_alias\"). Fails with NOT_SINGLEPLAYER, SESSION_EXPIRED, CAPABILITY_UNAVAILABLE, NOT_FOUND, CONFLICT, INVALID_ARGUMENT, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Active sessionId from pack_get_profile.",
        },
        action: {
          type: "string",
          description: 'Optional action: "list" (default), "bind_alias", or "delete_alias".',
        },
        regionIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional saved region IDs whose loaded chunks should be scanned for networks.",
        },
        x: {
          type: "number",
          description: "Optional anchor block X integer coordinate (must be provided with y and z).",
        },
        y: {
          type: "number",
          description: "Optional anchor block Y integer coordinate (must be provided with x and z).",
        },
        z: {
          type: "number",
          description: "Optional anchor block Z integer coordinate (must be provided with x and y).",
        },
        dimension: {
          type: "string",
          description: "Optional target dimension ID for anchor discovery.",
        },
        radiusXZ: {
          type: "number",
          description: "Optional nearby discovery radius in blocks (default 64, range 1..128).",
        },
        networkId: {
          type: "string",
          description: 'Target networkId when action is "bind_alias" or "delete_alias".',
        },
        name: {
          type: "string",
          description: 'Human-readable alias name when action is "bind_alias" (e.g. "主 ME 网").',
        },
        expectedRevision: {
          type: "number",
          description: 'Expected aliasRevision when action is "bind_alias" or "delete_alias".',
        },
      },
    },
  },
  {
    name: "storage_network_patterns",
    description:
      "Read encoded ME patterns with provider coordinates/targets (action=\"list\") or recursively analyze missing crafting & processing patterns into PatternGapPlan v1 (action=\"analyze_gaps\") inside DataEnvelope (worldId, sessionId, dataRevision). Check unresolvedRecipes, patternsIncompleteReason, and inventoryIncompleteReason before relying on the plan. Base material inNetwork is null for incomplete inventory. Never mutates or encodes patterns. Fails with NOT_SINGLEPLAYER, SESSION_EXPIRED, CAPABILITY_UNAVAILABLE, INVALID_ARGUMENT, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Active sessionId from pack_get_profile." },
        dataRevision: { type: "number", description: "Optional datapack revision from pack_get_profile." },
        action: { type: "string", description: '"list" (default) or "analyze_gaps".' },
        networkId: { type: "string", description: "Target storage networkId." },
        networkIds: { type: "array", items: { type: "string" }, description: "Optional list of target networkIds." },
        outputItemId: { type: "string", description: "Filter list by output item/fluid ID." },
        inputItemId: { type: "string", description: "Filter list by input item/fluid ID." },
        patternKind: { type: "string", description: "Filter list: crafting | processing | smithing | stonecutting | other." },
        page: { type: "number", description: "Zero-based page index." },
        limit: { type: "number", description: "Page size (1..200)." },
        targetItemId: { type: "string", description: 'Target item ID when action="analyze_gaps".' },
        targetComponentsKey: { type: "string", description: "Optional target componentsKey." },
        quantity: { type: "number", description: 'Target quantity when action="analyze_gaps" (default 1).' },
        verifyExistingChain: { type: "boolean", description: "Check upstream inputs of existing patterns (default true)." },
        preferredRecipes: { type: "object", additionalProperties: { type: "string" }, description: "Optional preferredRecipes map." },
        stopAtItems: { type: "array", items: { type: "string" }, description: "Optional stopAtItems list." },
      },
    },
  },
  {
    name: "storage_network_jobs",
    description:
      "Inspect ME crafting CPUs, active job progress, waitingFor items, cantStoreItems/suspended stall diagnostics, stalledSeconds, and suspect pattern provider coordinates (ready for ui_highlight) inside DataEnvelope (worldId, sessionId, dataRevision). Read-only; never cancels or submits jobs. Fails with NOT_SINGLEPLAYER, SESSION_EXPIRED, CAPABILITY_UNAVAILABLE, INVALID_ARGUMENT, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Active sessionId from pack_get_profile." },
        networkId: { type: "string", description: "Optional target storage networkId." },
        networkIds: { type: "array", items: { type: "string" }, description: "Optional list of target networkIds." },
        radiusXZ: { type: "number", description: "Optional nearby discovery radius in blocks." },
        x: { type: "number", description: "Optional anchor X coordinate." },
        y: { type: "number", description: "Optional anchor Y coordinate." },
        z: { type: "number", description: "Optional anchor Z coordinate." },
        dimension: { type: "string", description: "Optional anchor dimension ID." },
      },
    },
  },
  {
    name: "bom_calculate",
    description:
      "Calculate recursive read-only bill of materials (steps, batch surplus, non-consumed catalysts, probabilistic byproducts, leaf materials, pendingConfirmation, recipeSelections with usedPreferred/fallbackReason, samplingWindow, inventoryCoverage, and uncertainty) bound to worldId, sessionId, and dataRevision. Shares inventory selection/deduplication with storage_get_inventory (supports inventoryScope=\"regions\" with regionIds and optional includePlayer=true into one shared stock pool across all branches). When inventory is unreadable or useVisibleInventory is false, inventory and netDeficit remain null; truncated or interrupted ME reads retain observed inventory with null netDeficit. Other partial coverage can yield provisional trial deficits. Unresolved recipes report itemKey, recipeId when known, and verificationSteps. Fails with INVALID_ARGUMENT, SESSION_EXPIRED (stale sessionId/dataRevision or mid-flight world/reload change; re-call pack_get_profile and re-verify recipes with recipe_lookup), NOT_FOUND, CONFLICT, NOT_SINGLEPLAYER, CAPABILITY_UNAVAILABLE, BRIDGE_OFFLINE, or TIMEOUT.",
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
            "Whether to deduct visible inventory once across branches (default true). Set false for theoretical calculation when inventory is unknown (returns inventory: null and netDeficit: null).",
        },
        inventoryScope: {
          type: "string",
          description:
            `Optional known inventory visibility scope used when useVisibleInventory is true (${KNOWN_INVENTORY_SCOPES.join(", ")}). Unknown scopes return INVALID_ARGUMENT; unsupported scopes return CAPABILITY_UNAVAILABLE.`,
        },
        regionIds: {
          type: "array",
          items: { type: "string" },
          description:
            'Required non-empty list of saved region IDs from region_list when inventoryScope is "regions" (rejected with INVALID_ARGUMENT for other scopes).',
        },
        includePlayer: {
          type: "boolean",
          description:
            'Optional boolean for inventoryScope="nearby" or "regions" (default false); when true, merges player inventory once into the shared BOM stock pool. Cannot be false for "player_inventory".',
        },
        networkIds: {
          type: "array",
          items: { type: "string" },
          description:
            'Optional list of storage networkId strings for inventoryScope="ae2_network" / "storage_network" or when includeNetworks=true.',
        },
        includeNetworks: {
          type: "boolean",
          description:
            'Optional boolean for inventoryScope="nearby" or "regions" (default false); when true, merges discovered AE2/RS networks into the shared BOM stock pool with Storage Bus deduplication.',
        },
        respectNetworkPatterns: {
          type: "boolean",
          description:
            "Optional boolean (default false); when true and network patterns are available, annotates intermediates covered by ME patterns.",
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
        privateOnly: {
          type: "boolean",
          description:
            "Optional boolean; when true, includes only quests in the current save's MineAgent private chapter.",
        },
      },
    },
  },
  {
    name: "region_list",
    description:
      "Read-only query of saved 3D base regions and named waypoints in the active singleplayer world archive (regions.json) inside DataEnvelope (worldId, sessionId, dataRevision). Returns duplicateNameCount, boundsSummary, ambiguousNames for duplicate names, and fingerprintMismatch / unmergedMatchingArchives without auto-merging on save fingerprint changes. Fails with CORRUPT_DATA (preserves corrupt file untouched), INVALID_ARGUMENT, NOT_SINGLEPLAYER, SESSION_EXPIRED, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description:
            "Active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the world changed or restarted.",
        },
        kind: {
          type: "string",
          enum: ["all", "regions", "waypoints"],
          description: 'Optional filter for returned items: "all" (default), "regions", or "waypoints".',
        },
        name: {
          type: "string",
          description: "Optional case-insensitive substring filter on region or waypoint name.",
        },
        type: {
          type: "string",
          description:
            'Optional region type filter ("storage" / "仓储" / "仓储区", "production" / "产线" / "机房" / "生产", "workspace" / "工作区", "custom" / "自定义").',
        },
        dimension: {
          type: "string",
          description: "Optional dimension ID filter (e.g. minecraft:overworld).",
        },
      },
    },
  },
  {
    name: "region_inspect",
    description:
      "Read-only chunk-budgeted scan of block-entity devices inside one or more saved 3D regions (same dimension) in the active singleplayer world, returning deviceSummary counts, paginated devices with facing/capabilities/adjacentDevices (distinguishing position_adjacent vs verified_connected), cross-boundary/unverified double-chest flags, coverage, samplingWindow, and ordinaryBlocksNote inside DataEnvelope (worldId, sessionId, dataRevision). Never force-loads chunks. Fails with CAPABILITY_UNAVAILABLE (world.inspect_area missing on legacy Bridge/AIM), NOT_FOUND, CONFLICT, CORRUPT_DATA, INVALID_ARGUMENT, NOT_SINGLEPLAYER, SESSION_EXPIRED (cursor invalidated by region_edit, reload, or dimension change), BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      required: ["regionIds"],
      properties: {
        sessionId: {
          type: "string",
          description:
            "Active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the world changed or restarted.",
        },
        regionIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Required non-empty list of region IDs from region_list (must belong to the same dimension).",
        },
        deviceFilter: {
          type: "object",
          properties: {
            blockId: { type: "string" },
            kind: { type: "string" },
            category: { type: "string", enum: ["storage", "machine", "proxy_controller"] },
          },
          description:
            "Optional device filter by blockId, kind, or category (storage, machine, proxy_controller).",
        },
        page: {
          type: "number",
          description: "Optional zero-based display page for devices (default 0).",
        },
        limit: {
          type: "number",
          description: "Optional device display page size (default 20, range 1..100).",
        },
        cursor: {
          type: "string",
          description:
            "Optional explicit scan continuation cursor from a previous truncated region_inspect batch.",
        },
      },
    },
  },
  {
    name: "playlog_list",
    description:
      "Read-only query of per-world play logs (playlog.json) inside DataEnvelope (worldId, sessionId, dataRevision), returning activeSession, pendingSummaries (normal exit and abnormal exit with endTimeUncertain: true), saved entries sorted by time, and pause-excluded timing policy (exclude_singleplayer_pause). After a normal exit when Bridge is offline, pass the verified worldId (or rely on the instance's last verified world) to inspect ended sessions and draft notes (offlineMode: true). Fails with CORRUPT_DATA (preserves original file), NOT_FOUND, CONFLICT, INVALID_ARGUMENT, NOT_SINGLEPLAYER, SESSION_EXPIRED, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Active sessionId from pack_get_profile (omit when reading offline after exit).",
        },
        worldId: {
          type: "string",
          description: "Optional verified worldId to scope offline reads after exit or verify against the active world.",
        },
        status: {
          type: "string",
          enum: ["all", "active", "pending_summary", "saved", "skipped"],
          description: 'Optional status filter (default "all", excluding skipped sessions).',
        },
        query: {
          type: "string",
          description: "Optional case-insensitive keyword filter across summaries, items, resolved issues, next steps, and quest titles.",
        },
        limit: {
          type: "number",
          description: "Optional max entries to return (1..200, default 50).",
        },
        order: {
          type: "string",
          enum: ["newest_first", "oldest_first"],
          description: 'Optional sort order (default "newest_first").',
        },
      },
    },
  },
];

const LOCAL_ARCHIVE_TOOL_DEFINITIONS = [
  {
    name: "region_edit",
    description:
      "Create, update, or delete 3D regions (cuboid or X-Z polygon with minY/maxY, floored coordinates, negative floors toward -Infinity) and waypoints (explicit, fromPlayerPosition, or fromCrosshair), or resolve save fingerprint/archive state in Advisor's world-isolated regions.json archive (never modifies Minecraft world or map save files) inside DataEnvelope (worldId, sessionId, dataRevision). Requires expectedRevision for optimistic concurrency. Fails with CONFLICT (revision_conflict, save_fingerprint_mismatch, world_id_mismatch), CORRUPT_DATA, NOT_FOUND, INVALID_ARGUMENT, NOT_SINGLEPLAYER, SESSION_EXPIRED, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      required: ["expectedRevision", "target", "action"],
      properties: {
        sessionId: {
          type: "string",
          description:
            "Active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the world changed or restarted.",
        },
        expectedRevision: {
          type: "number",
          description:
            "Required non-negative integer archive revision (use 0 when creating the first entry).",
        },
        target: {
          type: "string",
          enum: ["region", "waypoint", "archive"],
          description: 'Entity kind to modify: "region", "waypoint", or "archive".',
        },
        action: {
          type: "string",
          enum: ["create", "update", "delete", "confirm_fingerprint", "reset_archive"],
          description:
            'Mutation action: "create", "update", or "delete" for region/waypoint; "confirm_fingerprint" or "reset_archive" for archive.',
        },
        id: {
          type: "string",
          description: "Region or waypoint ID (required for update/delete; optional slug for create).",
        },
        name: {
          type: "string",
          description: "Human-readable name (required for create; duplicate names are allowed).",
        },
        type: {
          type: "string",
          description:
            'Region category: "storage"/"仓储", "production"/"产线"/"机房", "workspace"/"工作区", or "custom"/"自定义" (default "custom" on create).',
        },
        dimension: {
          type: "string",
          description: "Dimension ID (e.g. minecraft:overworld; required for create unless derived from player/crosshair).",
        },
        shape: {
          type: "string",
          enum: ["cuboid", "polygon"],
          description: 'Region geometry shape: "cuboid" (cornerA/cornerB) or "polygon" (vertices + minY/maxY).',
        },
        cornerA: {
          type: "object",
          description: "First 3D corner { x, y, z } for cuboid regions (floored to block coords).",
        },
        cornerB: {
          type: "object",
          description: "Opposite 3D corner { x, y, z } for cuboid regions (floored to block coords).",
        },
        vertices: {
          type: "array",
          description: "Array of >= 3 non-self-intersecting { x, z } vertices for polygon regions.",
        },
        minY: {
          type: "number",
          description: "Inclusive minimum Y block coordinate for polygon regions (or Y update).",
        },
        maxY: {
          type: "number",
          description: "Inclusive maximum Y block coordinate for polygon regions (or Y update).",
        },
        color: {
          type: "string",
          description: "Optional #RRGGBB hex display color.",
        },
        notes: {
          type: "string",
          description: "Optional free-form notes.",
        },
        source: {
          type: "object",
          description: "Optional provenance metadata (e.g. { backend: 'mapfrontiers', externalId }).",
        },
        position: {
          type: "object",
          description: "Waypoint 3D coordinate { x, y, z } (floored to block coords).",
        },
        fromPlayerPosition: {
          type: "boolean",
          description: "When true on waypoint create, captures the player's current floored position and dimension.",
        },
        fromCrosshair: {
          type: "boolean",
          description: "When true on waypoint create, captures the block currently under the crosshair.",
        },
        sourceWorldId: {
          type: "string",
          description:
            "Optional sibling worldId from unmergedMatchingArchives when adopting a prior archive via confirm_fingerprint.",
        },
        confirmFingerprintChange: {
          type: "boolean",
          description: 'Must be true when action is "confirm_fingerprint".',
        },
        confirmReset: {
          type: "boolean",
          description: 'Must be true when action is "reset_archive".',
        },
      },
    },
  },
  {
    name: "playlog_edit",
    description:
      "Record concise confirmed session draft notes (action='note'), finalize a pending ended session summary (action='save_summary'), or mark a session skipped when the user says 'do not record' (action='skip') in Advisor's world-isolated playlog.json archive (never modifies Minecraft world saves) inside DataEnvelope (worldId, sessionId, dataRevision). For action='skip', omitting targetSessionId while online ALWAYS targets the current active session so prior pending summaries are preserved; pass targetSessionId explicitly to skip a historical pending session. After normal exit when Bridge is offline, pass the verified worldId + targetSessionId to save_summary or skip immediately (offlineMode: true); offline action='note' fails with BRIDGE_OFFLINE. Rejects tokens, connection configs, raw inventory snapshots, and raw chat transcripts across note and questProgress fields. Deduplicates strictly by (worldId, sessionId). Fails with CONFLICT, CORRUPT_DATA, NOT_FOUND, INVALID_ARGUMENT, NOT_SINGLEPLAYER, SESSION_EXPIRED, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        sessionId: {
          type: "string",
          description: "Active sessionId from pack_get_profile (omit when finalizing offline after exit).",
        },
        worldId: {
          type: "string",
          description: "Optional verified worldId to scope offline save_summary/skip after exit or guard against cross-world writes.",
        },
        action: {
          type: "string",
          enum: ["note", "save_summary", "skip"],
          description: '"note" (record confirmed draft facts during active play), "save_summary" (finalize an ended pending session), or "skip" (do not record).',
        },
        targetSessionId: {
          type: "string",
          description: "Target ended session ID for save_summary/skip; optional when exactly one pending session exists.",
        },
        mode: {
          type: "string",
          enum: ["append", "replace"],
          description: 'Note update mode for action="note" (default "append").',
        },
        expectedRevision: {
          type: "number",
          description: "Optional optimistic concurrency revision from playlog_list.",
        },
        summary: {
          type: "string",
          description: "Concise session summary (no raw transcripts, tokens, or inventory dumps).",
        },
        completedItems: {
          type: "array",
          items: { type: "string" },
          description: "Confirmed completed items/milestones.",
        },
        issuesResolved: {
          type: "array",
          items: {
            type: "object",
            required: ["cause", "resolution"],
            properties: {
              topic: { type: "string" },
              cause: { type: "string" },
              resolution: { type: "string" },
            },
          },
          description: "Resolved issues with verified cause and resolution.",
        },
        openIssues: {
          type: "array",
          items: { type: "string" },
          description: "Remaining open issues.",
        },
        nextSteps: {
          type: "array",
          items: { type: "string" },
          description: "Planned next steps for the next play session.",
        },
        questProgress: {
          type: "object",
          description: "Optional quest progress diff object (keeps Java long IDs as strings).",
        },
        overwriteExisting: {
          type: "boolean",
          description: "Optional boolean (default false). Repeating save_summary without this returns duplicate=true.",
        },
        reason: {
          type: "string",
          description: 'Optional skip reason when action="skip" (default "user_do_not_record").',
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
        seeThrough: {
          type: "boolean",
          description:
            "Optional boolean to render the wireframe outline through walls (default true).",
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
    name: "ui_map_overlay",
    description:
      "Display or clear MineAgent region/waypoint overlays in JourneyMap (UI-only, clears only modId=mineagent layers), or perform read-only import of MapFrontiers frontiers inside DataEnvelope (worldId, sessionId, dataRevision). Never modifies Minecraft world or map save files. If JourneyMap overlay (ui.map_overlay) is unavailable, fails with CAPABILITY_UNAVAILABLE and suggests ui_highlight fallback. Fails with CAPABILITY_UNAVAILABLE, NOT_FOUND, INVALID_ARGUMENT, NOT_SINGLEPLAYER, SESSION_EXPIRED, BRIDGE_OFFLINE, or TIMEOUT.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["show", "clear", "import_frontiers"],
          description:
            'Map action: "show" (sync regions/waypoints to JourneyMap), "clear" (remove mineagent overlays), or "import_frontiers" (read-only MapFrontiers list).',
        },
        regionIds: {
          type: "array",
          items: { type: "string" },
          description: 'Optional list of region IDs to display when action is "show" (defaults to all regions).',
        },
        waypointIds: {
          type: "array",
          items: { type: "string" },
          description: 'Optional list of waypoint IDs to display when action is "show" (defaults to all waypoints).',
        },
        activeFloorY: {
          type: "number",
          description: 'Optional Y coordinate filter for stacked floors when action is "show".',
        },
        includeWaypoints: {
          type: "boolean",
          description: 'Whether to include waypoints when action is "show" (default true).',
        },
        dimension: {
          type: "string",
          description: 'Optional dimension ID filter when action is "import_frontiers".',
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

const COMMAND_TOOL_DEFINITIONS = [
  {
    name: "world_run_command",
    description:
      "Execute a Minecraft command strictly inside a private singleplayer world (worldId, sessionId, dataRevision) using a two-tier safety policy: Tier 1 safe read-only/reload commands (/reload, /seed, /list, /time query, /gamerule <rule>, /difficulty, /locate, /tps, /neoforge tps) execute immediately; Tier 2 world-modifying or item-granting commands (e.g. /give, /setblock) require two-step explicit confirmation using a single-use, command-bound confirmationToken; administrative/LAN commands (publish, stop, op, deop, ban, ban-ip, pardon, pardon-ip, whitelist, kick, save-off, including via execute ... run) are unconditionally blocked. Fails with NOT_SINGLEPLAYER, CAPABILITY_UNAVAILABLE, CONFLICT, SESSION_EXPIRED, INVALID_ARGUMENT, BRIDGE_OFFLINE, or TIMEOUT.",
    annotations: {
      readOnlyHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["command"],
      properties: {
        command: {
          type: "string",
          description:
            "Minecraft command to execute (with at most one optional leading '/'; rejects ';', newlines, control characters, and unconditionally blocked commands).",
        },
        sessionId: {
          type: "string",
          description:
            "Optional active sessionId from pack_get_profile; fails with SESSION_EXPIRED if the world changed or restarted.",
        },
        confirmed: {
          type: "boolean",
          description:
            "Must be true together with confirmationToken when confirming a Tier 2 command after user approval.",
        },
        confirmationToken: {
          type: "string",
          description:
            "Single-use, command-bound confirmation token returned by the initial Tier 2 world_run_command call.",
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

function requiredNonNegativeInt(args: Record<string, unknown>, key: string): number {
  const val = args[key];
  if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a non-negative integer.`);
  }
  return val;
}

function optionalFiniteNumber(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a finite number.`);
  }
  return val;
}

function optionalPlainObject(
  args: Record<string, unknown>,
  key: string
): Record<string, unknown> | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (!isPlainObject(val)) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a plain object.`);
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
  enableCommandTools?: boolean;
}

const PATTERN_OUTPUTTER_TOOL = {
  name: "pattern_outputter",
  description: "Find an ME Pattern Outputter, preview a production chain from live recipes, confirm the exact preview after the player approves it, check progress, or stop a batch. Use the dimension, coordinates and instanceId shown in the preview when confirming. Reuse the previewId to check a repeated confirmation.",
  annotations: { readOnlyHint: false },
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: { enum: ["list", "status", "preview", "confirm", "stop"], type: "string" },
      sessionId: { type: "string" },
      dataRevision: { type: "integer" },
      dimension: { type: "string" },
      x: { type: "integer" },
      y: { type: "integer" },
      z: { type: "integer" },
      radiusXZ: { type: "integer" },
      instanceId: { type: "string" },
      previewId: { type: "string" },
      batchId: { type: "string" },
      networkId: { type: "string" },
      targetItemId: { type: "string" },
      targetComponentsKey: { type: "string" },
      quantity: { type: "integer", minimum: 1 },
      preferredRecipes: { type: "object", additionalProperties: { type: "string" } },
      selectedRecipeIds: { type: "array", items: { type: "string" } },
      includePreviouslyEmitted: { type: "boolean" },
    },
  },
};

const PRIVATE_QUEST_MANAGE_TOOL = {
  name: "quest_private_manage",
  description:
    "Create, inspect, update, remove, or assist-complete Checkmark tasks inside the current singleplayer save's MineAgent private chapter in FTB Quests. Never modifies pack quests or global config/ftbquests/quests/ files; progress stays solely in FTB Quests TeamData. For action=\"complete_checkmark\", only private Checkmark tasks with sufficient live evidence (non-empty evidenceSummary and empty unverifiedChecks) and explicit player confirmation (two-step single-use confirmationToken bound to the task definition, criteria, and evidence; any change invalidates the token) are completed, followed by mandatory FTB readback. Fails with CAPABILITY_UNAVAILABLE when FTB Quests is absent (provide planning suggestions in chat instead).",
  annotations: { readOnlyHint: false },
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: { enum: ["get", "upsert", "remove", "complete_checkmark"], type: "string" },
      sessionId: { type: "string" },
      locale: { type: "string" },
      chapterTitle: { type: "string" },
      quests: {
        type: "array",
        items: {
          type: "object",
          required: ["title", "tasks"],
          properties: {
            id: { type: "string" },
            key: { type: "string" },
            title: { type: "string" },
            subtitle: { type: "string" },
            description: { type: "array", items: { type: "string" } },
            iconItemId: { type: "string" },
            x: { type: "number" },
            y: { type: "number" },
            dependencyMode: { enum: ["all", "any"], type: "string" },
            dependencies: { type: "array", items: { type: "string" } },
            tasks: {
              type: "array",
              items: {
                type: "object",
                required: ["type"],
                properties: {
                  id: { type: "string" },
                  type: { enum: ["item", "checkmark"], type: "string" },
                  title: { type: "string" },
                  itemId: { type: "string" },
                  count: { type: "integer", minimum: 1 },
                  consumeItems: { type: "boolean" },
                },
              },
            },
          },
        },
      },
      questId: { type: "string" },
      questKey: { type: "string" },
      taskId: { type: "string" },
      evidenceSummary: { type: "array", items: { type: "string" } },
      unverifiedChecks: { type: "array", items: { type: "string" } },
      playerConfirmed: { type: "boolean" },
      confirmationToken: { type: "string" },
    },
  },
};

export async function notifyPendingPlayLogSummary(
  server: Server,
  session: PlayLogSessionRecord
): Promise<boolean> {
  try {
    await server.sendLoggingMessage({
      level: "info",
      logger: "mineagent-playlog",
      data: {
        event: "playlog_pending_summary",
        worldId: session.worldId,
        sessionId: session.sessionId,
        exitKind: session.exitKind ?? "normal_exit",
        endTimeUncertain: session.endTimeUncertain,
        startedAt: session.startedAt,
        endedAt: session.endedAt,
        activePlaySeconds: session.activePlaySeconds,
        pausedSeconds: session.pausedSeconds,
        timingPolicy: session.timingPolicy,
        message:
          `Singleplayer session ended. Inspect with playlog_list(worldId="${session.worldId}", status="pending_summary") and summarize confirmed progress, resolved issues, quest changes, and next steps with playlog_edit(action="save_summary", worldId="${session.worldId}", targetSessionId="${session.sessionId}").`,
      },
    });
    return true;
  } catch {
    return false;
  }
}

export function createMcpServer(service: AdvisorService, options?: CreateMcpServerOptions): Server {
  const enableClientUiTools = options?.enableClientUiTools ?? false;
  const enableCommandTools = options?.enableCommandTools ?? false;
  const server = new Server(
    { name: "mineagent-advisor", version: "0.2.0" },
    { capabilities: { tools: {}, logging: {} } }
  );

  const baseTools = [...TOOL_DEFINITIONS, ...LOCAL_ARCHIVE_TOOL_DEFINITIONS];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...baseTools,
      ...(enableClientUiTools ? UI_TOOL_DEFINITIONS : []),
      ...(enableCommandTools ? COMMAND_TOOL_DEFINITIONS : []),
      ...(service.isToolAllowed("pattern_outputter") ? [PATTERN_OUTPUTTER_TOOL] : []),
      ...(service.isToolAllowed("quest_private_manage") ? [PRIVATE_QUEST_MANAGE_TOOL] : []),
    ],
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
              query: optionalNonEmptyString(args, "query"),
              radiusXZ: optionalInt(args, "radiusXZ"),
              radiusY: optionalInt(args, "radiusY"),
              regionIds: optionalStringArray(args, "regionIds"),
              networkIds: optionalStringArray(args, "networkIds"),
              includeNetworks: optionalBoolean(args, "includeNetworks"),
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
              regionIds: optionalStringArray(args, "regionIds"),
              networkIds: optionalStringArray(args, "networkIds"),
              includeNetworks: optionalBoolean(args, "includeNetworks"),
              includePlayer: optionalBoolean(args, "includePlayer"),
              respectNetworkPatterns: optionalBoolean(args, "respectNetworkPatterns"),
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
              privateOnly: optionalBoolean(args, "privateOnly"),
            })
          );
        case "quest_private_manage": {
          const action = requiredNonEmptyString(args, "action");
          if (
            action !== "get" &&
            action !== "upsert" &&
            action !== "remove" &&
            action !== "complete_checkmark"
          ) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              '"action" must be "get", "upsert", "remove", or "complete_checkmark".'
            );
          }
          return asJsonResult(
            await service.questPrivateManage({
              action,
              sessionId: optionalString(args, "sessionId"),
              locale: optionalNonEmptyString(args, "locale"),
              chapterTitle: optionalNonEmptyString(args, "chapterTitle"),
              quests: Array.isArray(args.quests)
                ? (args.quests as Array<Record<string, unknown>> as never)
                : undefined,
              questId: optionalNonEmptyString(args, "questId"),
              questKey: optionalNonEmptyString(args, "questKey"),
              taskId: optionalNonEmptyString(args, "taskId"),
              evidenceSummary: optionalStringArray(args, "evidenceSummary"),
              unverifiedChecks: optionalStringArray(args, "unverifiedChecks"),
              playerConfirmed: optionalBoolean(args, "playerConfirmed"),
              confirmationToken: optionalNonEmptyString(args, "confirmationToken"),
            })
          );
        }
        case "region_list": {
          const kind = optionalNonEmptyString(args, "kind");
          if (kind !== undefined && kind !== "all" && kind !== "regions" && kind !== "waypoints") {
            throw new AdvisorError("INVALID_ARGUMENT", '"kind" must be "all", "regions", or "waypoints".');
          }
          return asJsonResult(
            await service.regionList({
              sessionId: optionalString(args, "sessionId"),
              kind,
              name: optionalNonEmptyString(args, "name"),
              type: optionalNonEmptyString(args, "type"),
              dimension: optionalNonEmptyString(args, "dimension"),
            })
          );
        }
        case "storage_network_list": {
          const actionRaw = optionalNonEmptyString(args, "action");
          if (
            actionRaw !== undefined &&
            actionRaw !== "list" &&
            actionRaw !== "bind_alias" &&
            actionRaw !== "delete_alias"
          ) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              '"action" must be "list", "bind_alias", or "delete_alias".'
            );
          }
          return asJsonResult(
            await service.storageNetworkList({
              sessionId: optionalString(args, "sessionId"),
              action: actionRaw,
              regionIds: optionalStringArray(args, "regionIds"),
              x: optionalInt(args, "x"),
              y: optionalInt(args, "y"),
              z: optionalInt(args, "z"),
              dimension: optionalNonEmptyString(args, "dimension"),
              radiusXZ: optionalPositiveInt(args, "radiusXZ"),
              networkId: optionalNonEmptyString(args, "networkId"),
              name: optionalNonEmptyString(args, "name"),
              expectedRevision: optionalNonNegativeInt(args, "expectedRevision"),
            })
          );
        }
        case "storage_network_patterns": {
          const actionRaw = optionalNonEmptyString(args, "action");
          if (actionRaw !== undefined && actionRaw !== "list" && actionRaw !== "analyze_gaps") {
            throw new AdvisorError("INVALID_ARGUMENT", '"action" must be "list" or "analyze_gaps".');
          }
          const kindRaw = optionalNonEmptyString(args, "patternKind");
          if (
            kindRaw !== undefined &&
            kindRaw !== "crafting" &&
            kindRaw !== "processing" &&
            kindRaw !== "smithing" &&
            kindRaw !== "stonecutting" &&
            kindRaw !== "other"
          ) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              '"patternKind" must be crafting, processing, smithing, stonecutting, or other.'
            );
          }
          return asJsonResult(
            await service.storageNetworkPatterns({
              sessionId: optionalString(args, "sessionId"),
              dataRevision: optionalNonNegativeInt(args, "dataRevision"),
              action: actionRaw,
              networkId: optionalNonEmptyString(args, "networkId"),
              networkIds: optionalStringArray(args, "networkIds"),
              outputItemId: optionalNonEmptyString(args, "outputItemId"),
              inputItemId: optionalNonEmptyString(args, "inputItemId"),
              patternKind: kindRaw,
              page: optionalNonNegativeInt(args, "page"),
              limit: optionalPositiveInt(args, "limit"),
              targetItemId: optionalNonEmptyString(args, "targetItemId"),
              targetComponentsKey: optionalNonEmptyString(args, "targetComponentsKey"),
              quantity:
                args.quantity !== undefined ? requiredNonNegativeNumber(args, "quantity") : undefined,
              verifyExistingChain: optionalBoolean(args, "verifyExistingChain"),
              preferredRecipes: optionalPreferredRecipes(args, "preferredRecipes"),
              stopAtItems: optionalStringArray(args, "stopAtItems"),
            })
          );
        }
        case "storage_network_jobs":
          return asJsonResult(
            await service.storageNetworkJobs({
              sessionId: optionalString(args, "sessionId"),
              networkId: optionalNonEmptyString(args, "networkId"),
              networkIds: optionalStringArray(args, "networkIds"),
              radiusXZ: optionalPositiveInt(args, "radiusXZ"),
              x: optionalInt(args, "x"),
              y: optionalInt(args, "y"),
              z: optionalInt(args, "z"),
              dimension: optionalNonEmptyString(args, "dimension"),
            })
          );
        case "region_inspect": {
          const regionIds = optionalStringArray(args, "regionIds");
          if (!regionIds || regionIds.length === 0) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              '"regionIds" must be a non-empty array of region ID strings.'
            );
          }
          const rawFilter = optionalPlainObject(args, "deviceFilter");
          let deviceFilter: RegionDeviceFilter | undefined;
          if (rawFilter) {
            const category = optionalNonEmptyString(rawFilter, "category");
            if (
              category !== undefined &&
              category !== "storage" &&
              category !== "machine" &&
              category !== "proxy_controller"
            ) {
              throw new AdvisorError(
                "INVALID_ARGUMENT",
                '"deviceFilter.category" must be "storage", "machine", or "proxy_controller".'
              );
            }
            deviceFilter = {
              blockId: optionalNonEmptyString(rawFilter, "blockId"),
              kind: optionalNonEmptyString(rawFilter, "kind"),
              category,
            };
          }
          return asJsonResult(
            await service.regionInspect({
              sessionId: optionalString(args, "sessionId"),
              regionIds,
              ...(deviceFilter ? { deviceFilter } : {}),
              page: optionalNonNegativeInt(args, "page"),
              limit: optionalPositiveInt(args, "limit"),
              cursor: optionalNonEmptyString(args, "cursor"),
            })
          );
        }
        case "region_edit": {
          const target = requiredNonEmptyString(args, "target");
          if (target !== "region" && target !== "waypoint" && target !== "archive") {
            throw new AdvisorError("INVALID_ARGUMENT", '"target" must be "region", "waypoint", or "archive".');
          }
          const action = requiredNonEmptyString(args, "action");
          if (
            action !== "create" &&
            action !== "update" &&
            action !== "delete" &&
            action !== "confirm_fingerprint" &&
            action !== "reset_archive"
          ) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              '"action" must be "create", "update", "delete", "confirm_fingerprint", or "reset_archive".'
            );
          }
          const shape = optionalNonEmptyString(args, "shape");
          if (shape !== undefined && shape !== "cuboid" && shape !== "polygon") {
            throw new AdvisorError("INVALID_ARGUMENT", '"shape" must be "cuboid" or "polygon".');
          }
          const rawVertices = args.vertices;
          if (rawVertices !== undefined && !Array.isArray(rawVertices)) {
            throw new AdvisorError("INVALID_ARGUMENT", '"vertices" must be an array of { x, z } objects.');
          }
          const cornerA = optionalPlainObject(args, "cornerA");
          const cornerB = optionalPlainObject(args, "cornerB");
          const position = optionalPlainObject(args, "position");
          const source = optionalPlainObject(args, "source");

          return asJsonResult(
            await service.regionEdit({
              sessionId: optionalString(args, "sessionId"),
              expectedRevision: requiredNonNegativeInt(args, "expectedRevision"),
              target,
              action,
              id: optionalNonEmptyString(args, "id"),
              name: optionalNonEmptyString(args, "name"),
              type: optionalNonEmptyString(args, "type"),
              dimension: optionalNonEmptyString(args, "dimension"),
              shape,
              cornerA: cornerA as RegionEditInput["cornerA"],
              cornerB: cornerB as RegionEditInput["cornerB"],
              vertices: rawVertices as RegionEditInput["vertices"],
              minY: optionalFiniteNumber(args, "minY"),
              maxY: optionalFiniteNumber(args, "maxY"),
              color: optionalNonEmptyString(args, "color"),
              notes: optionalString(args, "notes"),
              source: source as RegionEditInput["source"],
              position: position as RegionEditInput["position"],
              fromPlayerPosition: optionalBoolean(args, "fromPlayerPosition"),
              fromCrosshair: optionalBoolean(args, "fromCrosshair"),
              sourceWorldId: optionalNonEmptyString(args, "sourceWorldId"),
              confirmFingerprintChange: optionalBoolean(args, "confirmFingerprintChange"),
              confirmReset: optionalBoolean(args, "confirmReset"),
            })
          );
        }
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
              seeThrough: optionalBoolean(args, "seeThrough"),
              sessionId: optionalString(args, "sessionId"),
            })
          );
        }
        case "pattern_outputter": {
          const action = requiredNonEmptyString(args, "action");
          if (action !== "list" && action !== "status" && action !== "preview" && action !== "confirm" && action !== "stop") {
            throw new AdvisorError("INVALID_ARGUMENT", "Unknown pattern outputter action.");
          }
          return asJsonResult(await service.patternOutputter({
            action,
            sessionId: optionalString(args, "sessionId"),
            dataRevision: optionalNonNegativeInt(args, "dataRevision"),
            dimension: optionalNonEmptyString(args, "dimension"),
            x: optionalInt(args, "x"),
            y: optionalInt(args, "y"),
            z: optionalInt(args, "z"),
            radiusXZ: optionalPositiveInt(args, "radiusXZ"),
            instanceId: optionalNonEmptyString(args, "instanceId"),
            previewId: optionalNonEmptyString(args, "previewId"),
            batchId: optionalNonEmptyString(args, "batchId"),
            networkId: optionalNonEmptyString(args, "networkId"),
            targetItemId: optionalNonEmptyString(args, "targetItemId"),
            targetComponentsKey: optionalNonEmptyString(args, "targetComponentsKey"),
            quantity: optionalPositiveInt(args, "quantity"),
            preferredRecipes: optionalPreferredRecipes(args, "preferredRecipes"),
            selectedRecipeIds: optionalStringArray(args, "selectedRecipeIds"),
            includePreviouslyEmitted: optionalBoolean(args, "includePreviouslyEmitted"),
          }));
        }
        case "world_run_command": {
          return asJsonResult(
            await service.worldRunCommand({
              command: requiredNonEmptyString(args, "command"),
              sessionId: optionalString(args, "sessionId"),
              confirmed: optionalBoolean(args, "confirmed"),
              confirmationToken: optionalNonEmptyString(args, "confirmationToken"),
            })
          );
        }
        case "playlog_list": {
          const status = optionalNonEmptyString(args, "status");
          if (
            status !== undefined &&
            status !== "all" &&
            status !== "active" &&
            status !== "pending_summary" &&
            status !== "saved" &&
            status !== "skipped"
          ) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              '"status" must be "all", "active", "pending_summary", "saved", or "skipped".'
            );
          }
          const order = optionalNonEmptyString(args, "order");
          if (order !== undefined && order !== "newest_first" && order !== "oldest_first") {
            throw new AdvisorError("INVALID_ARGUMENT", '"order" must be "newest_first" or "oldest_first".');
          }
          return asJsonResult(
            await service.playLogList({
              sessionId: optionalString(args, "sessionId"),
              worldId: optionalNonEmptyString(args, "worldId"),
              status,
              query: optionalString(args, "query"),
              limit: optionalPositiveInt(args, "limit"),
              order,
            })
          );
        }
        case "playlog_edit": {
          const action = requiredNonEmptyString(args, "action");
          if (action !== "note" && action !== "save_summary" && action !== "skip") {
            throw new AdvisorError("INVALID_ARGUMENT", '"action" must be "note", "save_summary", or "skip".');
          }
          const mode = optionalNonEmptyString(args, "mode");
          if (mode !== undefined && mode !== "append" && mode !== "replace") {
            throw new AdvisorError("INVALID_ARGUMENT", '"mode" must be "append" or "replace".');
          }
          const rawIssues = args.issuesResolved;
          let issuesResolved: PlayLogResolvedIssue[] | undefined;
          if (rawIssues !== undefined) {
            if (!Array.isArray(rawIssues)) {
              throw new AdvisorError("INVALID_ARGUMENT", '"issuesResolved" must be an array of objects.');
            }
            issuesResolved = rawIssues.map((item, idx) => {
              if (!isPlainObject(item)) {
                throw new AdvisorError("INVALID_ARGUMENT", `"issuesResolved[${idx}]" must be a plain object.`);
              }
              return {
                ...(optionalString(item, "topic") !== undefined ? { topic: optionalString(item, "topic") } : {}),
                cause: requiredNonEmptyString(item, "cause"),
                resolution: requiredNonEmptyString(item, "resolution"),
              };
            });
          }
          const questProgress = optionalPlainObject(args, "questProgress");
          return asJsonResult(
            await service.playLogEdit({
              sessionId: optionalString(args, "sessionId"),
              worldId: optionalNonEmptyString(args, "worldId"),
              action,
              targetSessionId: optionalNonEmptyString(args, "targetSessionId"),
              mode,
              expectedRevision: optionalNonNegativeInt(args, "expectedRevision"),
              summary: optionalString(args, "summary"),
              completedItems: optionalStringArray(args, "completedItems"),
              issuesResolved,
              openIssues: optionalStringArray(args, "openIssues"),
              nextSteps: optionalStringArray(args, "nextSteps"),
              questProgress: questProgress as unknown as Parameters<AdvisorService["playLogEdit"]>[0]["questProgress"],
              overwriteExisting: optionalBoolean(args, "overwriteExisting"),
              reason: optionalString(args, "reason"),
            })
          );
        }
        case "ui_map_overlay": {
          const action = requiredNonEmptyString(args, "action");
          if (action !== "show" && action !== "clear" && action !== "import_frontiers") {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              '"action" must be "show", "clear", or "import_frontiers".'
            );
          }
          return asJsonResult(
            await service.uiMapOverlay({
              action,
              regionIds: optionalStringArray(args, "regionIds"),
              waypointIds: optionalStringArray(args, "waypointIds"),
              activeFloorY: optionalInt(args, "activeFloorY"),
              includeWaypoints: optionalBoolean(args, "includeWaypoints"),
              dimension: optionalNonEmptyString(args, "dimension"),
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

  const rawEnableCmd = process.env.MINEAGENT_ENABLE_COMMAND_TOOLS?.trim().toLowerCase();
  const enableCommandTools =
    rawEnableCmd === "1" || rawEnableCmd === "true"
      ? true
      : rawEnableCmd === "0" || rawEnableCmd === "false"
        ? false
        : mode === "bridge";

  const rawEnablePrivateQuests = process.env.MINEAGENT_ENABLE_PRIVATE_QUEST_TOOLS?.trim().toLowerCase();
  const enablePrivateQuestTools =
    rawEnablePrivateQuests === "1" || rawEnablePrivateQuests === "true"
      ? true
      : rawEnablePrivateQuests === "0" || rawEnablePrivateQuests === "false"
        ? false
        : mode === "bridge";

  const service = new AdvisorService(source, undefined, {
    enableClientUiTools,
    enableCommandTools,
    enablePatternOutputterTools: mode === "bridge",
    enablePrivateQuestTools,
  });
  const server = createMcpServer(service, {
    enableClientUiTools,
    enableCommandTools,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  if (mode === "bridge") {
    const notifiedSessions = new Set<string>();
    const pollTimer = setInterval(() => {
      const last = service.getLastKnownWorld();
      if (!last) return;
      void service
        .pollSessionEventsForWorld(last.world, last.sessionsDir)
        .then(async (newlyPending) => {
          for (const pending of newlyPending) {
            const key = `${pending.worldId}:${pending.sessionId}`;
            if (notifiedSessions.has(key)) continue;
            notifiedSessions.add(key);
            await notifyPendingPlayLogSummary(server, pending);
          }
        })
        .catch(() => {
          // Best-effort watcher; next pack_get_profile will reconcile pending summaries.
        });
    }, 5000);
    pollTimer.unref();
  }
}
