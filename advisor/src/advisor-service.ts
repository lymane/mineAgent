import { calculateBom, type BomResult } from "./bom.js";
import {
  CLIENT_UI_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
  type BlockInspectInput,
  type BlockInspectResult,
  type BlockPos3,
  type DataEnvelope,
  type EnvelopeMeta,
  type ExposedToolName,
  type GameDataSource,
  type HighlightInput,
  type HighlightResult,
  type InventoryQueryInput,
  type InventoryQueryOptions,
  type InventorySnapshot,
  type JeiBookmarkInput,
  type JeiBookmarkResult,
  type PackProfile,
  type PlayerContext,
  type QuestNode,
  type QuestPlanFilters,
  type QuestPlanInput,
  type QuestPlanResult,
  type RecipeQueryInput,
  type RecipeQueryResult,
} from "./contracts.js";
import { AdvisorError } from "./errors.js";
import { normalizeInventoryScope } from "./inventory-scope.js";
import type { RecipePreferenceStore } from "./workspace.js";

export interface BomToolInput {
  targetItemId: string;
  targetComponentsKey?: string;
  quantity: number;
  sessionId?: string;
  dataRevision?: number;
  useVisibleInventory?: boolean;
  inventoryScope?: string;
  preferredRecipes?: Record<string, string>;
  stopAtItems?: string[];
  maxSteps?: number;
}

export interface BomToolOutput {
  bom: BomResult;
  inventoryScope: string | null;
  inventoryComplete: boolean;
  omittedScopes: string[];
}

const TOOL_ALLOW_LIST = new Set<string>(READ_ONLY_TOOL_NAMES);
const UI_TOOL_ALLOW_LIST = new Set<string>(CLIENT_UI_TOOL_NAMES);

export interface AdvisorServiceOptions {
  enableClientUiTools?: boolean;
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

export class AdvisorService {
  private readonly dataSource: GameDataSource;
  private readonly preferenceStore?: RecipePreferenceStore;
  private readonly enableClientUiTools: boolean;

  constructor(
    dataSource: GameDataSource,
    preferenceStore?: RecipePreferenceStore,
    options?: AdvisorServiceOptions
  ) {
    this.dataSource = dataSource;
    this.preferenceStore = preferenceStore;
    this.enableClientUiTools = options?.enableClientUiTools ?? false;
  }

  isToolAllowed(name: string): name is ExposedToolName {
    if (TOOL_ALLOW_LIST.has(name)) return true;
    return this.enableClientUiTools && UI_TOOL_ALLOW_LIST.has(name);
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
    return this.verifyActiveEnvelope(profile, "before returning pack profile");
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

    const normalizedScope = normalizeInventoryScope(rawScope, "scope");
    if (rawSessionId !== undefined && typeof rawSessionId !== "string") {
      throw new AdvisorError("INVALID_ARGUMENT", "sessionId must be a string.");
    }

    const options: InventoryQueryOptions = {};
    if (rawOptions.itemId !== undefined) {
      if (typeof rawOptions.itemId !== "string" || rawOptions.itemId.trim().length === 0) {
        throw new AdvisorError("INVALID_ARGUMENT", "itemId must be a non-empty string.");
      }
      options.itemId = rawOptions.itemId.trim();
    }
    if (rawOptions.componentsKey !== undefined) {
      if (typeof rawOptions.componentsKey !== "string" || rawOptions.componentsKey.trim().length === 0) {
        throw new AdvisorError("INVALID_ARGUMENT", "componentsKey must be a non-empty string.");
      }
      options.componentsKey = rawOptions.componentsKey.trim();
    }
    if (rawOptions.radiusXZ !== undefined) {
      if (
        typeof rawOptions.radiusXZ !== "number" ||
        !Number.isInteger(rawOptions.radiusXZ) ||
        rawOptions.radiusXZ < 1 ||
        rawOptions.radiusXZ > 32
      ) {
        throw new AdvisorError("INVALID_ARGUMENT", "radiusXZ must be an integer between 1 and 32.");
      }
      options.radiusXZ = rawOptions.radiusXZ;
    }
    if (rawOptions.radiusY !== undefined) {
      if (
        typeof rawOptions.radiusY !== "number" ||
        !Number.isInteger(rawOptions.radiusY) ||
        rawOptions.radiusY < 1 ||
        rawOptions.radiusY > 16
      ) {
        throw new AdvisorError("INVALID_ARGUMENT", "radiusY must be an integer between 1 and 16.");
      }
      options.radiusY = rawOptions.radiusY;
    }
    if (rawOptions.cursor !== undefined) {
      if (typeof rawOptions.cursor !== "string" || rawOptions.cursor.trim().length === 0) {
        throw new AdvisorError("INVALID_ARGUMENT", "cursor must be a non-empty string.");
      }
      options.cursor = rawOptions.cursor.trim();
    }
    if (rawOptions.page !== undefined) {
      if (
        typeof rawOptions.page !== "number" ||
        !Number.isInteger(rawOptions.page) ||
        rawOptions.page < 0
      ) {
        throw new AdvisorError("INVALID_ARGUMENT", "page must be a non-negative integer.");
      }
      options.page = rawOptions.page;
    }
    if (rawOptions.limit !== undefined) {
      if (
        typeof rawOptions.limit !== "number" ||
        !Number.isInteger(rawOptions.limit) ||
        rawOptions.limit < 1 ||
        rawOptions.limit > 100
      ) {
        throw new AdvisorError("INVALID_ARGUMENT", "limit must be an integer between 1 and 100.");
      }
      options.limit = rawOptions.limit;
    }
    if (rawOptions.includePlayer !== undefined) {
      if (typeof rawOptions.includePlayer !== "boolean") {
        throw new AdvisorError("INVALID_ARGUMENT", "includePlayer must be a boolean.");
      }
      options.includePlayer = rawOptions.includePlayer;
    }

    const hasOptions = Object.keys(options).length > 0;
    const snapshot = hasOptions
      ? await this.dataSource.getInventory(normalizedScope, rawSessionId, options)
      : await this.dataSource.getInventory(normalizedScope, rawSessionId);
    return this.verifyActiveEnvelope(snapshot, "before returning inventory snapshot");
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

    const progress = await this.dataSource.getQuestProgress(normalized.sessionId);
    await this.verifyActiveEnvelope(progress, "before returning quest path");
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

    return {
      worldId: progress.worldId,
      sessionId: progress.sessionId,
      dataRevision: progress.dataRevision,
      source: progress.source,
      sampledAt: progress.sampledAt,
      data: {
        teamId: progress.data.teamId,
        teamName: progress.data.teamName,
        nodes: filtered,
        totalNodeCount: allNodes.length,
        appliedFilters,
      },
    };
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
    const normalizedInventoryScope = normalizeInventoryScope(input.inventoryScope, "inventoryScope");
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

    // Fetch all recipe pages bound to the same worldId, sessionId, and dataRevision.
    const allRecipes = [];
    const seenRecipeIds = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.dataSource.queryRecipes({
        sessionId: profile.sessionId,
        dataRevision: profile.dataRevision,
        cursor,
        limit: 200,
      });
      this.assertEnvelopeMatches(page, profile, "while querying recipes for BOM calculation");
      for (const r of page.data.items) {
        if (!seenRecipeIds.has(r.recipeId)) {
          seenRecipeIds.add(r.recipeId);
          allRecipes.push(r);
        }
      }
      cursor = page.data.nextCursor ?? undefined;
    } while (cursor);

    // For live data sources that only query recipes on demand by itemKey (e.g. AIM),
    // perform a bounded BFS fetch starting from targetItemId if not yet present.
    const targetTrimmed = input.targetItemId.trim();
    const hasTargetRecipe = allRecipes.some((r) => r.outputs.some((o) => o.itemId === targetTrimmed));
    if (!hasTargetRecipe && this.dataSource.kind !== "mock") {
      const stopSet = new Set(input.stopAtItems ?? []);
      const visitedItems = new Set<string>();
      const queue: string[] = [targetTrimmed];
      const maxOnDemandItems = 25;

      while (queue.length > 0 && visitedItems.size < maxOnDemandItems) {
        const nextItem = queue.shift()!;
        if (visitedItems.has(nextItem) || stopSet.has(nextItem)) continue;
        visitedItems.add(nextItem);

        const itemPage = await this.dataSource.queryRecipes({
          sessionId: profile.sessionId,
          dataRevision: profile.dataRevision,
          itemKey: nextItem,
          limit: 50,
        });
        this.assertEnvelopeMatches(itemPage, profile, "while querying on-demand recipes for BOM calculation");
        for (const r of itemPage.data.items) {
          if (!seenRecipeIds.has(r.recipeId)) {
            seenRecipeIds.add(r.recipeId);
            allRecipes.push(r);
          }
          if (!r.incomplete) {
            for (const ing of r.inputs) {
              const childId = ing.itemId ?? ing.candidates[0];
              if (childId && !visitedItems.has(childId) && !stopSet.has(childId)) {
                queue.push(childId);
              }
            }
          }
        }
      }
    }

    const useInventory = input.useVisibleInventory ?? true;
    let inventory: InventorySnapshot | null = null;
    if (useInventory) {
      const snap = await this.dataSource.getInventory(normalizedInventoryScope, profile.sessionId);
      this.assertEnvelopeMatches(snap, profile, "while reading inventory for BOM calculation");
      inventory = snap.data;
    }

    await this.verifyActiveEnvelope(profile, "before returning BOM calculation");

    const bom = calculateBom({
      targetItemId: input.targetItemId.trim(),
      targetComponentsKey: input.targetComponentsKey,
      quantity: input.quantity,
      recipes: allRecipes,
      inventory: inventory ? inventory.items : null,
      preferredRecipes: mergedPreferred,
      stopAtItems: input.stopAtItems,
      maxSteps: input.maxSteps,
    });

    return {
      worldId: profile.worldId,
      sessionId: profile.sessionId,
      dataRevision: profile.dataRevision,
      source: profile.source,
      sampledAt: profile.sampledAt,
      data: {
        bom,
        inventoryScope: inventory?.scope ?? null,
        inventoryComplete: inventory?.complete ?? false,
        omittedScopes: inventory?.omittedScopes ?? [],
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

    const result = await this.dataSource.highlightBlocks({
      action: "highlight",
      dimension: input.dimension.trim(),
      positions: normalizedPositions,
      durationSeconds,
      ...(label !== undefined ? { label } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(expectedBlockId !== undefined ? { expectedBlockId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
    return this.verifyActiveEnvelope(result, "before returning highlight result");
  }
}
