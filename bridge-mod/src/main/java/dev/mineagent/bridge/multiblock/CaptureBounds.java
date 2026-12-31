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
    /** Hard per-capture volume cap guarding server-thread allocation and runtime. */
    public static final int MAX_CAPTURE_VOLUME = 4_096;
    /** Hard per-capture chunk span cap guarding chunk lookups on the server thread. */
    public static final int MAX_CAPTURE_CHUNKS = 16;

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

    /** Validates that {@code box} does not exceed {@code maxVolume} before per-cell allocation. */
    public static void validateVolumeLimit(BlockBox box, int maxVolume) {
        Objects.requireNonNull(box, "box");
        if (maxVolume <= 0) {
            throw new IllegalArgumentException("maxVolume must be positive: " + maxVolume);
        }
        int volume = box.volume();
        if (volume > maxVolume) {
            throw new IllegalArgumentException(
                    "capture_volume_limit_exceeded: volume " + volume + " exceeds max " + maxVolume);
        }
    }

    /**
     * Pre-dispatch guard enforcing an allowed fixed selection size and hard volume cap
     * before scheduling work onto the integrated server thread.
     */
    public static BlockBox validatePreDispatch(
            BlockCoord from,
            BlockCoord to,
            BlockCoord expectedSize,
            BlockCoord allowedSize
    ) {
        Objects.requireNonNull(from, "from");
        Objects.requireNonNull(to, "to");
        Objects.requireNonNull(expectedSize, "expectedSize");
        Objects.requireNonNull(allowedSize, "allowedSize");
        if (!expectedSize.equals(allowedSize)) {
            throw new IllegalArgumentException(
                    "unsupported_capture_size: expected " + allowedSize + ", got " + expectedSize);
        }
        BlockBox box = BlockBox.fromCorners(from, to).requireSize(expectedSize);
        validateVolumeLimit(box, MAX_CAPTURE_VOLUME);
        return box;
    }

    /**
     * Validates corners, expected size, volume/chunk limits, build height {@code [minY, maxYExclusive)},
     * and horizontal world hard limits, then computes covered chunks in deterministic {@code (cz, cx)} order.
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
        validateVolumeLimit(box, MAX_CAPTURE_VOLUME);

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

        long chunkCount = ((long) maxCx - (long) minCx + 1L) * ((long) maxCz - (long) minCz + 1L);
        if (chunkCount <= 0L || chunkCount > MAX_CAPTURE_CHUNKS) {
            throw new IllegalArgumentException(
                    "capture_chunk_limit_exceeded: chunk span " + chunkCount + " exceeds max " + MAX_CAPTURE_CHUNKS);
        }

        List<ChunkKey> chunks = new ArrayList<>((int) chunkCount);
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
