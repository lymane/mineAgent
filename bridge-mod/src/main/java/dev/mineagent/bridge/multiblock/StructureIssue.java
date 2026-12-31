package dev.mineagent.bridge.multiblock;

import java.util.List;
import java.util.Objects;

/** Immutable single validation issue recorded for a multiblock diagnosis. */
public record StructureIssue(
        String id,
        IssueType type,
        BlockCoord localPos,
        BlockCoord worldPos,
        int layer,
        String actual,
        List<String> expected,
        String message
) {
    public StructureIssue {
        if (id == null || id.isBlank()) {
            throw new IllegalArgumentException("issue id must be non-blank");
        }
        id = id.trim();
        Objects.requireNonNull(type, "type");
        Objects.requireNonNull(localPos, "localPos");
        Objects.requireNonNull(worldPos, "worldPos");
        if (layer <= 0) {
            throw new IllegalArgumentException("layer must be positive: " + layer);
        }
        actual = (actual == null || actual.isBlank()) ? null : actual.trim();
        expected = expected == null ? List.of() : List.copyOf(expected);
        if (message == null || message.isBlank()) {
            throw new IllegalArgumentException("issue message must be non-blank");
        }
        message = message.trim();
    }

    /** Returns true if this issue has deterministic repair steps suitable for preview animation. */
    public boolean isRepairable() {
        return type == IssueType.MISSING_BLOCK || type == IssueType.WRONG_BLOCK;
    }
}
