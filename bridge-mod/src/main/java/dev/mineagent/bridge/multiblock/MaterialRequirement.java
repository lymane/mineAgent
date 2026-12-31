package dev.mineagent.bridge.multiblock;

/** Required replacement/placement block count aggregated across repairable issues. */
public record MaterialRequirement(String id, int count) {
    public MaterialRequirement {
        if (id == null || id.isBlank()) {
            throw new IllegalArgumentException("material id must be non-blank");
        }
        id = id.trim();
        if (count <= 0) {
            throw new IllegalArgumentException("material count must be positive: " + count);
        }
    }
}
