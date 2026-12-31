package dev.mineagent.bridge.multiblock;

/**
 * Pure JDK 21 offline regression test for {@link PonderRuntimeState} and {@link PonderDiagnosisApi}.
 * Covers not-initialized, failed, ready, released, and API-unavailable transitions.
 */
public final class PonderCapabilityStateTest {
    private static int passed = 0;
    private static int failed = 0;

    @FunctionalInterface
    private interface TestCase {
        void run();
    }

    private static final class StubAdapter implements PonderDiagnosisApi {
        private final PonderRuntimeState state;

        StubAdapter(PonderRuntimeState state) {
            this.state = state;
        }

        @Override
        public boolean available() {
            return state.apiAvailable();
        }

        @Override
        public boolean runtimeReady() {
            return state.runtimeReady();
        }

        @Override
        public String unavailableReason() {
            return state.unavailableReason();
        }

        @Override
        public boolean markRuntimeReady() {
            return state.markReady();
        }

        @Override
        public void markRuntimeFailed(String reason) {
            state.markFailed(reason);
        }

        @Override
        public void markRuntimeReleased() {
            state.markReleased();
        }
    }

    public static void main(String[] args) {
        test("not_initialized_is_available_but_not_ready", PonderCapabilityStateTest::notInitialized);
        test("init_failure_keeps_not_ready_with_reason", PonderCapabilityStateTest::initFailure);
        test("init_success_transitions_to_ready", PonderCapabilityStateTest::initSuccess);
        test("release_drops_readiness_back_to_not_initialized", PonderCapabilityStateTest::releaseResets);
        test("api_unavailable_blocks_mark_ready_and_preserves_reason", PonderCapabilityStateTest::apiUnavailableBlocksReady);
        test("adapter_wrapper_full_lifecycle", PonderCapabilityStateTest::adapterWrapperFullLifecycle);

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

    private static void notInitialized() {
        PonderRuntimeState state = PonderRuntimeState.forAvailableApi();
        assertTrue(state.apiAvailable(), "apiAvailable");
        assertFalse(state.runtimeReady(), "not ready before init");
        assertEquals(PonderRuntimeState.REASON_NOT_INITIALIZED, state.unavailableReason(), "default reason");
    }

    private static void initFailure() {
        PonderRuntimeState state = PonderRuntimeState.forAvailableApi();
        state.markFailed("init failed");
        assertTrue(state.apiAvailable(), "api remains available");
        assertFalse(state.runtimeReady(), "not ready after failure");
        assertEquals("init failed", state.unavailableReason(), "explicit failure reason");

        state.markFailed("   ");
        assertFalse(state.runtimeReady(), "not ready after blank failure");
        assertEquals(PonderRuntimeState.REASON_INIT_FAILED, state.unavailableReason(), "blank failure fallback");
    }

    private static void initSuccess() {
        PonderRuntimeState state = PonderRuntimeState.forAvailableApi();
        state.markFailed("transient error");
        assertFalse(state.runtimeReady(), "failed first");

        assertTrue(state.markReady(), "markReady succeeds when apiAvailable");
        assertTrue(state.apiAvailable(), "apiAvailable");
        assertTrue(state.runtimeReady(), "ready after markReady");
        assertEquals(null, state.unavailableReason(), "no reason when ready");
    }

    private static void releaseResets() {
        PonderRuntimeState state = PonderRuntimeState.forAvailableApi();
        assertTrue(state.markReady(), "ready");
        state.markReleased();

        assertTrue(state.apiAvailable(), "api still available after release");
        assertFalse(state.runtimeReady(), "not ready after release");
        assertEquals(PonderRuntimeState.REASON_NOT_INITIALIZED, state.unavailableReason(), "reason reset");

        // Re-initialization after release works cleanly.
        assertTrue(state.markReady(), "re-ready after release");
        assertTrue(state.runtimeReady(), "runtimeReady again");
        assertEquals(null, state.unavailableReason(), "reason cleared");
    }

    private static void apiUnavailableBlocksReady() {
        PonderRuntimeState state = PonderRuntimeState.forUnavailableApi("ponder_runtime_api_mismatch");
        assertFalse(state.apiAvailable(), "api unavailable");
        assertFalse(state.runtimeReady(), "not ready");
        assertEquals("ponder_runtime_api_mismatch", state.unavailableReason(), "original reason");

        assertFalse(state.markReady(), "markReady must fail when api unavailable");
        assertFalse(state.runtimeReady(), "still not ready");
        assertEquals("ponder_runtime_api_mismatch", state.unavailableReason(), "reason preserved");

        state.markFailed("other");
        assertEquals("ponder_runtime_api_mismatch", state.unavailableReason(), "markFailed does not overwrite api reason");

        state.markReleased();
        assertEquals("ponder_runtime_api_mismatch", state.unavailableReason(), "markReleased does not overwrite api reason");
    }

    private static void adapterWrapperFullLifecycle() {
        PonderDiagnosisApi api = new StubAdapter(PonderRuntimeState.forAvailableApi());

        // 1. Not initialized
        assertTrue(api.available(), "api available");
        assertFalse(api.runtimeReady(), "not ready");
        assertEquals(PonderRuntimeState.REASON_NOT_INITIALIZED, api.unavailableReason(), "not initialized reason");

        // 2. Simulate RuntimeEngine.create throwing IllegalStateException("init failed")
        try {
            throw new IllegalStateException("init failed");
        } catch (IllegalStateException ex) {
            api.markRuntimeFailed(ex.getMessage());
        }
        assertTrue(api.available(), "api still available on init failure");
        assertFalse(api.runtimeReady(), "not ready on init failure");
        assertEquals("init failed", api.unavailableReason(), "failure message recorded");

        // 3. Real initialization succeeds
        assertTrue(api.markRuntimeReady(), "markRuntimeReady");
        assertTrue(api.runtimeReady(), "ready");
        assertEquals(null, api.unavailableReason(), "reason null");

        // 4. Release / world teardown
        api.markRuntimeReleased();
        assertFalse(api.runtimeReady(), "dropped after release");
        assertEquals(PonderRuntimeState.REASON_NOT_INITIALIZED, api.unavailableReason(), "back to not initialized");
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
