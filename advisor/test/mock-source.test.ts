import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AdvisorError } from "../src/errors.js";
import { MockDataSource } from "../src/mock-data-source.js";
import { computeWorkspaceId } from "../src/workspace.js";

describe("MockDataSource", () => {
  it("supports localized Chinese recipe lookup bound to dataRevision", async () => {
    const source = new MockDataSource("default");
    const res = await source.queryRecipes({
      sessionId: source.getCurrentSessionId(),
      dataRevision: 3,
      itemKey: "铁板",
    });

    assert.equal(res.worldId, source.getCurrentWorldId());
    assert.equal(res.data.items.length, 1);
    assert.equal(res.data.items[0]?.recipeId, "pack:iron_plate_batch");
    assert.equal(res.data.items[0]?.sourceNotes, "Overridden by kubejs/server_scripts/plates.js");
  });

  it("includes top-level worldId on every GameDataSource envelope", async () => {
    const source = new MockDataSource("default");
    const sessionId = source.getCurrentSessionId();
    const expectedWorldId = source.getCurrentWorldId();
    assert.match(expectedWorldId, /^ws_[0-9a-f]{12}$/);

    const profile = await source.getProfile(sessionId);
    assert.equal(profile.worldId, computeWorkspaceId(profile.data.world));

    const envelopes = [
      profile,
      await source.getPlayerContext(sessionId),
      await source.queryRecipes({ sessionId, dataRevision: source.getCurrentDataRevision() }),
      await source.getInventory(undefined, sessionId),
      await source.getQuestProgress(sessionId),
    ];

    for (const env of envelopes) {
      assert.equal(env.worldId, expectedWorldId);
      assert.equal(env.sessionId, sessionId);
      assert.equal(env.dataRevision, source.getCurrentDataRevision());
      assert.equal(env.source, "mock");
      assert.ok(env.sampledAt.length > 0);
    }
  });

  it("assigns unique sessionIds across separate MockDataSource instances while keeping worldId stable", async () => {
    const first = new MockDataSource("default");
    const second = new MockDataSource("default");

    const firstProfile = await first.getProfile();
    const secondProfile = await second.getProfile();

    assert.equal(secondProfile.worldId, firstProfile.worldId);
    assert.notEqual(secondProfile.sessionId, firstProfile.sessionId);

    await assert.rejects(
      () => second.getProfile(firstProfile.sessionId),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "SESSION_EXPIRED" &&
        err.details?.activeWorldId === secondProfile.worldId &&
        err.details?.activeSessionId === secondProfile.sessionId
    );
  });

  it("keeps worldId stable and rotates sessionId on same-world restart", async () => {
    const source = new MockDataSource("default");
    const before = await source.getProfile();
    const newSessionId = source.restartWorld();
    const after = await source.getProfile();

    assert.equal(after.worldId, before.worldId);
    assert.equal(after.worldId, source.getCurrentWorldId());
    assert.notEqual(after.sessionId, before.sessionId);
    assert.equal(after.sessionId, newSessionId);

    await assert.rejects(
      () => source.getProfile(before.sessionId),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "SESSION_EXPIRED" &&
        err.details?.activeWorldId === after.worldId &&
        err.details?.activeSessionId === newSessionId
    );
  });

  it("rejects empty-string sessionId with SESSION_EXPIRED", async () => {
    const source = new MockDataSource("default");
    await assert.rejects(
      () => source.getProfile(""),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );
    await assert.rejects(
      () => source.queryRecipes({ sessionId: "" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );
  });

  it("produces distinct worldIds for same-name saves in different instancePath or savePath", async () => {
    const source = new MockDataSource("default");
    const defaultProfile = await source.getProfile();

    source.switchScenario("same-name-alt");
    const altInstanceProfile = await source.getProfile();

    source.switchScenario("same-name-alt-save");
    const altSaveProfile = await source.getProfile();

    assert.equal(defaultProfile.data.world.displayName, "My Tech World");
    assert.equal(altInstanceProfile.data.world.displayName, "My Tech World");
    assert.equal(altSaveProfile.data.world.displayName, "My Tech World");

    const distinctWorldIds = new Set([
      defaultProfile.worldId,
      altInstanceProfile.worldId,
      altSaveProfile.worldId,
    ]);
    assert.equal(distinctWorldIds.size, 3);
  });

  it("invalidates previous sessionId when switching worlds", async () => {
    const source = new MockDataSource("default");
    const oldSession = source.getCurrentSessionId();
    const newSession = source.switchScenario("same-name-alt");

    assert.notEqual(oldSession, newSession);
    await assert.rejects(
      () => source.getPlayerContext(oldSession),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );
    await assert.rejects(
      () => source.getInventory(undefined, oldSession),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );
    await assert.rejects(
      () => source.getQuestProgress(oldSession),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );
  });

  it("rejects stale recipe dataRevision after reload", async () => {
    const source = new MockDataSource("default");
    const sessionId = source.getCurrentSessionId();
    const nextRevision = source.bumpDataRevision();

    await assert.rejects(
      () => source.queryRecipes({ sessionId, dataRevision: 3 }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "SESSION_EXPIRED" &&
        err.details?.currentDataRevision === nextRevision
    );
  });

  it("returns CAPABILITY_UNAVAILABLE when quest mod is missing", async () => {
    const source = new MockDataSource("no-quests");
    await assert.rejects(
      () => source.getQuestProgress(),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
  });

  it("returns NOT_SINGLEPLAYER when world is open to LAN", async () => {
    const source = new MockDataSource("lan-open");
    await assert.rejects(
      () => source.getProfile(),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_SINGLEPLAYER"
    );
  });
});
