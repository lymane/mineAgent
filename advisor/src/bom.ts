import type { ItemStack, RecipeIngredient, RecipeRecord } from "./contracts.js";

export interface BomRequest {
  targetItemId: string;
  targetComponentsKey?: string;
  quantity: number;
  recipes: RecipeRecord[];
  /**
   * Visible inventory snapshot. Pass `null` when inventory is unknown:
   * gross requirements will still be calculated while net deficits stay `null`.
   */
  inventory: ItemStack[] | null;
  /** One-shot map of makeItemKey(itemId, componentsKey) -> preferred recipeId. */
  preferredRecipes?: Record<string, string>;
  /** Optional set of itemKeys to stop expanding (e.g. already automated). */
  stopAtItems?: string[];
  /** Max number of recipe expansions to prevent runaway graphs. */
  maxSteps?: number;
}

export type PreferredRecipeFallbackReason =
  | "recipe_not_found"
  | "output_mismatch"
  | "incomplete_recipe"
  | "cycle_conflict"
  | "satisfied_by_inventory"
  | "automated_stop"
  | "budget_limit"
  | "not_needed";

export interface RecipeSelection {
  itemKey: string;
  preferredRecipeId?: string;
  adoptedRecipeId: string | null;
  adoptedProcess?: string;
  usedPreferred?: boolean;
  fallbackReason?: PreferredRecipeFallbackReason;
  fallbackMessage?: string;
}

export interface BomStep {
  recipeId: string;
  process: string;
  outputKey: string;
  batches: number;
  produced: number;
  source: string;
  craftableInNetwork?: boolean;
  patternCount?: number;
}

export interface BomLine {
  itemKey: string;
  grossRequired: number;
  fromInventory: number;
  netDeficit: number | null;
  reason?: "raw_material" | "cycle_external" | "unparsed_recipe" | "automated_stop" | "budget_limit";
}

export interface ProbabilisticByproduct {
  itemKey: string;
  expectedAmount: number;
  chance: number;
  fromRecipeId: string;
}

export interface BomResult {
  targetKey: string;
  requested: number;
  inventoryKnown: boolean;
  steps: BomStep[];
  /** Leftover items produced beyond demand (e.g. batch rounding). */
  surplus: Record<string, number>;
  /** Required catalysts (not consumed). */
  catalysts: string[];
  /** Expected values of probabilistic outputs. */
  byproducts: ProbabilisticByproduct[];
  /** Leaf requirements and unresolved materials. */
  materials: BomLine[];
  /** Raw items needing manual confirmation (unparsed / cycle / budget / tag ambiguity). */
  pendingConfirmation: string[];
  truncated: boolean;
  recipeSelections: RecipeSelection[];
}

export function makeItemKey(itemId: string, componentsKey?: string): string {
  return componentsKey ? `${itemId}#${componentsKey}` : itemId;
}

function buildStockPool(inventory: ItemStack[] | null): Map<string, number> {
  const pool = new Map<string, number>();
  if (!inventory) return pool;
  for (const stack of inventory) {
    if (stack.count <= 0) continue;
    const key = makeItemKey(stack.itemId, stack.componentsKey);
    pool.set(key, (pool.get(key) ?? 0) + stack.count);
  }
  return pool;
}

function findPrimaryOutput(recipe: RecipeRecord, targetKey: string) {
  return recipe.outputs.find(
    (o) => makeItemKey(o.itemId, o.componentsKey) === targetKey && (o.chance ?? 1) >= 1 && o.amount > 0
  );
}

function findRecipesForOutput(recipes: ReadonlyArray<RecipeRecord>, targetKey: string): RecipeRecord[] {
  return recipes.filter((r) =>
    r.outputs.some((o) => makeItemKey(o.itemId, o.componentsKey) === targetKey && (o.chance ?? 1) >= 1)
  );
}

function pickIngredientKey(ing: RecipeIngredient, pool: Map<string, number>): { key: string; ambiguousTag: boolean } {
  if (ing.itemId) {
    return { key: makeItemKey(ing.itemId, ing.componentsKey), ambiguousTag: false };
  }
  // For Tag ingredients, prefer a stocked candidate, then a vanilla candidate, else first candidate.
  if (ing.candidates.length > 0) {
    const stocked = ing.candidates.find((c) => (pool.get(makeItemKey(c, ing.componentsKey)) ?? 0) > 0);
    const vanilla = stocked ? undefined : ing.candidates.find((c) => isVanillaItem(c));
    return {
      key: makeItemKey(stocked ?? vanilla ?? ing.candidates[0]!, ing.componentsKey),
      ambiguousTag: ing.candidates.length > 1,
    };
  }
  return { key: ing.tag ?? "unknown", ambiguousTag: Boolean(ing.tag) };
}

interface PreferredValidationFailure {
  reason: PreferredRecipeFallbackReason;
  message: string;
}

function validatePreferredRecipe(
  recipes: RecipeRecord[],
  itemKey: string,
  preferredId: string,
  path: Set<string>
): { recipe: RecipeRecord | null; failure: PreferredValidationFailure | null } {
  const preferred = recipes.find((r) => r.recipeId === preferredId);
  if (!preferred) {
    return {
      recipe: null,
      failure: {
        reason: "recipe_not_found",
        message: `Preferred recipe "${preferredId}" for "${itemKey}" was not found in active recipes.`,
      },
    };
  }

  if (!findPrimaryOutput(preferred, itemKey)) {
    return {
      recipe: preferred,
      failure: {
        reason: "output_mismatch",
        message: `Preferred recipe "${preferredId}" does not produce a guaranteed positive output for "${itemKey}".`,
      },
    };
  }

  if (preferred.incomplete) {
    return {
      recipe: preferred,
      failure: {
        reason: "incomplete_recipe",
        message: `Preferred recipe "${preferredId}" for "${itemKey}" is incomplete.`,
      },
    };
  }

  if (path.has(preferred.recipeId)) {
    return {
      recipe: preferred,
      failure: {
        reason: "cycle_conflict",
        message: `Preferred recipe "${preferredId}" for "${itemKey}" introduces a crafting cycle.`,
      },
    };
  }

  return { recipe: preferred, failure: null };
}

export type RecipeTier = 0 | 1 | 2 | 3 | 4;

const STANDARD_CRAFTING_PROCESSES = new Set([
  "minecraft:crafting",
  "minecraft:crafting_shaped",
  "minecraft:crafting_shapeless",
  "minecraft:crafting_special",
  "minecraft:stonecutting",
]);

const DECORATIVE_MOD_NAMESPACES = new Set([
  "chisel",
  "chisel_chipped_integration",
  "chipped",
  "rechiseled",
  "factory_blocks",
  "xtonesreworked",
  "domum_ornamentum",
  "framedblocks",
  "architects_palette",
  "handcrafted",
  "beautify",
]);

const GENERATOR_MOD_NAMESPACES = new Set([
  "hostilenetworks",
  "productivebees",
  "productivetrees",
  "mysticalagriculture",
  "mysticalagradditions",
  "botanypots",
  "cagedmobs",
  "projecte",
  "alchemistry",
]);

const DIRECT_DROP_VANILLA_GEMS_OR_DUSTS = new Set([
  "minecraft:redstone",
  "minecraft:coal",
  "minecraft:diamond",
  "minecraft:emerald",
  "minecraft:lapis_lazuli",
  "minecraft:quartz",
]);

const VANILLA_BASE_GATHERABLE_PATHS = new Set([
  // Stone/earth/minerals
  "cobblestone",
  "cobbled_deepslate",
  "deepslate",
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "sand",
  "red_sand",
  "gravel",
  "clay_ball",
  "flint",
  "obsidian",
  "crying_obsidian",
  "netherrack",
  "soul_sand",
  "soul_soil",
  "basalt",
  "blackstone",
  "end_stone",
  "tuff",
  "calcite",
  "dripstone_block",
  "pointed_dripstone",
  "ice",
  "packed_ice",
  "blue_ice",
  "snowball",
  "ancient_debris",
  // Direct-drop gems/dusts
  "coal",
  "redstone",
  "lapis_lazuli",
  "diamond",
  "emerald",
  "quartz",
  "amethyst_shard",
  "glowstone_dust",
  "prismarine_shard",
  "prismarine_crystals",
  "echo_shard",
  // Mob drops / farm / nature gatherables
  "string",
  "feather",
  "leather",
  "bone",
  "gunpowder",
  "slime_ball",
  "ender_pearl",
  "blaze_rod",
  "breeze_rod",
  "ghast_tear",
  "spider_eye",
  "rotten_flesh",
  "ink_sac",
  "glow_ink_sac",
  "egg",
  "honeycomb",
  "phantom_membrane",
  "shulker_shell",
  "nether_star",
  "rabbit_hide",
  "rabbit_foot",
  "turtle_scute",
  "armadillo_scute",
  "nautilus_shell",
  "heart_of_the_sea",
  "wither_skeleton_skull",
  "dragon_breath",
  "sugar_cane",
  "wheat",
  "bamboo",
  "cactus",
  "kelp",
  "apple",
  "cocoa_beans",
  "sweet_berries",
  "glow_berries",
  "melon_slice",
  "pumpkin",
  "carrot",
  "potato",
  "beetroot",
  "nether_wart",
  "chorus_fruit",
  "red_mushroom",
  "brown_mushroom",
  "crimson_fungus",
  "warped_fungus",
  "vine",
  "lily_pad",
  "moss_block",
  "sponge",
]);

function stripComponentsKey(itemKey: string): string {
  const hashIdx = itemKey.indexOf("#");
  return hashIdx >= 0 ? itemKey.slice(0, hashIdx) : itemKey;
}

function getItemNamespace(id: string): string {
  const base = stripComponentsKey(id).toLowerCase();
  const colonIdx = base.indexOf(":");
  return colonIdx >= 0 ? base.slice(0, colonIdx) : "minecraft";
}

function isVanillaItem(id: string): boolean {
  return getItemNamespace(id) === "minecraft";
}

function isModpackOverrideNamespace(ns: string): boolean {
  return ns === "kubejs" || ns === "allthemods" || ns === "atm";
}

function getPrimaryOutputId(recipe: RecipeRecord, targetKey?: string): string | undefined {
  if (targetKey !== undefined) {
    const matched = findPrimaryOutput(recipe, targetKey);
    if (matched) return matched.itemId.toLowerCase();
  }
  const firstGuaranteed = recipe.outputs.find((o) => (o.chance ?? 1) >= 1 && o.amount > 0);
  if (firstGuaranteed) return firstGuaranteed.itemId.toLowerCase();
  return recipe.outputs[0]?.itemId.toLowerCase();
}

function getNonCatalystInputs(recipe: RecipeRecord): RecipeIngredient[] {
  return recipe.inputs.filter((ing) => !ing.catalyst);
}

function hasAnyNonVanillaInput(recipe: RecipeRecord): boolean {
  for (const ing of getNonCatalystInputs(recipe)) {
    if (ing.itemId) {
      if (!isVanillaItem(ing.itemId)) return true;
      continue;
    }
    if (ing.candidates.length > 0 && ing.candidates.every((c) => !isVanillaItem(c))) {
      return true;
    }
  }
  return false;
}

function isCompressedItemId(itemId: string): boolean {
  const lower = stripComponentsKey(itemId).toLowerCase();
  if (lower.startsWith("allthecompressed:") || lower.startsWith("compressium:")) {
    return true;
  }
  return /(?:^|[:/_-])compressed(?:$|[/_0-9-]|_)/.test(lower);
}

/**
 * Returns true for vanilla raw/base gatherable items (ores, raw_*, logs, cobblestone,
 * direct-drop gems/dusts, mob drops, crops). Excludes crafted/smelted items such as
 * planks, sticks, chests, bows, ingots, glass, stone, charcoal, wool.
 */
export function isVanillaBaseGatherableItem(itemKey: string): boolean {
  const itemId = stripComponentsKey(itemKey).toLowerCase();
  if (!itemId.startsWith("minecraft:")) return false;
  const path = itemId.slice("minecraft:".length);
  if (
    path.startsWith("raw_") ||
    path.endsWith("_log") ||
    path.endsWith("_stem") ||
    path.endsWith("_ore") ||
    path.endsWith("_sapling") ||
    path.endsWith("_leaves") ||
    path.endsWith("_seeds")
  ) {
    return true;
  }
  return VANILLA_BASE_GATHERABLE_PATHS.has(path);
}

function recipeUsesItemPrefixOrPattern(
  recipe: RecipeRecord,
  matcher: (id: string) => boolean,
  nonCatalystOnly = false
): boolean {
  const inputs = nonCatalystOnly ? getNonCatalystInputs(recipe) : recipe.inputs;
  for (const ing of inputs) {
    if (ing.itemId && matcher(ing.itemId.toLowerCase())) return true;
    for (const cand of ing.candidates) {
      if (matcher(cand.toLowerCase())) return true;
    }
  }
  return false;
}

function isTier4MinerOrGenerator(recipe: RecipeRecord, targetKey?: string): boolean {
  const id = recipe.recipeId.toLowerCase();
  const proc = recipe.process.toLowerCase();
  const mach = (recipe.machine ?? "").toLowerCase();
  const recipeNs = getItemNamespace(id);
  const outId = getPrimaryOutputId(recipe, targetKey);
  const outNs = outId !== undefined ? getItemNamespace(outId) : undefined;
  const producesExternal = outNs === undefined || outNs !== recipeNs;

  const matchesText = (s: string): boolean =>
    s.includes("occultism:miner") ||
    s.includes("miner_foliot") ||
    s.includes("miner_djinni") ||
    s.includes("miner_afrit") ||
    s.includes("miner_marid") ||
    (s.startsWith("exdeorum:") && s.includes("sieve")) ||
    s.startsWith("industrialforegoing:laser_drill") ||
    (producesExternal &&
      (s.includes("loot_fabricator") ||
        s.includes("sim_chamber") ||
        s.includes("overworld_prediction") ||
        s.includes("nether_prediction") ||
        s.includes("end_prediction") ||
        s.includes("twilight_prediction") ||
        /(?:^|[:/_-])prediction(?:$|[/_-])/.test(s)));

  if (matchesText(id) || matchesText(proc) || matchesText(mach)) {
    return true;
  }

  if (producesExternal && GENERATOR_MOD_NAMESPACES.has(recipeNs)) {
    return true;
  }

  return recipeUsesItemPrefixOrPattern(recipe, (itemId) => {
    if (
      itemId.includes("miner_foliot") ||
      itemId.includes("miner_djinni") ||
      itemId.includes("miner_afrit") ||
      itemId.includes("miner_marid")
    ) {
      return true;
    }
    const inNs = getItemNamespace(itemId);
    if (outNs !== undefined && outNs === inNs) {
      return false;
    }
    if (inNs === "hostilenetworks") return true;
    if (/(?:^|[:/_-])prediction(?:$|[/_-])/.test(itemId)) return true;
    if (
      (inNs === "mysticalagriculture" || inNs === "mysticalagradditions") &&
      itemId.endsWith("_essence")
    ) {
      return true;
    }
    return false;
  });
}

function isTier3CompressionOrRecycling(recipe: RecipeRecord): boolean {
  const id = recipe.recipeId.toLowerCase();
  const proc = recipe.process.toLowerCase();
  const mach = (recipe.machine ?? "").toLowerCase();

  const matchesText = (s: string): boolean =>
    s.includes("decompress") ||
    s.includes("uncompress") ||
    s.includes("uncraft") ||
    s.includes("uncompact") ||
    s.includes("decompacting") ||
    s.includes("recycling") ||
    s.includes("salvage") ||
    s.includes("disassembl") ||
    s.includes("transmutation") ||
    s.includes("_from_compressed") ||
    s.startsWith("allthecompressed:") ||
    s.startsWith("compressium:") ||
    /(?:^|[:/_-])compressed(?:$|[/_0-9-]|_)/.test(s);

  if (matchesText(id) || matchesText(proc) || matchesText(mach)) {
    return true;
  }

  return recipeUsesItemPrefixOrPattern(recipe, isCompressedItemId, true);
}

function isDecorativeConversion(recipe: RecipeRecord, targetKey?: string): boolean {
  const id = recipe.recipeId.toLowerCase();
  const recipeNs = getItemNamespace(id);
  const outId = getPrimaryOutputId(recipe, targetKey);
  const outNs = outId !== undefined ? getItemNamespace(outId) : undefined;

  if (outNs !== undefined && !DECORATIVE_MOD_NAMESPACES.has(outNs)) {
    if (
      DECORATIVE_MOD_NAMESPACES.has(recipeNs) ||
      recipeUsesItemPrefixOrPattern(
        recipe,
        (itemId) => DECORATIVE_MOD_NAMESPACES.has(getItemNamespace(itemId)),
        true
      )
    ) {
      return true;
    }
  }

  if (
    recipeNs !== "minecraft" &&
    outNs === "minecraft" &&
    (id.includes("/convert/") ||
      id.includes("metal_to_ingot") ||
      id.includes("gem_to_dust") ||
      id.includes("metal_iron_bolted"))
  ) {
    return true;
  }

  return false;
}

function isBlockOrNuggetUnpacking(recipe: RecipeRecord, targetKey?: string): boolean {
  const id = recipe.recipeId.toLowerCase();
  if (
    /_from_(?:[a-z0-9_]+_)?blocks?(?:$|[/_-])/.test(id) ||
    /_from_(?:[a-z0-9_]+_)?nuggets?(?:$|[/_-])/.test(id) ||
    id.includes("unpack")
  ) {
    return true;
  }

  const nonCatalyst = getNonCatalystInputs(recipe);
  if (nonCatalyst.length !== 1) return false;
  const only = nonCatalyst[0]!;
  const inputId = (only.itemId ?? only.candidates[0] ?? "").toLowerCase();
  if (!inputId) return false;

  const primaryOut =
    targetKey !== undefined
      ? findPrimaryOutput(recipe, targetKey)
      : recipe.outputs.find((o) => (o.chance ?? 1) >= 1 && o.amount > 0);
  if (!primaryOut) return false;

  if (
    only.amount === 1 &&
    primaryOut.amount >= 4 &&
    /(?:^|:|_)block$|(?:^|:|_)storage_block$|(?:^|:|_)bricks$/.test(inputId)
  ) {
    return true;
  }

  if (only.amount === 9 && primaryOut.amount === 1 && /(?:^|:|_)nugget$/.test(inputId)) {
    return true;
  }

  return false;
}

function isDeepslateOreRoute(recipe: RecipeRecord): boolean {
  const id = recipe.recipeId.toLowerCase();
  if (id.includes("deepslate_") && id.includes("_ore")) {
    return true;
  }
  return recipeUsesItemPrefixOrPattern(recipe, (itemId) => /(?:^|:)deepslate_.*_ore$/.test(itemId));
}

function isSilkTouchOreSmeltingRoute(recipe: RecipeRecord, targetKey?: string): boolean {
  const outId = getPrimaryOutputId(recipe, targetKey);
  if (!outId || !DIRECT_DROP_VANILLA_GEMS_OR_DUSTS.has(outId)) {
    return false;
  }
  return recipeUsesItemPrefixOrPattern(recipe, (itemId) => itemId.endsWith("_ore"), true);
}

function isDecompressionOrUnpacking(recipe: RecipeRecord, targetKey?: string): boolean {
  const id = recipe.recipeId.toLowerCase();
  const proc = recipe.process.toLowerCase();
  if (
    id.includes("decompress") ||
    proc.includes("decompress") ||
    id.includes("uncompress") ||
    proc.includes("uncompress") ||
    id.includes("uncraft") ||
    proc.includes("uncraft") ||
    id.includes("uncompact") ||
    proc.includes("uncompact") ||
    id.includes("decompacting") ||
    proc.includes("decompacting") ||
    id.includes("recycling") ||
    proc.includes("recycling") ||
    id.includes("salvage") ||
    proc.includes("salvage") ||
    id.includes("disassembl") ||
    proc.includes("disassembl") ||
    id.includes("transmutation") ||
    proc.includes("transmutation") ||
    id.includes("_from_compressed") ||
    id.includes("unpack")
  ) {
    return true;
  }

  const hasCompressedInput = recipeUsesItemPrefixOrPattern(recipe, isCompressedItemId, true);
  if (!hasCompressedInput) {
    return false;
  }
  const primaryOut =
    targetKey !== undefined
      ? findPrimaryOutput(recipe, targetKey)
      : recipe.outputs.find((o) => (o.chance ?? 1) >= 1 && o.amount > 0);
  if (!primaryOut) return true;
  return !isCompressedItemId(primaryOut.itemId) || primaryOut.amount > 1;
}

/**
 * Classifies a recipe into deterministic BOM priority tiers (0 = best, 4 = generative detour).
 * - Tier 0: Direct standard crafting / stonecutting (not unpacking, decorative conversion,
 *           or cross-mod foreign-input workaround for a vanilla item).
 * - Tier 1: Standard mod/custom crafting or processing, smelting/blasting from raw_* or regular *_ore,
 *           or non-vanilla recipes producing a vanilla item from non-vanilla inputs.
 * - Tier 2: deepslate_*_ore smelting/blasting, silk-touch ore smelting for direct-drop gems/dusts,
 *           or block/nugget unpacking (*_from_*_block, *_from_nuggets, structural 1->>=4 block unpack).
 * - Tier 3: Compression/decompression/uncrafting/recycling or decorative-mod reverse conversions.
 * - Tier 4: Generative miner / quarry / sieve / prediction / bee / seed routes producing external items.
 */
export function classifyRecipeTier(recipe: RecipeRecord, targetKey?: string): RecipeTier {
  if (isTier4MinerOrGenerator(recipe, targetKey)) return 4;
  if (isTier3CompressionOrRecycling(recipe) || isDecorativeConversion(recipe, targetKey)) return 3;
  if (
    isDeepslateOreRoute(recipe) ||
    isBlockOrNuggetUnpacking(recipe, targetKey) ||
    isSilkTouchOreSmeltingRoute(recipe, targetKey)
  ) {
    return 2;
  }

  const id = recipe.recipeId.toLowerCase();
  const proc = recipe.process.toLowerCase();
  if (
    STANDARD_CRAFTING_PROCESSES.has(proc) &&
    !id.includes("_from_smelting_") &&
    !id.includes("_from_blasting_")
  ) {
    const outId = getPrimaryOutputId(recipe, targetKey);
    const outNs = outId !== undefined ? getItemNamespace(outId) : undefined;
    const recipeNs = getItemNamespace(id);
    if (outNs === "minecraft" && recipeNs !== "minecraft" && hasAnyNonVanillaInput(recipe)) {
      return 1;
    }
    return 0;
  }
  return 1;
}

function recipeWithinTierSubRank(recipe: RecipeRecord, tier: RecipeTier, targetKey?: string): number {
  const id = recipe.recipeId.toLowerCase();
  const proc = recipe.process.toLowerCase();
  const recipeNs = getItemNamespace(id);
  const outId = getPrimaryOutputId(recipe, targetKey);
  const outNs = outId !== undefined ? getItemNamespace(outId) : undefined;
  const usesRaw =
    id.includes("_raw_") ||
    id.includes("/raw_") ||
    recipeUsesItemPrefixOrPattern(recipe, (itemId) => /(?:^|:)raw_/.test(itemId));

  if (tier === 0) {
    if (id.startsWith("minecraft:") && !id.includes("_from_")) return 0;
    if (
      id.startsWith("minecraft:") ||
      (outNs !== undefined && outNs !== "minecraft" && (recipeNs === outNs || isModpackOverrideNamespace(recipeNs)))
    ) {
      return 1;
    }
    if (!hasAnyNonVanillaInput(recipe) || isModpackOverrideNamespace(recipeNs)) return 2;
    return 3;
  }
  if (tier === 1) {
    if (id.startsWith("minecraft:") && usesRaw) {
      return proc === "minecraft:smelting" || id.includes("_from_smelting_") ? 0 : 1;
    }
    if (id.startsWith("minecraft:")) return 2;
    if (
      usesRaw ||
      (outNs !== undefined && outNs !== "minecraft" && (recipeNs === outNs || isModpackOverrideNamespace(recipeNs)))
    ) {
      return 3;
    }
    if (!hasAnyNonVanillaInput(recipe)) return 4;
    return 5;
  }
  return 0;
}

/**
 * Deterministically ranks candidate BOM recipes by completeness, route tier (0..4),
 * and safe within-tier preference (direct vanilla crafting / raw_* ahead of *_ore / cross-mod workarounds).
 */
export function rankBomRecipes(
  recipes: ReadonlyArray<RecipeRecord>,
  targetKey?: string
): RecipeRecord[] {
  return [...recipes].sort((a, b) => {
    const aIncomplete = a.incomplete ? 1 : 0;
    const bIncomplete = b.incomplete ? 1 : 0;
    if (aIncomplete !== bIncomplete) return aIncomplete - bIncomplete;

    if (targetKey !== undefined) {
      const aValid = findPrimaryOutput(a, targetKey) !== undefined ? 0 : 1;
      const bValid = findPrimaryOutput(b, targetKey) !== undefined ? 0 : 1;
      if (aValid !== bValid) return aValid - bValid;
    }

    const aTier = classifyRecipeTier(a, targetKey);
    const bTier = classifyRecipeTier(b, targetKey);
    if (aTier !== bTier) return aTier - bTier;

    return recipeWithinTierSubRank(a, aTier, targetKey) - recipeWithinTierSubRank(b, bTier, targetKey);
  });
}

/**
 * Selects the single best non-detour recipe to expand during bounded BFS recipe loading.
 * Stops before expanding vanilla base gatherable sub-ingredients so BFS budget is preserved
 * for real intermediate crafts.
 */
export function selectDefaultBfsRecipe(
  candidates: ReadonlyArray<RecipeRecord>,
  itemKey: string,
  isRoot: boolean
): RecipeRecord | undefined {
  if (!isRoot && isVanillaBaseGatherableItem(itemKey)) {
    return undefined;
  }
  return rankBomRecipes(candidates, itemKey).find(
    (r) =>
      classifyRecipeTier(r, itemKey) <= 2 &&
      !isDecompressionOrUnpacking(r, itemKey) &&
      !isDecorativeConversion(r, itemKey) &&
      !isBlockOrNuggetUnpacking(r, itemKey) &&
      !isSilkTouchOreSmeltingRoute(r, itemKey)
  );
}

function getAvailableItemStock(
  itemKey: string,
  stockPool: ReadonlyMap<string, number>,
  tempSurplus: ReadonlyMap<string, number>
): number {
  return (tempSurplus.get(itemKey) ?? 0) + (stockPool.get(itemKey) ?? 0);
}

function hasSufficientPrimaryInputStock(
  recipe: RecipeRecord,
  batches: number,
  stockPool: ReadonlyMap<string, number>,
  tempSurplus: ReadonlyMap<string, number>
): boolean {
  const primaryIng = recipe.inputs.find((ing) => !ing.catalyst);
  if (!primaryIng) return false;
  const needed = primaryIng.amount * Math.max(1, batches);
  if (primaryIng.itemId) {
    return (
      getAvailableItemStock(
        makeItemKey(primaryIng.itemId, primaryIng.componentsKey),
        stockPool,
        tempSurplus
      ) >= needed
    );
  }
  return primaryIng.candidates.some(
    (c) =>
      getAvailableItemStock(makeItemKey(c, primaryIng.componentsKey), stockPool, tempSurplus) >=
      needed
  );
}

function resolveGuardInputKey(
  ing: RecipeIngredient,
  stockPool: ReadonlyMap<string, number>,
  tempSurplus: ReadonlyMap<string, number>
): string {
  if (ing.itemId) {
    return makeItemKey(ing.itemId, ing.componentsKey);
  }
  if (ing.candidates.length > 0) {
    const stocked = ing.candidates.find(
      (c) => getAvailableItemStock(makeItemKey(c, ing.componentsKey), stockPool, tempSurplus) > 0
    );
    return makeItemKey(stocked ?? ing.candidates[0]!, ing.componentsKey);
  }
  return ing.tag ?? "unknown";
}

function computeBatchesForRecipe(
  recipe: RecipeRecord,
  itemKey: string,
  remaining: number
): number {
  const primaryOut = findPrimaryOutput(recipe, itemKey);
  if (!primaryOut || primaryOut.amount <= 0) return 1;
  return Math.max(1, Math.ceil(remaining / primaryOut.amount));
}

function leadsToAncestorOrTier4(
  recipe: RecipeRecord,
  itemKey: string,
  batches: number,
  activeItemAncestors: ReadonlySet<string>,
  allRecipes: ReadonlyArray<RecipeRecord>,
  stockPool: ReadonlyMap<string, number>,
  tempSurplus: ReadonlyMap<string, number>,
  path: ReadonlySet<string>,
  visitedItems: Set<string>
): boolean {
  const isCompressionParent =
    classifyRecipeTier(recipe, itemKey) === 3 &&
    !isDecompressionOrUnpacking(recipe, itemKey) &&
    !isDecorativeConversion(recipe, itemKey);

  for (const ing of recipe.inputs) {
    if (ing.catalyst) continue;
    const ingKey = resolveGuardInputKey(ing, stockPool, tempSurplus);
    const neededForIng = ing.amount * Math.max(1, batches);
    const available = getAvailableItemStock(ingKey, stockPool, tempSurplus);
    if (available >= neededForIng) {
      continue;
    }
    const missingForIng = neededForIng - available;

    if (ingKey === itemKey || activeItemAncestors.has(ingKey)) {
      return true;
    }
    if (visitedItems.has(ingKey)) {
      continue;
    }

    const subCandidates = findRecipesForOutput(allRecipes, ingKey).filter(
      (r) => !path.has(r.recipeId) && !r.incomplete && findPrimaryOutput(r, ingKey) !== undefined
    );
    if (subCandidates.length === 0) {
      continue;
    }

    visitedItems.add(ingKey);
    const nextAncestors = new Set(activeItemAncestors);
    nextAncestors.add(itemKey);

    const allSubDetour = subCandidates.every((sub) => {
      const subTier = classifyRecipeTier(sub, ingKey);
      if (subTier === 4) return true;
      const subBatches = computeBatchesForRecipe(sub, ingKey, missingForIng);
      if (
        (subTier === 3 &&
          (isDecompressionOrUnpacking(sub, ingKey) || isDecorativeConversion(sub, ingKey))) ||
        (subTier === 2 &&
          (isBlockOrNuggetUnpacking(sub, ingKey) || isSilkTouchOreSmeltingRoute(sub, ingKey)))
      ) {
        if (!hasSufficientPrimaryInputStock(sub, subBatches, stockPool, tempSurplus)) {
          // For forward compression (e.g. cobblestone -> compressed_cobblestone),
          // a child's blocked decompression simply leaves the child as raw_material.
          return !isCompressionParent;
        }
      }
      return leadsToAncestorOrTier4(
        sub,
        ingKey,
        subBatches,
        nextAncestors,
        allRecipes,
        stockPool,
        tempSurplus,
        path,
        visitedItems
      );
    });
    visitedItems.delete(ingKey);

    if (allSubDetour) {
      return true;
    }
  }

  return false;
}

function isGuardedDefaultRecipe(
  recipe: RecipeRecord,
  itemKey: string,
  remaining: number,
  activeItemAncestors: ReadonlySet<string>,
  allRecipes: ReadonlyArray<RecipeRecord>,
  stockPool: ReadonlyMap<string, number>,
  tempSurplus: ReadonlyMap<string, number>,
  path: ReadonlySet<string>,
  isRoot: boolean
): boolean {
  const tier = classifyRecipeTier(recipe, itemKey);
  if (tier === 4) {
    return true;
  }
  const batches = computeBatchesForRecipe(recipe, itemKey, remaining);
  if (tier === 3 && (isDecompressionOrUnpacking(recipe, itemKey) || isDecorativeConversion(recipe, itemKey))) {
    if (!hasSufficientPrimaryInputStock(recipe, batches, stockPool, tempSurplus)) {
      return true;
    }
  }
  if (tier === 2 && (isBlockOrNuggetUnpacking(recipe, itemKey) || isSilkTouchOreSmeltingRoute(recipe, itemKey))) {
    if (!hasSufficientPrimaryInputStock(recipe, batches, stockPool, tempSurplus)) {
      return true;
    }
  }
  if (!isRoot && isVanillaBaseGatherableItem(itemKey)) {
    const canUnpackFromStock =
      (isBlockOrNuggetUnpacking(recipe, itemKey) || isDecompressionOrUnpacking(recipe, itemKey)) &&
      hasSufficientPrimaryInputStock(recipe, batches, stockPool, tempSurplus);
    if (!canUnpackFromStock) {
      return true;
    }
  }
  if (tier !== 2 && tier !== 3) {
    return false;
  }

  return leadsToAncestorOrTier4(
    recipe,
    itemKey,
    batches,
    activeItemAncestors,
    allRecipes,
    stockPool,
    tempSurplus,
    path,
    new Set()
  );
}

interface ChainCost {
  hitsCycle: boolean;
  maxTier: RecipeTier;
  moddedRawLeaves: number;
  stepCount: number;
  maxDepth: number;
}

const CHAIN_LOOKAHEAD_MAX_DEPTH = 5;
const CHAIN_LOOKAHEAD_MAX_BRANCH = 3;
const CHAIN_LOOKAHEAD_MAX_NODES = 128;

function compareChainCost(a: ChainCost, b: ChainCost): number {
  if (a.hitsCycle !== b.hitsCycle) return a.hitsCycle ? 1 : -1;
  // Treat Tier 0 and Tier 1 (e.g. vanilla raw_iron smelting) as equally healthy;
  // only penalize sub-chains that pull Tier 2+ detours.
  const aDetourTier = a.maxTier >= 2 ? a.maxTier : 0;
  const bDetourTier = b.maxTier >= 2 ? b.maxTier : 0;
  if (aDetourTier !== bDetourTier) return aDetourTier - bDetourTier;
  if (a.moddedRawLeaves !== b.moddedRawLeaves) return a.moddedRawLeaves - b.moddedRawLeaves;
  if (a.stepCount !== b.stepCount) return a.stepCount - b.stepCount;
  return a.maxDepth - b.maxDepth;
}

function estimateRecipeChainCost(
  recipe: RecipeRecord,
  itemKey: string,
  remaining: number,
  activeItemAncestors: ReadonlySet<string>,
  allRecipes: ReadonlyArray<RecipeRecord>,
  stockPool: ReadonlyMap<string, number>,
  tempSurplus: ReadonlyMap<string, number>,
  path: ReadonlySet<string>,
  depth: number,
  budget: { remaining: number }
): ChainCost {
  const tier = classifyRecipeTier(recipe, itemKey);
  const cost: ChainCost = {
    hitsCycle: false,
    maxTier: tier,
    moddedRawLeaves: 0,
    stepCount: 1,
    maxDepth: depth,
  };
  if (depth >= CHAIN_LOOKAHEAD_MAX_DEPTH || budget.remaining <= 0) {
    return cost;
  }
  budget.remaining -= 1;

  const batches = computeBatchesForRecipe(recipe, itemKey, remaining);
  const nextPath = new Set(path);
  nextPath.add(recipe.recipeId);
  const nextAncestors = new Set(activeItemAncestors);
  nextAncestors.add(itemKey);

  for (const ing of recipe.inputs) {
    if (ing.catalyst) continue;
    const ingKey = resolveGuardInputKey(ing, stockPool, tempSurplus);
    const needed = ing.amount * batches;
    const available = getAvailableItemStock(ingKey, stockPool, tempSurplus);
    if (available >= needed) continue;
    const missing = needed - available;

    if (ingKey === itemKey || activeItemAncestors.has(ingKey)) {
      cost.hitsCycle = true;
      continue;
    }

    if (isVanillaBaseGatherableItem(ingKey)) {
      continue;
    }

    const subCandidates = rankBomRecipes(
      findRecipesForOutput(allRecipes, ingKey).filter(
        (r) =>
          !nextPath.has(r.recipeId) &&
          !r.incomplete &&
          findPrimaryOutput(r, ingKey) !== undefined &&
          !isGuardedDefaultRecipe(
            r,
            ingKey,
            missing,
            nextAncestors,
            allRecipes,
            stockPool,
            tempSurplus,
            nextPath,
            false
          )
      ),
      ingKey
    ).slice(0, CHAIN_LOOKAHEAD_MAX_BRANCH);

    if (subCandidates.length === 0) {
      if (!isVanillaItem(ingKey)) {
        cost.moddedRawLeaves += 1;
      }
      continue;
    }

    let bestSub: ChainCost | null = null;
    for (const sub of subCandidates) {
      const subCost = estimateRecipeChainCost(
        sub,
        ingKey,
        missing,
        nextAncestors,
        allRecipes,
        stockPool,
        tempSurplus,
        nextPath,
        depth + 1,
        budget
      );
      if (!bestSub || compareChainCost(subCost, bestSub) < 0) {
        bestSub = subCost;
      }
    }

    if (bestSub) {
      if (bestSub.hitsCycle) cost.hitsCycle = true;
      if (bestSub.maxTier > cost.maxTier) cost.maxTier = bestSub.maxTier;
      cost.moddedRawLeaves += bestSub.moddedRawLeaves;
      cost.stepCount += bestSub.stepCount;
      if (bestSub.maxDepth > cost.maxDepth) cost.maxDepth = bestSub.maxDepth;
    }
  }

  return cost;
}

function chooseBestDefaultRecipe(
  candidates: ReadonlyArray<RecipeRecord>,
  itemKey: string,
  remaining: number,
  activeItemAncestors: ReadonlySet<string>,
  allRecipes: ReadonlyArray<RecipeRecord>,
  stockPool: ReadonlyMap<string, number>,
  tempSurplus: ReadonlyMap<string, number>,
  path: ReadonlySet<string>
): RecipeRecord | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  const scored = candidates.map((recipe, index) => {
    const tier = classifyRecipeTier(recipe, itemKey);
    const subRank = recipeWithinTierSubRank(recipe, tier, itemKey);
    const cost = estimateRecipeChainCost(
      recipe,
      itemKey,
      remaining,
      activeItemAncestors,
      allRecipes,
      stockPool,
      tempSurplus,
      path,
      1,
      { remaining: CHAIN_LOOKAHEAD_MAX_NODES }
    );
    return { recipe, index, tier, subRank, cost };
  });

  scored.sort((a, b) => {
    if (a.cost.hitsCycle !== b.cost.hitsCycle) return a.cost.hitsCycle ? 1 : -1;
    if (a.tier !== b.tier) return a.tier - b.tier;
    const aDetourTier = a.cost.maxTier >= 2 ? a.cost.maxTier : 0;
    const bDetourTier = b.cost.maxTier >= 2 ? b.cost.maxTier : 0;
    if (aDetourTier !== bDetourTier) return aDetourTier - bDetourTier;
    if (a.subRank !== b.subRank) return a.subRank - b.subRank;
    if (a.cost.moddedRawLeaves !== b.cost.moddedRawLeaves) {
      return a.cost.moddedRawLeaves - b.cost.moddedRawLeaves;
    }
    if (a.cost.stepCount !== b.cost.stepCount) return a.cost.stepCount - b.cost.stepCount;
    if (a.cost.maxDepth !== b.cost.maxDepth) return a.cost.maxDepth - b.cost.maxDepth;
    return a.index - b.index;
  });

  return scored[0]?.recipe;
}

export function calculateBom(request: BomRequest): BomResult {
  if (!Number.isFinite(request.quantity) || request.quantity < 0) {
    throw new Error("quantity must be a non-negative finite number");
  }

  const targetKey = makeItemKey(request.targetItemId, request.targetComponentsKey);
  const inventoryKnown = request.inventory !== null;
  const stockPool = buildStockPool(request.inventory);
  const tempSurplus = new Map<string, number>();
  const consumedFromStock = new Map<string, number>();
  const grossRequired = new Map<string, number>();
  const leafReasons = new Map<string, NonNullable<BomLine["reason"]>>();
  const stepMap = new Map<string, BomStep>();
  const catalysts = new Set<string>();
  const byproducts: ProbabilisticByproduct[] = [];
  const pendingConfirmation = new Set<string>();
  const stopSet = new Set(request.stopAtItems ?? []);
  const preferredMap = request.preferredRecipes ?? {};
  const maxSteps = request.maxSteps ?? 200;
  const selectionMap = new Map<string, RecipeSelection>();

  let expandedSteps = 0;
  let truncated = false;

  const recordSelection = (selection: RecipeSelection): void => {
    const existing = selectionMap.get(selection.itemKey);
    if (!existing) {
      selectionMap.set(selection.itemKey, selection);
      return;
    }
    // Executed craft selection supersedes non-craft outcomes; first-craft-wins.
    if (existing.adoptedRecipeId !== null) {
      return;
    }
    if (selection.adoptedRecipeId !== null) {
      selectionMap.set(selection.itemKey, selection);
    }
  };

  const getPreferredId = (itemKey: string): string | undefined => {
    return Object.hasOwn(preferredMap, itemKey) ? preferredMap[itemKey] : undefined;
  };

  const consumeAvailable = (itemKey: string, needed: number): number => {
    let remaining = needed;

    // 1. Use leftover batch surplus first.
    const extra = tempSurplus.get(itemKey) ?? 0;
    if (extra > 0) {
      const used = Math.min(extra, remaining);
      tempSurplus.set(itemKey, extra - used);
      remaining -= used;
    }

    // 2. Use visible inventory snapshot once across all branches.
    if (remaining > 0 && inventoryKnown) {
      const inStock = stockPool.get(itemKey) ?? 0;
      if (inStock > 0) {
        const used = Math.min(inStock, remaining);
        stockPool.set(itemKey, inStock - used);
        consumedFromStock.set(itemKey, (consumedFromStock.get(itemKey) ?? 0) + used);
        remaining -= used;
      }
    }

    return remaining;
  };

  const addLeaf = (itemKey: string, amount: number, reason: NonNullable<BomLine["reason"]>): void => {
    grossRequired.set(itemKey, (grossRequired.get(itemKey) ?? 0) + amount);
    if (!leafReasons.has(itemKey)) {
      leafReasons.set(itemKey, reason);
    }
  };

  const expand = (
    itemKey: string,
    needed: number,
    path: Set<string>,
    activeItemAncestors: Set<string>,
    isRoot: boolean
  ): void => {
    if (needed <= 0) return;

    const preferredId = getPreferredId(itemKey);
    const remaining = consumeAvailable(itemKey, needed);
    if (remaining <= 0) {
      if (preferredId !== undefined) {
        recordSelection({
          itemKey,
          preferredRecipeId: preferredId,
          adoptedRecipeId: null,
          usedPreferred: false,
          fallbackReason: "satisfied_by_inventory",
          fallbackMessage: `Item "${itemKey}" was satisfied from inventory or batch surplus.`,
        });
      }
      return;
    }

    if (!isRoot && stopSet.has(itemKey)) {
      addLeaf(itemKey, remaining, "automated_stop");
      if (preferredId !== undefined) {
        recordSelection({
          itemKey,
          preferredRecipeId: preferredId,
          adoptedRecipeId: null,
          usedPreferred: false,
          fallbackReason: "automated_stop",
          fallbackMessage: `Expansion for "${itemKey}" stopped because it is listed in stopAtItems.`,
        });
      }
      return;
    }

    const validation =
      preferredId !== undefined
        ? validatePreferredRecipe(request.recipes, itemKey, preferredId, path)
        : null;

    const candidates = findRecipesForOutput(request.recipes, itemKey);
    if (candidates.length === 0) {
      addLeaf(itemKey, remaining, "raw_material");
      if (preferredId !== undefined && validation?.failure) {
        recordSelection({
          itemKey,
          preferredRecipeId: preferredId,
          adoptedRecipeId: null,
          usedPreferred: false,
          fallbackReason: validation.failure.reason,
          fallbackMessage: validation.failure.message,
        });
      }
      return;
    }

    if (expandedSteps >= maxSteps) {
      truncated = true;
      pendingConfirmation.add(`budget_exceeded:${itemKey}`);
      addLeaf(itemKey, remaining, "budget_limit");
      if (preferredId !== undefined) {
        recordSelection({
          itemKey,
          preferredRecipeId: preferredId,
          adoptedRecipeId: null,
          usedPreferred: false,
          fallbackReason: "budget_limit",
          fallbackMessage: `Expansion for "${itemKey}" stopped because maxSteps (${maxSteps}) was reached.`,
        });
      }
      return;
    }

    let chosen: RecipeRecord | undefined;
    let usedPreferred = false;
    let guardedAllNonCyclic = false;
    let hasCycleExcludedCandidate = false;

    if (preferredId !== undefined && validation && !validation.failure && validation.recipe) {
      chosen = validation.recipe;
      usedPreferred = true;
    } else {
      const eligibleCandidates =
        preferredId !== undefined && validation?.failure
          ? candidates.filter((r) => r.recipeId !== preferredId)
          : candidates;

      hasCycleExcludedCandidate = eligibleCandidates.some((r) => path.has(r.recipeId));
      const nonCyclicCandidates = rankBomRecipes(
        eligibleCandidates.filter((r) => !path.has(r.recipeId)),
        itemKey
      );

      // Prefer complete, non-cyclic, non-detour recipes with valid positive guaranteed output,
      // choosing the best route via bounded multi-level chain-cost lookahead.
      const unguardedCompleteCandidates = nonCyclicCandidates.filter(
        (r) =>
          !r.incomplete &&
          findPrimaryOutput(r, itemKey) !== undefined &&
          !isGuardedDefaultRecipe(
            r,
            itemKey,
            remaining,
            activeItemAncestors,
            request.recipes,
            stockPool,
            tempSurplus,
            path,
            isRoot
          )
      );

      // Fall back to incomplete / invalid-output recipes only if they are not Tier 4 generative routes
      // or guarded decompression/unpacking detours.
      const unguardedFallback =
        chooseBestDefaultRecipe(
          unguardedCompleteCandidates,
          itemKey,
          remaining,
          activeItemAncestors,
          request.recipes,
          stockPool,
          tempSurplus,
          path
        ) ??
        nonCyclicCandidates.find(
          (r) =>
            !isGuardedDefaultRecipe(
              r,
              itemKey,
              remaining,
              activeItemAncestors,
              request.recipes,
              stockPool,
              tempSurplus,
              path,
              isRoot
            )
        );

      chosen = unguardedFallback;
      if (!chosen && nonCyclicCandidates.length > 0) {
        guardedAllNonCyclic = true;
      }
    }

    if (!chosen) {
      if (guardedAllNonCyclic && !hasCycleExcludedCandidate) {
        addLeaf(itemKey, remaining, "raw_material");
        if (preferredId !== undefined && validation?.failure) {
          recordSelection({
            itemKey,
            preferredRecipeId: preferredId,
            adoptedRecipeId: null,
            usedPreferred: false,
            fallbackReason: validation.failure.reason,
            fallbackMessage: validation.failure.message,
          });
        }
        return;
      }

      if (preferredId !== undefined && validation?.failure) {
        if (validation.failure.reason === "incomplete_recipe") {
          pendingConfirmation.add(`unparsed:${preferredId}`);
          addLeaf(itemKey, remaining, "unparsed_recipe");
        } else if (validation.failure.reason === "output_mismatch" && validation.recipe) {
          pendingConfirmation.add(`invalid_output:${preferredId}`);
          addLeaf(itemKey, remaining, "unparsed_recipe");
        } else {
          pendingConfirmation.add(`cycle:${itemKey}`);
          addLeaf(itemKey, remaining, "cycle_external");
        }
        recordSelection({
          itemKey,
          preferredRecipeId: preferredId,
          adoptedRecipeId: null,
          usedPreferred: false,
          fallbackReason: validation.failure.reason,
          fallbackMessage: validation.failure.message,
        });
      } else {
        pendingConfirmation.add(`cycle:${itemKey}`);
        addLeaf(itemKey, remaining, "cycle_external");
        recordSelection({
          itemKey,
          adoptedRecipeId: null,
        });
      }
      return;
    }

    if (chosen.incomplete) {
      pendingConfirmation.add(`unparsed:${chosen.recipeId}`);
      addLeaf(itemKey, remaining, "unparsed_recipe");
      recordSelection({
        itemKey,
        ...(preferredId !== undefined ? { preferredRecipeId: preferredId } : {}),
        adoptedRecipeId: null,
        ...(preferredId !== undefined ? { usedPreferred: false } : {}),
        ...(validation?.failure
          ? {
              fallbackReason: validation.failure.reason,
              fallbackMessage: validation.failure.message,
            }
          : {}),
      });
      return;
    }

    const primaryOut = findPrimaryOutput(chosen, itemKey);
    if (!primaryOut) {
      pendingConfirmation.add(`invalid_output:${chosen.recipeId}`);
      addLeaf(itemKey, remaining, "unparsed_recipe");
      recordSelection({
        itemKey,
        ...(preferredId !== undefined ? { preferredRecipeId: preferredId } : {}),
        adoptedRecipeId: null,
        ...(preferredId !== undefined ? { usedPreferred: false } : {}),
        ...(validation?.failure
          ? {
              fallbackReason: validation.failure.reason,
              fallbackMessage: validation.failure.message,
            }
          : {}),
      });
      return;
    }

    recordSelection({
      itemKey,
      ...(preferredId !== undefined ? { preferredRecipeId: preferredId } : {}),
      adoptedRecipeId: chosen.recipeId,
      adoptedProcess: chosen.process,
      ...(preferredId !== undefined ? { usedPreferred } : {}),
      ...(validation?.failure
        ? {
            fallbackReason: validation.failure.reason,
            fallbackMessage: validation.failure.message,
          }
        : {}),
    });

    expandedSteps += 1;
    const batches = Math.ceil(remaining / primaryOut.amount);
    const produced = batches * primaryOut.amount;
    const leftover = produced - remaining;
    if (leftover > 0) {
      tempSurplus.set(itemKey, (tempSurplus.get(itemKey) ?? 0) + leftover);
    }

    const existingStep = stepMap.get(chosen.recipeId);
    if (existingStep) {
      existingStep.batches += batches;
      existingStep.produced += produced;
    } else {
      stepMap.set(chosen.recipeId, {
        recipeId: chosen.recipeId,
        process: chosen.process,
        outputKey: itemKey,
        batches,
        produced,
        source: chosen.source,
      });
    }

    // Record guaranteed secondary outputs as temporary surplus and probabilistic outputs as expected values.
    for (const out of chosen.outputs) {
      const outKey = makeItemKey(out.itemId, out.componentsKey);
      if (outKey === itemKey && (out.chance ?? 1) >= 1) continue;
      const chance = out.chance ?? 1;
      if (chance >= 1) {
        tempSurplus.set(outKey, (tempSurplus.get(outKey) ?? 0) + out.amount * batches);
      } else {
        byproducts.push({
          itemKey: outKey,
          expectedAmount: Number((out.amount * batches * chance).toFixed(4)),
          chance,
          fromRecipeId: chosen.recipeId,
        });
      }
    }

    const nextPath = new Set(path);
    nextPath.add(chosen.recipeId);
    const nextAncestors = new Set(activeItemAncestors);
    nextAncestors.add(itemKey);

    for (const ing of chosen.inputs) {
      const { key: ingKey, ambiguousTag } = pickIngredientKey(ing, stockPool);
      if (ing.catalyst) {
        catalysts.add(ingKey);
        continue;
      }
      if (ambiguousTag) {
        pendingConfirmation.add(`tag:${ing.tag ?? ingKey}`);
      }
      expand(ingKey, ing.amount * batches, nextPath, nextAncestors, false);
    }
  };

  expand(targetKey, request.quantity, new Set(), new Set(), true);

  for (const [itemKey, preferredRecipeId] of Object.entries(preferredMap)) {
    if (!selectionMap.has(itemKey)) {
      selectionMap.set(itemKey, {
        itemKey,
        preferredRecipeId,
        adoptedRecipeId: null,
        usedPreferred: false,
        fallbackReason: "not_needed",
        fallbackMessage: `Item "${itemKey}" was not encountered in the BOM expansion.`,
      });
    }
  }

  const materials: BomLine[] = [];
  for (const [itemKey, deficitAmount] of grossRequired.entries()) {
    const used = consumedFromStock.get(itemKey) ?? 0;
    materials.push({
      itemKey,
      grossRequired: deficitAmount + used,
      fromInventory: used,
      netDeficit: inventoryKnown ? deficitAmount : null,
      reason: leafReasons.get(itemKey),
    });
  }

  // Also include leaf items that were fully satisfied from inventory.
  if (inventoryKnown) {
    for (const [itemKey, used] of consumedFromStock.entries()) {
      if (grossRequired.has(itemKey) || itemKey === targetKey) continue;
      if (stepMap.size === 0) continue;
      materials.push({
        itemKey,
        grossRequired: used,
        fromInventory: used,
        netDeficit: 0,
        reason: "raw_material",
      });
    }
  }

  const surplus: Record<string, number> = {};
  for (const [key, amount] of tempSurplus.entries()) {
    if (amount > 0) surplus[key] = amount;
  }

  return {
    targetKey,
    requested: request.quantity,
    inventoryKnown,
    steps: [...stepMap.values()],
    surplus,
    catalysts: [...catalysts],
    byproducts,
    materials,
    pendingConfirmation: [...pendingConfirmation],
    truncated,
    recipeSelections: [...selectionMap.values()],
  };
}
