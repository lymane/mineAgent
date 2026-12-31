package dev.mineagent.bridge.multiblock;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.Function;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

/**
 * Pure-JDK assembler that builds immutable {@link StructureSnapshot} instances in strict
 * Y -> Z -> X order, filters block state properties, merges contiguous unreadable chunk ranges,
 * and coordinates timeout/session guards without referencing Minecraft classes.
 */
public final class SnapshotAssembler {
    private SnapshotAssembler() {}

    /** Snapshot header metadata supplied by the caller. */
    public record SnapshotMeta(
            String snapshotId,
            String worldId,
            String sessionId,
            String dimension,
            int dataRevision,
            long sampledAt
    ) {
        public SnapshotMeta {
            snapshotId = requireNonBlank(snapshotId, "snapshotId");
            worldId = requireNonBlank(worldId, "worldId");
            sessionId = requireNonBlank(sessionId, "sessionId");
            dimension = requireNonBlank(dimension, "dimension");
        }
    }

    /** Per-cell raw reading returned by a world or mock {@link CellReader}. */
    public sealed interface Reading permits BlockReading, AirReading, UnloadedReading {}

    public record BlockReading(String blockId, String displayName, Map<String, String> rawProperties)
            implements Reading {
        public BlockReading {
            blockId = requireNonBlank(blockId, "blockId");
            rawProperties = rawProperties == null ? Map.of() : rawProperties;
        }
    }

    public record AirReading(String blockId) implements Reading {
        public AirReading {
            blockId = (blockId == null || blockId.isBlank())
                    ? CellSample.DEFAULT_AIR_ID
                    : blockId.trim();
        }
    }

    public record UnloadedReading(String reason) implements Reading {
        public UnloadedReading {
            reason = (reason == null || reason.isBlank())
                    ? CellSample.DEFAULT_UNREADABLE_REASON
                    : reason.trim();
        }
    }

    @FunctionalInterface
    public interface CellReader {
        Reading read(BlockCoord worldPos);
    }

    @FunctionalInterface
    public interface TaskRunner {
        <T> T run(Supplier<T> task, long timeoutMs);
    }

    /**
     * Executes a snapshot capture task with deadline and session-validity checks on both
     * the runner thread and the caller thread. Callers must ensure {@code callerSessionIdSupplier}
     * and {@code callerStillPrivateSingleplayer} only read thread-safe state.
     */
    public static StructureSnapshot executeGuarded(
            String requestedDimension,
            long timeoutMs,
            LongSupplier nanoClock,
            TaskRunner runner,
            Supplier<String> callerSessionIdSupplier,
            BooleanSupplier callerStillPrivateSingleplayer,
            Supplier<StructureSnapshot> captureTask
    ) {
        requireNonBlank(requestedDimension, "requestedDimension");
        if (timeoutMs <= 0L) {
            throw new IllegalArgumentException("timeoutMs must be positive: " + timeoutMs);
        }
        Objects.requireNonNull(nanoClock, "nanoClock");
        Objects.requireNonNull(runner, "runner");
        Objects.requireNonNull(callerSessionIdSupplier, "callerSessionIdSupplier");
        Objects.requireNonNull(callerStillPrivateSingleplayer, "callerStillPrivateSingleplayer");
        Objects.requireNonNull(captureTask, "captureTask");

        // Capture and lock the initial private-singleplayer session baseline before scheduling.
        if (!callerStillPrivateSingleplayer.getAsBoolean()) {
            throw new IllegalStateException(
                    "world is open to LAN or unavailable; MineAgent structure capture is disabled outside private singleplayer");
        }
        String initialSessionId = callerSessionIdSupplier.get();
        if (initialSessionId == null || initialSessionId.isBlank()) {
            throw new IllegalStateException("world session is unavailable");
        }

        long deadline = nanoClock.getAsLong() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);

        StructureSnapshot snapshot = runner.run(() -> {
            if (nanoClock.getAsLong() >= deadline) {
                throw new IllegalStateException("structure capture timed out before execution");
            }
            if (!callerStillPrivateSingleplayer.getAsBoolean()) {
                throw new IllegalStateException(
                        "world is open to LAN or unavailable; structure capture aborted");
            }
            String beforeRunSession = callerSessionIdSupplier.get();
            if (beforeRunSession == null || beforeRunSession.isBlank()
                    || !Objects.equals(initialSessionId, beforeRunSession)) {
                throw new IllegalStateException(
                        "world session changed before structure capture execution; result discarded");
            }
            StructureSnapshot result = captureTask.get();
            if (result == null) {
                throw new IllegalStateException("structure capture returned null snapshot");
            }
            if (!Objects.equals(initialSessionId, result.sessionId())) {
                throw new IllegalStateException(
                        "world session changed during structure capture; result discarded");
            }
            if (!callerStillPrivateSingleplayer.getAsBoolean()) {
                throw new IllegalStateException(
                        "world is open to LAN or unavailable; structure capture result discarded");
            }
            String afterRunSession = callerSessionIdSupplier.get();
            if (afterRunSession == null || afterRunSession.isBlank()
                    || !Objects.equals(initialSessionId, afterRunSession)) {
                throw new IllegalStateException(
                        "world session changed during structure capture; result discarded");
            }
            if (nanoClock.getAsLong() > deadline) {
                throw new IllegalStateException("structure capture timed out; result discarded");
            }
            return result;
        }, timeoutMs);

        if (nanoClock.getAsLong() > deadline) {
            throw new IllegalStateException("structure capture timed out; result discarded");
        }
        if (!callerStillPrivateSingleplayer.getAsBoolean()) {
            throw new IllegalStateException(
                    "world is open to LAN or unavailable; structure capture result discarded");
        }
        String currentSession = callerSessionIdSupplier.get();
        if (currentSession == null || currentSession.isBlank()
                || !Objects.equals(initialSessionId, currentSession)
                || !Objects.equals(initialSessionId, snapshot.sessionId())) {
            throw new IllegalStateException(
                    "world session changed during structure capture; result discarded");
        }
        return snapshot;
    }

    /**
     * Assembles an immutable {@link StructureSnapshot} by calling {@code reader} for every
     * coordinate in {@code box} in strict Y -> Z -> X order without controller observation.
     */
    public static StructureSnapshot assemble(SnapshotMeta meta, BlockBox box, CellReader reader) {
        return assemble(meta, box, reader, null);
    }

    /**
     * Assembles an immutable {@link StructureSnapshot} by calling {@code reader} for every
     * coordinate in {@code box} in strict Y -> Z -> X order, then optionally attaching a
     * read-only {@link ControllerObservation} derived from the immutable cell list.
     */
    public static StructureSnapshot assemble(
            SnapshotMeta meta,
            BlockBox box,
            CellReader reader,
            Function<List<CellSample>, ControllerObservation> controllerObserver
    ) {
        Objects.requireNonNull(meta, "meta");
        Objects.requireNonNull(box, "box");
        Objects.requireNonNull(reader, "reader");
        CaptureBounds.validateVolumeLimit(box, CaptureBounds.MAX_CAPTURE_VOLUME);

        List<BlockCoord> localCoords = box.localCoordsInOrder();
        List<CellSample> cells = new ArrayList<>(localCoords.size());
        Map<UnreadableGroupKey, List<BlockCoord>> unreadableGroups = new TreeMap<>();

        for (BlockCoord localPos : localCoords) {
            BlockCoord worldPos = box.toWorld(localPos);
            Reading reading = reader.read(worldPos);
            if (reading == null) {
                throw new IllegalStateException("CellReader returned null at " + worldPos);
            }
            switch (reading) {
                case BlockReading block -> {
                    Map<String, String> filteredProps = DisplayStateFilter.filter(block.rawProperties());
                    String safeName = DisplayStateFilter.sanitizeDisplayName(block.displayName());
                    cells.add(CellSample.ofBlock(localPos, worldPos, block.blockId(), safeName, filteredProps));
                }
                case AirReading air -> cells.add(CellSample.ofAir(localPos, worldPos, air.blockId()));
                case UnloadedReading unloaded -> {
                    cells.add(CellSample.unreadable(localPos, worldPos, unloaded.reason()));
                    UnreadableGroupKey key = new UnreadableGroupKey(
                            CaptureBounds.ChunkKey.ofBlock(worldPos), unloaded.reason());
                    unreadableGroups.computeIfAbsent(key, ignored -> new ArrayList<>()).add(worldPos);
                }
            }
        }

        List<CellSample> immutableCells = List.copyOf(cells);
        List<UnreadableRange> ranges = buildUnreadableRanges(unreadableGroups);
        ControllerObservation observation;
        if (controllerObserver == null) {
            observation = ControllerObservation.unavailable("controller_not_sampled");
        } else {
            ControllerObservation supplied = controllerObserver.apply(immutableCells);
            observation = supplied != null
                    ? supplied
                    : ControllerObservation.unavailable("controller_observation_missing");
        }

        return new StructureSnapshot(
                meta.snapshotId(),
                meta.worldId(),
                meta.sessionId(),
                meta.dimension(),
                meta.dataRevision(),
                meta.sampledAt(),
                box,
                immutableCells,
                ranges,
                observation
        );
    }

    private record UnreadableGroupKey(CaptureBounds.ChunkKey chunk, String reason)
            implements Comparable<UnreadableGroupKey> {
        @Override
        public int compareTo(UnreadableGroupKey other) {
            int cCmp = this.chunk.compareTo(other.chunk);
            return cCmp != 0 ? cCmp : this.reason.compareTo(other.reason);
        }
    }

    private static List<UnreadableRange> buildUnreadableRanges(
            Map<UnreadableGroupKey, List<BlockCoord>> groups
    ) {
        if (groups.isEmpty()) {
            return List.of();
        }
        List<UnreadableRange> ranges = new ArrayList<>();
        for (Map.Entry<UnreadableGroupKey, List<BlockCoord>> entry : groups.entrySet()) {
            String reason = entry.getKey().reason();
            List<BlockCoord> positions = entry.getValue();
            int minX = Integer.MAX_VALUE;
            int minY = Integer.MAX_VALUE;
            int minZ = Integer.MAX_VALUE;
            int maxX = Integer.MIN_VALUE;
            int maxY = Integer.MIN_VALUE;
            int maxZ = Integer.MIN_VALUE;
            for (BlockCoord p : positions) {
                if (p.x() < minX) minX = p.x();
                if (p.y() < minY) minY = p.y();
                if (p.z() < minZ) minZ = p.z();
                if (p.x() > maxX) maxX = p.x();
                if (p.y() > maxY) maxY = p.y();
                if (p.z() > maxZ) maxZ = p.z();
            }
            long dx = (long) maxX - (long) minX + 1L;
            long dy = (long) maxY - (long) minY + 1L;
            long dz = (long) maxZ - (long) minZ + 1L;
            long bboxVolume = dx * dy * dz;
            if (positions.size() == bboxVolume) {
                ranges.add(new UnreadableRange(
                        new BlockCoord(minX, minY, minZ),
                        new BlockCoord(maxX, maxY, maxZ),
                        positions.size(),
                        reason));
            } else {
                // Keep scattered unreadable cells separate so no readable cell is ever swallowed.
                for (BlockCoord p : positions) {
                    ranges.add(new UnreadableRange(p, p, 1, reason));
                }
            }
        }
        return List.copyOf(ranges);
    }

    private static String requireNonBlank(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must be non-blank");
        }
        return value.trim();
    }
}
