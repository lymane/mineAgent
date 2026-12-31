package dev.mineagent.bridge.multiblock;

import java.util.Objects;

/**
 * Pure-JDK coordinator executing {@code world_validate_multiblock} requests with strict input
 * validation, contract error mapping, monotonic session storage, and playback degradation flags.
 * Returned {@link ValidationResponse} intentionally omits per-cell snapshot data.
 */
public final class ValidationCoordinator {
    public static final long MIN_TIMEOUT_MS = 100L;
    public static final long MAX_TIMEOUT_MS = 15_000L;
    public static final long DEFAULT_TIMEOUT_MS = 5_000L;

    private ValidationCoordinator() {}

    public enum ErrorCode {
        INVALID_ARGUMENT,
        NOT_SINGLEPLAYER,
        SESSION_EXPIRED,
        CAPABILITY_UNAVAILABLE,
        TIMEOUT
    }

    public static final class ValidationException extends RuntimeException {
        private static final long serialVersionUID = 1L;
        private final ErrorCode code;
        private final String detailReason;

        public ValidationException(ErrorCode code, String detailReason) {
            super(detailReason);
            this.code = Objects.requireNonNull(code, "code");
            this.detailReason = (detailReason == null || detailReason.isBlank())
                    ? code.name().toLowerCase()
                    : detailReason.trim();
        }

        public ErrorCode code() {
            return code;
        }

        public String detailReason() {
            return detailReason;
        }
    }

    /** Validated input parameters for a single multiblock validation call. */
    public record ValidationRequest(
            String machine,
            String dimension,
            BlockCoord from,
            BlockCoord to,
            String playerName,
            String expectedSessionId,
            long timeoutMs
    ) {
        public ValidationRequest {
            if (machine == null || machine.isBlank()) {
                throw new ValidationException(ErrorCode.INVALID_ARGUMENT, "machine must be non-blank");
            }
            machine = machine.trim();
            if (!FluidTankValidator.MACHINE_ID.equals(machine)) {
                throw new ValidationException(
                        ErrorCode.INVALID_ARGUMENT, "unsupported_machine: " + machine);
            }
            if (dimension == null || dimension.isBlank()) {
                throw new ValidationException(ErrorCode.INVALID_ARGUMENT, "dimension must be non-blank");
            }
            dimension = dimension.trim();
            if (from == null || to == null) {
                throw new ValidationException(
                        ErrorCode.INVALID_ARGUMENT, "target.from and target.to must be provided");
            }
            if (timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
                throw new ValidationException(
                        ErrorCode.INVALID_ARGUMENT,
                        "timeoutMs must be in [" + MIN_TIMEOUT_MS + ", " + MAX_TIMEOUT_MS + "]: " + timeoutMs);
            }
            try {
                CaptureBounds.validatePreDispatch(
                        from, to, FluidTankValidator.EXPECTED_SIZE, FluidTankValidator.EXPECTED_SIZE);
            } catch (IllegalArgumentException ex) {
                throw new ValidationException(ErrorCode.INVALID_ARGUMENT, ex.getMessage());
            }
            playerName = (playerName == null || playerName.isBlank()) ? null : playerName.trim();
            expectedSessionId = (expectedSessionId == null || expectedSessionId.isBlank())
                    ? null
                    : expectedSessionId.trim();
        }
    }

    /** Runtime adapter injected by Bridge (or mocked in pure-JDK offline tests). */
    public interface RuntimeContext {
        boolean serverRunning();

        boolean openToLan();

        String liveSessionId();

        boolean machineAvailable(String machineId);

        String machineUnavailableReason(String machineId);

        boolean ponderAvailable();

        String ponderUnavailableReason();

        StructureSnapshot captureSnapshot(ValidationRequest request);
    }

    /**
     * Public validation summary returned to MCP callers.
     * Intentionally never contains the private {@link StructureSnapshot} or per-cell list.
     */
    public record ValidationResponse(
            DiagnosisResult diagnosis,
            String worldId,
            String sessionId,
            int dataRevision,
            long sampledAt,
            boolean ponderAvailable,
            boolean canPreview,
            String previewBlockedReason,
            String ponderUnavailableReason
    ) {
        public ValidationResponse {
            Objects.requireNonNull(diagnosis, "diagnosis");
            worldId = requireNonBlank(worldId, "worldId");
            sessionId = requireNonBlank(sessionId, "sessionId");
            previewBlockedReason = normalizeOptional(previewBlockedReason);
            ponderUnavailableReason = normalizeOptional(ponderUnavailableReason);
        }
    }

    public static ValidationResponse execute(
            ValidationRequest request,
            RuntimeContext context,
            DiagnosisSessionStore store,
            MultiblockValidator validator
    ) {
        Objects.requireNonNull(request, "request");
        Objects.requireNonNull(context, "context");
        Objects.requireNonNull(store, "store");
        Objects.requireNonNull(validator, "validator");

        // Reserve request order and invalidation epoch before prechecks without clearing active state.
        DiagnosisSessionStore.RequestOrder order = store.reserveOrder();

        if (!context.serverRunning()) {
            throw new ValidationException(
                    ErrorCode.SESSION_EXPIRED,
                    "no server running (singleplayer world not loaded)");
        }
        if (context.openToLan()) {
            throw new ValidationException(
                    ErrorCode.NOT_SINGLEPLAYER,
                    "world is open to LAN; MineAgent multiblock validation is disabled outside private singleplayer");
        }
        String liveSessionId = context.liveSessionId();
        if (liveSessionId == null || liveSessionId.isBlank()) {
            throw new ValidationException(ErrorCode.SESSION_EXPIRED, "world session is unavailable");
        }
        if (request.expectedSessionId() != null && !request.expectedSessionId().equals(liveSessionId)) {
            throw new ValidationException(
                    ErrorCode.SESSION_EXPIRED,
                    "world session expired: requested session does not match active session");
        }
        if (!context.machineAvailable(request.machine())) {
            String reason = normalizeOptional(context.machineUnavailableReason(request.machine()));
            throw new ValidationException(
                    ErrorCode.CAPABILITY_UNAVAILABLE,
                    reason != null ? reason : "machine_capability_unavailable");
        }

        // Atomically activate only if not superseded during prechecks; clears any older active record only then.
        DiagnosisSessionStore.RequestTicket ticket;
        try {
            ticket = store.activateRequest(order, liveSessionId, request.dimension());
        } catch (DiagnosisSessionStore.StaleRequestException ex) {
            throw new ValidationException(
                    ErrorCode.SESSION_EXPIRED,
                    "stale_validation_request: validation request superseded before activation");
        }

        StructureSnapshot snapshot;
        try {
            snapshot = context.captureSnapshot(request);
        } catch (ValidationException ex) {
            throw ex;
        } catch (IllegalArgumentException ex) {
            throw new ValidationException(ErrorCode.INVALID_ARGUMENT, ex.getMessage());
        } catch (IllegalStateException ex) {
            throw mapIllegalState(ex);
        }

        if (snapshot == null) {
            throw new ValidationException(ErrorCode.SESSION_EXPIRED, "structure capture returned null snapshot");
        }
        if (!ticket.sessionId().equals(snapshot.sessionId())) {
            throw new ValidationException(
                    ErrorCode.SESSION_EXPIRED,
                    "world session changed during multiblock validation; result discarded");
        }
        if (!ticket.dimension().equals(snapshot.dimension())) {
            throw new ValidationException(
                    ErrorCode.SESSION_EXPIRED,
                    "dimension changed during multiblock validation; result discarded");
        }

        DiagnosisResult diagnosis = validator.validate(store.nextDiagnosisId(), snapshot);
        try {
            store.commit(ticket, snapshot, diagnosis);
        } catch (DiagnosisSessionStore.StaleRequestException ex) {
            throw new ValidationException(
                    ErrorCode.SESSION_EXPIRED,
                    "stale_validation_request: validation result superseded by newer request or invalidation");
        }

        boolean ponderAvailable = context.ponderAvailable();
        String previewBlockedReason = diagnosis.previewBlockedReason(ponderAvailable);
        boolean canPreview = (previewBlockedReason == null);
        String ponderUnavailableReason = ponderAvailable
                ? null
                : normalizeOptional(context.ponderUnavailableReason());

        return new ValidationResponse(
                diagnosis,
                snapshot.worldId(),
                snapshot.sessionId(),
                snapshot.dataRevision(),
                snapshot.sampledAt(),
                ponderAvailable,
                canPreview,
                previewBlockedReason,
                ponderUnavailableReason
        );
    }

    private static ValidationException mapIllegalState(IllegalStateException ex) {
        String msg = ex.getMessage() == null ? "validation failed" : ex.getMessage();
        if (msg.contains("open to LAN")) {
            return new ValidationException(ErrorCode.NOT_SINGLEPLAYER, msg);
        }
        if (msg.contains("timed out") || msg.contains("expired before execution")) {
            return new ValidationException(ErrorCode.TIMEOUT, msg);
        }
        return new ValidationException(ErrorCode.SESSION_EXPIRED, msg);
    }

    private static String normalizeOptional(String value) {
        return (value == null || value.isBlank()) ? null : value.trim();
    }

    private static String requireNonBlank(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must be non-blank");
        }
        return value.trim();
    }
}
