package dev.mineagent.bridge.multiblock;

import java.util.Objects;

/** Describes a contiguous or single unreadable world range recorded during snapshot capture. */
public record UnreadableRange(
        BlockCoord fromWorld,
        BlockCoord toWorld,
        int blockCount,
        String reason
) {
    public UnreadableRange {
        Objects.requireNonNull(fromWorld, "fromWorld");
        Objects.requireNonNull(toWorld, "toWorld");
        if (blockCount <= 0) {
            throw new IllegalArgumentException("blockCount must be positive: " + blockCount);
        }
        if (reason == null || reason.isBlank()) {
            throw new IllegalArgumentException("reason must be non-blank");
        }
        reason = reason.trim();
    }
}
