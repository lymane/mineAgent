package dev.mineagent.bridge.multiblock;

import java.util.List;
import java.util.Objects;

/**
 * Pure JDK 21 immutable specification for a single-scene Ponder diagnosis playback request.
 * Production callers pass an external {@link StructureSnapshot} and step list; fixed fixtures
 * belong solely to tests and the client-only dev verification command.
 */
public record PonderSceneSpec(
        String resourceId,
        StructureSnapshot snapshot,
        String sceneId,
        String title,
        String carrierItemId,
        List<StepSpec> steps,
        List<HighlightTarget> emptySpaceOutlines
) {
    public PonderSceneSpec {
        resourceId = DiagnosisStructureRegistry.validateResourceId(resourceId);
        Objects.requireNonNull(snapshot, "snapshot");
        sceneId = requireNonBlank(sceneId, "sceneId");
        title = requireNonBlank(title, "title");
        carrierItemId = (carrierItemId == null || carrierItemId.isBlank())
                ? "minecraft:barrier"
                : carrierItemId.trim();
        steps = List.copyOf(Objects.requireNonNull(steps, "steps"));
        emptySpaceOutlines = emptySpaceOutlines == null ? List.of() : List.copyOf(emptySpaceOutlines);
    }

    private static String requireNonBlank(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must be non-blank");
        }
        return value.trim();
    }

    /**
     * Explicit empty-space AABB outline fallback descriptor for virtual Ponder scenes.
     * Coordinates are local scene coordinates (with {@code renderOffset} already applied).
     */
    public record HighlightTarget(
            BlockCoord localPos,
            String color,
            int startTick,
            int durationTicks
    ) {
        public HighlightTarget {
            Objects.requireNonNull(localPos, "localPos");
            color = (color == null || color.isBlank()) ? "red" : color.trim();
            if (startTick < 0) {
                throw new IllegalArgumentException("startTick must be >= 0");
            }
            if (durationTicks <= 0) {
                throw new IllegalArgumentException("durationTicks must be > 0");
            }
        }
    }

    /** Immutable step specification aligned with LYM-15 section 6.2. */
    public record StepSpec(
            String type,
            String structure,
            Integer duration,
            Float degrees,
            Float degreesX,
            String direction,
            String color,
            String block,
            String text,
            List<Integer> blockPos,
            List<Integer> blockPos2,
            List<Integer> bounds,
            List<Double> point,
            Boolean immediateDisplay,
            Boolean spawnParticles,
            Boolean attachKeyFrame
    ) {
        public StepSpec {
            type = requireNonBlank(type, "step.type");
            blockPos = copyInts(blockPos);
            blockPos2 = copyInts(blockPos2);
            bounds = copyInts(bounds);
            point = copyDoubles(point);
        }

        private static List<Integer> copyInts(List<Integer> values) {
            return values == null ? null : List.copyOf(values);
        }

        private static List<Double> copyDoubles(List<Double> values) {
            return values == null ? null : List.copyOf(values);
        }

        public static StepSpec encapsulateBounds(int maxX, int maxY, int maxZ) {
            return new StepSpec("encapsulate_bounds", null, null, null, null, null, null, null, null,
                    null, null, List.of(maxX, maxY, maxZ), null, null, null, null);
        }

        public static StepSpec showStructure(String resourceId) {
            return new StepSpec("show_structure", resourceId, null, null, null, null, null, null, null,
                    null, null, null, null, null, null, null);
        }

        public static StepSpec idle(int duration) {
            return new StepSpec("idle", null, duration, null, null, null, null, null, null,
                    null, null, null, null, null, null, null);
        }

        public static StepSpec rotateCameraY(float degrees, int duration) {
            return new StepSpec("rotate_camera_y", null, duration, degrees, 0f, null, null, null, null,
                    null, null, null, null, null, null, null);
        }

        public static StepSpec hideSection(BlockCoord from, BlockCoord to, String direction, int duration) {
            return new StepSpec("hide_section", null, duration, null, null, direction, null, null, null,
                    List.of(from.x(), from.y(), from.z()),
                    List.of(to.x(), to.y(), to.z()),
                    null, null, null, null, null);
        }

        public static StepSpec showSectionAndMerge(BlockCoord from, BlockCoord to, String direction, int duration) {
            return new StepSpec("show_section_and_merge", null, duration, null, null, direction, null, null, null,
                    List.of(from.x(), from.y(), from.z()),
                    List.of(to.x(), to.y(), to.z()),
                    null, null, null, null, null);
        }

        public static StepSpec highlightSection(BlockCoord pos, String color, int duration) {
            return new StepSpec("highlight_section", null, duration, null, null, null, color, null, null,
                    List.of(pos.x(), pos.y(), pos.z()),
                    null, null, null, null, null, null);
        }

        public static StepSpec text(String message, double[] point, String color, int duration) {
            return new StepSpec("text", null, duration, null, null, null, color, null, message,
                    null, null, null, List.of(point[0], point[1], point[2]), null, null, null);
        }

        public static StepSpec setBlock(String blockId, BlockCoord pos, boolean immediateDisplay) {
            return new StepSpec("set_block", null, null, null, null, null, null, blockId, null,
                    List.of(pos.x(), pos.y(), pos.z()),
                    null, null, null, immediateDisplay, false, null);
        }
    }

    /**
     * Builds the fixed LYM-15 section 6.2 single-gap fixture (3x4x3 Create fluid tank at
     * [100,64,200]..[102,67,202], missing block at local [2,2,1] / world [102,66,201], layer 3).
     *
     * <p><b>TEST AND DEV VERIFICATION ONLY</b> — production callers must supply live snapshots.
     */
    public static PonderSceneSpec createSection62DevFixture() {
        BlockCoord origin = new BlockCoord(100, 64, 200);
        BlockCoord max = new BlockCoord(102, 67, 202);
        BlockBox bounds = BlockBox.fromCorners(origin, max);
        BlockCoord gapLocal = new BlockCoord(2, 2, 1);
        BlockCoord gapWorld = bounds.toWorld(gapLocal);

        List<CellSample> cells = new java.util.ArrayList<>(bounds.volume());
        for (BlockCoord local : bounds.localCoordsInOrder()) {
            BlockCoord world = bounds.toWorld(local);
            if (local.equals(gapLocal)) {
                cells.add(CellSample.ofAir(local, world, "minecraft:air"));
            } else {
                cells.add(CellSample.ofBlock(local, world, "create:fluid_tank", "流体储罐", java.util.Map.of()));
            }
        }
        StructureSnapshot snapshot = new StructureSnapshot(
                "snap_001",
                "dev_fixture_world",
                "dev_fixture_session",
                "minecraft:overworld",
                0,
                0L,
                bounds,
                cells,
                List.of(),
                ControllerObservation.unavailable("dev_fixture"));

        String resourceId = "mineagent:diagnosis/snap_001";
        double[] anchor = gapLocal.centerWithOffset(BlockCoord.ZERO); // [2.5, 2.5, 1.5]
        String caption = "第 " + gapLocal.layer() + " 层缺少一个流体储罐（["
                + gapWorld.x() + ", " + gapWorld.y() + ", " + gapWorld.z() + "]）";

        List<StepSpec> steps = List.of(
                StepSpec.encapsulateBounds(2, 3, 2),
                StepSpec.showStructure(resourceId),
                StepSpec.idle(40),
                StepSpec.rotateCameraY(90f, 20),
                StepSpec.idle(20),
                StepSpec.hideSection(new BlockCoord(0, 3, 0), new BlockCoord(2, 3, 2), "up", 20),
                StepSpec.idle(20),
                StepSpec.highlightSection(gapLocal, "red", 60),
                StepSpec.text(caption, anchor, "red", 60),
                StepSpec.idle(60),
                StepSpec.setBlock("create:fluid_tank", gapLocal, true),
                StepSpec.highlightSection(gapLocal, "green", 40),
                StepSpec.idle(40),
                StepSpec.showSectionAndMerge(new BlockCoord(0, 3, 0), new BlockCoord(2, 3, 2), "down", 20),
                StepSpec.idle(20)
        );

        // Fallback empty-space outline window matching the red highlight step.
        // Start tick = 40 (idle) + 20 (rotate) + 20 (idle) + 20 (hide) + 20 (idle) = 120.
        List<HighlightTarget> emptyOutlines = List.of(
                new HighlightTarget(gapLocal, "red", 120, 60)
        );

        return new PonderSceneSpec(
                resourceId,
                snapshot,
                "mineagent:diagnosis_dev_single_gap",
                "流体储罐诊断（开发验证）",
                "create:fluid_tank",
                steps,
                emptyOutlines);
    }
}
