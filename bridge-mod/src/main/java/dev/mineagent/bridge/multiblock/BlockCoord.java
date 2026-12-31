package dev.mineagent.bridge.multiblock;

import java.util.Objects;

/** Immutable integer block coordinate sorted in stable Y → Z → X order. */
public record BlockCoord(int x, int y, int z) implements Comparable<BlockCoord> {
    public static final BlockCoord ZERO = new BlockCoord(0, 0, 0);

    @Override
    public int compareTo(BlockCoord other) {
        Objects.requireNonNull(other, "other");
        int byY = Integer.compare(this.y, other.y);
        if (byY != 0) return byY;
        int byZ = Integer.compare(this.z, other.z);
        if (byZ != 0) return byZ;
        return Integer.compare(this.x, other.x);
    }

    public BlockCoord add(int dx, int dy, int dz) {
        try {
            return new BlockCoord(
                    Math.addExact(x, dx),
                    Math.addExact(y, dy),
                    Math.addExact(z, dz));
        } catch (ArithmeticException ex) {
            throw new IllegalArgumentException("coordinate overflow when adding delta", ex);
        }
    }

    public BlockCoord add(BlockCoord delta) {
        Objects.requireNonNull(delta, "delta");
        return add(delta.x, delta.y, delta.z);
    }

    public BlockCoord subtract(BlockCoord other) {
        Objects.requireNonNull(other, "other");
        try {
            return new BlockCoord(
                    Math.subtractExact(x, other.x),
                    Math.subtractExact(y, other.y),
                    Math.subtractExact(z, other.z));
        } catch (ArithmeticException ex) {
            throw new IllegalArgumentException("coordinate overflow when subtracting coordinate", ex);
        }
    }

    /** 1-based layer number for local coordinates (bottom layer = 1). */
    public int layer() {
        try {
            return Math.addExact(y, 1);
        } catch (ArithmeticException ex) {
            throw new IllegalArgumentException("layer number overflow for y=" + y, ex);
        }
    }

    public int[] toArray() {
        return new int[] { x, y, z };
    }

    /** Returns the block center coordinate after applying {@code renderOffset}. */
    public double[] centerWithOffset(BlockCoord renderOffset) {
        Objects.requireNonNull(renderOffset, "renderOffset");
        BlockCoord shifted = add(renderOffset);
        return new double[] { shifted.x + 0.5, shifted.y + 0.5, shifted.z + 0.5 };
    }
}
