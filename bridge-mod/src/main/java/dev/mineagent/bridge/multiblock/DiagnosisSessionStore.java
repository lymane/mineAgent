package dev.mineagent.bridge.multiblock;

import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.function.Supplier;

/**
 * Thread-safe, memory-only session store retaining only the latest active multiblock diagnosis
 * and its private {@link StructureSnapshot}. Prevents concurrent out-of-order overwrites using
 * monotonic request sequence numbers and provides read-only lookup, invalidation events, and
 * pre-open freshness re-verification.
 */
public final class DiagnosisSessionStore {
    /** Order and invalidation-epoch token reserved before running validation prechecks. */
    public record RequestOrder(long orderSeq, long invalidationEpoch) {
        public RequestOrder {
            if (orderSeq <= 0L) {
                throw new IllegalArgumentException("orderSeq must be positive: " + orderSeq);
            }
            if (invalidationEpoch < 0L) {
                throw new IllegalArgumentException("invalidationEpoch must be non-negative: " + invalidationEpoch);
            }
        }
    }

    /** Monotonic ticket allocated when a validation request is activated. */
    public record RequestTicket(long requestSeq, String sessionId, String dimension) {
        public RequestTicket {
            if (requestSeq <= 0L) {
                throw new IllegalArgumentException("requestSeq must be positive: " + requestSeq);
            }
            sessionId = requireNonBlank(sessionId, "sessionId");
            dimension = requireNonBlank(dimension, "dimension");
        }
    }

    /** Immutable stored diagnosis entry. {@code snapshot} stays strictly private inside Bridge. */
    public record DiagnosisRecord(
            long requestSeq,
            StructureSnapshot snapshot,
            DiagnosisResult diagnosis,
            boolean stale,
            String staleReason
    ) {
        public DiagnosisRecord {
            if (requestSeq <= 0L) {
                throw new IllegalArgumentException("requestSeq must be positive: " + requestSeq);
            }
            Objects.requireNonNull(snapshot, "snapshot");
            Objects.requireNonNull(diagnosis, "diagnosis");
            staleReason = (staleReason == null || staleReason.isBlank()) ? null : staleReason.trim();
        }
    }

    /** Event emitted outside internal locks whenever the active diagnosis is invalidated or staled. */
    public record InvalidationEvent(long sequence, String reason, String previousDiagnosisId) {
        public InvalidationEvent {
            reason = requireNonBlank(reason, "reason");
            previousDiagnosisId = (previousDiagnosisId == null || previousDiagnosisId.isBlank())
                    ? null
                    : previousDiagnosisId.trim();
        }
    }

    public enum LookupStatus {
        ACTIVE,
        NOT_FOUND,
        STALE,
        SESSION_MISMATCH,
        DIMENSION_MISMATCH
    }

    public record LookupResult(LookupStatus status, DiagnosisRecord record, String reason) {
        public LookupResult {
            Objects.requireNonNull(status, "status");
            reason = (reason == null || reason.isBlank()) ? null : reason.trim();
        }
    }

    public enum FreshnessStatus {
        FRESH,
        STALE,
        MISSING,
        SESSION_EXPIRED
    }

    public record FreshnessCheck(
            FreshnessStatus status,
            DiagnosisRecord record,
            String reason,
            int changedCells,
            BlockCoord firstChangedWorldPos
    ) {
        public FreshnessCheck {
            Objects.requireNonNull(status, "status");
            reason = (reason == null || reason.isBlank()) ? null : reason.trim();
            if (changedCells < 0) {
                throw new IllegalArgumentException("changedCells must be non-negative: " + changedCells);
            }
        }

        public static FreshnessCheck fresh(DiagnosisRecord record) {
            return new FreshnessCheck(FreshnessStatus.FRESH, Objects.requireNonNull(record, "record"), null, 0, null);
        }

        public static FreshnessCheck missing(String reason) {
            return new FreshnessCheck(FreshnessStatus.MISSING, null, reason, 0, null);
        }

        public static FreshnessCheck sessionExpired(String reason) {
            return new FreshnessCheck(FreshnessStatus.SESSION_EXPIRED, null, reason, 0, null);
        }

        public static FreshnessCheck stale(
                DiagnosisRecord record,
                String reason,
                int changedCells,
                BlockCoord firstChangedWorldPos
        ) {
            return new FreshnessCheck(FreshnessStatus.STALE, record, reason, changedCells, firstChangedWorldPos);
        }
    }

    /** Thrown when a validation result arrives after a newer request or invalidation event. */
    public static final class StaleRequestException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public StaleRequestException(String message) {
            super(message);
        }
    }

    private final Object lock = new Object();
    private final AtomicLong diagnosisSeq = new AtomicLong(0L);
    private final CopyOnWriteArrayList<Consumer<InvalidationEvent>> listeners = new CopyOnWriteArrayList<>();

    private long orderCounter = 0L;
    private long activeRequestSeq = 0L;
    private long invalidationEpoch = 0L;
    private DiagnosisRecord activeRecord = null;

    public String nextDiagnosisId() {
        long seq = diagnosisSeq.incrementAndGet();
        return "diag_" + String.format("%03d", seq);
    }

    public void addInvalidationListener(Consumer<InvalidationEvent> listener) {
        Objects.requireNonNull(listener, "listener");
        listeners.addIfAbsent(listener);
    }

    public void removeInvalidationListener(Consumer<InvalidationEvent> listener) {
        if (listener != null) {
            listeners.remove(listener);
        }
    }

    /**
     * Reserves a monotonic request order and captures the current invalidation epoch before
     * running prechecks. Does not clear or modify the currently active diagnosis record.
     */
    public RequestOrder reserveOrder() {
        synchronized (lock) {
            return new RequestOrder(++orderCounter, invalidationEpoch);
        }
    }

    /**
     * Atomically activates a previously reserved request order only if no newer request or
     * invalidation event has occurred since reservation. Clears any previous active record
     * only after activation succeeds.
     */
    public RequestTicket activateRequest(RequestOrder order, String sessionId, String dimension) {
        Objects.requireNonNull(order, "order");
        String normSession = requireNonBlank(sessionId, "sessionId");
        String normDim = requireNonBlank(dimension, "dimension");

        InvalidationEvent event = null;
        synchronized (lock) {
            if (order.invalidationEpoch() != invalidationEpoch || order.orderSeq() <= activeRequestSeq) {
                throw new StaleRequestException(
                        "validation request superseded by newer request or invalidation before activation");
            }
            activeRequestSeq = order.orderSeq();
            if (activeRecord != null) {
                String prevId = activeRecord.diagnosis().diagnosisId();
                activeRecord = null;
                event = new InvalidationEvent(order.orderSeq(), "new_validation_started", prevId);
            }
        }
        if (event != null) {
            notifyListeners(event);
        }
        return new RequestTicket(order.orderSeq(), normSession, normDim);
    }

    /**
     * Reserves a new monotonic request sequence and immediately clears any previous diagnosis
     * so stale UI/preview entries cannot survive once a new validation begins.
     */
    public RequestTicket beginRequest(String sessionId, String dimension) {
        return activateRequest(reserveOrder(), sessionId, dimension);
    }

    /**
     * Commits a completed diagnosis only if {@code ticket} is still the latest active request.
     * Throws {@link StaleRequestException} if superseded by a newer request or invalidation event.
     */
    public DiagnosisRecord commit(
            RequestTicket ticket,
            StructureSnapshot snapshot,
            DiagnosisResult diagnosis
    ) {
        Objects.requireNonNull(ticket, "ticket");
        Objects.requireNonNull(snapshot, "snapshot");
        Objects.requireNonNull(diagnosis, "diagnosis");

        if (!ticket.sessionId().equals(snapshot.sessionId())) {
            throw new IllegalArgumentException("snapshot sessionId does not match request ticket");
        }
        if (!ticket.dimension().equals(snapshot.dimension())) {
            throw new IllegalArgumentException("snapshot dimension does not match request ticket");
        }
        if (!diagnosis.snapshotId().equals(snapshot.snapshotId())
                || !diagnosis.dimension().equals(snapshot.dimension())
                || !diagnosis.origin().equals(snapshot.origin())
                || !diagnosis.size().equals(snapshot.size())) {
            throw new IllegalArgumentException("diagnosis metadata does not match snapshot");
        }

        DiagnosisRecord record = new DiagnosisRecord(ticket.requestSeq(), snapshot, diagnosis, false, null);
        synchronized (lock) {
            if (ticket.requestSeq() != activeRequestSeq) {
                throw new StaleRequestException(
                        "validation result discarded: superseded by newer request or invalidation");
            }
            activeRecord = record;
        }
        return record;
    }

    /** Returns the active non-stale diagnosis matching the given session and dimension, if any. */
    public Optional<DiagnosisRecord> current(String expectedSessionId, String expectedDimension) {
        synchronized (lock) {
            if (activeRecord == null || activeRecord.stale()) {
                return Optional.empty();
            }
            if (!Objects.equals(expectedSessionId, activeRecord.snapshot().sessionId())
                    || !Objects.equals(expectedDimension, activeRecord.snapshot().dimension())) {
                return Optional.empty();
            }
            return Optional.of(activeRecord);
        }
    }

    /** Returns the currently stored record by diagnosisId regardless of stale flag. */
    public Optional<DiagnosisRecord> findByDiagnosisId(String diagnosisId) {
        if (diagnosisId == null || diagnosisId.isBlank()) {
            return Optional.empty();
        }
        String trimmed = diagnosisId.trim();
        synchronized (lock) {
            if (activeRecord != null && trimmed.equals(activeRecord.diagnosis().diagnosisId())) {
                return Optional.of(activeRecord);
            }
            return Optional.empty();
        }
    }

    /** Read-only lookup distinguishing missing, session mismatch, dimension mismatch, stale, and active. */
    public LookupResult lookup(String diagnosisId, String expectedSessionId, String expectedDimension) {
        if (diagnosisId == null || diagnosisId.isBlank()) {
            return new LookupResult(LookupStatus.NOT_FOUND, null, "diagnosis_id_missing");
        }
        String trimmed = diagnosisId.trim();
        DiagnosisRecord rec;
        synchronized (lock) {
            rec = activeRecord;
        }
        if (rec == null || !trimmed.equals(rec.diagnosis().diagnosisId())) {
            return new LookupResult(LookupStatus.NOT_FOUND, null, "diagnosis_not_found");
        }
        if (!Objects.equals(expectedSessionId, rec.snapshot().sessionId())) {
            return new LookupResult(LookupStatus.SESSION_MISMATCH, rec, "session_mismatch");
        }
        if (!Objects.equals(expectedDimension, rec.snapshot().dimension())) {
            return new LookupResult(LookupStatus.DIMENSION_MISMATCH, rec, "dimension_mismatch");
        }
        if (rec.stale()) {
            return new LookupResult(
                    LookupStatus.STALE,
                    rec,
                    rec.staleReason() != null ? rec.staleReason() : "diagnosis_stale");
        }
        return new LookupResult(LookupStatus.ACTIVE, rec, null);
    }

    /** Advances request sequence and invalidation epoch, clears any active record, and notifies listeners. */
    public InvalidationEvent invalidate(String reason) {
        String normReason = (reason == null || reason.isBlank()) ? "invalidated" : reason.trim();
        InvalidationEvent event;
        synchronized (lock) {
            long seq = ++orderCounter;
            activeRequestSeq = seq;
            invalidationEpoch++;
            String prevId = activeRecord != null ? activeRecord.diagnosis().diagnosisId() : null;
            activeRecord = null;
            event = new InvalidationEvent(seq, normReason, prevId);
        }
        notifyListeners(event);
        return event;
    }

    /**
     * Conditionally invalidates the store only when the active record matches both
     * {@code expectedRequestSeq} and {@code expectedDiagnosisId} with no newer in-flight request.
     * Prevents stale background checks from wiping a newer world's record or in-flight ticket.
     */
    public boolean invalidateIfCurrent(long expectedRequestSeq, String expectedDiagnosisId, String reason) {
        if (expectedRequestSeq <= 0L || expectedDiagnosisId == null || expectedDiagnosisId.isBlank()) {
            return false;
        }
        String trimmedId = expectedDiagnosisId.trim();
        String normReason = (reason == null || reason.isBlank()) ? "invalidated" : reason.trim();
        InvalidationEvent event;
        synchronized (lock) {
            if (activeRecord == null
                    || activeRecord.requestSeq() != expectedRequestSeq
                    || activeRequestSeq != expectedRequestSeq
                    || !trimmedId.equals(activeRecord.diagnosis().diagnosisId())) {
                return false;
            }
            long seq = ++orderCounter;
            activeRequestSeq = seq;
            invalidationEpoch++;
            activeRecord = null;
            event = new InvalidationEvent(seq, normReason, trimmedId);
        }
        notifyListeners(event);
        return true;
    }

    /**
     * Conditionally marks the matching active record as stale only when no newer request or
     * invalidation has replaced or superseded it.
     */
    public boolean markStaleIfCurrent(long expectedRequestSeq, String diagnosisId, String reason) {
        if (expectedRequestSeq <= 0L || diagnosisId == null || diagnosisId.isBlank()) {
            return false;
        }
        String trimmed = diagnosisId.trim();
        String normReason = (reason == null || reason.isBlank()) ? "diagnosis_stale" : reason.trim();
        InvalidationEvent event;
        synchronized (lock) {
            if (activeRecord == null
                    || activeRecord.requestSeq() != expectedRequestSeq
                    || activeRequestSeq != expectedRequestSeq
                    || !trimmed.equals(activeRecord.diagnosis().diagnosisId())) {
                return false;
            }
            if (activeRecord.stale() && Objects.equals(activeRecord.staleReason(), normReason)) {
                return true;
            }
            activeRecord = new DiagnosisRecord(
                    activeRecord.requestSeq(),
                    activeRecord.snapshot(),
                    activeRecord.diagnosis(),
                    true,
                    normReason);
            event = new InvalidationEvent(activeRequestSeq, normReason, trimmed);
        }
        notifyListeners(event);
        return true;
    }

    /** Marks the matching active record as stale when no newer in-flight request supersedes it. */
    public boolean markStale(String diagnosisId, String reason) {
        if (diagnosisId == null || diagnosisId.isBlank()) {
            return false;
        }
        String trimmed = diagnosisId.trim();
        String normReason = (reason == null || reason.isBlank()) ? "diagnosis_stale" : reason.trim();
        InvalidationEvent event;
        synchronized (lock) {
            if (activeRecord == null
                    || activeRequestSeq != activeRecord.requestSeq()
                    || !trimmed.equals(activeRecord.diagnosis().diagnosisId())) {
                return false;
            }
            if (activeRecord.stale() && Objects.equals(activeRecord.staleReason(), normReason)) {
                return true;
            }
            long seq = activeRequestSeq;
            activeRecord = new DiagnosisRecord(
                    activeRecord.requestSeq(),
                    activeRecord.snapshot(),
                    activeRecord.diagnosis(),
                    true,
                    normReason);
            event = new InvalidationEvent(seq, normReason, trimmed);
        }
        notifyListeners(event);
        return true;
    }

    /**
     * Re-verifies a stored diagnosis against a fresh read-only snapshot before opening or replaying
     * a preview. Detects session/dimension/bounds changes, per-cell block/state changes, and
     * controller observation changes.
     */
    public FreshnessCheck verifyFreshness(
            String diagnosisId,
            String currentSessionId,
            String currentDimension,
            Supplier<StructureSnapshot> liveResampler
    ) {
        Objects.requireNonNull(liveResampler, "liveResampler");
        LookupResult lookup = lookup(diagnosisId, currentSessionId, currentDimension);
        switch (lookup.status()) {
            case NOT_FOUND -> {
                return FreshnessCheck.missing(lookup.reason());
            }
            case SESSION_MISMATCH -> {
                invalidateIfCurrent(
                        lookup.record().requestSeq(),
                        lookup.record().diagnosis().diagnosisId(),
                        "session_changed");
                return FreshnessCheck.sessionExpired("session_changed");
            }
            case DIMENSION_MISMATCH -> {
                invalidateIfCurrent(
                        lookup.record().requestSeq(),
                        lookup.record().diagnosis().diagnosisId(),
                        "dimension_changed");
                return FreshnessCheck.stale(lookup.record(), "dimension_changed", 0, null);
            }
            case STALE -> {
                return FreshnessCheck.stale(lookup.record(), lookup.reason(), 0, null);
            }
            case ACTIVE -> {
                // Proceed to live re-sample outside lock.
            }
        }

        DiagnosisRecord record = lookup.record();
        long expectedSeq = record.requestSeq();
        StructureSnapshot original = record.snapshot();
        StructureSnapshot fresh;
        try {
            fresh = liveResampler.get();
        } catch (IllegalStateException ex) {
            String msg = ex.getMessage() == null ? "" : ex.getMessage();
            if (msg.contains("open to LAN")) {
                invalidateIfCurrent(expectedSeq, diagnosisId, "open_to_lan");
                return FreshnessCheck.sessionExpired("open_to_lan");
            }
            if (msg.contains("session") || msg.contains("world changed") || msg.contains("no server running")) {
                invalidateIfCurrent(expectedSeq, diagnosisId, "session_changed");
                return FreshnessCheck.sessionExpired("session_changed");
            }
            if (msg.contains("dimension changed")) {
                invalidateIfCurrent(expectedSeq, diagnosisId, "dimension_changed");
                return FreshnessCheck.stale(record, "dimension_changed", 0, null);
            }
            markStaleIfCurrent(expectedSeq, diagnosisId, "resample_failed");
            return FreshnessCheck.stale(record, "resample_failed", 0, null);
        } catch (RuntimeException ex) {
            markStaleIfCurrent(expectedSeq, diagnosisId, "resample_failed");
            return FreshnessCheck.stale(record, "resample_failed", 0, null);
        }

        if (fresh == null) {
            markStaleIfCurrent(expectedSeq, diagnosisId, "resample_unavailable");
            return FreshnessCheck.stale(record, "resample_unavailable", 0, null);
        }
        if (!Objects.equals(original.sessionId(), fresh.sessionId())) {
            invalidateIfCurrent(expectedSeq, diagnosisId, "session_changed");
            return FreshnessCheck.sessionExpired("session_changed");
        }
        if (!Objects.equals(original.dimension(), fresh.dimension()) || !original.bounds().equals(fresh.bounds())) {
            markStaleIfCurrent(expectedSeq, diagnosisId, "bounds_or_dimension_changed");
            return FreshnessCheck.stale(record, "bounds_or_dimension_changed", 0, null);
        }

        List<CellSample> oldCells = original.cells();
        List<CellSample> newCells = fresh.cells();
        int changedCells = 0;
        BlockCoord firstChangedPos = null;
        for (int i = 0; i < oldCells.size(); i++) {
            CellSample oldCell = oldCells.get(i);
            CellSample newCell = newCells.get(i);
            if (!sameCellContent(oldCell, newCell)) {
                changedCells++;
                if (firstChangedPos == null) {
                    firstChangedPos = oldCell.worldPos();
                }
            }
        }
        if (changedCells > 0) {
            markStaleIfCurrent(expectedSeq, diagnosisId, "structure_changed");
            return FreshnessCheck.stale(record, "structure_changed", changedCells, firstChangedPos);
        }

        if (!sameControllerObservation(original.controllerObservation(), fresh.controllerObservation())) {
            markStaleIfCurrent(expectedSeq, diagnosisId, "controller_state_changed");
            return FreshnessCheck.stale(record, "controller_state_changed", 0, null);
        }

        // Re-check that no newer request or invalidation raced with the live re-sample.
        synchronized (lock) {
            if (activeRecord == null
                    || activeRecord.requestSeq() != expectedSeq
                    || activeRequestSeq != expectedSeq
                    || activeRecord.stale()) {
                return FreshnessCheck.stale(record, "superseded_during_verify", 0, null);
            }
            return FreshnessCheck.fresh(activeRecord);
        }
    }

    private static boolean sameCellContent(CellSample a, CellSample b) {
        return a.readState() == b.readState()
                && Objects.equals(a.blockId(), b.blockId())
                && Objects.equals(a.stateProperties(), b.stateProperties());
    }

    private static boolean sameControllerObservation(ControllerObservation a, ControllerObservation b) {
        if (a == b) {
            return true;
        }
        if (a == null || b == null) {
            return false;
        }
        return a.status() == b.status()
                && Objects.equals(a.unavailableReason(), b.unavailableReason())
                && Objects.equals(a.groups(), b.groups());
    }

    private void notifyListeners(InvalidationEvent event) {
        for (Consumer<InvalidationEvent> listener : listeners) {
            try {
                listener.accept(event);
            } catch (Throwable ignored) {
                // Invalidation fan-out must never break lifecycle teardown.
            }
        }
    }

    private static String requireNonBlank(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must be non-blank");
        }
        return value.trim();
    }
}
