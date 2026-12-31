package dev.mineagent.bridge.multiblock;

import dev.mineagent.bridge.multiblock.ControllerObservation.Axis;
import dev.mineagent.bridge.multiblock.ControllerObservation.ControllerGroup;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Pure JDK 21 offline test suite for the multiblock snapshot model and {@link FluidTankValidator}.
 * Runs with zero Minecraft, NeoForge, or optional mod jars on the classpath.
 */
public final class FluidTankValidatorTest {
    private static final String TANK = FluidTankValidator.MACHINE_ID;
    private static final BlockCoord FROM = new BlockCoord(100, 64, 200);
    private static final BlockCoord TO = new BlockCoord(102, 67, 202);
    private static final FluidTankValidator VALIDATOR = new FluidTankValidator();

    private static int passed = 0;
    private static int failed = 0;

    @FunctionalInterface
    private interface TestCase {
        void run();
    }

    public static void main(String[] args) {
        test("bounds_inclusive_and_reversed_corners", FluidTankValidatorTest::boundsInclusiveAndReversedCorners);
        test("bounds_negative_and_zero_crossing", FluidTankValidatorTest::boundsNegativeAndZeroCrossing);
        test("bounds_benchmark_local_and_layer_mapping", FluidTankValidatorTest::boundsBenchmarkLocalAndLayerMapping);
        test("bounds_traversal_order_y_z_x", FluidTankValidatorTest::boundsTraversalOrderYzx);
        test("bounds_rejects_wrong_size_and_overflow", FluidTankValidatorTest::boundsRejectsWrongSizeAndOverflow);
        test("snapshot_rejects_out_of_order_cells", FluidTankValidatorTest::snapshotRejectsOutOfOrderCells);
        test("single_missing_air_and_cave_air", FluidTankValidatorTest::singleMissingAirAndCaveAir);
        test("visual_state_properties_ignored", FluidTankValidatorTest::visualStatePropertiesIgnored);
        test("internal_wrong_block_stone_and_creative_tank", FluidTankValidatorTest::internalWrongBlockStoneAndCreativeTank);
        test("two_issues_missing_and_wrong_stable_order", FluidTankValidatorTest::twoIssuesMissingAndWrongStableOrder);
        test("unreadable_single_and_cross_chunk_no_speculation", FluidTankValidatorTest::unreadableSingleAndCrossChunkNoSpeculation);
        test("valid_geometry_without_controller_is_unknown", FluidTankValidatorTest::validGeometryWithoutControllerIsUnknown);
        test("valid_geometry_partial_conflict_not_ready_unknown", FluidTankValidatorTest::validGeometryPartialConflictNotReadyUnknown);
        test("valid_geometry_with_matching_controller_is_formed", FluidTankValidatorTest::validGeometryWithMatchingControllerIsFormed);
        test("valid_geometry_multiple_controllers_not_formed", FluidTankValidatorTest::validGeometryMultipleControllersNotFormed);
        test("valid_geometry_controller_outside_or_bounds_mismatch", FluidTankValidatorTest::validGeometryControllerOutsideOrBoundsMismatch);
        test("controller_in_selection_flag_conflicts_are_unknown", FluidTankValidatorTest::controllerInSelectionFlagConflictsAreUnknown);
        test("missing_controller_actual_bounds_is_unknown", FluidTankValidatorTest::missingControllerActualBoundsIsUnknown);
        test("invalid_geometry_with_conflicting_full_controller", FluidTankValidatorTest::invalidGeometryWithConflictingFullController);
        test("all_air_with_empty_controller_groups_is_not_formed", FluidTankValidatorTest::allAirWithEmptyControllerGroupsIsNotFormed);
        test("immutability_and_defensive_copies", FluidTankValidatorTest::immutabilityAndDefensiveCopies);
        test("all_wrong_block_and_missing_in_mixed_empty", FluidTankValidatorTest::emptyTanksWithNoGroupsAndOneTankWithNoGroups);

        System.out.println("SUMMARY: passed=" + passed + " failed=" + failed);
        if (failed > 0) {
            System.exit(1);
        }
    }

    private static void test(String name, TestCase tc) {
        try {
            tc.run();
            passed++;
            System.out.println("PASS: " + name);
        } catch (Throwable t) {
            failed++;
            System.out.println("FAIL: " + name + " -> " + t.getMessage());
            t.printStackTrace(System.out);
        }
    }

    private static void boundsInclusiveAndReversedCorners() {
        BlockBox forward = BlockBox.fromCorners(FROM, TO);
        BlockBox reverse = BlockBox.fromCorners(TO, FROM);
        BlockBox mixed = BlockBox.fromCorners(
                new BlockCoord(102, 64, 202),
                new BlockCoord(100, 67, 200));

        assertEquals(new BlockCoord(100, 64, 200), forward.origin(), "origin");
        assertEquals(new BlockCoord(102, 67, 202), forward.max(), "max");
        assertEquals(new BlockCoord(3, 4, 3), forward.size(), "size");
        assertEquals(36, forward.volume(), "volume");
        assertEquals(forward, reverse, "reversed equals forward");
        assertEquals(forward, mixed, "mixed equals forward");
    }

    private static void boundsNegativeAndZeroCrossing() {
        BlockBox neg = BlockBox.fromCorners(new BlockCoord(-10, -20, -30), new BlockCoord(-12, -17, -32));
        assertEquals(new BlockCoord(-12, -20, -32), neg.origin(), "neg origin");
        assertEquals(new BlockCoord(-10, -17, -30), neg.max(), "neg max");
        assertEquals(new BlockCoord(3, 4, 3), neg.size(), "neg size");
        assertEquals(new BlockCoord(2, 3, 2), neg.toLocal(new BlockCoord(-10, -17, -30)), "neg max local");

        BlockBox crossZero = BlockBox.fromCorners(new BlockCoord(-1, -1, 1), new BlockCoord(1, 2, -1));
        assertEquals(new BlockCoord(-1, -1, -1), crossZero.origin(), "crossZero origin");
        assertEquals(new BlockCoord(3, 4, 3), crossZero.size(), "crossZero size");
        assertEquals(new BlockCoord(1, 1, 1), crossZero.toLocal(new BlockCoord(0, 0, 0)), "zero local");
    }

    private static void boundsBenchmarkLocalAndLayerMapping() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        BlockCoord gapWorld = new BlockCoord(102, 66, 201);
        BlockCoord gapLocal = box.toLocal(gapWorld);
        assertEquals(new BlockCoord(2, 2, 1), gapLocal, "gap local");
        assertEquals(3, gapLocal.layer(), "gap layer");
        assertEquals(gapWorld, box.toWorld(gapLocal), "gap roundtrip");

        double[] center = gapLocal.centerWithOffset(BlockCoord.ZERO);
        assertEquals(2.5, center[0], "center x");
        assertEquals(2.5, center[1], "center y");
        assertEquals(1.5, center[2], "center z");

        double[] shifted = gapLocal.centerWithOffset(new BlockCoord(1, 1, 1));
        assertEquals(3.5, shifted[0], "shifted x");
        assertEquals(3.5, shifted[1], "shifted y");
        assertEquals(2.5, shifted[2], "shifted z");

        BlockCoord innerWorld = new BlockCoord(101, 65, 201);
        BlockCoord innerLocal = box.toLocal(innerWorld);
        assertEquals(new BlockCoord(1, 1, 1), innerLocal, "inner local");
        assertEquals(2, innerLocal.layer(), "inner layer");
    }

    private static void boundsTraversalOrderYzx() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        List<BlockCoord> coords = box.localCoordsInOrder();
        assertEquals(36, coords.size(), "coords size");
        int idx = 0;
        for (int ly = 0; ly < 4; ly++) {
            for (int lz = 0; lz < 3; lz++) {
                for (int lx = 0; lx < 3; lx++) {
                    BlockCoord expected = new BlockCoord(lx, ly, lz);
                    assertEquals(expected, coords.get(idx), "coord at " + idx);
                    assertEquals(idx, box.indexOfLocal(lx, ly, lz), "indexOfLocal");
                    assertEquals(expected, box.localAtIndex(idx), "localAtIndex");
                    idx++;
                }
            }
        }
    }

    private static void boundsRejectsWrongSizeAndOverflow() {
        expectThrows(IllegalArgumentException.class, () -> {
            BlockBox wrong = BlockBox.fromCorners(new BlockCoord(0, 0, 0), new BlockCoord(2, 2, 2));
            VALIDATOR.validate("diag_bad", buildSnapshot(wrong, Map.of(), null));
        }, "wrong size rejected");

        expectThrows(IllegalArgumentException.class, () ->
                BlockBox.fromCorners(
                        new BlockCoord(Integer.MIN_VALUE, 0, 0),
                        new BlockCoord(Integer.MAX_VALUE, 0, 0)),
                "X span overflow rejected");

        expectThrows(IllegalArgumentException.class, () ->
                BlockBox.fromCorners(
                        new BlockCoord(0, 0, 0),
                        new BlockCoord(2000, 2000, 2000)),
                "volume overflow rejected");

        expectThrows(IllegalArgumentException.class, () ->
                new BlockCoord(Integer.MAX_VALUE, 0, 0).add(1, 0, 0),
                "coord add overflow rejected");

        expectThrows(IllegalArgumentException.class, () ->
                new BlockCoord(0, Integer.MAX_VALUE, 0).layer(),
                "layer overflow rejected");
    }

    private static void snapshotRejectsOutOfOrderCells() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        List<CellSample> cells = new ArrayList<>(fullTankCells(box));
        CellSample first = cells.get(0);
        CellSample second = cells.get(1);
        cells.set(0, second);
        cells.set(1, first);

        expectThrows(IllegalArgumentException.class, () ->
                new StructureSnapshot("snap_bad", "world_a", "sess_1", "minecraft:overworld",
                        1, 1000L, box, cells, List.of(), ControllerObservation.unavailable("none")),
                "out of order cells rejected");
    }

    private static void singleMissingAirAndCaveAir() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        Map<BlockCoord, CellSample> overrides = new HashMap<>();
        BlockCoord gap = new BlockCoord(102, 66, 201);
        overrides.put(gap, CellSample.ofAir(box.toLocal(gap), gap, "minecraft:air"));

        DiagnosisResult diag = VALIDATOR.validate("diag_001", buildSnapshot(box, overrides, null));
        assertEquals(StructureStatus.INVALID, diag.structureStatus(), "structureStatus");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "formationStatus without obs");
        assertFalse(diag.isTargetFormed(), "not formed");
        assertEquals(36, diag.checkedBlocks(), "checkedBlocks");
        assertEquals(0, diag.unreadableBlocks(), "unreadableBlocks");
        assertEquals(1, diag.issueCount(), "issueCount");
        assertTrue(diag.hasRepairableIssues(), "hasRepairableIssues");
        assertEquals(null, diag.previewBlockedReason(true), "preview allowed when ponder available");
        assertEquals("ponder_unavailable", diag.previewBlockedReason(false), "preview blocked without ponder");

        StructureIssue issue = diag.issues().get(0);
        assertEquals("issue_1", issue.id(), "issue id");
        assertEquals(IssueType.MISSING_BLOCK, issue.type(), "issue type");
        assertEquals(new BlockCoord(2, 2, 1), issue.localPos(), "localPos");
        assertEquals(gap, issue.worldPos(), "worldPos");
        assertEquals(3, issue.layer(), "layer");
        assertEquals("minecraft:air", issue.actual(), "actual");
        assertEquals(List.of(TANK), issue.expected(), "expected");
        assertEquals(List.of(new MaterialRequirement(TANK, 1)), diag.materials(), "materials");
        assertEquals(List.of(), diag.removals(), "removals empty for air");

        // cave_air also counts as missing_block
        Map<BlockCoord, CellSample> caveOverride = new HashMap<>();
        caveOverride.put(gap, CellSample.ofAir(box.toLocal(gap), gap, "minecraft:cave_air"));
        DiagnosisResult caveDiag = VALIDATOR.validate("diag_cave", buildSnapshot(box, caveOverride, null));
        assertEquals(IssueType.MISSING_BLOCK, caveDiag.issues().get(0).type(), "cave_air is missing_block");
        assertEquals("minecraft:cave_air", caveDiag.issues().get(0).actual(), "actual preserves cave_air");
    }

    private static void visualStatePropertiesIgnored() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        Map<BlockCoord, CellSample> overrides = new HashMap<>();
        BlockCoord pos = new BlockCoord(100, 64, 200);
        overrides.put(pos, CellSample.ofBlock(box.toLocal(pos), pos, TANK, "Fluid Tank",
                Map.of("top", "false", "bottom", "true", "shape", "window_sw")));
        BlockCoord pos2 = new BlockCoord(101, 67, 202);
        overrides.put(pos2, CellSample.ofBlock(box.toLocal(pos2), pos2, TANK, "Fluid Tank",
                Map.of("top", "true", "shape", "plain")));

        DiagnosisResult diag = VALIDATOR.validate("diag_props", buildSnapshot(box, overrides, matchingController(box)));
        assertEquals(StructureStatus.VALID, diag.structureStatus(), "visual props ignored -> VALID");
        assertEquals(FormationStatus.FORMED, diag.formationStatus(), "formed");
        assertEquals(0, diag.issueCount(), "zero issues");
        assertTrue(diag.isTargetFormed(), "target formed");
    }

    private static void internalWrongBlockStoneAndCreativeTank() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        Map<BlockCoord, CellSample> overrides = new HashMap<>();
        BlockCoord stonePos = new BlockCoord(101, 65, 201);
        BlockCoord creativePos = new BlockCoord(100, 66, 200);
        overrides.put(stonePos, CellSample.ofBlock(box.toLocal(stonePos), stonePos, "minecraft:stone", "Stone", Map.of()));
        overrides.put(creativePos, CellSample.ofBlock(box.toLocal(creativePos), creativePos,
                "create:creative_fluid_tank", "Creative Fluid Tank", Map.of()));

        DiagnosisResult diag = VALIDATOR.validate("diag_wrong", buildSnapshot(box, overrides, null));
        assertEquals(StructureStatus.INVALID, diag.structureStatus(), "structureStatus");
        assertEquals(2, diag.issueCount(), "two wrong blocks");
        assertEquals(List.of(new MaterialRequirement(TANK, 2)), diag.materials(), "materials need 2 tanks");
        assertEquals(List.of(
                new RemovableBlock("create:creative_fluid_tank", 1),
                new RemovableBlock("minecraft:stone", 1)),
                diag.removals(), "removals sorted by id");

        // stone is at y=65 (local y=1, layer 2), creative tank at y=66 (local y=2, layer 3)
        assertEquals("issue_1", diag.issues().get(0).id(), "first issue id");
        assertEquals(stonePos, diag.issues().get(0).worldPos(), "stone first by Y/Z/X");
        assertEquals(2, diag.issues().get(0).layer(), "stone layer 2");
        assertEquals("issue_2", diag.issues().get(1).id(), "second issue id");
        assertEquals(creativePos, diag.issues().get(1).worldPos(), "creative tank second");
        assertEquals(3, diag.issues().get(1).layer(), "creative tank layer 3");
    }

    private static void twoIssuesMissingAndWrongStableOrder() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        Map<BlockCoord, CellSample> overrides = new HashMap<>();
        BlockCoord stonePos = new BlockCoord(101, 65, 201);
        BlockCoord gapPos = new BlockCoord(102, 66, 201);
        overrides.put(stonePos, CellSample.ofBlock(box.toLocal(stonePos), stonePos, "minecraft:stone", "Stone", Map.of()));
        overrides.put(gapPos, CellSample.ofAir(box.toLocal(gapPos), gapPos, "minecraft:air"));

        DiagnosisResult diag = VALIDATOR.validate("diag_c", buildSnapshot(box, overrides, null));
        assertEquals(StructureStatus.INVALID, diag.structureStatus(), "INVALID");
        assertEquals(2, diag.issueCount(), "2 issues");
        assertEquals(36, diag.checkedBlocks(), "36 checked");
        assertEquals(0, diag.unreadableBlocks(), "0 unreadable");
        assertEquals(List.of(new MaterialRequirement(TANK, 2)), diag.materials(), "2 tanks needed");
        assertEquals(List.of(new RemovableBlock("minecraft:stone", 1)), diag.removals(), "only stone removable");

        assertEquals(IssueType.WRONG_BLOCK, diag.issues().get(0).type(), "issue_1 is stone");
        assertEquals(new BlockCoord(1, 1, 1), diag.issues().get(0).localPos(), "issue_1 local");
        assertEquals(IssueType.MISSING_BLOCK, diag.issues().get(1).type(), "issue_2 is gap");
        assertEquals(new BlockCoord(2, 2, 1), diag.issues().get(1).localPos(), "issue_2 local");
    }

    private static void unreadableSingleAndCrossChunkNoSpeculation() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        Map<BlockCoord, CellSample> overrides = new HashMap<>();
        // Mark the X=102 slice (12 blocks across all 4 layers) as unloaded, plus 1 readable wrong block.
        for (int ly = 0; ly < 4; ly++) {
            for (int lz = 0; lz < 3; lz++) {
                BlockCoord world = new BlockCoord(102, 64 + ly, 200 + lz);
                overrides.put(world, CellSample.unreadable(box.toLocal(world), world, "chunk_unloaded"));
            }
        }
        BlockCoord stonePos = new BlockCoord(100, 64, 200);
        overrides.put(stonePos, CellSample.ofBlock(box.toLocal(stonePos), stonePos, "minecraft:stone", "Stone", Map.of()));

        DiagnosisResult diag = VALIDATOR.validate("diag_inc", buildSnapshot(box, overrides, matchingController(box)));
        assertEquals(StructureStatus.INCOMPLETE, diag.structureStatus(), "INCOMPLETE");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "UNKNOWN when incomplete");
        assertEquals("structure_incomplete", diag.formationReason(), "formationReason");
        assertFalse(diag.isTargetFormed(), "not formed");
        assertFalse(diag.hasRepairableIssues(), "not repairable when incomplete");
        assertEquals("structure_incomplete", diag.previewBlockedReason(true), "preview blocked");
        assertEquals(24, diag.checkedBlocks(), "24 readable");
        assertEquals(12, diag.unreadableBlocks(), "12 unreadable");
        assertEquals(12, diag.unreadableRanges().size(), "auto-inferred unreadable ranges");
        assertEquals(13, diag.issueCount(), "1 wrong + 12 unreadable");

        long missingCount = diag.issues().stream().filter(i -> i.type() == IssueType.MISSING_BLOCK).count();
        long unreadableCount = diag.issues().stream().filter(i -> i.type() == IssueType.UNREADABLE).count();
        long wrongCount = diag.issues().stream().filter(i -> i.type() == IssueType.WRONG_BLOCK).count();
        assertEquals(0L, missingCount, "unreadable never speculated as missing_block");
        assertEquals(12L, unreadableCount, "12 unreadable issues");
        assertEquals(1L, wrongCount, "readable wrong block evidence kept");
        assertEquals(List.of(new MaterialRequirement(TANK, 1)), diag.materials(), "materials only count readable wrong block");
        assertEquals(List.of(new RemovableBlock("minecraft:stone", 1)), diag.removals(), "removals only count readable wrong block");
    }

    private static void validGeometryWithoutControllerIsUnknown() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        DiagnosisResult diagNull = VALIDATOR.validate("diag_null_obs", buildSnapshot(box, Map.of(), null));
        assertEquals(StructureStatus.VALID, diagNull.structureStatus(), "VALID geometry");
        assertEquals(FormationStatus.UNKNOWN, diagNull.formationStatus(), "UNKNOWN without obs");
        assertFalse(diagNull.isTargetFormed(), "never infer formed from geometry alone");
        assertEquals(0, diagNull.issueCount(), "0 issues");
        assertEquals("no_issues", diagNull.previewBlockedReason(true), "no preview for valid");

        DiagnosisResult diagUnavail = VALIDATOR.validate("diag_unavail",
                buildSnapshot(box, Map.of(), ControllerObservation.unavailable("create_absent")));
        assertEquals(StructureStatus.VALID, diagUnavail.structureStatus(), "VALID");
        assertEquals(FormationStatus.UNKNOWN, diagUnavail.formationStatus(), "UNKNOWN");
        assertEquals("create_absent", diagUnavail.formationReason(), "reason preserved");
        assertFalse(diagUnavail.isTargetFormed(), "not formed");
    }

    private static void validGeometryPartialConflictNotReadyUnknown() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        ControllerObservation partial = ControllerObservation.partial("create", List.of(), "controller_chunk_unloaded");
        DiagnosisResult d1 = VALIDATOR.validate("diag_p", buildSnapshot(box, Map.of(), partial));
        assertEquals(FormationStatus.UNKNOWN, d1.formationStatus(), "partial -> UNKNOWN");
        assertEquals("controller_chunk_unloaded", d1.formationReason(), "partial reason");

        ControllerObservation conflict = ControllerObservation.conflict("create", List.of(), "disagreeing_controllers");
        DiagnosisResult d2 = VALIDATOR.validate("diag_cf", buildSnapshot(box, Map.of(), conflict));
        assertEquals(FormationStatus.UNKNOWN, d2.formationStatus(), "conflict -> UNKNOWN");
        assertEquals("disagreeing_controllers", d2.formationReason(), "conflict reason");

        ControllerObservation notReady = ControllerObservation.available("create", List.of(
                new ControllerGroup(FROM, 3, 4, Axis.Y, box, 36, true, false, "pending update")));
        DiagnosisResult d3 = VALIDATOR.validate("diag_nr", buildSnapshot(box, Map.of(), notReady));
        assertEquals(FormationStatus.UNKNOWN, d3.formationStatus(), "not ready -> UNKNOWN");
        assertEquals("controller_not_ready", d3.formationReason(), "not ready reason");
        assertFalse(d3.isTargetFormed(), "not formed");
    }

    private static void validGeometryWithMatchingControllerIsFormed() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        DiagnosisResult diag = VALIDATOR.validate("diag_ok", buildSnapshot(box, Map.of(), matchingController(box)));
        assertEquals(StructureStatus.VALID, diag.structureStatus(), "VALID");
        assertEquals(FormationStatus.FORMED, diag.formationStatus(), "FORMED");
        assertEquals(null, diag.formationReason(), "no failure reason");
        assertTrue(diag.isTargetFormed(), "isTargetFormed");
        assertEquals(36, diag.checkedBlocks(), "36 checked");
        assertEquals(0, diag.issueCount(), "0 issues");
        assertEquals(List.of(), diag.materials(), "no materials");
        assertEquals(List.of(), diag.removals(), "no removals");
        assertFalse(diag.hasRepairableIssues(), "no repairable issues");
        assertEquals("no_issues", diag.previewBlockedReason(true), "no preview needed");
    }

    private static void validGeometryMultipleControllersNotFormed() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        BlockBox bottom = BlockBox.fromCorners(new BlockCoord(100, 64, 200), new BlockCoord(102, 65, 202));
        BlockBox top = BlockBox.fromCorners(new BlockCoord(100, 66, 200), new BlockCoord(102, 67, 202));
        ControllerObservation multi = ControllerObservation.available("create", List.of(
                new ControllerGroup(bottom.origin(), 3, 2, Axis.Y, bottom, 18, true, true, null),
                new ControllerGroup(top.origin(), 3, 2, Axis.Y, top, 18, true, true, null)));

        DiagnosisResult diag = VALIDATOR.validate("diag_multi", buildSnapshot(box, Map.of(), multi));
        assertEquals(StructureStatus.VALID, diag.structureStatus(), "geometry VALID");
        assertEquals(FormationStatus.NOT_FORMED, diag.formationStatus(), "formation NOT_FORMED");
        assertEquals("multiple_controller_groups", diag.formationReason(), "reason");
        assertFalse(diag.isTargetFormed(), "not formed");
        assertFalse(diag.hasRepairableIssues(), "no fake block repair");
        assertEquals("formation_only_no_repair_evidence", diag.previewBlockedReason(true), "preview blocked");
    }

    private static void validGeometryControllerOutsideOrBoundsMismatch() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        BlockBox shifted = BlockBox.fromCorners(new BlockCoord(100, 63, 200), new BlockCoord(102, 67, 202));
        BlockBox larger = BlockBox.fromCorners(FROM, new BlockCoord(102, 68, 202));
        ControllerObservation outside = ControllerObservation.available("create", List.of(
                new ControllerGroup(new BlockCoord(100, 63, 200), 3, 5, Axis.Y, shifted, 45, false, true, null)));
        DiagnosisResult d1 = VALIDATOR.validate("diag_out", buildSnapshot(box, Map.of(), outside));
        assertEquals(StructureStatus.VALID, d1.structureStatus(), "VALID");
        assertEquals(FormationStatus.NOT_FORMED, d1.formationStatus(), "NOT_FORMED");
        assertEquals("controller_outside_selection", d1.formationReason(), "outside reason");

        ControllerObservation mismatch = ControllerObservation.available("create", List.of(
                new ControllerGroup(FROM, 3, 4, Axis.Y, larger, 36, true, true, null)));
        DiagnosisResult d2 = VALIDATOR.validate("diag_mm", buildSnapshot(box, Map.of(), mismatch));
        assertEquals(FormationStatus.NOT_FORMED, d2.formationStatus(), "mismatch NOT_FORMED");
        assertEquals("actual_bounds_mismatch", d2.formationReason(), "mismatch reason");

        ControllerObservation wrongAxis = ControllerObservation.available("create", List.of(
                new ControllerGroup(FROM, 3, 4, Axis.X, box, 36, true, true, null)));
        DiagnosisResult d3 = VALIDATOR.validate("diag_ax", buildSnapshot(box, Map.of(), wrongAxis));
        assertEquals(FormationStatus.NOT_FORMED, d3.formationStatus(), "wrong axis NOT_FORMED");
        assertEquals("dimensions_mismatch", d3.formationReason(), "axis reason");
    }

    private static void controllerInSelectionFlagConflictsAreUnknown() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);

        // P1: controller coordinate is outside selection while controllerInSelection=true.
        ControllerObservation outClaimedIn = ControllerObservation.available("review", List.of(
                new ControllerGroup(new BlockCoord(99, 64, 200), 3, 4, Axis.Y, box, 36, true, true, null)));
        DiagnosisResult d1 = VALIDATOR.validate("diag_p1_fwd", buildSnapshot(box, Map.of(), outClaimedIn));
        assertEquals(StructureStatus.VALID, d1.structureStatus(), "VALID");
        assertEquals(FormationStatus.UNKNOWN, d1.formationStatus(), "out-claimed-in -> UNKNOWN");
        assertEquals("controller_in_selection_conflict", d1.formationReason(), "conflict reason");
        assertFalse(d1.isTargetFormed(), "not formed");

        // Reverse conflict: controller coordinate is inside selection while controllerInSelection=false.
        ControllerObservation inClaimedOut = ControllerObservation.available("review", List.of(
                new ControllerGroup(box.origin(), 3, 4, Axis.Y, box, 36, false, true, null)));
        DiagnosisResult d2 = VALIDATOR.validate("diag_p1_rev", buildSnapshot(box, Map.of(), inClaimedOut));
        assertEquals(StructureStatus.VALID, d2.structureStatus(), "VALID");
        assertEquals(FormationStatus.UNKNOWN, d2.formationStatus(), "in-claimed-out -> UNKNOWN");
        assertEquals("controller_in_selection_conflict", d2.formationReason(), "reverse conflict reason");
        assertFalse(d2.isTargetFormed(), "not formed");

        // Self-inconsistent bounds: controller coordinate is outside its own actualBounds.
        ControllerObservation boundsConflict = ControllerObservation.available("review", List.of(
                new ControllerGroup(new BlockCoord(99, 64, 200), 3, 4, Axis.Y, box, 36, false, true, null)));
        DiagnosisResult d3 = VALIDATOR.validate("diag_bounds_cf", buildSnapshot(box, Map.of(), boundsConflict));
        assertEquals(StructureStatus.VALID, d3.structureStatus(), "VALID");
        assertEquals(FormationStatus.UNKNOWN, d3.formationStatus(), "controller outside actualBounds -> UNKNOWN");
        assertEquals("controller_bounds_conflict", d3.formationReason(), "bounds conflict reason");
        assertFalse(d3.isTargetFormed(), "not formed");
    }

    private static void missingControllerActualBoundsIsUnknown() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        ControllerObservation missingBounds = ControllerObservation.available("review", List.of(
                new ControllerGroup(box.origin(), 3, 4, Axis.Y, null, 36, true, true, null)));
        DiagnosisResult diag = VALIDATOR.validate("diag_p2", buildSnapshot(box, Map.of(), missingBounds));
        assertEquals(StructureStatus.VALID, diag.structureStatus(), "VALID");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "null actualBounds -> UNKNOWN");
        assertEquals("controller_bounds_missing", diag.formationReason(), "missing bounds reason");
        assertFalse(diag.isTargetFormed(), "not formed");
    }

    private static void invalidGeometryWithConflictingFullController() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        Map<BlockCoord, CellSample> overrides = new HashMap<>();
        BlockCoord gap = new BlockCoord(102, 66, 201);
        overrides.put(gap, CellSample.ofAir(box.toLocal(gap), gap, "minecraft:air"));

        DiagnosisResult diag = VALIDATOR.validate("diag_conflict",
                buildSnapshot(box, overrides, matchingController(box)));
        assertEquals(StructureStatus.INVALID, diag.structureStatus(), "INVALID");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "contradiction -> UNKNOWN");
        assertEquals("controller_observation_conflicts_with_blocks", diag.formationReason(), "reason");
        assertFalse(diag.isTargetFormed(), "not formed");
    }

    private static void allAirWithEmptyControllerGroupsIsNotFormed() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        List<CellSample> airCells = new ArrayList<>(36);
        for (BlockCoord local : box.localCoordsInOrder()) {
            airCells.add(CellSample.ofAir(local, box.toWorld(local), "minecraft:air"));
        }
        StructureSnapshot snap = new StructureSnapshot("snap_air", "world_a", "sess_1",
                "minecraft:overworld", 1, 1000L, box, airCells, List.of(),
                ControllerObservation.available("create", List.of()));
        DiagnosisResult diag = VALIDATOR.validate("diag_air", snap);
        assertEquals(StructureStatus.INVALID, diag.structureStatus(), "all air INVALID");
        assertEquals(FormationStatus.NOT_FORMED, diag.formationStatus(), "all air NOT_FORMED");
        assertEquals("no_fluid_tank_present", diag.formationReason(), "reason");
        assertEquals(36, diag.issueCount(), "36 missing");
        assertEquals(List.of(new MaterialRequirement(TANK, 36)), diag.materials(), "36 tanks needed");
    }

    private static void emptyTanksWithNoGroupsAndOneTankWithNoGroups() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        List<CellSample> cells = new ArrayList<>(36);
        boolean placed = false;
        for (BlockCoord local : box.localCoordsInOrder()) {
            BlockCoord world = box.toWorld(local);
            if (!placed) {
                cells.add(CellSample.ofBlock(local, world, TANK, "Fluid Tank", Map.of()));
                placed = true;
            } else {
                cells.add(CellSample.ofAir(local, world, "minecraft:air"));
            }
        }
        StructureSnapshot snap = new StructureSnapshot("snap_1tank", "world_a", "sess_1",
                "minecraft:overworld", 1, 1000L, box, cells, List.of(),
                ControllerObservation.available("create", List.of()));
        DiagnosisResult diag = VALIDATOR.validate("diag_1tank", snap);
        assertEquals(StructureStatus.INVALID, diag.structureStatus(), "INVALID");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "tank present with empty groups -> UNKNOWN");
        assertEquals("controller_evidence_missing", diag.formationReason(), "reason");
    }

    private static void immutabilityAndDefensiveCopies() {
        BlockBox box = BlockBox.fromCorners(FROM, TO);
        Map<String, String> mutableProps = new HashMap<>();
        mutableProps.put("shape", "window");
        BlockCoord pos = FROM;
        CellSample sample = CellSample.ofBlock(box.toLocal(pos), pos, TANK, "Fluid Tank", mutableProps);
        mutableProps.put("shape", "tampered");
        assertEquals("window", sample.stateProperties().get("shape"), "stateProperties defensively copied");

        List<CellSample> mutableCells = new ArrayList<>(fullTankCells(box));
        List<ControllerGroup> mutableGroups = new ArrayList<>();
        mutableGroups.add(new ControllerGroup(FROM, 3, 4, Axis.Y, box, 36, true, true, null));
        ControllerObservation obs = ControllerObservation.available("create", mutableGroups);
        mutableGroups.clear();

        StructureSnapshot snap = new StructureSnapshot("snap_imm", "world_a", "sess_1",
                "minecraft:overworld", 1, 1000L, box, mutableCells, List.of(), obs);
        mutableCells.clear();
        assertEquals(36, snap.cells().size(), "snapshot cells copied");
        assertEquals(1, snap.controllerObservation().groups().size(), "controller groups copied");

        expectThrows(UnsupportedOperationException.class, () -> snap.cells().clear(), "snapshot cells unmodifiable");
        expectThrows(UnsupportedOperationException.class, () -> sample.stateProperties().clear(), "props unmodifiable");

        DiagnosisResult diag = VALIDATOR.validate("diag_imm", snap);
        expectThrows(UnsupportedOperationException.class, () -> diag.issues().clear(), "issues unmodifiable");
        expectThrows(UnsupportedOperationException.class, () -> diag.materials().clear(), "materials unmodifiable");
        expectThrows(UnsupportedOperationException.class, () -> diag.removals().clear(), "removals unmodifiable");
    }

    private static ControllerObservation matchingController(BlockBox box) {
        return ControllerObservation.available("create", List.of(
                new ControllerGroup(box.origin(), 3, 4, Axis.Y, box, 36, true, true, null)));
    }

    private static List<CellSample> fullTankCells(BlockBox box) {
        List<CellSample> cells = new ArrayList<>(box.volume());
        for (BlockCoord local : box.localCoordsInOrder()) {
            BlockCoord world = box.toWorld(local);
            cells.add(CellSample.ofBlock(local, world, TANK, "Fluid Tank", Map.of()));
        }
        return cells;
    }

    private static StructureSnapshot buildSnapshot(
            BlockBox box,
            Map<BlockCoord, CellSample> overrides,
            ControllerObservation obs
    ) {
        List<CellSample> cells = new ArrayList<>(box.volume());
        for (BlockCoord local : box.localCoordsInOrder()) {
            BlockCoord world = box.toWorld(local);
            CellSample override = overrides.get(world);
            if (override != null) {
                cells.add(override);
            } else {
                cells.add(CellSample.ofBlock(local, world, TANK, "Fluid Tank", Map.of()));
            }
        }
        return new StructureSnapshot(
                "snap_001", "world_test", "session_test", "minecraft:overworld",
                1, 1700000000000L, box, cells, List.of(), obs);
    }

    private static void assertTrue(boolean cond, String label) {
        if (!cond) throw new AssertionError("expected true: " + label);
    }

    private static void assertFalse(boolean cond, String label) {
        if (cond) throw new AssertionError("expected false: " + label);
    }

    private static void assertEquals(Object expected, Object actual, String label) {
        if (!java.util.Objects.equals(expected, actual)) {
            throw new AssertionError(label + ": expected=" + expected + " actual=" + actual);
        }
    }

    private static void expectThrows(Class<? extends Throwable> expectedType, Runnable action, String label) {
        try {
            action.run();
        } catch (Throwable t) {
            if (expectedType.isInstance(t)) return;
            throw new AssertionError(label + ": expected " + expectedType.getSimpleName() + " but got " + t, t);
        }
        throw new AssertionError(label + ": expected " + expectedType.getSimpleName() + " to be thrown");
    }
}
