package dev.mineagent.bridge.multiblock;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Objects;

/**
 * Immutable inclusive axis-aligned integer bounding box.
 * Preserves Y → Z → X traversal order and guards against integer overflow.
 */
public record BlockBox(BlockCoord origin, BlockCoord max, BlockCoord size) {
    public BlockBox {
        Objects.requireNonNull(origin, "origin");
        Objects.requireNonNull(max, "max");
        Objects.requireNonNull(size, "size");
        if (size.x() <= 0 || size.y() <= 0 || size.z() <= 0) {
            throw new IllegalArgumentException("size must be positive on all axes: " + size);
        }
        long dx = spanLength(origin.x(), max.x(), "X");
        long dy = spanLength(origin.y(), max.y(), "Y");
        long dz = spanLength(origin.z(), max.z(), "Z");
        if (dx != size.x() || dy != size.y() || dz != size.z()) {
            throw new IllegalArgumentException(
                    "size " + size + " does not match bounds " + origin + ".." + max);
        }
        checkedVolume(dx, dy, dz);
    }

    /** Creates an inclusive bounding box from two corners, allowing reversed axes and negative coords. */
    public static BlockBox fromCorners(BlockCoord from, BlockCoord to) {
        Objects.requireNonNull(from, "from");
        Objects.requireNonNull(to, "to");
        int minX = Math.min(from.x(), to.x());
        int maxX = Math.max(from.x(), to.x());
        int minY = Math.min(from.y(), to.y());
        int maxY = Math.max(from.y(), to.y());
        int minZ = Math.min(from.z(), to.z());
        int maxZ = Math.max(from.z(), to.z());

        long dx = spanLength(minX, maxX, "X");
        long dy = spanLength(minY, maxY, "Y");
        long dz = spanLength(minZ, maxZ, "Z");
        checkedVolume(dx, dy, dz);

        return new BlockBox(
                new BlockCoord(minX, minY, minZ),
                new BlockCoord(maxX, maxY, maxZ),
                new BlockCoord((int) dx, (int) dy, (int) dz));
    }

    private static long spanLength(int min, int max, String axis) {
        if (min > max) {
            throw new IllegalArgumentException("inverted bounds on " + axis + ": " + min + " > " + max);
        }
        long span = (long) max - (long) min + 1L;
        if (span <= 0L || span > Integer.MAX_VALUE) {
            throw new IllegalArgumentException(
                    "span overflow on " + axis + " for range [" + min + ", " + max + "]");
        }
        return span;
    }

    private static int checkedVolume(long dx, long dy, long dz) {
        long xy;
        long vol;
        try {
            xy = Math.multiplyExact(dx, dy);
            vol = Math.multiplyExact(xy, dz);
        } catch (ArithmeticException ex) {
            throw new IllegalArgumentException(
                    "bounding box volume overflow for size [" + dx + ", " + dy + ", " + dz + "]", ex);
        }
        if (vol <= 0L || vol > Integer.MAX_VALUE) {
            throw new IllegalArgumentException(
                    "bounding box volume exceeds int limit for size [" + dx + ", " + dy + ", " + dz + "]");
        }
        return (int) vol;
    }

    public int volume() {
        return checkedVolume(size.x(), size.y(), size.z());
    }

    public BlockBox requireSize(BlockCoord expectedSize) {
        Objects.requireNonNull(expectedSize, "expectedSize");
        if (!size.equals(expectedSize)) {
            throw new IllegalArgumentException(
                    "expected size " + expectedSize + " but got " + size);
        }
        return this;
    }

    public boolean containsWorld(BlockCoord worldPos) {
        Objects.requireNonNull(worldPos, "worldPos");
        return worldPos.x() >= origin.x() && worldPos.x() <= max.x()
                && worldPos.y() >= origin.y() && worldPos.y() <= max.y()
                && worldPos.z() >= origin.z() && worldPos.z() <= max.z();
    }

    public boolean containsLocal(BlockCoord localPos) {
        Objects.requireNonNull(localPos, "localPos");
        return localPos.x() >= 0 && localPos.x() < size.x()
                && localPos.y() >= 0 && localPos.y() < size.y()
                && localPos.z() >= 0 && localPos.z() < size.z();
    }

    public BlockCoord toLocal(BlockCoord worldPos) {
        if (!containsWorld(worldPos)) {
            throw new IllegalArgumentException(
                    "world coordinate " + worldPos + " is outside bounds " + origin + ".." + max);
        }
        return worldPos.subtract(origin);
    }

    public BlockCoord toWorld(BlockCoord localPos) {
        if (!containsLocal(localPos)) {
            throw new IllegalArgumentException(
                    "local coordinate " + localPos + " is outside size " + size);
        }
        return origin.add(localPos);
    }

    public int indexOfLocal(int lx, int ly, int lz) {
        if (lx < 0 || lx >= size.x() || ly < 0 || ly >= size.y() || lz < 0 || lz >= size.z()) {
            throw new IllegalArgumentException(
                    "local coordinate [" + lx + ", " + ly + ", " + lz + "] is outside size " + size);
        }
        return (ly * size.z() + lz) * size.x() + lx;
    }

    public BlockCoord localAtIndex(int index) {
        int vol = volume();
        if (index < 0 || index >= vol) {
            throw new IndexOutOfBoundsException("index " + index + " outside [0, " + vol + ")");
        }
        int lx = index % size.x();
        int rem = index / size.x();
        int lz = rem % size.z();
        int ly = rem / size.z();
        return new BlockCoord(lx, ly, lz);
    }

    /** Returns all local coordinates in deterministic Y → Z → X order. */
    public List<BlockCoord> localCoordsInOrder() {
        List<BlockCoord> coords = new ArrayList<>(volume());
        for (int ly = 0; ly < size.y(); ly++) {
            for (int lz = 0; lz < size.z(); lz++) {
                for (int lx = 0; lx < size.x(); lx++) {
                    coords.add(new BlockCoord(lx, ly, lz));
                }
            }
        }
        return Collections.unmodifiableList(coords);
    }
}
