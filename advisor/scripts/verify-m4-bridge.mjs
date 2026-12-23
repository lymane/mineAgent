#!/usr/bin/env node
/**
 * Live M4 verification helper for MineAgent Bridge vs legacy AIM.
 * Usage (after `npm run build` in advisor/):
 *   node scripts/verify-m4-bridge.mjs --mode bridge [--dump-dir ./m4-dump]
 *   node scripts/verify-m4-bridge.mjs --mode aim [--dump-dir ./m4-dump]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AdvisorService } from "../dist/src/advisor-service.js";
import { AimMcpDataSource } from "../dist/src/aim-mcp-data-source.js";
import { AdvisorError } from "../dist/src/errors.js";

function parseArgs(argv) {
  let mode = "bridge";
  let dumpDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) {
      mode = argv[i + 1].trim().toLowerCase();
      i += 1;
    } else if (arg === "--dump-dir" && argv[i + 1]) {
      dumpDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/verify-m4-bridge.mjs --mode bridge|aim [--dump-dir <dir>]");
      process.exit(0);
    }
  }
  if (mode !== "bridge" && mode !== "aim") {
    console.error(`Invalid --mode "${mode}". Expected "bridge" or "aim".`);
    process.exit(1);
  }
  return { mode, dumpDir };
}

// Export only the fields needed to reproduce M4 checks. Omit paths, IDs, names and free-form text.
function summarizeCheck(profile, player, inventory) {
  const { mcVersion, loader, loaderVersion, capabilities } = profile.data;
  const { gamePaused, lookingAt } = player.data;
  return {
    source: profile.source,
    dataRevision: profile.dataRevision,
    profile: { mcVersion, loader, loaderVersion, capabilities },
    player: { gamePaused, targetBlock: lookingAt?.blockId ?? null },
    inventory: {
      scope: inventory.data.scope,
      items: inventory.data.items.map(({ itemId, count }) => ({ itemId, count })),
    },
  };
}

async function expectErrorCode(label, fn, expectedCode) {
  try {
    await fn();
    throw new Error(`[FAIL] ${label}: expected error ${expectedCode}, but call succeeded.`);
  } catch (err) {
    if (err instanceof AdvisorError && err.code === expectedCode) {
      console.log(`[PASS] ${label} -> ${err.code}: ${err.message}`);
      return { ok: true, code: err.code, message: err.message };
    }
    throw new Error(
      `[FAIL] ${label}: expected ${expectedCode}, got ${err instanceof AdvisorError ? `${err.code}: ${err.message}` : String(err)}`
    );
  }
}

async function main() {
  const { mode, dumpDir } = parseArgs(process.argv.slice(2));
  const activeJsonPath =
    mode === "bridge"
      ? join(homedir(), ".mineagent", "active.json")
      : join(homedir(), ".mcagent", "active.json");

  console.log(`=== MineAgent M4 Live Verification (mode=${mode}) ===`);
  console.log(`Discovery file: ${activeJsonPath}`);
  if (!existsSync(activeJsonPath)) {
    throw new Error(`Discovery file not found: ${activeJsonPath}`);
  }

  const active = JSON.parse(readFileSync(activeJsonPath, "utf8"));

  if (!active.configPath || !existsSync(active.configPath)) {
    throw new Error(`Config file referenced by active.json not found: ${active.configPath ?? "<unset>"}`);
  }

  const cfg = JSON.parse(readFileSync(active.configPath, "utf8"));
  const host = cfg.host || "127.0.0.1";
  const port = cfg.port ?? (mode === "bridge" ? 38122 : 38121);
  console.log(`Config path: ${active.configPath}`);
  console.log(`Endpoint: http://${host}:${port}/mcp`);

  if (mode === "bridge") {
    const res = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Bridge /health returned HTTP ${res.status}`);
    const health = await res.json();
    if (health?.ok !== true || health.name !== "mineagent-bridge") {
      throw new Error("Expected MineAgent Bridge identity at /health.");
    }
    console.log("[PASS] GET /health: mineagent-bridge", health.version);
  }

  const source = new AimMcpDataSource({ bridgeMode: mode, activeJsonPath });
  const service = new AdvisorService(source, undefined, { enableClientUiTools: true });

  const profile = await service.packGetProfile();
  const expectedSource = mode === "bridge" ? "native_bridge" : "aim_mcp";
  if (profile.source !== expectedSource) {
    throw new Error(`Expected profile.source="${expectedSource}", got "${profile.source}"`);
  }
  console.log(
    `[PASS] pack_get_profile: worldId=${profile.worldId} sessionId=${profile.sessionId} dataRevision=${profile.dataRevision} source=${profile.source} mods=${profile.data.mods.length}`
  );
  console.log(`       capabilities=${JSON.stringify(profile.data.capabilities)}`);
  console.log(`       notes=${JSON.stringify(profile.data.coverage.notes ?? [])}`);

  const player = await service.worldGetPlayerContext(profile.sessionId);
  console.log(
    `[PASS] world_get_player_context: dim=${player.data.dimension} pos=(${player.data.position.x}, ${player.data.position.y}, ${player.data.position.z}) mainHand=${JSON.stringify(player.data.mainHand)} lookingAt=${JSON.stringify(player.data.lookingAt)} gamePaused=${player.data.gamePaused}`
  );

  const target = player.data.lookingAt;
  const hasTarget = Boolean(target?.blockId) && [target.x, target.y, target.z].every(Number.isInteger);
  if (hasTarget) {
    console.log("[CHECK] Compare block ID and XYZ with the in-game F3 target:", target);
  } else {
    console.log("[SKIP] No block target. Aim at a block and rerun the Bridge check.");
  }

  const invDefault = await service.storageGetInventory(undefined, profile.sessionId);
  if (invDefault.data.scope !== "player_inventory") {
    throw new Error(`Expected default scope "player_inventory", got "${invDefault.data.scope}"`);
  }
  console.log(`[PASS] storage_get_inventory() -> scope=${invDefault.data.scope} items=${invDefault.data.items.length}`);

  const invPlayer = await service.storageGetInventory("player_inventory", profile.sessionId);
  if (invPlayer.data.scope !== "player_inventory") {
    throw new Error(`Expected explicit scope "player_inventory", got "${invPlayer.data.scope}"`);
  }
  console.log(
    `[PASS] storage_get_inventory("player_inventory") -> scope=${invPlayer.data.scope} items=${invPlayer.data.items.length}`
  );

  const nearbyErr = await expectErrorCode(
    'storage_get_inventory("nearby")',
    () => service.storageGetInventory("nearby", profile.sessionId),
    "CAPABILITY_UNAVAILABLE"
  );
  const unknownErr = await expectErrorCode(
    'storage_get_inventory("unknown_scope")',
    () => service.storageGetInventory("unknown_scope", profile.sessionId),
    "INVALID_ARGUMENT"
  );
  const bomNearbyErr = await expectErrorCode(
    'bom_calculate(inventoryScope="nearby")',
    () =>
      service.bomCalculate({
        targetItemId: "minecraft:hopper",
        quantity: 1,
        sessionId: profile.sessionId,
        dataRevision: profile.dataRevision,
        useVisibleInventory: true,
        inventoryScope: "nearby",
      }),
    "CAPABILITY_UNAVAILABLE"
  );
  const bomUnknownErr = await expectErrorCode(
    'bom_calculate(inventoryScope="unknown_scope")',
    () =>
      service.bomCalculate({
        targetItemId: "minecraft:hopper",
        quantity: 1,
        sessionId: profile.sessionId,
        dataRevision: profile.dataRevision,
        useVisibleInventory: true,
        inventoryScope: "unknown_scope",
      }),
    "INVALID_ARGUMENT"
  );

  if (dumpDir) {
    mkdirSync(dumpDir, { recursive: true });
    const dump = {
      mode,
      capturedAt: new Date().toISOString(),
      ...summarizeCheck(profile, player, invPlayer),
      scopeErrors: {
        nearby: nearbyErr.code,
        unknown: unknownErr.code,
        bomNearby: bomNearbyErr.code,
        bomUnknown: bomUnknownErr.code,
      },
    };
    const outFile = join(dumpDir, `m4-live-${mode}.json`);
    writeFileSync(outFile, JSON.stringify(dump, null, 2), "utf8");
    console.log(`Wrote redacted dump to ${outFile}`);
  }

  if (mode === "bridge" && !hasTarget) {
    console.log("=== M4 Bridge check incomplete: missing crosshair target ===");
    process.exitCode = 2;
  } else {
    console.log("=== Automated checks passed. Verify any [CHECK] lines in game. ===");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
