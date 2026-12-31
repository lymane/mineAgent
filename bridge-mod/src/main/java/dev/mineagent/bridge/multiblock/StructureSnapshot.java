package dev.mineagent.bridge.multiblock;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

/**
 * Immutable snapshot of a sampled world bounding box in strict Y → Z → X order.
 * Holds only pure value data; never retains live Level or BlockEntity references.
 */
public record StructureSnapshot(
        String snapshotId,
        String worldId,
        String sessionId,
        String dimension,
        int dataRevision,
        long sampledAt,
        BlockBox bounds,
        List<CellSample> cells,
        List<UnreadableRange> unreadableRanges,
        ControllerObservation controllerObservation
) {
    public StructureSnapshot {
        snapshotId = requireNonBlank(snapshotId, "snapshotId");
        worldId = requireNonBlank(worldId, "worldId");
        sessionId = requireNonBlank(sessionId, "sessionId");
        dimension = requireNonBlank(dimension, "dimension");
        Objects.requireNonNull(bounds, "bounds");
        Objects.requireNonNull(cells, "cells");

        int expectedVolume = bounds.volume();
        if (cells.size() != expectedVolume) {
            throw new IllegalArgumentException(
                    "cells count " + cells.size() + " does not match bounds volume " + expectedVolume);
        }

        List<CellSample> copyCells = new ArrayList<>(expectedVolume);
        List<UnreadableRange> inferredUnreadable = new ArrayList<>();
        for (int i = 0; i < expectedVolume; i++) {
            CellSample cell = Objects.requireNonNull(cells.get(i), "cells[" + i + "]");
            BlockCoord expectedLocal = bounds.localAtIndex(i);
            BlockCoord expectedWorld = bounds.toWorld(expectedLocal);
            if (!expectedLocal.equals(cell.localPos())) {
                throw new IllegalArgumentException(
                        "cell at index " + i + " must have localPos " + expectedLocal
                                + " (Y/Z/X order), got " + cell.localPos());
            }
            if (!expectedWorld.equals(cell.worldPos())) {
                throw new IllegalArgumentException(
                        "cell at index " + i + " must have worldPos " + expectedWorld
                                + ", got " + cell.worldPos());
            }
            copyCells.add(cell);
            if (cell.isUnreadable()) {
                inferredUnreadable.add(new UnreadableRange(
                        cell.worldPos(), cell.worldPos(), 1, cell.unreadableReason()));
            }
        }
        cells = List.copyOf(copyCells);

        if (unreadableRanges == null || unreadableRanges.isEmpty()) {
            unreadableRanges = List.copyOf(inferredUnreadable);
        } else {
            unreadableRanges = List.copyOf(unreadableRanges);
        }

        if (controllerObservation == null) {
            controllerObservation = ControllerObservation.unavailable("controller_observation_missing");
        }
    }

    private static String requireNonBlank(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must be non-blank");
        }
        return value.trim();
    }

    public BlockCoord origin() {
        return bounds.origin();
    }

    public BlockCoord size() {
        return bounds.size();
    }

    public CellSample cellAtLocal(int lx, int ly, int lz) {
        return cells.get(bounds.indexOfLocal(lx, ly, lz));
    }

    public CellSample cellAtWorld(BlockCoord worldPos) {
        BlockCoord local = bounds.toLocal(worldPos);
        return cellAtLocal(local.x(), local.y(), local.z());
    }

    public int checkedBlocks() {
        int count = 0;
        for (CellSample cell : cells) {
            if (cell.isReadable()) count++;
        }
        return count;
    }

    public int unreadableBlocks() {
        int count = 0;
        for (CellSample cell : cells) {
            if (cell.isUnreadable()) count++;
        }
        return count;
    }

    public boolean isCompleteRead() {
        return unreadableBlocks() == 0;
    }

    public StructureSnapshot withControllerObservation(ControllerObservation observation) {
        return new StructureSnapshot(
                snapshotId,
                worldId,
                sessionId,
                dimension,
                dataRevision,
                sampledAt,
                bounds,
                cells,
                unreadableRanges,
                observation);
    }
}
