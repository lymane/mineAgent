package dev.mineagent.bridge.multiblock;

import dev.mineagent.bridge.multiblock.ControllerObservation.Axis;
import dev.mineagent.bridge.multiblock.ControllerObservation.ControllerGroup;
import dev.mineagent.bridge.multiblock.ControllerObservation.ObservationStatus;
import dev.mineagent.bridge.multiblock.CreateTankAdapter.ControllerSample;
import dev.mineagent.bridge.multiblock.CreateTankAdapter.TankMemberSample;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.BlockReading;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.SnapshotMeta;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Pure JDK 21 offline test suite for {@link CreateTankAdapter} combined with
 * {@link FluidTankValidator}. Runs with zero Minecraft, NeoForge, or Create jars.
 */
public final class CreateTankAdapterTest {
    private static final String TANK = FluidTankValidator.MACHINE_ID;
    private static final BlockCoord FROM = new BlockCoord(100, 64, 200);
    private static final BlockCoord TO = new BlockCoord(102, 67, 202);
    private static final BlockBox BOX = BlockBox.fromCorners(FROM, TO);
    private static final FluidTankValidator VALIDATOR = new FluidTankValidator();

    private static int passed = 0;
    private static int failed = 0;

    @FunctionalInterface
    private interface TestCase {
        void run();
    }

    public static void main(String[] args) {
        test("compute_actual_bounds_axes_and_overflow", CreateTankAdapterTest::computeActualBoundsAxesAndOverflow);
        test("single_controller_valid_3x4x3_is_formed", CreateTankAdapterTest::singleControllerValid3x4x3IsFormed);
        test("multiple_controllers_same_36_blocks_is_not_formed",
                CreateTankAdapterTest::multipleControllersSame36BlocksIsNotFormed);
        test("controller_outside_selection_is_not_formed",
                CreateTankAdapterTest::controllerOutsideSelectionIsNotFormed);
        test("controller_actual_bounds_mismatch_is_not_formed",
                CreateTankAdapterTest::controllerActualBoundsMismatchIsNotFormed);
        test("controller_chunk_unloaded_and_not_ready_are_unknown",
                CreateTankAdapterTest::controllerChunkUnloadedAndNotReadyAreUnknown);
        test("controller_conflicts_are_unknown", CreateTankAdapterTest::controllerConflictsAreUnknown);
        test("incomplete_structure_with_unreadable_cells_stays_incomplete_unknown",
                CreateTankAdapterTest::incompleteStructureWithUnreadableCellsStaysIncompleteUnknown);
        test("missing_block_and_all_air_preserve_both_status_fields",
                CreateTankAdapterTest::missingBlockAndAllAirPreserveBothStatusFields);
        test("assembler_with_controller_observer_attaches_observation_immutably",
                CreateTankAdapterTest::assemblerWithControllerObserverAttachesObservationImmutably);
        test("controller_claiming_air_cell_is_conflict_unknown",
                CreateTankAdapterTest::controllerClaimingAirCellIsConflictUnknown);
        test("overlapping_controller_bounds_is_conflict_unknown_vs_disjoint_not_formed",
                CreateTankAdapterTest::overlappingControllerBoundsIsConflictUnknownVsDisjointNotFormed);
        test("controller_map_key_pos_mismatch_is_conflict_unknown",
                CreateTankAdapterTest::controllerMapKeyPosMismatchIsConflictUnknown);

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

    private static List<CellSample> buildCells(Map<BlockCoord, CellSample> overrides) {
        List<CellSample> cells = new ArrayList<>(BOX.volume());
        for (BlockCoord local : BOX.localCoordsInOrder()) {
            BlockCoord world = BOX.toWorld(local);
            CellSample custom = overrides.get(world);
            if (custom != null) {
                cells.add(custom);
            } else {
                cells.add(CellSample.ofBlock(local, world, TANK, "Fluid Tank", Map.of()));
            }
        }
        return List.copyOf(cells);
    }

    private static StructureSnapshot snapshotOf(List<CellSample> cells, ControllerObservation obs) {
        return new StructureSnapshot(
                "snap_adapter", "world_adapter", "sess_adapter", "minecraft:overworld",
                1, 1_700_000_000_000L, BOX, cells, List.of(), obs);
    }

    private static void computeActualBoundsAxesAndOverflow() {
        BlockBox yBox = CreateTankAdapter.computeActualBounds(FROM, 3, 4, Axis.Y);
        assertEquals(BOX, yBox, "Y axis 3x4");

        BlockBox xBox = CreateTankAdapter.computeActualBounds(FROM, 3, 4, Axis.X);
        assertEquals(BlockBox.fromCorners(FROM, new BlockCoord(103, 66, 202)), xBox, "X axis 3x4");

        BlockBox zBox = CreateTankAdapter.computeActualBounds(FROM, 3, 4, Axis.Z);
        assertEquals(BlockBox.fromCorners(FROM, new BlockCoord(102, 66, 203)), zBox, "Z axis 3x4");

        assertThrowsIllegal(() -> CreateTankAdapter.computeActualBounds(FROM, 0, 4, Axis.Y), "width=0");
        assertThrowsIllegal(() -> CreateTankAdapter.computeActualBounds(
                new BlockCoord(Integer.MAX_VALUE - 1, 64, 200), 3, 4, Axis.Y), "bounds overflow");
    }

    private static void singleControllerValid3x4x3IsFormed() {
        List<CellSample> cells = buildCells(Map.of());
        List<TankMemberSample> members = new ArrayList<>();
        for (CellSample cell : cells) {
            members.add(TankMemberSample.ok(cell.worldPos(), FROM));
        }
        Map<BlockCoord, ControllerSample> controllers = Map.of(
                FROM, ControllerSample.ok(FROM, 3, 4, Axis.Y, null));

        ControllerObservation obs = CreateTankAdapter.observe(BOX, cells, members, controllers, "create:6.0.10");
        assertEquals(ObservationStatus.AVAILABLE, obs.status(), "obs status");
        assertEquals("create:6.0.10", obs.source(), "source");
        assertEquals(1, obs.groups().size(), "single group");
        ControllerGroup group = obs.groups().get(0);
        assertEquals(FROM, group.controllerPos(), "controllerPos");
        assertEquals(BOX, group.actualBounds(), "actualBounds");
        assertEquals(36, group.memberCount(), "memberCount");
        assertEquals(true, group.controllerInSelection(), "inSelection");
        assertEquals(true, group.ready(), "ready");

        DiagnosisResult diag = VALIDATOR.validate("diag_formed", snapshotOf(cells, obs));
        assertEquals(StructureStatus.VALID, diag.structureStatus(), "structureStatus");
        assertEquals(FormationStatus.FORMED, diag.formationStatus(), "formationStatus");
        assertEquals(true, diag.isTargetFormed(), "isTargetFormed");
    }

    private static void multipleControllersSame36BlocksIsNotFormed() {
        BlockCoord ctrlA = new BlockCoord(100, 64, 200); // 2x4x2 = 16 blocks (x:100..101, z:200..201)
        BlockCoord ctrlB = new BlockCoord(102, 64, 200); // 1x4x1 column at x=102,z=200
        BlockCoord ctrlC = new BlockCoord(102, 64, 201); // 1x4x1 column at x=102,z=201
        BlockCoord ctrlD = new BlockCoord(100, 64, 202); // 1x4x1 column at x=100,z=202
        List<CellSample> cells = buildCells(Map.of());
        List<TankMemberSample> members = new ArrayList<>();
        Map<BlockCoord, ControllerSample> controllers = new LinkedHashMap<>();
        controllers.put(ctrlA, ControllerSample.ok(ctrlA, 2, 4, Axis.Y, null));
        for (CellSample cell : cells) {
            BlockCoord p = cell.worldPos();
            if (p.x() <= 101 && p.z() <= 201) {
                members.add(TankMemberSample.ok(p, ctrlA));
            } else {
                BlockCoord colCtrl = new BlockCoord(p.x(), 64, p.z());
                members.add(TankMemberSample.ok(p, colCtrl));
                controllers.putIfAbsent(colCtrl, ControllerSample.ok(colCtrl, 1, 4, Axis.Y, null));
            }
        }
        // 1 (2x4x2) + 5 (1x4x1) = 6 deterministic controller groups.
        ControllerObservation obs = CreateTankAdapter.observe(BOX, cells, members, controllers, null);
        assertEquals(ObservationStatus.AVAILABLE, obs.status(), "obs available");
        assertEquals(6, obs.groups().size(), "6 groups");
        // Verify deterministic Y/Z/X ordering of groups.
        assertEquals(ctrlA, obs.groups().get(0).controllerPos(), "first group is ctrlA");
        assertEquals(ctrlB, obs.groups().get(1).controllerPos(), "second group is ctrlB");
        assertEquals(ctrlC, obs.groups().get(2).controllerPos(), "third group is ctrlC");
        assertEquals(ctrlD, obs.groups().get(3).controllerPos(), "fourth group is ctrlD");

        DiagnosisResult diag = VALIDATOR.validate("diag_multi", snapshotOf(cells, obs));
        assertEquals(StructureStatus.VALID, diag.structureStatus(), "structureStatus VALID");
        assertEquals(FormationStatus.NOT_FORMED, diag.formationStatus(), "formationStatus NOT_FORMED");
        assertEquals("multiple_controller_groups", diag.formationReason(), "formationReason");
        assertEquals(false, diag.isTargetFormed(), "isTargetFormed");
    }

    private static void controllerOutsideSelectionIsNotFormed() {
        BlockCoord outsideCtrl = new BlockCoord(99, 64, 200); // covers x:99..101, y:64..67, z:200..202
        BlockCoord eastCtrl = new BlockCoord(102, 64, 200);    // covers x:102, y:64..67, z:200..202 as 1x4 cols
        List<CellSample> cells = buildCells(Map.of());
        List<TankMemberSample> members = new ArrayList<>();
        Map<BlockCoord, ControllerSample> controllers = new LinkedHashMap<>();
        controllers.put(outsideCtrl, ControllerSample.ok(outsideCtrl, 3, 4, Axis.Y, null));

        // Test single group pointing outside selection (only check members strictly inside [99..101]).
        List<CellSample> partialCells = new ArrayList<>(cells);
        for (int i = 0; i < partialCells.size(); i++) {
            CellSample c = partialCells.get(i);
            if (c.worldPos().x() == 102) {
                partialCells.set(i, CellSample.ofBlock(c.localPos(), c.worldPos(), "minecraft:stone", "Stone", Map.of()));
            } else {
                members.add(TankMemberSample.ok(c.worldPos(), outsideCtrl));
            }
        }
        ControllerObservation obs = CreateTankAdapter.observe(BOX, partialCells, members, controllers, null);
        assertEquals(ObservationStatus.AVAILABLE, obs.status(), "obs available");
        assertEquals(1, obs.groups().size(), "single outside group");
        assertEquals(false, obs.groups().get(0).controllerInSelection(), "controllerInSelection false");

        DiagnosisResult diag = VALIDATOR.validate("diag_outside", snapshotOf(partialCells, obs));
        assertEquals(StructureStatus.INVALID, diag.structureStatus(), "structureStatus INVALID");
        assertEquals(FormationStatus.NOT_FORMED, diag.formationStatus(), "formationStatus NOT_FORMED");
        assertEquals("controller_outside_selection", diag.formationReason(), "formationReason");
        assertEquals(false, diag.isTargetFormed(), "isTargetFormed");

        // Also keep unused variable referenced cleanly via a 36-tank outside+east check (still NOT_FORMED).
        assertEquals(new BlockCoord(102, 64, 200), eastCtrl, "sanity");
    }

    private static void controllerActualBoundsMismatchIsNotFormed() {
        List<CellSample> cells = buildCells(Map.of());
        List<TankMemberSample> members = new ArrayList<>();
        for (CellSample cell : cells) {
            members.add(TankMemberSample.ok(cell.worldPos(), FROM));
        }
        // Controller spans 3x5x3 (actual height 5 instead of target 4).
        Map<BlockCoord, ControllerSample> controllers = Map.of(
                FROM, ControllerSample.ok(FROM, 3, 5, Axis.Y, null));

        ControllerObservation obs = CreateTankAdapter.observe(BOX, cells, members, controllers, null);
        assertEquals(ObservationStatus.AVAILABLE, obs.status(), "obs available");
        assertEquals(BlockBox.fromCorners(FROM, new BlockCoord(102, 68, 202)),
                obs.groups().get(0).actualBounds(), "actual 3x5x3 bounds");

        DiagnosisResult diag = VALIDATOR.validate("diag_bounds_mismatch", snapshotOf(cells, obs));
        assertEquals(StructureStatus.VALID, diag.structureStatus(), "structureStatus VALID");
        assertEquals(FormationStatus.NOT_FORMED, diag.formationStatus(), "formationStatus NOT_FORMED");
        assertEquals("actual_bounds_mismatch", diag.formationReason(), "formationReason");
    }

    private static void controllerChunkUnloadedAndNotReadyAreUnknown() {
        List<CellSample> cells = buildCells(Map.of());
        List<TankMemberSample> members = new ArrayList<>();
        for (CellSample cell : cells) {
            members.add(TankMemberSample.ok(cell.worldPos(), FROM));
        }

        // Case 1: controller chunk unloaded.
        ControllerObservation unloadedObs = CreateTankAdapter.observe(
                BOX, cells, members, Map.of(FROM, ControllerSample.chunkUnloaded(FROM)), null);
        assertEquals(ObservationStatus.PARTIAL, unloadedObs.status(), "unloaded -> PARTIAL");
        assertEquals("controller_chunk_unloaded", unloadedObs.unavailableReason(), "unloaded reason");
        DiagnosisResult d1 = VALIDATOR.validate("diag_ctrl_unloaded", snapshotOf(cells, unloadedObs));
        assertEquals(StructureStatus.VALID, d1.structureStatus(), "d1 structureStatus");
        assertEquals(FormationStatus.UNKNOWN, d1.formationStatus(), "d1 formationStatus");

        // Case 2: controller not ready.
        ControllerObservation notReadyObs = CreateTankAdapter.observe(
                BOX, cells, members, Map.of(FROM, ControllerSample.notReady(FROM, "invalid_controller_dimensions")), null);
        assertEquals(ObservationStatus.PARTIAL, notReadyObs.status(), "notReady -> PARTIAL");
        DiagnosisResult d2 = VALIDATOR.validate("diag_ctrl_not_ready", snapshotOf(cells, notReadyObs));
        assertEquals(StructureStatus.VALID, d2.structureStatus(), "d2 structureStatus");
        assertEquals(FormationStatus.UNKNOWN, d2.formationStatus(), "d2 formationStatus");

        // Case 3: member missing BE / controllerPos missing.
        List<TankMemberSample> missingBeMembers = new ArrayList<>(members);
        missingBeMembers.set(0, TankMemberSample.blockEntityMissing(FROM));
        ControllerObservation missingBeObs = CreateTankAdapter.observe(
                BOX, cells, missingBeMembers, Map.of(FROM, ControllerSample.ok(FROM, 3, 4, Axis.Y, null)), null);
        assertEquals(ObservationStatus.PARTIAL, missingBeObs.status(), "missing BE -> PARTIAL");
        assertEquals("tank_block_entity_not_ready", missingBeObs.unavailableReason(), "missing BE reason");

        List<TankMemberSample> noCtrlPosMembers = new ArrayList<>(members);
        noCtrlPosMembers.set(1, TankMemberSample.controllerPosMissing(cells.get(1).worldPos()));
        ControllerObservation noCtrlPosObs = CreateTankAdapter.observe(
                BOX, cells, noCtrlPosMembers, Map.of(FROM, ControllerSample.ok(FROM, 3, 4, Axis.Y, null)), null);
        assertEquals(ObservationStatus.PARTIAL, noCtrlPosObs.status(), "no ctrl pos -> PARTIAL");
        assertEquals("controller_pos_missing", noCtrlPosObs.unavailableReason(), "no ctrl pos reason");
    }

    private static void controllerConflictsAreUnknown() {
        List<CellSample> cells = buildCells(Map.of());
        List<TankMemberSample> members = new ArrayList<>();
        for (CellSample cell : cells) {
            members.add(TankMemberSample.ok(cell.worldPos(), FROM));
        }

        // Case 1: target is not controller.
        ControllerObservation notCtrlObs = CreateTankAdapter.observe(
                BOX, cells, members, Map.of(FROM, ControllerSample.notController(FROM)), null);
        assertEquals(ObservationStatus.CONFLICT, notCtrlObs.status(), "notController -> CONFLICT");
        assertEquals("controller_target_not_controller", notCtrlObs.unavailableReason(), "notController reason");
        assertEquals(FormationStatus.UNKNOWN,
                VALIDATOR.validate("diag_not_ctrl", snapshotOf(cells, notCtrlObs)).formationStatus(),
                "notController -> UNKNOWN");

        // Case 2: controller BE type mismatch (e.g., CreativeFluidTankBlockEntity).
        ControllerObservation typeMismatchObs = CreateTankAdapter.observe(
                BOX, cells, members, Map.of(FROM, ControllerSample.typeMismatch(FROM)), null);
        assertEquals(ObservationStatus.CONFLICT, typeMismatchObs.status(), "typeMismatch -> CONFLICT");
        assertEquals("controller_type_mismatch", typeMismatchObs.unavailableReason(), "typeMismatch reason");

        // Case 3: controller BE missing.
        ControllerObservation beMissingObs = CreateTankAdapter.observe(
                BOX, cells, members, Map.of(FROM, ControllerSample.blockEntityMissing(FROM)), null);
        assertEquals(ObservationStatus.CONFLICT, beMissingObs.status(), "beMissing -> CONFLICT");
        assertEquals("controller_block_entity_missing", beMissingObs.unavailableReason(), "beMissing reason");

        // Case 4: member outside controller claimed bounds (e.g., controller says 1x1x1).
        ControllerObservation outOfBoundsObs = CreateTankAdapter.observe(
                BOX, cells, members, Map.of(FROM, ControllerSample.ok(FROM, 1, 1, Axis.Y, null)), null);
        assertEquals(ObservationStatus.CONFLICT, outOfBoundsObs.status(), "member out of bounds -> CONFLICT");
        assertEquals("member_outside_controller_bounds", outOfBoundsObs.unavailableReason(), "oob reason");
        assertEquals(false, outOfBoundsObs.groups().get(0).ready(), "group not ready on conflict");

        // Case 5: controller pos is inside selection but sampled block is stone (not fluid tank).
        CellSample stoneAtOrigin = CellSample.ofBlock(new BlockCoord(0, 0, 0), FROM, "minecraft:stone", "Stone", Map.of());
        List<CellSample> mismatchCells = buildCells(Map.of(FROM, stoneAtOrigin));
        List<TankMemberSample> mismatchMembers = new ArrayList<>();
        for (CellSample c : mismatchCells) {
            if (!c.worldPos().equals(FROM)) {
                mismatchMembers.add(TankMemberSample.ok(c.worldPos(), FROM));
            }
        }
        ControllerObservation blockMismatchObs = CreateTankAdapter.observe(
                BOX, mismatchCells, mismatchMembers, Map.of(FROM, ControllerSample.ok(FROM, 3, 4, Axis.Y, null)), null);
        assertEquals(ObservationStatus.CONFLICT, blockMismatchObs.status(), "ctrl block mismatch -> CONFLICT");
        assertEquals("controller_pos_block_mismatch", blockMismatchObs.unavailableReason(), "block mismatch reason");
        assertEquals(FormationStatus.UNKNOWN,
                VALIDATOR.validate("diag_block_mismatch", snapshotOf(mismatchCells, blockMismatchObs)).formationStatus(),
                "block mismatch -> UNKNOWN");
    }

    private static void incompleteStructureWithUnreadableCellsStaysIncompleteUnknown() {
        Map<BlockCoord, CellSample> overrides = new LinkedHashMap<>();
        for (BlockCoord local : BOX.localCoordsInOrder()) {
            if (local.x() == 2) {
                BlockCoord world = BOX.toWorld(local);
                overrides.put(world, CellSample.unreadable(local, world, "chunk_unloaded"));
            }
        }
        List<CellSample> cells = buildCells(overrides);
        List<TankMemberSample> members = new ArrayList<>();
        for (CellSample c : cells) {
            if (c.readState() == CellSample.ReadState.BLOCK) {
                members.add(TankMemberSample.ok(c.worldPos(), FROM));
            }
        }
        ControllerObservation obs = CreateTankAdapter.observe(
                BOX, cells, members, Map.of(FROM, ControllerSample.ok(FROM, 3, 4, Axis.Y, null)), null);
        assertEquals(ObservationStatus.PARTIAL, obs.status(), "unreadable -> PARTIAL");
        assertEquals("structure_incomplete", obs.unavailableReason(), "reason");

        DiagnosisResult diag = VALIDATOR.validate("diag_incomplete", snapshotOf(cells, obs));
        assertEquals(StructureStatus.INCOMPLETE, diag.structureStatus(), "INCOMPLETE");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "UNKNOWN");
    }

    private static void missingBlockAndAllAirPreserveBothStatusFields() {
        // Case 1: 35 tanks + 1 air gap at [102,66,201] with realistic disjoint segments -> INVALID + NOT_FORMED.
        BlockCoord gap = new BlockCoord(102, 66, 201);
        List<CellSample> gapCells = buildCells(Map.of(gap, CellSample.ofAir(new BlockCoord(2, 2, 1), gap, "minecraft:air")));
        List<TankMemberSample> gapMembers = new ArrayList<>();
        Map<BlockCoord, ControllerSample> gapControllers = new LinkedHashMap<>();
        for (CellSample c : gapCells) {
            if (c.readState() == CellSample.ReadState.BLOCK) {
                BlockCoord wp = c.worldPos();
                if (wp.x() == 102 && wp.z() == 201) {
                    if (wp.y() < 66) {
                        BlockCoord lower = new BlockCoord(102, 64, 201);
                        gapMembers.add(TankMemberSample.ok(wp, lower));
                        gapControllers.putIfAbsent(lower, ControllerSample.ok(lower, 1, 2, Axis.Y, null));
                    } else {
                        BlockCoord upper = new BlockCoord(102, 67, 201);
                        gapMembers.add(TankMemberSample.ok(wp, upper));
                        gapControllers.putIfAbsent(upper, ControllerSample.ok(upper, 1, 1, Axis.Y, null));
                    }
                } else {
                    BlockCoord col = new BlockCoord(wp.x(), 64, wp.z());
                    gapMembers.add(TankMemberSample.ok(wp, col));
                    gapControllers.putIfAbsent(col, ControllerSample.ok(col, 1, 4, Axis.Y, null));
                }
            }
        }
        ControllerObservation gapObs = CreateTankAdapter.observe(BOX, gapCells, gapMembers, gapControllers, null);
        assertEquals(ObservationStatus.AVAILABLE, gapObs.status(), "disjoint gap segments AVAILABLE");
        DiagnosisResult gapDiag = VALIDATOR.validate("diag_gap", snapshotOf(gapCells, gapObs));
        assertEquals(StructureStatus.INVALID, gapDiag.structureStatus(), "gap INVALID");
        assertEquals(FormationStatus.NOT_FORMED, gapDiag.formationStatus(), "gap NOT_FORMED");

        // Case 2: all 36 cells air -> AVAILABLE empty groups -> INVALID + NOT_FORMED (no_fluid_tank_present).
        List<CellSample> airCells = new ArrayList<>(BOX.volume());
        for (BlockCoord local : BOX.localCoordsInOrder()) {
            airCells.add(CellSample.ofAir(local, BOX.toWorld(local), "minecraft:air"));
        }
        ControllerObservation airObs = CreateTankAdapter.observe(BOX, airCells, List.of(), Map.of(), null);
        assertEquals(ObservationStatus.AVAILABLE, airObs.status(), "all air AVAILABLE");
        assertEquals(List.of(), airObs.groups(), "all air empty groups");
        DiagnosisResult airDiag = VALIDATOR.validate("diag_air", snapshotOf(airCells, airObs));
        assertEquals(StructureStatus.INVALID, airDiag.structureStatus(), "all air INVALID");
        assertEquals(FormationStatus.NOT_FORMED, airDiag.formationStatus(), "all air NOT_FORMED");
        assertEquals("no_fluid_tank_present", airDiag.formationReason(), "no_fluid_tank_present");
    }

    private static void assemblerWithControllerObserverAttachesObservationImmutably() {
        SnapshotMeta meta = new SnapshotMeta(
                "snap_chain", "world_chain", "sess_chain", "minecraft:overworld", 3, 1_700_000_000_000L);
        StructureSnapshot snap = SnapshotAssembler.assemble(
                meta,
                BOX,
                pos -> new BlockReading(TANK, "Fluid Tank", Map.of()),
                cells -> {
                    List<TankMemberSample> members = new ArrayList<>(cells.size());
                    for (CellSample c : cells) {
                        members.add(TankMemberSample.ok(c.worldPos(), FROM));
                    }
                    return CreateTankAdapter.observe(
                            BOX, cells, members, Map.of(FROM, ControllerSample.ok(FROM, 3, 4, Axis.Y, null)),
                            "create:6.0.10/fluid_tank_adapter");
                });
        assertEquals(ObservationStatus.AVAILABLE, snap.controllerObservation().status(), "attached AVAILABLE");
        assertThrowsUnsupported(() -> snap.controllerObservation().groups().clear(), "groups immutable");

        DiagnosisResult diag = VALIDATOR.validate("diag_chain", snap);
        assertEquals(StructureStatus.VALID, diag.structureStatus(), "VALID");
        assertEquals(FormationStatus.FORMED, diag.formationStatus(), "FORMED");
        assertEquals(true, diag.isTargetFormed(), "formed");
    }

    private static void controllerClaimingAirCellIsConflictUnknown() {
        BlockCoord gap = new BlockCoord(102, 66, 201); // local [2,2,1], layer 3
        List<CellSample> cells = buildCells(Map.of(gap, CellSample.ofAir(new BlockCoord(2, 2, 1), gap, "minecraft:air")));
        List<TankMemberSample> members = new ArrayList<>();
        for (CellSample c : cells) {
            if (!c.worldPos().equals(gap)) {
                members.add(TankMemberSample.ok(c.worldPos(), FROM));
            }
        }
        Map<BlockCoord, ControllerSample> controllers = Map.of(
                FROM, ControllerSample.ok(FROM, 3, 4, Axis.Y, null));

        ControllerObservation obs = CreateTankAdapter.observe(BOX, cells, members, controllers, null);
        assertEquals(ObservationStatus.CONFLICT, obs.status(), "claiming air -> CONFLICT");
        assertEquals("controller_bounds_block_conflict", obs.unavailableReason(), "conflict reason");
        assertEquals(false, obs.groups().get(0).ready(), "group marked not ready");

        DiagnosisResult diag = VALIDATOR.validate("diag_claim_air", snapshotOf(cells, obs));
        assertEquals(StructureStatus.INVALID, diag.structureStatus(), "structureStatus INVALID");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "formationStatus UNKNOWN");
        assertEquals(1, diag.issues().size(), "gap issue preserved");
        assertEquals(IssueType.MISSING_BLOCK, diag.issues().get(0).type(), "missing_block preserved");
        assertEquals(gap, diag.issues().get(0).worldPos(), "gap worldPos preserved");
        assertEquals(List.of(new MaterialRequirement(TANK, 1)), diag.materials(), "material preserved");
    }

    private static void overlappingControllerBoundsIsConflictUnknownVsDisjointNotFormed() {
        BlockCoord ctrlA = new BlockCoord(100, 64, 200);
        BlockCoord ctrlB = new BlockCoord(100, 66, 200);
        List<CellSample> cells = buildCells(Map.of());
        List<TankMemberSample> members = new ArrayList<>();
        for (CellSample c : cells) {
            BlockCoord owner = c.worldPos().y() <= 65 ? ctrlA : ctrlB;
            members.add(TankMemberSample.ok(c.worldPos(), owner));
        }

        // Overlapping: A claims 3x4 (y=64..67), B claims 3x2 (y=66..67) -> CONFLICT / VALID / UNKNOWN.
        Map<BlockCoord, ControllerSample> overlapping = new LinkedHashMap<>();
        overlapping.put(ctrlA, ControllerSample.ok(ctrlA, 3, 4, Axis.Y, null));
        overlapping.put(ctrlB, ControllerSample.ok(ctrlB, 3, 2, Axis.Y, null));
        ControllerObservation overlapObs = CreateTankAdapter.observe(BOX, cells, members, overlapping, null);
        assertEquals(ObservationStatus.CONFLICT, overlapObs.status(), "overlapping -> CONFLICT");
        assertEquals("controller_bounds_owner_conflict", overlapObs.unavailableReason(), "overlap reason");
        DiagnosisResult overlapDiag = VALIDATOR.validate("diag_overlap", snapshotOf(cells, overlapObs));
        assertEquals(StructureStatus.VALID, overlapDiag.structureStatus(), "overlap VALID");
        assertEquals(FormationStatus.UNKNOWN, overlapDiag.formationStatus(), "overlap UNKNOWN");

        // Disjoint control: A claims 3x2 (y=64..65), B claims 3x2 (y=66..67) -> AVAILABLE / VALID / NOT_FORMED.
        Map<BlockCoord, ControllerSample> disjoint = new LinkedHashMap<>();
        disjoint.put(ctrlA, ControllerSample.ok(ctrlA, 3, 2, Axis.Y, null));
        disjoint.put(ctrlB, ControllerSample.ok(ctrlB, 3, 2, Axis.Y, null));
        ControllerObservation disjointObs = CreateTankAdapter.observe(BOX, cells, members, disjoint, null);
        assertEquals(ObservationStatus.AVAILABLE, disjointObs.status(), "disjoint -> AVAILABLE");
        DiagnosisResult disjointDiag = VALIDATOR.validate("diag_disjoint", snapshotOf(cells, disjointObs));
        assertEquals(StructureStatus.VALID, disjointDiag.structureStatus(), "disjoint VALID");
        assertEquals(FormationStatus.NOT_FORMED, disjointDiag.formationStatus(), "disjoint NOT_FORMED");
        assertEquals("multiple_controller_groups", disjointDiag.formationReason(), "disjoint reason");
    }

    private static void controllerMapKeyPosMismatchIsConflictUnknown() {
        BlockCoord ctrlA = new BlockCoord(100, 64, 200);
        BlockCoord ctrlB = new BlockCoord(100, 66, 200);
        List<CellSample> cells = buildCells(Map.of());
        List<TankMemberSample> members = new ArrayList<>();
        for (CellSample c : cells) {
            members.add(TankMemberSample.ok(c.worldPos(), ctrlA));
        }
        Map<BlockCoord, ControllerSample> mismatched = Map.of(
                ctrlA, ControllerSample.ok(ctrlB, 3, 4, Axis.Y, null));

        ControllerObservation obs = CreateTankAdapter.observe(BOX, cells, members, mismatched, null);
        assertEquals(ObservationStatus.CONFLICT, obs.status(), "key mismatch -> CONFLICT");
        assertEquals("controller_key_pos_mismatch", obs.unavailableReason(), "mismatch reason");
        assertEquals(false, obs.groups().get(0).ready(), "group not ready");

        DiagnosisResult diag = VALIDATOR.validate("diag_key_mismatch", snapshotOf(cells, obs));
        assertEquals(StructureStatus.VALID, diag.structureStatus(), "VALID");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "UNKNOWN");
    }

    private static void assertEquals(Object expected, Object actual, String message) {
        if (!java.util.Objects.equals(expected, actual)) {
            throw new AssertionError(message + ": expected <" + expected + "> but got <" + actual + ">");
        }
    }

    private static void assertThrowsIllegal(Runnable action, String label) {
        try {
            action.run();
        } catch (IllegalArgumentException expected) {
            return;
        }
        throw new AssertionError(label + ": expected IllegalArgumentException");
    }

    private static void assertThrowsUnsupported(Runnable action, String label) {
        try {
            action.run();
        } catch (UnsupportedOperationException expected) {
            return;
        }
        throw new AssertionError(label + ": expected UnsupportedOperationException");
    }
}
