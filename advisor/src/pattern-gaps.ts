import { calculateBom, makeItemKey } from "./bom.js";
import type {
  ItemStack,
  NetworkDuplicatePattern,
  NetworkPatternEntry,
  PatternGapBaseMaterial,
  PatternGapCoveredEntry,
  PatternGapMissingEntry,
  PatternGapPlan,
  RecipeRecord,
  StorageNetworkKind,
  StorageNetworkPos,
  UnresolvedRecipeDetail,
} from "./contracts.js";

function isCraftingProcess(process: string): boolean {
  const lower = process.toLowerCase();
  return (
    lower === "minecraft:crafting_shaped" ||
    lower === "minecraft:crafting_shapeless" ||
    lower === "minecraft:crafting_special"
  );
}

export function analyzePatternGaps(params: {
  networkId: string;
  networkKind: StorageNetworkKind;
  targetItemId: string;
  targetComponentsKey?: string;
  quantity: number;
  recipes: RecipeRecord[];
  existingPatterns: NetworkPatternEntry[];
  duplicatePatterns: NetworkDuplicatePattern[];
  networkInventory: ItemStack[] | null;
  verifyExistingChain?: boolean;
  preferredRecipes?: Record<string, string>;
  stopAtItems?: string[];
  extractUnresolved: (
    bom: ReturnType<typeof calculateBom>,
    recipes: RecipeRecord[]
  ) => UnresolvedRecipeDetail[];
}): PatternGapPlan {
  const verifyExistingChain = params.verifyExistingChain ?? true;

  const patternsByOutput = new Map<string, NetworkPatternEntry[]>();
  for (const pat of params.existingPatterns) {
    for (const out of pat.outputs) {
      const key =
        out.itemId !== undefined
          ? makeItemKey(out.itemId, out.componentsKey)
          : (out.fluidId ?? out.id ?? "");
      if (!key) continue;
      const list = patternsByOutput.get(key) ?? [];
      list.push(pat);
      patternsByOutput.set(key, list);
    }
  }

  const coveredKeys = [...patternsByOutput.keys()];
  const effectiveStopAt = verifyExistingChain
    ? (params.stopAtItems ?? [])
    : [...new Set([...(params.stopAtItems ?? []), ...coveredKeys])];

  // Expand BOM with inventory=null so all needed intermediate recipes are visited regardless of current stock
  const bom = calculateBom({
    targetItemId: params.targetItemId,
    targetComponentsKey: params.targetComponentsKey,
    quantity: params.quantity,
    recipes: params.recipes,
    inventory: null,
    preferredRecipes: params.preferredRecipes,
    stopAtItems: effectiveStopAt,
  });

  const recipeById = new Map(params.recipes.map((r) => [r.recipeId, r]));
  const dupKeySet = new Set(params.duplicatePatterns.map((d) => d.outputKey));

  const coveredByExistingPatterns: PatternGapCoveredEntry[] = [];
  const seenCovered = new Set<string>();
  const missingPatterns: PatternGapMissingEntry[] = [];
  const seenMissingRecipe = new Set<string>();

  // Record covered target/intermediates even when verifyExistingChain=false
  const inspectCandidateKey = (itemKey: string): boolean => {
    const matched = patternsByOutput.get(itemKey);
    if (!matched || matched.length === 0) return false;
    if (!seenCovered.has(itemKey)) {
      seenCovered.add(itemKey);
      const positions: StorageNetworkPos[] = [];
      const seenPos = new Set<string>();
      for (const p of matched) {
        if (!p.providerPos) continue;
        const pk = `${p.providerPos.dimension}:${p.providerPos.x},${p.providerPos.y},${p.providerPos.z}`;
        if (seenPos.add(pk)) {
          positions.push(p.providerPos);
        }
      }
      coveredByExistingPatterns.push({
        itemKey,
        patternKind: matched[0]!.patternKind,
        providerPositions: positions,
      });
    }
    return true;
  };

  // bom.steps is in top-down expansion order; reverse for bottom-up topological coding order
  const bottomUpSteps = [...bom.steps].reverse();
  let order = 1;
  for (const step of bottomUpSteps) {
    if (inspectCandidateKey(step.outputKey)) {
      continue;
    }
    if (seenMissingRecipe.has(step.recipeId)) continue;
    const recipe = recipeById.get(step.recipeId);
    if (!recipe || recipe.incomplete) continue;
    seenMissingRecipe.add(step.recipeId);

    const inputs = recipe.inputs
      .filter((ing) => !ing.catalyst)
      .map((ing) => ({
        itemId: ing.itemId ?? ing.candidates[0] ?? ing.tag ?? "unknown",
        ...(ing.componentsKey ? { componentsKey: ing.componentsKey } : {}),
        count: ing.amount,
      }));
    const outputs = recipe.outputs.map((out) => ({
      itemId: out.itemId,
      ...(out.componentsKey ? { componentsKey: out.componentsKey } : {}),
      count: out.amount,
    }));

    missingPatterns.push({
      order: order++,
      patternKind: isCraftingProcess(recipe.process) ? "crafting" : "processing",
      recipeId: recipe.recipeId,
      process: recipe.process,
      ...(recipe.machine ? { machineHint: recipe.machine } : {}),
      inputs,
      outputs,
      dedupStatus: dupKeySet.has(step.outputKey) ? "duplicate_conflict" : "missing",
    });
  }

  // Also check any stopAtItems / target stopped directly at covered pattern boundary
  for (const mat of bom.materials) {
    if (mat.reason === "automated_stop") {
      inspectCandidateKey(mat.itemKey);
    }
  }

  const netInvMap = new Map<string, number>();
  if (params.networkInventory) {
    for (const st of params.networkInventory) {
      const k = makeItemKey(st.itemId, st.componentsKey);
      netInvMap.set(k, (netInvMap.get(k) ?? 0) + st.count);
    }
  }

  const baseMaterials: PatternGapBaseMaterial[] = bom.materials
    .filter((m) => m.reason !== "unparsed_recipe" && m.reason !== "cycle_external")
    .map((m) => ({
      itemKey: m.itemKey,
      required: m.grossRequired,
      inNetwork: params.networkInventory ? (netInvMap.get(m.itemKey) ?? 0) : null,
    }));

  const unresolvedRecipes = params.extractUnresolved(bom, params.recipes);

  return {
    schemaVersion: 1,
    networkId: params.networkId,
    networkKind: params.networkKind,
    target: {
      itemId: params.targetItemId,
      ...(params.targetComponentsKey ? { componentsKey: params.targetComponentsKey } : {}),
      quantity: params.quantity,
    },
    coveredByExistingPatterns,
    missingPatterns,
    unresolvedRecipes,
    baseMaterials,
    duplicatePatterns: params.duplicatePatterns,
  };
}
