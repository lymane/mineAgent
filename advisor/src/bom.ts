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

function findRecipesForOutput(recipes: RecipeRecord[], targetKey: string): RecipeRecord[] {
  return recipes.filter((r) =>
    r.outputs.some((o) => makeItemKey(o.itemId, o.componentsKey) === targetKey && (o.chance ?? 1) >= 1)
  );
}

function pickIngredientKey(ing: RecipeIngredient, pool: Map<string, number>): { key: string; ambiguousTag: boolean } {
  if (ing.itemId) {
    return { key: makeItemKey(ing.itemId, ing.componentsKey), ambiguousTag: false };
  }
  // For Tag ingredients, prefer a candidate that already has stock; otherwise fall back to first candidate.
  if (ing.candidates.length > 0) {
    const stocked = ing.candidates.find((c) => (pool.get(makeItemKey(c, ing.componentsKey)) ?? 0) > 0);
    return {
      key: makeItemKey(stocked ?? ing.candidates[0]!, ing.componentsKey),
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

  const expand = (itemKey: string, needed: number, path: Set<string>, isRoot: boolean): void => {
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

    if (preferredId !== undefined && validation && !validation.failure && validation.recipe) {
      chosen = validation.recipe;
      usedPreferred = true;
    } else {
      const eligibleCandidates =
        preferredId !== undefined && validation?.failure
          ? candidates.filter((r) => r.recipeId !== preferredId)
          : candidates;

      // Prefer complete, non-cyclic recipes with valid positive guaranteed output before incomplete ones.
      chosen =
        eligibleCandidates.find(
          (r) => !r.incomplete && !path.has(r.recipeId) && findPrimaryOutput(r, itemKey) !== undefined
        ) ?? eligibleCandidates.find((r) => !path.has(r.recipeId));
    }

    if (!chosen) {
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

    for (const ing of chosen.inputs) {
      const { key: ingKey, ambiguousTag } = pickIngredientKey(ing, stockPool);
      if (ing.catalyst) {
        catalysts.add(ingKey);
        continue;
      }
      if (ambiguousTag) {
        pendingConfirmation.add(`tag:${ing.tag ?? ingKey}`);
      }
      expand(ingKey, ing.amount * batches, nextPath, false);
    }
  };

  expand(targetKey, request.quantity, new Set(), true);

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
