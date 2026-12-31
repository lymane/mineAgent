package dev.mineagent.bridge.multiblock;

import dev.mineagent.bridge.multiblock.ControllerObservation.Axis;
import dev.mineagent.bridge.multiblock.ControllerObservation.ControllerGroup;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.DiagnosisRecord;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.FreshnessCheck;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.FreshnessStatus;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.InvalidationEvent;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.LookupResult;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.LookupStatus;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.RequestTicket;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.AirReading;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.BlockReading;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.SnapshotMeta;
import dev.mineagent.bridge.multiblock.SnapshotAssembler.UnloadedReading;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ErrorCode;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.RuntimeContext;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ValidationException;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ValidationRequest;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ValidationResponse;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Pure JDK 21 offline test suite for {@link DiagnosisSessionStore} and
 * {@link ValidationCoordinator}. Runs with zero Minecraft, NeoForge, Create, or Gson jars.
 */
public final class DiagnosisLifecycleTest {
    private static final String TANK = FluidTankValidator.MACHINE_ID;
    private static final String OVERWORLD = "minecraft:overworld";
    private static final String NETHER = "minecraft:the_nether";
    private static final BlockCoord FROM = new BlockCoord(100, 64, 200);
    private static final BlockCoord TO = new BlockCoord(102, 67, 202);
    private static final BlockBox BOX = BlockBox.fromCorners(FROM, TO);
    private static final FluidTankValidator VALIDATOR = new FluidTankValidator();

    private static int passed = 0;
    private static int failed = 0;

    @FunctionalInterface
    private interface TestCase {
        void run() throws Exception;
    }

    public static void main(String[] args) {
        test("valid_response_summary_and_no_ponder_degradation",
                DiagnosisLifecycleTest::validResponseSummaryAndNoPonderDegradation);
        test("rejects_invalid_args_lan_expired_session_missing_create_and_timeout",
                DiagnosisLifecycleTest::rejectsInvalidArgsLanExpiredSessionMissingCreateAndTimeout);
        test("concurrent_out_of_order_newer_request_wins_and_invalidates_old",
                DiagnosisLifecycleTest::concurrentOutOfOrderNewerRequestWinsAndInvalidatesOld);
        test("invalidation_events_release_data_and_block_in_flight_commit",
                DiagnosisLifecycleTest::invalidationEventsReleaseDataAndBlockInFlightCommit);
        test("verify_freshness_detects_block_change_controller_change_session_and_dimension",
                DiagnosisLifecycleTest::verifyFreshnessDetectsBlockChangeControllerChangeSessionAndDimension);
        test("precheck_paused_earlier_request_cannot_overwrite_or_clear_later_request",
                DiagnosisLifecycleTest::precheckPausedEarlierRequestCannotOverwriteOrClearLaterRequest);
        test("stale_verify_freshness_failure_preserves_newer_world_record_and_in_flight_request",
                DiagnosisLifecycleTest::staleVerifyFreshnessFailurePreservesNewerWorldRecordAndInFlightRequest);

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

    private static ValidationRequest tankRequest(String sessionId) {
        return new ValidationRequest(TANK, OVERWORLD, FROM, TO, null, sessionId, 5_000L);
    }

    private static StructureSnapshot buildGapSnapshot(String snapId, String sessionId, BlockCoord gap, ControllerObservation obs) {
        SnapshotMeta meta = new SnapshotMeta(snapId, "world_test01", sessionId, OVERWORLD, 5, 1_700_000_000_000L);
        return SnapshotAssembler.assemble(
                meta,
                BOX,
                pos -> pos.equals(gap) ? new AirReading("minecraft:air") : new BlockReading(TANK, "Fluid Tank", Map.of()),
                cells -> obs);
    }

    private static StructureSnapshot buildFullSnapshot(String snapId, String sessionId, ControllerObservation obs) {
        SnapshotMeta meta = new SnapshotMeta(snapId, "world_test01", sessionId, OVERWORLD, 5, 1_700_000_000_000L);
        return SnapshotAssembler.assemble(
                meta,
                BOX,
                pos -> new BlockReading(TANK, "Fluid Tank", Map.of()),
                cells -> obs);
    }

    private static StructureSnapshot buildIncompleteSnapshot(String snapId, String sessionId) {
        SnapshotMeta meta = new SnapshotMeta(snapId, "world_test01", sessionId, OVERWORLD, 5, 1_700_000_000_000L);
        return SnapshotAssembler.assemble(
                meta,
                BOX,
                pos -> pos.x() == 102 ? new UnloadedReading("chunk_unloaded") : new BlockReading(TANK, "Fluid Tank", Map.of()),
                cells -> ControllerObservation.unavailable("structure_incomplete"));
    }

    private static ControllerObservation formedObs() {
        return ControllerObservation.available("test_create", List.of(
                new ControllerGroup(FROM, 3, 4, Axis.Y, BOX, 36, true, true, null)));
    }

    private static ControllerObservation splitNotFormedObs() {
        BlockCoord ctrlB = new BlockCoord(100, 66, 200);
        return ControllerObservation.available("test_create", List.of(
                new ControllerGroup(FROM, 3, 2, Axis.Y,
                        BlockBox.fromCorners(FROM, new BlockCoord(102, 65, 202)), 18, true, true, null),
                new ControllerGroup(ctrlB, 3, 2, Axis.Y,
                        BlockBox.fromCorners(ctrlB, TO), 18, true, true, null)));
    }

    private static RuntimeContext stubContext(
            boolean running,
            boolean openToLan,
            String sessionId,
            boolean machineAvailable,
            String machineReason,
            boolean ponderAvailable,
            String ponderReason,
            java.util.function.Function<ValidationRequest, StructureSnapshot> capturer
    ) {
        return new RuntimeContext() {
            @Override
            public boolean serverRunning() {
                return running;
            }

            @Override
            public boolean openToLan() {
                return openToLan;
            }

            @Override
            public String liveSessionId() {
                return sessionId;
            }

            @Override
            public boolean machineAvailable(String machineId) {
                return machineAvailable;
            }

            @Override
            public String machineUnavailableReason(String machineId) {
                return machineReason;
            }

            @Override
            public boolean ponderAvailable() {
                return ponderAvailable;
            }

            @Override
            public String ponderUnavailableReason() {
                return ponderReason;
            }

            @Override
            public StructureSnapshot captureSnapshot(ValidationRequest request) {
                return capturer.apply(request);
            }
        };
    }

    private static void validResponseSummaryAndNoPonderDegradation() {
        DiagnosisSessionStore store = new DiagnosisSessionStore();
        BlockCoord gap = new BlockCoord(102, 66, 201);

        // No Ponder player -> canPreview=false with reason, full diagnosis preserved.
        ValidationResponse noPonder = ValidationCoordinator.execute(
                tankRequest("sess_1"),
                stubContext(true, false, "sess_1", true, null, false, "pondererlib_mod_not_loaded",
                        req -> buildGapSnapshot("snap_001", "sess_1", gap,
                                ControllerObservation.unavailable("controller_not_ready"))),
                store, VALIDATOR);

        assertEquals("diag_001", noPonder.diagnosis().diagnosisId(), "diagnosisId");
        assertEquals("snap_001", noPonder.diagnosis().snapshotId(), "snapshotId");
        assertEquals(StructureStatus.INVALID, noPonder.diagnosis().structureStatus(), "structureStatus");
        assertEquals(FormationStatus.UNKNOWN, noPonder.diagnosis().formationStatus(), "formationStatus");
        assertEquals(1, noPonder.diagnosis().issueCount(), "issueCount");
        assertEquals(List.of(new MaterialRequirement(TANK, 1)), noPonder.diagnosis().materials(), "materials");
        assertEquals(false, noPonder.ponderAvailable(), "ponderAvailable false");
        assertEquals(false, noPonder.canPreview(), "canPreview false");
        assertEquals("ponder_unavailable", noPonder.previewBlockedReason(), "previewBlockedReason");
        assertEquals("pondererlib_mod_not_loaded", noPonder.ponderUnavailableReason(), "ponderUnavailableReason");

        // Ponder available + single missing block -> canPreview=true.
        ValidationResponse withPonder = ValidationCoordinator.execute(
                tankRequest("sess_1"),
                stubContext(true, false, "sess_1", true, null, true, null,
                        req -> buildGapSnapshot("snap_002", "sess_1", gap,
                                ControllerObservation.unavailable("controller_not_ready"))),
                store, VALIDATOR);
        assertEquals("diag_002", withPonder.diagnosis().diagnosisId(), "second diagnosisId");
        assertEquals(true, withPonder.canPreview(), "canPreview true");
        assertEquals(null, withPonder.previewBlockedReason(), "blockedReason null");

        // Formed 36/36 -> canPreview=false (no_issues).
        ValidationResponse formed = ValidationCoordinator.execute(
                tankRequest("sess_1"),
                stubContext(true, false, "sess_1", true, null, true, null,
                        req -> buildFullSnapshot("snap_003", "sess_1", formedObs())),
                store, VALIDATOR);
        assertEquals(true, formed.diagnosis().isTargetFormed(), "isTargetFormed");
        assertEquals(false, formed.canPreview(), "formed canPreview false");
        assertEquals("no_issues", formed.previewBlockedReason(), "no_issues");

        // Geometry valid but NOT_FORMED -> canPreview=false (formation_only_no_repair_evidence).
        ValidationResponse split = ValidationCoordinator.execute(
                tankRequest("sess_1"),
                stubContext(true, false, "sess_1", true, null, true, null,
                        req -> buildFullSnapshot("snap_004", "sess_1", splitNotFormedObs())),
                store, VALIDATOR);
        assertEquals(StructureStatus.VALID, split.diagnosis().structureStatus(), "split VALID");
        assertEquals(FormationStatus.NOT_FORMED, split.diagnosis().formationStatus(), "split NOT_FORMED");
        assertEquals(false, split.canPreview(), "split canPreview false");
        assertEquals("formation_only_no_repair_evidence", split.previewBlockedReason(), "formation_only");

        // Incomplete (unreadable cells) -> canPreview=false (structure_incomplete).
        ValidationResponse incomplete = ValidationCoordinator.execute(
                tankRequest("sess_1"),
                stubContext(true, false, "sess_1", true, null, true, null,
                        req -> buildIncompleteSnapshot("snap_005", "sess_1")),
                store, VALIDATOR);
        assertEquals(StructureStatus.INCOMPLETE, incomplete.diagnosis().structureStatus(), "INCOMPLETE");
        assertEquals(false, incomplete.canPreview(), "incomplete canPreview false");
        assertEquals("structure_incomplete", incomplete.previewBlockedReason(), "structure_incomplete");
    }

    private static void rejectsInvalidArgsLanExpiredSessionMissingCreateAndTimeout() {
        DiagnosisSessionStore store = new DiagnosisSessionStore();
        BlockCoord gap = new BlockCoord(102, 66, 201);
        ValidationResponse initial = ValidationCoordinator.execute(
                tankRequest("sess_ok"),
                stubContext(true, false, "sess_ok", true, null, true, null,
                        req -> buildGapSnapshot("snap_init", "sess_ok", gap, formedObs())),
                store, VALIDATOR);
        assertEquals("diag_001", initial.diagnosis().diagnosisId(), "initial record active");

        // Invalid request arguments must reject with INVALID_ARGUMENT without clearing existing record.
        assertThrowsCode(ErrorCode.INVALID_ARGUMENT,
                () -> new ValidationRequest("mekanism:tank", OVERWORLD, FROM, TO, null, null, 5_000L),
                "unsupported machine");
        assertThrowsCode(ErrorCode.INVALID_ARGUMENT,
                () -> new ValidationRequest(TANK, " ", FROM, TO, null, null, 5_000L),
                "blank dimension");
        assertThrowsCode(ErrorCode.INVALID_ARGUMENT,
                () -> new ValidationRequest(TANK, OVERWORLD, FROM, new BlockCoord(103, 67, 202), null, null, 5_000L),
                "wrong size [4,4,3]");
        assertThrowsCode(ErrorCode.INVALID_ARGUMENT,
                () -> new ValidationRequest(TANK, OVERWORLD, FROM, TO, null, null, 99_999L),
                "timeout out of range");
        assertEquals(true, store.current("sess_ok", OVERWORLD).isPresent(), "invalid args do not clear active record");

        // Open to LAN -> NOT_SINGLEPLAYER.
        assertThrowsCode(ErrorCode.NOT_SINGLEPLAYER,
                () -> ValidationCoordinator.execute(
                        tankRequest("sess_ok"),
                        stubContext(true, true, "sess_ok", true, null, false, null,
                                req -> buildFullSnapshot("s", "sess_ok", formedObs())),
                        store, VALIDATOR),
                "open to LAN");

        // Server not running -> SESSION_EXPIRED.
        assertThrowsCode(ErrorCode.SESSION_EXPIRED,
                () -> ValidationCoordinator.execute(
                        tankRequest("sess_ok"),
                        stubContext(false, false, null, true, null, false, null,
                                req -> buildFullSnapshot("s", "sess_ok", formedObs())),
                        store, VALIDATOR),
                "server offline");

        // Expected session mismatch -> SESSION_EXPIRED.
        assertThrowsCode(ErrorCode.SESSION_EXPIRED,
                () -> ValidationCoordinator.execute(
                        tankRequest("sess_old"),
                        stubContext(true, false, "sess_new", true, null, false, null,
                                req -> buildFullSnapshot("s", "sess_new", formedObs())),
                        store, VALIDATOR),
                "stale sessionId");

        // Missing Create adapter -> CAPABILITY_UNAVAILABLE.
        ValidationException capEx = assertThrowsCode(ErrorCode.CAPABILITY_UNAVAILABLE,
                () -> ValidationCoordinator.execute(
                        tankRequest("sess_ok"),
                        stubContext(true, false, "sess_ok", false, "create_mod_not_loaded", false, null,
                                req -> buildFullSnapshot("s", "sess_ok", formedObs())),
                        store, VALIDATOR),
                "missing Create");
        assertEquals("create_mod_not_loaded", capEx.detailReason(), "capability reason");

        // Capture timeout -> TIMEOUT.
        assertThrowsCode(ErrorCode.TIMEOUT,
                () -> ValidationCoordinator.execute(
                        tankRequest("sess_ok"),
                        stubContext(true, false, "sess_ok", true, null, false, null,
                                req -> {
                                    throw new IllegalStateException("structure capture timed out; result discarded");
                                }),
                        store, VALIDATOR),
                "capture timeout");
    }

    private static void concurrentOutOfOrderNewerRequestWinsAndInvalidatesOld() throws Exception {
        DiagnosisSessionStore store = new DiagnosisSessionStore();
        List<InvalidationEvent> events = new CopyOnWriteArrayList<>();
        store.addInvalidationListener(events::add);

        BlockCoord gap = new BlockCoord(102, 66, 201);
        ValidationResponse r0 = ValidationCoordinator.execute(
                tankRequest("sess_c"),
                stubContext(true, false, "sess_c", true, null, true, null,
                        req -> buildGapSnapshot("snap_r0", "sess_c", gap, formedObs())),
                store, VALIDATOR);
        assertEquals("diag_001", r0.diagnosis().diagnosisId(), "R0 stored");

        CountDownLatch r1Started = new CountDownLatch(1);
        CountDownLatch r2Committed = new CountDownLatch(1);

        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            Future<Throwable> f1 = pool.submit(() -> {
                try {
                    ValidationCoordinator.execute(
                            tankRequest("sess_c"),
                            stubContext(true, false, "sess_c", true, null, true, null, req -> {
                                r1Started.countDown();
                                await(r2Committed);
                                return buildGapSnapshot("snap_r1", "sess_c", gap, formedObs());
                            }),
                            store, VALIDATOR);
                    return null;
                } catch (Throwable t) {
                    return t;
                }
            });

            await(r1Started);
            // Starting R1 immediately invalidated R0.
            assertEquals(true, store.current("sess_c", OVERWORLD).isEmpty(), "R0 cleared when R1 starts");
            assertEquals(1, events.size(), "invalidation event fired");
            assertEquals("new_validation_started", events.get(0).reason(), "event reason");
            assertEquals("diag_001", events.get(0).previousDiagnosisId(), "previousId R0");

            // R2 starts and finishes before R1 returns.
            ValidationResponse r2 = ValidationCoordinator.execute(
                    tankRequest("sess_c"),
                    stubContext(true, false, "sess_c", true, null, true, null,
                            req -> buildFullSnapshot("snap_r2", "sess_c", formedObs())),
                    store, VALIDATOR);
            r2Committed.countDown();

            Throwable r1Error = f1.get(5, TimeUnit.SECONDS);
            assertEquals(true, r1Error instanceof ValidationException, "R1 rejected with ValidationException");
            assertEquals(ErrorCode.SESSION_EXPIRED, ((ValidationException) r1Error).code(), "R1 error code");

            // Store strictly retains R2, never overwritten by slower R1.
            DiagnosisRecord active = store.current("sess_c", OVERWORLD).orElseThrow();
            assertEquals(r2.diagnosis().diagnosisId(), active.diagnosis().diagnosisId(), "active stays R2");
            assertEquals("snap_r2", active.snapshot().snapshotId(), "snapshot stays R2");
        } finally {
            pool.shutdownNow();
        }
    }

    private static void invalidationEventsReleaseDataAndBlockInFlightCommit() {
        String[] reasons = {
                "world_started",
                "dimension_changed",
                "open_to_lan",
                "datapack_reload",
                "client_resource_reload",
                "server_stopping",
                "player_logged_out"
        };
        for (String reason : reasons) {
            DiagnosisSessionStore store = new DiagnosisSessionStore();
            List<InvalidationEvent> events = new ArrayList<>();
            store.addInvalidationListener(events::add);

            RequestTicket ticket = store.beginRequest("sess_i", OVERWORLD);
            StructureSnapshot snap = buildFullSnapshot("snap_i", "sess_i", formedObs());
            DiagnosisResult diag = VALIDATOR.validate(store.nextDiagnosisId(), snap);
            store.commit(ticket, snap, diag);
            assertEquals(true, store.current("sess_i", OVERWORLD).isPresent(), "stored before " + reason);

            // Start an in-flight ticket, invalidate with reason, verify commit is rejected.
            RequestTicket inFlight = store.beginRequest("sess_i", OVERWORLD);
            store.invalidate(reason);
            assertEquals(true, store.current("sess_i", OVERWORLD).isEmpty(), "cleared on " + reason);
            assertEquals(true, events.stream().anyMatch(e -> reason.equals(e.reason())), "event emitted: " + reason);

            boolean rejected = false;
            try {
                store.commit(inFlight, snap, diag);
            } catch (DiagnosisSessionStore.StaleRequestException expected) {
                rejected = true;
            }
            assertEquals(true, rejected, "in-flight commit rejected after " + reason);
        }
    }

    private static void verifyFreshnessDetectsBlockChangeControllerChangeSessionAndDimension() {
        DiagnosisSessionStore store = new DiagnosisSessionStore();
        BlockCoord gap = new BlockCoord(102, 66, 201);
        BlockCoord movedGap = new BlockCoord(102, 65, 201);

        // 1. Unchanged blocks & controller -> FRESH.
        ValidationResponse v1 = ValidationCoordinator.execute(
                tankRequest("sess_f"),
                stubContext(true, false, "sess_f", true, null, true, null,
                        req -> buildGapSnapshot("snap_f1", "sess_f", gap, splitNotFormedObs())),
                store, VALIDATOR);
        String id1 = v1.diagnosis().diagnosisId();
        FreshnessCheck fresh = store.verifyFreshness(id1, "sess_f", OVERWORLD,
                () -> buildGapSnapshot("snap_f1_re", "sess_f", gap, splitNotFormedObs()));
        assertEquals(FreshnessStatus.FRESH, fresh.status(), "unchanged -> FRESH");

        // 2. Block moved -> STALE (structure_changed, changedCells=2).
        FreshnessCheck moved = store.verifyFreshness(id1, "sess_f", OVERWORLD,
                () -> buildGapSnapshot("snap_f1_moved", "sess_f", movedGap, splitNotFormedObs()));
        assertEquals(FreshnessStatus.STALE, moved.status(), "moved gap -> STALE");
        assertEquals("structure_changed", moved.reason(), "structure_changed reason");
        assertEquals(2, moved.changedCells(), "2 cells changed");
        assertEquals(movedGap, moved.firstChangedWorldPos(), "first changed pos in Y/Z/X order");
        LookupResult staleLookup = store.lookup(id1, "sess_f", OVERWORLD);
        assertEquals(LookupStatus.STALE, staleLookup.status(), "lookup reports STALE");

        // 3. Same blocks, controller changed from NOT_FORMED -> FORMED -> STALE (controller_state_changed).
        ValidationResponse v2 = ValidationCoordinator.execute(
                tankRequest("sess_f"),
                stubContext(true, false, "sess_f", true, null, true, null,
                        req -> buildFullSnapshot("snap_f2", "sess_f", splitNotFormedObs())),
                store, VALIDATOR);
        String id2 = v2.diagnosis().diagnosisId();
        FreshnessCheck ctrlChanged = store.verifyFreshness(id2, "sess_f", OVERWORLD,
                () -> buildFullSnapshot("snap_f2_re", "sess_f", formedObs()));
        assertEquals(FreshnessStatus.STALE, ctrlChanged.status(), "controller changed -> STALE");
        assertEquals("controller_state_changed", ctrlChanged.reason(), "controller_state_changed");

        // 4. Dimension change -> STALE (dimension_changed) and cleared.
        ValidationResponse v3 = ValidationCoordinator.execute(
                tankRequest("sess_f"),
                stubContext(true, false, "sess_f", true, null, true, null,
                        req -> buildFullSnapshot("snap_f3", "sess_f", formedObs())),
                store, VALIDATOR);
        FreshnessCheck dimChanged = store.verifyFreshness(v3.diagnosis().diagnosisId(), "sess_f", NETHER,
                () -> buildFullSnapshot("snap_unused", "sess_f", formedObs()));
        assertEquals(FreshnessStatus.STALE, dimChanged.status(), "dim changed -> STALE");
        assertEquals("dimension_changed", dimChanged.reason(), "dimension_changed");
        assertEquals(true, store.current("sess_f", OVERWORLD).isEmpty(), "cleared after dim change");

        // 5. Session change -> SESSION_EXPIRED and cleared.
        ValidationResponse v4 = ValidationCoordinator.execute(
                tankRequest("sess_f"),
                stubContext(true, false, "sess_f", true, null, true, null,
                        req -> buildFullSnapshot("snap_f4", "sess_f", formedObs())),
                store, VALIDATOR);
        FreshnessCheck sessExpired = store.verifyFreshness(v4.diagnosis().diagnosisId(), "sess_other", OVERWORLD,
                () -> buildFullSnapshot("snap_unused", "sess_other", formedObs()));
        assertEquals(FreshnessStatus.SESSION_EXPIRED, sessExpired.status(), "session changed -> SESSION_EXPIRED");
        assertEquals(true, store.current("sess_f", OVERWORLD).isEmpty(), "cleared after session change");

        // 6. Chunk unloaded during re-check -> STALE (structure_changed).
        ValidationResponse v5 = ValidationCoordinator.execute(
                tankRequest("sess_f"),
                stubContext(true, false, "sess_f", true, null, true, null,
                        req -> buildFullSnapshot("snap_f5", "sess_f", formedObs())),
                store, VALIDATOR);
        FreshnessCheck unloaded = store.verifyFreshness(v5.diagnosis().diagnosisId(), "sess_f", OVERWORLD,
                () -> buildIncompleteSnapshot("snap_f5_unloaded", "sess_f"));
        assertEquals(FreshnessStatus.STALE, unloaded.status(), "unloaded -> STALE");
        assertEquals("structure_changed", unloaded.reason(), "unloaded reason");
        assertEquals(12, unloaded.changedCells(), "12 cells became unreadable");
    }

    private static void precheckPausedEarlierRequestCannotOverwriteOrClearLaterRequest() {
        // 1. Same-session nested execution: A pauses in machineAvailable, B completes (diag_001), A resumes.
        DiagnosisSessionStore store = new DiagnosisSessionStore();
        AtomicBoolean ranNestedB = new AtomicBoolean(false);
        AtomicReference<String> diagBId = new AtomicReference<>();
        RuntimeContext ctxA = new RuntimeContext() {
            @Override
            public boolean serverRunning() {
                return true;
            }

            @Override
            public boolean openToLan() {
                return false;
            }

            @Override
            public String liveSessionId() {
                return "sess_1";
            }

            @Override
            public boolean machineAvailable(String machineId) {
                if (ranNestedB.compareAndSet(false, true)) {
                    ValidationResponse respB = ValidationCoordinator.execute(
                            tankRequest("sess_1"),
                            stubContext(true, false, "sess_1", true, null, true, null,
                                    req -> buildFullSnapshot("snap_B", "sess_1", formedObs())),
                            store, VALIDATOR);
                    diagBId.set(respB.diagnosis().diagnosisId());
                }
                return true;
            }

            @Override
            public String machineUnavailableReason(String machineId) {
                return null;
            }

            @Override
            public boolean ponderAvailable() {
                return true;
            }

            @Override
            public String ponderUnavailableReason() {
                return null;
            }

            @Override
            public StructureSnapshot captureSnapshot(ValidationRequest request) {
                return buildGapSnapshot("snap_A", "sess_1", new BlockCoord(102, 66, 201), splitNotFormedObs());
            }
        };

        assertThrowsCode(ErrorCode.SESSION_EXPIRED,
                () -> ValidationCoordinator.execute(tankRequest("sess_1"), ctxA, store, VALIDATOR),
                "paused earlier request A rejected after B finished");
        assertEquals("diag_001", diagBId.get(), "B got diag_001");
        assertEquals(LookupStatus.ACTIVE, store.lookup("diag_001", "sess_1", OVERWORLD).status(),
                "B stays ACTIVE");
        assertEquals("diag_001", store.current("sess_1", OVERWORLD).orElseThrow().diagnosis().diagnosisId(),
                "current stays B");

        // 2. Precheck failure variant must NOT clear active B.
        assertThrowsCode(ErrorCode.NOT_SINGLEPLAYER,
                () -> ValidationCoordinator.execute(
                        tankRequest("sess_1"),
                        stubContext(true, true, "sess_1", true, null, true, null,
                                req -> buildFullSnapshot("s", "sess_1", formedObs())),
                        store, VALIDATOR),
                "openToLan precheck failure");
        assertThrowsCode(ErrorCode.SESSION_EXPIRED,
                () -> ValidationCoordinator.execute(
                        tankRequest("sess_old"),
                        stubContext(true, false, "sess_1", true, null, true, null,
                                req -> buildFullSnapshot("s", "sess_1", formedObs())),
                        store, VALIDATOR),
                "expectedSessionId mismatch precheck failure");
        assertThrowsCode(ErrorCode.CAPABILITY_UNAVAILABLE,
                () -> ValidationCoordinator.execute(
                        tankRequest("sess_1"),
                        stubContext(true, false, "sess_1", false, "create_mod_not_loaded", true, null,
                                req -> buildFullSnapshot("s", "sess_1", formedObs())),
                        store, VALIDATOR),
                "machineUnavailable precheck failure");
        assertEquals(LookupStatus.ACTIVE, store.lookup("diag_001", "sess_1", OVERWORLD).status(),
                "B preserved after failed prechecks");

        // 3. World-switch variant: A pauses in machineAvailable, world_started + B completes, A resumes.
        DiagnosisSessionStore switchStore = new DiagnosisSessionStore();
        AtomicBoolean switchedToB = new AtomicBoolean(false);
        AtomicReference<String> switchBId = new AtomicReference<>();
        RuntimeContext switchCtxA = new RuntimeContext() {
            @Override
            public boolean serverRunning() {
                return true;
            }

            @Override
            public boolean openToLan() {
                return false;
            }

            @Override
            public String liveSessionId() {
                return switchedToB.get() ? "sess_B" : "sess_A";
            }

            @Override
            public boolean machineAvailable(String machineId) {
                if (switchedToB.compareAndSet(false, true)) {
                    switchStore.invalidate("world_started");
                    ValidationResponse respB = ValidationCoordinator.execute(
                            tankRequest("sess_B"),
                            stubContext(true, false, "sess_B", true, null, true, null,
                                    req -> buildFullSnapshot("snap_worldB", "sess_B", formedObs())),
                            switchStore, VALIDATOR);
                    switchBId.set(respB.diagnosis().diagnosisId());
                }
                return true;
            }

            @Override
            public String machineUnavailableReason(String machineId) {
                return null;
            }

            @Override
            public boolean ponderAvailable() {
                return true;
            }

            @Override
            public String ponderUnavailableReason() {
                return null;
            }

            @Override
            public StructureSnapshot captureSnapshot(ValidationRequest request) {
                return buildFullSnapshot("snap_worldA", "sess_A", formedObs());
            }
        };

        assertThrowsCode(ErrorCode.SESSION_EXPIRED,
                () -> ValidationCoordinator.execute(tankRequest("sess_A"), switchCtxA, switchStore, VALIDATOR),
                "paused request A rejected after world switch and B");
        assertEquals(LookupStatus.ACTIVE, switchStore.lookup(switchBId.get(), "sess_B", OVERWORLD).status(),
                "world B record preserved after A resumes");
    }

    private static void staleVerifyFreshnessFailurePreservesNewerWorldRecordAndInFlightRequest() {
        // Case 1: B already committed, stale A resample throws "world session changed".
        DiagnosisSessionStore store1 = new DiagnosisSessionStore();
        ValidationResponse a1 = ValidationCoordinator.execute(
                tankRequest("sess_A"),
                stubContext(true, false, "sess_A", true, null, true, null,
                        req -> buildFullSnapshot("snap_a1", "sess_A", formedObs())),
                store1, VALIDATOR);
        FreshnessCheck c1 = store1.verifyFreshness(a1.diagnosis().diagnosisId(), "sess_A", OVERWORLD, () -> {
            store1.invalidate("world_started");
            ValidationCoordinator.execute(
                    tankRequest("sess_B"),
                    stubContext(true, false, "sess_B", true, null, true, null,
                            req -> buildFullSnapshot("snap_b1", "sess_B", formedObs())),
                    store1, VALIDATOR);
            assertEquals(true, store1.current("sess_B", OVERWORLD).isPresent(), "B committed before A throws");
            throw new IllegalStateException("world session changed during structure capture; aborting");
        });
        assertEquals(FreshnessStatus.SESSION_EXPIRED, c1.status(), "old verify returns SESSION_EXPIRED");
        assertEquals("snap_b1", store1.current("sess_B", OVERWORLD).orElseThrow().snapshot().snapshotId(),
                "committed B preserved when stale A throws");

        // Case 2: B already committed, stale A resample returns B's snapshot.
        DiagnosisSessionStore store2 = new DiagnosisSessionStore();
        ValidationResponse a2 = ValidationCoordinator.execute(
                tankRequest("sess_A"),
                stubContext(true, false, "sess_A", true, null, true, null,
                        req -> buildFullSnapshot("snap_a2", "sess_A", formedObs())),
                store2, VALIDATOR);
        FreshnessCheck c2 = store2.verifyFreshness(a2.diagnosis().diagnosisId(), "sess_A", OVERWORLD, () -> {
            store2.invalidate("world_started");
            ValidationCoordinator.execute(
                    tankRequest("sess_B"),
                    stubContext(true, false, "sess_B", true, null, true, null,
                            req -> buildFullSnapshot("snap_b2", "sess_B", formedObs())),
                    store2, VALIDATOR);
            return buildFullSnapshot("snap_b2_re", "sess_B", formedObs());
        });
        assertEquals(FreshnessStatus.SESSION_EXPIRED, c2.status(), "old verify returns SESSION_EXPIRED on B snap");
        assertEquals("snap_b2", store2.current("sess_B", OVERWORLD).orElseThrow().snapshot().snapshotId(),
                "committed B preserved when stale A returns B snapshot");

        // Case 3: B is still in-flight (activated, not yet committed) when stale A throws or returns B snap.
        for (boolean throwEx : new boolean[]{true, false}) {
            DiagnosisSessionStore store3 = new DiagnosisSessionStore();
            ValidationResponse a3 = ValidationCoordinator.execute(
                    tankRequest("sess_A"),
                    stubContext(true, false, "sess_A", true, null, true, null,
                            req -> buildFullSnapshot("snap_a3", "sess_A", formedObs())),
                    store3, VALIDATOR);
            AtomicReference<RequestTicket> ticketBRef = new AtomicReference<>();
            FreshnessCheck c3 = store3.verifyFreshness(a3.diagnosis().diagnosisId(), "sess_A", OVERWORLD, () -> {
                store3.invalidate("world_started");
                ticketBRef.set(store3.beginRequest("sess_B", OVERWORLD));
                if (throwEx) {
                    throw new IllegalStateException("world session changed during structure capture; aborting");
                }
                return buildFullSnapshot("snap_b3_early", "sess_B", formedObs());
            });
            assertEquals(FreshnessStatus.SESSION_EXPIRED, c3.status(), "old verify returns SESSION_EXPIRED (throw=" + throwEx + ")");
            StructureSnapshot snapB = buildFullSnapshot("snap_b3", "sess_B", formedObs());
            DiagnosisResult diagB = VALIDATOR.validate(store3.nextDiagnosisId(), snapB);
            DiagnosisRecord committedB = store3.commit(ticketBRef.get(), snapB, diagB);
            assertEquals("snap_b3", committedB.snapshot().snapshotId(), "in-flight B commits cleanly (throw=" + throwEx + ")");
            assertEquals("snap_b3", store3.current("sess_B", OVERWORLD).orElseThrow().snapshot().snapshotId(),
                    "in-flight B stays active");
        }
    }

    private static void await(CountDownLatch latch) {
        try {
            if (!latch.await(5, TimeUnit.SECONDS)) {
                throw new AssertionError("timed out waiting on latch");
            }
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new AssertionError("interrupted", ex);
        }
    }

    private static void assertEquals(Object expected, Object actual, String message) {
        if (!java.util.Objects.equals(expected, actual)) {
            throw new AssertionError(message + ": expected <" + expected + "> but got <" + actual + ">");
        }
    }

    private static ValidationException assertThrowsCode(ErrorCode expected, Runnable action, String label) {
        try {
            action.run();
        } catch (ValidationException ex) {
            if (ex.code() != expected) {
                throw new AssertionError(label + ": expected code " + expected + ", got " + ex.code()
                        + " (" + ex.getMessage() + ")");
            }
            return ex;
        }
        throw new AssertionError(label + ": expected ValidationException(" + expected + ")");
    }
}
