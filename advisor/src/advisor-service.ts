import { createHash, randomUUID } from "node:crypto";
import { calculateBom, makeItemKey, selectDefaultBfsRecipe, type BomResult } from "./bom.js";
import {
  CLIENT_UI_TOOL_NAMES,
  COMMAND_TOOL_NAMES,
  LOCAL_ARCHIVE_TOOL_NAMES,
  PATTERN_OUTPUTTER_TOOL_NAMES,
  PRIVATE_QUEST_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
  type BlockInspectInput,
  type BlockInspectResult,
  type BlockPos3,
  type BomUncertainty,
  type BridgeSessionEventFile,
  type CommandSafetyTier,
  type DataEnvelope,
  type EnvelopeMeta,
  type ExposedToolName,
  type GameDataSource,
  type HighlightInput,
  type HighlightResult,
  type InventoryCoverageSummary,
  type InventoryQueryInput,
  type InventoryQueryOptions,
  type InventoryReadOptions,
  type InventorySnapshot,
  type ItemStack,
  type JeiBookmarkInput,
  type JeiBookmarkResult,
  type KnownInventoryScope,
  type MapImportFrontiersResult,
  type MapOverlayResult,
  type NetworkInventoryDetails,
  type NetworkInventoryBridgeInput,
  type NetworkJobsBridgeResult,
  type PackProfile,
  type PatternOutputterAction,
  type PatternOutputterInput,
  type PatternOutputterResult,
  type PatternGapPlan,
  type PlayerContext,
  type PrivateQuestManageAction,
  type PrivateQuestManageInput,
  type PrivateQuestManageResult,
  type PrivateQuestTaskSpec,
  type PrivateQuestUpsertSpec,
  type PlayLogEditInput,
  type PlayLogEditResult,
  type PlayLogListInput,
  type PlayLogListResult,
  type PlayLogQuestItem,
  type PlayLogQuestProgress,
  type PlayLogResolvedIssue,
  type PlayLogSessionRecord,
  type QuestNode,
  type QuestPlanFilters,
  type QuestPlanInput,
  type QuestPlanResult,
  type QuestTaskInfo,
  type QuestProgress,
  type RecipeQueryInput,
  type RecipeQueryResult,
  type RecipeRecord,
  type RegionDeviceFilter,
  type RegionEditInput,
  type RegionEditResult,
  type RegionInspectInput,
  type RegionInspectRegionMeta,
  type RegionInspectResult,
  type RegionListInput,
  type RegionListResult,
  type ResolvedRegionTarget,
  type RunCommandInput,
  type RunCommandResult,
  type SamplingWindow,
  type StorageNetworkJobsInput,
  type StorageNetworkKind,
  type StorageNetworkListInput,
  type StorageNetworkListResult,
  type StorageNetworkPatternsInput,
  type StorageNetworkPatternsResult,
  type StorageNetworkPos,
  type UiMapOverlayInput,
  type UiMapOverlayResult,
  type UnresolvedRecipeDetail,
  type WaypointRecord,
  type WorldIdentity,
} from "./contracts.js";
import { AdvisorError } from "./errors.js";
import {
  buildOmittedScopeReasons,
  deduplicateNetworkAndContainerSources,
  isRecoverableReadError,
  mergeItemStacks,
  networkInventoryIncompleteReasons,
  normalizeQueryOptionsForScope,
  readAllNetworkInventoryPages,
  validateScopedInventoryOptions,
} from "./inventory-scope.js";
import { NetworkAliasStore } from "./networks.js";
import { analyzePatternGaps } from "./pattern-gaps.js";
import { PlayLogStore } from "./playlog.js";
import { RegionStore } from "./regions.js";
import { computeWorkspaceId, type RecipePreferenceStore } from "./workspace.js";

export interface BomToolInput {
  targetItemId: string;
  targetComponentsKey?: string;
  quantity: number;
  sessionId?: string;
  dataRevision?: number;
  useVisibleInventory?: boolean;
  inventoryScope?: string;
  regionIds?: string[];
  networkIds?: string[];
  includeNetworks?: boolean;
  includePlayer?: boolean;
  respectNetworkPatterns?: boolean;
  preferredRecipes?: Record<string, string>;
  stopAtItems?: string[];
  maxSteps?: number;
}

export interface BomToolOutput {
  bom: BomResult;
  inventory: ItemStack[] | null;
  inventoryScope: string | null;
  inventoryComplete: boolean;
  omittedScopes: string[];
  regionIds?: string[];
  includePlayer?: boolean;
  samplingWindow?: SamplingWindow;
  inventoryCoverage?: InventoryCoverageSummary;
  uncertainty?: BomUncertainty;
}

const TOOL_ALLOW_LIST = new Set<string>([...READ_ONLY_TOOL_NAMES, ...LOCAL_ARCHIVE_TOOL_NAMES]);
const UI_TOOL_ALLOW_LIST = new Set<string>(CLIENT_UI_TOOL_NAMES);
const COMMAND_TOOL_ALLOW_LIST = new Set<string>(COMMAND_TOOL_NAMES);
const PATTERN_OUTPUTTER_TOOL_ALLOW_LIST = new Set<string>(PATTERN_OUTPUTTER_TOOL_NAMES);
const PRIVATE_QUEST_TOOL_ALLOW_LIST = new Set<string>(PRIVATE_QUEST_TOOL_NAMES);

const COMMAND_CONFIRMATION_TTL_MS = 120_000;
const PRIVATE_QUEST_CONFIRMATION_TTL_MS = 120_000;
const COMMAND_MAX_LENGTH = 1024;
const UNCONDITIONAL_BLOCKED_COMMANDS = new Set([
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

interface PendingCommandConfirmation {
  worldId: string;
  sessionId: string;
  normalizedCommand: string;
  expiresAtMs: number;
}

interface PendingPrivateQuestConfirmation {
  worldId: string;
  sessionId: string;
  questId: string;
  taskId: string;
  definitionHash?: string;
  criteriaFingerprint: string;
  evidenceFingerprint: string;
  expiresAtMs: number;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function computeQuestCriteriaFingerprint(quest: QuestNode, task: QuestTaskInfo): string {
  return sha256Hex(
    JSON.stringify({
      questId: quest.id,
      key: quest.key ?? "",
      title: quest.title,
      subtitle: quest.subtitle ?? "",
      description: quest.description ?? [],
      dependencyMode: quest.dependencyMode,
      dependencies: quest.dependencies,
      taskId: task.id,
      taskType: task.type,
      taskTitle: task.title ?? "",
      itemId: task.itemId ?? null,
      count: task.count ?? task.maxProgress,
      consumeItems: task.consumeItems ?? false,
    })
  );
}

function computeEvidenceFingerprint(evidenceSummary: string[]): string {
  return sha256Hex(JSON.stringify(evidenceSummary));
}

function stripCommandNamespace(token: string): string {
  const lower = token.toLowerCase();
  return lower.startsWith("minecraft:") ? lower.slice("minecraft:".length) : lower;
}

function parseAndValidateCommand(rawCommand: string): {
  normalizedCommand: string;
  rootCommand: string;
  tokens: string[];
  tier: CommandSafetyTier;
} {
  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i]!;
    if (ch === ";" || ch === "\r" || ch === "\n" || ch === "\0") {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        "Command contains forbidden separator or control characters (';', CR, LF, or NUL)."
      );
    }
  }

  const trimmed = rawCommand.trim();
  const normalizedCommand = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
  if (
    normalizedCommand.length === 0 ||
    normalizedCommand.startsWith("/") ||
    /^\s/.test(normalizedCommand) ||
    normalizedCommand.length > COMMAND_MAX_LENGTH
  ) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `Command must be non-empty, <= ${COMMAND_MAX_LENGTH} characters, have at most one leading '/', and no leading whitespace after '/'.`
    );
  }

  const tokens = normalizedCommand.split(/\s+/);
  const rootCommand = stripCommandNamespace(tokens[0] ?? "");
  if (rootCommand.length === 0) {
    throw new AdvisorError("INVALID_ARGUMENT", "Command root must not be empty.");
  }

  if (UNCONDITIONAL_BLOCKED_COMMANDS.has(rootCommand)) {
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
            'Nested execute subcommand must not start with multiple "/" characters.'
          );
        }
        const subRoot = stripCommandNamespace(subToken.replace(/^\/+/, ""));
        if (UNCONDITIONAL_BLOCKED_COMMANDS.has(subRoot)) {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            `Nested execute subcommand "${subRoot}" is unconditionally blocked for private singleplayer safety.`
          );
        }
      }
    }
  }

  const isTier1Safe = (): boolean => {
    switch (rootCommand) {
      case "reload":
        return tokens.length === 1;
      case "seed":
        return tokens.length === 1;
      case "list":
        return tokens.length === 1 || (tokens.length === 2 && tokens[1]!.toLowerCase() === "uuids");
      case "time":
        return tokens.length >= 2 && tokens[1]!.toLowerCase() === "query";
      case "gamerule":
        return tokens.length === 2;
      case "difficulty":
        return tokens.length === 1;
      case "locate":
        return tokens.length >= 2;
      case "tps":
        return tokens.length === 1;
      case "neoforge":
        return tokens.length >= 2 && tokens[1]!.toLowerCase() === "tps";
      default:
        return false;
    }
  };

  return {
    normalizedCommand,
    rootCommand,
    tokens,
    tier: isTier1Safe() ? "safe_whitelist" : "confirmation_required",
  };
}

function buildCommandImpactSummary(
  rootCommand: string,
  normalizedCommand: string
): string {
  switch (rootCommand) {
    case "give":
    case "clear":
    case "enchant":
    case "xp":
    case "experience":
      return `Modifies player inventory or items via "/${normalizedCommand}".`;
    case "setblock":
    case "fill":
    case "clone":
      return `Modifies world blocks via "/${normalizedCommand}".`;
    case "summon":
    case "kill":
    case "tp":
    case "teleport":
    case "effect":
      return `Modifies entities or player state via "/${normalizedCommand}".`;
    case "time":
    case "weather":
    case "gamerule":
    case "difficulty":
    case "gamemode":
    case "setworldspawn":
    case "spawnpoint":
      return `Modifies world rules, environment, or player mode via "/${normalizedCommand}".`;
    default:
      return `Executes world-affecting command "/${normalizedCommand}" in private singleplayer.`;
  }
}

export interface AdvisorServiceOptions {
  enableClientUiTools?: boolean;
  enableCommandTools?: boolean;
  enablePatternOutputterTools?: boolean;
  enablePrivateQuestTools?: boolean;
  regionStore?: RegionStore;
  networkAliasStore?: NetworkAliasStore;
  playLogStore?: PlayLogStore;
  sessionEventsDir?: string | null;
  workspaceDir?: string;
}

function parseAe2NetworkAnchor(networkId: string | undefined): StorageNetworkPos | undefined {
  const match = /^ae2:(.+):(-?\d+),(-?\d+),(-?\d+)$/.exec(networkId ?? "");
  if (!match) return undefined;
  return { dimension: match[1]!, x: Number(match[2]), y: Number(match[3]), z: Number(match[4]) };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validatePreferredRecipes(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      "preferredRecipes must be a plain object mapping itemKey to recipeId."
    );
  }

  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        "preferredRecipes keys must be non-empty strings."
      );
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `preferredRecipes["${key}"] must be a non-empty string.`
      );
    }
    normalized[trimmedKey] = value.trim();
  }
  return normalized;
}

function buildMissingScopeSummary(details: {
  unloadedChunks: number;
  unloadedDirections: string[];
  skippedCandidates: number;
  skippedSources?: Array<{ position: BlockPos3; blockId?: string; skipReason: string }>;
  unverifiedSources: number;
  unverifiedSourceDetails?: Array<{
    sourceId: string;
    position: BlockPos3;
    blockId?: string;
    reason: string;
  }>;
  truncated: boolean;
}): string | undefined {
  const parts: string[] = [];
  if (details.unloadedChunks > 0) {
    const dirText =
      details.unloadedDirections.length > 0
        ? ` (${details.unloadedDirections.join(", ")})`
        : "";
    parts.push(`${details.unloadedChunks} unloaded chunk(s)${dirText}`);
  }
  if (details.skippedCandidates > 0) {
    const examples = (details.skippedSources ?? [])
      .slice(0, 3)
      .map(
        (s) =>
          `${s.blockId ?? "container"}@(${s.position.x},${s.position.y},${s.position.z})[${s.skipReason}]`
      );
    parts.push(
      examples.length > 0
        ? `${details.skippedCandidates} skipped container(s): ${examples.join(", ")}`
        : `${details.skippedCandidates} skipped container(s)`
    );
  }
  if (details.unverifiedSources > 0) {
    const examples = (details.unverifiedSourceDetails ?? [])
      .slice(0, 3)
      .map(
        (u) =>
          `${u.blockId ?? u.sourceId}@(${u.position.x},${u.position.y},${u.position.z})[${u.reason}]`
      );
    parts.push(
      examples.length > 0
        ? `${details.unverifiedSources} unverified source(s): ${examples.join(", ")}`
        : `${details.unverifiedSources} unverified source(s)`
    );
  }
  if (details.truncated) {
    parts.push("scan truncated before completing all batches/candidates");
  }
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function extractUnresolvedRecipes(
  bom: BomResult,
  allRecipes: ReadonlyArray<RecipeRecord>,
  lookupIssues: ReadonlyMap<string, string>,
  queriedItemIds?: ReadonlySet<string>
): UnresolvedRecipeDetail[] {
  const details: UnresolvedRecipeDetail[] = [];
  const seen = new Set<string>();
  const unparsedMatKeys = new Set(
    bom.materials.filter((m) => m.reason === "unparsed_recipe").map((m) => m.itemKey)
  );

  for (const entry of bom.pendingConfirmation) {
    if (entry.startsWith("unparsed:") || entry.startsWith("invalid_output:")) {
      const isInvalidOutput = entry.startsWith("invalid_output:");
      const recipeId = entry.slice(
        isInvalidOutput ? "invalid_output:".length : "unparsed:".length
      );
      const recipe = allRecipes.find((r) => r.recipeId === recipeId);
      const matchedOutput =
        recipe?.outputs.find((o) => unparsedMatKeys.has(makeItemKey(o.itemId, o.componentsKey))) ??
        recipe?.outputs[0];
      const itemKey =
        (matchedOutput
          ? makeItemKey(matchedOutput.itemId, matchedOutput.componentsKey)
          : undefined) ??
        bom.recipeSelections.find(
          (s) => s.preferredRecipeId === recipeId || s.adoptedRecipeId === recipeId
        )?.itemKey ??
        bom.materials.find((m) => m.reason === "unparsed_recipe")?.itemKey ??
        "unknown";
      const reason = isInvalidOutput ? "invalid_output" : "unparsed_recipe";
      const dedupKey = `${reason}:${itemKey}:${recipeId}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      details.push({
        itemKey,
        recipeId,
        reason,
        verificationSteps: [
          `Call recipe_lookup({ itemKey: "${itemKey}" }) to inspect alternative recipes and incomplete/sourceNotes details.`,
          `Verify recipe "${recipeId}" in-game via JEI (optionally bookmark with ui_jei_bookmark) or inspect its machine/KubeJS script.`,
          `Re-run bom_calculate with preferredRecipes: { "${itemKey}": "<verified_recipe_id>" } or stopAtItems: ["${itemKey}"] if externally supplied.`,
        ],
      });
    } else if (entry.startsWith("cycle:")) {
      const itemKey = entry.slice("cycle:".length);
      const sel = bom.recipeSelections.find((s) => s.itemKey === itemKey);
      const fallbackRecipe = allRecipes.find((r) =>
        r.outputs.some((o) => makeItemKey(o.itemId, o.componentsKey) === itemKey)
      );
      const recipeId = sel?.preferredRecipeId ?? fallbackRecipe?.recipeId ?? `cycle:${itemKey}`;
      const dedupKey = `cycle_external:${itemKey}:${recipeId}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      details.push({
        itemKey,
        recipeId,
        reason: "cycle_external",
        verificationSteps: [
          `Call recipe_lookup({ itemKey: "${itemKey}" }) to check non-cyclic production routes.`,
          `Specify a non-cyclic route via preferredRecipes: { "${itemKey}": "<non_cyclic_recipe_id>" } or add "${itemKey}" to stopAtItems if supplied externally.`,
        ],
      });
    }
  }

  const rawKeys = new Set(bom.materials.filter((m) => m.reason === "raw_material").map((m) => m.itemKey));
  const expandedKeys = new Set([...bom.steps.map((s) => s.outputKey), ...bom.materials
    .filter((m) => m.reason !== "automated_stop")
    .map((m) => m.itemKey)]);
  for (const itemKey of expandedKeys) {
    const itemId = itemKey.split("#", 1)[0]!;
    const issue = lookupIssues.get(itemId) ?? (
      rawKeys.has(itemKey) && queriedItemIds && !queriedItemIds.has(itemId)
        ? "This ingredient was outside the recipe routes queried during expansion."
        : undefined
    );
    if (!issue) continue;
    details.push({
      itemKey,
      recipeId: null,
      reason: "recipe_lookup_incomplete",
      verificationSteps: [issue, `Check the production recipes for "${itemId}" in JEI.`],
    });
  }
  for (const material of bom.materials.filter((m) => m.reason === "budget_limit")) {
    if (details.some((detail) => detail.itemKey === material.itemKey)) continue;
    details.push({
      itemKey: material.itemKey,
      recipeId: null,
      reason: "recipe_lookup_incomplete",
      verificationSteps: ["Recipe expansion reached its step limit. Check this item in JEI or analyze it separately."],
    });
  }
  return details;
}

export class AdvisorService {
  private readonly dataSource: GameDataSource;
  private readonly preferenceStore?: RecipePreferenceStore;
  private readonly regionStore: RegionStore;
  private readonly networkAliasStore: NetworkAliasStore;
  private readonly playLogStore: PlayLogStore;
  private readonly enableClientUiTools: boolean;
  private readonly enableCommandTools: boolean;
  private readonly enablePatternOutputterTools: boolean;
  private readonly enablePrivateQuestTools: boolean;
  private readonly pendingCommandConfirmations = new Map<string, PendingCommandConfirmation>();
  private readonly pendingPrivateQuestConfirmations = new Map<string, PendingPrivateQuestConfirmation>();
  private readonly questSnapshots = new Map<
    string,
    { baseline: Map<string, PlayLogQuestItem>; latest: Map<string, PlayLogQuestItem>; teamId: string; teamName: string; totalQuestCount: number }
  >();
  private lastKnownWorld: {
    world: WorldIdentity;
    sessionId: string;
    dataRevision: number;
    sessionsDir?: string;
  } | null = null;

  constructor(
    dataSource: GameDataSource,
    preferenceStore?: RecipePreferenceStore,
    options?: AdvisorServiceOptions
  ) {
    this.dataSource = dataSource;
    this.preferenceStore = preferenceStore;
    this.regionStore =
      options?.regionStore ??
      new RegionStore(options?.workspaceDir ? { baseDir: options.workspaceDir } : undefined);
    this.networkAliasStore =
      options?.networkAliasStore ??
      new NetworkAliasStore(options?.workspaceDir ? { baseDir: options.workspaceDir } : undefined);
    if (options?.playLogStore) {
      this.playLogStore = options.playLogStore;
    } else if (dataSource.kind === "mock" && !options?.workspaceDir) {
      this.playLogStore = new PlayLogStore({
        inMemory: true,
        sessionEventsDir: options?.sessionEventsDir ?? null,
      });
    } else {
      this.playLogStore = new PlayLogStore({
        ...(options?.workspaceDir ? { baseDir: options.workspaceDir } : {}),
        ...(options?.sessionEventsDir !== undefined
          ? { sessionEventsDir: options.sessionEventsDir }
          : {}),
      });
    }
    this.enableClientUiTools = options?.enableClientUiTools ?? false;
    this.enableCommandTools = options?.enableCommandTools ?? false;
    this.enablePatternOutputterTools = options?.enablePatternOutputterTools ?? false;
    this.enablePrivateQuestTools = options?.enablePrivateQuestTools ?? false;
  }

  getRegionStore(): RegionStore {
    return this.regionStore;
  }

  getNetworkAliasStore(): NetworkAliasStore {
    return this.networkAliasStore;
  }

  getPlayLogStore(): PlayLogStore {
    return this.playLogStore;
  }

  getLastKnownWorld(): {
    world: WorldIdentity;
    sessionId: string;
    dataRevision: number;
    sessionsDir?: string;
  } | null {
    return this.lastKnownWorld
      ? {
          world: structuredClone(this.lastKnownWorld.world),
          sessionId: this.lastKnownWorld.sessionId,
          dataRevision: this.lastKnownWorld.dataRevision,
          ...(this.lastKnownWorld.sessionsDir ? { sessionsDir: this.lastKnownWorld.sessionsDir } : {}),
        }
      : null;
  }

  private rememberActiveWorld(verified: DataEnvelope<PackProfile>): void {
    const sessionsDir = verified.data.activeSession?.sessionsDir;
    this.lastKnownWorld = {
      world: structuredClone(verified.data.world),
      sessionId: verified.sessionId,
      dataRevision: verified.dataRevision,
      ...(sessionsDir ? { sessionsDir } : {}),
    };
    if (sessionsDir) {
      this.playLogStore.registerDiscoveredSessionsDir(sessionsDir);
    }
  }

  private resolveOfflinePlayLogWorld(requestedWorldId?: string): {
    world: WorldIdentity;
    worldId: string;
    sessionId: string;
    dataRevision: number;
    sessionsDir?: string;
  } | null {
    const trimmed = requestedWorldId?.trim();
    if (trimmed) {
      if (this.lastKnownWorld && computeWorkspaceId(this.lastKnownWorld.world) === trimmed) {
        return {
          world: structuredClone(this.lastKnownWorld.world),
          worldId: trimmed,
          sessionId: this.lastKnownWorld.sessionId,
          dataRevision: this.lastKnownWorld.dataRevision,
          ...(this.lastKnownWorld.sessionsDir ? { sessionsDir: this.lastKnownWorld.sessionsDir } : {}),
        };
      }
      const resolved = this.playLogStore.resolveKnownWorldById(
        trimmed,
        this.lastKnownWorld?.sessionsDir
      );
      if (!resolved) return null;
      return {
        world: resolved,
        worldId: trimmed,
        sessionId: "offline",
        dataRevision: 0,
        ...(this.lastKnownWorld?.sessionsDir ? { sessionsDir: this.lastKnownWorld.sessionsDir } : {}),
      };
    }
    if (!this.lastKnownWorld) return null;
    return {
      world: structuredClone(this.lastKnownWorld.world),
      worldId: computeWorkspaceId(this.lastKnownWorld.world),
      sessionId: this.lastKnownWorld.sessionId,
      dataRevision: this.lastKnownWorld.dataRevision,
      ...(this.lastKnownWorld.sessionsDir ? { sessionsDir: this.lastKnownWorld.sessionsDir } : {}),
    };
  }

  async ingestBridgeSessionEvent(
    world: WorldIdentity,
    event: BridgeSessionEventFile,
    activeSessionId?: string
  ): Promise<{ changed: boolean; newlyPending: PlayLogSessionRecord | null }> {
    return this.playLogStore.ingestEvent(world, event, activeSessionId);
  }

  /**
   * Background poll strictly for confirmed ended_normal / openedToLan events.
   * Never uses a cached active sessionId to infer abnormal_exit for another session.
   */
  async pollSessionEventsForWorld(
    world: WorldIdentity,
    overrideSessionsDir?: string | null
  ): Promise<PlayLogSessionRecord[]> {
    const res = await this.playLogStore.pollEndedSessionEvents(world, {
      overrideSessionEventsDir: overrideSessionsDir ?? this.lastKnownWorld?.sessionsDir,
    });
    return res.newlyPending;
  }

  private recordQuestSnapshotForPlayLog(
    worldId: string,
    sessionId: string,
    progress: QuestProgress
  ): void {
    const key = `${worldId}:${sessionId}`;
    const completed = new Map<string, PlayLogQuestItem>();
    for (const node of progress.nodes) {
      if (node.completed) {
        completed.set(node.id, { id: node.id, title: node.title, chapter: node.chapter });
      }
    }
    const existing = this.questSnapshots.get(key);
    if (!existing) {
      this.questSnapshots.set(key, {
        baseline: new Map(completed),
        latest: completed,
        teamId: progress.teamId,
        teamName: progress.teamName,
        totalQuestCount: progress.nodes.length,
      });
      return;
    }
    existing.latest = completed;
    existing.teamId = progress.teamId;
    existing.teamName = progress.teamName;
    existing.totalQuestCount = progress.nodes.length;
  }

  private buildFallbackQuestProgress(
    worldId: string,
    sessionId: string
  ): PlayLogQuestProgress | undefined {
    const snap = this.questSnapshots.get(`${worldId}:${sessionId}`);
    if (!snap) return undefined;
    const newlyCompleted: PlayLogQuestItem[] = [];
    const reopened: PlayLogQuestItem[] = [];
    for (const [id, item] of snap.latest.entries()) {
      if (!snap.baseline.has(id)) newlyCompleted.push(item);
    }
    for (const [id, item] of snap.baseline.entries()) {
      if (!snap.latest.has(id)) reopened.push(item);
    }
    return {
      available: true,
      teamId: snap.teamId,
      teamName: snap.teamName,
      newlyCompleted,
      ...(reopened.length > 0 ? { reopened } : {}),
      totalCompletedCount: snap.latest.size,
      totalQuestCount: snap.totalQuestCount,
    };
  }

  getAvailableToolNames(): ExposedToolName[] {
    const names: ExposedToolName[] = [
      ...READ_ONLY_TOOL_NAMES,
      ...LOCAL_ARCHIVE_TOOL_NAMES,
    ];
    if (this.enableClientUiTools) {
      names.push(...CLIENT_UI_TOOL_NAMES);
    }
    if (this.enableCommandTools) {
      names.push(...COMMAND_TOOL_NAMES);
    }
    if (this.enablePatternOutputterTools) {
      names.push(...PATTERN_OUTPUTTER_TOOL_NAMES);
    }
    if (this.enablePrivateQuestTools) {
      names.push(...PRIVATE_QUEST_TOOL_NAMES);
    }
    return names;
  }

  isToolAllowed(name: string): name is ExposedToolName {
    if (TOOL_ALLOW_LIST.has(name)) return true;
    if (this.enableClientUiTools && UI_TOOL_ALLOW_LIST.has(name)) return true;
    if (this.enableCommandTools && COMMAND_TOOL_ALLOW_LIST.has(name)) return true;
    if (this.enablePatternOutputterTools && PATTERN_OUTPUTTER_TOOL_ALLOW_LIST.has(name)) return true;
    return this.enablePrivateQuestTools && PRIVATE_QUEST_TOOL_ALLOW_LIST.has(name);
  }

  assertToolAllowed(name: string): asserts name is ExposedToolName {
    if (!this.isToolAllowed(name)) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        `Tool "${name}" is not in the enabled tool allow-list.`
      );
    }
  }

  private assertEnvelopeMatches(actual: EnvelopeMeta, expected: EnvelopeMeta, context: string): void {
    if (
      actual.worldId !== expected.worldId ||
      actual.sessionId !== expected.sessionId ||
      actual.dataRevision !== expected.dataRevision
    ) {
      throw new AdvisorError(
        "SESSION_EXPIRED",
        `Active world, session, or dataRevision changed ${context}.`,
        {
          activeWorldId: actual.worldId,
          activeSessionId: actual.sessionId,
          currentDataRevision: actual.dataRevision,
          expectedWorldId: expected.worldId,
          expectedSessionId: expected.sessionId,
          expectedDataRevision: expected.dataRevision,
        }
      );
    }
  }

  private async verifyActiveEnvelope<T extends EnvelopeMeta>(envelope: T, context: string): Promise<T> {
    const current = await this.dataSource.getProfile(envelope.sessionId);
    this.assertEnvelopeMatches(current, envelope, context);
    return envelope;
  }

  async packGetProfile(sessionId?: string): Promise<DataEnvelope<PackProfile>> {
    if (sessionId !== undefined && typeof sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    const profile = await this.dataSource.getProfile(sessionId);
    const verified = await this.verifyActiveEnvelope(profile, "before returning pack profile");
    this.rememberActiveWorld(verified);
    try {
      const synced = await this.playLogStore.syncWorldSession(
        verified.data.world,
        verified.sessionId,
        {
          dataRevision: verified.dataRevision,
          liveSession: verified.data.activeSession,
          nowIso: verified.sampledAt,
          mode: "live_verify",
        }
      );
      return {
        ...verified,
        data: {
          ...verified.data,
          playLog: synced.summary,
        },
      };
    } catch {
      // Do not block core profile discovery if playlog.json is unreadable or corrupt;
      // playlog_list / playlog_edit will surface CORRUPT_DATA explicitly.
      return verified;
    }
  }

  async worldGetPlayerContext(sessionId?: string): Promise<DataEnvelope<PlayerContext>> {
    if (sessionId !== undefined && typeof sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    const context = await this.dataSource.getPlayerContext(sessionId);
    return this.verifyActiveEnvelope(context, "before returning player context");
  }

  async worldInspectBlock(input?: BlockInspectInput): Promise<DataEnvelope<BlockInspectResult>> {
    if (input !== undefined && !isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "world_inspect_block input must be a plain object.");
    }
    const raw = input ?? {};
    if (raw.sessionId !== undefined && typeof raw.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (
      raw.dimension !== undefined &&
      (typeof raw.dimension !== "string" || raw.dimension.trim().length === 0)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "dimension must be a non-empty string.");
    }
    if (
      raw.expectedBlockId !== undefined &&
      (typeof raw.expectedBlockId !== "string" || raw.expectedBlockId.trim().length === 0)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "expectedBlockId must be a non-empty string.");
    }
    const hasX = raw.x !== undefined;
    const hasY = raw.y !== undefined;
    const hasZ = raw.z !== undefined;
    if (hasX || hasY || hasZ) {
      if (!hasX || !hasY || !hasZ) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          "x, y, and z must all be provided together, or all omitted for crosshair inspection."
        );
      }
      for (const [axis, value] of [
        ["x", raw.x],
        ["y", raw.y],
        ["z", raw.z],
      ] as const) {
        if (typeof value !== "number" || !Number.isInteger(value)) {
          throw new AdvisorError("INVALID_ARGUMENT", `${axis} must be an integer.`);
        }
      }
    }
    if (!this.dataSource.inspectBlock) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "The active data source does not support block inspection (world.inspect_block)."
      );
    }

    const normalized: BlockInspectInput = {
      ...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
      ...(hasX ? { x: raw.x as number, y: raw.y as number, z: raw.z as number } : {}),
      ...(raw.dimension !== undefined ? { dimension: raw.dimension.trim() } : {}),
      ...(raw.expectedBlockId !== undefined ? { expectedBlockId: raw.expectedBlockId.trim() } : {}),
    };
    const result = await this.dataSource.inspectBlock(normalized);
    return this.verifyActiveEnvelope(result, "before returning block inspection");
  }

  async recipeLookup(input: RecipeQueryInput): Promise<DataEnvelope<RecipeQueryResult>> {
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "recipe_lookup input must be a plain object.");
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (input.itemKey !== undefined && typeof input.itemKey !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "itemKey must be a string.");
    }
    if (input.cursor !== undefined && typeof input.cursor !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "cursor must be a string.");
    }
    if (
      input.dataRevision !== undefined &&
      (typeof input.dataRevision !== "number" || !Number.isInteger(input.dataRevision) || input.dataRevision < 0)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "dataRevision must be a non-negative integer.");
    }
    if (
      input.limit !== undefined &&
      (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit <= 0)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "limit must be a positive integer.");
    }
    const result = await this.dataSource.queryRecipes(input);
    return this.verifyActiveEnvelope(result, "before returning recipes");
  }

  /**
   * Shared inventory selection, capability check, region resolution, and deduplication
   * pipeline used by both storage_get_inventory and bom_calculate.
   */
  async resolveScopedInventory(params: {
    scope?: string;
    scopeFieldName?: string;
    sessionId?: string;
    options?: InventoryQueryOptions;
    existingProfile?: DataEnvelope<PackProfile>;
    drainNetworkPages?: boolean;
    verifyProfileContext?: string;
  }): Promise<{
    profile: DataEnvelope<PackProfile>;
    scope: KnownInventoryScope | undefined;
    resolvedOptions: InventoryQueryOptions;
    snapshot: DataEnvelope<InventorySnapshot>;
  }> {
    const validated = validateScopedInventoryOptions({
      scope: params.scope,
      scopeFieldName: params.scopeFieldName,
      regionIds: params.options?.regionIds,
      includePlayer: params.options?.includePlayer,
      networkIds: params.options?.networkIds,
      includeNetworks: params.options?.includeNetworks,
    });
    const normalizedOptions: InventoryReadOptions = normalizeQueryOptionsForScope(params.options ?? {});
    if (validated.regionIds !== undefined) {
      normalizedOptions.regionIds = validated.regionIds;
    }

    const profile = params.existingProfile ?? (await this.dataSource.getProfile(params.sessionId));
    let expectedRegionsRevision: number | undefined;

    if (validated.scope === "ae2_network" || validated.scope === "storage_network") {
      if (params.drainNetworkPages) normalizedOptions.drainNetworkPages = true;
      const hasStorageCap =
        profile.data.capabilities.includes("storage.ae2") ||
        profile.data.capabilities.includes("storage.rs");
      if (!hasStorageCap) {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          `Inventory scope "${validated.scope}" is not supported by the active data source ("storage.ae2" / "storage.rs" missing).`,
          { requestedScope: validated.scope, requiredCapability: "storage.ae2" }
        );
      }
    }

    if (validated.includeNetworks === true) {
      const hasStorageCap =
        profile.data.capabilities.includes("storage.ae2") ||
        profile.data.capabilities.includes("storage.rs");
      if (!hasStorageCap || typeof this.dataSource.readNetworkInventory !== "function") {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          'includeNetworks=true requires an active storage network bridge ("storage.ae2" / "storage.rs").',
          { requiredCapability: "storage.ae2" }
        );
      }
    }

    if (validated.scope === "regions") {
      // Check "storage.regions" capability BEFORE requiring non-empty regionIds so legacy AIM / v0.3 Bridge
      // still fail deterministically with CAPABILITY_UNAVAILABLE.
      if (!profile.data.capabilities.includes("storage.regions")) {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          'Inventory scope "regions" is not supported by the active data source ("storage.regions" capability missing).',
          {
            requestedScope: "regions",
            requiredCapability: "storage.regions",
          }
        );
      }

      if (!normalizedOptions.regionIds || normalizedOptions.regionIds.length === 0) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          'regionIds must be a non-empty array of region IDs when scope / inventoryScope is "regions".'
        );
      }

      const listed = this.regionStore.list(profile.data.world);
      expectedRegionsRevision = listed.revision;
      const byId = new Map(listed.regions.map((r) => [r.id, r]));
      const resolvedRecords = normalizedOptions.regionIds.map((id) => {
        const found = byId.get(id);
        if (!found) {
          throw new AdvisorError("NOT_FOUND", `Region "${id}" was not found in active world.`);
        }
        return found;
      });

      const dimensions = new Set(resolvedRecords.map((r) => r.dimension));
      if (dimensions.size > 1) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          `All regionIds in a single query must share one dimension (found: ${[...dimensions].join(", ")}).`,
          {
            reason: "cross_dimension_regions",
            dimensions: [...dimensions],
          }
        );
      }

      normalizedOptions.regionsRevision = listed.revision;
      normalizedOptions.resolvedRegions = resolvedRecords.map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        dimension: r.dimension,
        geometry: r.geometry,
        ...(r.color ? { color: r.color } : {}),
      }));
    }

    const hasOptions = Object.keys(normalizedOptions).length > 0;
    const effectiveSessionId = params.existingProfile ? profile.sessionId : params.sessionId;
    const snapshot = hasOptions
      ? await this.dataSource.getInventory(validated.scope, effectiveSessionId, normalizedOptions)
      : await this.dataSource.getInventory(validated.scope, effectiveSessionId);

    this.assertEnvelopeMatches(snapshot, profile, params.verifyProfileContext ?? "while reading scoped inventory");

    // M11.2 / M11.3: When includeNetworks=true is combined with physical scopes (regions / nearby),
    // fetch AE2/RS network cached inventory and apply tiered Storage Bus deduplication.
    if (
      validated.includeNetworks === true &&
      validated.scope !== "ae2_network" &&
      validated.scope !== "storage_network" &&
      typeof this.dataSource.readNetworkInventory === "function"
    ) {
      const networkInput: NetworkInventoryBridgeInput = {
        sessionId: profile.sessionId,
        ...(normalizedOptions.networkIds ? { networkIds: normalizedOptions.networkIds } : {}),
        ...(normalizedOptions.itemId ? { itemId: normalizedOptions.itemId } : {}),
        ...(normalizedOptions.componentsKey ? { componentsKey: normalizedOptions.componentsKey } : {}),
        ...(normalizedOptions.query ? { query: normalizedOptions.query } : {}),
        ...(normalizedOptions.resolvedRegions ? { regions: normalizedOptions.resolvedRegions } : {}),
      };
      const netEnv = await readAllNetworkInventoryPages((page, limit) =>
        this.dataSource.readNetworkInventory!({ ...networkInput, page, limit })
      );
      this.assertEnvelopeMatches(
        netEnv,
        profile,
        params.verifyProfileContext ?? "while combining storage network inventory"
      );
      const netData = netEnv.data;
      const details = snapshot.data.regions ?? snapshot.data.nearby;
      const physicalSources = details?.sources ?? [];
      const proxySources = details?.proxySources ?? [];
      const dimension = snapshot.data.regions?.regions[0]?.dimension ?? snapshot.data.nearby?.bounds.dimension;

      const dedup = deduplicateNetworkAndContainerSources({
        dimension,
        physicalSources,
        proxySources,
        networks: netData.networks,
      });

      const playerItems = details?.playerItems;
      const combinedItems = mergeItemStacks(
        dedup.deduplicatedPhysicalItems,
        netData.items,
        validated.includePlayer === true ? playerItems : undefined
      );

      const networkIncompleteReasons = networkInventoryIncompleteReasons(netData);

      const existingReasons = buildOmittedScopeReasons(
        snapshot.data.omittedScopes,
        snapshot.data.omittedScopeReasons
      ).filter((r) => r.scope !== "ae2_network");

      if (networkIncompleteReasons.length > 0) {
        existingReasons.push({
          scope: "ae2_network",
          reason: networkIncompleteReasons.join(" "),
        });
      }
      const physicalCoverage = details?.coverage;
      const physicalIncomplete = !physicalCoverage?.completeWithinScope || physicalCoverage.truncated ||
        details?.hasMoreBatches || details?.pagination.hasMorePages ||
        (validated.includePlayer === true && playerItems === undefined);
      if (details?.pagination.hasMorePages) {
        existingReasons.push({ scope: snapshot.data.scope, reason: "Only the requested page of physical containers was read." });
      }
      if (dedup.overlapReport.hasPotentialControllerOverlap) {
        existingReasons.push({
          scope: "potential_controller_overlap",
          reason:
            "One or more ME Storage Buses target a proxy/drawer controller; physical containers and ME network inventory are kept separate to avoid blind double-counting.",
        });
      }

      const networkDetails: NetworkInventoryDetails = {
        networkKind: netData.networkKind,
        networkIds: netData.networks.map((n) => n.networkId),
        networks: netData.networks,
        items: netData.items,
        fluids: netData.fluids,
        otherStacksSummary: netData.otherStacksSummary,
        pagination: netData.pagination,
        coverage: netData.coverage,
        ...(netData.stats ? { stats: netData.stats } : {}),
      };

      snapshot.data = {
        ...snapshot.data,
        items: combinedItems,
        fluids: netData.fluids,
        otherStacksSummary: netData.otherStacksSummary,
        omittedScopes: existingReasons.map((r) => r.scope),
        omittedScopeReasons: existingReasons,
        complete: !physicalIncomplete && networkIncompleteReasons.length === 0 &&
          !dedup.overlapReport.hasPotentialControllerOverlap,
        network: networkDetails,
        overlapReport: dedup.overlapReport,
      };
    }

    if (!params.existingProfile) {
      await this.verifyActiveEnvelope(snapshot, params.verifyProfileContext ?? "before returning inventory snapshot");
    }

    if (expectedRegionsRevision !== undefined) {
      const postList = this.regionStore.list(profile.data.world);
      if (postList.revision !== expectedRegionsRevision) {
        throw new AdvisorError(
          "CONFLICT",
          `Regions archive revision changed during scan (${expectedRegionsRevision} -> ${postList.revision}); retry query.`,
          {
            reason: "revision_conflict",
            expectedRevision: expectedRegionsRevision,
            currentRevision: postList.revision,
            worldId: profile.worldId,
          }
        );
      }
    }

    return {
      profile,
      scope: validated.scope,
      resolvedOptions: normalizedOptions,
      snapshot,
    };
  }

  async storageGetInventory(
    scopeOrInput?: string | InventoryQueryInput,
    sessionId?: string
  ): Promise<DataEnvelope<InventorySnapshot>> {
    let rawScope: string | undefined;
    let rawSessionId: string | undefined;
    let rawOptions: InventoryQueryOptions = {};

    if (scopeOrInput !== undefined && typeof scopeOrInput !== "string") {
      if (!isPlainObject(scopeOrInput)) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          "storage_get_inventory input must be a scope string or plain object."
        );
      }
      rawScope = scopeOrInput.scope as string | undefined;
      rawSessionId = scopeOrInput.sessionId as string | undefined;
      rawOptions = scopeOrInput;
    } else {
      rawScope = scopeOrInput;
      rawSessionId = sessionId;
    }

    if (rawSessionId !== undefined && typeof rawSessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }

    const { snapshot } = await this.resolveScopedInventory({
      scope: rawScope,
      scopeFieldName: "scope",
      sessionId: rawSessionId,
      options: rawOptions,
      verifyProfileContext: "before returning inventory snapshot",
    });
    return snapshot;
  }

  async questPlanPath(input?: QuestPlanInput | string): Promise<DataEnvelope<QuestPlanResult>> {
    let normalized: QuestPlanInput;
    if (input === undefined) {
      normalized = {};
    } else if (typeof input === "string") {
      normalized = { sessionId: input };
    } else if (isPlainObject(input)) {
      normalized = input as QuestPlanInput;
    } else {
      throw new AdvisorError("INVALID_ARGUMENT", "quest_plan_path input must be a plain object or sessionId string.");
    }

    if (normalized.sessionId !== undefined && typeof normalized.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (
      normalized.targetQuestId !== undefined &&
      (typeof normalized.targetQuestId !== "string" || normalized.targetQuestId.trim().length === 0)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "targetQuestId must be a non-empty string.");
    }
    if (
      normalized.chapter !== undefined &&
      (typeof normalized.chapter !== "string" || normalized.chapter.trim().length === 0)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "chapter must be a non-empty string.");
    }
    if (normalized.frontierOnly !== undefined && typeof normalized.frontierOnly !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "frontierOnly must be a boolean.");
    }
    if (normalized.privateOnly !== undefined && typeof normalized.privateOnly !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "privateOnly must be a boolean.");
    }

    const progress = await this.dataSource.getQuestProgress(normalized.sessionId);
    await this.verifyActiveEnvelope(progress, "before returning quest path");
    this.recordQuestSnapshotForPlayLog(progress.worldId, progress.sessionId, progress.data);
    const allNodes = progress.data.nodes;
    let filtered = allNodes;
    const appliedFilters: QuestPlanFilters = {};

    if (normalized.targetQuestId !== undefined) {
      const trimmedTarget = normalized.targetQuestId.trim();
      appliedFilters.targetQuestId = trimmedTarget;

      const nodeMap = new Map<string, QuestNode>(allNodes.map((node) => [node.id, node]));
      if (!nodeMap.has(trimmedTarget)) {
        throw new AdvisorError("NOT_FOUND", `Quest "${trimmedTarget}" was not found.`);
      }

      const closureIds = new Set<string>();
      const stack = [trimmedTarget];
      while (stack.length > 0) {
        const currentId = stack.pop()!;
        if (closureIds.has(currentId)) continue;
        closureIds.add(currentId);
        const node = nodeMap.get(currentId);
        if (!node) continue;
        for (const depId of node.dependencies) {
          if (!closureIds.has(depId)) {
            stack.push(depId);
          }
        }
      }

      filtered = filtered.filter((node) => closureIds.has(node.id));
    }

    if (normalized.chapter !== undefined) {
      const trimmedChapter = normalized.chapter.trim();
      appliedFilters.chapter = trimmedChapter;
      filtered = filtered.filter((node) => node.chapter.trim() === trimmedChapter);
    }

    if (normalized.frontierOnly !== undefined) {
      appliedFilters.frontierOnly = normalized.frontierOnly;
      if (normalized.frontierOnly === true) {
        filtered = filtered.filter((node) => node.unlocked && !node.completed);
      }
    }

    if (normalized.privateOnly !== undefined) {
      appliedFilters.privateOnly = normalized.privateOnly;
      if (normalized.privateOnly === true) {
        filtered = filtered.filter((node) => node.isPrivate === true);
      }
    }

    return {
      worldId: progress.worldId,
      sessionId: progress.sessionId,
      dataRevision: progress.dataRevision,
      source: progress.source,
      sampledAt: progress.sampledAt,
      data: {
        teamId: progress.data.teamId,
        teamName: progress.data.teamName,
        ...(progress.data.privateChapterId !== undefined
          ? { privateChapterId: progress.data.privateChapterId }
          : {}),
        ...(progress.data.privateChapterTitle !== undefined
          ? { privateChapterTitle: progress.data.privateChapterTitle }
          : {}),
        ...(progress.data.privateChapterError !== undefined
          ? { privateChapterError: progress.data.privateChapterError }
          : {}),
        nodes: filtered,
        totalNodeCount: allNodes.length,
        appliedFilters,
      },
    };
  }

  async questPrivateManage(
    input: PrivateQuestManageInput
  ): Promise<DataEnvelope<PrivateQuestManageResult>> {
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "quest_private_manage input must be a plain object.");
    }
    const action = input.action as PrivateQuestManageAction;
    if (
      action !== "get" &&
      action !== "upsert" &&
      action !== "remove" &&
      action !== "complete_checkmark"
    ) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        'action must be one of "get", "upsert", "remove", or "complete_checkmark".'
      );
    }

    const profile = await this.dataSource.getProfile(input.sessionId);
    if (!profile.data.world.isSingleplayer || profile.data.world.openToLan) {
      throw new AdvisorError(
        "NOT_SINGLEPLAYER",
        "Private FTB Quests management is only available in a private singleplayer world."
      );
    }
    if (
      !profile.data.capabilities.includes("quests.progress") ||
      !profile.data.capabilities.includes("quests.private") ||
      !this.dataSource.privateQuestAction
    ) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "FTB Quests private chapter capability (quests.private) is unavailable. Install FTB Quests and the latest MineAgent Bridge, or provide planning steps in chat instead."
      );
    }

    if (action === "get") {
      const res = await this.dataSource.privateQuestAction({
        action: "get",
        sessionId: profile.sessionId,
        locale: input.locale,
      });
      await this.verifyActiveEnvelope(res, "before returning private quests");
      return {
        ...res,
        data: { ...res.data, status: "ok", applied: false },
      };
    }

    if (action === "upsert") {
      const validatedQuests = validatePrivateQuestUpserts(input.quests);
      const res = await this.dataSource.privateQuestAction({
        action: "upsert",
        sessionId: profile.sessionId,
        locale: input.locale,
        chapterTitle:
          typeof input.chapterTitle === "string" && input.chapterTitle.trim().length > 0
            ? input.chapterTitle.trim()
            : undefined,
        quests: validatedQuests,
      });
      await this.verifyActiveEnvelope(res, "after updating private quests");
      return {
        ...res,
        data: {
          ...res.data,
          status: "ok",
          applied: (res.data.results ?? []).some((r) => r.status !== "unchanged"),
        },
      };
    }

    if (action === "remove") {
      const questId = typeof input.questId === "string" ? input.questId.trim() : "";
      const questKey = typeof input.questKey === "string" ? input.questKey.trim() : "";
      if (!questId && !questKey) {
        throw new AdvisorError("INVALID_ARGUMENT", "questId or questKey is required for action=remove.");
      }
      const res = await this.dataSource.privateQuestAction({
        action: "remove",
        sessionId: profile.sessionId,
        locale: input.locale,
        ...(questId ? { questId } : {}),
        ...(questKey ? { questKey } : {}),
      });
      await this.verifyActiveEnvelope(res, "after removing private quest");
      return {
        ...res,
        data: { ...res.data, status: "ok", applied: true },
      };
    }

    // action === "complete_checkmark": strict evidence + two-step single-use confirmation gate + readback verification.
    const questId = typeof input.questId === "string" ? input.questId.trim() : "";
    if (!questId) {
      throw new AdvisorError("INVALID_ARGUMENT", "questId is required for action=complete_checkmark.");
    }
    const requestedTaskId =
      typeof input.taskId === "string" && input.taskId.trim().length > 0
        ? input.taskId.trim()
        : undefined;
    const evidenceSummary = normalizeStringList(input.evidenceSummary, "evidenceSummary");
    const unverifiedChecks = normalizeStringList(input.unverifiedChecks, "unverifiedChecks");
    const playerConfirmed = input.playerConfirmed === true;
    const providedToken =
      typeof input.confirmationToken === "string" && input.confirmationToken.trim().length > 0
        ? input.confirmationToken.trim()
        : undefined;

    const current = await this.dataSource.privateQuestAction({
      action: "get",
      sessionId: profile.sessionId,
      locale: input.locale,
    });
    await this.verifyActiveEnvelope(current, "before checking private quest checkmark target");

    const targetQuest = current.data.quests.find((q) => q.id === questId && q.isPrivate !== false);
    if (!targetQuest) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `Quest "${questId}" is not in the current save's MineAgent private chapter. Only private chapter Checkmark tasks may be completed with agent assistance.`
      );
    }

    const allTasks = targetQuest.tasks ?? [];
    let targetTask = requestedTaskId ? allTasks.find((t) => t.id === requestedTaskId) : undefined;
    if (requestedTaskId && !targetTask) {
      throw new AdvisorError("NOT_FOUND", `Task "${requestedTaskId}" was not found on quest "${questId}".`);
    }
    if (!targetTask) {
      const checkmarks = allTasks.filter((t) => t.type === "checkmark");
      if (checkmarks.length === 0) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          `Quest "${questId}" has no Checkmark task. Item or other automatic tasks must be completed natively by FTB Quests.`
        );
      }
      if (checkmarks.length > 1) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          `Quest "${questId}" has multiple Checkmark tasks; specify taskId explicitly.`
        );
      }
      targetTask = checkmarks[0]!;
    }
    if (targetTask.type !== "checkmark") {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `Task "${targetTask.id}" is type "${targetTask.type}"; only "checkmark" tasks support assisted completion.`
      );
    }

    if (targetTask.completed) {
      return {
        ...current,
        data: {
          ...current.data,
          status: "already_completed",
          applied: false,
          requiresConfirmation: false,
          verifiedByReadback: true,
          targetQuest,
          targetTaskId: targetTask.id,
          evidenceSummary,
          unverifiedChecks,
          readback: {
            questId: targetQuest.id,
            taskId: targetTask.id,
            taskCompleted: true,
            questCompleted: targetQuest.completed,
            progress: targetTask.progress,
            completedAt: null,
          },
          note: "该 Checkmark 任务在 FTB Quests 中已是完成状态，未做重复修改。",
        },
      };
    }

    if (targetQuest.blockedByMissingRefs === true || targetTask.missingItem === true) {
      throw new AdvisorError(
        "CONFLICT",
        "目标任务存在缺失前置或缺失物品定义，当前已锁定，请先修复任务定义后再验收。"
      );
    }

    if (!targetQuest.unlocked) {
      throw new AdvisorError(
        "CONFLICT",
        `Quest "${questId}" prerequisites are not yet complete; cannot complete checkmark task.`
      );
    }

    if (evidenceSummary.length === 0 || unverifiedChecks.length > 0) {
      return {
        ...current,
        data: {
          ...current.data,
          status: "insufficient_evidence",
          applied: false,
          requiresConfirmation: false,
          targetQuest,
          targetTaskId: targetTask.id,
          evidenceSummary,
          unverifiedChecks,
          note: "证据不足或仍有未核实的验收条件，未修改 FTB 任务进度。请继续取证，或由玩家在 FTB Quests 中自行勾选。",
        },
      };
    }

    const currentCriteriaFingerprint = computeQuestCriteriaFingerprint(targetQuest, targetTask);
    const currentEvidenceFingerprint = computeEvidenceFingerprint(evidenceSummary);
    const currentDefinitionHash = targetQuest.definitionHash;

    this.pruneExpiredPrivateQuestConfirmations();
    if (!playerConfirmed || !providedToken) {
      const token = randomUUID();
      this.pendingPrivateQuestConfirmations.set(token, {
        worldId: current.worldId,
        sessionId: current.sessionId,
        questId: targetQuest.id,
        taskId: targetTask.id,
        ...(currentDefinitionHash ? { definitionHash: currentDefinitionHash } : {}),
        criteriaFingerprint: currentCriteriaFingerprint,
        evidenceFingerprint: currentEvidenceFingerprint,
        expiresAtMs: Date.now() + PRIVATE_QUEST_CONFIRMATION_TTL_MS,
      });
      return {
        ...current,
        data: {
          ...current.data,
          status: "confirmation_required",
          applied: false,
          requiresConfirmation: true,
          confirmationToken: token,
          targetQuest,
          targetTaskId: targetTask.id,
          evidenceSummary,
          unverifiedChecks: [],
          note: `已核实全部验收条件。请向玩家展示证据并取得明确同意后，携带 playerConfirmed=true 与 confirmationToken 对任务 "${targetQuest.title}" (${targetQuest.id}) 执行代勾。`,
        },
      };
    }

    const pending = this.pendingPrivateQuestConfirmations.get(providedToken);
    if (!pending) {
      throw new AdvisorError(
        "CONFLICT",
        "confirmationToken is invalid, expired, or already used. Re-request confirmation first."
      );
    }
    if (pending.expiresAtMs <= Date.now()) {
      this.pendingPrivateQuestConfirmations.delete(providedToken);
      throw new AdvisorError("CONFLICT", "confirmationToken has expired. Re-request confirmation first.");
    }
    if (pending.worldId !== current.worldId || pending.sessionId !== current.sessionId) {
      this.pendingPrivateQuestConfirmations.delete(providedToken);
      throw new AdvisorError(
        "SESSION_EXPIRED",
        "confirmationToken belongs to a different world or session; confirmation invalidated."
      );
    }
    if (pending.questId !== targetQuest.id || pending.taskId !== targetTask.id) {
      throw new AdvisorError(
        "CONFLICT",
        "confirmationToken does not match the requested questId/taskId."
      );
    }
    if (
      pending.criteriaFingerprint !== currentCriteriaFingerprint ||
      (pending.definitionHash !== undefined && pending.definitionHash !== currentDefinitionHash)
    ) {
      this.pendingPrivateQuestConfirmations.delete(providedToken);
      throw new AdvisorError(
        "CONFLICT",
        "任务定义或验收条件已变更，旧确认令牌已失效，请重新核实证据并请求玩家确认。"
      );
    }
    if (pending.evidenceFingerprint !== currentEvidenceFingerprint) {
      this.pendingPrivateQuestConfirmations.delete(providedToken);
      throw new AdvisorError(
        "CONFLICT",
        "提交的证据与确认时向玩家展示的证据不一致，旧确认令牌已失效，请重新核实并请求玩家确认。"
      );
    }
    this.pendingPrivateQuestConfirmations.delete(providedToken);

    const execRes = await this.dataSource.privateQuestAction({
      action: "complete_checkmark",
      sessionId: current.sessionId,
      locale: input.locale,
      questId: targetQuest.id,
      taskId: targetTask.id,
      confirmed: true,
      ...(currentDefinitionHash ? { expectedDefinitionHash: currentDefinitionHash } : {}),
    });
    await this.verifyActiveEnvelope(execRes, "after completing private checkmark task");

    // Mandatory readback from FTB Quests progress view to verify only the intended task completed.
    const readbackProgress = await this.dataSource.getQuestProgress(current.sessionId);
    await this.verifyActiveEnvelope(readbackProgress, "while reading back quest progress");
    const readbackQuest = readbackProgress.data.nodes.find((q) => q.id === targetQuest.id);
    const readbackTask = readbackQuest?.tasks?.find((t) => t.id === targetTask.id);
    const taskCompleted = readbackTask?.completed ?? execRes.data.taskCompleted ?? false;
    const questCompleted = readbackQuest?.completed ?? execRes.data.questCompleted ?? false;

    return {
      ...execRes,
      data: {
        ...execRes.data,
        status: "completed",
        applied: execRes.data.applied ?? taskCompleted,
        requiresConfirmation: false,
        verifiedByReadback: taskCompleted,
        targetQuest: readbackQuest ?? targetQuest,
        targetTaskId: targetTask.id,
        evidenceSummary,
        unverifiedChecks: [],
        readback: {
          questId: targetQuest.id,
          taskId: targetTask.id,
          taskCompleted,
          questCompleted,
          progress: readbackTask?.progress ?? execRes.data.progress ?? (taskCompleted ? 1 : 0),
          completedAt: execRes.data.completedAt ?? null,
        },
        note: taskCompleted
          ? "已在玩家确认后完成指定 Checkmark 任务并回读 FTB Quests 确认状态。"
          : "已提交代勾请求，但回读尚未确认完成状态，请在游戏内打开 FTB Quests 核对。",
      },
    };
  }

  private pruneExpiredPrivateQuestConfirmations(): void {
    const now = Date.now();
    for (const [token, entry] of this.pendingPrivateQuestConfirmations.entries()) {
      if (entry.expiresAtMs <= now) {
        this.pendingPrivateQuestConfirmations.delete(token);
      }
    }
    while (this.pendingPrivateQuestConfirmations.size > 64) {
      const oldest = this.pendingPrivateQuestConfirmations.keys().next().value;
      if (oldest === undefined) break;
      this.pendingPrivateQuestConfirmations.delete(oldest);
    }
  }

  private async loadExpansionRecipes(
    profile: DataEnvelope<PackProfile>,
    options: Pick<BomToolInput, "targetItemId" | "targetComponentsKey" | "stopAtItems" | "preferredRecipes">,
    allowPartialLookup = false
  ): Promise<{ recipes: RecipeRecord[]; lookupIssues: Map<string, string>; queriedItemIds?: Set<string> }> {
    const recipes = new Map<string, RecipeRecord>();
    const lookupIssues = new Map<string, string>();
    const query = async (itemId?: string): Promise<RecipeRecord[]> => {
      const matches: RecipeRecord[] = [];
      let cursor: string | undefined;
      do {
        const page = await this.dataSource.queryRecipes({
          sessionId: profile.sessionId,
          dataRevision: profile.dataRevision,
          itemKey: itemId,
          cursor,
          limit: 200,
        });
        this.assertEnvelopeMatches(page, profile, "while reading recipes for expansion");
        for (const recipe of page.data.items) recipes.set(recipe.recipeId, recipe);
        matches.push(...page.data.items);
        if (itemId && page.data.unparsedCount > page.data.items.filter((r) => r.incomplete).length) {
          lookupIssues.set(itemId, "Some matching recipes could not be read or parsed.");
        }
        cursor = page.data.nextCursor ?? undefined;
      } while (cursor);
      return matches;
    };

    if (this.dataSource.kind === "mock") {
      await query();
      return { recipes: [...recipes.values()], lookupIssues };
    }

    const targetId = options.targetItemId.trim();
    const targetKey = makeItemKey(targetId, options.targetComponentsKey);
    const queue = [{ itemId: targetId, itemKey: targetKey }];
    const queued = new Set([targetKey]);
    const stopSet = new Set(options.stopAtItems);
    const queried = new Map<string, RecipeRecord[]>();
    const maxOnDemandItems = 25;

    for (const { itemId, itemKey } of queue) {
      let matches = queried.get(itemId);
      if (!matches) {
        if (queried.size >= maxOnDemandItems) {
          lookupIssues.set(itemId, `Recipe lookup reached the ${maxOnDemandItems}-item limit.`);
          continue;
        }
        try {
          matches = await query(itemId);
        } catch (error) {
          if (!allowPartialLookup || !isRecoverableReadError(error)) throw error;
          lookupIssues.set(itemId, `Recipe lookup failed (${error.code}).`);
          matches = [];
        }
        queried.set(itemId, matches);
      }

      const candidates = matches.filter((recipe) => !recipe.incomplete && recipe.outputs.some((output) =>
        makeItemKey(output.itemId, output.componentsKey) === itemKey && (output.chance ?? 1) >= 1 && output.amount > 0
      ));
      const preferredId = options.preferredRecipes?.[itemKey];
      const isRoot = itemKey === targetKey;
      const selected = candidates.find((recipe) => recipe.recipeId === preferredId) ??
        selectDefaultBfsRecipe(candidates, itemKey, isRoot);
      if (!selected) continue;

      for (const ingredient of selected.inputs) {
        const childId = ingredient.itemId ?? ingredient.candidates[0];
        if (!childId || ingredient.catalyst) continue;
        const childKey = makeItemKey(childId, ingredient.componentsKey);
        if (queued.has(childKey) || stopSet.has(childKey)) continue;
        queued.add(childKey);
        queue.push({ itemId: childId, itemKey: childKey });
      }
    }
    return { recipes: [...recipes.values()], lookupIssues, queriedItemIds: new Set(queried.keys()) };
  }

  async bomCalculate(input: BomToolInput): Promise<DataEnvelope<BomToolOutput>> {
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "bom_calculate input must be a plain object.");
    }
    if (typeof input.targetItemId !== "string" || input.targetItemId.trim().length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", "targetItemId must be a non-empty string.");
    }
    if (input.targetComponentsKey !== undefined && typeof input.targetComponentsKey !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "targetComponentsKey must be a string.");
    }
    if (typeof input.quantity !== "number" || !Number.isFinite(input.quantity) || input.quantity < 0) {
      throw new AdvisorError("INVALID_ARGUMENT", "quantity must be a finite non-negative number.");
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (
      input.dataRevision !== undefined &&
      (typeof input.dataRevision !== "number" || !Number.isInteger(input.dataRevision) || input.dataRevision < 0)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "dataRevision must be a non-negative integer.");
    }
    if (input.useVisibleInventory !== undefined && typeof input.useVisibleInventory !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "useVisibleInventory must be a boolean.");
    }
    const validatedScopeOptions = validateScopedInventoryOptions({
      scope: input.inventoryScope,
      scopeFieldName: "inventoryScope",
      regionIds: input.regionIds,
      includePlayer: input.includePlayer,
      networkIds: input.networkIds,
      includeNetworks: input.includeNetworks,
    });
    if (
      input.respectNetworkPatterns !== undefined &&
      typeof input.respectNetworkPatterns !== "boolean"
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "respectNetworkPatterns must be a boolean.");
    }
    if (
      input.stopAtItems !== undefined &&
      (!Array.isArray(input.stopAtItems) || !input.stopAtItems.every((item) => typeof item === "string"))
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "stopAtItems must be an array of strings.");
    }
    if (
      input.maxSteps !== undefined &&
      (typeof input.maxSteps !== "number" || !Number.isInteger(input.maxSteps) || input.maxSteps < 0)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "maxSteps must be a non-negative integer.");
    }

    const oneShotPreferred =
      input.preferredRecipes !== undefined ? validatePreferredRecipes(input.preferredRecipes) : undefined;

    const profile = await this.dataSource.getProfile(input.sessionId);
    if (input.dataRevision !== undefined && input.dataRevision !== profile.dataRevision) {
      throw new AdvisorError(
        "SESSION_EXPIRED",
        `Recipe revision ${input.dataRevision} is stale; current revision is ${profile.dataRevision}.`,
        {
          activeWorldId: profile.worldId,
          activeSessionId: profile.sessionId,
          currentDataRevision: profile.dataRevision,
        }
      );
    }

    const storedPreferred = this.preferenceStore
      ? this.preferenceStore.toPreferredRecipes(profile.data.world)
      : undefined;
    const mergedPreferred =
      storedPreferred || oneShotPreferred
        ? { ...storedPreferred, ...oneShotPreferred }
        : undefined;

    const { recipes: allRecipes, lookupIssues } = await this.loadExpansionRecipes(profile, {
      ...input,
      preferredRecipes: mergedPreferred,
    });

    const useInventory = input.useVisibleInventory ?? true;
    let inventorySnapshot: InventorySnapshot | null = null;
    let bomInventory: ItemStack[] | null = null;
    let samplingWindow: SamplingWindow | undefined;
    let inventoryCoverage: InventoryCoverageSummary;
    let resolvedRegionIds: string[] | undefined = validatedScopeOptions.regionIds;

    if (useInventory) {
      const scopedOptions: InventoryQueryOptions = {
        ...(validatedScopeOptions.regionIds !== undefined
          ? { regionIds: validatedScopeOptions.regionIds }
          : {}),
        ...(validatedScopeOptions.networkIds !== undefined
          ? { networkIds: validatedScopeOptions.networkIds }
          : {}),
        ...(validatedScopeOptions.includeNetworks !== undefined
          ? { includeNetworks: validatedScopeOptions.includeNetworks }
          : {}),
        ...(validatedScopeOptions.includePlayer !== undefined
          ? { includePlayer: validatedScopeOptions.includePlayer }
          : {}),
      };
      const resolved = await this.resolveScopedInventory({
        scope: input.inventoryScope,
        scopeFieldName: "inventoryScope",
        sessionId: profile.sessionId,
        options: scopedOptions,
        existingProfile: profile,
        drainNetworkPages: true,
        verifyProfileContext: "while reading inventory for BOM calculation",
      });
      inventorySnapshot = resolved.snapshot.data;
      if (resolved.resolvedOptions.regionIds) {
        resolvedRegionIds = resolved.resolvedOptions.regionIds;
      }

      const omittedScopeReasons = buildOmittedScopeReasons(
        inventorySnapshot.omittedScopes,
        inventorySnapshot.omittedScopeReasons
      );

      if (inventorySnapshot.regions || inventorySnapshot.nearby) {
        const details = inventorySnapshot.regions ?? inventorySnapshot.nearby!;
        const cov = details.coverage;
        samplingWindow = cov.samplingWindow;
        const unverifiedSources = "unverifiedSources" in cov ? cov.unverifiedSources : 0;
        const unverifiedSourceDetails =
          "unverifiedSourceDetails" in cov ? cov.unverifiedSourceDetails : undefined;
        const truncated = Boolean(cov.truncated || details.hasMoreBatches ||
          (inventorySnapshot.network && details.pagination.hasMorePages));
        const playerItems = details.playerItems;
        const playerInventoryReadable = Boolean(
          validatedScopeOptions.includePlayer === true && playerItems !== undefined
        );

        const hasControllerOverlap = Boolean(inventorySnapshot.overlapReport?.hasPotentialControllerOverlap);
        const networkReasons = inventorySnapshot.network
          ? networkInventoryIncompleteReasons(inventorySnapshot.network)
          : [];
        const isTotalUnreadable =
          !playerInventoryReadable &&
          details.sources.length === 0 &&
          !(inventorySnapshot.network && (inventorySnapshot.network.items.length > 0 || networkReasons.length === 0)) &&
          ((cov.loadedChunks === 0 && cov.unloadedChunks > 0) || cov.skippedCandidates > 0 || unverifiedSources > 0);

        const playerMissing = validatedScopeOptions.includePlayer === true && !playerInventoryReadable;
        const isPartial =
          !isTotalUnreadable &&
          (cov.unloadedChunks > 0 ||
            cov.skippedCandidates > 0 ||
            unverifiedSources > 0 ||
            truncated ||
            hasControllerOverlap ||
            networkReasons.length > 0 ||
            playerMissing);

        const baseMissingSummary = buildMissingScopeSummary({
          unloadedChunks: cov.unloadedChunks,
          unloadedDirections: cov.unloadedDirections,
          skippedCandidates: cov.skippedCandidates,
          skippedSources: cov.skippedSources,
          unverifiedSources,
          unverifiedSourceDetails,
          truncated,
        });
        const overlapNote = hasControllerOverlap
          ? inventorySnapshot.overlapReport!.potentialOverlaps.map((p) => p.message).join(" ")
          : undefined;
        const missingScopeSummary =
          [baseMissingSummary, overlapNote, ...networkReasons, playerMissing ? "Player inventory could not be read." : undefined]
            .filter(Boolean).join(" ") || undefined;

        const snapItems = inventorySnapshot.items;
        const alreadyMergedPlayer = Boolean(inventorySnapshot.network);
        const mergeBomPool = () =>
          validatedScopeOptions.includePlayer === true && playerItems !== undefined && !alreadyMergedPlayer
            ? mergeItemStacks(snapItems, playerItems)
            : mergeItemStacks(snapItems);

        if (isTotalUnreadable) {
          bomInventory = null;
          inventoryCoverage = {
            status: "unreadable",
            completeWithinScope: false,
            unloadedChunks: cov.unloadedChunks,
            unloadedDirections: [...cov.unloadedDirections],
            skippedCandidates: cov.skippedCandidates,
            unverifiedSources,
            omittedScopeReasons,
            ...(missingScopeSummary ? { missingScopeSummary } : {}),
          };
        } else if (isPartial) {
          bomInventory = mergeBomPool();
          inventoryCoverage = {
            status: "partial",
            completeWithinScope: false,
            unloadedChunks: cov.unloadedChunks,
            unloadedDirections: [...cov.unloadedDirections],
            skippedCandidates: cov.skippedCandidates,
            unverifiedSources,
            omittedScopeReasons,
            ...(missingScopeSummary ? { missingScopeSummary } : {}),
          };
        } else {
          bomInventory = mergeBomPool();
          inventoryCoverage = {
            status: "complete",
            completeWithinScope: true,
            unloadedChunks: cov.unloadedChunks,
            unloadedDirections: [...cov.unloadedDirections],
            skippedCandidates: cov.skippedCandidates,
            unverifiedSources,
            omittedScopeReasons,
          };
        }
      } else {
        samplingWindow = {
          startedAt: resolved.snapshot.sampledAt,
          completedAt: resolved.snapshot.sampledAt,
        };
        bomInventory = mergeItemStacks(inventorySnapshot.items);
        const netCov = inventorySnapshot?.network?.coverage;
        const netPartial = Boolean(inventorySnapshot.network && !inventorySnapshot.complete);
        inventoryCoverage = {
          status: netPartial ? "partial" : "complete",
          completeWithinScope: !netPartial,
          unloadedChunks: netCov?.unloadedChunks ?? 0,
          unloadedDirections: [],
          skippedCandidates: 0,
          unverifiedSources: 0,
          omittedScopeReasons,
          ...(netPartial
            ? {
                missingScopeSummary: omittedScopeReasons.find((reason) => reason.scope === "ae2_network")?.reason ??
                  "Some requested inventory could not be read.",
              }
            : {}),
        };
      }
    } else {
      inventoryCoverage = {
        status: "unreadable",
        completeWithinScope: false,
        unloadedChunks: 0,
        unloadedDirections: [],
        skippedCandidates: 0,
        unverifiedSources: 0,
        omittedScopeReasons: [],
        missingScopeSummary:
          "Visible inventory disabled (useVisibleInventory=false); theoretical gross requirements only.",
      };
    }

    await this.verifyActiveEnvelope(profile, "before returning BOM calculation");

    const bom = calculateBom({
      targetItemId: input.targetItemId.trim(),
      targetComponentsKey: input.targetComponentsKey,
      quantity: input.quantity,
      recipes: allRecipes,
      inventory: bomInventory,
      preferredRecipes: mergedPreferred,
      stopAtItems: input.stopAtItems,
      maxSteps: input.maxSteps,
    });
    const networkCoverage = inventorySnapshot?.network?.coverage;
    const networkCountsIncomplete = Boolean(networkCoverage?.truncated || networkCoverage?.pageReadIncomplete);
    if (networkCountsIncomplete) {
      for (const material of bom.materials) material.netDeficit = null;
    }

    if (
      input.respectNetworkPatterns === true &&
      profile.data.capabilities.includes("storage.patterns") &&
      typeof this.dataSource.readNetworkPatterns === "function"
    ) {
      const patternCounts = new Map<string, number>();
      let pPage = 0;
      while (pPage < 20) {
        const patEnv = await this.dataSource.readNetworkPatterns({
          sessionId: profile.sessionId,
          ...(validatedScopeOptions.networkIds ? { networkIds: validatedScopeOptions.networkIds } : {}),
          page: pPage,
          limit: 200,
        });
        this.assertEnvelopeMatches(patEnv, profile, "while checking ME patterns for respectNetworkPatterns");
        for (const pat of patEnv.data.patterns) {
          for (const out of pat.outputs) {
            const key =
              out.itemId !== undefined
                ? makeItemKey(out.itemId, out.componentsKey)
                : (out.fluidId ?? out.id ?? "");
            if (key) {
              patternCounts.set(key, (patternCounts.get(key) ?? 0) + 1);
            }
          }
        }
        if (!patEnv.data.pagination.hasMorePages) break;
        pPage += 1;
      }
      for (const step of bom.steps) {
        const count = patternCounts.get(step.outputKey) ?? 0;
        step.craftableInNetwork = count > 0;
        step.patternCount = count;
      }
    }

    const unresolvedRecipes = extractUnresolvedRecipes(bom, allRecipes, lookupIssues);
    let uncertainty: BomUncertainty;
    if (inventoryCoverage.status === "unreadable") {
      uncertainty = {
        mode: "unknown_inventory",
        isProvisional: true,
        message:
          unresolvedRecipes.length > 0
            ? `Inventory could not be read (${inventoryCoverage.missingScopeSummary ?? "unknown inventory"}) and ${unresolvedRecipes.length} recipe(s) require manual verification.`
            : `Inventory could not be read (${inventoryCoverage.missingScopeSummary ?? "unknown inventory"}); netDeficit remains null.`,
        unresolvedRecipes,
      };
    } else if (inventoryCoverage.status === "partial") {
      uncertainty = {
        mode: "provisional_partial",
        isProvisional: true,
        message:
          unresolvedRecipes.length > 0
            ? `Provisional trial calculation using observed partial inventory (${inventoryCoverage.missingScopeSummary ?? "partial coverage"}). ${unresolvedRecipes.length} recipe(s) also require verification.${networkCountsIncomplete ? " Net deficits are unknown." : ""}`
            : `Provisional trial calculation using observed partial inventory (${inventoryCoverage.missingScopeSummary ?? "partial coverage"}).${networkCountsIncomplete ? " Net deficits are unknown." : ""}`,
        unresolvedRecipes,
      };
    } else if (unresolvedRecipes.length > 0) {
      uncertainty = {
        mode: "unresolved_recipes",
        isProvisional: true,
        message: `Inventory coverage within selected scope is complete, but ${unresolvedRecipes.length} recipe(s) require verification before finalizing requirements.`,
        unresolvedRecipes,
      };
    } else {
      uncertainty = {
        mode: "exact",
        isProvisional: false,
        message: "Inventory coverage within selected scope is complete and all expanded recipes resolved cleanly.",
        unresolvedRecipes: [],
      };
    }

    return {
      worldId: profile.worldId,
      sessionId: profile.sessionId,
      dataRevision: profile.dataRevision,
      source: profile.source,
      sampledAt: profile.sampledAt,
      data: {
        bom,
        inventory: bomInventory,
        inventoryScope: inventorySnapshot?.scope ?? null,
        inventoryComplete: inventorySnapshot?.complete ?? false,
        omittedScopes: inventorySnapshot?.omittedScopes ?? [],
        ...(resolvedRegionIds !== undefined ? { regionIds: resolvedRegionIds } : {}),
        ...(validatedScopeOptions.includePlayer !== undefined
          ? { includePlayer: validatedScopeOptions.includePlayer }
          : {}),
        ...(samplingWindow !== undefined ? { samplingWindow } : {}),
        inventoryCoverage,
        uncertainty,
      },
    };
  }

  async uiJeiBookmark(input: JeiBookmarkInput): Promise<DataEnvelope<JeiBookmarkResult>> {
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "ui_jei_bookmark input must be a plain object.");
    }
    if (input.action !== "add" && input.action !== "remove") {
      throw new AdvisorError("INVALID_ARGUMENT", 'action must be "add" or "remove".');
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (input.itemId !== undefined && (typeof input.itemId !== "string" || input.itemId.trim().length === 0)) {
      throw new AdvisorError("INVALID_ARGUMENT", "itemId must be a non-empty string.");
    }
    if (input.recipeId !== undefined && (typeof input.recipeId !== "string" || input.recipeId.trim().length === 0)) {
      throw new AdvisorError("INVALID_ARGUMENT", "recipeId must be a non-empty string.");
    }
    if (input.recipeType !== undefined && (typeof input.recipeType !== "string" || input.recipeType.trim().length === 0)) {
      throw new AdvisorError("INVALID_ARGUMENT", "recipeType must be a non-empty string.");
    }
    if (!input.itemId && !input.recipeId) {
      throw new AdvisorError("INVALID_ARGUMENT", "At least one of itemId or recipeId is required.");
    }
    if (!this.dataSource.pushJeiBookmark) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "The active data source does not support live JEI bookmarks."
      );
    }

    const result = await this.dataSource.pushJeiBookmark({
      action: input.action,
      ...(input.itemId ? { itemId: input.itemId.trim() } : {}),
      ...(input.recipeId ? { recipeId: input.recipeId.trim() } : {}),
      ...(input.recipeType ? { recipeType: input.recipeType.trim() } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
    return this.verifyActiveEnvelope(result, "before returning JEI bookmark result");
  }

  async uiHighlight(input: HighlightInput): Promise<DataEnvelope<HighlightResult>> {
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "ui_highlight input must be a plain object.");
    }
    if (input.action !== "highlight" && input.action !== "clear") {
      throw new AdvisorError("INVALID_ARGUMENT", 'action must be "highlight" or "clear".');
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (!this.dataSource.highlightBlocks) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "The active data source does not support block highlight outlines (ui.highlight)."
      );
    }

    if (input.action === "clear") {
      const cleared = await this.dataSource.highlightBlocks({
        action: "clear",
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      });
      return this.verifyActiveEnvelope(cleared, "before returning highlight clear result");
    }

    if (typeof input.dimension !== "string" || input.dimension.trim().length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", 'dimension must be a non-empty string for action "highlight".');
    }
    if (!Array.isArray(input.positions) || input.positions.length === 0 || input.positions.length > 64) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        'positions must be a non-empty array of 1..64 block coordinates for action "highlight".'
      );
    }
    const normalizedPositions: BlockPos3[] = [];
    for (let i = 0; i < input.positions.length; i += 1) {
      const p = input.positions[i];
      if (!isPlainObject(p)) {
        throw new AdvisorError("INVALID_ARGUMENT", `positions[${i}] must be a plain object with integer x, y, z.`);
      }
      if (
        typeof p.x !== "number" || !Number.isInteger(p.x) ||
        typeof p.y !== "number" || !Number.isInteger(p.y) ||
        typeof p.z !== "number" || !Number.isInteger(p.z)
      ) {
        throw new AdvisorError("INVALID_ARGUMENT", `positions[${i}] must have integer x, y, and z coordinates.`);
      }
      normalizedPositions.push({ x: p.x, y: p.y, z: p.z });
    }

    let durationSeconds = 15;
    if (input.durationSeconds !== undefined) {
      if (
        typeof input.durationSeconds !== "number" ||
        !Number.isInteger(input.durationSeconds) ||
        input.durationSeconds < 1 ||
        input.durationSeconds > 120
      ) {
        throw new AdvisorError("INVALID_ARGUMENT", "durationSeconds must be an integer between 1 and 120.");
      }
      durationSeconds = input.durationSeconds;
    }

    let label: string | undefined;
    if (input.label !== undefined) {
      if (typeof input.label !== "string" || input.label.trim().length === 0) {
        throw new AdvisorError("INVALID_ARGUMENT", "label must be a non-empty string.");
      }
      label = input.label.trim();
    }

    let color: string | undefined;
    if (input.color !== undefined) {
      if (typeof input.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(input.color.trim())) {
        throw new AdvisorError("INVALID_ARGUMENT", "color must be a #RRGGBB hex string.");
      }
      color = input.color.trim().toUpperCase();
    }

    let expectedBlockId: string | undefined;
    if (input.expectedBlockId !== undefined) {
      if (typeof input.expectedBlockId !== "string" || input.expectedBlockId.trim().length === 0) {
        throw new AdvisorError("INVALID_ARGUMENT", "expectedBlockId must be a non-empty string.");
      }
      expectedBlockId = input.expectedBlockId.trim();
    }

    if (input.seeThrough !== undefined && typeof input.seeThrough !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "seeThrough must be a boolean.");
    }
    const seeThrough = input.seeThrough ?? true;

    const result = await this.dataSource.highlightBlocks({
      action: "highlight",
      dimension: input.dimension.trim(),
      positions: normalizedPositions,
      durationSeconds,
      seeThrough,
      ...(label !== undefined ? { label } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(expectedBlockId !== undefined ? { expectedBlockId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
    return this.verifyActiveEnvelope(result, "before returning highlight result");
  }

  async regionList(input?: RegionListInput): Promise<DataEnvelope<RegionListResult>> {
    if (input !== undefined && !isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "region_list input must be a plain object.");
    }
    const raw = input ?? {};
    if (raw.sessionId !== undefined && typeof raw.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (raw.name !== undefined && typeof raw.name !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "name must be a string.");
    }
    if (raw.type !== undefined && typeof raw.type !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "type must be a string.");
    }
    if (raw.dimension !== undefined && typeof raw.dimension !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "dimension must be a string.");
    }

    const profile = await this.dataSource.getProfile(raw.sessionId);
    const listed = this.regionStore.list(profile.data.world, raw);
    await this.verifyActiveEnvelope(profile, "before returning region list");

    return {
      worldId: profile.worldId,
      sessionId: profile.sessionId,
      dataRevision: profile.dataRevision,
      source: profile.source,
      sampledAt: profile.sampledAt,
      data: listed,
    };
  }

  async regionEdit(input: RegionEditInput): Promise<DataEnvelope<RegionEditResult>> {
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "region_edit input must be a plain object.");
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (input.fromPlayerPosition !== undefined && typeof input.fromPlayerPosition !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "fromPlayerPosition must be a boolean.");
    }
    if (input.fromCrosshair !== undefined && typeof input.fromCrosshair !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "fromCrosshair must be a boolean.");
    }
    if (input.fromPlayerPosition && input.fromCrosshair) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        "fromPlayerPosition and fromCrosshair cannot both be true."
      );
    }

    const profile = await this.dataSource.getProfile(input.sessionId);
    let effectiveInput: RegionEditInput = input;

    if (
      input.target === "waypoint" &&
      input.action === "create" &&
      (input.fromPlayerPosition === true || input.fromCrosshair === true)
    ) {
      const ctx = await this.dataSource.getPlayerContext(profile.sessionId);
      this.assertEnvelopeMatches(ctx, profile, "while resolving waypoint coordinates");

      if (input.fromPlayerPosition === true) {
        if (
          input.dimension !== undefined &&
          input.dimension.trim().length > 0 &&
          input.dimension.trim() !== ctx.data.dimension
        ) {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            `Requested dimension "${input.dimension}" conflicts with player's current dimension "${ctx.data.dimension}".`,
            { reason: "cross_dimension_bounds" }
          );
        }
        effectiveInput = {
          ...input,
          dimension: ctx.data.dimension,
          position: input.position ?? {
            x: Math.floor(ctx.data.position.x),
            y: Math.floor(ctx.data.position.y),
            z: Math.floor(ctx.data.position.z),
          },
          source: input.source ?? { backend: "player_position" },
        };
      } else {
        const lookingAt = ctx.data.lookingAt;
        if (!lookingAt) {
          throw new AdvisorError(
            "NOT_FOUND",
            "No block is currently under the player's crosshair to create a waypoint from.",
            { reason: "crosshair_empty" }
          );
        }
        const crosshairDim = lookingAt.dimension ?? ctx.data.dimension;
        if (
          input.dimension !== undefined &&
          input.dimension.trim().length > 0 &&
          input.dimension.trim() !== crosshairDim
        ) {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            `Requested dimension "${input.dimension}" conflicts with crosshair target dimension "${crosshairDim}".`,
            { reason: "cross_dimension_bounds" }
          );
        }
        effectiveInput = {
          ...input,
          dimension: crosshairDim,
          position: input.position ?? {
            x: lookingAt.x,
            y: lookingAt.y,
            z: lookingAt.z,
          },
          source: input.source ?? { backend: "crosshair", blockId: lookingAt.blockId },
        };
      }
      await this.verifyActiveEnvelope(profile, "before writing waypoint to regions archive");
    }

    const result = await this.regionStore.edit(
      profile.data.world,
      effectiveInput,
      profile.data.dimensions
    );
    await this.verifyActiveEnvelope(profile, "before returning region edit result");

    return {
      worldId: profile.worldId,
      sessionId: profile.sessionId,
      dataRevision: profile.dataRevision,
      source: profile.source,
      sampledAt: profile.sampledAt,
      data: result,
    };
  }

  async regionInspect(input: RegionInspectInput): Promise<DataEnvelope<RegionInspectResult>> {
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "region_inspect input must be a plain object.");
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (!Array.isArray(input.regionIds) || input.regionIds.length === 0) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        "regionIds must be a non-empty array of non-empty region ID strings."
      );
    }
    const normalizedRegionIds: string[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < input.regionIds.length; i += 1) {
      const rawId = input.regionIds[i];
      if (typeof rawId !== "string" || rawId.trim().length === 0) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          `regionIds[${i}] must be a non-empty string.`
        );
      }
      const trimmed = rawId.trim();
      if (!seenIds.has(trimmed)) {
        seenIds.add(trimmed);
        normalizedRegionIds.push(trimmed);
      }
    }

    let normalizedFilter: RegionDeviceFilter | undefined;
    if (input.deviceFilter !== undefined) {
      if (!isPlainObject(input.deviceFilter)) {
        throw new AdvisorError("INVALID_ARGUMENT", "deviceFilter must be a plain object.");
      }
      const df: RegionDeviceFilter = {};
      if (input.deviceFilter.blockId !== undefined) {
        if (
          typeof input.deviceFilter.blockId !== "string" ||
          input.deviceFilter.blockId.trim().length === 0
        ) {
          throw new AdvisorError("INVALID_ARGUMENT", "deviceFilter.blockId must be a non-empty string.");
        }
        df.blockId = input.deviceFilter.blockId.trim();
      }
      if (input.deviceFilter.kind !== undefined) {
        if (
          typeof input.deviceFilter.kind !== "string" ||
          input.deviceFilter.kind.trim().length === 0
        ) {
          throw new AdvisorError("INVALID_ARGUMENT", "deviceFilter.kind must be a non-empty string.");
        }
        df.kind = input.deviceFilter.kind.trim();
      }
      if (input.deviceFilter.category !== undefined) {
        if (
          input.deviceFilter.category !== "storage" &&
          input.deviceFilter.category !== "machine" &&
          input.deviceFilter.category !== "proxy_controller"
        ) {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            'deviceFilter.category must be "storage", "machine", or "proxy_controller".'
          );
        }
        df.category = input.deviceFilter.category;
      }
      if (Object.keys(df).length > 0) {
        normalizedFilter = df;
      }
    }

    const page = input.page ?? 0;
    if (typeof page !== "number" || !Number.isInteger(page) || page < 0) {
      throw new AdvisorError("INVALID_ARGUMENT", "page must be a non-negative integer.");
    }
    const limit = input.limit ?? 20;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new AdvisorError("INVALID_ARGUMENT", "limit must be an integer between 1 and 100.");
    }
    let cursor: string | undefined;
    if (input.cursor !== undefined) {
      if (typeof input.cursor !== "string" || input.cursor.trim().length === 0) {
        throw new AdvisorError("INVALID_ARGUMENT", "cursor must be a non-empty string.");
      }
      cursor = input.cursor.trim();
    }

    const profile = await this.dataSource.getProfile(input.sessionId);
    if (
      !profile.data.capabilities.includes("world.inspect_area") ||
      typeof this.dataSource.scanRegion !== "function"
    ) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'The active data source does not support region inspection ("world.inspect_area").',
        { requiredCapability: "world.inspect_area" }
      );
    }

    const listed = this.regionStore.list(profile.data.world);
    const byId = new Map(listed.regions.map((r) => [r.id, r]));
    const resolvedRecords = normalizedRegionIds.map((id) => {
      const found = byId.get(id);
      if (!found) {
        throw new AdvisorError("NOT_FOUND", `Region "${id}" was not found in active world.`);
      }
      return found;
    });

    const dimensions = new Set(resolvedRecords.map((r) => r.dimension));
    if (dimensions.size > 1) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `All regionIds in a single region_inspect call must share one dimension (found: ${[...dimensions].join(", ")}).`,
        {
          reason: "cross_dimension_regions",
          dimensions: [...dimensions],
        }
      );
    }

    const resolvedTargets: ResolvedRegionTarget[] = resolvedRecords.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      dimension: r.dimension,
      geometry: r.geometry,
      ...(r.color ? { color: r.color } : {}),
    }));
    const regionMeta: RegionInspectRegionMeta[] = resolvedRecords.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      dimension: r.dimension,
    }));

    const scanRes = await this.dataSource.scanRegion({
      sessionId: profile.sessionId,
      regionsRevision: listed.revision,
      regions: resolvedTargets,
      mode: "devices",
      ...(normalizedFilter ? { deviceFilter: normalizedFilter } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      page,
      limit,
    });

    this.assertEnvelopeMatches(scanRes, profile, "while inspecting regions");
    await this.verifyActiveEnvelope(profile, "before returning region inspection");

    const postList = this.regionStore.list(profile.data.world);
    if (postList.revision !== listed.revision) {
      throw new AdvisorError(
        "CONFLICT",
        `Regions archive revision changed during inspection (${listed.revision} -> ${postList.revision}); retry region_inspect.`,
        {
          reason: "revision_conflict",
          expectedRevision: listed.revision,
          currentRevision: postList.revision,
          worldId: profile.worldId,
        }
      );
    }

    const devices = scanRes.data.devices ?? [];
    const totalDevices = scanRes.data.pagination.totalDevices ?? devices.length;

    return {
      worldId: profile.worldId,
      sessionId: profile.sessionId,
      dataRevision: profile.dataRevision,
      source: profile.source,
      sampledAt: scanRes.sampledAt,
      data: {
        regionsRevision: scanRes.data.regionsRevision,
        regions: regionMeta,
        samplingWindow: scanRes.data.coverage.samplingWindow,
        ordinaryBlocksNote: scanRes.data.coverage.ordinaryBlocksNote,
        deviceSummary: scanRes.data.deviceSummary ?? [],
        devices,
        pagination: {
          page: scanRes.data.pagination.page,
          pageSize: scanRes.data.pagination.pageSize,
          totalDevices,
          hasMorePages: scanRes.data.pagination.hasMorePages,
        },
        coverage: scanRes.data.coverage,
        scanCursor: scanRes.data.scanCursor,
        hasMoreBatches: scanRes.data.hasMoreBatches,
        ...(scanRes.data.warnings && scanRes.data.warnings.length > 0
          ? { warnings: scanRes.data.warnings }
          : {}),
      },
    };
  }

  async uiMapOverlay(input: UiMapOverlayInput): Promise<DataEnvelope<UiMapOverlayResult>> {
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "ui_map_overlay input must be a plain object.");
    }
    if (
      input.action !== "show" &&
      input.action !== "clear" &&
      input.action !== "import_frontiers"
    ) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        'action must be "show", "clear", or "import_frontiers".'
      );
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }

    if (input.action === "import_frontiers") {
      if (
        input.dimension !== undefined &&
        (typeof input.dimension !== "string" || input.dimension.trim().length === 0)
      ) {
        throw new AdvisorError("INVALID_ARGUMENT", "dimension must be a non-empty string.");
      }
      if (!this.dataSource.importMapFrontiers) {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          "The active data source does not support MapFrontiers import (ui.map_import)."
        );
      }
      const imported: DataEnvelope<MapImportFrontiersResult> =
        await this.dataSource.importMapFrontiers({
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          ...(input.dimension !== undefined ? { dimension: input.dimension.trim() } : {}),
        });
      return this.verifyActiveEnvelope(imported, "before returning MapFrontiers import result");
    }

    if (!this.dataSource.mapOverlay) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        "The active data source does not support map overlay (ui.map_overlay). Use coordinate-based region_edit and ui_highlight as fallback.",
        { fallbackTool: "ui_highlight" }
      );
    }

    if (input.action === "clear") {
      try {
        const cleared: DataEnvelope<MapOverlayResult> = await this.dataSource.mapOverlay({
          action: "clear",
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        });
        return this.verifyActiveEnvelope(cleared, "before returning map overlay clear result");
      } catch (err) {
        if (err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE") {
          throw new AdvisorError(
            "CAPABILITY_UNAVAILABLE",
            `${err.message} Fallback: use ui_highlight to mark region corners or waypoints in world space.`,
            { ...err.details, fallbackTool: "ui_highlight" }
          );
        }
        throw err;
      }
    }

    if (input.regionIds !== undefined) {
      if (
        !Array.isArray(input.regionIds) ||
        !input.regionIds.every((id) => typeof id === "string" && id.trim().length > 0)
      ) {
        throw new AdvisorError("INVALID_ARGUMENT", "regionIds must be an array of non-empty strings.");
      }
    }
    if (input.waypointIds !== undefined) {
      if (
        !Array.isArray(input.waypointIds) ||
        !input.waypointIds.every((id) => typeof id === "string" && id.trim().length > 0)
      ) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          "waypointIds must be an array of non-empty strings."
        );
      }
    }
    if (
      input.activeFloorY !== undefined &&
      (typeof input.activeFloorY !== "number" || !Number.isInteger(input.activeFloorY))
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "activeFloorY must be an integer.");
    }
    if (input.includeWaypoints !== undefined && typeof input.includeWaypoints !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "includeWaypoints must be a boolean.");
    }

    const profile = await this.dataSource.getProfile(input.sessionId);
    const listed = this.regionStore.list(profile.data.world);

    let selectedRegions = listed.regions;
    if (input.regionIds !== undefined) {
      const byId = new Map(listed.regions.map((r) => [r.id, r]));
      selectedRegions = input.regionIds.map((rawId) => {
        const id = rawId.trim();
        const found = byId.get(id);
        if (!found) {
          throw new AdvisorError("NOT_FOUND", `Region "${id}" was not found in active world.`);
        }
        return found;
      });
    }

    const includeWaypoints = input.includeWaypoints ?? true;
    let selectedWaypoints: WaypointRecord[] = [];
    if (includeWaypoints) {
      if (input.waypointIds !== undefined) {
        const byId = new Map(listed.waypoints.map((w) => [w.id, w]));
        selectedWaypoints = input.waypointIds.map((rawId) => {
          const id = rawId.trim();
          const found = byId.get(id);
          if (!found) {
            throw new AdvisorError("NOT_FOUND", `Waypoint "${id}" was not found in active world.`);
          }
          return found;
        });
      } else {
        selectedWaypoints = listed.waypoints;
      }
    }

    const resolvedRegions: ResolvedRegionTarget[] = selectedRegions.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      dimension: r.dimension,
      geometry: r.geometry,
      ...(r.color ? { color: r.color } : {}),
    }));

    try {
      const shown: DataEnvelope<MapOverlayResult> = await this.dataSource.mapOverlay({
        action: "show",
        sessionId: profile.sessionId,
        ...(input.activeFloorY !== undefined ? { activeFloorY: input.activeFloorY } : {}),
        regions: resolvedRegions,
        waypoints: selectedWaypoints,
      });
      return this.verifyActiveEnvelope(shown, "before returning map overlay result");
    } catch (err) {
      if (err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE") {
        throw new AdvisorError(
          "CAPABILITY_UNAVAILABLE",
          `${err.message} Fallback: use ui_highlight to mark region corners or waypoints in world space.`,
          { ...err.details, fallbackTool: "ui_highlight" }
        );
      }
      throw err;
    }
  }

  async storageNetworkList(
    input: StorageNetworkListInput = {}
  ): Promise<DataEnvelope<StorageNetworkListResult>> {
    const action = input.action ?? "list";
    if (action !== "list" && action !== "bind_alias" && action !== "delete_alias") {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `Invalid action "${String(action)}". Expected "list", "bind_alias", or "delete_alias".`
      );
    }

    const hasAnyAnchor = input.x !== undefined || input.y !== undefined || input.z !== undefined;
    if (hasAnyAnchor) {
      if (
        typeof input.x !== "number" ||
        !Number.isInteger(input.x) ||
        typeof input.y !== "number" ||
        !Number.isInteger(input.y) ||
        typeof input.z !== "number" ||
        !Number.isInteger(input.z)
      ) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          "x, y, and z must all be provided as integers for anchor discovery."
        );
      }
    }
    if (
      input.radiusXZ !== undefined &&
      (typeof input.radiusXZ !== "number" ||
        !Number.isInteger(input.radiusXZ) ||
        input.radiusXZ < 1 ||
        input.radiusXZ > 128)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "radiusXZ must be an integer between 1 and 128.");
    }

    const profile = await this.dataSource.getProfile(input.sessionId);
    const hasStorageCap =
      profile.data.capabilities.includes("storage.ae2") ||
      profile.data.capabilities.includes("storage.rs");
    if (!hasStorageCap || typeof this.dataSource.listNetworks !== "function") {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Active data source does not support storage network discovery ("storage.ae2" / "storage.rs").',
        { requiredCapability: "storage.ae2" }
      );
    }

    let resolvedRegions: ResolvedRegionTarget[] | undefined;
    if (input.regionIds !== undefined) {
      if (!Array.isArray(input.regionIds) || input.regionIds.length === 0) {
        throw new AdvisorError("INVALID_ARGUMENT", "regionIds must be a non-empty array when provided.");
      }
      const listed = this.regionStore.list(profile.data.world);
      const byId = new Map(listed.regions.map((r) => [r.id, r]));
      resolvedRegions = input.regionIds.map((rawId) => {
        const id = rawId.trim();
        const found = byId.get(id);
        if (!found) {
          throw new AdvisorError("NOT_FOUND", `Region "${id}" was not found in active world.`);
        }
        return {
          id: found.id,
          name: found.name,
          type: found.type,
          dimension: found.dimension,
          geometry: found.geometry,
          ...(found.color ? { color: found.color } : {}),
        };
      });
    }

    const liveRes = await this.dataSource.listNetworks({
      sessionId: profile.sessionId,
      ...(input.radiusXZ !== undefined ? { radiusXZ: input.radiusXZ } : {}),
      ...(hasAnyAnchor
        ? {
            x: input.x,
            y: input.y,
            z: input.z,
            ...(input.dimension ? { dimension: input.dimension } : {}),
          }
        : {}),
      ...(resolvedRegions ? { regions: resolvedRegions } : {}),
    });
    const verified = await this.verifyActiveEnvelope(liveRes, "during storage_network_list");

    if (action === "bind_alias") {
      const networkId = input.networkId?.trim();
      const aliasName = input.name?.trim();
      if (!networkId || !aliasName) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          'Both "networkId" and "name" are required when action="bind_alias".'
        );
      }
      if (typeof input.expectedRevision !== "number" || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          'Non-negative integer "expectedRevision" is required when action="bind_alias".'
        );
      }
      const targetNet = verified.data.networks.find((n) => n.networkId === networkId);
      let pivot: StorageNetworkPos | null = targetNet?.pivot ?? null;
      let kind: StorageNetworkKind = targetNet?.networkKind ?? verified.data.networkKind;
      if (!pivot && hasAnyAnchor && input.dimension) {
        pivot = { dimension: input.dimension, x: input.x!, y: input.y!, z: input.z! };
      }
      if (!pivot) {
        throw new AdvisorError(
          "NOT_FOUND",
          `Network "${networkId}" was not found in the current discovery scope to bind an alias.`
        );
      }
      this.networkAliasStore.bindAlias(profile.data.world, {
        networkId,
        networkKind: kind,
        name: aliasName,
        pivot,
        expectedRevision: input.expectedRevision,
      });
    } else if (action === "delete_alias") {
      const networkId = input.networkId?.trim();
      if (!networkId) {
        throw new AdvisorError("INVALID_ARGUMENT", '"networkId" is required when action="delete_alias".');
      }
      if (typeof input.expectedRevision !== "number" || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          'Non-negative integer "expectedRevision" is required when action="delete_alias".'
        );
      }
      this.networkAliasStore.deleteAlias(profile.data.world, {
        networkId,
        expectedRevision: input.expectedRevision,
      });
    }

    const enriched = this.networkAliasStore.enrichNetworks(profile.data.world, verified.data.networks);
    return {
      ...verified,
      data: {
        worldId: enriched.worldId,
        aliasRevision: enriched.revision,
        action,
        discoveryMode: verified.data.discoveryMode,
        coverage: verified.data.coverage,
        networks: enriched.networks,
        aliases: enriched.aliases,
      },
    };
  }

  async storageNetworkPatterns(
    input: StorageNetworkPatternsInput = {}
  ): Promise<DataEnvelope<StorageNetworkPatternsResult>> {
    const action = input.action ?? "list";
    if (action !== "list" && action !== "analyze_gaps") {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `Invalid action "${String(action)}". Expected "list" or "analyze_gaps".`
      );
    }

    const profile = await this.dataSource.getProfile(input.sessionId);
    if (
      !profile.data.capabilities.includes("storage.patterns") ||
      typeof this.dataSource.readNetworkPatterns !== "function"
    ) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Active data source does not support storage network patterns ("storage.patterns").',
        { requiredCapability: "storage.patterns" }
      );
    }
    if (input.dataRevision !== undefined && input.dataRevision !== profile.dataRevision) {
      throw new AdvisorError(
        "SESSION_EXPIRED",
        `Recipe revision ${input.dataRevision} is stale; current revision is ${profile.dataRevision}.`,
        {
          activeWorldId: profile.worldId,
          activeSessionId: profile.sessionId,
          currentDataRevision: profile.dataRevision,
        }
      );
    }

    const networkIds =
      input.networkIds ?? (input.networkId ? [input.networkId] : undefined);

    if (action === "list") {
      const res = await this.dataSource.readNetworkPatterns({
        sessionId: profile.sessionId,
        ...(networkIds ? { networkIds } : {}),
        ...(input.outputItemId ? { outputItemId: input.outputItemId } : {}),
        ...(input.inputItemId ? { inputItemId: input.inputItemId } : {}),
        ...(input.patternKind ? { patternKind: input.patternKind } : {}),
        ...(input.page !== undefined ? { page: input.page } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
      const verified = await this.verifyActiveEnvelope(res, "during storage_network_patterns(list)");
      return {
        ...verified,
        data: {
          action: "list",
          list: verified.data,
        },
      };
    }

    // action === "analyze_gaps"
    if (!input.targetItemId || input.targetItemId.trim().length === 0) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        'targetItemId is required when action="analyze_gaps".'
      );
    }
    const quantity = input.quantity ?? 1;
    if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        'quantity must be a positive finite number when action="analyze_gaps".'
      );
    }

    // Read all existing patterns on the target network
    const allPatterns = [];
    const seenDupes = [];
    const anchor = input.reviewRoutes ? parseAe2NetworkAnchor(input.networkId) : undefined;
    let pPage = 0;
    let patternsIncompleteReason: string | undefined;
    let firstPatEnv: Awaited<ReturnType<NonNullable<GameDataSource["readNetworkPatterns"]>>> | null = null;
    const maxPatternPages = input.reviewRoutes ? 100 : 20;
    while (pPage < maxPatternPages) {
      const patEnv = await this.dataSource.readNetworkPatterns({
        sessionId: profile.sessionId,
        ...(networkIds ? { networkIds } : {}),
        ...anchor,
        page: pPage,
        limit: 200,
      });
      this.assertEnvelopeMatches(patEnv, profile, "while reading network patterns for gap analysis");
      if (!firstPatEnv) firstPatEnv = patEnv;
      if (patEnv.data.coverage.partialNetworkVisibility) {
        patternsIncompleteReason = "Some pattern providers may be in unloaded chunks.";
      }
      allPatterns.push(...patEnv.data.patterns);
      if (pPage === 0) seenDupes.push(...patEnv.data.duplicatePatterns);
      if (!patEnv.data.pagination.hasMorePages) break;
      pPage += 1;
    }
    if (pPage === maxPatternPages) {
      patternsIncompleteReason = [patternsIncompleteReason, `Pattern lookup reached the ${maxPatternPages}-page limit.`].filter(Boolean).join(" ");
    }

    const { recipes: allRecipes, lookupIssues, queriedItemIds } = await this.loadExpansionRecipes(profile, {
      ...input,
      targetItemId: input.targetItemId,
    }, true);

    let networkInventory: ItemStack[] | null = null;
    let inventoryIncompleteReason: string | undefined;
    if (typeof this.dataSource.readNetworkInventory === "function") {
      try {
        const invEnv = await readAllNetworkInventoryPages((page, limit) =>
          this.dataSource.readNetworkInventory!({ sessionId: profile.sessionId, networkIds, page, limit })
        );
        this.assertEnvelopeMatches(invEnv, profile, "while reading network inventory for pattern gap analysis");
        networkInventory = invEnv.data.items;
        inventoryIncompleteReason = networkInventoryIncompleteReasons(invEnv.data).join(" ") || undefined;
      } catch (error) {
        if (!isRecoverableReadError(error)) throw error;
        inventoryIncompleteReason = `Storage network inventory could not be read (${error.code}).`;
      }
    } else {
      inventoryIncompleteReason = "Storage network inventory is unavailable.";
    }

    const resolvedNetId =
      input.networkId ??
      networkIds?.[0] ??
      allPatterns[0]?.networkId ??
      "ae2:unknown";

    const gapPlan = analyzePatternGaps({
      networkId: resolvedNetId,
      networkKind: firstPatEnv?.data.networkKind ?? "ae2",
      targetItemId: input.targetItemId.trim(),
      targetComponentsKey: input.targetComponentsKey,
      quantity,
      recipes: allRecipes,
      existingPatterns: allPatterns,
      duplicatePatterns: seenDupes,
      networkInventory,
      verifyExistingChain: input.verifyExistingChain,
      reviewRoutes: input.reviewRoutes,
      preferredRecipes: input.preferredRecipes,
      stopAtItems: input.stopAtItems,
      inventoryIncompleteReason,
      patternsIncompleteReason,
      extractUnresolved: (bom, recipes) => extractUnresolvedRecipes(bom, recipes, lookupIssues, queriedItemIds),
    });

    await this.verifyActiveEnvelope(profile, "before returning PatternGapPlan");
    return {
      worldId: profile.worldId,
      sessionId: profile.sessionId,
      dataRevision: profile.dataRevision,
      source: profile.source,
      sampledAt: profile.sampledAt,
      data: {
        action: "analyze_gaps",
        gapPlan,
      },
    };
  }

  async storageNetworkJobs(
    input: StorageNetworkJobsInput = {}
  ): Promise<DataEnvelope<NetworkJobsBridgeResult>> {
    const profile = await this.dataSource.getProfile(input.sessionId);
    if (
      !profile.data.capabilities.includes("storage.crafting_jobs") ||
      typeof this.dataSource.readNetworkJobs !== "function"
    ) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Active data source does not support crafting job diagnostics ("storage.crafting_jobs").',
        { requiredCapability: "storage.crafting_jobs" }
      );
    }

    const networkIds =
      input.networkIds ?? (input.networkId ? [input.networkId] : undefined);
    const res = await this.dataSource.readNetworkJobs({
      sessionId: profile.sessionId,
      ...(networkIds ? { networkIds } : {}),
      ...(input.radiusXZ !== undefined ? { radiusXZ: input.radiusXZ } : {}),
      ...(input.x !== undefined && input.y !== undefined && input.z !== undefined
        ? { x: input.x, y: input.y, z: input.z, ...(input.dimension ? { dimension: input.dimension } : {}) }
        : {}),
    });
    return this.verifyActiveEnvelope(res, "before returning crafting jobs");
  }

  private pruneStaleCommandConfirmations(
    activeWorldId: string,
    activeSessionId: string,
    nowMs: number,
    preserveToken?: string
  ): void {
    for (const [token, entry] of this.pendingCommandConfirmations.entries()) {
      if (token === preserveToken) continue;
      if (
        entry.expiresAtMs <= nowMs ||
        entry.worldId !== activeWorldId ||
        entry.sessionId !== activeSessionId
      ) {
        this.pendingCommandConfirmations.delete(token);
      }
    }
  }

  async worldRunCommand(input: RunCommandInput): Promise<DataEnvelope<RunCommandResult>> {
    if (!this.enableCommandTools) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Tool "world_run_command" is disabled (enableCommandTools=false).'
      );
    }
    if (typeof this.dataSource.runCommand !== "function") {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'The active data source does not support command execution ("world.run_command").',
        { requiredCapability: "world.run_command" }
      );
    }
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "world_run_command input must be a plain object.");
    }
    if (typeof input.command !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "command must be a string.");
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (input.confirmed !== undefined && typeof input.confirmed !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "confirmed must be a boolean.");
    }
    if (input.confirmationToken !== undefined && typeof input.confirmationToken !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "confirmationToken must be a string.");
    }

    const profile = await this.dataSource.getProfile(input.sessionId);
    if (!profile.data.world.isSingleplayer || profile.data.world.openToLan) {
      this.pendingCommandConfirmations.clear();
      throw new AdvisorError(
        "NOT_SINGLEPLAYER",
        "Command execution is disabled outside private singleplayer worlds."
      );
    }
    if (!profile.data.capabilities.includes("world.run_command")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'The active data source does not advertise "world.run_command" capability.',
        { requiredCapability: "world.run_command" }
      );
    }

    const nowMs = Date.now();
    this.pruneStaleCommandConfirmations(
      profile.worldId,
      profile.sessionId,
      nowMs,
      input.confirmationToken?.trim()
    );

    const parsed = parseAndValidateCommand(input.command);

    if (parsed.tier === "safe_whitelist") {
      const result = await this.dataSource.runCommand({
        command: parsed.normalizedCommand,
        sessionId: profile.sessionId,
      });
      return this.verifyCommandEnvelope(result, profile);
    }

    const hasConfirmFlag = input.confirmed === true;
    const rawToken = input.confirmationToken;
    const trimmedToken = rawToken !== undefined ? rawToken.trim() : undefined;
    const hasConfirmationAttempt = input.confirmed !== undefined || rawToken !== undefined;

    if (!hasConfirmFlag && trimmedToken === undefined) {
      const confirmationToken = `cmdconf_${randomUUID()}`;
      const expiresAtMs = nowMs + COMMAND_CONFIRMATION_TTL_MS;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const impactSummary = buildCommandImpactSummary(
        parsed.rootCommand,
        parsed.normalizedCommand
      );

      this.pendingCommandConfirmations.set(confirmationToken, {
        worldId: profile.worldId,
        sessionId: profile.sessionId,
        normalizedCommand: parsed.normalizedCommand,
        expiresAtMs,
      });

      return {
        worldId: profile.worldId,
        sessionId: profile.sessionId,
        dataRevision: profile.dataRevision,
        source: profile.source,
        sampledAt: profile.sampledAt,
        data: {
          executed: false,
          requiresConfirmation: true,
          tier: "confirmation_required",
          normalizedCommand: parsed.normalizedCommand,
          rootCommand: parsed.rootCommand,
          confirmationToken,
          expiresAt,
          impactSummary,
          message: `Confirmation required before executing "/${parsed.normalizedCommand}". Re-call world_run_command with confirmed=true and confirmationToken="${confirmationToken}".`,
        },
      };
    }

    if (hasConfirmationAttempt && (!hasConfirmFlag || !trimmedToken)) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        "Tier 2 command confirmation requires both confirmed=true and a non-empty confirmationToken."
      );
    }

    const entry = this.pendingCommandConfirmations.get(trimmedToken!);
    if (!entry) {
      throw new AdvisorError(
        "CONFLICT",
        "Confirmation token is unknown or has already been consumed; request a new confirmation token."
      );
    }
    if (nowMs >= entry.expiresAtMs) {
      this.pendingCommandConfirmations.delete(trimmedToken!);
      throw new AdvisorError(
        "CONFLICT",
        "Confirmation token has expired; request a new confirmation token."
      );
    }
    if (entry.worldId !== profile.worldId || entry.sessionId !== profile.sessionId) {
      this.pendingCommandConfirmations.delete(trimmedToken!);
      throw new AdvisorError(
        "SESSION_EXPIRED",
        "Confirmation token was issued for a different world or session; call pack_get_profile and request a new confirmation.",
        {
          activeWorldId: profile.worldId,
          activeSessionId: profile.sessionId,
          currentDataRevision: profile.dataRevision,
        }
      );
    }
    if (entry.normalizedCommand !== parsed.normalizedCommand) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `Confirmation token is bound to "/${entry.normalizedCommand}" and cannot be used for "/${parsed.normalizedCommand}".`
      );
    }

    // Consume single-use token before executing upstream command.
    this.pendingCommandConfirmations.delete(trimmedToken!);

    const result = await this.dataSource.runCommand({
      command: parsed.normalizedCommand,
      sessionId: profile.sessionId,
      confirmed: true,
      confirmationToken: trimmedToken,
    });
    return this.verifyCommandEnvelope(result, profile);
  }

  private async verifyCommandEnvelope(
    result: DataEnvelope<RunCommandResult>,
    initialProfile: DataEnvelope<PackProfile>
  ): Promise<DataEnvelope<RunCommandResult>> {
    if (
      result.worldId !== initialProfile.worldId ||
      result.sessionId !== initialProfile.sessionId ||
      result.dataRevision < initialProfile.dataRevision
    ) {
      throw new AdvisorError(
        "SESSION_EXPIRED",
        "Active world or session changed during command execution.",
        {
          activeWorldId: result.worldId,
          activeSessionId: result.sessionId,
          currentDataRevision: result.dataRevision,
          expectedWorldId: initialProfile.worldId,
          expectedSessionId: initialProfile.sessionId,
          expectedDataRevision: initialProfile.dataRevision,
        }
      );
    }

    const current = await this.dataSource.getProfile(result.sessionId);
    if (!current.data.world.isSingleplayer || current.data.world.openToLan) {
      throw new AdvisorError(
        "NOT_SINGLEPLAYER",
        "World opened to LAN or left private singleplayer during command execution."
      );
    }
    if (
      current.worldId !== result.worldId ||
      current.sessionId !== result.sessionId ||
      current.dataRevision < result.dataRevision
    ) {
      throw new AdvisorError(
        "SESSION_EXPIRED",
        "Active world or session changed after command execution.",
        {
          activeWorldId: current.worldId,
          activeSessionId: current.sessionId,
          currentDataRevision: current.dataRevision,
          expectedWorldId: result.worldId,
          expectedSessionId: result.sessionId,
          expectedDataRevision: result.dataRevision,
        }
      );
    }

    return result;
  }

  async patternOutputter(
    input: PatternOutputterInput
  ): Promise<DataEnvelope<PatternOutputterResult>> {
    if (!this.enablePatternOutputterTools) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'Tool "pattern_outputter" is disabled (enablePatternOutputterTools=false).'
      );
    }
    if (typeof this.dataSource.patternOutputter !== "function") {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'The active data source does not support "storage.pattern_outputter".',
        { requiredCapability: "storage.pattern_outputter" }
      );
    }
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "pattern_outputter input must be a plain object.");
    }
    const validActions = new Set<PatternOutputterAction>(["list", "status", "preview", "confirm", "stop"]);
    if (!validActions.has(input.action)) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        'action must be one of "list", "status", "preview", "confirm", or "stop".'
      );
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (input.action !== "list") {
      if (
        typeof input.x !== "number" ||
        !Number.isInteger(input.x) ||
        typeof input.y !== "number" ||
        !Number.isInteger(input.y) ||
        typeof input.z !== "number" ||
        !Number.isInteger(input.z)
      ) {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          `Integer x, y, and z coordinates are required for action="${input.action}".`
        );
      }
    }
    if (input.action === "preview") {
      if (typeof input.networkId !== "string" || input.networkId.trim().length === 0) {
        throw new AdvisorError("INVALID_ARGUMENT", 'networkId is required for action="preview".');
      }
      if (typeof input.targetItemId !== "string" || !input.targetItemId.trim()) {
        throw new AdvisorError("INVALID_ARGUMENT", 'targetItemId is required for action="preview".');
      }
    }
    if (input.action === "confirm") {
      if (typeof input.previewId !== "string" || input.previewId.trim().length === 0) {
        throw new AdvisorError("INVALID_ARGUMENT", 'previewId is required for action="confirm".');
      }
    }
    if ((input.action === "confirm" || input.action === "stop") && !input.instanceId?.trim()) {
      throw new AdvisorError("INVALID_ARGUMENT", "instanceId is required to confirm or stop a batch.");
    }
    if (input.action === "stop" && !input.batchId?.trim()) {
      throw new AdvisorError("INVALID_ARGUMENT", "batchId is required to stop a batch.");
    }

    const profile = await this.dataSource.getProfile(input.sessionId);
    if (!profile.data.world.isSingleplayer || profile.data.world.openToLan) {
      throw new AdvisorError(
        "NOT_SINGLEPLAYER",
        "ME Pattern Outputter is disabled outside private singleplayer worlds."
      );
    }
    if (!profile.data.capabilities.includes("storage.pattern_outputter")) {
      throw new AdvisorError(
        "CAPABILITY_UNAVAILABLE",
        'The active data source does not expose "storage.pattern_outputter".',
        { requiredCapability: "storage.pattern_outputter" }
      );
    }
    if (input.dataRevision !== undefined && input.dataRevision !== profile.dataRevision) {
      throw new AdvisorError(
        "SESSION_EXPIRED",
        `Recipe revision ${input.dataRevision} is stale; current revision is ${profile.dataRevision}.`,
        {
          activeWorldId: profile.worldId,
          activeSessionId: profile.sessionId,
          currentDataRevision: profile.dataRevision,
        }
      );
    }

    let gapPlan: PatternGapPlan | undefined;
    let bridgeSelectedRecipeIds: string[] | undefined = input.selectedRecipeIds;
    if (input.action === "preview") {
      const preferredRecipes = validatePreferredRecipes(input.preferredRecipes ?? {});
      let analysis = await this.storageNetworkPatterns({
        action: "analyze_gaps",
        sessionId: profile.sessionId,
        dataRevision: profile.dataRevision,
        networkId: input.networkId,
        targetItemId: input.targetItemId,
        targetComponentsKey: input.targetComponentsKey,
        quantity: input.quantity,
        preferredRecipes,
        reviewRoutes: true,
      });
      gapPlan = analysis.data.gapPlan;
      if (!gapPlan || gapPlan.patternsIncompleteReason) {
        throw new AdvisorError("CONFLICT", gapPlan?.patternsIncompleteReason ?? "Pattern analysis is unavailable.");
      }
      if (input.selectedRecipeIds !== undefined) {
        if (!Array.isArray(input.selectedRecipeIds) || input.selectedRecipeIds.some((id) => typeof id !== "string" || !id.trim())) {
          throw new AdvisorError("INVALID_ARGUMENT", "selectedRecipeIds must be an array of non-empty recipe IDs.");
        }
        const choices = gapPlan.routeChoices ?? [];
        const selected = [...new Set(input.selectedRecipeIds)];
        if (selected.length !== choices.length) {
          throw new AdvisorError("INVALID_ARGUMENT", "Select exactly one available recipe for every routeChoice.");
        }
        const chosenItems = new Set<string>();
        for (const recipeId of selected) {
          const choice = choices.find((route) => route.options.some((option) => option.recipeId === recipeId));
          if (!choice) throw new AdvisorError("INVALID_ARGUMENT", `selectedRecipeIds contains an unavailable route: ${recipeId}`);
          if (chosenItems.has(choice.itemKey)) {
            throw new AdvisorError("INVALID_ARGUMENT", `Select exactly one available recipe for routeChoice "${choice.itemKey}".`);
          }
          chosenItems.add(choice.itemKey);
          preferredRecipes[choice.itemKey] = recipeId;
        }
        if (chosenItems.size !== choices.length) {
          throw new AdvisorError("INVALID_ARGUMENT", "Select exactly one available recipe for every routeChoice.");
        }
        analysis = await this.storageNetworkPatterns({
          action: "analyze_gaps", sessionId: profile.sessionId, dataRevision: profile.dataRevision,
          networkId: input.networkId, targetItemId: input.targetItemId,
          targetComponentsKey: input.targetComponentsKey, quantity: input.quantity,
          preferredRecipes, reviewRoutes: true,
        });
        gapPlan = analysis.data.gapPlan;
        if (!gapPlan || gapPlan.patternsIncompleteReason) {
          throw new AdvisorError("CONFLICT", gapPlan?.patternsIncompleteReason ?? "Pattern analysis is unavailable.");
        }
        // Bridge applies selectedRecipeIds as a strict whitelist over candidates; since Advisor has
        // already resolved routeChoices into gapPlan.missingPatterns, clear it so unambiguous
        // intermediates (e.g. minecraft:bow) are not silently filtered out.
        bridgeSelectedRecipeIds = undefined;
      }
    }
    const result = await this.dataSource.patternOutputter({
      action: input.action,
      sessionId: profile.sessionId,
      dataRevision: profile.dataRevision,
      ...(input.dimension !== undefined ? { dimension: input.dimension } : {}),
      ...(input.x !== undefined ? { x: input.x } : {}),
      ...(input.y !== undefined ? { y: input.y } : {}),
      ...(input.z !== undefined ? { z: input.z } : {}),
      ...(input.networkId !== undefined ? { networkId: input.networkId } : {}),
      ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
      ...(input.previewId !== undefined ? { previewId: input.previewId } : {}),
      ...(input.batchId !== undefined ? { batchId: input.batchId } : {}),
      ...(input.radiusXZ !== undefined ? { radiusXZ: input.radiusXZ } : {}),
      ...(gapPlan ? { candidates: gapPlan.missingPatterns } : {}),
      ...(bridgeSelectedRecipeIds !== undefined ? { selectedRecipeIds: bridgeSelectedRecipeIds } : {}),
      ...(input.includePreviouslyEmitted !== undefined
        ? { includePreviouslyEmitted: input.includePreviouslyEmitted }
        : {}),
    });
    this.assertEnvelopeMatches(result, profile, `during pattern_outputter(${input.action})`);
    const verified = await this.verifyActiveEnvelope(result, `during pattern_outputter(${input.action})`);
    if (!gapPlan) return verified;
    const routeSelectionRequired = (gapPlan.routeChoices?.length ?? 0) > 0;
    return { ...verified, data: {
      ...verified.data, gapPlan,
      ...(routeSelectionRequired ? {
        routeSelectionRequired: true,
        routeSelectionMessage: "toEmit is empty because items have multiple valid recipes and need your choice. gapPlan.routeChoices lists each item, its options, and the recommended recipe. Preview again with one selectedRecipeIds entry per routeChoice.",
      } : {}),
    } };
  }

  async playLogList(input?: PlayLogListInput): Promise<DataEnvelope<PlayLogListResult>> {
    if (input !== undefined && !isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "playlog_list input must be a plain object.");
    }
    const raw = input ?? {};
    if (raw.sessionId !== undefined && typeof raw.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (raw.worldId !== undefined && (typeof raw.worldId !== "string" || !raw.worldId.trim())) {
      throw new AdvisorError("INVALID_ARGUMENT", "worldId must be a non-empty string.");
    }
    if (
      raw.status !== undefined &&
      raw.status !== "all" &&
      raw.status !== "active" &&
      raw.status !== "pending_summary" &&
      raw.status !== "saved" &&
      raw.status !== "skipped"
    ) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        'status must be "all", "active", "pending_summary", "saved", or "skipped".'
      );
    }
    if (raw.query !== undefined && typeof raw.query !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "query must be a string.");
    }
    if (
      raw.limit !== undefined &&
      (typeof raw.limit !== "number" || !Number.isInteger(raw.limit) || raw.limit <= 0 || raw.limit > 200)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "limit must be an integer between 1 and 200.");
    }
    if (
      raw.order !== undefined &&
      raw.order !== "newest_first" &&
      raw.order !== "oldest_first"
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", 'order must be "newest_first" or "oldest_first".');
    }

    let verified: DataEnvelope<PackProfile>;
    try {
      const profile = await this.dataSource.getProfile(raw.sessionId);
      verified = await this.verifyActiveEnvelope(profile, "before listing play logs");
    } catch (err) {
      if (err instanceof AdvisorError && err.code === "BRIDGE_OFFLINE") {
        const offline = this.resolveOfflinePlayLogWorld(raw.worldId);
        if (!offline) {
          if (raw.worldId?.trim()) {
            throw new AdvisorError(
              "NOT_FOUND",
              `No saved play log archive or ended session event found for worldId "${raw.worldId.trim()}".`
            );
          }
          throw err;
        }
        await this.playLogStore.pollEndedSessionEvents(offline.world, {
          overrideSessionEventsDir: offline.sessionsDir,
        });
        const data = await this.playLogStore.list(offline.world, raw, true);
        return {
          worldId: offline.worldId,
          sessionId: offline.sessionId,
          dataRevision: offline.dataRevision,
          source: this.dataSource.kind,
          sampledAt: new Date().toISOString(),
          data,
        };
      }
      throw err;
    }

    if (raw.worldId !== undefined && raw.worldId.trim() !== verified.worldId) {
      throw new AdvisorError(
        "CONFLICT",
        `Requested worldId "${raw.worldId.trim()}" does not match active world "${verified.worldId}".`,
        { requestedWorldId: raw.worldId.trim(), activeWorldId: verified.worldId }
      );
    }

    this.rememberActiveWorld(verified);
    await this.playLogStore.syncWorldSession(verified.data.world, verified.sessionId, {
      dataRevision: verified.dataRevision,
      liveSession: verified.data.activeSession,
      nowIso: verified.sampledAt,
      mode: "live_verify",
    });
    const data = await this.playLogStore.list(verified.data.world, raw, false);
    return {
      worldId: verified.worldId,
      sessionId: verified.sessionId,
      dataRevision: verified.dataRevision,
      source: verified.source,
      sampledAt: verified.sampledAt,
      data,
    };
  }

  async playLogEdit(input: PlayLogEditInput): Promise<DataEnvelope<PlayLogEditResult>> {
    if (!isPlainObject(input)) {
      throw new AdvisorError("INVALID_ARGUMENT", "playlog_edit input must be a plain object.");
    }
    if (input.sessionId !== undefined && typeof input.sessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }
    if (input.worldId !== undefined && (typeof input.worldId !== "string" || !input.worldId.trim())) {
      throw new AdvisorError("INVALID_ARGUMENT", "worldId must be a non-empty string.");
    }
    if (
      input.action !== "note" &&
      input.action !== "save_summary" &&
      input.action !== "skip"
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", 'action must be "note", "save_summary", or "skip".');
    }
    if (
      input.mode !== undefined &&
      input.mode !== "append" &&
      input.mode !== "replace"
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", 'mode must be "append" or "replace".');
    }
    if (
      input.expectedRevision !== undefined &&
      (typeof input.expectedRevision !== "number" || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0)
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "expectedRevision must be a non-negative integer.");
    }
    if (input.targetSessionId !== undefined && (typeof input.targetSessionId !== "string" || !input.targetSessionId.trim())) {
      throw new AdvisorError("INVALID_ARGUMENT", "targetSessionId must be a non-empty string.");
    }
    if (input.summary !== undefined && typeof input.summary !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "summary must be a string.");
    }
    if (
      input.completedItems !== undefined &&
      (!Array.isArray(input.completedItems) || !input.completedItems.every((s) => typeof s === "string"))
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "completedItems must be an array of strings.");
    }
    if (
      input.openIssues !== undefined &&
      (!Array.isArray(input.openIssues) || !input.openIssues.every((s) => typeof s === "string"))
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "openIssues must be an array of strings.");
    }
    if (
      input.nextSteps !== undefined &&
      (!Array.isArray(input.nextSteps) || !input.nextSteps.every((s) => typeof s === "string"))
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "nextSteps must be an array of strings.");
    }
    if (input.issuesResolved !== undefined) {
      if (!Array.isArray(input.issuesResolved)) {
        throw new AdvisorError("INVALID_ARGUMENT", "issuesResolved must be an array of objects.");
      }
      for (const [idx, item] of input.issuesResolved.entries()) {
        if (
          !isPlainObject(item) ||
          typeof item.cause !== "string" ||
          typeof item.resolution !== "string" ||
          (item.topic !== undefined && typeof item.topic !== "string")
        ) {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            `issuesResolved[${idx}] must have string cause and resolution (and optional string topic).`
          );
        }
      }
    }
    if (input.overwriteExisting !== undefined && typeof input.overwriteExisting !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "overwriteExisting must be a boolean.");
    }
    if (input.reason !== undefined && typeof input.reason !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "reason must be a string.");
    }

    let verified: DataEnvelope<PackProfile>;
    try {
      const profile = await this.dataSource.getProfile(input.sessionId);
      verified = await this.verifyActiveEnvelope(profile, `before playlog_edit(${input.action})`);
    } catch (err) {
      if (err instanceof AdvisorError && err.code === "BRIDGE_OFFLINE") {
        if (input.action === "note") {
          throw err;
        }
        const offline = this.resolveOfflinePlayLogWorld(input.worldId);
        if (!offline) {
          if (input.worldId?.trim()) {
            throw new AdvisorError(
              "NOT_FOUND",
              `No saved play log archive or ended session event found for worldId "${input.worldId.trim()}".`
            );
          }
          throw err;
        }
        await this.playLogStore.pollEndedSessionEvents(offline.world, {
          overrideSessionEventsDir: offline.sessionsDir,
        });
        let data: PlayLogEditResult;
        if (input.action === "save_summary") {
          const targetId = input.targetSessionId?.trim();
          const fallbackQuest = targetId
            ? this.buildFallbackQuestProgress(offline.worldId, targetId)
            : undefined;
          data = await this.playLogStore.saveSummary(offline.world, input, fallbackQuest, true);
        } else {
          data = await this.playLogStore.skipSession(offline.world, undefined, input, true);
        }
        return {
          worldId: offline.worldId,
          sessionId: offline.sessionId,
          dataRevision: offline.dataRevision,
          source: this.dataSource.kind,
          sampledAt: new Date().toISOString(),
          data,
        };
      }
      throw err;
    }

    if (input.worldId !== undefined && input.worldId.trim() !== verified.worldId) {
      throw new AdvisorError(
        "CONFLICT",
        `Requested worldId "${input.worldId.trim()}" does not match active world "${verified.worldId}".`,
        { requestedWorldId: input.worldId.trim(), activeWorldId: verified.worldId }
      );
    }

    this.rememberActiveWorld(verified);
    await this.playLogStore.syncWorldSession(verified.data.world, verified.sessionId, {
      dataRevision: verified.dataRevision,
      liveSession: verified.data.activeSession,
      nowIso: verified.sampledAt,
      mode: "live_verify",
    });

    let data: PlayLogEditResult;
    if (input.action === "note") {
      data = await this.playLogStore.recordActiveNote(
        verified.data.world,
        verified.sessionId,
        input
      );
    } else if (input.action === "save_summary") {
      const targetId = input.targetSessionId?.trim();
      const fallbackQuest = targetId
        ? this.buildFallbackQuestProgress(verified.worldId, targetId)
        : undefined;
      data = await this.playLogStore.saveSummary(
        verified.data.world,
        input,
        fallbackQuest,
        false
      );
    } else {
      data = await this.playLogStore.skipSession(
        verified.data.world,
        verified.sessionId,
        input,
        false
      );
    }

    return {
      worldId: verified.worldId,
      sessionId: verified.sessionId,
      dataRevision: verified.dataRevision,
      source: verified.source,
      sampledAt: verified.sampledAt,
      data,
    };
  }
}

function normalizeStringList(raw: unknown, fieldName: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new AdvisorError("INVALID_ARGUMENT", `${fieldName} must be an array of strings.`);
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const val = raw[i];
    if (typeof val !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", `${fieldName}[${i}] must be a string.`);
    }
    const trimmed = val.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

function validatePrivateQuestUpserts(raw: unknown): PrivateQuestUpsertSpec[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AdvisorError("INVALID_ARGUMENT", "quests must be a non-empty array for action=upsert.");
  }
  const out: PrivateQuestUpsertSpec[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      throw new AdvisorError("INVALID_ARGUMENT", `quests[${i}] must be a plain object.`);
    }
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (!title) {
      throw new AdvisorError("INVALID_ARGUMENT", `quests[${i}].title must be a non-empty string.`);
    }
    const depMode = item.dependencyMode === undefined ? "all" : item.dependencyMode;
    if (depMode !== "all" && depMode !== "any") {
      throw new AdvisorError("INVALID_ARGUMENT", `quests[${i}].dependencyMode must be "all" or "any".`);
    }
    const description = normalizeStringList(item.description, `quests[${i}].description`);
    const dependencies = normalizeStringList(item.dependencies, `quests[${i}].dependencies`);

    if (!Array.isArray(item.tasks) || item.tasks.length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", `quests[${i}].tasks must be a non-empty array.`);
    }
    const tasks: PrivateQuestTaskSpec[] = [];
    const seenTaskIds = new Set<string>();
    let hasCheckmark = false;
    for (let t = 0; t < item.tasks.length; t += 1) {
      const rawTask = item.tasks[t];
      if (!isPlainObject(rawTask)) {
        throw new AdvisorError("INVALID_ARGUMENT", `quests[${i}].tasks[${t}] must be a plain object.`);
      }
      const explicitTaskId = typeof rawTask.id === "string" && rawTask.id.trim() ? rawTask.id.trim() : undefined;
      if (explicitTaskId) {
        if (seenTaskIds.has(explicitTaskId)) {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            `quests[${i}].tasks contains duplicate task id "${explicitTaskId}".`
          );
        }
        seenTaskIds.add(explicitTaskId);
      }
      if (rawTask.type !== "item" && rawTask.type !== "checkmark") {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          `quests[${i}].tasks[${t}].type must be "item" or "checkmark".`
        );
      }
      if (rawTask.type === "checkmark") {
        hasCheckmark = true;
        tasks.push({
          ...(typeof rawTask.id === "string" && rawTask.id.trim() ? { id: rawTask.id.trim() } : {}),
          type: "checkmark",
          ...(typeof rawTask.title === "string" && rawTask.title.trim() ? { title: rawTask.title.trim() } : {}),
        });
      } else {
        const itemId = typeof rawTask.itemId === "string" ? rawTask.itemId.trim() : "";
        if (!itemId) {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            `quests[${i}].tasks[${t}].itemId is required for item tasks.`
          );
        }
        const count = rawTask.count === undefined ? 1 : rawTask.count;
        if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            `quests[${i}].tasks[${t}].count must be a positive integer.`
          );
        }
        tasks.push({
          ...(typeof rawTask.id === "string" && rawTask.id.trim() ? { id: rawTask.id.trim() } : {}),
          type: "item",
          itemId,
          count,
          consumeItems: rawTask.consumeItems === true,
          ...(typeof rawTask.title === "string" && rawTask.title.trim() ? { title: rawTask.title.trim() } : {}),
        });
      }
    }

    if (hasCheckmark && description.length === 0) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `quests[${i}] contains a checkmark task and must include non-empty observable acceptance criteria in description.`
      );
    }

    out.push({
      ...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
      ...(typeof item.key === "string" && item.key.trim() ? { key: item.key.trim() } : {}),
      title,
      ...(typeof item.subtitle === "string" ? { subtitle: item.subtitle } : {}),
      description,
      ...(typeof item.iconItemId === "string" && item.iconItemId.trim()
        ? { iconItemId: item.iconItemId.trim() }
        : {}),
      ...(typeof item.x === "number" && Number.isFinite(item.x) ? { x: item.x } : {}),
      ...(typeof item.y === "number" && Number.isFinite(item.y) ? { y: item.y } : {}),
      dependencyMode: depMode,
      dependencies,
      tasks,
    });
  }
  return out;
}
