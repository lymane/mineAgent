import { existsSync, openSync, readFileSync, readSync, readdirSync, statSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { rankBomRecipes } from "./bom.js";
import type {
  BlockInspectInput,
  BlockInspectResult,
  Capability,
  DataEnvelope,
  DataSourceKind,
  DeviceSummaryEntry,
  DimensionBounds,
  EquipmentSlotName,
  GameDataSource,
  HighlightInput,
  HighlightResult,
  InventoryReadOptions,
  InventorySnapshot,
  ItemStack,
  JeiBookmarkInput,
  JeiBookmarkResult,
  KnownInventoryScope,
  MapImportFrontiersInput,
  MapImportFrontiersResult,
  MapOverlayDataSourceInput,
  MapOverlayResult,
  ModInfo,
  NearbyContainerSource,
  NearbyInventoryDetails,
  NetworkInventoryBridgeInput,
  NetworkInventoryBridgeResult,
  NetworkInventoryDetails,
  NetworkJobsBridgeInput,
  NetworkJobsBridgeResult,
  NetworkPatternsBridgeInput,
  NetworkPatternsBridgeResult,
  OmittedScopeReason,
  PackProfile,
  PlayerContext,
  PlayerEquipmentSnapshot,
  PatternOutputterBridgeInput,
  PatternOutputterResult,
  PrivateQuestBridgeInput,
  PrivateQuestBridgeResult,
  QuestNode,
  QuestProgress,
  QuestTaskInfo,
  RecipeIngredient,
  RecipeQueryInput,
  RecipeQueryResult,
  RecipeRecord,
  RegionDeviceEntry,
  RegionInspectRegionMeta,
  RegionInventoryDetails,
  RegionScanResult,
  RunCommandBridgeInput,
  RunCommandResult,
  ScanRegionInput,
  StorageNetworkBridgeInput,
  StorageNetworkBridgeResult,
  UnverifiedSourceDetail,
  WorldIdentity,
} from "./contracts.js";
import { AdvisorError } from "./errors.js";
import {
  mergeItemStacks,
  networkInventoryIncompleteReasons,
  normalizeInventoryScope,
  readAllNetworkInventoryPages,
} from "./inventory-scope.js";
import { computeWorkspaceId } from "./workspace.js";

/** Strict read-only allow-list of upstream AIM/bridge MCP tool names. */
export const AIM_READ_ONLY_TOOLS = new Set<string>([
  "mc_status",
  "mc_inventory",
  "mc_recipe",
  "mc_quests",
  "mc_knowledge",
  "mc_inspect_block",
  "mc_equipment",
  "mc_scan_nearby",
  "mc_scan_region",
  "mc_map_import_frontiers",
  "mc_network_list",
  "mc_network_inventory",
  "mc_network_patterns",
  "mc_network_jobs",
]);

const EQUIPMENT_SLOTS: readonly EquipmentSlotName[] = [
  "mainhand",
  "offhand",
  "head",
  "chest",
  "legs",
  "feet",
];

function buildUnavailableEquipment(
  selectedHotbarSlot: number | null,
  reason: string
): PlayerEquipmentSnapshot {
  return {
    available: false,
    selectedHotbarSlot,
    reason,
    slots: EQUIPMENT_SLOTS.map((slot) => ({
      slot,
      status: "unreadable" as const,
      item: null,
      ...(slot === "mainhand" && selectedHotbarSlot !== null
        ? { hotbarSlot: selectedHotbarSlot, referencesHotbarSlot: true }
        : {}),
      reason,
    })),
  };
}

/** Optional local client UI tool names (never modify world/save state). */
export const AIM_CLIENT_UI_TOOLS = new Set<string>([
  "mc_jei_bookmark",
  "mc_highlight",
  "mc_map_overlay",
]);

/** Optional singleplayer-only command execution tool names. */
export const AIM_COMMAND_TOOLS = new Set<string>(["mc_run_command"]);

/** Optional singleplayer-only ME Pattern Outputter tool names. */
export const AIM_PATTERN_OUTPUTTER_TOOLS = new Set<string>(["mc_pattern_outputter"]);

/** Optional singleplayer-only private FTB Quests management tool names. */
export const AIM_PRIVATE_QUEST_TOOLS = new Set<string>(["mc_private_quests"]);

export type BridgeMode = "auto" | "bridge" | "aim";

export interface AimMcpOptions {
  /** Endpoint identity mode to prevent misconnecting Bridge vs legacy AIM. Defaults to "auto". */
  bridgeMode?: BridgeMode;
  /** Direct MCP endpoint URL, e.g. http://127.0.0.1:38121/mcp */
  url?: string;
  /** Bearer token from agentinminecraft.json */
  token?: string;
  /** Explicit path to config/agentinminecraft.json */
  configPath?: string;
  /** Explicit path to ~/.mcagent/active.json */
  activeJsonPath?: string;
  /** Explicit Minecraft instance root directory */
  instancePath?: string;
  /** Per-request timeout in ms (default 10000) */
  timeoutMs?: number;
  /** Timeout for mc_run_command only (default 120000). */
  commandTimeoutMs?: number;
  /** Custom fetch implementation for testing */
  fetchFn?: typeof fetch;
}

interface ResolvedAimEndpoint {
  url: string;
  token?: string;
  instancePath: string;
  sessionsDir?: string;
}

interface AimStatusPayload {
  dist?: string;
  running?: boolean;
  version?: string;
  tick?: number;
  playerCount?: number;
  openToLan?: boolean;
  dataRevision?: number;
  world?: string;
  worldSessionId?: string;
  saveFolder?: string;
  players?: Array<{
    name?: string;
    uuid?: string;
    dim?: string;
    x?: number;
    y?: number;
    z?: number;
    health?: number;
    food?: number;
    gameMode?: string;
  }>;
  client?: {
    worldLoaded?: boolean;
    paused?: boolean;
    screen?: string;
    lookingAt?: {
      blockId: string;
      x: number;
      y: number;
      z: number;
      face?: string;
      dimension?: string;
    } | null;
  };
  session?: {
    startedAt?: string;
    timingPolicy?: string;
    wallDurationSeconds?: number;
    activePlaySeconds?: number;
    pausedSeconds?: number;
    paused?: boolean;
    sessionsDir?: string;
  };
  bridge?: {
    id?: string;
    name?: string;
    mod?: string;
    port?: number;
    dist?: string;
    allowCommands?: boolean;
    allowWrite?: boolean;
    allowJeiBookmarks?: boolean;
    map?: {
      journeymapInstalled?: boolean;
      journeymapReady?: boolean;
      mapfrontiersInstalled?: boolean;
      mapfrontiersReady?: boolean;
    };
    storage?: {
      ae2Installed?: boolean;
      ae2Ready?: boolean;
      rs2Installed?: boolean;
      rs2Ready?: boolean;
    };
  };
}

interface AimKnowledgePayload {
  minecraft?: string;
  bridgeVersion?: string;
  mods?: Array<{ id?: string; name?: string; version?: string }>;
  dimensions?: Array<{ id?: string; minY?: number; maxY?: number }>;
}

export interface LogTailInspection {
  openToLan: boolean;
  reloadCount: number;
}

export interface ParsedAimInventory {
  playerName: string;
  selectedSlot: number | null;
  slots: Map<number, ItemStack>;
  items: ItemStack[];
}

export interface ParsedSnbtQuestMeta {
  id: string;
  dependencies: string[];
  dependencyMode: "all" | "any";
}

function readTailUtf8(filePath: string, maxBytes = 256 * 1024): string | null {
  if (!existsSync(filePath)) return null;
  let fd: number | null = null;
  try {
    const stat = statSync(filePath);
    const size = stat.size;
    const length = Math.min(size, maxBytes);
    const start = Math.max(0, size - length);
    const buf = Buffer.allocUnsafe(length);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Inspects the segment of logs/latest.log after the most recent world load to detect
 * Open-to-LAN hosting and /reload invocations without modifying any game files.
 */
export function inspectLatestLogTail(logText: string): LogTailInspection {
  const lines = logText.split(/\r?\n/);
  let startIdx = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (
      line.includes("Starting integrated minecraft server") ||
      line.includes("[mcagent] world loaded:")
    ) {
      startIdx = i;
      break;
    }
  }

  let openToLan = false;
  let reloadCount = 0;

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (
      line.includes("Started serving on ") ||
      line.includes("Local game hosted on port ") ||
      line.includes("commands.publish.started")
    ) {
      openToLan = true;
    }
    if (
      line.includes("Reloading!") ||
      line.includes("commands.reload.success") ||
      (i > startIdx && line.includes("[Server thread/INFO]") && line.includes("Reloading ResourceManager"))
    ) {
      reloadCount += 1;
    }
  }

  return { openToLan, reloadCount };
}

/**
 * Minimal read-only NBT scanner to extract Data.WorldGenSettings.seed (or Data.RandomSeed)
 * from a gzipped Minecraft level.dat file for same-path world recreation detection.
 */
export function extractWorldSeedFromLevelDat(rawBuffer: Buffer): string | null {
  try {
    const buf =
      rawBuffer.length >= 2 && rawBuffer[0] === 0x1f && rawBuffer[1] === 0x8b
        ? gunzipSync(rawBuffer)
        : rawBuffer;

    let offset = 0;
    const readU8 = (): number => buf.readUInt8(offset++);
    const readU16 = (): number => {
      const v = buf.readUInt16BE(offset);
      offset += 2;
      return v;
    };
    const readI32 = (): number => {
      const v = buf.readInt32BE(offset);
      offset += 4;
      return v;
    };
    const readI64 = (): bigint => {
      const v = buf.readBigInt64BE(offset);
      offset += 8;
      return v;
    };
    const readStr = (): string => {
      const len = readU16();
      const s = buf.subarray(offset, offset + len).toString("utf8");
      offset += len;
      return s;
    };

    let foundSeed: string | null = null;

    const skipTag = (tagType: number, path: string[]): void => {
      if (offset >= buf.length) return;
      switch (tagType) {
        case 0:
          return;
        case 1:
          offset += 1;
          return;
        case 2:
          offset += 2;
          return;
        case 3:
          offset += 4;
          return;
        case 4: {
          const val = readI64();
          const joined = path.join(".");
          if (joined === "Data.WorldGenSettings.seed" || (joined === "Data.RandomSeed" && !foundSeed)) {
            foundSeed = val.toString();
          }
          return;
        }
        case 5:
          offset += 4;
          return;
        case 6:
          offset += 8;
          return;
        case 7: {
          const len = readI32();
          offset += len;
          return;
        }
        case 8: {
          const len = readU16();
          offset += len;
          return;
        }
        case 9: {
          const elemType = readU8();
          const len = readI32();
          for (let i = 0; i < len; i += 1) {
            skipTag(elemType, path);
          }
          return;
        }
        case 10: {
          while (offset < buf.length) {
            const childType = readU8();
            if (childType === 0) break;
            const name = readStr();
            skipTag(childType, [...path, name]);
          }
          return;
        }
        case 11: {
          const len = readI32();
          offset += len * 4;
          return;
        }
        case 12: {
          const len = readI32();
          offset += len * 8;
          return;
        }
        default:
          throw new Error(`Unsupported NBT tag ${tagType}`);
      }
    };

    const rootType = readU8();
    if (rootType !== 10) return null;
    readStr(); // root name
    skipTag(10, []);
    return foundSeed;
  } catch {
    return null;
  }
}

export function computeSaveFingerprint(savePath: string): string | undefined {
  if (!existsSync(savePath)) return undefined;
  const parts: string[] = [];

  const levelDat = join(savePath, "level.dat");
  if (existsSync(levelDat)) {
    try {
      const seed = extractWorldSeedFromLevelDat(readFileSync(levelDat));
      if (seed) {
        parts.push(`seed=${seed}`);
      }
    } catch {
      // ignore read errors while Minecraft is saving
    }
  }

  // datapacks/ is created once on world creation and never overwritten on restart.
  const anchorDir = existsSync(join(savePath, "datapacks")) ? join(savePath, "datapacks") : savePath;
  try {
    const birthSec = Math.floor(statSync(anchorDir).birthtimeMs / 1000);
    if (Number.isFinite(birthSec) && birthSec > 0) {
      parts.push(`birth=${birthSec}`);
    }
  } catch {
    // ignore stat errors
  }

  return parts.length > 0 ? parts.join(";") : undefined;
}

export function parseAimInventoryText(text: string): ParsedAimInventory {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let playerName = "";
  let selectedSlot: number | null = null;
  const slots = new Map<number, ItemStack>();
  const aggregated = new Map<string, ItemStack>();

  for (const line of lines) {
    const headerMatch = /^player=(\S+)\s+selected=(\d+)/.exec(line);
    if (headerMatch && headerMatch[1] && headerMatch[2]) {
      playerName = headerMatch[1];
      selectedSlot = Number.parseInt(headerMatch[2], 10);
      continue;
    }

    const slotMatch = /^slot(\d+):\s+(\S+)\s+x(\d+)(?:\s+\("(.*)"\))?$/.exec(line);
    if (slotMatch && slotMatch[1] && slotMatch[2] && slotMatch[3]) {
      const slotIdx = Number.parseInt(slotMatch[1], 10);
      const itemId = slotMatch[2];
      const count = Number.parseInt(slotMatch[3], 10);
      const displayName = slotMatch[4];
      const stack: ItemStack = {
        itemId,
        count,
        ...(displayName ? { displayName } : {}),
      };
      slots.set(slotIdx, stack);

      const existing = aggregated.get(itemId);
      if (existing) {
        existing.count += count;
      } else {
        aggregated.set(itemId, { ...stack });
      }
    }
  }

  return {
    playerName,
    selectedSlot,
    slots,
    items: [...aggregated.values()],
  };
}

export function parseAimRecipeText(text: string): { recipes: RecipeRecord[]; unparsedCount: number } {
  const lines = text.split(/\r?\n/);
  let inProducedBy = false;
  let targetItemId: string | undefined;
  const recipes: RecipeRecord[] = [];
  let unparsedCount = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("item:")) {
      targetItemId = trimmed.slice(5).trim() || undefined;
      continue;
    }
    if (trimmed.startsWith("== produced by")) {
      inProducedBy = true;
      continue;
    }
    if (trimmed.startsWith("==")) {
      inProducedBy = false;
      continue;
    }
    if (!inProducedBy) continue;
    if (trimmed === "(none)") continue;
    if (trimmed.startsWith("note:")) continue;

    // Example:
    // allthemods:universal_press  -> 1x kubejs:universal_press  <- 1x megacells:sky_steel_ingot + ...
    // extendedae:slicing/universal_press  -> 1x kubejs:universal_press
    const lineMatch = /^(\S+)(?:\s+\[([^\]]+)\])?\s+->\s+(\d+)x\s+(\S+)(?:\s+<-\s+(.+))?$/.exec(trimmed);
    if (!lineMatch || !lineMatch[1] || !lineMatch[3] || !lineMatch[4]) {
      unparsedCount += 1;
      continue;
    }

    const recipeId = lineMatch[1];
    const process = lineMatch[2] ?? inferProcessFromRecipeId(recipeId);
    const outAmount = Number.parseInt(lineMatch[3], 10);
    const [outItemId, outComponentsKey] = lineMatch[4].split("#", 2) as [string, string?];
    const outputs = [{ itemId: outItemId, amount: outAmount, ...(outComponentsKey ? { componentsKey: outComponentsKey } : {}) }];
    const rawInputs = lineMatch[5];

    const isModpackOverride =
      recipeId.startsWith("kubejs:") ||
      recipeId.startsWith("allthemods:") ||
      recipeId.startsWith("atm:");
    const source = isModpackOverride
      ? "runtime:RecipeManager (modpack/KubeJS)"
      : "runtime:RecipeManager";

    if (!rawInputs) {
      unparsedCount += 1;
      recipes.push({
        recipeId,
        process,
        inputs: [],
        outputs,
        source,
        sourceNotes: "Upstream AIM could not inspect inputs for this modded recipe type.",
        incomplete: true,
      });
      continue;
    }

    const mergedInputs = new Map<string, RecipeIngredient>();
    let hasTagAlternatives = false;
    let incomplete = false;

    for (const part of rawInputs.split(/\s+\+\s+/)) {
      const token = part.trim();
      if (!token || token === "(empty)") continue;
      const catalyst = token.startsWith("catalyst ");
      const inMatch = /^(\d+)x\s+(\S+)(?:\s+\(1 of (\d+)\))?$/.exec(catalyst ? token.slice(9) : token);
      if (!inMatch || !inMatch[1] || !inMatch[2]) {
        incomplete = true;
        continue;
      }
      const qty = Number.parseInt(inMatch[1], 10);
      const [itemId, componentsKey] = inMatch[2].split("#", 2) as [string, string?];
      const inputKey = (catalyst ? "catalyst " : "") + inMatch[2];
      const altCount = inMatch[3] ? Number.parseInt(inMatch[3], 10) : 1;
      if (altCount > 1) hasTagAlternatives = true;

      const existing = mergedInputs.get(inputKey);
      if (existing) {
        existing.amount += qty;
      } else {
        mergedInputs.set(inputKey, {
          itemId,
          candidates: [itemId],
          amount: qty,
          ...(componentsKey ? { componentsKey } : {}),
          ...(catalyst ? { catalyst } : {}),
        });
      }
    }

    if (incomplete) unparsedCount += 1;
    recipes.push({
      recipeId,
      process,
      inputs: [...mergedInputs.values()],
      outputs,
      source,
      ...(incomplete
        ? { incomplete, sourceNotes: "One or more recipe ingredients could not be parsed." }
        : hasTagAlternatives
          ? { sourceNotes: "Some ingredients have multiple tag candidates; AIM reports the primary representative item." }
          : {}),
    });
  }

  // Reuse the canonical BOM default ranking heuristic across AIM/Bridge parsing and BOM calculation.
  const sorted = rankBomRecipes(recipes, targetItemId);

  return { recipes: sorted, unparsedCount };
}

function inferProcessFromRecipeId(recipeId: string): string {
  const lower = recipeId.toLowerCase();
  if (lower.includes("/inscriber/") || lower.includes("inscriber")) return "ae2:inscriber";
  if (lower.includes("/slicing/") || lower.includes("crystal_assembler")) return "extendedae:machine";
  if (lower.includes("/pressing/") || (!lower.includes("compress") && lower.includes("press"))) {
    return "modded:pressing";
  }
  if (lower.includes("/smelting/") || lower.includes("smelt")) return "minecraft:smelting";
  if (lower.includes("/blasting/") || lower.includes("_blasting_")) return "minecraft:blasting";
  if (lower.includes("/crushing/")) return "modded:crushing";
  if (lower.includes("/sieve/") || (lower.startsWith("exdeorum:") && lower.includes("sieve"))) {
    return "exdeorum:sieve";
  }
  if (lower.startsWith("occultism:miner")) return "occultism:miner";
  return "minecraft:crafting";
}

function stripMcFormatting(text: string): string {
  return text.replace(/[&§][0-9a-fk-or]/gi, "").trim();
}

export function hexQuestIdToSignedLongString(hexId: string): string | null {
  const cleaned = hexId.trim();
  if (!/^[0-9a-fA-F]{1,16}$/.test(cleaned)) return null;
  try {
    return BigInt.asIntN(64, BigInt(`0x${cleaned}`)).toString();
  } catch {
    return null;
  }
}

/**
 * Lightweight SNBT extractor for FTB Quests chapter files to obtain dependency edges
 * and dependency_requirement ("all" | "any") while keeping 64-bit IDs as exact strings.
 */
export function parseFtbQuestSnbt(snbt: string): Map<string, ParsedSnbtQuestMeta> {
  const result = new Map<string, ParsedSnbtQuestMeta>();
  const questsIdx = snbt.indexOf("quests:");
  if (questsIdx < 0) return result;
  const listStart = snbt.indexOf("[", questsIdx);
  if (listStart < 0) return result;

  // Walk quest objects at depth 1 inside quests: [ { ... }, { ... } ]
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;

  for (let i = listStart + 1; i < snbt.length; i += 1) {
    const ch = snbt[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && objStart >= 0) {
        const block = snbt.slice(objStart, i + 1);
        parseSingleQuestBlock(block, result);
        objStart = -1;
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }

  return result;
}

function parseSingleQuestBlock(block: string, out: Map<string, ParsedSnbtQuestMeta>): void {
  // Top-level id inside quest object appears with single-tab or matching indentation, or outside nested blocks.
  // Strip nested [...] and {...} except dependencies:[...] to safely match top-level id and dependency_requirement.
  const depMatch = /dependencies:\s*\[([^\]]*)\]/s.exec(block);
  const dependencies: string[] = [];
  if (depMatch?.[1]) {
    for (const m of depMatch[1].matchAll(/"([0-9a-fA-F]{1,16})"/g)) {
      const hex = m[1];
      if (!hex) continue;
      const dec = hexQuestIdToSignedLongString(hex);
      if (dec) dependencies.push(dec);
    }
  }

  const reqMatch = /dependency_requirement:\s*"([^"]+)"/.exec(block);
  const reqVal = reqMatch?.[1] ?? "all_completed";
  const dependencyMode: "all" | "any" =
    reqVal === "one_completed" || reqVal === "one_started" ? "any" : "all";

  // Find top-level `id: "HEX"` at brace depth 1.
  let depth = 0;
  let inString = false;
  let escaped = false;
  let topLevelText = "";
  for (let i = 0; i < block.length; i += 1) {
    const ch = block[i];
    if (inString) {
      if (depth === 1) topLevelText += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      if (depth === 1) topLevelText += ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
    } else if (depth === 1) {
      topLevelText += ch;
    }
  }

  const idMatch = /\bid:\s*"([0-9a-fA-F]{1,16})"/.exec(topLevelText);
  if (!idMatch?.[1]) return;
  const decId = hexQuestIdToSignedLongString(idMatch[1]);
  if (!decId) return;

  out.set(decId, { id: decId, dependencies, dependencyMode });
}

export function parseBridgeQuestsJson(rawText: string): QuestProgress | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.nodes)) return null;

  const nodes: QuestNode[] = [];
  for (const entry of obj.nodes) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const n = entry as Record<string, unknown>;
    if (n.id === undefined || n.title === undefined) continue;
    const tasks: QuestTaskInfo[] | undefined = Array.isArray(n.tasks)
      ? n.tasks
          .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object" && !Array.isArray(t)))
          .map((t) => ({
            id: String(t.id),
            type: t.type === "item" || t.type === "checkmark" ? t.type : "other",
            ...(typeof t.rawType === "string" ? { rawType: t.rawType } : {}),
            ...(typeof t.title === "string" ? { title: t.title } : {}),
            progress: typeof t.progress === "number" ? t.progress : 0,
            maxProgress: typeof t.maxProgress === "number" ? t.maxProgress : 1,
            completed: Boolean(t.completed),
            ...(typeof t.itemId === "string" ? { itemId: t.itemId } : {}),
            ...(typeof t.count === "number" ? { count: t.count } : {}),
            ...(typeof t.consumeItems === "boolean" ? { consumeItems: t.consumeItems } : {}),
            ...(typeof t.missingItem === "boolean" ? { missingItem: t.missingItem } : {}),
          }))
      : undefined;

    nodes.push({
      id: String(n.id),
      title: String(n.title),
      ...(typeof n.subtitle === "string" ? { subtitle: n.subtitle } : {}),
      ...(Array.isArray(n.description)
        ? { description: n.description.filter((d): d is string => typeof d === "string") }
        : {}),
      chapter: typeof n.chapter === "string" ? n.chapter : "General",
      ...(typeof n.chapterId === "string" ? { chapterId: n.chapterId } : {}),
      ...(typeof n.isPrivate === "boolean" ? { isPrivate: n.isPrivate } : {}),
      ...(typeof n.key === "string" ? { key: n.key } : {}),
      ...(typeof n.definitionHash === "string" ? { definitionHash: n.definitionHash } : {}),
      completed: Boolean(n.completed),
      ...(typeof n.started === "boolean" ? { started: n.started } : {}),
      unlocked: Boolean(n.unlocked),
      dependencyMode: n.dependencyMode === "any" ? "any" : "all",
      dependencies: Array.isArray(n.dependencies) ? n.dependencies.map((d) => String(d)) : [],
      ...(Array.isArray(n.missingDependencies)
        ? { missingDependencies: n.missingDependencies.map((d) => String(d)) }
        : {}),
      ...(Array.isArray(n.warnings)
        ? { warnings: n.warnings.filter((w): w is string => typeof w === "string") }
        : {}),
      ...(typeof n.blockedByMissingRefs === "boolean"
        ? { blockedByMissingRefs: n.blockedByMissingRefs }
        : {}),
      ...(tasks ? { tasks } : {}),
    });
  }

  return {
    teamId: typeof obj.teamId === "string" ? obj.teamId : "unknown",
    teamName: typeof obj.teamName === "string" ? obj.teamName : "unknown",
    ...(obj.privateChapterId !== undefined
      ? { privateChapterId: typeof obj.privateChapterId === "string" ? obj.privateChapterId : null }
      : {}),
    ...(obj.privateChapterTitle !== undefined
      ? { privateChapterTitle: typeof obj.privateChapterTitle === "string" ? obj.privateChapterTitle : null }
      : {}),
    ...(obj.privateChapterError !== undefined
      ? { privateChapterError: typeof obj.privateChapterError === "string" ? obj.privateChapterError : null }
      : {}),
    nodes,
  };
}

export function parseAimQuestsText(
  text: string,
  snbtMeta?: Map<string, ParsedSnbtQuestMeta>
): QuestProgress {
  const lines = text.split(/\r?\n/);
  let teamId = "unknown";
  let teamName = "unknown";
  let currentChapter = "General";
  const rawNodes: Array<{ id: string; title: string; chapter: string; completed: boolean }> = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const teamMatch = /^team:\s+(.+?)\s+\(([^)]+)\)$/.exec(trimmed);
    if (teamMatch && teamMatch[1] && teamMatch[2]) {
      teamName = teamMatch[1].trim();
      teamId = teamMatch[2].trim();
      continue;
    }

    const chapterMatch = /^==\s+(.+?)\s+\[id=(-?\d+)\].*==$/.exec(trimmed);
    if (chapterMatch?.[1]) {
      currentChapter = stripMcFormatting(chapterMatch[1]) || "General";
      continue;
    }

    const questMatch = /^\[(x| )\]\s+(.+?)\s+id=(-?\d+)\b/.exec(trimmed);
    if (questMatch && questMatch[1] && questMatch[2] && questMatch[3]) {
      const completed = questMatch[1] === "x";
      const title = stripMcFormatting(questMatch[2]);
      const id = questMatch[3];
      rawNodes.push({ id, title, chapter: currentChapter, completed });
    }
  }

  const completedSet = new Set<string>(rawNodes.filter((n) => n.completed).map((n) => n.id));
  const nodes: QuestNode[] = rawNodes.map((n) => {
    const meta = snbtMeta?.get(n.id);
    const dependencies = meta?.dependencies ?? [];
    const dependencyMode = meta?.dependencyMode ?? "all";
    let unlocked = true;
    if (dependencies.length > 0) {
      unlocked =
        dependencyMode === "any"
          ? dependencies.some((dep) => completedSet.has(dep))
          : dependencies.every((dep) => completedSet.has(dep));
    }
    return {
      id: n.id,
      title: n.title,
      chapter: n.chapter,
      completed: n.completed,
      unlocked: n.completed || unlocked,
      dependencyMode,
      dependencies,
    };
  });

  return { teamId, teamName, nodes };
}

export class AimMcpDataSource implements GameDataSource {
  private detectedKind: DataSourceKind;

  get kind(): DataSourceKind {
    return this.detectedKind;
  }

  private readonly options: AimMcpOptions;
  private readonly bridgeMode: BridgeMode;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly commandTimeoutMs: number;

  private mcpSessionId: string | null = null;
  private connectedServerName: string | null = null;
  private rpcId = 1;
  private cachedEndpoint: ResolvedAimEndpoint | null = null;
  private cachedKnowledge: { sessionId: string; payload: AimKnowledgePayload; toolNames: Set<string> } | null = null;
  private cachedSnbtMeta: { instancePath: string; meta: Map<string, ParsedSnbtQuestMeta> } | null = null;
  private recipeCacheKey = "";
  private recipeCache = new Map<string, ReturnType<typeof parseAimRecipeText>>();
  private displayNameToItemId = new Map<string, string>();

  constructor(options: AimMcpOptions = {}) {
    this.options = options;
    this.bridgeMode = options.bridgeMode ?? "auto";
    this.detectedKind = this.bridgeMode === "bridge" ? "native_bridge" : "aim_mcp";
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 120000;
  }

  private resolveEndpoint(): ResolvedAimEndpoint {
    if (this.options.url && this.options.instancePath) {
      return {
        url: this.options.url,
        token: this.options.token,
        instancePath: this.options.instancePath,
      };
    }

    let configPath = this.options.configPath;
    let discoveredSessionsDir: string | undefined;
    if (!configPath) {
      let activePath: string;
      if (this.options.activeJsonPath) {
        activePath = this.options.activeJsonPath;
      } else if (this.bridgeMode === "bridge") {
        activePath = join(homedir(), ".mineagent", "active.json");
      } else if (this.bridgeMode === "aim") {
        activePath = join(homedir(), ".mcagent", "active.json");
      } else {
        const mineAgentActive = join(homedir(), ".mineagent", "active.json");
        const legacyAimActive = join(homedir(), ".mcagent", "active.json");
        activePath = existsSync(mineAgentActive) ? mineAgentActive : legacyAimActive;
      }
      if (!existsSync(activePath)) {
        const missingLabel =
          this.bridgeMode === "bridge"
            ? "MineAgent Bridge discovery file ~/.mineagent/active.json"
            : this.bridgeMode === "aim"
              ? "Legacy AIM discovery file ~/.mcagent/active.json"
              : "Bridge active discovery file";
        throw new AdvisorError(
          "BRIDGE_OFFLINE",
          `${missingLabel} not found at "${activePath}". Start Minecraft with the matching bridge loaded and enter a singleplayer world.`
        );
      }
      try {
        const active = JSON.parse(readFileSync(activePath, "utf8")) as {
          configPath?: string;
          sessionsDir?: string;
        };
        configPath = active.configPath;
        discoveredSessionsDir =
          typeof active.sessionsDir === "string" && active.sessionsDir.trim().length > 0
            ? active.sessionsDir.trim()
            : undefined;
      } catch (err) {
        throw new AdvisorError(
          "BRIDGE_OFFLINE",
          `Failed to read bridge active.json at "${activePath}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (!configPath || !existsSync(configPath)) {
      throw new AdvisorError(
        "BRIDGE_OFFLINE",
        `Bridge config file not found at "${configPath ?? "<unset>"}".`
      );
    }

    try {
      const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
        host?: string;
        port?: number;
        token?: string;
      };
      const host = cfg.host || "127.0.0.1";
      const port = cfg.port ?? (this.bridgeMode === "bridge" ? 38122 : 38121);
      const instancePath = this.options.instancePath ?? resolve(dirname(configPath), "..");
      const endpoint: ResolvedAimEndpoint = {
        url: this.options.url ?? `http://${host}:${port}/mcp`,
        token: this.options.token ?? cfg.token,
        instancePath,
        ...(discoveredSessionsDir ? { sessionsDir: discoveredSessionsDir } : {}),
      };
      if (this.cachedEndpoint && this.cachedEndpoint.url !== endpoint.url) {
        this.mcpSessionId = null;
        this.connectedServerName = null;
      }
      this.cachedEndpoint = endpoint;
      return endpoint;
    } catch (err) {
      throw new AdvisorError(
        "BRIDGE_OFFLINE",
        `Failed to parse bridge config at "${configPath}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async rpcRaw(
    endpoint: ResolvedAimEndpoint,
    method: string,
    params: Record<string, unknown> | undefined,
    includeSession: boolean,
    timeoutMs = this.timeoutMs
  ): Promise<{ status: number; sessionId: string | null; json: Record<string, unknown>; rawText?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      if (endpoint.token) {
        headers.Authorization = `Bearer ${endpoint.token}`;
      }
      if (includeSession && this.mcpSessionId) {
        headers["Mcp-Session-Id"] = this.mcpSessionId;
      }

      const id = this.rpcId++;
      const res = await this.fetchFn(endpoint.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }),
        signal: controller.signal,
      });
      const sid = res.headers.get("mcp-session-id");
      const text = await res.text();
      let json: Record<string, unknown> = {};
      if (text.trim().length > 0) {
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch (parseErr) {
          if (res.status >= 200 && res.status < 300) {
            throw parseErr;
          }
          return { status: res.status, sessionId: sid, json: {}, rawText: text };
        }
      }
      return { status: res.status, sessionId: sid, json };
    } catch (err) {
      if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
        throw new AdvisorError("TIMEOUT", `AIM MCP request "${method}" timed out after ${timeoutMs}ms.`);
      }
      throw new AdvisorError(
        "BRIDGE_OFFLINE",
        `Unable to reach AIM MCP bridge at "${endpoint.url}": ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async ensureMcpSession(endpoint: ResolvedAimEndpoint): Promise<void> {
    if (this.mcpSessionId) return;
    const init = await this.rpcRaw(
      endpoint,
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mineagent-advisor", version: "0.2.0" },
      },
      false
    );
    if (init.status !== 200 || !init.sessionId) {
      throw new AdvisorError(
        "BRIDGE_OFFLINE",
        `AIM MCP initialize failed with HTTP ${init.status}.`
      );
    }
    const serverName = (init.json.result as { serverInfo?: { name?: unknown } } | undefined)?.serverInfo?.name;
    this.connectedServerName = typeof serverName === "string" ? serverName.trim() || null : null;
    this.identifyBridge();
    this.mcpSessionId = init.sessionId;
    this.cachedKnowledge = null;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Session-Id": this.mcpSessionId,
    };
    if (endpoint.token) {
      headers.Authorization = `Bearer ${endpoint.token}`;
    }
    await this.fetchFn(endpoint.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }).catch(() => {
      // notification failure is non-fatal if session is already established
    });
  }

  private async callReadOnlyTool(
    endpoint: ResolvedAimEndpoint,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<string> {
    if (!AIM_READ_ONLY_TOOLS.has(toolName)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Upstream AIM tool "${toolName}" is blocked by MineAgent read-only policy.`
      );
    }
    return this.callAllowedUpstreamTool(endpoint, toolName, args);
  }

  private mapClientOrCommandError(err: unknown): never {
    if (err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE") {
      const msg = err.message.toLowerCase();
      if (msg.includes("open to lan") || msg.includes("not singleplayer")) {
        throw new AdvisorError("NOT_SINGLEPLAYER", err.message);
      }
      if (msg.includes("timed out")) {
        throw new AdvisorError("TIMEOUT", err.message);
      }
      if (
        msg.includes("session expired") ||
        msg.includes("world session changed") ||
        msg.includes("data revision mismatch") ||
        msg.includes("stale session")
      ) {
        throw new AdvisorError("SESSION_EXPIRED", err.message);
      }
      if (msg.includes("disabled by config")) {
        throw new AdvisorError("CAPABILITY_UNAVAILABLE", err.message);
      }
    }
    throw err;
  }

  private async callClientUiTool(
    endpoint: ResolvedAimEndpoint,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<string> {
    if (!AIM_CLIENT_UI_TOOLS.has(toolName)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Upstream tool "${toolName}" is not in the client UI allow-list.`
      );
    }
    try {
      return await this.callAllowedUpstreamTool(endpoint, toolName, args);
    } catch (err) {
      return this.mapClientOrCommandError(err);
    }
  }

  private async callCommandTool(
    endpoint: ResolvedAimEndpoint,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<string> {
    if (!AIM_COMMAND_TOOLS.has(toolName)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Upstream tool "${toolName}" is not in the command allow-list.`
      );
    }
    try {
      return await this.callAllowedUpstreamTool(endpoint, toolName, args);
    } catch (err) {
      return this.mapClientOrCommandError(err);
    }
  }

  private async callPatternOutputterTool(
    endpoint: ResolvedAimEndpoint,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<string> {
    if (!AIM_PATTERN_OUTPUTTER_TOOLS.has(toolName)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Upstream tool "${toolName}" is not in the pattern outputter allow-list.`
      );
    }
    try {
      return await this.callAllowedUpstreamTool(endpoint, toolName, args);
    } catch (err) {
      return this.mapClientOrCommandError(err);
    }
  }

  private async callPrivateQuestTool(
    endpoint: ResolvedAimEndpoint,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<string> {
    if (!AIM_PRIVATE_QUEST_TOOLS.has(toolName)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Upstream tool "${toolName}" is not in the private quest allow-list.`
      );
    }
    try {
      return await this.callAllowedUpstreamTool(endpoint, toolName, args);
    } catch (err) {
      if (err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE") {
        const msg = err.message;
        const lower = msg.toLowerCase();
        if (
          msg.includes("CONFLICT:") ||
          lower.includes("definition changed since confirmation") ||
          lower.includes("corrupted or unreadable") ||
          lower.includes("dependencies are not yet complete") ||
          lower.includes("missing dependencies or missing item")
        ) {
          throw new AdvisorError("CONFLICT", msg);
        }
        if (
          msg.includes("INVALID_ARGUMENT:") ||
          lower.includes("duplicate task id") ||
          lower.includes("cannot modify pack quest") ||
          lower.includes("cannot remove pack quest") ||
          lower.includes("do not match the same private quest") ||
          lower.includes("refer to different private quests")
        ) {
          throw new AdvisorError("INVALID_ARGUMENT", msg);
        }
        if (msg.includes("NOT_FOUND:")) {
          throw new AdvisorError("NOT_FOUND", msg);
        }
      }
      return this.mapClientOrCommandError(err);
    }
  }

  private async callAllowedUpstreamTool(
    endpoint: ResolvedAimEndpoint,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<string> {
    await this.ensureMcpSession(endpoint);
    const timeoutMs = toolName === "mc_run_command" ? this.commandTimeoutMs : this.timeoutMs;
    let res = await this.rpcRaw(endpoint, "tools/call", { name: toolName, arguments: args }, true, timeoutMs);
    if (res.status === 404 || res.status === 400) {
      this.mcpSessionId = null;
      this.connectedServerName = null;
      await this.ensureMcpSession(endpoint);
      res = await this.rpcRaw(endpoint, "tools/call", { name: toolName, arguments: args }, true, timeoutMs);
    }

    if (res.status !== 200) {
      const detail = res.rawText?.trim() ? `: ${res.rawText.trim()}` : "";
      throw new AdvisorError(
        "BRIDGE_OFFLINE",
        `AIM tool "${toolName}" failed with HTTP ${res.status}${detail}.`
      );
    }

    const result = res.json.result as
      | { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
      | undefined;
    const text = result?.content?.map((c) => c.text ?? "").join("\n") ?? "";
    if (result?.isError) {
      const detail = text.trim() || "Unspecified upstream tool error.";
      throw new AdvisorError("CAPABILITY_UNAVAILABLE", `AIM tool "${toolName}" returned error: ${detail}`);
    }
    return text;
  }

  private identifyBridge(status?: AimStatusPayload): DataSourceKind {
    const name = this.connectedServerName;
    const bridge = status?.bridge;
    const native = name === "mineagent-bridge" || bridge?.name === "mineagent-bridge" || bridge?.id === "mineagent";
    const other = (name && name !== "mineagent-bridge") ||
      (bridge?.name && bridge.name !== "mineagent-bridge") ||
      (bridge?.id && bridge.id !== "mineagent");

    // Older endpoints may omit serverInfo. Require positive identification by mc_status at the latest.
    if ((native && other) || (this.bridgeMode === "bridge" && (other || (status && !native)))) {
      this.mcpSessionId = null;
      throw new AdvisorError("BRIDGE_OFFLINE", "Missing or conflicting MineAgent Bridge identity. Check the discovery file and port.");
    }
    if (this.bridgeMode === "aim" && native) {
      this.mcpSessionId = null;
      throw new AdvisorError("BRIDGE_OFFLINE", "Expected legacy AIM. Set MINEAGENT_DATA_SOURCE=bridge to use MineAgent Bridge.");
    }
    return native ? "native_bridge" : "aim_mcp";
  }

  private async listUpstreamToolNames(endpoint: ResolvedAimEndpoint): Promise<Set<string>> {
    await this.ensureMcpSession(endpoint);
    const res = await this.rpcRaw(endpoint, "tools/list", {}, true);
    const tools = (res.json.result as { tools?: unknown } | undefined)?.tools;
    if (res.status !== 200 || res.json.error || !Array.isArray(tools) ||
        tools.some(tool => typeof tool?.name !== "string" || !tool.name.trim())) {
      throw new AdvisorError("BRIDGE_OFFLINE", `Bridge tools/list failed or returned invalid data (HTTP ${res.status}). Retry discovery.`);
    }
    return new Set(tools.map(tool => tool.name));
  }

  private async getLiveContext(
    expectedSessionId?: string,
    expectedDataRevision?: number
  ): Promise<{
    endpoint: ResolvedAimEndpoint;
    status: AimStatusPayload;
    source: DataSourceKind;
    world: WorldIdentity;
    worldId: string;
    sessionId: string;
    dataRevision: number;
    sampledAt: string;
  }> {
    const endpoint = this.resolveEndpoint();
    const rawText = await this.callReadOnlyTool(endpoint, "mc_status");
    let status: AimStatusPayload;
    try {
      status = JSON.parse(rawText) as AimStatusPayload;
    } catch (err) {
      throw new AdvisorError(
        "BRIDGE_OFFLINE",
        `Failed to parse mc_status JSON: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const source = this.identifyBridge(status);
    this.detectedKind = source;
    const worldLoaded = status.client?.worldLoaded ?? Boolean(status.saveFolder);
    if (!status.running || !worldLoaded || !status.saveFolder || !status.worldSessionId) {
      throw new AdvisorError(
        "BRIDGE_OFFLINE",
        "Minecraft is not currently loaded into an active singleplayer world."
      );
    }

    const hasDirectLan = typeof status.openToLan === "boolean";
    const hasDirectRevision =
      typeof status.dataRevision === "number" &&
      Number.isInteger(status.dataRevision) &&
      status.dataRevision >= 1;
    let logInfo: LogTailInspection = { openToLan: false, reloadCount: 0 };
    if (!hasDirectLan || !hasDirectRevision) {
      const logTail = readTailUtf8(join(endpoint.instancePath, "logs", "latest.log"));
      if (logTail) {
        logInfo = inspectLatestLogTail(logTail);
      }
    }
    const isClient = status.dist === "client";
    const multiPlayers = (status.playerCount ?? 0) > 1;
    const openToLan = (hasDirectLan ? status.openToLan! : logInfo.openToLan) || multiPlayers;

    if (!isClient || openToLan) {
      throw new AdvisorError(
        "NOT_SINGLEPLAYER",
        openToLan
          ? "World is open to LAN (or has multiple players); MineAgent world queries are disabled outside private singleplayer."
          : "Connected bridge is not a private singleplayer client; world queries are disabled."
      );
    }

    const savePath = join(endpoint.instancePath, "saves", status.saveFolder);
    const saveFingerprint = computeSaveFingerprint(savePath);
    const world: WorldIdentity = {
      instancePath: endpoint.instancePath,
      savePath,
      displayName: status.saveFolder,
      ...(saveFingerprint ? { saveFingerprint } : {}),
      isSingleplayer: true,
      openToLan: false,
    };

    const worldId = computeWorkspaceId(world);
    const sessionId = status.worldSessionId;
    const dataRevision = hasDirectRevision ? status.dataRevision! : 1 + logInfo.reloadCount;

    if (expectedSessionId !== undefined && expectedSessionId !== sessionId) {
      throw new AdvisorError(
        "SESSION_EXPIRED",
        `Session "${expectedSessionId}" is no longer active; call pack_get_profile to refresh.`,
        {
          activeWorldId: worldId,
          activeSessionId: sessionId,
          currentDataRevision: dataRevision,
        }
      );
    }

    if (expectedDataRevision !== undefined && expectedDataRevision !== dataRevision) {
      throw new AdvisorError(
        "SESSION_EXPIRED",
        `Recipe revision ${expectedDataRevision} is stale; current revision is ${dataRevision}.`,
        {
          activeWorldId: worldId,
          activeSessionId: sessionId,
          currentDataRevision: dataRevision,
        }
      );
    }

    const cacheKey = `${worldId}:${sessionId}:${dataRevision}`;
    if (this.recipeCacheKey !== cacheKey) {
      this.recipeCacheKey = cacheKey;
      this.recipeCache.clear();
    }

    return {
      endpoint,
      status,
      source,
      world,
      worldId,
      sessionId,
      dataRevision,
      sampledAt: new Date().toISOString(),
    };
  }

  private async getKnowledgeCached(
    endpoint: ResolvedAimEndpoint,
    sessionId: string
  ): Promise<{ payload: AimKnowledgePayload; toolNames: Set<string> }> {
    if (this.cachedKnowledge && this.cachedKnowledge.sessionId === sessionId) {
      return {
        payload: this.cachedKnowledge.payload,
        toolNames: this.cachedKnowledge.toolNames,
      };
    }

    const [rawKnow, toolNames] = await Promise.all([
      this.callReadOnlyTool(endpoint, "mc_knowledge"),
      this.listUpstreamToolNames(endpoint),
    ]);
    let payload: AimKnowledgePayload = {};
    try {
      payload = JSON.parse(rawKnow) as AimKnowledgePayload;
    } catch {
      payload = {};
    }
    this.cachedKnowledge = { sessionId, payload, toolNames };
    return { payload, toolNames };
  }

  private loadSnbtQuestMetaCached(instancePath: string): Map<string, ParsedSnbtQuestMeta> {
    if (this.cachedSnbtMeta && this.cachedSnbtMeta.instancePath === instancePath) {
      return this.cachedSnbtMeta.meta;
    }
    const meta = new Map<string, ParsedSnbtQuestMeta>();
    const chaptersDir = join(instancePath, "config", "ftbquests", "quests", "chapters");
    if (existsSync(chaptersDir)) {
      try {
        for (const file of readdirSync(chaptersDir)) {
          if (!file.endsWith(".snbt")) continue;
          const content = readFileSync(join(chaptersDir, file), "utf8");
          for (const [id, entry] of parseFtbQuestSnbt(content)) {
            meta.set(id, entry);
          }
        }
      } catch {
        // ignore unreadable chapter files
      }
    }
    this.cachedSnbtMeta = { instancePath, meta };
    return meta;
  }

  async getProfile(sessionId?: string): Promise<DataEnvelope<PackProfile>> {
    const live = await this.getLiveContext(sessionId);
    const { payload: know, toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);

    const mods: ModInfo[] = (know.mods ?? [])
      .filter((m): m is { id: string; version?: string } => typeof m.id === "string")
      .map((m) => ({ id: m.id, version: m.version ?? "unknown" }));

    const neoForgeMod = mods.find((m) => m.id === "neoforge");
    const fabricMod = mods.find((m) => m.id === "fabricloader");
    const forgeMod = mods.find((m) => m.id === "forge");

    const loader = neoForgeMod
      ? "neoforge"
      : fabricMod
        ? "fabric"
        : forgeMod
          ? "forge"
          : "unknown";
    const loaderVersion = neoForgeMod?.version ?? fabricMod?.version ?? forgeMod?.version ?? "unknown";

    const capabilities: Capability[] = ["player.state"];
    if (toolNames.has("mc_equipment")) {
      capabilities.push("player.equipment");
    }
    if (toolNames.has("mc_inspect_block")) {
      capabilities.push("world.inspect_block");
    }
    if (toolNames.has("mc_recipe")) {
      capabilities.push("recipes.query");
    }
    if (toolNames.has("mc_inventory")) {
      capabilities.push("storage.snapshot");
    }
    if (toolNames.has("mc_scan_nearby")) {
      capabilities.push("storage.nearby");
    }
    if (toolNames.has("mc_scan_region")) {
      capabilities.push("world.inspect_area", "storage.regions");
    }
    const hasFtbQuests = toolNames.has("mc_quests") && mods.some((m) => m.id === "ftbquests");
    if (hasFtbQuests) {
      capabilities.push("quests.progress");
      if (live.source === "native_bridge" && toolNames.has("mc_private_quests") && !live.status.openToLan) {
        capabilities.push("quests.private");
      }
    }
    if (toolNames.has("mc_jei_bookmark")) {
      capabilities.push("ui.jei_bookmark");
    }
    if (toolNames.has("mc_highlight")) {
      capabilities.push("ui.highlight");
    }
    if (toolNames.has("mc_map_overlay") && live.status.bridge?.map?.journeymapReady === true) {
      capabilities.push("ui.map_overlay");
    }
    if (toolNames.has("mc_map_import_frontiers") && live.status.bridge?.map?.mapfrontiersReady === true) {
      capabilities.push("ui.map_import");
    }
    if (toolNames.has("mc_network_list") && live.status.bridge?.storage?.ae2Ready === true) {
      capabilities.push("storage.ae2");
    }
    if (toolNames.has("mc_network_list") && live.status.bridge?.storage?.rs2Ready === true) {
      capabilities.push("storage.rs");
    }
    if (toolNames.has("mc_network_patterns")) {
      capabilities.push("storage.patterns");
    }
    if (toolNames.has("mc_network_jobs")) {
      capabilities.push("storage.crafting_jobs");
    }
    if (live.source === "native_bridge" && toolNames.has("mc_pattern_outputter") && !live.status.openToLan) {
      capabilities.push("storage.pattern_outputter");
    }
    const commandExecutionActive =
      toolNames.has("mc_run_command") &&
      live.status.bridge?.allowCommands === true &&
      !live.status.openToLan;
    if (commandExecutionActive) {
      capabilities.push("world.run_command");
    }

    const dimensions: DimensionBounds[] = (know.dimensions ?? [])
      .filter(
        (d): d is { id: string; minY: number; maxY: number } =>
          typeof d?.id === "string" &&
          d.id.trim().length > 0 &&
          typeof d.minY === "number" &&
          Number.isInteger(d.minY) &&
          typeof d.maxY === "number" &&
          Number.isInteger(d.maxY)
      )
      .map((d) => ({ id: d.id.trim(), minY: d.minY, maxY: d.maxY }));

    const bridgeLabel = live.source === "native_bridge" ? "MineAgent Bridge" : "AIM bridge";
    const notes: string[] = [
      commandExecutionActive
        ? `Connected to live ${bridgeLabel} v${live.status.bridge?.mod ?? know.bridgeVersion ?? "unknown"} with two-tier singleplayer command execution (world_run_command) active.`
        : `Connected to live ${bridgeLabel} v${live.status.bridge?.mod ?? know.bridgeVersion ?? "unknown"} in read-only mode.`,
      "mc_recipe inspects RecipeManager outputs; custom mod machine inputs without standard ingredient exposure are flagged incomplete: true.",
    ];
    if (live.status.bridge?.allowCommands) {
      notes.push(
        commandExecutionActive
          ? "Upstream bridge config has allowCommands=true; two-tier singleplayer command execution (world_run_command) is active."
          : "Upstream bridge config has allowCommands=true, but mc_run_command is not exposed; running in read-only mode."
      );
    }

    const rawSession = live.status.session;
    const effectiveSessionsDir =
      (typeof rawSession?.sessionsDir === "string" && rawSession.sessionsDir.trim().length > 0
        ? rawSession.sessionsDir.trim()
        : undefined) ?? live.endpoint.sessionsDir;
    const activeSession =
      rawSession &&
      typeof rawSession.startedAt === "string" &&
      rawSession.startedAt.trim().length > 0 &&
      typeof rawSession.wallDurationSeconds === "number" &&
      typeof rawSession.activePlaySeconds === "number" &&
      typeof rawSession.pausedSeconds === "number"
        ? {
            startedAt: rawSession.startedAt,
            timingPolicy: "exclude_singleplayer_pause" as const,
            wallDurationSeconds: Math.max(0, Math.round(rawSession.wallDurationSeconds)),
            activePlaySeconds: Math.max(0, Math.round(rawSession.activePlaySeconds)),
            pausedSeconds: Math.max(0, Math.round(rawSession.pausedSeconds)),
            ...(typeof rawSession.paused === "boolean" ? { paused: rawSession.paused } : {}),
            ...(effectiveSessionsDir ? { sessionsDir: effectiveSessionsDir } : {}),
          }
        : undefined;

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: {
        world: live.world,
        mcVersion: live.status.version ?? know.minecraft ?? "unknown",
        loader,
        loaderVersion,
        mods,
        capabilities,
        ...(dimensions.length > 0 ? { dimensions } : {}),
        coverage: {
          recipes: "partial_modded",
          notes,
        },
        ...(activeSession ? { activeSession } : {}),
      },
    };
  }

  async getPlayerContext(sessionId?: string): Promise<DataEnvelope<PlayerContext>> {
    const live = await this.getLiveContext(sessionId);
    const player = live.status.players?.[0];
    if (!player) {
      throw new AdvisorError("BRIDGE_OFFLINE", "No active player found in singleplayer world.");
    }

    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    const readInventoryMainHand = async (): Promise<{
      mainHand: ItemStack | null;
      selectedSlot: number | null;
    }> => {
      try {
        const invText = await this.callReadOnlyTool(live.endpoint, "mc_inventory", {
          ...(player.name ? { player: player.name } : {}),
        });
        const parsed = parseAimInventoryText(invText);
        for (const stack of parsed.items) {
          if (stack.displayName) {
            this.displayNameToItemId.set(stack.displayName.toLowerCase(), stack.itemId);
          }
        }
        return {
          mainHand: parsed.selectedSlot !== null ? parsed.slots.get(parsed.selectedSlot) ?? null : null,
          selectedSlot: parsed.selectedSlot,
        };
      } catch {
        return { mainHand: null, selectedSlot: null };
      }
    };

    let mainHand: ItemStack | null = null;
    let equipment: PlayerEquipmentSnapshot;

    if (toolNames.has("mc_equipment")) {
      let eqReadError: string | null = null;
      let parsedEq: PlayerEquipmentSnapshot | null = null;
      try {
        const rawEq = await this.callReadOnlyTool(live.endpoint, "mc_equipment", {
          ...(player.name ? { player: player.name } : {}),
        });
        parsedEq = JSON.parse(rawEq) as PlayerEquipmentSnapshot;
      } catch (err) {
        eqReadError = `Failed to read mc_equipment: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (parsedEq && parsedEq.available) {
        equipment = parsedEq;
        for (const slot of equipment.slots) {
          if (slot.status === "occupied" && slot.item?.displayName) {
            this.displayNameToItemId.set(slot.item.displayName.toLowerCase(), slot.item.itemId);
          }
        }
        const mainSlot = equipment.slots.find((s) => s.slot === "mainhand");
        if (mainSlot?.status === "occupied" && mainSlot.item) {
          mainHand = {
            itemId: mainSlot.item.itemId,
            count: mainSlot.item.count,
            ...(mainSlot.item.displayName ? { displayName: mainSlot.item.displayName } : {}),
            ...(mainSlot.item.componentsKey ? { componentsKey: mainSlot.item.componentsKey } : {}),
          };
        } else if (mainSlot?.status === "empty") {
          mainHand = null;
        } else {
          // Only fall back to mc_inventory when equipment mainhand is unreadable or missing.
          const fallback = await readInventoryMainHand();
          mainHand = fallback.mainHand;
        }
      } else {
        const fallback = await readInventoryMainHand();
        mainHand = fallback.mainHand;
        equipment = buildUnavailableEquipment(
          fallback.selectedSlot,
          eqReadError ?? parsedEq?.reason ?? "Equipment snapshot reported available=false."
        );
      }
    } else {
      const fallback = await readInventoryMainHand();
      mainHand = fallback.mainHand;
      equipment = buildUnavailableEquipment(
        fallback.selectedSlot,
        'Upstream bridge does not expose "mc_equipment".'
      );
    }

    const rawLook = live.status.client?.lookingAt ?? null;
    const lookingAt = rawLook
      ? {
          blockId: rawLook.blockId,
          x: rawLook.x,
          y: rawLook.y,
          z: rawLook.z,
          ...(rawLook.face !== undefined ? { face: rawLook.face } : {}),
          ...(rawLook.dimension !== undefined ? { dimension: rawLook.dimension } : {}),
        }
      : null;

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: {
        playerUuid: player.uuid ?? "unknown",
        playerName: player.name ?? "unknown",
        dimension: player.dim ?? live.status.world ?? "minecraft:overworld",
        position: {
          x: player.x ?? 0,
          y: player.y ?? 0,
          z: player.z ?? 0,
        },
        mainHand,
        lookingAt,
        gamePaused:
          typeof live.status.client?.paused === "boolean"
            ? live.status.client.paused
            : live.status.client?.screen === "PauseScreen",
        equipment,
      },
    };
  }

  async inspectBlock(input: BlockInspectInput): Promise<DataEnvelope<BlockInspectResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_inspect_block")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_inspect_block". Install MineAgent Bridge to inspect blocks and machines.'
      );
    }

    const player = live.status.players?.[0];
    const args: Record<string, unknown> = {};
    if (player?.name) args.player = player.name;
    if (input.x !== undefined && input.y !== undefined && input.z !== undefined) {
      args.x = input.x;
      args.y = input.y;
      args.z = input.z;
    }
    if (input.dimension) args.dimension = input.dimension;
    if (input.expectedBlockId) args.expectedBlockId = input.expectedBlockId;

    const rawText = await this.callReadOnlyTool(live.endpoint, "mc_inspect_block", args);
    let parsed: BlockInspectResult;
    try {
      parsed = JSON.parse(rawText) as BlockInspectResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_inspect_block response: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: parsed,
    };
  }

  async getInventory(
    scope?: string,
    sessionId?: string,
    options?: InventoryReadOptions
  ): Promise<DataEnvelope<InventorySnapshot>> {
    const requestedScope = normalizeInventoryScope(scope, "scope") ?? "player_inventory";
    const live = await this.getLiveContext(sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    const supportedScopes: KnownInventoryScope[] = [];
    if (toolNames.has("mc_inventory")) supportedScopes.push("player_inventory");
    if (toolNames.has("mc_scan_nearby")) supportedScopes.push("nearby");
    if (toolNames.has("mc_scan_region")) supportedScopes.push("regions");
    if (toolNames.has("mc_network_inventory")) {
      supportedScopes.push("ae2_network", "storage_network");
    }

    if (requestedScope === "ae2_network" || requestedScope === "storage_network") {
      if (!toolNames.has("mc_network_inventory")) {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          `Inventory scope "${requestedScope}" is not supported by the connected bridge (supported scopes: ${supportedScopes.length > 0 ? supportedScopes.join(", ") : "none"}).`,
          { requestedScope, supportedScopes, bridgeKind: live.source }
        );
      }

      const networkInput: NetworkInventoryBridgeInput = {
        sessionId: live.sessionId,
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
      const player = live.status.players?.[0];
      let playerItems: ItemStack[] | undefined;
      if (options?.includePlayer === true && toolNames.has("mc_inventory")) {
        const invText = await this.callReadOnlyTool(live.endpoint, "mc_inventory", {
          ...(player?.name ? { player: player.name } : {}),
        });
        const parsedInv = parseAimInventoryText(invText);
        playerItems = parsedInv.items.filter((it) => {
          if (options.itemId && it.itemId !== options.itemId) return false;
          if (options.componentsKey && it.componentsKey !== options.componentsKey) return false;
          return true;
        });
      }

      const networkIncompleteReasons = networkInventoryIncompleteReasons(net);

      const omittedScopeReasons: OmittedScopeReason[] = [
        { scope: "containers", reason: "Physical world containers outside AE2/RS storage network are not scanned in ae2_network scope." },
        { scope: "backpacks", reason: "Carried or nested backpacks are excluded from storage network snapshot." },
      ];
      if (!options?.includePlayer) {
        omittedScopeReasons.push({ scope: "player_inventory", reason: "Player inventory was not requested (includePlayer=false)." });
      }
      if (networkIncompleteReasons.length > 0) {
        omittedScopeReasons.push({ scope: "ae2_network", reason: networkIncompleteReasons.join(" ") });
      }

      const combinedItems = mergeItemStacks(net.items, playerItems);
      const networkDetails: NetworkInventoryDetails = {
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

      return {
        worldId: netEnvelope.worldId,
        sessionId: netEnvelope.sessionId,
        dataRevision: netEnvelope.dataRevision,
        source: netEnvelope.source,
        sampledAt: netEnvelope.sampledAt,
        data: {
          scope: requestedScope,
          items: combinedItems,
          fluids: net.fluids,
          otherStacksSummary: net.otherStacksSummary,
          omittedScopes: omittedScopeReasons.map((r) => r.scope),
          omittedScopeReasons,
          complete: networkIncompleteReasons.length === 0 && (!options?.includePlayer || toolNames.has("mc_inventory")),
          network: networkDetails,
        },
      };
    }

    if (requestedScope === "regions") {
      if (!toolNames.has("mc_scan_region")) {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          `Inventory scope "regions" is not supported by the connected bridge (supported scopes: ${supportedScopes.length > 0 ? supportedScopes.join(", ") : "none"}).`,
          { requestedScope, supportedScopes, bridgeKind: live.source }
        );
      }

      const resolvedRegions = options?.resolvedRegions;
      if (!resolvedRegions || resolvedRegions.length === 0) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          'regionIds / resolvedRegions must be a non-empty array when scope is "regions".'
        );
      }

      const scanEnvelope = await this.scanRegionInternal(live, toolNames, {
        sessionId: live.sessionId,
        regionsRevision: options?.regionsRevision ?? 0,
        regions: resolvedRegions,
        mode: "inventory",
        ...(options?.itemId !== undefined ? { itemId: options.itemId } : {}),
        ...(options?.componentsKey !== undefined ? { componentsKey: options.componentsKey } : {}),
        ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
        ...(options?.page !== undefined ? { page: options.page } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      }, options?.includeNetworks === true);

      const scan = scanEnvelope.data;
      const player = live.status.players?.[0];
      let playerItems: ItemStack[] | undefined;
      if (options?.includePlayer === true && toolNames.has("mc_inventory")) {
        const invText = await this.callReadOnlyTool(live.endpoint, "mc_inventory", {
          ...(player?.name ? { player: player.name } : {}),
        });
        const parsedInv = parseAimInventoryText(invText);
        playerItems = parsedInv.items.filter((it) => {
          if (options.itemId && it.itemId !== options.itemId) return false;
          if (options.componentsKey && it.componentsKey !== options.componentsKey) return false;
          return true;
        });
      }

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
      if (scan.coverage.unloadedChunks > 0) {
        omittedScopeReasons.push({
          scope: "unloaded_chunks",
          reason: `${scan.coverage.unloadedChunks} intersecting chunk(s) were unloaded and not force-loaded.`,
        });
      }
      if (scan.coverage.unverifiedSources > 0) {
        omittedScopeReasons.push({
          scope: "unverified_sources",
          reason: `${scan.coverage.unverifiedSources} cross-boundary or partner-unloaded container source(s) could not be fully verified.`,
        });
      }
      if (scan.coverage.skippedCandidates > 0) {
        omittedScopeReasons.push({
          scope: "skipped_containers",
          reason: `${scan.coverage.skippedCandidates} candidate container(s) were skipped during scan (e.g. locked or ungenerated loot).`,
        });
      }
      if (options?.includePlayer === true && !toolNames.has("mc_inventory")) {
        omittedScopeReasons.push({
          scope: "player_inventory",
          reason: 'Player inventory could not be read because "mc_inventory" is unavailable.',
        });
      }

      const regionMeta: RegionInspectRegionMeta[] = resolvedRegions.map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        dimension: r.dimension,
      }));
      const regionIds = resolvedRegions.map((r) => r.id);
      const sources = scan.sources ?? [];
      const regionsDetails: RegionInventoryDetails = {
        regionIds,
        regionsRevision: scan.regionsRevision,
        regions: regionMeta,
        coverage: scan.coverage,
        sources,
        machineSources: scan.machineSources ?? [],
        proxySources: scan.proxySources ?? [],
        ...(playerItems !== undefined ? { playerItems } : {}),
        pagination: {
          page: scan.pagination.page,
          pageSize: scan.pagination.pageSize,
          totalSources: scan.pagination.totalSources ?? sources.length,
          hasMorePages: scan.pagination.hasMorePages,
        },
        scanCursor: scan.scanCursor,
        hasMoreBatches: scan.hasMoreBatches,
        ...(scan.warnings && scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
        samplingWindow: scan.coverage.samplingWindow,
      };

      return {
        worldId: live.worldId,
        sessionId: live.sessionId,
        dataRevision: live.dataRevision,
        source: live.source,
        sampledAt: scanEnvelope.sampledAt,
        data: {
          scope: "regions",
          items: scan.items ?? [],
          omittedScopes: omittedScopeReasons.map((r) => r.scope),
          omittedScopeReasons,
          complete: false,
          regions: regionsDetails,
        },
      };
    }

    if (requestedScope === "nearby") {
      if (!toolNames.has("mc_scan_nearby")) {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          `Inventory scope "nearby" is not supported by the connected bridge (supported scopes: ${supportedScopes.length > 0 ? supportedScopes.join(", ") : "none"}).`,
          { requestedScope, supportedScopes, bridgeKind: live.source }
        );
      }

      const player = live.status.players?.[0];
      const baseArgs: Record<string, unknown> = {};
      if (player?.name) baseArgs.player = player.name;
      if (options?.radiusXZ !== undefined) baseArgs.radiusXZ = options.radiusXZ;
      if (options?.radiusY !== undefined) baseArgs.radiusY = options.radiusY;
      if (options?.itemId) baseArgs.itemId = options.itemId;
      if (options?.componentsKey) baseArgs.componentsKey = options.componentsKey;

      const drainAll = options?.cursor === undefined;
      const displayPage = options?.page ?? 0;
      const displayLimit = options?.limit ?? 20;
      const maxBatches = 16;
      const maxPagesPerBatch = 16;
      const batchFetchLimit = 256;

      const seenStorage = new Map<string, NearbyContainerSource>();
      const seenMachines = new Map<string, NearbyContainerSource>();
      const seenProxies = new Map<string, NearbyContainerSource>();
      const unloadedDirSet = new Set<string>();
      const skippedSources: Array<{ position: { x: number; y: number; z: number }; blockId?: string; skipReason: string }> = [];
      const warnings: string[] = [];

      let firstPayload: ({ items: ItemStack[] } & NearbyInventoryDetails) | null = null;
      let nextCursor: string | undefined = options?.cursor;
      let requestedChunks = 0;
      let loadedChunks = 0;
      let unloadedChunks = 0;
      let scannedCandidates = 0;
      let skippedCandidates = 0;
      let slices = 0;
      let maxSliceMs = 0;
      let totalMs = 0;
      let lastCompletedAt = live.sampledAt;
      let truncated = false;
      let finalScanCursor: string | null = null;
      let finalHasMoreBatches = false;

      for (let batch = 0; batch < (drainAll ? maxBatches : 1); batch += 1) {
        let batchCursor = nextCursor;
        for (let batchPage = 0; batchPage < (drainAll ? maxPagesPerBatch : 1); batchPage += 1) {
          const callArgs: Record<string, unknown> = {
            ...baseArgs,
            page: drainAll ? batchPage : displayPage,
            limit: drainAll ? batchFetchLimit : displayLimit,
            ...(batchCursor ? { cursor: batchCursor } : {}),
          };
          const rawText = await this.callScanWithMappedErrors(live, "mc_scan_nearby", callArgs);
          let payload: { items: ItemStack[] } & NearbyInventoryDetails;
          try {
            payload = JSON.parse(rawText) as { items: ItemStack[] } & NearbyInventoryDetails;
          } catch (err) {
            throw new AdvisorError(
              "CAPABILITY_UNAVAILABLE",
              `Failed to parse mc_scan_nearby response: ${err instanceof Error ? err.message : String(err)}`
            );
          }

          if (!firstPayload) firstPayload = payload;
          for (const s of payload.sources ?? []) {
            if (!seenStorage.has(s.sourceId)) seenStorage.set(s.sourceId, s);
          }
          for (const s of payload.machineSources ?? []) {
            if (!seenMachines.has(s.sourceId)) seenMachines.set(s.sourceId, s);
          }
          for (const s of payload.proxySources ?? []) {
            if (!seenProxies.has(s.sourceId)) seenProxies.set(s.sourceId, s);
          }
          for (const d of payload.coverage?.unloadedDirections ?? []) {
            unloadedDirSet.add(d);
          }
          for (const w of payload.warnings ?? []) {
            if (!warnings.includes(w)) warnings.push(w);
          }

          // Count coverage metrics once per batch so inner pagination never double-counts chunks/candidates.
          if (batchPage === 0) {
            for (const sk of payload.coverage?.skippedSources ?? []) {
              skippedSources.push(sk);
            }
            requestedChunks += payload.coverage?.requestedChunks ?? 0;
            loadedChunks += payload.coverage?.loadedChunks ?? 0;
            unloadedChunks += payload.coverage?.unloadedChunks ?? 0;
            scannedCandidates += payload.coverage?.scannedCandidates ?? 0;
            skippedCandidates += payload.coverage?.skippedCandidates ?? 0;
            slices += payload.coverage?.stats?.slices ?? 0;
            if ((payload.coverage?.stats?.maxSliceMs ?? 0) > maxSliceMs) {
              maxSliceMs = payload.coverage?.stats?.maxSliceMs ?? 0;
            }
            totalMs += payload.coverage?.stats?.totalMs ?? 0;
            lastCompletedAt = payload.coverage?.samplingWindow?.completedAt ?? lastCompletedAt;
            finalScanCursor = payload.scanCursor ?? null;
            finalHasMoreBatches = Boolean(payload.hasMoreBatches);
            truncated = Boolean(payload.coverage?.truncated || finalHasMoreBatches);
          }

          if (!drainAll || !payload.pagination?.hasMorePages) {
            break;
          }
        }

        if (!drainAll || !finalHasMoreBatches || !finalScanCursor) {
          break;
        }
        nextCursor = finalScanCursor;
      }

      const sortSources = (arr: NearbyContainerSource[]) =>
        arr.sort((a, b) => {
          if (a.distance !== b.distance) return a.distance - b.distance;
          const pa = a.positions[0] ?? { x: 0, y: 0, z: 0 };
          const pb = b.positions[0] ?? { x: 0, y: 0, z: 0 };
          return pa.x - pb.x || pa.y - pb.y || pa.z - pb.z;
        });

      const allStorage = sortSources([...seenStorage.values()]);
      const allMachines = sortSources([...seenMachines.values()]);
      const allProxies = sortSources([...seenProxies.values()]);

      const useUpstreamItems = !drainAll && Array.isArray(firstPayload?.items);
      const agg = new Map<string, ItemStack>();
      if (useUpstreamItems) {
        for (const it of firstPayload?.items ?? []) {
          const key = it.componentsKey ? `${it.itemId}#${it.componentsKey}` : it.itemId;
          const prev = agg.get(key);
          if (prev) prev.count += it.count;
          else agg.set(key, { ...it });
        }
      } else {
        for (const src of allStorage) {
          for (const it of src.items ?? []) {
            const key = it.componentsKey ? `${it.itemId}#${it.componentsKey}` : it.itemId;
            const prev = agg.get(key);
            if (prev) prev.count += it.count;
            else agg.set(key, { ...it });
          }
        }
      }

      let playerItems: ItemStack[] | undefined;
      if (options?.includePlayer && toolNames.has("mc_inventory")) {
        const invText = await this.callReadOnlyTool(live.endpoint, "mc_inventory", {
          ...(player?.name ? { player: player.name } : {}),
        });
        const parsedInv = parseAimInventoryText(invText);
        playerItems = parsedInv.items.filter((it) => {
          if (options.itemId && it.itemId !== options.itemId) return false;
          if (options.componentsKey && it.componentsKey !== options.componentsKey) return false;
          return true;
        });
      }

      const omittedScopes: string[] = ["ae2_network", "backpacks"];
      if (unloadedChunks > 0) omittedScopes.push("unloaded_chunks");
      if (allMachines.length > 0) omittedScopes.push("machine_slots");
      if (allProxies.length > 0) omittedScopes.push("proxy_controllers");

      const pageStart = Math.min(displayPage * displayLimit, allStorage.length);
      const pageEnd = Math.min(pageStart + displayLimit, allStorage.length);
      const displaySources = drainAll && !options?.includeNetworks ? allStorage.slice(pageStart, pageEnd) : allStorage;
      const totalSources = drainAll
        ? allStorage.length
        : (firstPayload?.pagination?.totalSources ?? allStorage.length);
      const hasMorePages = drainAll
        ? !options?.includeNetworks && pageEnd < allStorage.length
        : Boolean(firstPayload?.pagination?.hasMorePages);

      return {
        worldId: live.worldId,
        sessionId: live.sessionId,
        dataRevision: live.dataRevision,
        source: live.source,
        sampledAt: live.sampledAt,
        data: {
          scope: "nearby",
          items: [...agg.values()],
          omittedScopes,
          complete: false,
          nearby: {
            bounds: firstPayload!.bounds,
            coverage: {
              requestedChunks,
              loadedChunks,
              unloadedChunks,
              unloadedDirections: [...unloadedDirSet],
              scannedCandidates,
              skippedCandidates,
              skippedSources,
              truncated,
              completeWithinScope: unloadedChunks === 0 && skippedCandidates === 0 && !finalHasMoreBatches,
              samplingWindow: {
                startedAt: firstPayload?.coverage?.samplingWindow?.startedAt ?? live.sampledAt,
                completedAt: lastCompletedAt,
              },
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
          },
        },
      };
    }

    if (requestedScope !== "player_inventory") {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Inventory scope "${requestedScope}" is not supported by the connected bridge (supported scopes: ${supportedScopes.length > 0 ? supportedScopes.join(", ") : "none"}).`,
        {
          requestedScope,
          supportedScopes,
          bridgeKind: live.source,
        }
      );
    }
    if (!toolNames.has("mc_inventory")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_inventory" for scope "player_inventory".',
        {
          requestedScope,
          supportedScopes,
          bridgeKind: live.source,
        }
      );
    }

    const player = live.status.players?.[0];
    const invText = await this.callReadOnlyTool(live.endpoint, "mc_inventory", {
      ...(player?.name ? { player: player.name } : {}),
    });
    const parsed = parseAimInventoryText(invText);
    for (const stack of parsed.items) {
      if (stack.displayName) {
        this.displayNameToItemId.set(stack.displayName.toLowerCase(), stack.itemId);
      }
    }

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: {
        scope: "player_inventory",
        items: parsed.items,
        omittedScopes: ["containers", "ae2_network", "backpacks"],
        complete: false,
      },
    };
  }

  async queryRecipes(input: RecipeQueryInput): Promise<DataEnvelope<RecipeQueryResult>> {
    const live = await this.getLiveContext(input.sessionId, input.dataRevision);
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 200);
    const offset = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
    if (Number.isNaN(offset) || offset < 0) {
      throw new AdvisorError("INVALID_ARGUMENT", `Invalid cursor "${input.cursor}".`);
    }

    const rawKey = input.itemKey?.trim();
    if (!rawKey) {
      // Return recipes cached in the current (worldId, sessionId, dataRevision).
      const cachedAll: RecipeRecord[] = [];
      const seen = new Set<string>();
      for (const { recipes: list } of this.recipeCache.values()) {
        for (const r of list) {
          if (!seen.has(r.recipeId)) {
            seen.add(r.recipeId);
            cachedAll.push(r);
          }
        }
      }
      const page = cachedAll.slice(offset, offset + limit);
      const nextCursor = offset + limit < cachedAll.length ? String(offset + limit) : null;
      return {
        worldId: live.worldId,
        sessionId: live.sessionId,
        dataRevision: live.dataRevision,
        source: live.source,
        sampledAt: live.sampledAt,
        data: {
          items: page,
          nextCursor,
          coverage: "partial_modded",
          unparsedCount: page.filter((r) => r.incomplete).length,
        },
      };
    }

    let resolvedItemId = rawKey;
    if (!rawKey.includes(":")) {
      const lower = rawKey.toLowerCase();
      const mapped =
        this.displayNameToItemId.get(lower) ??
        [...this.displayNameToItemId.entries()].find(([name]) => name.includes(lower))?.[1];
      if (!mapped) {
        return {
          worldId: live.worldId,
          sessionId: live.sessionId,
          dataRevision: live.dataRevision,
          source: live.source,
          sampledAt: live.sampledAt,
          data: {
            items: [],
            nextCursor: null,
            coverage: "partial_modded",
            unparsedCount: 0,
          },
        };
      }
      resolvedItemId = mapped;
    }

    let cached = this.recipeCache.get(resolvedItemId);
    if (!cached) {
      const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
      if (!toolNames.has("mc_recipe")) {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          'Upstream bridge does not expose "mc_recipe".'
        );
      }
      const text = await this.callReadOnlyTool(live.endpoint, "mc_recipe", {
        item: resolvedItemId,
        usage: false,
        limit: 200,
      });
      cached = parseAimRecipeText(text);
      this.recipeCache.set(resolvedItemId, cached);
    }

    const { recipes, unparsedCount } = cached;
    const page = recipes.slice(offset, offset + limit);
    const nextCursor = offset + limit < recipes.length ? String(offset + limit) : null;
    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: {
        items: page,
        nextCursor,
        coverage: "partial_modded",
        unparsedCount: page.filter((r) => r.incomplete).length +
          (offset === 0 ? unparsedCount - recipes.filter((r) => r.incomplete).length : 0),
      },
    };
  }

  async getQuestProgress(sessionId?: string): Promise<DataEnvelope<QuestProgress>> {
    const live = await this.getLiveContext(sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_quests")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "FTB Quests (mc_quests) is not available in the active Minecraft instance. You can still plan steps in chat."
      );
    }

    const player = live.status.players?.[0];
    let progress: QuestProgress | null = null;

    if (live.source === "native_bridge") {
      try {
        const jsonText = await this.callReadOnlyTool(live.endpoint, "mc_quests", {
          ...(player?.name ? { player: player.name } : {}),
          format: "json",
          locale: "zh_cn",
        });
        progress = parseBridgeQuestsJson(jsonText);
      } catch (err) {
        const canFallbackToText =
          err instanceof AdvisorError &&
          (err.code === "INVALID_ARGUMENT" ||
            (err.code === "CAPABILITY_UNAVAILABLE" &&
              /unexpected property 'format'|invalid arguments/i.test(err.message)));
        if (!canFallbackToText) {
          throw err;
        }
      }
    }

    if (!progress) {
      const text = await this.callReadOnlyTool(live.endpoint, "mc_quests", {
        ...(player?.name ? { player: player.name } : {}),
        limit: 500,
        locale: "zh_cn",
      });
      const snbtMeta = this.loadSnbtQuestMetaCached(live.endpoint.instancePath);
      progress = parseAimQuestsText(text, snbtMeta);
    }

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: progress,
    };
  }

  async privateQuestAction(
    input: PrivateQuestBridgeInput
  ): Promise<DataEnvelope<PrivateQuestBridgeResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_quests") || !toolNames.has("mc_private_quests") || live.source !== "native_bridge") {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'FTB Quests private chapter management ("mc_private_quests") is unavailable in the active Minecraft instance. You can provide planning suggestions in chat instead.'
      );
    }

    const player = live.status.players?.[0];
    const args: Record<string, unknown> = { action: input.action };
    if (player?.name) args.player = player.name;
    if (input.locale !== undefined) args.locale = input.locale;
    if (input.chapterTitle !== undefined) args.chapterTitle = input.chapterTitle;
    if (input.quests !== undefined) args.quests = input.quests;
    if (input.questId !== undefined) args.questId = input.questId;
    if (input.questKey !== undefined) args.questKey = input.questKey;
    if (input.taskId !== undefined) args.taskId = input.taskId;
    if (input.confirmed !== undefined) args.confirmed = input.confirmed;
    if (input.expectedDefinitionHash !== undefined) {
      args.expectedDefinitionHash = input.expectedDefinitionHash;
    }

    const rawText = await this.callPrivateQuestTool(live.endpoint, "mc_private_quests", args);
    let parsed: PrivateQuestBridgeResult;
    try {
      parsed = JSON.parse(rawText) as PrivateQuestBridgeResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_private_quests response: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "mc_private_quests returned non-object JSON payload"
      );
    }

    const after = await this.getLiveContext(live.sessionId);
    if (after.worldId !== live.worldId || after.sessionId !== live.sessionId) {
      throw new AdvisorError("SESSION_EXPIRED", "World or session changed during private quest operation.");
    }

    return {
      worldId: after.worldId,
      sessionId: after.sessionId,
      dataRevision: after.dataRevision,
      source: after.source,
      sampledAt: after.sampledAt,
      data: parsed,
    };
  }

  async pushJeiBookmark(input: JeiBookmarkInput): Promise<DataEnvelope<JeiBookmarkResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_jei_bookmark")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "Upstream bridge does not expose mc_jei_bookmark. Install MineAgent Bridge with JEI enabled to push live bookmarks."
      );
    }

    const args: Record<string, unknown> = { action: input.action };
    if (input.itemId) args.itemId = input.itemId;
    if (input.recipeId) args.recipeId = input.recipeId;
    if (input.recipeType) args.recipeType = input.recipeType;

    const rawText = await this.callClientUiTool(live.endpoint, "mc_jei_bookmark", args);
    let parsed: JeiBookmarkResult;
    try {
      parsed = JSON.parse(rawText) as JeiBookmarkResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_jei_bookmark response: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: parsed,
    };
  }

  async highlightBlocks(input: HighlightInput): Promise<DataEnvelope<HighlightResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_highlight")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_highlight". Install MineAgent Bridge with client rendering enabled to outline blocks.'
      );
    }

    const args: Record<string, unknown> = { action: input.action };
    if (input.action === "highlight") {
      args.dimension = input.dimension;
      args.positions = input.positions;
      if (input.durationSeconds !== undefined) args.durationSeconds = input.durationSeconds;
      if (input.label !== undefined) args.label = input.label;
      if (input.color !== undefined) args.color = input.color;
      if (input.expectedBlockId !== undefined) args.expectedBlockId = input.expectedBlockId;
      if (input.seeThrough !== undefined) args.seeThrough = input.seeThrough;
    }

    const rawText = await this.callClientUiTool(live.endpoint, "mc_highlight", args);
    let parsed: HighlightResult;
    try {
      parsed = JSON.parse(rawText) as HighlightResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_highlight response: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "mc_highlight returned non-object JSON payload"
      );
    }

    const resolvedSeeThrough = parsed.seeThrough ?? input.seeThrough;
    const data: HighlightResult =
      resolvedSeeThrough !== undefined ? { ...parsed, seeThrough: resolvedSeeThrough } : parsed;

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data,
    };
  }

  async mapOverlay(input: MapOverlayDataSourceInput): Promise<DataEnvelope<MapOverlayResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    const mapState = live.status.bridge?.map;
    if (!toolNames.has("mc_map_overlay") || mapState?.journeymapReady !== true) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "JourneyMap overlay (ui.map_overlay) is not available on the connected bridge. Use coordinate-based region_edit and ui_highlight as fallback.",
        {
          journeymapInstalled: Boolean(mapState?.journeymapInstalled),
          journeymapReady: Boolean(mapState?.journeymapReady),
          fallbackTool: "ui_highlight",
        }
      );
    }

    const args: Record<string, unknown> = { action: input.action };
    if (input.action === "show") {
      if (input.activeFloorY !== undefined) args.activeFloorY = input.activeFloorY;
      if (input.regions !== undefined) {
        args.regions = input.regions.map((r) => ({
          id: r.id,
          name: r.name,
          dimension: r.dimension,
          geometry: r.geometry,
          ...(r.color ? { color: r.color } : {}),
        }));
      }
      if (input.waypoints !== undefined) {
        args.waypoints = input.waypoints.map((w) => ({
          id: w.id,
          name: w.name,
          dimension: w.dimension,
          position: w.position,
          ...(w.color ? { color: w.color } : {}),
        }));
      }
    }

    const rawText = await this.callClientUiTool(live.endpoint, "mc_map_overlay", args);
    let parsed: MapOverlayResult;
    try {
      parsed = JSON.parse(rawText) as MapOverlayResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_map_overlay response: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: parsed,
    };
  }

  async importMapFrontiers(
    input: MapImportFrontiersInput
  ): Promise<DataEnvelope<MapImportFrontiersResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    const mapState = live.status.bridge?.map;
    if (!toolNames.has("mc_map_import_frontiers") || mapState?.mapfrontiersReady !== true) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "MapFrontiers read-only import (ui.map_import) is not available on the connected bridge.",
        {
          mapfrontiersInstalled: Boolean(mapState?.mapfrontiersInstalled),
          mapfrontiersReady: Boolean(mapState?.mapfrontiersReady),
        }
      );
    }

    const args: Record<string, unknown> = {};
    if (input.dimension !== undefined) {
      args.dimension = input.dimension;
    }

    const rawText = await this.callReadOnlyTool(live.endpoint, "mc_map_import_frontiers", args);
    let parsed: MapImportFrontiersResult;
    try {
      parsed = JSON.parse(rawText) as MapImportFrontiersResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_map_import_frontiers response: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: parsed,
    };
  }

  async scanRegion(input: ScanRegionInput): Promise<DataEnvelope<RegionScanResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    return this.scanRegionInternal(live, toolNames, input);
  }

  private async callScanWithMappedErrors(
    live: {
      endpoint: ResolvedAimEndpoint;
      worldId: string;
      sessionId: string;
      dataRevision: number;
    },
    toolName: "mc_scan_region" | "mc_scan_nearby" | "mc_network_list" | "mc_network_inventory" | "mc_network_patterns" | "mc_network_jobs",
    callArgs: Record<string, unknown>,
    regionsRevision?: number
  ): Promise<string> {
    try {
      return await this.callReadOnlyTool(live.endpoint, toolName, callArgs);
    } catch (err) {
      if (err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE") {
        const msg = err.message.toLowerCase();
        if (
          regionsRevision !== undefined &&
          (msg.includes("region revision mismatch") ||
            msg.includes("regionsrevision mismatch") ||
            msg.includes("revision mismatch"))
        ) {
          throw new AdvisorError("CONFLICT", err.message, {
            reason: "revision_conflict",
            regionsRevision,
          });
        }
        if (
          msg.includes("scan cursor invalidated") ||
          msg.includes("cursor invalidated") ||
          msg.includes("cursor expired") ||
          msg.includes("invalid cursor") ||
          msg.includes("dimension mismatch") ||
          msg.includes("dimension changed") ||
          msg.includes("target dimension unavailable") ||
          msg.includes("world session changed") ||
          msg.includes("stale session") ||
          msg.includes("session expired")
        ) {
          throw new AdvisorError("SESSION_EXPIRED", err.message, {
            activeWorldId: live.worldId,
            activeSessionId: live.sessionId,
            currentDataRevision: live.dataRevision,
          });
        }
        if (msg.includes("not singleplayer") || msg.includes("open to lan")) {
          throw new AdvisorError("NOT_SINGLEPLAYER", err.message);
        }
      }
      throw err;
    }
  }

  private async scanRegionInternal(
    live: Awaited<ReturnType<AimMcpDataSource["getLiveContext"]>>,
    toolNames: Set<string>,
    input: ScanRegionInput,
    includeAllSources = false
  ): Promise<DataEnvelope<RegionScanResult>> {
    if (!toolNames.has("mc_scan_region")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_scan_region". Install MineAgent Bridge v0.4+ to inspect or scan regions.',
        { missingTool: "mc_scan_region", bridgeKind: live.source }
      );
    }

    const player = live.status.players?.[0];
    const baseArgs: Record<string, unknown> = {
      ...(player?.name ? { player: player.name } : {}),
      mode: input.mode,
      regionsRevision: input.regionsRevision,
      regions: input.regions.map((r) => ({
        id: r.id,
        name: r.name,
        dimension: r.dimension,
        geometry: r.geometry,
      })),
    };
    if (input.deviceFilter) {
      baseArgs.deviceFilter = input.deviceFilter;
    }
    if (input.itemId) baseArgs.itemId = input.itemId;
    if (input.componentsKey) baseArgs.componentsKey = input.componentsKey;

    const drainAll = input.cursor === undefined;
    const displayPage = input.page ?? 0;
    const displayLimit = input.limit ?? 20;
    const maxBatches = 16;
    const maxPagesPerBatch = 16;
    const batchFetchLimit = 256;

    const seenDevices = new Map<string, RegionDeviceEntry>();
    const seenStorage = new Map<string, NearbyContainerSource>();
    const seenMachines = new Map<string, NearbyContainerSource>();
    const seenProxies = new Map<string, NearbyContainerSource>();
    const unloadedDirSet = new Set<string>();
    const skippedSources: Array<{
      position: { x: number; y: number; z: number };
      blockId?: string;
      skipReason: string;
    }> = [];
    const unverifiedDetailMap = new Map<string, UnverifiedSourceDetail>();
    const warnings: string[] = [];

    let firstPayload: RegionScanResult | null = null;
    let nextCursor: string | undefined = input.cursor;
    let requestedChunks = 0;
    let loadedChunks = 0;
    let unloadedChunks = 0;
    let scannedCandidates = 0;
    let skippedCandidates = 0;
    let unverifiedSources = 0;
    let slices = 0;
    let maxSliceMs = 0;
    let totalMs = 0;
    let lastCompletedAt = live.sampledAt;
    let truncated = false;
    let finalScanCursor: string | null = null;
    let finalHasMoreBatches = false;

    const mergeIds = (a: string[] | undefined, b: string[] | undefined): string[] => {
      const set = new Set<string>();
      for (const id of a ?? []) if (id) set.add(id);
      for (const id of b ?? []) if (id) set.add(id);
      return [...set];
    };

    const mergeContainerSource = (
      map: Map<string, NearbyContainerSource>,
      src: NearbyContainerSource
    ): void => {
      const prev = map.get(src.sourceId);
      if (!prev) {
        map.set(src.sourceId, {
          ...src,
          ...(src.regionIds ? { regionIds: mergeIds(undefined, src.regionIds) } : {}),
        });
        return;
      }
      prev.regionIds = mergeIds(prev.regionIds, src.regionIds);
      if (src.crossesBoundary) prev.crossesBoundary = true;
      if (src.unverified) prev.unverified = true;
      if (src.partial) prev.partial = true;
      if (!prev.unverifiedReason && src.unverifiedReason) {
        prev.unverifiedReason = src.unverifiedReason;
      }
    };

    for (let batch = 0; batch < (drainAll ? maxBatches : 1); batch += 1) {
      let batchCursor = nextCursor;
      for (let batchPage = 0; batchPage < (drainAll ? maxPagesPerBatch : 1); batchPage += 1) {
        const callArgs: Record<string, unknown> = {
          ...baseArgs,
          page: drainAll ? batchPage : displayPage,
          limit: drainAll ? batchFetchLimit : displayLimit,
          ...(batchCursor ? { cursor: batchCursor } : {}),
        };
        const rawText = await this.callScanWithMappedErrors(
          live,
          "mc_scan_region",
          callArgs,
          input.regionsRevision
        );
        let payload: RegionScanResult;
        try {
          payload = JSON.parse(rawText) as RegionScanResult;
        } catch (err) {
          throw new AdvisorError(
            "CAPABILITY_UNAVAILABLE",
            `Failed to parse mc_scan_region response: ${err instanceof Error ? err.message : String(err)}`
          );
        }

        if (
          typeof payload.regionsRevision === "number" &&
          payload.regionsRevision !== input.regionsRevision
        ) {
          throw new AdvisorError(
            "CONFLICT",
            `Region revision mismatch: expected ${input.regionsRevision}, got ${payload.regionsRevision}.`,
            {
              reason: "revision_conflict",
              expectedRevision: input.regionsRevision,
              currentRevision: payload.regionsRevision,
            }
          );
        }

        if (!firstPayload) firstPayload = payload;

        for (const d of payload.devices ?? []) {
          const prev = seenDevices.get(d.sourceId);
          if (!prev) {
            seenDevices.set(d.sourceId, {
              ...d,
              regionIds: mergeIds(undefined, d.regionIds),
            });
          } else {
            prev.regionIds = mergeIds(prev.regionIds, d.regionIds);
            if (d.crossesBoundary) prev.crossesBoundary = true;
            if (d.unverified) prev.unverified = true;
            if (d.partial) prev.partial = true;
            if (!prev.unverifiedReason && d.unverifiedReason) {
              prev.unverifiedReason = d.unverifiedReason;
            }
          }
        }
        for (const s of payload.sources ?? []) mergeContainerSource(seenStorage, s);
        for (const s of payload.machineSources ?? []) mergeContainerSource(seenMachines, s);
        for (const s of payload.proxySources ?? []) mergeContainerSource(seenProxies, s);

        for (const dir of payload.coverage?.unloadedDirections ?? []) {
          unloadedDirSet.add(dir);
        }
        for (const w of payload.warnings ?? []) {
          if (!warnings.includes(w)) warnings.push(w);
        }

        // Count coverage metrics once per batch so inner pagination never double-counts chunks/candidates.
        if (batchPage === 0) {
          for (const sk of payload.coverage?.skippedSources ?? []) {
            skippedSources.push(sk);
          }
          for (const uv of payload.coverage?.unverifiedSourceDetails ?? []) {
            const uvKey = `${uv.sourceId}:${uv.position.x},${uv.position.y},${uv.position.z}`;
            if (!unverifiedDetailMap.has(uvKey)) {
              unverifiedDetailMap.set(uvKey, uv);
            }
          }
          requestedChunks += payload.coverage?.requestedChunks ?? 0;
          loadedChunks += payload.coverage?.loadedChunks ?? 0;
          unloadedChunks += payload.coverage?.unloadedChunks ?? 0;
          scannedCandidates += payload.coverage?.scannedCandidates ?? 0;
          skippedCandidates += payload.coverage?.skippedCandidates ?? 0;
          unverifiedSources += payload.coverage?.unverifiedSources ?? 0;
          slices += payload.coverage?.stats?.slices ?? 0;
          if ((payload.coverage?.stats?.maxSliceMs ?? 0) > maxSliceMs) {
            maxSliceMs = payload.coverage?.stats?.maxSliceMs ?? 0;
          }
          totalMs += payload.coverage?.stats?.totalMs ?? 0;
          lastCompletedAt = payload.coverage?.samplingWindow?.completedAt ?? lastCompletedAt;
          finalScanCursor = payload.scanCursor ?? null;
          finalHasMoreBatches = Boolean(payload.hasMoreBatches);
          truncated = Boolean(payload.coverage?.truncated || finalHasMoreBatches);
        }

        if (!drainAll || !payload.pagination?.hasMorePages) {
          break;
        }
      }

      if (!drainAll || !finalHasMoreBatches || !finalScanCursor) {
        break;
      }
      nextCursor = finalScanCursor;
    }

    const sortByPosAndDist = <
      T extends { sourceId: string; distance: number; positions: Array<{ x: number; y: number; z: number }> },
    >(
      arr: T[]
    ): T[] =>
      arr.sort((a, b) => {
        if (a.distance !== b.distance) return a.distance - b.distance;
        const pa = a.positions[0] ?? { x: 0, y: 0, z: 0 };
        const pb = b.positions[0] ?? { x: 0, y: 0, z: 0 };
        return (
          pa.x - pb.x ||
          pa.y - pb.y ||
          pa.z - pb.z ||
          a.sourceId.localeCompare(b.sourceId)
        );
      });

    const allDevices = sortByPosAndDist([...seenDevices.values()]);
    const allStorage = sortByPosAndDist([...seenStorage.values()]);
    const allMachines = sortByPosAndDist([...seenMachines.values()]);
    const allProxies = sortByPosAndDist([...seenProxies.values()]);

    let deviceSummary: DeviceSummaryEntry[];
    if (!drainAll && Array.isArray(firstPayload?.deviceSummary)) {
      deviceSummary = firstPayload.deviceSummary;
    } else {
      const summaryMap = new Map<string, DeviceSummaryEntry>();
      for (const dev of allDevices) {
        const key = `${dev.blockId}\0${dev.kind}\0${dev.category}`;
        const prev = summaryMap.get(key);
        if (prev) {
          prev.count += 1;
        } else {
          summaryMap.set(key, {
            blockId: dev.blockId,
            ...(dev.blockName ? { blockName: dev.blockName } : {}),
            kind: dev.kind,
            category: dev.category,
            count: 1,
          });
        }
      }
      deviceSummary = [...summaryMap.values()].sort(
        (a, b) =>
          b.count - a.count ||
          a.blockId.localeCompare(b.blockId) ||
          a.kind.localeCompare(b.kind) ||
          a.category.localeCompare(b.category)
      );
    }

    let items: ItemStack[] | undefined;
    if (input.mode === "inventory" || firstPayload?.items !== undefined || allStorage.length > 0) {
      const useUpstreamItems = !drainAll && Array.isArray(firstPayload?.items);
      const agg = new Map<string, ItemStack>();
      if (useUpstreamItems) {
        for (const it of firstPayload?.items ?? []) {
          const key = it.componentsKey ? `${it.itemId}#${it.componentsKey}` : it.itemId;
          const prev = agg.get(key);
          if (prev) prev.count += it.count;
          else agg.set(key, { ...it });
        }
      } else {
        for (const src of allStorage) {
          for (const it of src.items ?? []) {
            const key = it.componentsKey ? `${it.itemId}#${it.componentsKey}` : it.itemId;
            const prev = agg.get(key);
            if (prev) prev.count += it.count;
            else agg.set(key, { ...it });
          }
        }
      }
      items = [...agg.values()];
    }

    const devStart = Math.min(displayPage * displayLimit, allDevices.length);
    const devEnd = Math.min(devStart + displayLimit, allDevices.length);
    const displayDevices = drainAll ? allDevices.slice(devStart, devEnd) : allDevices;
    const totalDevices = drainAll
      ? allDevices.length
      : (firstPayload?.pagination?.totalDevices ?? allDevices.length);

    const srcStart = Math.min(displayPage * displayLimit, allStorage.length);
    const srcEnd = Math.min(srcStart + displayLimit, allStorage.length);
    const displaySources = drainAll && !includeAllSources ? allStorage.slice(srcStart, srcEnd) : allStorage;
    const totalSources = drainAll
      ? allStorage.length
      : (firstPayload?.pagination?.totalSources ?? allStorage.length);

    const hasMorePages = drainAll
      ? input.mode === "devices"
        ? devEnd < allDevices.length
        : !includeAllSources && srcEnd < allStorage.length
      : Boolean(firstPayload?.pagination?.hasMorePages);

    const ordinaryBlocksNote =
      firstPayload?.coverage?.ordinaryBlocksNote ||
      "Chunk block-entity scan covers block entities only; ordinary blocks without block entities require point inspection via world_inspect_block.";

    const unverifiedDetails = [...unverifiedDetailMap.values()];
    const resolvedUnverifiedCount = Math.max(unverifiedSources, unverifiedDetails.length);

    return {
      worldId: live.worldId,
      sessionId: live.sessionId,
      dataRevision: live.dataRevision,
      source: live.source,
      sampledAt: live.sampledAt,
      data: {
        regionsRevision: firstPayload?.regionsRevision ?? input.regionsRevision,
        dimension: firstPayload?.dimension ?? input.regions[0]?.dimension ?? "minecraft:overworld",
        coverage: {
          requestedChunks,
          loadedChunks,
          unloadedChunks,
          unloadedDirections: [...unloadedDirSet],
          scannedCandidates,
          skippedCandidates,
          skippedSources,
          unverifiedSources: resolvedUnverifiedCount,
          ...(unverifiedDetails.length > 0 ? { unverifiedSourceDetails: unverifiedDetails } : {}),
          ordinaryBlocksNote,
          truncated,
          completeWithinScope:
            unloadedChunks === 0 &&
            skippedCandidates === 0 &&
            resolvedUnverifiedCount === 0 &&
            !finalHasMoreBatches,
          samplingWindow: {
            startedAt: firstPayload?.coverage?.samplingWindow?.startedAt ?? live.sampledAt,
            completedAt: lastCompletedAt,
          },
          stats: {
            slices,
            maxSliceMs,
            totalMs: Math.round(totalMs * 100) / 100,
          },
        },
        ...(input.mode === "devices" || firstPayload?.deviceSummary !== undefined
          ? { deviceSummary }
          : {}),
        ...(input.mode === "devices" || firstPayload?.devices !== undefined
          ? { devices: displayDevices }
          : {}),
        ...(items !== undefined ? { items } : {}),
        ...(input.mode === "inventory" || firstPayload?.sources !== undefined
          ? { sources: displaySources, machineSources: allMachines, proxySources: allProxies }
          : {}),
        pagination: {
          page: displayPage,
          pageSize: displayLimit,
          ...(input.mode === "devices" || firstPayload?.pagination?.totalDevices !== undefined
            ? { totalDevices }
            : {}),
          ...(input.mode === "inventory" || firstPayload?.pagination?.totalSources !== undefined
            ? { totalSources }
            : {}),
          hasMorePages,
        },
        scanCursor: finalScanCursor,
        hasMoreBatches: finalHasMoreBatches,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  }

  async listNetworks(
    input: StorageNetworkBridgeInput
  ): Promise<DataEnvelope<StorageNetworkBridgeResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_network_list")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_network_list". Install MineAgent Bridge v0.5+ with AE2/RS2 loaded.',
        { missingTool: "mc_network_list", bridgeKind: live.source }
      );
    }

    const player = live.status.players?.[0];
    const callArgs: Record<string, unknown> = {
      ...(player?.name ? { player: player.name } : {}),
    };
    if (input.radiusXZ !== undefined) callArgs.radiusXZ = input.radiusXZ;
    if (input.x !== undefined && input.y !== undefined && input.z !== undefined) {
      callArgs.x = input.x;
      callArgs.y = input.y;
      callArgs.z = input.z;
      if (input.dimension) callArgs.dimension = input.dimension;
    }
    if (input.regions && input.regions.length > 0) {
      callArgs.regions = input.regions.map((r) => ({
        id: r.id,
        name: r.name,
        dimension: r.dimension,
        geometry: r.geometry,
      }));
    }

    const rawText = await this.callScanWithMappedErrors(live, "mc_network_list", callArgs);
    let parsed: StorageNetworkBridgeResult;
    try {
      parsed = JSON.parse(rawText) as StorageNetworkBridgeResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_network_list response: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const after = await this.getLiveContext(live.sessionId);
    if (after.worldId !== live.worldId || after.sessionId !== live.sessionId) {
      throw new AdvisorError("SESSION_EXPIRED", "Session expired during storage network scan.");
    }

    return {
      worldId: after.worldId,
      sessionId: after.sessionId,
      dataRevision: after.dataRevision,
      source: after.source,
      sampledAt: after.sampledAt,
      data: parsed,
    };
  }

  async readNetworkInventory(
    input: NetworkInventoryBridgeInput
  ): Promise<DataEnvelope<NetworkInventoryBridgeResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_network_inventory")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_network_inventory". Install MineAgent Bridge v0.5+ with AE2/RS2 loaded.',
        { missingTool: "mc_network_inventory", bridgeKind: live.source }
      );
    }

    const player = live.status.players?.[0];
    const callArgs: Record<string, unknown> = {
      ...(player?.name ? { player: player.name } : {}),
    };
    if (input.networkIds && input.networkIds.length > 0) callArgs.networkIds = input.networkIds;
    if (input.itemId) callArgs.itemId = input.itemId;
    if (input.componentsKey) callArgs.componentsKey = input.componentsKey;
    if (input.query) callArgs.query = input.query;
    if (input.page !== undefined) callArgs.page = input.page;
    if (input.limit !== undefined) callArgs.limit = input.limit;
    if (input.radiusXZ !== undefined) callArgs.radiusXZ = input.radiusXZ;
    if (input.x !== undefined && input.y !== undefined && input.z !== undefined) {
      callArgs.x = input.x;
      callArgs.y = input.y;
      callArgs.z = input.z;
      if (input.dimension) callArgs.dimension = input.dimension;
    }
    if (input.regions && input.regions.length > 0) {
      callArgs.regions = input.regions.map((r) => ({
        id: r.id,
        name: r.name,
        dimension: r.dimension,
        geometry: r.geometry,
      }));
    }

    const rawText = await this.callScanWithMappedErrors(live, "mc_network_inventory", callArgs);
    let parsed: NetworkInventoryBridgeResult;
    try {
      parsed = JSON.parse(rawText) as NetworkInventoryBridgeResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_network_inventory response: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const after = await this.getLiveContext(live.sessionId);
    if (after.worldId !== live.worldId || after.sessionId !== live.sessionId ||
        after.dataRevision !== live.dataRevision ||
        (parsed.dataRevision !== undefined && parsed.dataRevision !== live.dataRevision)) {
      throw new AdvisorError("SESSION_EXPIRED", "Session expired during storage network inventory read.");
    }

    return {
      worldId: after.worldId,
      sessionId: after.sessionId,
      dataRevision: after.dataRevision,
      source: after.source,
      sampledAt: after.sampledAt,
      data: parsed,
    };
  }

  async readNetworkPatterns(
    input: NetworkPatternsBridgeInput
  ): Promise<DataEnvelope<NetworkPatternsBridgeResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_network_patterns")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_network_patterns". Install MineAgent Bridge v0.5+ with AE2/RS2 loaded.',
        { missingTool: "mc_network_patterns", bridgeKind: live.source }
      );
    }

    const player = live.status.players?.[0];
    const callArgs: Record<string, unknown> = {
      ...(player?.name ? { player: player.name } : {}),
    };
    if (input.networkIds && input.networkIds.length > 0) callArgs.networkIds = input.networkIds;
    if (input.outputItemId) callArgs.outputItemId = input.outputItemId;
    if (input.inputItemId) callArgs.inputItemId = input.inputItemId;
    if (input.patternKind) callArgs.patternKind = input.patternKind;
    if (input.page !== undefined) callArgs.page = input.page;
    if (input.limit !== undefined) callArgs.limit = input.limit;
    if (input.radiusXZ !== undefined) callArgs.radiusXZ = input.radiusXZ;
    if (input.x !== undefined && input.y !== undefined && input.z !== undefined) {
      callArgs.x = input.x;
      callArgs.y = input.y;
      callArgs.z = input.z;
      if (input.dimension) callArgs.dimension = input.dimension;
    }

    const rawText = await this.callScanWithMappedErrors(live, "mc_network_patterns", callArgs);
    let parsed: NetworkPatternsBridgeResult;
    try {
      parsed = JSON.parse(rawText) as NetworkPatternsBridgeResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_network_patterns response: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const after = await this.getLiveContext(live.sessionId);
    if (after.worldId !== live.worldId || after.sessionId !== live.sessionId) {
      throw new AdvisorError("SESSION_EXPIRED", "Session expired during storage network pattern scan.");
    }

    return {
      worldId: after.worldId,
      sessionId: after.sessionId,
      dataRevision: after.dataRevision,
      source: after.source,
      sampledAt: after.sampledAt,
      data: parsed,
    };
  }

  async readNetworkJobs(
    input: NetworkJobsBridgeInput
  ): Promise<DataEnvelope<NetworkJobsBridgeResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_network_jobs")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_network_jobs". Install MineAgent Bridge v0.5+ with AE2/RS2 loaded.',
        { missingTool: "mc_network_jobs", bridgeKind: live.source }
      );
    }

    const player = live.status.players?.[0];
    const callArgs: Record<string, unknown> = {
      ...(player?.name ? { player: player.name } : {}),
    };
    if (input.networkIds && input.networkIds.length > 0) callArgs.networkIds = input.networkIds;
    if (input.radiusXZ !== undefined) callArgs.radiusXZ = input.radiusXZ;
    if (input.x !== undefined && input.y !== undefined && input.z !== undefined) {
      callArgs.x = input.x;
      callArgs.y = input.y;
      callArgs.z = input.z;
      if (input.dimension) callArgs.dimension = input.dimension;
    }

    const rawText = await this.callScanWithMappedErrors(live, "mc_network_jobs", callArgs);
    let parsed: NetworkJobsBridgeResult;
    try {
      parsed = JSON.parse(rawText) as NetworkJobsBridgeResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_network_jobs response: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const after = await this.getLiveContext(live.sessionId);
    if (after.worldId !== live.worldId || after.sessionId !== live.sessionId) {
      throw new AdvisorError("SESSION_EXPIRED", "Session expired during storage network job inspection.");
    }

    return {
      worldId: after.worldId,
      sessionId: after.sessionId,
      dataRevision: after.dataRevision,
      source: after.source,
      sampledAt: after.sampledAt,
      data: parsed,
    };
  }

  async runCommand(input: RunCommandBridgeInput): Promise<DataEnvelope<RunCommandResult>> {
    const live = await this.getLiveContext(input.sessionId);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (!toolNames.has("mc_run_command")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_run_command". Install MineAgent Bridge with command execution support.'
      );
    }
    if (live.status.bridge?.allowCommands !== true) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "Command execution is disabled by bridge config (allowCommands=false)."
      );
    }

    const player = live.status.players?.[0];
    const args: Record<string, unknown> = { command: input.command };
    if (player?.name) args.player = player.name;
    if (input.confirmed !== undefined) args.confirmed = input.confirmed;
    if (input.confirmationToken !== undefined) args.confirmationToken = input.confirmationToken;

    const rawText = await this.callCommandTool(live.endpoint, "mc_run_command", args);
    let parsed: RunCommandResult;
    try {
      parsed = JSON.parse(rawText) as RunCommandResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_run_command response: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "mc_run_command returned non-object JSON payload"
      );
    }

    const after = await this.getLiveContext(live.sessionId);
    if (after.worldId !== live.worldId || after.sessionId !== live.sessionId) {
      throw new AdvisorError("SESSION_EXPIRED", "World or session changed during command execution.");
    }

    return {
      worldId: after.worldId,
      sessionId: after.sessionId,
      dataRevision: after.dataRevision,
      source: after.source,
      sampledAt: after.sampledAt,
      data: parsed,
    };
  }

  async patternOutputter(
    input: PatternOutputterBridgeInput
  ): Promise<DataEnvelope<PatternOutputterResult>> {
    const live = await this.getLiveContext(input.sessionId, input.dataRevision);
    const { toolNames } = await this.getKnowledgeCached(live.endpoint, live.sessionId);
    if (live.source !== "native_bridge" || !toolNames.has("mc_pattern_outputter")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Upstream bridge does not expose "mc_pattern_outputter". Install MineAgent Bridge v0.6+ with AE2 loaded.'
      );
    }

    const player = live.status.players?.[0];
    const args: Record<string, unknown> = {
      action: input.action, worldSessionId: live.sessionId, dataRevision: live.dataRevision,
    };
    if (player?.name) args.player = player.name;
    if (input.dimension !== undefined) args.dimension = input.dimension;
    if (input.x !== undefined) args.x = input.x;
    if (input.y !== undefined) args.y = input.y;
    if (input.z !== undefined) args.z = input.z;
    if (input.networkId !== undefined) args.networkId = input.networkId;
    if (input.instanceId !== undefined) args.instanceId = input.instanceId;
    if (input.previewId !== undefined) args.previewId = input.previewId;
    if (input.batchId !== undefined) args.batchId = input.batchId;
    if (input.radiusXZ !== undefined) args.radiusXZ = input.radiusXZ;
    if (input.candidates !== undefined) args.candidates = input.candidates;
    if (input.selectedRecipeIds !== undefined) args.selectedRecipeIds = input.selectedRecipeIds;
    if (input.includePreviouslyEmitted !== undefined) {
      args.includePreviouslyEmitted = input.includePreviouslyEmitted;
    }

    const rawText = await this.callPatternOutputterTool(live.endpoint, "mc_pattern_outputter", args);
    let parsed: PatternOutputterResult;
    try {
      parsed = JSON.parse(rawText) as PatternOutputterResult;
    } catch (err) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Failed to parse mc_pattern_outputter response: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "mc_pattern_outputter returned non-object JSON payload"
      );
    }

    const after = await this.getLiveContext(live.sessionId);
    if (after.worldId !== live.worldId || after.sessionId !== live.sessionId) {
      throw new AdvisorError("SESSION_EXPIRED", "World or session changed during pattern outputter call.");
    }

    return {
      worldId: after.worldId,
      sessionId: after.sessionId,
      dataRevision: after.dataRevision,
      source: after.source,
      sampledAt: after.sampledAt,
      data: parsed,
    };
  }
}
