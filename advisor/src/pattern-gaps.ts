import { calculateBom, makeItemKey, rankBomRecipes } from "./bom.js";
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
    lower === "minecraft:crafting" ||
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
  inventoryIncompleteReason?: string;
  patternsIncompleteReason?: string;
  verifyExistingChain?: boolean;
  reviewRoutes?: boolean;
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
    : [...new Set([...(params.stopAtItems ?? []), ...coveredKeys.filter((key) => !params.preferredRecipes?.[key])])];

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

  const stepsByOutput = new Map(bom.steps.map((step) => [step.outputKey, step]));
  const visited = new Set<string>();
  const bottomUpSteps: typeof bom.steps = [];
  const visit = (step: (typeof bom.steps)[number]) => {
    if (visited.has(step.outputKey)) return;
    visited.add(step.outputKey);
    for (const ingredient of recipeById.get(step.recipeId)?.inputs ?? []) {
      const id = ingredient.itemId ?? ingredient.candidates[0];
      if (!id || ingredient.catalyst) continue;
      const dependency = stepsByOutput.get(makeItemKey(id, ingredient.componentsKey));
      if (dependency) visit(dependency);
    }
    bottomUpSteps.push(step);
  };
  bom.steps.forEach(visit);
  const routeChoices: NonNullable<PatternGapPlan["routeChoices"]> = [];
  const deferredItems = new Set<string>();
  const usedPreferences = new Set(bom.recipeSelections.filter((selection) => selection.usedPreferred).map((selection) => selection.itemKey));
  const existingProcesses = new Set(params.existingPatterns.flatMap((pattern) =>
    pattern.targets.filter((target) => target.targetLoaded).map((target) => target.targetBlockId)
  ));
  const machineFor = (recipe: RecipeRecord) => recipe.machine ?? ({
    "minecraft:smelting": "minecraft:furnace",
    "minecraft:blasting": "minecraft:blast_furnace",
    "ae2:inscriber": "ae2:inscriber",
  } as Record<string, string>)[recipe.process];
  let order = 1;
  for (const step of bottomUpSteps) {
    const covered = inspectCandidateKey(step.outputKey);
    if (covered && !usedPreferences.has(step.outputKey)) continue;
    if (seenMissingRecipe.has(step.recipeId)) continue;
    const recipe = recipeById.get(step.recipeId);
    if (!recipe || recipe.incomplete) continue;
    if (params.reviewRoutes && !usedPreferences.has(step.outputKey)) {
      const options = rankBomRecipes(
        params.recipes.filter((option) => !option.incomplete && option.outputs.some((output) =>
          makeItemKey(output.itemId, output.componentsKey) === step.outputKey && (output.chance ?? 1) >= 1
        )),
        step.outputKey
      );
      if (options.length > 1) {
        const recommended = options.find((option) => existingProcesses.has(machineFor(option))) ?? recipe;
        routeChoices.push({
          itemKey: step.outputKey,
          recommendedRecipeId: recommended.recipeId,
          options: options.map((option) => ({
            recipeId: option.recipeId, process: option.process, inputs: option.inputs,
            outputs: option.outputs, machine: machineFor(option),
          })),
        });
        deferredItems.add(step.outputKey);
      }
    }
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

  const neededRecipes = new Set<string>();
  const neededItems = new Set<string>();
  const collectNeeded = (itemKey: string) => {
    if (neededItems.has(itemKey) || deferredItems.has(itemKey)) return;
    neededItems.add(itemKey);
    const step = stepsByOutput.get(itemKey);
    if (!step) return;
    neededRecipes.add(step.recipeId);
    for (const ingredient of recipeById.get(step.recipeId)?.inputs ?? []) {
      const id = ingredient.itemId ?? ingredient.candidates[0];
      if (id && !ingredient.catalyst) collectNeeded(makeItemKey(id, ingredient.componentsKey));
    }
  };
  if (deferredItems.size) collectNeeded(makeItemKey(params.targetItemId, params.targetComponentsKey));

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

  const unresolvedRecipes = params.extractUnresolved(bom, params.recipes);
  const unresolvedKeys = new Set(unresolvedRecipes.map((recipe) => recipe.itemKey));
  const baseMaterials: PatternGapBaseMaterial[] = bom.materials
    .filter((m) => m.reason !== "unparsed_recipe" && m.reason !== "cycle_external" &&
      m.reason !== "budget_limit" && !unresolvedKeys.has(m.itemKey))
    .map((m) => ({
      itemKey: m.itemKey,
      required: m.grossRequired,
      inNetwork: params.networkInventory && !params.inventoryIncompleteReason ? (netInvMap.get(m.itemKey) ?? 0) : null,
      ...(params.inventoryIncompleteReason && netInvMap.has(m.itemKey)
        ? { observedInNetwork: netInvMap.get(m.itemKey)! }
        : {}),
    }));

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
    missingPatterns: deferredItems.size
      ? missingPatterns.filter((entry) => neededRecipes.has(entry.recipeId)).map((entry, index) => ({ ...entry, order: index + 1 }))
      : missingPatterns,
    ...(routeChoices.length ? { routeChoices } : {}),
    unresolvedRecipes,
    baseMaterials,
    duplicatePatterns: params.duplicatePatterns,
    ...(params.inventoryIncompleteReason ? { inventoryIncompleteReason: params.inventoryIncompleteReason } : {}),
    ...(params.patternsIncompleteReason ? { patternsIncompleteReason: params.patternsIncompleteReason } : {}),
  };
}
