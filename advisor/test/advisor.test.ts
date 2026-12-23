import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AdvisorService, type BomToolInput } from "../src/advisor-service.js";
import { READ_ONLY_TOOL_NAMES, type GameDataSource } from "../src/contracts.js";
import { AdvisorError } from "../src/errors.js";
import { MockDataSource } from "../src/mock-data-source.js";
import { RecipePreferenceStore } from "../src/workspace.js";

describe("AdvisorService", () => {
  it("enforces the 6-tool read-only allow-list and removes old ledger methods", () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source);

    assert.equal(READ_ONLY_TOOL_NAMES.length, 7);
    for (const tool of READ_ONLY_TOOL_NAMES) {
      assert.equal(service.isToolAllowed(tool), true);
      assert.doesNotThrow(() => service.assertToolAllowed(tool));
    }

    for (const forbidden of ["ledger_read", "ledger_update", "recipe_preference", "run_command"]) {
      assert.equal(service.isToolAllowed(forbidden), false);
      assert.throws(
        () => service.assertToolAllowed(forbidden),
        (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
      );
    }

    assert.equal("ledgerRead" in service, false);
    assert.equal("ledgerUpdate" in service, false);
  });

  it("isolates RecipePreferenceStore by worldId and guards against external snapshot mutation", async () => {
    const store = new RecipePreferenceStore();
    const source = new MockDataSource("default");
    const defaultWorld = (await source.getProfile()).data.world;

    source.switchScenario("same-name-alt");
    const altInstanceWorld = (await source.getProfile()).data.world;

    source.switchScenario("same-name-alt-save");
    const altSaveWorld = (await source.getProfile()).data.world;

    const updated = store.set(defaultWorld, {
      itemKey: "pack:iron_gear",
      recipeId: "pack:iron_gear_press",
      mode: "prefer",
      boundDataRevision: 3,
    });

    // External mutation of returned snapshot must not affect stored state.
    updated.entries["pack:iron_gear"]!.recipeId = "tampered:recipe";
    updated.entries["pack:injected"] = {
      itemKey: "pack:injected",
      recipeId: "tampered:injected",
      mode: "require",
      updatedAt: new Date().toISOString(),
    };

    const listedDefault = store.list(defaultWorld);
    assert.equal(listedDefault.entries["pack:iron_gear"]?.recipeId, "pack:iron_gear_press");
    assert.equal(listedDefault.entries["pack:injected"], undefined);
    assert.deepEqual(store.toPreferredRecipes(defaultWorld), {
      "pack:iron_gear": "pack:iron_gear_press",
    });

    // Other same-name worlds remain completely isolated.
    const listedAlt = store.list(altInstanceWorld);
    const listedAltSave = store.list(altSaveWorld);
    assert.notEqual(listedDefault.worldId, listedAlt.worldId);
    assert.notEqual(listedDefault.worldId, listedAltSave.worldId);
    assert.notEqual(listedAlt.worldId, listedAltSave.worldId);
    assert.deepEqual(listedAlt.entries, {});
    assert.deepEqual(listedAltSave.entries, {});

    const afterRemove = store.remove(defaultWorld, "pack:iron_gear");
    assert.deepEqual(afterRemove.entries, {});
    assert.deepEqual(store.toPreferredRecipes(defaultWorld), {});

    assert.throws(
      () => store.set(defaultWorld, { itemKey: "   ", recipeId: "pack:iron_gear_press" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    assert.throws(
      () => store.set(defaultWorld, { itemKey: "pack:iron_gear", recipeId: "" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
  });

  it("applies RecipePreferenceStore defaults and lets one-shot preferredRecipes override them", async () => {
    const source = new MockDataSource("default");
    const store = new RecipePreferenceStore();
    const defaultWorld = (await source.getProfile()).data.world;
    store.set(defaultWorld, {
      itemKey: "pack:iron_gear",
      recipeId: "pack:iron_gear_press",
    });

    const service = new AdvisorService(source, store);

    // Uses world store preference when one-shot preferredRecipes is omitted.
    const fromStore = await service.bomCalculate({
      targetItemId: "pack:iron_gear",
      quantity: 2,
    });
    const storeSel = fromStore.data.bom.recipeSelections.find((s) => s.itemKey === "pack:iron_gear");
    assert.equal(storeSel?.adoptedRecipeId, "pack:iron_gear_press");
    assert.equal(storeSel?.usedPreferred, true);

    // One-shot preferredRecipes overrides store preference per itemKey without mutating store.
    const overridden = await service.bomCalculate({
      targetItemId: "pack:iron_gear",
      quantity: 2,
      preferredRecipes: { "pack:iron_gear": "pack:iron_gear_basic" },
    });
    const overrideSel = overridden.data.bom.recipeSelections.find((s) => s.itemKey === "pack:iron_gear");
    assert.equal(overrideSel?.adoptedRecipeId, "pack:iron_gear_basic");
    assert.equal(overrideSel?.usedPreferred, true);
    assert.deepEqual(store.toPreferredRecipes(defaultWorld), {
      "pack:iron_gear": "pack:iron_gear_press",
    });

    // Switching to another same-name save does not inherit defaultWorld's preference.
    source.switchScenario("same-name-alt");
    const altResult = await service.bomCalculate({
      targetItemId: "pack:iron_gear",
      quantity: 2,
    });
    const altSel = altResult.data.bom.recipeSelections.find((s) => s.itemKey === "pack:iron_gear");
    assert.equal(altSel?.adoptedRecipeId, "pack:iron_gear_basic");
    assert.equal(altSel?.preferredRecipeId, undefined);
  });

  it("includes worldId on all 6 tools and handles same-world restart", async () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source);
    const expectedWorldId = source.getCurrentWorldId();

    const envelopes = [
      await service.packGetProfile(),
      await service.worldGetPlayerContext(),
      await service.worldInspectBlock(),
      await service.recipeLookup({ itemKey: "铁板" }),
      await service.storageGetInventory(),
      await service.bomCalculate({ targetItemId: "pack:iron_plate", quantity: 10 }),
      await service.questPlanPath(),
    ];

    for (const env of envelopes) {
      assert.equal(env.worldId, expectedWorldId);
    }

    const oldSessionId = envelopes[0]!.sessionId;
    const newSessionId = source.restartWorld();
    const restartedProfile = await service.packGetProfile();
    assert.equal(restartedProfile.worldId, expectedWorldId);
    assert.equal(restartedProfile.sessionId, newSessionId);
    assert.notEqual(restartedProfile.sessionId, oldSessionId);

    await assert.rejects(
      () => service.bomCalculate({ targetItemId: "pack:iron_plate", quantity: 1, sessionId: oldSessionId }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );
  });

  it("runs end-to-end BOM calculation with omitted inventory scope metadata", async () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source);

    const res = await service.bomCalculate({
      targetItemId: "pack:iron_plate",
      quantity: 10,
      dataRevision: source.getCurrentDataRevision(),
    });

    assert.equal(res.worldId, source.getCurrentWorldId());
    assert.equal(res.dataRevision, source.getCurrentDataRevision());
    assert.equal(res.data.inventoryScope, "player_inventory");
    assert.equal(res.data.inventoryComplete, false);
    assert.deepEqual(res.data.omittedScopes, ["ae2_network"]);
    assert.equal(res.data.bom.steps[0]?.batches, 3);
  });

  it("validates bomCalculate arguments and rejects stale dataRevision", async () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source);
    const oldRevision = source.getCurrentDataRevision();

    const invalidInputs: BomToolInput[] = [
      { targetItemId: "", quantity: 1 },
      { targetItemId: "   ", quantity: 1 },
      { targetItemId: "pack:iron_plate", quantity: -1 },
      { targetItemId: "pack:iron_plate", quantity: Number.NaN },
      { targetItemId: "pack:iron_plate", quantity: 1, dataRevision: -1 },
      { targetItemId: "pack:iron_plate", quantity: 1, dataRevision: 1.5 },
      { targetItemId: "pack:iron_plate", quantity: 1, preferredRecipes: { "": "pack:iron_plate_batch" } },
      { targetItemId: "pack:iron_plate", quantity: 1, preferredRecipes: { "  ": "pack:iron_plate_batch" } },
      { targetItemId: "pack:iron_plate", quantity: 1, preferredRecipes: { "pack:iron_plate": "" } },
      { targetItemId: "pack:iron_plate", quantity: 1, preferredRecipes: { "pack:iron_plate": "   " } },
    ];

    for (const input of invalidInputs) {
      await assert.rejects(
        () => service.bomCalculate(input),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }

    const nextRevision = source.bumpDataRevision();
    await assert.rejects(
      () =>
        service.bomCalculate({
          targetItemId: "pack:iron_plate",
          quantity: 1,
          dataRevision: oldRevision,
        }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "SESSION_EXPIRED" &&
        err.details?.currentDataRevision === nextRevision
    );
  });

  it("rejects mid-flight worldId/sessionId/dataRevision mismatch during bomCalculate", async () => {
    const makeMismatchedSource = (
      targetStep: "queryRecipes" | "getInventory",
      field: "worldId" | "sessionId" | "dataRevision"
    ): GameDataSource => {
      const base = new MockDataSource("default");
      return {
        kind: base.kind,
        getProfile: (sessionId) => base.getProfile(sessionId),
        getPlayerContext: (sessionId) => base.getPlayerContext(sessionId),
        getQuestProgress: (sessionId) => base.getQuestProgress(sessionId),
        async queryRecipes(input) {
          const res = await base.queryRecipes(input);
          if (targetStep === "queryRecipes") {
            if (field === "worldId") return { ...res, worldId: "ws_other0000000" };
            if (field === "sessionId") return { ...res, sessionId: "stale-session" };
            return { ...res, dataRevision: res.dataRevision + 1 };
          }
          return res;
        },
        async getInventory(scope, sessionId) {
          const res = await base.getInventory(scope, sessionId);
          if (targetStep === "getInventory") {
            if (field === "worldId") return { ...res, worldId: "ws_other0000000" };
            if (field === "sessionId") return { ...res, sessionId: "stale-session" };
            return { ...res, dataRevision: res.dataRevision + 1 };
          }
          return res;
        },
      };
    };

    for (const step of ["queryRecipes", "getInventory"] as const) {
      for (const field of ["worldId", "sessionId", "dataRevision"] as const) {
        const service = new AdvisorService(makeMismatchedSource(step, field));
        await assert.rejects(
          () => service.bomCalculate({ targetItemId: "pack:iron_plate", quantity: 4 }),
          (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED",
          `Expected SESSION_EXPIRED when ${step} mismatches ${field}`
        );
      }
    }
  });

  it("rejects in-flight same-name-alt-save switch, recipe reload, and preserves LAN errors across all 6 tools", async () => {
    type ReadMethod = "getProfile" | "getPlayerContext" | "queryRecipes" | "getInventory" | "getQuestProgress";

    const makeInFlightSource = (
      hookMethod: ReadMethod,
      mutate: (base: MockDataSource) => void
    ): { base: MockDataSource; source: GameDataSource } => {
      const base = new MockDataSource("default");
      let triggered = false;
      const runHook = () => {
        if (!triggered) {
          triggered = true;
          mutate(base);
        }
      };

      const source: GameDataSource = {
        kind: base.kind,
        async getProfile(sessionId) {
          const res = await base.getProfile(sessionId);
          if (hookMethod === "getProfile") runHook();
          return res;
        },
        async getPlayerContext(sessionId) {
          const res = await base.getPlayerContext(sessionId);
          if (hookMethod === "getPlayerContext") runHook();
          return res;
        },
        async queryRecipes(input) {
          const res = await base.queryRecipes(input);
          if (hookMethod === "queryRecipes") runHook();
          return res;
        },
        async getInventory(scope, sessionId) {
          const res = await base.getInventory(scope, sessionId);
          if (hookMethod === "getInventory") runHook();
          return res;
        },
        async getQuestProgress(sessionId) {
          const res = await base.getQuestProgress(sessionId);
          if (hookMethod === "getQuestProgress") runHook();
          return res;
        },
      };

      return { base, source };
    };

    const switchCases: Array<{
      label: string;
      hookMethod: ReadMethod;
      invoke: (service: AdvisorService) => Promise<unknown>;
    }> = [
      {
        label: "packGetProfile",
        hookMethod: "getProfile",
        invoke: (service) => service.packGetProfile(),
      },
      {
        label: "worldGetPlayerContext",
        hookMethod: "getPlayerContext",
        invoke: (service) => service.worldGetPlayerContext(),
      },
      {
        label: "recipeLookup",
        hookMethod: "queryRecipes",
        invoke: (service) => service.recipeLookup({ itemKey: "铁板" }),
      },
      {
        label: "storageGetInventory",
        hookMethod: "getInventory",
        invoke: (service) => service.storageGetInventory(),
      },
      {
        label: "questPlanPath",
        hookMethod: "getQuestProgress",
        invoke: (service) => service.questPlanPath({ frontierOnly: true }),
      },
      {
        label: "bomCalculate (after final inventory read)",
        hookMethod: "getInventory",
        invoke: (service) => service.bomCalculate({ targetItemId: "pack:iron_plate", quantity: 4 }),
      },
      {
        label: "bomCalculate (useVisibleInventory: false, after recipe query)",
        hookMethod: "queryRecipes",
        invoke: (service) =>
          service.bomCalculate({
            targetItemId: "pack:iron_plate",
            quantity: 4,
            useVisibleInventory: false,
          }),
      },
    ];

    for (const tc of switchCases) {
      const { source } = makeInFlightSource(tc.hookMethod, (base) => {
        base.switchScenario("same-name-alt-save");
      });
      const service = new AdvisorService(source);
      await assert.rejects(
        () => tc.invoke(service),
        (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED",
        `Expected SESSION_EXPIRED on in-flight switch during ${tc.label}`
      );
    }

    const reloadCases: Array<{
      label: string;
      hookMethod: ReadMethod;
      invoke: (service: AdvisorService) => Promise<unknown>;
    }> = [
      {
        label: "recipeLookup reload",
        hookMethod: "queryRecipes",
        invoke: (service) => service.recipeLookup({ itemKey: "铁板" }),
      },
      {
        label: "bomCalculate reload after inventory",
        hookMethod: "getInventory",
        invoke: (service) => service.bomCalculate({ targetItemId: "pack:iron_plate", quantity: 4 }),
      },
      {
        label: "bomCalculate reload with useVisibleInventory: false",
        hookMethod: "queryRecipes",
        invoke: (service) =>
          service.bomCalculate({
            targetItemId: "pack:iron_plate",
            quantity: 4,
            useVisibleInventory: false,
          }),
      },
    ];

    for (const tc of reloadCases) {
      const { base, source } = makeInFlightSource(tc.hookMethod, (b) => {
        b.bumpDataRevision();
      });
      const service = new AdvisorService(source);
      await assert.rejects(
        () => tc.invoke(service),
        (err: unknown) =>
          err instanceof AdvisorError &&
          err.code === "SESSION_EXPIRED" &&
          err.details?.currentDataRevision === base.getCurrentDataRevision(),
        `Expected SESSION_EXPIRED on in-flight reload during ${tc.label}`
      );
    }

    const lanCases: Array<{
      label: string;
      hookMethod: ReadMethod;
      invoke: (service: AdvisorService) => Promise<unknown>;
    }> = [
      {
        label: "packGetProfile -> lan-open",
        hookMethod: "getProfile",
        invoke: (service) => service.packGetProfile(),
      },
      {
        label: "worldGetPlayerContext -> lan-open",
        hookMethod: "getPlayerContext",
        invoke: (service) => service.worldGetPlayerContext(),
      },
      {
        label: "bomCalculate -> lan-open after inventory",
        hookMethod: "getInventory",
        invoke: (service) => service.bomCalculate({ targetItemId: "pack:iron_plate", quantity: 4 }),
      },
    ];

    for (const tc of lanCases) {
      const { source } = makeInFlightSource(tc.hookMethod, (base) => {
        base.switchScenario("lan-open");
      });
      const service = new AdvisorService(source);
      await assert.rejects(
        () => tc.invoke(service),
        (err: unknown) => err instanceof AdvisorError && err.code === "NOT_SINGLEPLAYER",
        `Expected NOT_SINGLEPLAYER on in-flight LAN switch during ${tc.label}`
      );
    }
  });

  it("supports unfiltered and filtered questPlanPath while preserving Java long string IDs", async () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source);

    // Unfiltered (both objectless and legacy string sessionId).
    const unfiltered = await service.questPlanPath();
    assert.equal(unfiltered.worldId, source.getCurrentWorldId());
    assert.equal(unfiltered.data.totalNodeCount, 5);
    assert.equal(unfiltered.data.nodes.length, 5);
    assert.deepEqual(unfiltered.data.appliedFilters, {});
    assert.deepEqual(
      unfiltered.data.nodes.map((n) => n.id),
      [
        "7382910485719283745",
        "7382910485719283746",
        "7382910485719283747",
        "7382910485719283748",
        "7382910485719283749",
      ]
    );
    for (const node of unfiltered.data.nodes) {
      assert.equal(typeof node.id, "string");
    }

    const legacy = await service.questPlanPath(source.getCurrentSessionId());
    assert.equal(legacy.data.nodes.length, 5);

    // frontierOnly: unlocked && !completed
    const frontier = await service.questPlanPath({ frontierOnly: true });
    assert.equal(frontier.data.totalNodeCount, 5);
    assert.deepEqual(frontier.data.appliedFilters, { frontierOnly: true });
    assert.deepEqual(
      frontier.data.nodes.map((n) => n.id),
      ["7382910485719283746", "7382910485719283749"]
    );

    // chapter filter (trimmed)
    const chapterRes = await service.questPlanPath({ chapter: " 工业起步 " });
    assert.equal(chapterRes.data.totalNodeCount, 5);
    assert.deepEqual(chapterRes.data.appliedFilters, { chapter: "工业起步" });
    assert.deepEqual(
      chapterRes.data.nodes.map((n) => n.id),
      ["7382910485719283745", "7382910485719283746", "7382910485719283747"]
    );

    // targetQuestId transitive dependency closure (excludes unrelated branch 7382910485719283749)
    const targetRes = await service.questPlanPath({ targetQuestId: " 7382910485719283748 " });
    assert.equal(targetRes.data.totalNodeCount, 5);
    assert.deepEqual(targetRes.data.appliedFilters, { targetQuestId: "7382910485719283748" });
    assert.deepEqual(
      targetRes.data.nodes.map((n) => n.id),
      [
        "7382910485719283745",
        "7382910485719283746",
        "7382910485719283747",
        "7382910485719283748",
      ]
    );

    // Combined filters: targetQuestId + frontierOnly
    const combinedFrontier = await service.questPlanPath({
      targetQuestId: "7382910485719283748",
      frontierOnly: true,
    });
    assert.deepEqual(
      combinedFrontier.data.nodes.map((n) => n.id),
      ["7382910485719283746"]
    );

    // Combined filters: targetQuestId + chapter
    const combinedChapter = await service.questPlanPath({
      targetQuestId: "7382910485719283748",
      chapter: "自动化进阶",
    });
    assert.deepEqual(
      combinedChapter.data.nodes.map((n) => n.id),
      ["7382910485719283748"]
    );

    // Unknown targetQuestId -> NOT_FOUND
    await assert.rejects(
      () => service.questPlanPath({ targetQuestId: "9999999999999999999" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_FOUND"
    );

    // Invalid filter arguments -> INVALID_ARGUMENT
    await assert.rejects(
      () => service.questPlanPath({ targetQuestId: "   " }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      () => service.questPlanPath({ chapter: "" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      () => service.questPlanPath({ frontierOnly: "true" as unknown as boolean }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
  });

  it("rejects stale dataRevision on reload and falls back with recipe_not_found when stored preferred recipe is removed", async () => {
    const base = new MockDataSource("default");
    let removePressRecipe = false;
    const reloadableSource: GameDataSource = {
      kind: base.kind,
      getProfile: (sessionId) => base.getProfile(sessionId),
      getPlayerContext: (sessionId) => base.getPlayerContext(sessionId),
      async queryRecipes(input) {
        const res = await base.queryRecipes(input);
        if (!removePressRecipe) {
          return res;
        }
        return {
          ...res,
          data: {
            ...res.data,
            items: res.data.items.filter((r) => r.recipeId !== "pack:iron_gear_press"),
          },
        };
      },
      getInventory: (scope, sessionId) => base.getInventory(scope, sessionId),
      getQuestProgress: (sessionId) => base.getQuestProgress(sessionId),
    };

    const store = new RecipePreferenceStore();
    const initialProfile = await reloadableSource.getProfile();
    store.set(initialProfile.data.world, {
      itemKey: "pack:iron_gear",
      recipeId: "pack:iron_gear_press",
      boundDataRevision: initialProfile.dataRevision,
    });

    const service = new AdvisorService(reloadableSource, store);

    const beforeReload = await service.bomCalculate({
      targetItemId: "pack:iron_gear",
      quantity: 2,
      dataRevision: initialProfile.dataRevision,
    });
    const beforeSel = beforeReload.data.bom.recipeSelections.find((s) => s.itemKey === "pack:iron_gear");
    assert.equal(beforeSel?.adoptedRecipeId, "pack:iron_gear_press");
    assert.equal(beforeSel?.usedPreferred, true);

    // Simulate /reload: bump dataRevision while removing pack:iron_gear_press.
    removePressRecipe = true;
    const nextRevision = base.bumpDataRevision();

    await assert.rejects(
      () =>
        service.bomCalculate({
          targetItemId: "pack:iron_gear",
          quantity: 2,
          dataRevision: initialProfile.dataRevision,
        }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "SESSION_EXPIRED" &&
        err.details?.currentDataRevision === nextRevision
    );

    // After refreshing profile/dataRevision, stale store preference reports recipe_not_found and safely falls back.
    const refreshedProfile = await service.packGetProfile();
    assert.equal(refreshedProfile.dataRevision, nextRevision);

    const afterReload = await service.bomCalculate({
      targetItemId: "pack:iron_gear",
      quantity: 2,
      dataRevision: refreshedProfile.dataRevision,
    });
    const afterSel = afterReload.data.bom.recipeSelections.find((s) => s.itemKey === "pack:iron_gear");
    assert.equal(afterSel?.preferredRecipeId, "pack:iron_gear_press");
    assert.equal(afterSel?.usedPreferred, false);
    assert.equal(afterSel?.fallbackReason, "recipe_not_found");
    assert.equal(afterSel?.adoptedRecipeId, "pack:iron_gear_basic");
    assert.equal(afterReload.data.bom.steps[0]?.recipeId, "pack:iron_gear_basic");
    assert.equal(afterReload.data.bom.steps[0]?.batches, 2);
  });
});
