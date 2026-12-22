import { createHash } from "node:crypto";
import type { WorldIdentity, WorldPathKey } from "./contracts.js";
import { AdvisorError } from "./errors.js";

export type RecipePreferenceMode = "prefer" | "require";

export interface RecipePreferenceEntry {
  itemKey: string;
  recipeId: string;
  mode: RecipePreferenceMode;
  boundDataRevision?: number;
  updatedAt: string;
}

export interface WorldRecipePreferences {
  worldId: string;
  instancePath: string;
  savePath: string;
  displayName: string;
  entries: Record<string, RecipePreferenceEntry>;
  updatedAt: string;
}

export interface RecipePreferenceSetInput {
  itemKey: string;
  recipeId: string;
  mode?: RecipePreferenceMode;
  boundDataRevision?: number;
}

export function normalizeWorkspacePath(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Computes a stable workspace/world ID from full instance + save paths so two
 * worlds sharing the same display name never share state.
 */
export function computeWorkspaceId(world: WorldPathKey): string {
  const base = `${normalizeWorkspacePath(world.instancePath)}::${normalizeWorkspacePath(world.savePath)}`;
  const fingerprint = world.saveFingerprint?.trim();
  const normalized = fingerprint ? `${base}::${fingerprint}` : base;
  return `ws_${createHash("sha256").update(normalized).digest("hex").slice(0, 12)}`;
}

export class RecipePreferenceStore {
  private readonly records = new Map<string, WorldRecipePreferences>();

  list(world: WorldIdentity): WorldRecipePreferences {
    const worldId = computeWorkspaceId(world);
    const existing = this.records.get(worldId);
    if (existing) {
      return structuredClone(existing);
    }

    return {
      worldId,
      instancePath: world.instancePath,
      savePath: world.savePath,
      displayName: world.displayName,
      entries: {},
      updatedAt: new Date().toISOString(),
    };
  }

  set(world: WorldIdentity, input: RecipePreferenceSetInput): WorldRecipePreferences {
    const itemKey = input.itemKey.trim();
    const recipeId = input.recipeId.trim();
    if (!itemKey) {
      throw new AdvisorError("INVALID_ARGUMENT", "itemKey must be a non-empty string.");
    }
    if (!recipeId) {
      throw new AdvisorError("INVALID_ARGUMENT", "recipeId must be a non-empty string.");
    }
    if (input.mode !== undefined && input.mode !== "prefer" && input.mode !== "require") {
      throw new AdvisorError("INVALID_ARGUMENT", `Invalid preference mode "${String(input.mode)}".`);
    }
    if (
      input.boundDataRevision !== undefined &&
      (!Number.isInteger(input.boundDataRevision) || input.boundDataRevision < 0)
    ) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        "boundDataRevision must be a non-negative integer."
      );
    }

    const worldId = computeWorkspaceId(world);
    const now = new Date().toISOString();
    const existing = this.records.get(worldId);
    const record: WorldRecipePreferences = existing
      ? structuredClone(existing)
      : {
          worldId,
          instancePath: world.instancePath,
          savePath: world.savePath,
          displayName: world.displayName,
          entries: {},
          updatedAt: now,
        };

    record.instancePath = world.instancePath;
    record.savePath = world.savePath;
    record.displayName = world.displayName;
    record.updatedAt = now;
    record.entries[itemKey] = {
      itemKey,
      recipeId,
      mode: input.mode ?? "prefer",
      ...(input.boundDataRevision !== undefined
        ? { boundDataRevision: input.boundDataRevision }
        : {}),
      updatedAt: now,
    };

    this.records.set(worldId, record);
    return structuredClone(record);
  }

  remove(world: WorldIdentity, itemKey: string): WorldRecipePreferences {
    const normalizedKey = itemKey.trim();
    if (!normalizedKey) {
      throw new AdvisorError("INVALID_ARGUMENT", "itemKey must be a non-empty string.");
    }

    const worldId = computeWorkspaceId(world);
    const existing = this.records.get(worldId);
    if (!existing) {
      return this.list(world);
    }

    const record = structuredClone(existing);
    if (Object.hasOwn(record.entries, normalizedKey)) {
      delete record.entries[normalizedKey];
      record.updatedAt = new Date().toISOString();
      this.records.set(worldId, record);
    }
    return structuredClone(record);
  }

  toPreferredRecipes(world: WorldIdentity): Record<string, string> {
    const worldId = computeWorkspaceId(world);
    const record = this.records.get(worldId);
    if (!record) {
      return {};
    }

    const result: Record<string, string> = {};
    for (const [itemKey, entry] of Object.entries(record.entries)) {
      result[itemKey] = entry.recipeId;
    }
    return result;
  }
}
