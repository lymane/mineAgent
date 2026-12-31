package dev.mineagent.bridge.multiblock;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Objects;

/**
 * Pure-JDK validated capture bounds and covered chunk coordinates.
 * Validates corner ordering, expected dimensions, build height, and horizontal hard limits
 * before any per-cell allocation occurs.
 */
public record CaptureBounds(BlockBox box, List<ChunkKey> chunks) {
    /** Legal Minecraft horizontal block coordinates are [-WORLD_HORIZONTAL_LIMIT, WORLD_HORIZONTAL_LIMIT - 1]. */
    public static final int WORLD_HORIZONTAL_LIMIT = 30_000_000;

    public CaptureBounds {
        Objects.requireNonNull(box, "box");
        Objects.requireNonNull(chunks, "chunks");
        if (chunks.isEmpty()) {
            throw new IllegalArgumentException("chunks must not be empty");
        }
        chunks = List.copyOf(chunks);
    }

    /** Chunk coordinate key using arithmetic shift (safe for negative block coordinates). */
    public record ChunkKey(int cx, int cz) implements Comparable<ChunkKey> {
        public static ChunkKey ofBlock(int x, int z) {
            return new ChunkKey(x >> 4, z >> 4);
        }

        public static ChunkKey ofBlock(BlockCoord pos) {
            Objects.requireNonNull(pos, "pos");
            return ofBlock(pos.x(), pos.z());
        }

        @Override
        public int compareTo(ChunkKey other) {
            int zCmp = Integer.compare(this.cz, other.cz);
            return zCmp != 0 ? zCmp : Integer.compare(this.cx, other.cx);
        }
    }

    /**
     * Validates corners, expected size, build height {@code [minY, maxYExclusive)}, and
     * horizontal world hard limits, then computes covered chunks in deterministic {@code (cz, cx)} order.
     */
    public static CaptureBounds plan(
            BlockCoord from,
            BlockCoord to,
            BlockCoord expectedSize,
            int minY,
            int maxYExclusive
    ) {
        if (minY >= maxYExclusive) {
            throw new IllegalArgumentException(
                    "invalid build height range: [" + minY + ", " + maxYExclusive + ")");
        }
        BlockBox box = BlockBox.fromCorners(from, to);
        box.requireSize(expectedSize);

        if (box.origin().y() < minY || box.max().y() >= maxYExclusive) {
            throw new IllegalArgumentException(
                    "outside_build_height: Y range [" + box.origin().y() + ", " + box.max().y()
                            + "] exceeds [" + minY + ", " + (maxYExclusive - 1) + "]");
        }

        if (box.origin().x() < -WORLD_HORIZONTAL_LIMIT || box.max().x() >= WORLD_HORIZONTAL_LIMIT
                || box.origin().z() < -WORLD_HORIZONTAL_LIMIT || box.max().z() >= WORLD_HORIZONTAL_LIMIT) {
            throw new IllegalArgumentException(
                    "outside_world_bounds: horizontal bounds " + box.origin() + ".." + box.max()
                            + " exceed [" + (-WORLD_HORIZONTAL_LIMIT) + ", " + (WORLD_HORIZONTAL_LIMIT - 1) + "]");
        }

        int minCx = box.origin().x() >> 4;
        int maxCx = box.max().x() >> 4;
        int minCz = box.origin().z() >> 4;
        int maxCz = box.max().z() >> 4;

        List<ChunkKey> chunks = new ArrayList<>((maxCx - minCx + 1) * (maxCz - minCz + 1));
        for (int cz = minCz; cz <= maxCz; cz++) {
            for (int cx = minCx; cx <= maxCx; cx++) {
                chunks.add(new ChunkKey(cx, cz));
            }
        }
        return new CaptureBounds(box, Collections.unmodifiableList(chunks));
    }

    /** Returns the four horizontal corner coordinates (at origin Y) for WorldBorder checking. */
    public List<BlockCoord> horizontalCorners() {
        int y = box.origin().y();
        int minX = box.origin().x();
        int maxX = box.max().x();
        int minZ = box.origin().z();
        int maxZ = box.max().z();
        return List.of(
                new BlockCoord(minX, y, minZ),
                new BlockCoord(maxX, y, minZ),
                new BlockCoord(minX, y, maxZ),
                new BlockCoord(maxX, y, maxZ)
        );
    }
}
