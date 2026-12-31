package dev.mineagent.bridge.multiblock;

import java.util.Collections;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;

/** Immutable per-cell sample distinguishing solid/non-air blocks, air, and unreadable positions. */
public record CellSample(
        BlockCoord localPos,
        BlockCoord worldPos,
        ReadState readState,
        String blockId,
        String displayName,
        Map<String, String> stateProperties,
        String unreadableReason
) {
    public static final String DEFAULT_AIR_ID = "minecraft:air";
    public static final String DEFAULT_UNREADABLE_REASON = "chunk_unloaded";

    public enum ReadState {
        BLOCK,
        AIR,
        UNREADABLE
    }

    public CellSample {
        Objects.requireNonNull(localPos, "localPos");
        Objects.requireNonNull(worldPos, "worldPos");
        Objects.requireNonNull(readState, "readState");

        if (readState == ReadState.UNREADABLE) {
            blockId = null;
            displayName = null;
            stateProperties = Map.of();
            unreadableReason = (unreadableReason == null || unreadableReason.isBlank())
                    ? DEFAULT_UNREADABLE_REASON
                    : unreadableReason.trim();
        } else {
            Map<String, String> copy = new TreeMap<>();
            if (stateProperties != null) {
                for (Map.Entry<String, String> entry : stateProperties.entrySet()) {
                    String k = entry.getKey();
                    String v = entry.getValue();
                    if (k == null || k.isBlank()) {
                        throw new IllegalArgumentException("stateProperties key must be non-blank");
                    }
                    if (v == null || v.isBlank()) {
                        throw new IllegalArgumentException("stateProperties value must be non-blank for key '" + k + "'");
                    }
                    copy.put(k, v);
                }
            }
            stateProperties = Collections.unmodifiableMap(copy);
            unreadableReason = null;

            if (readState == ReadState.AIR) {
                blockId = (blockId == null || blockId.isBlank()) ? DEFAULT_AIR_ID : blockId.trim();
            } else {
                if (blockId == null || blockId.isBlank()) {
                    throw new IllegalArgumentException("blockId must be non-blank for BLOCK sample at " + worldPos);
                }
                blockId = blockId.trim();
            }
            displayName = (displayName == null || displayName.isBlank()) ? null : displayName.trim();
        }
    }

    public static CellSample ofBlock(
            BlockCoord localPos,
            BlockCoord worldPos,
            String blockId,
            String displayName,
            Map<String, String> stateProperties
    ) {
        return new CellSample(localPos, worldPos, ReadState.BLOCK, blockId, displayName, stateProperties, null);
    }

    public static CellSample ofAir(BlockCoord localPos, BlockCoord worldPos, String blockId) {
        return new CellSample(localPos, worldPos, ReadState.AIR, blockId, null, Map.of(), null);
    }

    public static CellSample unreadable(BlockCoord localPos, BlockCoord worldPos, String reason) {
        return new CellSample(localPos, worldPos, ReadState.UNREADABLE, null, null, Map.of(), reason);
    }

    public boolean isReadable() {
        return readState != ReadState.UNREADABLE;
    }

    public boolean isAir() {
        return readState == ReadState.AIR;
    }

    public boolean isUnreadable() {
        return readState == ReadState.UNREADABLE;
    }

    public int layer() {
        return localPos.layer();
    }
}
