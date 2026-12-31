package dev.mineagent.bridge.multiblock;

/** Unexpected/wrong block count to be removed before placing the expected block. */
public record RemovableBlock(String id, int count) {
    public RemovableBlock {
        if (id == null || id.isBlank()) {
            throw new IllegalArgumentException("removable block id must be non-blank");
        }
        id = id.trim();
        if (count <= 0) {
            throw new IllegalArgumentException("removable block count must be positive: " + count);
        }
    }
}
