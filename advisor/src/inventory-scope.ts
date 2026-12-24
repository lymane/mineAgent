import {
  KNOWN_INVENTORY_SCOPES,
  type InventoryQueryOptions,
  type ItemStack,
  type KnownInventoryScope,
  type OmittedScopeReason,
} from "./contracts.js";
import { AdvisorError } from "./errors.js";

const KNOWN_INVENTORY_SCOPE_SET = new Set<string>(KNOWN_INVENTORY_SCOPES);

const DEFAULT_OMITTED_SCOPE_REASONS: Record<string, string> = {
  containers: "External storage containers are outside player_inventory scope.",
  ae2_network: "AE2/RS storage networks are not directly readable by container scan.",
  rs_network: "Refined Storage networks are not directly readable by container scan.",
  backpacks: "Carried or nested backpacks are excluded from container scan.",
  unloaded_chunks: "Some intersecting chunks were unloaded and not force-loaded.",
  unverified_sources: "Some cross-boundary or partner-unloaded sources could not be verified.",
  skipped_containers: "Some candidate containers were skipped (e.g. locked or ungenerated loot).",
  machine_slots: "Machine processing slots are excluded from storage inventory by default.",
  proxy_controllers: "Suspected storage proxy controllers are excluded to prevent double-counting.",
  worn_equipment: "Worn armor and offhand equipment are excluded from inventory stock.",
  player_inventory: "Player inventory was not included or could not be read.",
};

/**
 * Validates and normalizes an optional inventory scope parameter shared by
 * storage_get_inventory and bom_calculate.
 */
export function normalizeInventoryScope(
  raw: unknown,
  fieldName = "scope"
): KnownInventoryScope | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new AdvisorError("INVALID_ARGUMENT", `${fieldName} must be a string.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `${fieldName} must be a non-empty string.`);
  }
  if (!KNOWN_INVENTORY_SCOPE_SET.has(trimmed)) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `Unknown ${fieldName} "${raw}". Expected one of: ${KNOWN_INVENTORY_SCOPES.join(", ")}.`,
      {
        field: fieldName,
        provided: raw,
        allowed: [...KNOWN_INVENTORY_SCOPES],
      }
    );
  }
  return trimmed as KnownInventoryScope;
}

/**
 * Validates an optional regionIds list: must be an array of non-empty strings.
 * Deduplicates trimmed IDs preserving order.
 */
export function validateRegionIdsShape(raw: unknown, fieldName = "regionIds"): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `${fieldName} must be an array of non-empty region ID strings.`
    );
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `${fieldName}[${i}] must be a non-empty string.`
      );
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

export interface ScopedOptionValidationInput {
  scope?: unknown;
  scopeFieldName?: string;
  regionIds?: unknown;
  includePlayer?: unknown;
}

export interface ValidatedScopedOptions {
  scope: KnownInventoryScope | undefined;
  regionIds: string[] | undefined;
  includePlayer: boolean | undefined;
}

/**
 * Shared parameter shape & compatibility validation used by BOTH
 * storage_get_inventory and bom_calculate before capability checks.
 */
export function validateScopedInventoryOptions(
  input: ScopedOptionValidationInput
): ValidatedScopedOptions {
  const scope = normalizeInventoryScope(input.scope, input.scopeFieldName ?? "scope");
  const regionIds = validateRegionIdsShape(input.regionIds, "regionIds");

  let includePlayer: boolean | undefined;
  if (input.includePlayer !== undefined) {
    if (typeof input.includePlayer !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "includePlayer must be a boolean.");
    }
    includePlayer = input.includePlayer;
  }

  if (scope !== "regions" && regionIds !== undefined) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      'regionIds is only valid when scope / inventoryScope is "regions".',
      { scope: scope ?? "default", regionIds }
    );
  }

  if ((scope === undefined || scope === "player_inventory") && includePlayer === false) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      'includePlayer cannot be false when scope / inventoryScope is "player_inventory".'
    );
  }

  return { scope, regionIds, includePlayer };
}

export function normalizeQueryOptionsForScope(
  rawOptions: InventoryQueryOptions
): InventoryQueryOptions {
  const options: InventoryQueryOptions = {};
  if (rawOptions.itemId !== undefined) {
    if (typeof rawOptions.itemId !== "string" || rawOptions.itemId.trim().length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", "itemId must be a non-empty string.");
    }
    options.itemId = rawOptions.itemId.trim();
  }
  if (rawOptions.componentsKey !== undefined) {
    if (typeof rawOptions.componentsKey !== "string" || rawOptions.componentsKey.trim().length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", "componentsKey must be a non-empty string.");
    }
    options.componentsKey = rawOptions.componentsKey.trim();
  }
  if (rawOptions.radiusXZ !== undefined) {
    if (
      typeof rawOptions.radiusXZ !== "number" ||
      !Number.isInteger(rawOptions.radiusXZ) ||
      rawOptions.radiusXZ < 1 ||
      rawOptions.radiusXZ > 32
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "radiusXZ must be an integer between 1 and 32.");
    }
    options.radiusXZ = rawOptions.radiusXZ;
  }
  if (rawOptions.radiusY !== undefined) {
    if (
      typeof rawOptions.radiusY !== "number" ||
      !Number.isInteger(rawOptions.radiusY) ||
      rawOptions.radiusY < 1 ||
      rawOptions.radiusY > 16
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "radiusY must be an integer between 1 and 16.");
    }
    options.radiusY = rawOptions.radiusY;
  }
  if (rawOptions.cursor !== undefined) {
    if (typeof rawOptions.cursor !== "string" || rawOptions.cursor.trim().length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", "cursor must be a non-empty string.");
    }
    options.cursor = rawOptions.cursor.trim();
  }
  if (rawOptions.page !== undefined) {
    if (
      typeof rawOptions.page !== "number" ||
      !Number.isInteger(rawOptions.page) ||
      rawOptions.page < 0
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "page must be a non-negative integer.");
    }
    options.page = rawOptions.page;
  }
  if (rawOptions.limit !== undefined) {
    if (
      typeof rawOptions.limit !== "number" ||
      !Number.isInteger(rawOptions.limit) ||
      rawOptions.limit < 1 ||
      rawOptions.limit > 100
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", "limit must be an integer between 1 and 100.");
    }
    options.limit = rawOptions.limit;
  }
  if (rawOptions.includePlayer !== undefined) {
    if (typeof rawOptions.includePlayer !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "includePlayer must be a boolean.");
    }
    options.includePlayer = rawOptions.includePlayer;
  }
  if (rawOptions.regionIds !== undefined) {
    const validatedIds = validateRegionIdsShape(rawOptions.regionIds, "regionIds");
    if (validatedIds !== undefined) {
      options.regionIds = validatedIds;
    }
  }
  return options;
}

/**
 * Merges multiple ItemStack arrays into a new deduplicated ItemStack array
 * keyed by itemId + optional componentsKey without mutating inputs.
 */
export function mergeItemStacks(...lists: ReadonlyArray<ReadonlyArray<ItemStack> | undefined>): ItemStack[] {
  const agg = new Map<string, ItemStack>();
  for (const list of lists) {
    if (!list) continue;
    for (const stack of list) {
      if (stack.count <= 0) continue;
      const key = stack.componentsKey ? `${stack.itemId}#${stack.componentsKey}` : stack.itemId;
      const prev = agg.get(key);
      if (prev) {
        prev.count += stack.count;
      } else {
        agg.set(key, { ...stack });
      }
    }
  }
  return [...agg.values()];
}

export function buildOmittedScopeReasons(
  omittedScopes: ReadonlyArray<string>,
  explicitReasons?: ReadonlyArray<OmittedScopeReason>
): OmittedScopeReason[] {
  if (explicitReasons && explicitReasons.length > 0) {
    return explicitReasons.map((r) => ({ ...r }));
  }
  return omittedScopes.map((scope) => ({
    scope,
    reason:
      DEFAULT_OMITTED_SCOPE_REASONS[scope] ??
      `Scope "${scope}" is excluded from this inventory snapshot.`,
  }));
}
