package dev.mineagent.bridge.multiblock;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Pure JDK 21 offline regression tests for LYM-23:
 * 1) Whitelist memory structure registry (unregistered ID, foreign namespace, path traversal).
 * 2) Tracked memory stream open/close and reference cleanup on unregister/clear.
 * 3) Single-scene playback lifecycle (compile, open, replay, idempotent close, recompile, failure cleanup).
 * 4) Fixed section 6.2 single-gap fixture integrity (36 cells, gap at [2,2,1]/world [102,66,201]/layer 3).
 */
public final class PonderPlaybackLifecycleTest {
    private static int passed = 0;
    private static int failed = 0;

    @FunctionalInterface
    private interface TestCase {
        void run() throws Exception;
    }

    private static final class FakeSession implements AutoCloseable {
        final AtomicInteger closeCalls = new AtomicInteger();

        @Override
        public void close() {
            closeCalls.incrementAndGet();
        }
    }

    private static final class RecordingSink implements DiagnosisPlaybackLifecycle.ReadinessSink {
        int readyCalls;
        int failCalls;
        int releaseCalls;
        boolean ready;
        String lastReason;

        @Override
        public void onReady() {
            readyCalls++;
            ready = true;
            lastReason = null;
        }

        @Override
        public void onFailed(String reason) {
            failCalls++;
            ready = false;
            lastReason = reason;
        }

        @Override
        public void onReleased() {
            releaseCalls++;
            ready = false;
            lastReason = PonderRuntimeState.REASON_NOT_INITIALIZED;
        }
    }

    public static void main(String[] args) {
        test("whitelist_rejects_invalid_and_unregistered_ids", PonderPlaybackLifecycleTest::whitelistValidation);
        test("tracked_streams_and_cleanup", PonderPlaybackLifecycleTest::trackedStreamsAndCleanup);
        test("lifecycle_compile_open_replay_close_recompile", PonderPlaybackLifecycleTest::lifecycleFullFlow);
        test("lifecycle_compile_failure_releases_and_records_error", PonderPlaybackLifecycleTest::lifecycleCompileFailure);
        test("section_62_fixture_coordinates_and_steps", PonderPlaybackLifecycleTest::section62Fixture);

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

    private static StructureSnapshot sampleSnapshot() {
        return PonderSceneSpec.createSection62DevFixture().snapshot();
    }

    private static void whitelistValidation() throws IOException {
        DiagnosisStructureRegistry reg = new DiagnosisStructureRegistry();
        StructureSnapshot snap = sampleSnapshot();

        assertThrows(() -> DiagnosisStructureRegistry.validateResourceId(null), "null id");
        assertThrows(() -> DiagnosisStructureRegistry.validateResourceId("  "), "blank id");
        assertThrows(() -> DiagnosisStructureRegistry.validateResourceId("ponder:debug/scene_1"), "foreign namespace");
        assertThrows(() -> DiagnosisStructureRegistry.validateResourceId("mineagent:other/snap_001"), "disallowed path prefix");
        assertThrows(() -> DiagnosisStructureRegistry.validateResourceId("mineagent:diagnosis/../secret"), "path traversal");
        assertThrows(() -> DiagnosisStructureRegistry.validateResourceId("mineagent:diagnosis/a\\b"), "backslash");
        assertThrows(() -> DiagnosisStructureRegistry.validateResourceId("mineagent:diagnosis/"), "empty stem");

        // Valid format but not yet registered.
        assertThrows(() -> reg.requireSnapshot("mineagent:diagnosis/missing"), "unregistered id");
        assertEquals(null, reg.openTrackedStream("mineagent:diagnosis/missing", null), "unregistered stream null");

        reg.register("mineagent:diagnosis/snap_001", snap, () -> "nbt".getBytes(StandardCharsets.UTF_8));
        assertTrue(reg.contains("mineagent:diagnosis/snap_001"), "registered contains");
        assertEquals(snap, reg.requireSnapshot("MINEAGENT:DIAGNOSIS/SNAP_001"), "case-insensitive lookup");

        // Pack override must always be rejected.
        assertEquals(null, reg.openTrackedStream("mineagent:diagnosis/snap_001", "some_pack"), "pack override blocked");
        assertEquals(null, reg.openTrackedStream("diagnosis/../snap_001.nbt", null), "traversal stream blocked");
    }

    private static void trackedStreamsAndCleanup() throws IOException {
        DiagnosisStructureRegistry reg = new DiagnosisStructureRegistry();
        StructureSnapshot snap = sampleSnapshot();
        byte[] payload = "fake-gzip-nbt".getBytes(StandardCharsets.UTF_8);
        reg.register("mineagent:diagnosis/snap_001", snap, () -> payload);

        InputStream s1 = reg.openTrackedStream("mineagent:diagnosis/snap_001", null);
        assertTrue(s1 != null, "stream opened via resource id");
        try {
            assertEquals(1, reg.activeStreamCount(), "active stream incremented");
            assertEquals(1L, reg.totalOpenedStreams(), "total opened");
            assertEquals("fake-gzip-nbt", new String(s1.readAllBytes(), StandardCharsets.UTF_8), "payload matches");
        } finally {
            s1.close();
            s1.close(); // idempotent close must not double-decrement
        }
        assertEquals(0, reg.activeStreamCount(), "active stream back to 0");
        assertEquals(1L, reg.totalClosedStreams(), "total closed = 1 despite double close");

        try (InputStream s2 = reg.openTrackedStream("diagnosis/snap_001.nbt", null)) {
            assertTrue(s2 != null, "stream opened via normalized .nbt path");
            assertEquals(1, reg.activeStreamCount(), "active stream incremented for s2");
        }
        assertEquals(0, reg.activeStreamCount(), "active stream back to 0 after s2");
        assertEquals(2L, reg.totalClosedStreams(), "total closed = 2");

        assertTrue(reg.unregister("mineagent:diagnosis/snap_001"), "unregister returns true");
        assertFalse(reg.unregister("mineagent:diagnosis/snap_001"), "second unregister returns false");
        assertThrows(() -> reg.requireSnapshot("mineagent:diagnosis/snap_001"), "snapshot removed after unregister");
        assertEquals(null, reg.openTrackedStream("mineagent:diagnosis/snap_001", null), "stream null after unregister");

        reg.register("mineagent:diagnosis/snap_002", snap, () -> payload);
        reg.clear();
        assertEquals(0, reg.registeredIds().size(), "registry empty after clear");
    }

    private static void lifecycleFullFlow() {
        DiagnosisStructureRegistry reg = new DiagnosisStructureRegistry();
        RecordingSink sink = new RecordingSink();
        DiagnosisPlaybackLifecycle<FakeSession> lc = new DiagnosisPlaybackLifecycle<>(reg, sink);
        StructureSnapshot snap = sampleSnapshot();
        List<FakeSession> created = new ArrayList<>();

        FakeSession s1 = lc.compileAndOpen("mineagent:diagnosis/snap_001", snap, () -> new byte[] { 1 }, () -> {
            FakeSession fs = new FakeSession();
            created.add(fs);
            return fs;
        });
        assertTrue(sink.ready, "sink ready after first compile");
        assertEquals(1, lc.stats().activeSessionCount(), "active session = 1");
        assertEquals(1L, lc.stats().compileCount(), "compile count = 1");
        assertTrue(lc.recordReplay(), "replay recorded");
        assertEquals(1L, lc.stats().replayCount(), "replay count = 1");

        // Recompile while s1 is active must close s1 exactly once.
        FakeSession s2 = lc.compileAndOpen("mineagent:diagnosis/snap_001", snap, () -> new byte[] { 2 }, () -> {
            FakeSession fs = new FakeSession();
            created.add(fs);
            return fs;
        });
        assertEquals(1, s1.closeCalls.get(), "previous session closed on recompile");
        assertEquals(0, s2.closeCalls.get(), "new session still open");
        assertEquals(2L, lc.stats().compileCount(), "compile count = 2");
        assertEquals(1, lc.stats().activeSessionCount(), "active session still 1");
        assertEquals(1L, lc.stats().releasedSessionCount(), "released count = 1");

        // Explicit close is idempotent.
        assertTrue(lc.closeActive(), "first closeActive returns true");
        assertFalse(lc.closeActive(), "second closeActive returns false");
        assertFalse(lc.notifySessionClosed(s2), "stale notifySessionClosed ignored");
        assertEquals(1, s2.closeCalls.get(), "s2 closed exactly once");
        assertEquals(0, lc.stats().activeSessionCount(), "no active session");
        assertFalse(reg.contains("mineagent:diagnosis/snap_001"), "snapshot unregistered on close");

        // Replay when closed returns false.
        assertFalse(lc.recordReplay(), "cannot replay closed session");

        // releaseAll clears registry and notifies released.
        lc.releaseAll();
        assertFalse(sink.ready, "sink released");
        assertEquals(1, sink.releaseCalls, "onReleased called once");
        assertEquals(2, created.size(), "two sessions created total");
    }

    private static void lifecycleCompileFailure() {
        DiagnosisStructureRegistry reg = new DiagnosisStructureRegistry();
        RecordingSink sink = new RecordingSink();
        DiagnosisPlaybackLifecycle<FakeSession> lc = new DiagnosisPlaybackLifecycle<>(reg, sink);
        StructureSnapshot snap = sampleSnapshot();

        assertThrows(() -> lc.compileAndOpen("mineagent:diagnosis/snap_bad", snap, () -> new byte[] { 1 }, () -> {
            throw new IllegalStateException("compile_boom");
        }), "compile failure throws");

        assertFalse(sink.ready, "sink not ready after failed compile");
        assertEquals("compile_boom", sink.lastReason, "failure reason preserved");
        assertEquals(0, lc.stats().activeSessionCount(), "no leaked active session");
        assertFalse(reg.contains("mineagent:diagnosis/snap_bad"), "failed entry cleaned from registry");
        assertEquals("compile_boom", lc.stats().lastError(), "stats.lastError set");

        // Subsequent valid compile recovers cleanly.
        FakeSession ok = lc.compileAndOpen("mineagent:diagnosis/snap_ok", snap, () -> new byte[] { 1 }, FakeSession::new);
        assertTrue(sink.ready, "sink recovers to ready");
        assertEquals(null, lc.stats().lastError(), "lastError cleared");
        assertTrue(lc.notifySessionClosed(ok), "notifySessionClosed closes active handle");
        assertEquals(1, ok.closeCalls.get(), "ok session closed");
    }

    private static void section62Fixture() {
        PonderSceneSpec spec = PonderSceneSpec.createSection62DevFixture();
        StructureSnapshot snap = spec.snapshot();

        assertEquals("mineagent:diagnosis/snap_001", spec.resourceId(), "resourceId");
        assertEquals(new BlockCoord(100, 64, 200), snap.origin(), "origin");
        assertEquals(new BlockCoord(3, 4, 3), snap.size(), "size");
        assertEquals(36, snap.cells().size(), "36 cells");
        assertEquals(36, snap.checkedBlocks(), "all 36 checked");
        assertEquals(0, snap.unreadableBlocks(), "0 unreadable");

        int airCount = 0;
        for (CellSample cell : snap.cells()) {
            if (cell.isAir()) {
                airCount++;
                assertEquals(new BlockCoord(2, 2, 1), cell.localPos(), "gap localPos");
                assertEquals(new BlockCoord(102, 66, 201), cell.worldPos(), "gap worldPos");
                assertEquals(3, cell.layer(), "gap layer 3");
            } else {
                assertEquals("create:fluid_tank", cell.blockId(), "tank block id");
            }
        }
        assertEquals(1, airCount, "single gap");

        // Verify text anchor [2.5, 2.5, 1.5] and red/green highlights + set_block.
        boolean hasText = false;
        boolean hasRed = false;
        boolean hasGreen = false;
        boolean hasSetBlock = false;
        for (PonderSceneSpec.StepSpec step : spec.steps()) {
            if ("text".equals(step.type())) {
                hasText = true;
                assertEquals(List.of(2.5, 2.5, 1.5), step.point(), "text anchor");
                assertTrue(step.text().contains("第 3 层"), "caption mentions layer 3");
            } else if ("highlight_section".equals(step.type()) && "red".equals(step.color())) {
                hasRed = true;
                assertEquals(List.of(2, 2, 1), step.blockPos(), "red highlight pos");
            } else if ("highlight_section".equals(step.type()) && "green".equals(step.color())) {
                hasGreen = true;
                assertEquals(List.of(2, 2, 1), step.blockPos(), "green highlight pos");
            } else if ("set_block".equals(step.type())) {
                hasSetBlock = true;
                assertEquals("create:fluid_tank", step.block(), "set_block id");
                assertEquals(List.of(2, 2, 1), step.blockPos(), "set_block pos");
            }
        }
        assertTrue(hasText && hasRed && hasGreen && hasSetBlock, "all section 6.2 key steps present");
        assertEquals(1, spec.emptySpaceOutlines().size(), "empty outline fallback target");
        assertEquals(new BlockCoord(2, 2, 1), spec.emptySpaceOutlines().get(0).localPos(), "fallback target pos");
    }

    private static void assertThrows(Runnable action, String label) {
        try {
            action.run();
        } catch (IllegalArgumentException | IllegalStateException expected) {
            return;
        }
        throw new AssertionError("expected exception for: " + label);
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
}
