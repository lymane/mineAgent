import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  calculateBom,
  makeItemKey,
  type PreferredRecipeFallbackReason,
  type RecipeSelection,
} from "../src/bom.js";
import type { RecipeRecord } from "../src/contracts.js";

const IRON_PLATE_RECIPE: RecipeRecord = {
  recipeId: "pack:iron_plate_batch",
  process: "pack:metal_press",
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
};

const IRON_GEAR_BASIC: RecipeRecord = {
  recipeId: "pack:iron_gear_basic",
  process: "minecraft:crafting_shaped",
  inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 4 }],
  outputs: [{ itemId: "pack:iron_gear", amount: 1 }],
  source: "runtime:RecipeManager",
};

const IRON_GEAR_PRESS: RecipeRecord = {
  recipeId: "pack:iron_gear_press",
  process: "pack:metal_press",
  machine: "metal_press",
  inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 4 }],
  outputs: [{ itemId: "pack:iron_gear", amount: 2 }],
  source: "runtime:RecipeManager",
};

function findSelection(selections: RecipeSelection[], itemKey: string): RecipeSelection {
  const found = selections.find((s) => s.itemKey === itemKey);
  assert.ok(found, `Expected recipeSelection for ${itemKey}`);
  return found;
}

describe("calculateBom", () => {
  it("matches README iron plate sample #1 (0 plates, 5 ingots -> 3 batches, deficit 4)", () => {
    const result = calculateBom({
      targetItemId: "pack:iron_plate",
      quantity: 10,
      recipes: [IRON_PLATE_RECIPE],
      inventory: [{ itemId: "minecraft:iron_ingot", count: 5 }],
    });

    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0]?.batches, 3);
    assert.equal(result.steps[0]?.produced, 12);
    assert.equal(result.surplus["pack:iron_plate"], 2);
    assert.deepEqual(result.catalysts, ["pack:press_die"]);
    assert.equal(result.byproducts[0]?.itemKey, "pack:iron_dust");
    assert.equal(result.byproducts[0]?.expectedAmount, 0.75);

    const iron = result.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
    assert.equal(iron?.grossRequired, 9);
    assert.equal(iron?.fromInventory, 5);
    assert.equal(iron?.netDeficit, 4);
  });

  it("matches README iron plate sample #2 (2 plates, 5 ingots -> 2 batches, deficit 1)", () => {
    const result = calculateBom({
      targetItemId: "pack:iron_plate",
      quantity: 10,
      recipes: [IRON_PLATE_RECIPE],
      inventory: [
        { itemId: "pack:iron_plate", count: 2 },
        { itemId: "minecraft:iron_ingot", count: 5 },
      ],
    });

    assert.equal(result.steps[0]?.batches, 2);
    assert.equal(result.steps[0]?.produced, 8);
    assert.equal(result.surplus["pack:iron_plate"], undefined);

    const iron = result.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
    assert.equal(iron?.grossRequired, 6);
    assert.equal(iron?.fromInventory, 5);
    assert.equal(iron?.netDeficit, 1);
  });

  it("keeps netDeficit null when inventory is unknown", () => {
    const result = calculateBom({
      targetItemId: "pack:iron_plate",
      quantity: 10,
      recipes: [IRON_PLATE_RECIPE],
      inventory: null,
    });

    assert.equal(result.inventoryKnown, false);
    const iron = result.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
    assert.equal(iron?.grossRequired, 9);
    assert.equal(iron?.netDeficit, null);
  });

  it("detects cycles and marks external requirement", () => {
    const cycleRecipes: RecipeRecord[] = [
      {
        recipeId: "r1",
        process: "pack:converter",
        inputs: [{ itemId: "pack:b", candidates: ["pack:b"], amount: 1 }],
        outputs: [{ itemId: "pack:a", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "r2",
        process: "pack:converter",
        inputs: [{ itemId: "pack:a", candidates: ["pack:a"], amount: 1 }],
        outputs: [{ itemId: "pack:b", amount: 1 }],
        source: "runtime:RecipeManager",
      },
    ];

    const result = calculateBom({
      targetItemId: "pack:a",
      quantity: 1,
      recipes: cycleRecipes,
      inventory: [],
    });

    const cycleLeaf = result.materials.find((m) => m.reason === "cycle_external");
    assert.ok(cycleLeaf);
    assert.ok(result.pendingConfirmation.some((item) => item.startsWith("cycle:")));
  });

  it("separates items with different componentsKey", () => {
    const result = calculateBom({
      targetItemId: "pack:iron_plate",
      targetComponentsKey: "tier=2",
      quantity: 4,
      recipes: [IRON_PLATE_RECIPE],
      inventory: [{ itemId: "pack:iron_plate", count: 10 }],
    });

    assert.equal(result.steps.length, 0);
    const leaf = result.materials.find((m) => m.itemKey === "pack:iron_plate#tier=2");
    assert.equal(leaf?.netDeficit, 4);
  });

  it("stops expansion at stopAtItems and respects maxSteps budget", () => {
    const stopped = calculateBom({
      targetItemId: "pack:iron_gear",
      quantity: 1,
      recipes: [IRON_PLATE_RECIPE, IRON_GEAR_BASIC],
      inventory: [],
      stopAtItems: ["pack:iron_plate"],
    });

    assert.equal(stopped.steps.length, 1);
    assert.equal(stopped.steps[0]?.recipeId, "pack:iron_gear_basic");
    const plateLeaf = stopped.materials.find((m) => m.itemKey === "pack:iron_plate");
    assert.equal(plateLeaf?.reason, "automated_stop");
    assert.equal(plateLeaf?.netDeficit, 4);

    const budgeted = calculateBom({
      targetItemId: "pack:iron_gear",
      quantity: 1,
      recipes: [IRON_PLATE_RECIPE, IRON_GEAR_BASIC],
      inventory: [],
      maxSteps: 1,
    });

    assert.equal(budgeted.truncated, true);
    assert.equal(budgeted.steps.length, 1);
    const budgetLeaf = budgeted.materials.find((m) => m.itemKey === "pack:iron_plate");
    assert.equal(budgetLeaf?.reason, "budget_limit");
    assert.ok(budgeted.pendingConfirmation.includes("budget_exceeded:pack:iron_plate"));
  });

  it("adopts valid one-shot preferredRecipes over default recipe order", () => {
    const recipes = [IRON_PLATE_RECIPE, IRON_GEAR_BASIC, IRON_GEAR_PRESS];

    const baseline = calculateBom({
      targetItemId: "pack:iron_gear",
      quantity: 2,
      recipes,
      inventory: [],
    });
    assert.equal(baseline.steps[0]?.recipeId, "pack:iron_gear_basic");
    assert.equal(baseline.steps[0]?.batches, 2);

    const preferred = calculateBom({
      targetItemId: "pack:iron_gear",
      quantity: 2,
      recipes,
      inventory: [],
      preferredRecipes: {
        "pack:iron_gear": "pack:iron_gear_press",
      },
    });

    assert.equal(preferred.steps[0]?.recipeId, "pack:iron_gear_press");
    assert.equal(preferred.steps[0]?.batches, 1);
    const gearSel = findSelection(preferred.recipeSelections, "pack:iron_gear");
    assert.equal(gearSel.preferredRecipeId, "pack:iron_gear_press");
    assert.equal(gearSel.adoptedRecipeId, "pack:iron_gear_press");
    assert.equal(gearSel.adoptedProcess, "pack:metal_press");
    assert.equal(gearSel.usedPreferred, true);
    assert.equal(gearSel.fallbackReason, undefined);
  });

  it("separates plain and component-keyed preferredRecipes via makeItemKey", () => {
    const tieredGearRecipeA: RecipeRecord = {
      recipeId: "pack:iron_gear_t2_basic",
      process: "minecraft:crafting_shaped",
      inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 8 }],
      outputs: [{ itemId: "pack:iron_gear", componentsKey: "tier=2", amount: 1 }],
      source: "runtime:RecipeManager",
    };
    const tieredGearRecipeB: RecipeRecord = {
      recipeId: "pack:iron_gear_t2_press",
      process: "pack:metal_press",
      inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 4 }],
      outputs: [{ itemId: "pack:iron_gear", componentsKey: "tier=2", amount: 1 }],
      source: "runtime:RecipeManager",
    };
    const recipes = [IRON_PLATE_RECIPE, IRON_GEAR_BASIC, IRON_GEAR_PRESS, tieredGearRecipeA, tieredGearRecipeB];

    const tieredKey = makeItemKey("pack:iron_gear", "tier=2");
    assert.equal(tieredKey, "pack:iron_gear#tier=2");
    assert.equal(makeItemKey("pack:iron_gear"), "pack:iron_gear");

    // Preferring tier=2 press must not alter plain pack:iron_gear selection.
    const plainResult = calculateBom({
      targetItemId: "pack:iron_gear",
      quantity: 2,
      recipes,
      inventory: [],
      preferredRecipes: {
        [tieredKey]: "pack:iron_gear_t2_press",
      },
    });
    assert.equal(findSelection(plainResult.recipeSelections, "pack:iron_gear").adoptedRecipeId, "pack:iron_gear_basic");
    assert.equal(findSelection(plainResult.recipeSelections, tieredKey).fallbackReason, "not_needed");

    // Preferring a plain recipe on tier=2 key must fail output_mismatch and fall back to tieredGearRecipeA.
    const mismatchResult = calculateBom({
      targetItemId: "pack:iron_gear",
      targetComponentsKey: "tier=2",
      quantity: 1,
      recipes,
      inventory: [],
      preferredRecipes: {
        [tieredKey]: "pack:iron_gear_press",
      },
    });
    const tieredSel = findSelection(mismatchResult.recipeSelections, tieredKey);
    assert.equal(tieredSel.adoptedRecipeId, "pack:iron_gear_t2_basic");
    assert.equal(tieredSel.usedPreferred, false);
    assert.equal(tieredSel.fallbackReason, "output_mismatch");
  });

  it("reports validation fallback reasons and falls back to valid alternatives", () => {
    const probabilisticOnlyGear: RecipeRecord = {
      recipeId: "pack:iron_gear_lucky",
      process: "pack:chance",
      inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 1 }],
      outputs: [{ itemId: "pack:iron_gear", amount: 1, chance: 0.5 }],
      source: "runtime:RecipeManager",
    };
    const incompleteGear: RecipeRecord = {
      recipeId: "pack:iron_gear_broken",
      process: "pack:unknown",
      inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 2 }],
      outputs: [{ itemId: "pack:iron_gear", amount: 1 }],
      source: "kubejs/broken.js",
      incomplete: true,
    };

    const validationCases: Array<{
      label: string;
      preferredRecipeId: string;
      expectedReason: PreferredRecipeFallbackReason;
    }> = [
      {
        label: "recipe_not_found",
        preferredRecipeId: "pack:missing_recipe",
        expectedReason: "recipe_not_found",
      },
      {
        label: "output_mismatch (different item)",
        preferredRecipeId: "pack:iron_plate_batch",
        expectedReason: "output_mismatch",
      },
      {
        label: "output_mismatch (probabilistic output)",
        preferredRecipeId: "pack:iron_gear_lucky",
        expectedReason: "output_mismatch",
      },
      {
        label: "incomplete_recipe",
        preferredRecipeId: "pack:iron_gear_broken",
        expectedReason: "incomplete_recipe",
      },
    ];

    const recipes = [
      IRON_PLATE_RECIPE,
      probabilisticOnlyGear,
      incompleteGear,
      IRON_GEAR_BASIC,
    ];

    for (const tc of validationCases) {
      const result = calculateBom({
        targetItemId: "pack:iron_gear",
        quantity: 1,
        recipes,
        inventory: [],
        preferredRecipes: {
          "pack:iron_gear": tc.preferredRecipeId,
        },
      });

      const sel = findSelection(result.recipeSelections, "pack:iron_gear");
      assert.equal(sel.preferredRecipeId, tc.preferredRecipeId, tc.label);
      assert.equal(sel.adoptedRecipeId, "pack:iron_gear_basic", tc.label);
      assert.equal(sel.usedPreferred, false, tc.label);
      assert.equal(sel.fallbackReason, tc.expectedReason, tc.label);
      assert.ok(sel.fallbackMessage && sel.fallbackMessage.length > 0, tc.label);
    }

    // When only an incomplete recipe exists, adoptedRecipeId is null with unparsed_recipe leaf.
    const onlyBroken = calculateBom({
      targetItemId: "pack:iron_gear",
      quantity: 1,
      recipes: [incompleteGear],
      inventory: [],
      preferredRecipes: { "pack:iron_gear": "pack:iron_gear_broken" },
    });
    const brokenSel = findSelection(onlyBroken.recipeSelections, "pack:iron_gear");
    assert.equal(brokenSel.adoptedRecipeId, null);
    assert.equal(brokenSel.usedPreferred, false);
    assert.equal(brokenSel.fallbackReason, "incomplete_recipe");
    assert.equal(onlyBroken.materials.find((m) => m.itemKey === "pack:iron_gear")?.reason, "unparsed_recipe");
  });

  it("reports cycle_conflict fallbackReason and picks non-cyclic alternative", () => {
    // r1 is already in active path when expanding pack:x via r1 -> r2 -> pack:x.
    // r1 outputs 1 pack:x as secondary surplus while r2 requires 2 pack:x, leaving remaining=1.
    const r1: RecipeRecord = {
      recipeId: "pack:root_with_x",
      process: "pack:assembler",
      inputs: [{ itemId: "pack:y", candidates: ["pack:y"], amount: 1 }],
      outputs: [
        { itemId: "pack:root", amount: 1 },
        { itemId: "pack:x", amount: 1 },
      ],
      source: "runtime:RecipeManager",
    };
    const r2: RecipeRecord = {
      recipeId: "pack:y_from_x",
      process: "pack:assembler",
      inputs: [{ itemId: "pack:x", candidates: ["pack:x"], amount: 2 }],
      outputs: [{ itemId: "pack:y", amount: 1 }],
      source: "runtime:RecipeManager",
    };
    const r3: RecipeRecord = {
      recipeId: "pack:x_from_raw",
      process: "pack:smelting",
      inputs: [{ itemId: "pack:raw", candidates: ["pack:raw"], amount: 1 }],
      outputs: [{ itemId: "pack:x", amount: 1 }],
      source: "runtime:RecipeManager",
    };

    const result = calculateBom({
      targetItemId: "pack:root",
      quantity: 1,
      recipes: [r1, r2, r3],
      inventory: [],
      preferredRecipes: {
        "pack:x": "pack:root_with_x",
      },
    });

    const xSel = findSelection(result.recipeSelections, "pack:x");
    assert.equal(xSel.preferredRecipeId, "pack:root_with_x");
    assert.equal(xSel.adoptedRecipeId, "pack:x_from_raw");
    assert.equal(xSel.usedPreferred, false);
    assert.equal(xSel.fallbackReason, "cycle_conflict");
  });

  it("reports non-craft fallbackReasons: satisfied_by_inventory, automated_stop, budget_limit, not_needed", () => {
    const recipes = [IRON_PLATE_RECIPE, IRON_GEAR_BASIC, IRON_GEAR_PRESS];

    // satisfied_by_inventory
    const invResult = calculateBom({
      targetItemId: "pack:iron_gear",
      quantity: 2,
      recipes,
      inventory: [{ itemId: "pack:iron_gear", count: 2 }],
      preferredRecipes: { "pack:iron_gear": "pack:iron_gear_press" },
    });
    const invSel = findSelection(invResult.recipeSelections, "pack:iron_gear");
    assert.equal(invSel.adoptedRecipeId, null);
    assert.equal(invSel.usedPreferred, false);
    assert.equal(invSel.fallbackReason, "satisfied_by_inventory");

    // automated_stop
    const stopResult = calculateBom({
      targetItemId: "pack:iron_gear",
      quantity: 1,
      recipes,
      inventory: [],
      stopAtItems: ["pack:iron_plate"],
      preferredRecipes: { "pack:iron_plate": "pack:iron_plate_batch" },
    });
    const stopSel = findSelection(stopResult.recipeSelections, "pack:iron_plate");
    assert.equal(stopSel.adoptedRecipeId, null);
    assert.equal(stopSel.usedPreferred, false);
    assert.equal(stopSel.fallbackReason, "automated_stop");

    // budget_limit
    const budgetResult = calculateBom({
      targetItemId: "pack:iron_gear",
      quantity: 1,
      recipes,
      inventory: [],
      maxSteps: 1,
      preferredRecipes: { "pack:iron_plate": "pack:iron_plate_batch" },
    });
    const budgetSel = findSelection(budgetResult.recipeSelections, "pack:iron_plate");
    assert.equal(budgetSel.adoptedRecipeId, null);
    assert.equal(budgetSel.usedPreferred, false);
    assert.equal(budgetSel.fallbackReason, "budget_limit");

    // not_needed
    const notNeededResult = calculateBom({
      targetItemId: "pack:iron_plate",
      quantity: 4,
      recipes,
      inventory: [],
      preferredRecipes: { "pack:iron_gear": "pack:iron_gear_press" },
    });
    const notNeededSel = findSelection(notNeededResult.recipeSelections, "pack:iron_gear");
    assert.equal(notNeededSel.adoptedRecipeId, null);
    assert.equal(notNeededSel.usedPreferred, false);
    assert.equal(notNeededSel.fallbackReason, "not_needed");
  });

  it("merges multi-branch recipeSelections deterministically (craft supersedes non-craft, first-craft-wins)", () => {
    // Branch 1 (sub_a) needs 1 plate -> crafts 1 batch of 4 plates (leaving 3 surplus).
    // Branch 2 (sub_b) needs 2 plates -> satisfied from leftover batch surplus.
    const assemblyRecipe: RecipeRecord = {
      recipeId: "pack:assembly_craft",
      process: "minecraft:crafting_shaped",
      inputs: [
        { itemId: "pack:sub_a", candidates: ["pack:sub_a"], amount: 1 },
        { itemId: "pack:sub_b", candidates: ["pack:sub_b"], amount: 1 },
      ],
      outputs: [{ itemId: "pack:assembly", amount: 1 }],
      source: "runtime:RecipeManager",
    };
    const subARecipe: RecipeRecord = {
      recipeId: "pack:sub_a_craft",
      process: "minecraft:crafting_shaped",
      inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 1 }],
      outputs: [{ itemId: "pack:sub_a", amount: 1 }],
      source: "runtime:RecipeManager",
    };
    const subBRecipe: RecipeRecord = {
      recipeId: "pack:sub_b_craft",
      process: "minecraft:crafting_shaped",
      inputs: [{ itemId: "pack:iron_plate", candidates: ["pack:iron_plate"], amount: 2 }],
      outputs: [{ itemId: "pack:sub_b", amount: 1 }],
      source: "runtime:RecipeManager",
    };

    const result = calculateBom({
      targetItemId: "pack:assembly",
      quantity: 1,
      recipes: [assemblyRecipe, subARecipe, subBRecipe, IRON_PLATE_RECIPE],
      inventory: [],
      preferredRecipes: {
        "pack:iron_plate": "pack:iron_plate_batch",
      },
    });

    const plateSel = findSelection(result.recipeSelections, "pack:iron_plate");
    assert.equal(plateSel.adoptedRecipeId, "pack:iron_plate_batch");
    assert.equal(plateSel.usedPreferred, true);
    assert.equal(plateSel.fallbackReason, undefined);

    // First-craft-wins when a shared item is crafted in branch 1 and hits cycle in branch 2.
    const splitRoot: RecipeRecord = {
      recipeId: "pack:split_root",
      process: "pack:assembler",
      inputs: [
        { itemId: "pack:shared", candidates: ["pack:shared"], amount: 1 },
        { itemId: "pack:loop", candidates: ["pack:loop"], amount: 1 },
      ],
      outputs: [{ itemId: "pack:split", amount: 1 }],
      source: "runtime:RecipeManager",
    };
    const sharedPrimary: RecipeRecord = {
      recipeId: "pack:shared_primary",
      process: "pack:smelting",
      inputs: [{ itemId: "pack:ore", candidates: ["pack:ore"], amount: 1 }],
      outputs: [{ itemId: "pack:shared", amount: 1 }],
      source: "runtime:RecipeManager",
    };
    const loopRecipe: RecipeRecord = {
      recipeId: "pack:loop_step",
      process: "pack:assembler",
      inputs: [{ itemId: "pack:shared", candidates: ["pack:shared"], amount: 1 }],
      outputs: [{ itemId: "pack:loop", amount: 1 }],
      source: "runtime:RecipeManager",
    };

    const firstCraftResult = calculateBom({
      targetItemId: "pack:split",
      quantity: 1,
      recipes: [splitRoot, sharedPrimary, loopRecipe],
      inventory: [],
    });

    const sharedSel = findSelection(firstCraftResult.recipeSelections, "pack:shared");
    assert.equal(sharedSel.adoptedRecipeId, "pack:shared_primary");
  });
});
