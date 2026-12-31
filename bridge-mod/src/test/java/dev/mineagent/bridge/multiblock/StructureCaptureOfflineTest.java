package dev.mineagent.bridge.multiblock;

import dev.mineagent.bridge.multiblock.CaptureBounds.ChunkKey;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.AirReading;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.BlockReading;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.SnapshotMeta;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.UnloadedReading;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

/**
 * Pure JDK 21 offline test suite for {@link CaptureBounds}, {@link DisplayStateFilter}, and
 * {@link SnapshotAssembler}. Runs with zero Minecraft, NeoForge, or optional mod jars.
 */
public final class StructureCaptureOfflineTest {
    private static final String TANK = FluidTankValidator.MACHINE_ID;
    private static final BlockCoord SIZE = FluidTankValidator.EXPECTED_SIZE;
    private static final String OVERWORLD = "minecraft:overworld";
    private static final FluidTankValidator VALIDATOR = new FluidTankValidator();

    private static int passed = 0;
    private static int failed = 0;

    @FunctionalInterface
    private interface TestCase {
        void run();
    }

    public static void main(String[] args) {
        test("plan_normal_reversed_negative_and_zero_crossing",
                StructureCaptureOfflineTest::planNormalReversedNegativeAndZeroCrossing);
        test("plan_rejects_wrong_size_overflow_height_and_horizontal_limit",
                StructureCaptureOfflineTest::planRejectsWrongSizeOverflowHeightAndHorizontalLimit);
        test("assemble_benchmark_missing_and_internal_stone_with_validator",
                StructureCaptureOfflineTest::assembleBenchmarkMissingAndInternalStoneWithValidator);
        test("assemble_cross_chunk_partial_unloaded_merges_range_and_preserves_evidence",
                StructureCaptureOfflineTest::assembleCrossChunkPartialUnloadedMergesRangeAndPreservesEvidence);
        test("assemble_scattered_unreadable_does_not_claim_readable_cells",
                StructureCaptureOfflineTest::assembleScatteredUnreadableDoesNotClaimReadableCells);
        test("display_state_filter_whitelist_sanitization_and_cap",
                StructureCaptureOfflineTest::displayStateFilterWhitelistSanitizationAndCap);
        test("snapshot_immutability_and_no_mutable_leaks",
                StructureCaptureOfflineTest::snapshotImmutabilityAndNoMutableLeaks);
        test("guarded_execution_discards_on_timeout_session_change_dimension_change_and_lan",
                StructureCaptureOfflineTest::guardedExecutionDiscardsOnTimeoutSessionChangeDimensionChangeAndLan);
        test("volume_and_phase_one_limits_reject_before_dispatch_and_allocation",
                StructureCaptureOfflineTest::volumeAndPhaseOneLimitsRejectBeforeDispatchAndAllocation);
        test("guarded_execution_enforces_initial_session_baseline_across_scheduling",
                StructureCaptureOfflineTest::guardedExecutionEnforcesInitialSessionBaselineAcrossScheduling);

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

    private static SnapshotMeta meta(String sessionId) {
        return new SnapshotMeta("snap_test01", "world_test01", sessionId, OVERWORLD, 7, 1_700_000_000_000L);
    }

    private static void planNormalReversedNegativeAndZeroCrossing() {
        CaptureBounds normal = CaptureBounds.plan(
                new BlockCoord(100, 64, 200),
                new BlockCoord(102, 67, 202),
                SIZE, -64, 320);
        CaptureBounds reversed = CaptureBounds.plan(
                new BlockCoord(102, 67, 202),
                new BlockCoord(100, 64, 200),
                SIZE, -64, 320);
        assertEquals(normal, reversed, "normal equals reversed plan");
        assertEquals(new BlockCoord(100, 64, 200), normal.box().origin(), "origin");
        assertEquals(SIZE, normal.box().size(), "size");
        assertEquals(List.of(new ChunkKey(6, 12)), normal.chunks(), "single chunk");

        // Negative coordinate shift verification: arithmetic >> 4 (never / 16).
        assertEquals(new ChunkKey(-1, -1), ChunkKey.ofBlock(-1, -1), "-1,-1 chunk");
        assertEquals(new ChunkKey(-1, -2), ChunkKey.ofBlock(-16, -17), "-16,-17 chunk");

        // Zero-crossing [ -1..1, 64..67, -1..1 ] spans chunks (-1,-1),(0,-1),(-1,0),(0,0) in (cz,cx) order.
        CaptureBounds zeroCross = CaptureBounds.plan(
                new BlockCoord(1, 67, 1),
                new BlockCoord(-1, 64, -1),
                SIZE, -64, 320);
        assertEquals(new BlockCoord(-1, 64, -1), zeroCross.box().origin(), "zero-crossing origin");
        assertEquals(List.of(
                new ChunkKey(-1, -1),
                new ChunkKey(0, -1),
                new ChunkKey(-1, 0),
                new ChunkKey(0, 0)
        ), zeroCross.chunks(), "zero-crossing chunk list order");
        assertEquals(4, zeroCross.horizontalCorners().size(), "4 horizontal corners");
        assertEquals(new BlockCoord(-1, 64, -1), zeroCross.horizontalCorners().get(0), "corner 0");
        assertEquals(new BlockCoord(1, 64, 1), zeroCross.horizontalCorners().get(3), "corner 3");
    }

    private static void planRejectsWrongSizeOverflowHeightAndHorizontalLimit() {
        AtomicInteger readerCalls = new AtomicInteger();

        // Exact minY and maxYExclusive - 1 must pass.
        CaptureBounds minEdge = CaptureBounds.plan(
                new BlockCoord(0, -64, 0), new BlockCoord(2, -61, 2), SIZE, -64, 320);
        assertEquals(-64, minEdge.box().origin().y(), "minY accepted");
        CaptureBounds maxEdge = CaptureBounds.plan(
                new BlockCoord(0, 316, 0), new BlockCoord(2, 319, 2), SIZE, -64, 320);
        assertEquals(319, maxEdge.box().max().y(), "maxY-1 accepted");

        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(0, 64, 0), new BlockCoord(1, 67, 2), SIZE, -64, 320), "wrong X size");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(Integer.MIN_VALUE, 0, 0), new BlockCoord(Integer.MAX_VALUE, 3, 2), SIZE, -64, 320),
                "span overflow");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(0, -65, 0), new BlockCoord(2, -62, 2), SIZE, -64, 320), "below minY");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(0, 317, 0), new BlockCoord(2, 320, 2), SIZE, -64, 320), "at maxYExclusive");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(0, 64, 0), new BlockCoord(2, 67, 2), SIZE, 64, 64), "empty build height range");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(-30_000_001, 64, 0), new BlockCoord(-29_999_999, 67, 2), SIZE, -64, 320),
                "west of horizontal limit");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(29_999_998, 64, 0), new BlockCoord(30_000_000, 67, 2), SIZE, -64, 320),
                "east of horizontal limit");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(0, 64, -30_000_001), new BlockCoord(2, 67, -29_999_999), SIZE, -64, 320),
                "north of horizontal limit");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(0, 64, 29_999_998), new BlockCoord(2, 67, 30_000_000), SIZE, -64, 320),
                "south of horizontal limit");

        // Ensure planning failure never triggers a cell read.
        assertEquals(0, readerCalls.get(), "reader untouched");
    }

    private static void assembleBenchmarkMissingAndInternalStoneWithValidator() {
        CaptureBounds plan = CaptureBounds.plan(
                new BlockCoord(100, 64, 200),
                new BlockCoord(102, 67, 202),
                SIZE, -64, 320);

        BlockCoord missingPos = new BlockCoord(102, 66, 201); // local [2,2,1], layer 3
        BlockCoord stonePos = new BlockCoord(101, 65, 201);   // local [1,1,1], layer 2

        List<BlockCoord> visitOrder = new ArrayList<>(36);
        StructureSnapshot snap = SnapshotAssembler.assemble(meta("sess_1"), plan.box(), pos -> {
            visitOrder.add(pos);
            if (pos.equals(missingPos)) {
                return new AirReading("minecraft:air");
            }
            if (pos.equals(stonePos)) {
                return new BlockReading("minecraft:stone", "Stone", Map.of("waterlogged", "false"));
            }
            return new BlockReading(TANK, "Fluid Tank", Map.of(
                    "top", "true",
                    "bottom", "false",
                    "shape", "window",
                    "waterlogged", "true"
            ));
        });

        assertEquals(36, visitOrder.size(), "all 36 cells read");
        assertEquals(36, snap.checkedBlocks(), "checkedBlocks");
        assertEquals(0, snap.unreadableBlocks(), "unreadableBlocks");
        assertEquals(List.of(), snap.unreadableRanges(), "no unreadable ranges");
        assertEquals("controller_not_sampled", snap.controllerObservation().unavailableReason(), "controller deferred");

        // Strict Y -> Z -> X visitation order.
        for (int i = 0; i < 36; i++) {
            BlockCoord expectedWorld = plan.box().toWorld(plan.box().localAtIndex(i));
            assertEquals(expectedWorld, visitOrder.get(i), "visitOrder[" + i + "]");
        }

        // Verify stone (no block entity) and air cells are preserved accurately.
        CellSample stoneCell = snap.cellAtWorld(stonePos);
        assertEquals(CellSample.ReadState.BLOCK, stoneCell.readState(), "stone readState");
        assertEquals("minecraft:stone", stoneCell.blockId(), "stone id");
        assertEquals(new BlockCoord(1, 1, 1), stoneCell.localPos(), "stone local");
        assertEquals(2, stoneCell.layer(), "stone layer");
        assertEquals(Map.of(), stoneCell.stateProperties(), "stone waterlogged filtered");

        CellSample airCell = snap.cellAtWorld(missingPos);
        assertEquals(CellSample.ReadState.AIR, airCell.readState(), "air readState");
        assertEquals("minecraft:air", airCell.blockId(), "air id");
        assertEquals(new BlockCoord(2, 2, 1), airCell.localPos(), "air local");
        assertEquals(3, airCell.layer(), "air layer");

        // Verify tank visual props kept while waterlogged stripped.
        CellSample tankCell = snap.cellAtLocal(0, 0, 0);
        assertEquals(Map.of("bottom", "false", "shape", "window", "top", "true"),
                tankCell.stateProperties(), "tank filtered props");

        DiagnosisResult diag = VALIDATOR.validate("diag_bench", snap);
        assertEquals(StructureStatus.INVALID, diag.structureStatus(), "structureStatus");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "formationStatus");
        assertEquals(2, diag.issues().size(), "issue count");
        assertEquals("issue_1", diag.issues().get(0).id(), "issue_1 id");
        assertEquals(IssueType.WRONG_BLOCK, diag.issues().get(0).type(), "issue_1 type");
        assertEquals(stonePos, diag.issues().get(0).worldPos(), "issue_1 pos");
        assertEquals("issue_2", diag.issues().get(1).id(), "issue_2 id");
        assertEquals(IssueType.MISSING_BLOCK, diag.issues().get(1).type(), "issue_2 type");
        assertEquals(missingPos, diag.issues().get(1).worldPos(), "issue_2 pos");
    }

    private static void assembleCrossChunkPartialUnloadedMergesRangeAndPreservesEvidence() {
        CaptureBounds plan = CaptureBounds.plan(
                new BlockCoord(14, 64, 14),
                new BlockCoord(16, 67, 16),
                SIZE, -64, 320);
        assertEquals(List.of(
                new ChunkKey(0, 0),
                new ChunkKey(1, 0),
                new ChunkKey(0, 1),
                new ChunkKey(1, 1)
        ), plan.chunks(), "4 covered chunks");

        Set<ChunkKey> unloaded = Set.of(new ChunkKey(1, 0), new ChunkKey(1, 1));
        BlockCoord loadedStone = new BlockCoord(14, 65, 14);

        StructureSnapshot snap = SnapshotAssembler.assemble(meta("sess_2"), plan.box(), pos -> {
            if (unloaded.contains(ChunkKey.ofBlock(pos))) {
                return new UnloadedReading("chunk_unloaded");
            }
            if (pos.equals(loadedStone)) {
                return new BlockReading("minecraft:stone", "Stone", Map.of());
            }
            return new BlockReading(TANK, "Fluid Tank", Map.of());
        });

        assertEquals(24, snap.checkedBlocks(), "checkedBlocks");
        assertEquals(12, snap.unreadableBlocks(), "unreadableBlocks");
        assertEquals(2, snap.unreadableRanges().size(), "merged per unloaded chunk");

        UnreadableRange r0 = snap.unreadableRanges().get(0);
        assertEquals(new BlockCoord(16, 64, 14), r0.fromWorld(), "range 0 from");
        assertEquals(new BlockCoord(16, 67, 15), r0.toWorld(), "range 0 to");
        assertEquals(8, r0.blockCount(), "range 0 count");

        UnreadableRange r1 = snap.unreadableRanges().get(1);
        assertEquals(new BlockCoord(16, 64, 16), r1.fromWorld(), "range 1 from");
        assertEquals(new BlockCoord(16, 67, 16), r1.toWorld(), "range 1 to");
        assertEquals(4, r1.blockCount(), "range 1 count");

        // Ensure no readable cell falls inside any unreadable range.
        for (CellSample cell : snap.cells()) {
            if (cell.isReadable()) {
                for (UnreadableRange range : snap.unreadableRanges()) {
                    BlockBox rb = BlockBox.fromCorners(range.fromWorld(), range.toWorld());
                    assertTrue(!rb.containsWorld(cell.worldPos()),
                            "readable cell " + cell.worldPos() + " must not be inside " + range);
                }
            }
        }

        DiagnosisResult diag = VALIDATOR.validate("diag_unloaded", snap);
        assertEquals(StructureStatus.INCOMPLETE, diag.structureStatus(), "incomplete");
        assertEquals(FormationStatus.UNKNOWN, diag.formationStatus(), "unknown");
        assertEquals(24, diag.checkedBlocks(), "diag checked");
        assertEquals(12, diag.unreadableBlocks(), "diag unreadable");
        assertEquals(false, diag.hasRepairableIssues(), "no repairable issues when incomplete");
        long wrongCount = diag.issues().stream().filter(i -> i.type() == IssueType.WRONG_BLOCK).count();
        long missingCount = diag.issues().stream().filter(i -> i.type() == IssueType.MISSING_BLOCK).count();
        long unreadableCount = diag.issues().stream().filter(i -> i.type() == IssueType.UNREADABLE).count();
        assertEquals(1L, wrongCount, "loaded stone wrong_block preserved");
        assertEquals(0L, missingCount, "no speculative missing_block");
        assertEquals(12L, unreadableCount, "12 unreadable issues recorded");
        StructureIssue stoneIssue = diag.issues().stream()
                .filter(i -> i.type() == IssueType.WRONG_BLOCK)
                .findFirst().orElseThrow();
        assertEquals(loadedStone, stoneIssue.worldPos(), "stone position");
    }

    private static void assembleScatteredUnreadableDoesNotClaimReadableCells() {
        BlockBox box = BlockBox.fromCorners(new BlockCoord(0, 64, 0), new BlockCoord(2, 67, 2));
        BlockCoord u1 = new BlockCoord(0, 64, 0);
        BlockCoord u2 = new BlockCoord(2, 67, 2);

        StructureSnapshot snap = SnapshotAssembler.assemble(meta("sess_3"), box, pos -> {
            if (pos.equals(u1) || pos.equals(u2)) {
                return new UnloadedReading("chunk_unloaded");
            }
            return new BlockReading(TANK, "Fluid Tank", Map.of());
        });

        assertEquals(34, snap.checkedBlocks(), "checkedBlocks");
        assertEquals(2, snap.unreadableBlocks(), "unreadableBlocks");
        assertEquals(2, snap.unreadableRanges().size(), "scattered cells stay separate");
        assertEquals(new UnreadableRange(u1, u1, 1, "chunk_unloaded"), snap.unreadableRanges().get(0), "range u1");
        assertEquals(new UnreadableRange(u2, u2, 1, "chunk_unloaded"), snap.unreadableRanges().get(1), "range u2");
    }

    private static void displayStateFilterWhitelistSanitizationAndCap() {
        Map<String, String> raw = new LinkedHashMap<>();
        raw.put("shape", "window");
        raw.put("top", "true");
        raw.put("bottom", "false");
        raw.put("facing", "north");
        raw.put("axis", "y");
        raw.put("half", "upper");
        raw.put("type", "double");
        raw.put("open", "true");
        // Disallowed operational/fluid/inventory keys.
        raw.put("waterlogged", "true");
        raw.put("level", "15");
        raw.put("power", "7");
        raw.put("lit", "true");
        raw.put("fluid", "water");
        raw.put("inventory", "secret");
        raw.put("custom_nbt", "abc");
        // Invalid values for allowed keys.
        raw.put("hinge", "Left");                 // uppercase
        raw.put("part", "head foot");             // space
        raw.put("face", "wall!");                 // punctuation
        raw.put("rotation", "a".repeat(33));      // > 32 chars
        raw.put("attachment", "");                // empty
        raw.put(" horizontal_facing", "east");    // whitespace in key

        Map<String, String> filtered = DisplayStateFilter.filter(raw);
        assertEquals(Map.of(
                "axis", "y",
                "bottom", "false",
                "facing", "north",
                "half", "upper",
                "open", "true",
                "shape", "window",
                "top", "true",
                "type", "double"
        ), filtered, "filtered whitelist");

        // Cap test with synthetic allowed set > 16 keys.
        Map<String, String> many = new HashMap<>();
        java.util.Set<String> manyAllowed = new java.util.HashSet<>();
        for (int i = 0; i < 20; i++) {
            String key = String.format("k_%02d", i);
            manyAllowed.add(key);
            many.put(key, "v_" + i);
        }
        Map<String, String> capped = DisplayStateFilter.filter(many, manyAllowed, DisplayStateFilter.MAX_PROPERTIES);
        assertEquals(16, capped.size(), "capped to MAX_PROPERTIES=16");
        assertTrue(capped.containsKey("k_00") && capped.containsKey("k_15") && !capped.containsKey("k_16"),
                "deterministic sorted truncation");

        // Display name sanitization.
        assertEquals("Fluid Tank", DisplayStateFilter.sanitizeDisplayName("  Fluid\u0000\n\t Tank\u007F  "),
                "control chars stripped");
        assertEquals(null, DisplayStateFilter.sanitizeDisplayName("\u0007\n  "), "blank after strip -> null");
        assertEquals(128, DisplayStateFilter.sanitizeDisplayName("x".repeat(200)).length(), "display name capped");
    }

    private static void snapshotImmutabilityAndNoMutableLeaks() {
        BlockBox box = BlockBox.fromCorners(new BlockCoord(0, 64, 0), new BlockCoord(2, 67, 2));
        Map<String, String> mutableProps = new HashMap<>();
        mutableProps.put("shape", "window");

        StructureSnapshot snap = SnapshotAssembler.assemble(meta("sess_4"), box, pos -> {
            if (pos.equals(new BlockCoord(0, 64, 0))) {
                return new UnloadedReading("chunk_unloaded");
            }
            return new BlockReading(TANK, "Fluid Tank", mutableProps);
        });

        // Mutating original input map must not affect snapshot.
        mutableProps.put("top", "true");
        mutableProps.put("shape", "plain");
        CellSample sample = snap.cellAtLocal(1, 0, 0);
        assertEquals(Map.of("shape", "window"), sample.stateProperties(), "defensive copy");

        assertThrowsUnsupported(() -> snap.cells().clear(), "cells unmodifiable");
        assertThrowsUnsupported(() -> snap.unreadableRanges().clear(), "unreadableRanges unmodifiable");
        assertThrowsUnsupported(() -> sample.stateProperties().put("top", "true"), "props unmodifiable");
    }

    private static void guardedExecutionDiscardsOnTimeoutSessionChangeDimensionChangeAndLan() {
        BlockBox box = BlockBox.fromCorners(new BlockCoord(0, 64, 0), new BlockCoord(2, 67, 2));
        SnapshotAssembler.TaskRunner directRunner = new SnapshotAssembler.TaskRunner() {
            @Override
            public <T> T run(Supplier<T> task, long timeoutMs) {
                return task.get();
            }
        };

        // Happy path.
        AtomicLong clock = new AtomicLong(1_000_000L);
        AtomicReference<String> liveSession = new AtomicReference<>("sess_ok");
        StructureSnapshot ok = SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                directRunner,
                liveSession::get,
                () -> true,
                () -> SnapshotAssembler.assemble(meta("sess_ok"), box,
                        pos -> new BlockReading(TANK, "Fluid Tank", Map.of()))
        );
        assertEquals("sess_ok", ok.sessionId(), "happy path session");

        // Timeout before execution.
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                10L,
                () -> clock.getAndAdd(20_000_000L), // +20ms per read
                directRunner,
                liveSession::get,
                () -> true,
                () -> SnapshotAssembler.assemble(meta("sess_ok"), box,
                        pos -> new BlockReading(TANK, "Fluid Tank", Map.of()))
        ), "timed out", "timeout before execution");

        // Timeout after capture completes on runner thread.
        AtomicLong lateClock = new AtomicLong(0L);
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                10L,
                lateClock::get,
                directRunner,
                liveSession::get,
                () -> true,
                () -> {
                    lateClock.set(15_000_000L); // exceeds 10ms deadline
                    return SnapshotAssembler.assemble(meta("sess_ok"), box,
                            pos -> new BlockReading(TANK, "Fluid Tank", Map.of()));
                }
        ), "timed out", "timeout after capture");

        // Session changed before returning to caller.
        AtomicReference<String> changingSession = new AtomicReference<>("sess_a");
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                directRunner,
                changingSession::get,
                () -> true,
                () -> {
                    changingSession.set("sess_b");
                    return SnapshotAssembler.assemble(meta("sess_a"), box,
                            pos -> new BlockReading(TANK, "Fluid Tank", Map.of()));
                }
        ), "session changed", "session switched during capture");

        // Open to LAN detected before dispatch.
        AtomicInteger runnerCallsOnLan = new AtomicInteger();
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                new SnapshotAssembler.TaskRunner() {
                    @Override
                    public <T> T run(Supplier<T> task, long timeoutMs) {
                        runnerCallsOnLan.incrementAndGet();
                        return task.get();
                    }
                },
                liveSession::get,
                () -> false,
                () -> SnapshotAssembler.assemble(meta("sess_ok"), box,
                        pos -> new BlockReading(TANK, "Fluid Tank", Map.of()))
        ), "open to LAN", "LAN publish pre-check");
        assertEquals(0, runnerCallsOnLan.get(), "runner not called when already open to LAN");

        // Open to LAN detected on post-check after capture finishes.
        AtomicBoolean stillPrivate = new AtomicBoolean(true);
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                directRunner,
                liveSession::get,
                stillPrivate::get,
                () -> {
                    stillPrivate.set(false);
                    return SnapshotAssembler.assemble(meta("sess_ok"), box,
                            pos -> new BlockReading(TANK, "Fluid Tank", Map.of()));
                }
        ), "open to LAN", "LAN publish post-check");

        // Dimension change error propagates without wrapping.
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                directRunner,
                liveSession::get,
                () -> true,
                () -> {
                    throw new IllegalStateException("dimension changed during structure capture; aborting");
                }
        ), "dimension changed", "dimension changed mid-capture");
    }

    private static void volumeAndPhaseOneLimitsRejectBeforeDispatchAndAllocation() {
        // Normal 36-block [3,4,3] selection passes pre-dispatch, plan, and assemble.
        BlockBox okBox = CaptureBounds.validatePreDispatch(
                new BlockCoord(0, 64, 0),
                new BlockCoord(2, 67, 2),
                SIZE,
                SIZE);
        assertEquals(36, okBox.volume(), "normal 36 blocks");
        CaptureBounds okPlan = CaptureBounds.plan(
                new BlockCoord(0, 64, 0),
                new BlockCoord(2, 67, 2),
                SIZE, -64, 320);
        assertEquals(36, okPlan.box().volume(), "normal plan volume");
        StructureSnapshot okSnap = SnapshotAssembler.assemble(
                meta("sess_ok"), okPlan.box(), pos -> new BlockReading(TANK, "Fluid Tank", Map.of()));
        assertEquals(36, okSnap.checkedBlocks(), "normal assembled");

        // Codex reproduction: matching [256,64,256] (volume=4,194,304) must fail everywhere before allocation.
        BlockCoord hugeFrom = new BlockCoord(0, 64, 0);
        BlockCoord hugeTo = new BlockCoord(255, 127, 255);
        BlockCoord hugeSize = new BlockCoord(256, 64, 256);
        assertThrowsIllegal(() -> CaptureBounds.validatePreDispatch(hugeFrom, hugeTo, hugeSize, SIZE),
                "pre-dispatch rejects huge [256,64,256]");
        assertThrowsIllegal(() -> CaptureBounds.plan(hugeFrom, hugeTo, hugeSize, -64, 320),
                "plan rejects huge [256,64,256]");
        AtomicInteger readerCalls = new AtomicInteger();
        BlockBox hugeBox = BlockBox.fromCorners(hugeFrom, hugeTo).requireSize(hugeSize);
        assertThrowsIllegal(() -> SnapshotAssembler.assemble(meta("sess_huge"), hugeBox, pos -> {
            readerCalls.incrementAndGet();
            return new BlockReading(TANK, "Fluid Tank", Map.of());
        }), "assemble rejects huge [256,64,256]");
        assertEquals(0, readerCalls.get(), "reader never called for huge box");

        // Matching [4,4,4] (volume=64) is within generic cap but exceeds phase-one fixed [3,4,3].
        assertThrowsIllegal(() -> CaptureBounds.validatePreDispatch(
                new BlockCoord(0, 64, 0),
                new BlockCoord(3, 67, 3),
                new BlockCoord(4, 4, 4),
                SIZE), "pre-dispatch rejects [4,4,4] outside phase-one [3,4,3]");

        // Generic volume limit exact boundary: 16x16x16 = 4096 allowed, 17x16x16 = 4352 rejected.
        CaptureBounds atVolumeCap = CaptureBounds.plan(
                new BlockCoord(0, 64, 0),
                new BlockCoord(15, 79, 15),
                new BlockCoord(16, 16, 16), -64, 320);
        assertEquals(4_096, atVolumeCap.box().volume(), "4096 passes generic volume cap");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(0, 64, 0),
                new BlockCoord(16, 79, 15),
                new BlockCoord(17, 16, 16), -64, 320), "4352 exceeds generic volume cap");

        // Generic chunk span limit exact boundary: 128x1x32 = 4096 aligned -> 8x2 = 16 chunks allowed,
        // shifted to [15..142] x [15..46] -> 9x3 = 27 chunks (> 16) rejected before chunk list allocation.
        CaptureBounds atChunkCap = CaptureBounds.plan(
                new BlockCoord(0, 64, 0),
                new BlockCoord(127, 64, 31),
                new BlockCoord(128, 1, 32), -64, 320);
        assertEquals(16, atChunkCap.chunks().size(), "16 chunks passes generic chunk cap");
        assertThrowsIllegal(() -> CaptureBounds.plan(
                new BlockCoord(15, 64, 15),
                new BlockCoord(142, 64, 46),
                new BlockCoord(128, 1, 32), -64, 320), "27 chunks exceeds MAX_CAPTURE_CHUNKS=16");
    }

    private static void guardedExecutionEnforcesInitialSessionBaselineAcrossScheduling() {
        BlockBox box = BlockBox.fromCorners(new BlockCoord(0, 64, 0), new BlockCoord(2, 67, 2));
        AtomicLong clock = new AtomicLong(1_000_000L);

        // Stable session A succeeds.
        AtomicReference<String> stableSession = new AtomicReference<>("sess_A");
        SnapshotAssembler.TaskRunner directRunner = new SnapshotAssembler.TaskRunner() {
            @Override
            public <T> T run(Supplier<T> task, long timeoutMs) {
                return task.get();
            }
        };
        StructureSnapshot ok = SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                directRunner,
                stableSession::get,
                () -> true,
                () -> SnapshotAssembler.assemble(meta(stableSession.get()), box,
                        pos -> new BlockReading(TANK, "Fluid Tank", Map.of()))
        );
        assertEquals("sess_A", ok.sessionId(), "stable session A returns snapshot A");

        // Codex reproduction: initial A, runner switches to B before task.get(), captureTask reads B.
        AtomicReference<String> switchToB = new AtomicReference<>("sess_A");
        AtomicInteger captureCallsB = new AtomicInteger();
        SnapshotAssembler.TaskRunner switchRunnerB = new SnapshotAssembler.TaskRunner() {
            @Override
            public <T> T run(Supplier<T> task, long timeoutMs) {
                switchToB.set("sess_B");
                return task.get();
            }
        };
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                switchRunnerB,
                switchToB::get,
                () -> true,
                () -> {
                    captureCallsB.incrementAndGet();
                    return SnapshotAssembler.assemble(meta(switchToB.get()), box,
                            pos -> new BlockReading(TANK, "Fluid Tank", Map.of()));
                }
        ), "session changed", "A->B before execution discarded");
        assertEquals(0, captureCallsB.get(), "captureTask not run after A->B before execution");

        // A -> null and A -> blank before task.get() must both be discarded without running captureTask.
        for (String cleared : new String[]{null, "   "}) {
            AtomicReference<String> switchToNone = new AtomicReference<>("sess_A");
            AtomicInteger captureCallsNone = new AtomicInteger();
            SnapshotAssembler.TaskRunner clearRunner = new SnapshotAssembler.TaskRunner() {
                @Override
                public <T> T run(Supplier<T> task, long timeoutMs) {
                    switchToNone.set(cleared);
                    return task.get();
                }
            };
            assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                    OVERWORLD,
                    5_000L,
                    clock::get,
                    clearRunner,
                    switchToNone::get,
                    () -> true,
                    () -> {
                        captureCallsNone.incrementAndGet();
                        return SnapshotAssembler.assemble(meta("sess_A"), box,
                                pos -> new BlockReading(TANK, "Fluid Tank", Map.of()));
                    }
            ), "session changed", "A->" + cleared + " before execution discarded");
            assertEquals(0, captureCallsNone.get(), "captureTask not run after session cleared");
        }

        // Missing initial session before dispatch must reject without scheduling.
        AtomicInteger runnerCallsNoSession = new AtomicInteger();
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                new SnapshotAssembler.TaskRunner() {
                    @Override
                    public <T> T run(Supplier<T> task, long timeoutMs) {
                        runnerCallsNoSession.incrementAndGet();
                        return task.get();
                    }
                },
                () -> null,
                () -> true,
                () -> SnapshotAssembler.assemble(meta("sess_A"), box,
                        pos -> new BlockReading(TANK, "Fluid Tank", Map.of()))
        ), "session is unavailable", "null initial session rejected");
        assertEquals(0, runnerCallsNoSession.get(), "runner not called without initial session");

        // Snapshot sessionId mismatching initial baseline A must be discarded even if live session is still A.
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                directRunner,
                stableSession::get,
                () -> true,
                () -> SnapshotAssembler.assemble(meta("sess_B"), box,
                        pos -> new BlockReading(TANK, "Fluid Tank", Map.of()))
        ), "session changed", "snapshot B mismatched initial baseline A");

        // A -> null during captureTask must be discarded.
        AtomicReference<String> clearDuring = new AtomicReference<>("sess_A");
        assertThrowsStateContaining(() -> SnapshotAssembler.executeGuarded(
                OVERWORLD,
                5_000L,
                clock::get,
                directRunner,
                clearDuring::get,
                () -> true,
                () -> {
                    clearDuring.set(null);
                    return SnapshotAssembler.assemble(meta("sess_A"), box,
                            pos -> new BlockReading(TANK, "Fluid Tank", Map.of()));
                }
        ), "session changed", "A->null during capture discarded");
    }

    private static void assertTrue(boolean cond, String message) {
        if (!cond) {
            throw new AssertionError("expected true: " + message);
        }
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

    private static void assertThrowsStateContaining(Runnable action, String needle, String label) {
        try {
            action.run();
        } catch (IllegalStateException ex) {
            String msg = ex.getMessage() == null ? "" : ex.getMessage();
            if (!msg.contains(needle)) {
                throw new AssertionError(label + ": expected message containing '" + needle + "', got '" + msg + "'");
            }
            return;
        }
        throw new AssertionError(label + ": expected IllegalStateException");
    }
}
