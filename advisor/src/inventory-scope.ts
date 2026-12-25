import {
  KNOWN_INVENTORY_SCOPES,
  type DataEnvelope,
  type InventoryQueryOptions,
  type ItemStack,
  type KnownInventoryScope,
  type NearbyContainerSource,
  type NetworkDeduplicatedSource,
  type NetworkInventoryBridgeResult,
  type NetworkOverlapReport,
  type NetworkPotentialOverlap,
  type OmittedScopeReason,
  type StorageNetworkEntry,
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
  networkIds?: unknown;
  includeNetworks?: unknown;
}

export interface ValidatedScopedOptions {
  scope: KnownInventoryScope | undefined;
  regionIds: string[] | undefined;
  includePlayer: boolean | undefined;
  networkIds: string[] | undefined;
  includeNetworks: boolean | undefined;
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
  const networkIds = validateRegionIdsShape(input.networkIds, "networkIds");

  let includePlayer: boolean | undefined;
  if (input.includePlayer !== undefined) {
    if (typeof input.includePlayer !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "includePlayer must be a boolean.");
    }
    includePlayer = input.includePlayer;
  }

  let includeNetworks: boolean | undefined;
  if (input.includeNetworks !== undefined) {
    if (typeof input.includeNetworks !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "includeNetworks must be a boolean.");
    }
    includeNetworks = input.includeNetworks;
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

  return { scope, regionIds, includePlayer, networkIds, includeNetworks };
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
  if (rawOptions.networkIds !== undefined) {
    const validatedNets = validateRegionIdsShape(rawOptions.networkIds, "networkIds");
    if (validatedNets !== undefined) {
      options.networkIds = validatedNets;
    }
  }
  if (rawOptions.includeNetworks !== undefined) {
    if (typeof rawOptions.includeNetworks !== "boolean") {
      throw new AdvisorError("INVALID_ARGUMENT", "includeNetworks must be a boolean.");
    }
    options.includeNetworks = rawOptions.includeNetworks;
  }
  if (rawOptions.query !== undefined) {
    if (typeof rawOptions.query !== "string" || rawOptions.query.trim().length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", "query must be a non-empty string.");
    }
    options.query = rawOptions.query.trim();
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

export function networkInventoryIncompleteReasons(
  inventory: Pick<NetworkInventoryBridgeResult, "coverage" | "networks">
): string[] {
  const { coverage, networks } = inventory;
  const reasons: string[] = [];
  if (coverage.pageReadIncomplete) reasons.push(coverage.pageReadIncomplete);
  if (coverage.truncated) reasons.push(
    `Storage network inventory exceeded the snapshot cap of ${coverage.snapshotCap} entries.`
  );
  if (coverage.partialNetworkVisibility) reasons.push("Some storage network nodes are in unloaded chunks.");
  if (networks.length === 0) reasons.push("No storage network was found.");
  if (networks.some((n) => n.energy?.powered === false || n.pathing?.booting === true)) {
    reasons.push("One or more storage networks are unpowered or booting.");
  }
  return reasons;
}

export function isRecoverableReadError(error: unknown): error is AdvisorError {
  return error instanceof AdvisorError && (
    error.code === "TIMEOUT" || error.code === "BRIDGE_OFFLINE" || error.code === "CAPABILITY_UNAVAILABLE"
  );
}

export async function readAllNetworkInventoryPages(
  readPage: (page: number, limit: number) => Promise<DataEnvelope<NetworkInventoryBridgeResult>>
): Promise<DataEnvelope<NetworkInventoryBridgeResult>> {
  const first = await readPage(0, 200);
  const initial = first.data;
  const items = [...initial.items];
  const stackKey = (item: ItemStack) => JSON.stringify([item.itemId, item.componentsKey ?? ""]);
  const seen = new Set(items.map(stackKey));
  const networkKey = (data: NetworkInventoryBridgeResult) =>
    JSON.stringify(data.networks.map((network) => network.networkId).sort());
  const initialNetworks = networkKey(initial);
  const coverage = { ...initial.coverage };
  let pagination = initial.pagination;

  for (let page = 1; pagination.hasMorePages; page += 1) {
    if (page * initial.pagination.pageSize >= coverage.snapshotCap || initial.pagination.pageSize <= 0) {
      coverage.pageReadIncomplete = "Storage network inventory pagination exceeded the snapshot limit.";
      break;
    }

    let next: DataEnvelope<NetworkInventoryBridgeResult>;
    try {
      next = await readPage(page, initial.pagination.pageSize);
    } catch (error) {
      if (!isRecoverableReadError(error)) throw error;
      coverage.pageReadIncomplete = `Storage network inventory page ${page + 1} could not be read (${error.code}).`;
      break;
    }

    if (next.worldId !== first.worldId || next.sessionId !== first.sessionId || next.dataRevision !== first.dataRevision) {
      throw new AdvisorError("SESSION_EXPIRED", "World, session, or recipe revision changed while paging storage network inventory.");
    }

    const data = next.data;
    coverage.partialNetworkVisibility ||= data.coverage.partialNetworkVisibility;
    coverage.truncated ||= data.coverage.truncated;
    coverage.unloadedChunks = Math.max(coverage.unloadedChunks, data.coverage.unloadedChunks);
    const changed = data.pagination.page !== page || data.pagination.pageSize !== initial.pagination.pageSize ||
      data.pagination.totalItems !== initial.pagination.totalItems || networkKey(data) !== initialNetworks;
    if (changed) {
      coverage.pageReadIncomplete = "Storage network inventory or its pagination changed while reading pages.";
      break;
    }
    if (data.networks.some((n) => n.energy?.powered === false || n.pathing?.booting === true)) {
      coverage.pageReadIncomplete ??= "A storage network was unpowered or booting during pagination.";
    }

    for (const item of data.items) {
      const key = stackKey(item);
      if (seen.has(key)) {
        coverage.pageReadIncomplete ??= "Storage network item order changed while reading pages.";
      } else {
        seen.add(key);
        items.push(item);
      }
    }
    pagination = data.pagination;
  }

  if (!pagination.hasMorePages && items.length !== pagination.totalItems) {
    coverage.pageReadIncomplete ??= "Storage network inventory returned fewer item types than reported.";
  }

  return {
    ...first,
    data: {
      ...initial,
      items,
      coverage,
      // Bridge returns fluids and other stacks in full on each item page.
      pagination: { ...initial.pagination, hasMorePages: pagination.hasMorePages },
    },
  };
}

/**
 * Tiered Storage Bus vs. Physical Container overlap deduplication (M11.2):
 * 1. exact_target_match: physical container (including either half of a double chest)
 *    matches an online non-proxy storage bus targetPos -> exclude physical container
 *    from physical tally and record evidence.
 * 2. potential_controller_overlap: storage bus points to a proxy/drawer controller ->
 *    never silently merge; flag potential overlap and keep containers visible separately.
 */
export function deduplicateNetworkAndContainerSources(params: {
  dimension?: string;
  physicalSources: ReadonlyArray<NearbyContainerSource>;
  proxySources?: ReadonlyArray<NearbyContainerSource>;
  networks: ReadonlyArray<StorageNetworkEntry>;
}): {
  keptPhysicalSources: NearbyContainerSource[];
  deduplicatedPhysicalItems: ItemStack[];
  overlapReport: NetworkOverlapReport;
} {
  const deduplicatedSources: NetworkDeduplicatedSource[] = [];
  const potentialOverlaps: NetworkPotentialOverlap[] = [];
  const excludedSourceIds = new Set<string>();

  for (const net of params.networks) {
    for (const bus of net.storageBuses ?? []) {
      if (!bus.online || bus.targetLoaded === false || !bus.targetPos) continue;
      if (params.dimension && bus.targetPos.dimension !== params.dimension) continue;

      if (bus.targetIsProxyController) {
        const candidateIds = params.physicalSources.map((s) => s.sourceId);
        potentialOverlaps.push({
          busPos: bus.busPos,
          targetPos: bus.targetPos,
          targetBlockId: bus.targetBlockId ?? null,
          networkId: net.networkId,
          reason: "potential_controller_overlap",
          candidatePhysicalSourceIds: candidateIds,
          message:
            `Storage bus at (${bus.busPos.x}, ${bus.busPos.y}, ${bus.busPos.z}) targets proxy controller ` +
            `"${bus.targetBlockId ?? "unknown"}" at (${bus.targetPos.x}, ${bus.targetPos.y}, ${bus.targetPos.z}); ` +
            `cannot prove which nearby/region containers belong to it—totals are kept separate to avoid blind double-counting.`,
        });
        continue;
      }

      for (const src of params.physicalSources) {
        const matchesPos = src.positions.some(
          (p) =>
            p.x === bus.targetPos!.x &&
            p.y === bus.targetPos!.y &&
            p.z === bus.targetPos!.z
        );
        if (matchesPos && !excludedSourceIds.has(src.sourceId)) {
          excludedSourceIds.add(src.sourceId);
          deduplicatedSources.push({
            sourceId: src.sourceId,
            blockId: src.blockId,
            positions: [...src.positions],
            networkId: net.networkId,
            busPos: bus.busPos,
            targetPos: bus.targetPos,
            reason: "exact_target_match",
          });
        }
      }
    }
  }

  const keptPhysicalSources = params.physicalSources.filter((s) => !excludedSourceIds.has(s.sourceId));
  const deduplicatedPhysicalItems = mergeItemStacks(...keptPhysicalSources.map((s) => s.items));

  return {
    keptPhysicalSources,
    deduplicatedPhysicalItems,
    overlapReport: {
      deduplicatedSources,
      potentialOverlaps,
      hasPotentialControllerOverlap: potentialOverlaps.length > 0,
    },
  };
}
