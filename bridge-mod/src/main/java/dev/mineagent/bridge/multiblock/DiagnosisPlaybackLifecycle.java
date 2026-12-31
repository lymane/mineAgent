package dev.mineagent.bridge.multiblock;

import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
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

    public enum PresentationOutcome {
        MOUNTED,
        SKIPPED,
        CANCELLED,
        REPLACED,
        FAILED
    }

    public record PresentationResult<S>(
            boolean ok,
            boolean opened,
            PresentationOutcome outcome,
            S handle,
            String failureReason
    ) {}

    @FunctionalInterface
    public interface ScreenPresenter<S> {
        PresentationOutcome present(S handle, boolean openScreen) throws Exception;
    }

    public record GuardedRunResult<T>(
            boolean completed,
            boolean timedOut,
            boolean interrupted,
            T value,
            Throwable error
    ) {}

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
                unregisterIfUnused(resourceId);
            }
        }
    }

    private synchronized void unregisterIfUnused(String resourceId) {
        if (active == null || !active.resourceId.equals(resourceId)) {
            registry.unregister(resourceId);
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

    /**
     * Compiles a single scene and verifies screen presentation via {@code presenter}.
     * When {@code openScreen} is true and presentation is cancelled, replaced, or throws,
     * rolls back ONLY this attempt's session handle idempotently without disturbing any
     * newer active session or replacement screen.
     */
    public synchronized PresentationResult<S> compileAndPresent(
            String resourceId,
            StructureSnapshot snapshot,
            Supplier<byte[]> nbtSupplier,
            Supplier<S> compiler,
            boolean openScreen,
            ScreenPresenter<S> presenter
    ) {
        Objects.requireNonNull(presenter, "presenter");
        S created = compileAndOpen(resourceId, snapshot, nbtSupplier, compiler);
        ManagedSession createdSession = active;

        PresentationOutcome outcome;
        String failureReason = null;
        try {
            PresentationOutcome rawOutcome = presenter.present(created, openScreen);
            if (!openScreen) {
                outcome = (rawOutcome == null) ? PresentationOutcome.SKIPPED : rawOutcome;
                if (outcome == PresentationOutcome.SKIPPED) {
                    return new PresentationResult<>(true, false, PresentationOutcome.SKIPPED, created, null);
                }
                failureReason = failureReasonFor(outcome, null);
            } else if (rawOutcome == PresentationOutcome.MOUNTED) {
                return new PresentationResult<>(true, true, PresentationOutcome.MOUNTED, created, null);
            } else {
                outcome = (rawOutcome == null) ? PresentationOutcome.FAILED : rawOutcome;
                failureReason = failureReasonFor(outcome, null);
            }
        } catch (Throwable t) {
            outcome = PresentationOutcome.FAILED;
            failureReason = failureReasonFor(outcome, t);
        }

        // Conditionally detach only if this attempt is still active, then close its handle once.
        if (createdSession != null) {
            if (active == createdSession) {
                active = null;
            }
            createdSession.closeOnce();
        }
        lastError = failureReason;
        return new PresentationResult<>(false, false, outcome, null, failureReason);
    }

    private static String failureReasonFor(PresentationOutcome outcome, Throwable error) {
        if (error != null) {
            return "ponder_screen_open_failed: " + nonBlankOr(error.getMessage(), error.getClass().getSimpleName());
        }
        return switch (outcome) {
            case CANCELLED -> "ponder_screen_open_cancelled";
            case REPLACED -> "ponder_screen_open_replaced";
            default -> "ponder_screen_not_mounted";
        };
    }

    /**
     * Executes {@code task} on a target thread via {@code scheduler}, mirroring {@code GameBridge.onServer}:
     * atomically transitions phase ({@code 0=QUEUED -> 1=STARTED | 2=CANCELLED}) so late tasks
     * released after timeout, interruption, or deadline expiry never execute.
     */
    public static <T> GuardedRunResult<T> runGuarded(
            boolean isSameThread,
            Consumer<Runnable> scheduler,
            Supplier<T> task,
            long timeoutMillis
    ) {
        Objects.requireNonNull(scheduler, "scheduler");
        Objects.requireNonNull(task, "task");
        if (timeoutMillis <= 0L) {
            throw new IllegalArgumentException("timeoutMillis must be positive: " + timeoutMillis);
        }
        if (isSameThread) {
            try {
                return new GuardedRunResult<>(true, false, false, task.get(), null);
            } catch (Throwable t) {
                return new GuardedRunResult<>(false, false, false, null, t);
            }
        }

        CompletableFuture<T> future = new CompletableFuture<>();
        AtomicInteger phase = new AtomicInteger(0); // 0=QUEUED, 1=STARTED, 2=CANCELLED
        long deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis);

        scheduler.accept(() -> {
            if (System.nanoTime() >= deadlineNanos) {
                if (phase.compareAndSet(0, 2)) {
                    future.completeExceptionally(new TimeoutException("ponder_client_timeout"));
                }
                return;
            }
            if (!phase.compareAndSet(0, 1)) {
                return;
            }
            try {
                future.complete(task.get());
            } catch (Throwable t) {
                future.completeExceptionally(t);
            }
        });

        try {
            T value = future.get(timeoutMillis, TimeUnit.MILLISECONDS);
            return new GuardedRunResult<>(true, false, false, value, null);
        } catch (TimeoutException te) {
            if (phase.compareAndSet(0, 2)) {
                future.cancel(false);
            }
            return new GuardedRunResult<>(false, true, false, null, te);
        } catch (InterruptedException ie) {
            if (phase.compareAndSet(0, 2)) {
                future.cancel(false);
            }
            Thread.currentThread().interrupt();
            return new GuardedRunResult<>(false, false, true, null, ie);
        } catch (ExecutionException ee) {
            Throwable cause = ee.getCause() != null ? ee.getCause() : ee;
            if (cause instanceof TimeoutException te) {
                return new GuardedRunResult<>(false, true, false, null, te);
            }
            return new GuardedRunResult<>(false, false, false, null, cause);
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
