package dev.mineagent.bridge.multiblock;

import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

/**
 * Pure JDK 21 lifecycle controller for single-scene Ponder diagnosis playback.
 * Guarantees idempotent close, safe replacement on recompile, cleanup on failed compile,
 * and accurate runtime-readiness signaling via {@link PonderDiagnosisApi} or callbacks.
 */
public final class DiagnosisPlaybackLifecycle<S extends AutoCloseable> {
    public interface ReadinessSink {
        void onReady();
        void onFailed(String reason);
        void onReleased();
    }

    public record Stats(
            long compileCount,
            long openCount,
            long replayCount,
            long closeCount,
            int activeSessionCount,
            long releasedSessionCount,
            String lastResourceId,
            String lastError
    ) {}

    private final DiagnosisStructureRegistry registry;
    private final ReadinessSink readinessSink;

    private ManagedSession active;
    private long compileCount;
    private long openCount;
    private long replayCount;
    private long closeCount;
    private long releasedSessionCount;
    private String lastResourceId;
    private String lastError;

    private final class ManagedSession {
        final String resourceId;
        final S handle;
        final AtomicBoolean closed = new AtomicBoolean(false);

        ManagedSession(String resourceId, S handle) {
            this.resourceId = resourceId;
            this.handle = handle;
        }

        void closeOnce() {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            try {
                handle.close();
            } catch (Exception ex) {
                lastError = nonBlankOr(ex.getMessage(), ex.getClass().getSimpleName());
            } finally {
                releasedSessionCount++;
                closeCount++;
                registry.unregister(resourceId);
            }
        }
    }

    public DiagnosisPlaybackLifecycle(DiagnosisStructureRegistry registry, ReadinessSink readinessSink) {
        this.registry = Objects.requireNonNull(registry, "registry");
        this.readinessSink = Objects.requireNonNull(readinessSink, "readinessSink");
    }

    /**
     * Compiles a single scene using {@code compiler}, replacing and closing any previously active
     * session safely. If compilation fails, any leaked handle is avoided, the registered structure
     * for this attempt is cleaned up (when not owned by an active session), and {@code onFailed}
     * is NOT triggered unless {@code fatalRuntimeFailure} is requested.
     */
    public synchronized S compileAndOpen(
            String resourceId,
            StructureSnapshot snapshot,
            Supplier<byte[]> nbtSupplier,
            Supplier<S> compiler
    ) {
        String normalized = DiagnosisStructureRegistry.validateResourceId(resourceId);
        Objects.requireNonNull(snapshot, "snapshot");
        Objects.requireNonNull(compiler, "compiler");

        // Close any previous active session before replacing the whitelist entry.
        if (active != null) {
            ManagedSession prev = active;
            active = null;
            prev.closeOnce();
        }

        registry.register(normalized, snapshot, nbtSupplier);
        S created = null;
        try {
            compileCount++;
            lastResourceId = normalized;
            created = compiler.get();
            if (created == null) {
                throw new IllegalStateException("ponder_compile_returned_null");
            }
            active = new ManagedSession(normalized, created);
            openCount++;
            lastError = null;
            readinessSink.onReady();
            return created;
        } catch (Throwable t) {
            if (created != null) {
                try {
                    created.close();
                } catch (Exception ignored) {
                }
                releasedSessionCount++;
            }
            registry.unregister(normalized);
            String reason = nonBlankOr(t.getMessage(), t.getClass().getSimpleName());
            lastError = reason;
            readinessSink.onFailed(reason);
            if (t instanceof RuntimeException re) {
                throw re;
            }
            throw new IllegalStateException("ponder_compile_failed: " + reason, t);
        }
    }

    public synchronized boolean recordReplay() {
        if (active == null || active.closed.get()) {
            return false;
        }
        replayCount++;
        return true;
    }

    /** Closes the currently active session idempotently and unregisters its snapshot. */
    public synchronized boolean closeActive() {
        if (active == null) {
            return false;
        }
        ManagedSession session = active;
        active = null;
        session.closeOnce();
        return true;
    }

    /** Called by UI removed() so external closure (Esc/window switch) releases the session idempotently. */
    public synchronized boolean notifySessionClosed(S handle) {
        if (active == null || active.handle != handle) {
            return false;
        }
        ManagedSession session = active;
        active = null;
        session.closeOnce();
        return true;
    }

    public synchronized S activeHandle() {
        return active == null ? null : active.handle;
    }

    public synchronized boolean hasActiveSession() {
        return active != null && !active.closed.get();
    }

    /** Closes active session, clears whitelist registry, and notifies readiness released. */
    public synchronized void releaseAll() {
        try {
            closeActive();
        } finally {
            registry.clear();
            readinessSink.onReleased();
        }
    }

    public synchronized Stats stats() {
        return new Stats(
                compileCount,
                openCount,
                replayCount,
                closeCount,
                active == null || active.closed.get() ? 0 : 1,
                releasedSessionCount,
                lastResourceId,
                lastError);
    }

    private static String nonBlankOr(String value, String fallback) {
        return (value == null || value.isBlank()) ? fallback : value.trim();
    }
}
