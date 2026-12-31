import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AdvisorService, type BomToolInput } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import {
  LOCAL_ARCHIVE_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
  type GameDataSource,
} from "../src/contracts.js";
import { AdvisorError } from "../src/errors.js";
import { MockDataSource } from "../src/mock-data-source.js";
import { RecipePreferenceStore } from "../src/workspace.js";

const advisorTestTempDirs: string[] = [];
function makeTempWorkspaceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mineagent-advisor-test-"));
  advisorTestTempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of advisorTestTempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("AdvisorService", () => {
  it("enforces the 6-tool read-only allow-list and removes old ledger methods", () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source);

    assert.equal(READ_ONLY_TOOL_NAMES.length, 13);
    assert.equal(LOCAL_ARCHIVE_TOOL_NAMES.length, 2);
    for (const tool of [...READ_ONLY_TOOL_NAMES, ...LOCAL_ARCHIVE_TOOL_NAMES]) {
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

  it("M8: regionInspect enforces validation, separates 1F/2F floors, deduplicates overlapping regions, and classifies adjacency & boundary flags", async () => {
    const workspaceDir = makeTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });

    // Create 1F (Y=56..65), overlap-1F, 2F (Y=66..75), nether region, and cross-boundary/unloaded regions
    await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "warehouse-1f",
      name: "仓储区",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "polygon",
      vertices: [
        { x: 96, z: -24 },
        { x: 112, z: -24 },
        { x: 112, z: -8 },
        { x: 96, z: -8 },
      ],
      minY: 56,
      maxY: 65,
    });
    await service.regionEdit({
      expectedRevision: 1,
      target: "region",
      action: "create",
      id: "overlap-1f",
      name: "重叠测试区",
      type: "workspace",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 100, y: 58, z: -20 },
      cornerB: { x: 106, y: 65, z: -14 },
    });
    await service.regionEdit({
      expectedRevision: 2,
      target: "region",
      action: "create",
      id: "machine-2f",
      name: "机房",
      type: "production",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 66, z: -24 },
      cornerB: { x: 112, y: 75, z: -8 },
    });
    await service.regionEdit({
      expectedRevision: 3,
      target: "region",
      action: "create",
      id: "nether-hub",
      name: "下界枢纽",
      type: "custom",
      dimension: "minecraft:the_nether",
      shape: "cuboid",
      cornerA: { x: 0, y: 60, z: 0 },
      cornerB: { x: 8, y: 70, z: 8 },
    });
    await service.regionEdit({
      expectedRevision: 4,
      target: "region",
      action: "create",
      id: "half-chest-only",
      name: "半箱边界区",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 60, z: -24 },
      cornerB: { x: 101, y: 65, z: -16 },
    });
    await service.regionEdit({
      expectedRevision: 5,
      target: "region",
      action: "create",
      id: "unloaded-partner-zone",
      name: "未加载半区",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 126, y: 60, z: -20 },
      cornerB: { x: 127, y: 66, z: -16 },
    });

    // 1. Validation rejections
    await assert.rejects(
      () => service.regionInspect({ regionIds: [] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["   "] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["warehouse-1f"], page: -1 }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["warehouse-1f"], limit: 101 }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["missing-id"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_FOUND"
    );
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["warehouse-1f", "nether-hub"] }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "INVALID_ARGUMENT" &&
        err.details?.reason === "cross_dimension_regions"
    );

    // 2. 1F scan includes double_chest, hopper, barrel, proxy_controller — never 2F chest/furnace
    const scan1f = await service.regionInspect({ regionIds: ["warehouse-1f"] });
    assert.equal(scan1f.data.regionsRevision, 6);
    assert.ok(scan1f.data.ordinaryBlocksNote.includes("world_inspect_block"));
    assert.ok(scan1f.data.samplingWindow.startedAt && scan1f.data.samplingWindow.completedAt);
    const ids1f = new Set(scan1f.data.devices.map((d) => d.sourceId));
    assert.equal(ids1f.has("double_chest:minecraft:overworld:101,64,-18|102,64,-18"), true);
    assert.equal(ids1f.has("barrel:minecraft:overworld:104,64,-18"), true);
    assert.equal(ids1f.has("chest:minecraft:overworld:102,67,-18"), false);
    assert.equal(ids1f.has("furnace:minecraft:overworld:104,67,-18"), false);

    // Adjacency classification: hopper (103,64,-18) -> barrel (104,64,-18) is verified_connected,
    // while hopper <-> double_chest (102,64,-18) is position_adjacent
    const hopper = scan1f.data.devices.find((d) => d.kind === "hopper");
    assert.ok(hopper);
    assert.equal(
      hopper.adjacentDevices.find((a) => a.blockId === "minecraft:barrel")?.relation,
      "verified_connected"
    );
    assert.equal(
      hopper.adjacentDevices.find((a) => a.blockId === "minecraft:chest")?.relation,
      "position_adjacent"
    );

    // 3. Overlapping regions (warehouse-1f + overlap-1f) deduplicate devices and merge regionIds
    const scanOverlap = await service.regionInspect({
      regionIds: ["warehouse-1f", "overlap-1f"],
    });
    assert.equal(scanOverlap.data.pagination.totalDevices, scan1f.data.pagination.totalDevices);
    const overlapChest = scanOverlap.data.devices.find(
      (d) => d.sourceId === "double_chest:minecraft:overworld:101,64,-18|102,64,-18"
    );
    assert.deepEqual(overlapChest?.regionIds, ["warehouse-1f", "overlap-1f"]);

    // 4. 2F scan with deviceFilter + pagination
    const scan2f = await service.regionInspect({
      regionIds: ["machine-2f"],
      deviceFilter: { category: "machine" },
    });
    assert.equal(scan2f.data.pagination.totalDevices, 2);
    assert.equal(scan2f.data.devices.every((d) => d.category === "machine"), true);

    // 5. Cross-boundary double chest (only left half in half-chest-only)
    const crossScan = await service.regionInspect({ regionIds: ["half-chest-only"] });
    const crossChest = crossScan.data.devices.find((d) => d.kind === "double_chest");
    assert.ok(crossChest);
    assert.equal(crossChest.crossesBoundary, true);
    assert.equal(crossChest.positions.length, 2);

    // 6. Unloaded partner double chest -> unverified=true, coverage.unverifiedSources=1
    const unverifiedScan = await service.regionInspect({ regionIds: ["unloaded-partner-zone"] });
    const unverifiedChest = unverifiedScan.data.devices.find((d) => d.kind === "double_chest");
    assert.ok(unverifiedChest);
    assert.equal(unverifiedChest.crossesBoundary, true);
    assert.equal(unverifiedChest.unverified, true);
    assert.equal(unverifiedChest.unverifiedReason, "partner_chunk_unloaded");
    assert.equal(unverifiedScan.data.coverage.unverifiedSources, 1);
    assert.equal(unverifiedScan.data.coverage.completeWithinScope, false);

    // 7. Cursor invalidation on huge multi-batch scan when region_edit / reloadData / restartWorld / openToLan occurs
    await service.regionEdit({
      expectedRevision: 6,
      target: "region",
      action: "create",
      id: "huge-region",
      name: "超大区域",
      type: "custom",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 0, y: 60, z: -32 },
      cornerB: { x: 160, y: 70, z: 160 },
    });
    const batch1 = await service.regionInspect({ regionIds: ["huge-region"] });
    assert.equal(batch1.data.hasMoreBatches, true);
    assert.ok(batch1.data.scanCursor);

    // Mutate region archive -> revision bumps -> cursor invalidated
    await service.regionEdit({
      expectedRevision: 7,
      target: "waypoint",
      action: "create",
      name: "TriggerInvalidation",
      dimension: "minecraft:overworld",
      position: { x: 10, y: 64, z: 10 },
    });
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["huge-region"], cursor: batch1.data.scanCursor! }),
      (err: unknown) =>
        err instanceof AdvisorError && (err.code === "SESSION_EXPIRED" || err.code === "CONFLICT")
    );

    const batchFresh = await service.regionInspect({ regionIds: ["huge-region"] });
    mock.reloadData();
    await assert.rejects(
      () =>
        service.regionInspect({
          regionIds: ["huge-region"],
          cursor: batchFresh.data.scanCursor!,
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );

    const batchFresh2 = await service.regionInspect({ regionIds: ["huge-region"] });
    mock.restartWorld();
    await assert.rejects(
      () =>
        service.regionInspect({
          regionIds: ["huge-region"],
          cursor: batchFresh2.data.scanCursor!,
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );

    mock.setOpenToLan(true);
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["huge-region"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_SINGLEPLAYER"
    );
  });

  it("M8: AimMcpDataSource.scanRegion drains batches, preserves explicit-cursor deviceSummary, maps Bridge errors, and degrades on legacy Bridge", async () => {
    const workspaceDir = makeTempWorkspaceDir();
    const statusJson = {
      dist: "client",
      running: true,
      version: "1.21.1",
      playerCount: 1,
      openToLan: false,
      dataRevision: 1,
      world: "minecraft:overworld",
      worldSessionId: "m8-bridge-sid",
      saveFolder: "SaveA",
      players: [{ name: "Player", uuid: "u1", dim: "minecraft:overworld", x: 100, y: 64, z: -18 }],
      bridge: { id: "mineagent", name: "mineagent-bridge", mod: "0.4.0", port: 38122, dist: "client" },
    };
    const knowledgeJson = {
      minecraft: "1.21.1",
      bridgeVersion: "0.4.0",
      mods: [{ id: "neoforge", version: "21.1.265" }],
    };

    const devices = Array.from({ length: 25 }, (_, i) => ({
      sourceId: `chest:minecraft:overworld:${100 + i},64,-18`,
      blockId: "minecraft:chest",
      blockName: "Chest",
      kind: "chest",
      category: "storage" as const,
      positions: [{ x: 100 + i, y: 64, z: -18 }],
      regionIds: i < 15 ? ["r1"] : ["r2"],
      distance: 1 + i,
      facing: "north",
      capabilities: ["items" as const],
      adjacentDevices: [],
    }));
    const fullSummary = [{ blockId: "minecraft:chest", blockName: "Chest", kind: "chest", category: "storage" as const, count: 25 }];

    // 1. Legacy v0.3 Bridge without mc_scan_region omits world.inspect_area & storage.regions and throws CAPABILITY_UNAVAILABLE
    const legacySource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m8-legacy",
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string; params?: { name?: string } };
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { serverInfo: { name: "mineagent-bridge" } } }), { status: 200, headers: { "mcp-session-id": "s1" } });
        }
        if (body.method === "notifications/initialized") return new Response("", { status: 202 });
        if (body.method === "tools/list") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }] } }), { status: 200 });
        }
        const name = body.params?.name;
        const text = name === "mc_status" ? JSON.stringify(statusJson) : JSON.stringify(knowledgeJson);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } }), { status: 200 });
      },
    });
    const legacySvc = new AdvisorService(legacySource, undefined, { workspaceDir });
    const legacyProfile = await legacySvc.packGetProfile();
    assert.equal(legacyProfile.data.capabilities.includes("world.inspect_area"), false);
    assert.equal(legacyProfile.data.capabilities.includes("storage.regions"), false);
    await legacySvc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "r1",
      name: "R1",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 130, y: 75, z: -8 },
    });
    await assert.rejects(
      () => legacySvc.regionInspect({ regionIds: ["r1"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );

    // 2. Full v0.4 Bridge: multi-batch draining, defensive inner paging, cross-batch dedup, explicit cursor parity, and error mapping
    const seenArgs: Array<Record<string, unknown>> = [];
    let forceCursorError: string | null = null;
    const bridgeSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m8-bridge",
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { serverInfo: { name: "mineagent-bridge" } } }), { status: 200, headers: { "mcp-session-id": "s2" } });
        }
        if (body.method === "notifications/initialized") return new Response("", { status: 202 });
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }, { name: "mc_scan_region" }] },
            }),
            { status: 200 }
          );
        }
        const name = body.params?.name;
        const args = body.params?.arguments ?? {};
        if (name === "mc_status") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(statusJson) }] } }), { status: 200 });
        }
        if (name === "mc_knowledge") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(knowledgeJson) }] } }), { status: 200 });
        }
        if (name === "mc_scan_region") {
          seenArgs.push(args);
          if (forceCursorError) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { isError: true, content: [{ type: "text", text: forceCursorError }] },
              }),
              { status: 200 }
            );
          }
          const reqCursor = args.cursor as string | undefined;
          const reqPage = Number(args.page ?? 0);
          const reqLimit = Number(args.limit ?? 20);
          if (reqCursor === "explicit_cursor_token") {
            const slice = devices.slice(reqPage * reqLimit, (reqPage + 1) * reqLimit);
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        regionsRevision: args.regionsRevision,
                        dimension: "minecraft:overworld",
                        coverage: {
                          requestedChunks: 4,
                          loadedChunks: 4,
                          unloadedChunks: 0,
                          unloadedDirections: [],
                          scannedCandidates: 25,
                          skippedCandidates: 0,
                          unverifiedSources: 0,
                          ordinaryBlocksNote: "Chunk block-entity scan covers block entities only.",
                          truncated: false,
                          completeWithinScope: true,
                          samplingWindow: { startedAt: "2026-12-24T01:00:00Z", completedAt: "2026-12-24T01:00:01Z" },
                        },
                        deviceSummary: fullSummary,
                        devices: slice,
                        pagination: { page: reqPage, pageSize: reqLimit, totalDevices: 25, hasMorePages: (reqPage + 1) * reqLimit < 25 },
                        scanCursor: null,
                        hasMoreBatches: false,
                      }),
                    },
                  ],
                },
              }),
              { status: 200 }
            );
          }
          // Omitted cursor: batch 1 (2 inner pages) + batch 2 (with overlapping device[14] to verify dedup & regionId merge)
          if (!reqCursor) {
            const cap = 10;
            const batch1Devices = devices.slice(0, 15);
            const slice = batch1Devices.slice(reqPage * cap, (reqPage + 1) * cap);
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        regionsRevision: args.regionsRevision,
                        dimension: "minecraft:overworld",
                        coverage: {
                          requestedChunks: 3,
                          loadedChunks: 3,
                          unloadedChunks: 0,
                          unloadedDirections: [],
                          scannedCandidates: 15,
                          skippedCandidates: 0,
                          unverifiedSources: 0,
                          ordinaryBlocksNote: "Chunk block-entity scan covers block entities only.",
                          truncated: true,
                          completeWithinScope: false,
                          samplingWindow: { startedAt: "2026-12-24T01:00:00Z", completedAt: "2026-12-24T01:00:01Z" },
                        },
                        deviceSummary: [{ blockId: "minecraft:chest", kind: "chest", category: "storage", count: 15 }],
                        devices: slice,
                        pagination: { page: reqPage, pageSize: cap, totalDevices: 15, hasMorePages: (reqPage + 1) * cap < 15 },
                        scanCursor: "b2",
                        hasMoreBatches: true,
                      }),
                    },
                  ],
                },
              }),
              { status: 200 }
            );
          }
          // Batch 2 includes device[14] with regionIds: ["r2"] as well as devices[15..24]
          const dupDev14 = { ...devices[14]!, regionIds: ["r2"] };
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      regionsRevision: args.regionsRevision,
                      dimension: "minecraft:overworld",
                      coverage: {
                        requestedChunks: 2,
                        loadedChunks: 2,
                        unloadedChunks: 0,
                        unloadedDirections: [],
                        scannedCandidates: 11,
                        skippedCandidates: 0,
                        unverifiedSources: 0,
                        ordinaryBlocksNote: "Chunk block-entity scan covers block entities only.",
                        truncated: false,
                        completeWithinScope: true,
                        samplingWindow: { startedAt: "2026-12-24T01:00:01Z", completedAt: "2026-12-24T01:00:02Z" },
                      },
                      deviceSummary: [{ blockId: "minecraft:chest", kind: "chest", category: "storage", count: 11 }],
                      devices: [dupDev14, ...devices.slice(15)],
                      pagination: { page: 0, pageSize: 256, totalDevices: 11, hasMorePages: false },
                      scanCursor: null,
                      hasMoreBatches: false,
                    }),
                  },
                ],
              },
            }),
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const bridgeSvc = new AdvisorService(bridgeSource, undefined, { workspaceDir });
    const bridgeProfile = await bridgeSvc.packGetProfile();
    assert.equal(bridgeProfile.data.capabilities.includes("world.inspect_area"), true);
    assert.equal(bridgeProfile.data.capabilities.includes("storage.regions"), true);

    await bridgeSvc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "r1",
      name: "R1",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 130, y: 75, z: -8 },
    });

    // Drained scan: requests limit=256, counts chunks once per batch (3+2=5, not 3+3+2=8), dedups device[14] & merges regionIds, returns page 1
    const drained = await bridgeSvc.regionInspect({ regionIds: ["r1"], page: 1, limit: 10 });
    assert.equal(seenArgs[0]?.limit, 256);
    assert.equal(drained.data.coverage.requestedChunks, 5);
    assert.equal(drained.data.deviceSummary[0]?.count, 25);
    assert.equal(drained.data.pagination.totalDevices, 25);
    assert.equal(drained.data.devices.length, 10);
    assert.deepEqual(drained.data.devices[4]?.regionIds, ["r1", "r2"]);

    // Explicit cursor (M6-R1a parity): preserves full-batch deviceSummary (25) even on final 5-item slice
    const explicit = await bridgeSvc.regionInspect({
      regionIds: ["r1"],
      cursor: "explicit_cursor_token",
      page: 2,
      limit: 10,
    });
    assert.equal(explicit.data.devices.length, 5);
    assert.equal(explicit.data.deviceSummary[0]?.count, 25);
    assert.equal(explicit.data.pagination.totalDevices, 25);
    assert.equal(explicit.data.pagination.hasMorePages, false);

    // Mapped errors from Bridge
    forceCursorError = "scan cursor invalidated by region edit";
    await assert.rejects(
      () => bridgeSvc.regionInspect({ regionIds: ["r1"], cursor: "stale" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );

    forceCursorError = "region revision mismatch";
    await assert.rejects(
      () => bridgeSvc.regionInspect({ regionIds: ["r1"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CONFLICT"
    );
  });
});
