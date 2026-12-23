import { KNOWN_INVENTORY_SCOPES, type KnownInventoryScope } from "./contracts.js";
import { AdvisorError } from "./errors.js";

const KNOWN_INVENTORY_SCOPE_SET = new Set<string>(KNOWN_INVENTORY_SCOPES);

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
