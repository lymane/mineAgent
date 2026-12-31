package dev.mineagent.bridge;

import dev.mineagent.bridge.multiblock.DiagnosisSessionStore;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.DiagnosisRecord;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.FreshnessCheck;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.InvalidationEvent;
import dev.mineagent.bridge.multiblock.DiagnosisSessionStore.LookupResult;
import dev.mineagent.bridge.multiblock.FluidTankValidator;
import dev.mineagent.bridge.multiblock.StructureSnapshot;
import dev.mineagent.bridge.multiblock.ValidationCoordinator;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.RuntimeContext;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ValidationRequest;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ValidationResponse;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;

import java.util.Optional;
import java.util.function.Consumer;

/**
 * Bridge-level coordinator owning the single active multiblock diagnosis session store,
 * live validation dispatch, lifecycle invalidation hooks, and pre-open freshness re-checks.
 */
public final class MultiblockDiagnosisManager {
    private static final DiagnosisSessionStore STORE = new DiagnosisSessionStore();
    private static final FluidTankValidator FLUID_TANK_VALIDATOR = new FluidTankValidator();
    private static volatile boolean lastPublished = false;

    private static final RuntimeContext LIVE_CONTEXT = new RuntimeContext() {
        @Override
        public boolean serverRunning() {
            return GameBridge.running();
        }

        @Override
        public boolean openToLan() {
            try {
                return GameBridge.running() && GameBridge.server().isPublished();
            } catch (IllegalStateException ex) {
                return false;
            }
        }

        @Override
        public String liveSessionId() {
            return GameBridge.worldSessionId();
        }

        @Override
        public boolean machineAvailable(String machineId) {
            return MultiblockSupport.isMachineAvailable(machineId);
        }

        @Override
        public String machineUnavailableReason(String machineId) {
            if (!FluidTankValidator.MACHINE_ID.equals(machineId)) {
                return "unsupported_machine: " + machineId;
            }
            return MultiblockSupport.createUnavailableReason();
        }

        @Override
        public boolean ponderAvailable() {
            return MultiblockSupport.isPonderReady();
        }

        @Override
        public String ponderUnavailableReason() {
            return MultiblockSupport.ponderUnavailableReason();
        }

        @Override
        public StructureSnapshot captureSnapshot(ValidationRequest request) {
            return StructureCapture.captureFluidTank(
                    request.dimension(),
                    request.from(),
                    request.to(),
                    request.playerName(),
                    request.timeoutMs());
        }
    };

    private MultiblockDiagnosisManager() {}

    public static ValidationResponse validate(ValidationRequest request) {
        return ValidationCoordinator.execute(request, LIVE_CONTEXT, STORE, FLUID_TANK_VALIDATOR);
    }

    public static DiagnosisSessionStore store() {
        return STORE;
    }

    public static Optional<DiagnosisRecord> current(String sessionId, String dimension) {
        return STORE.current(sessionId, dimension);
    }

    public static LookupResult lookup(String diagnosisId, String sessionId, String dimension) {
        return STORE.lookup(diagnosisId, sessionId, dimension);
    }

    public static void addInvalidationListener(Consumer<InvalidationEvent> listener) {
        STORE.addInvalidationListener(listener);
    }

    public static void removeInvalidationListener(Consumer<InvalidationEvent> listener) {
        STORE.removeInvalidationListener(listener);
    }

    public static InvalidationEvent invalidate(String reason) {
        InvalidationEvent event = STORE.invalidate(reason);
        if (event.previousDiagnosisId() != null) {
            MineAgentBridge.LOG.info(
                    "[mineagent] invalidated diagnosis {} (reason={}, seq={})",
                    event.previousDiagnosisId(), event.reason(), event.sequence());
        }
        return event;
    }

    public static void onServerStarted(MinecraftServer server) {
        lastPublished = server != null && server.isPublished();
        invalidate("world_started");
    }

    public static void onServerTick(MinecraftServer server) {
        if (server == null) {
            return;
        }
        boolean published = server.isPublished();
        if (published && !lastPublished) {
            invalidate("open_to_lan");
        }
        lastPublished = published;
    }

    /**
     * Re-verifies a stored diagnosis against live world blocks and Create controller state
     * before LYM-26 opens or replays a Ponder preview.
     */
    public static FreshnessCheck verifyBeforeOpen(String diagnosisId, String playerName) {
        if (!GameBridge.running()) {
            STORE.findByDiagnosisId(diagnosisId)
                    .ifPresent(r -> STORE.invalidateIfCurrent(r.requestSeq(), diagnosisId, "no_server_running"));
            return FreshnessCheck.sessionExpired("no_server_running");
        }
        boolean published;
        try {
            published = GameBridge.server().isPublished();
        } catch (IllegalStateException ex) {
            STORE.findByDiagnosisId(diagnosisId)
                    .ifPresent(r -> STORE.invalidateIfCurrent(r.requestSeq(), diagnosisId, "no_server_running"));
            return FreshnessCheck.sessionExpired("no_server_running");
        }
        if (published) {
            STORE.findByDiagnosisId(diagnosisId)
                    .ifPresent(r -> STORE.invalidateIfCurrent(r.requestSeq(), diagnosisId, "open_to_lan"));
            return FreshnessCheck.sessionExpired("open_to_lan");
        }

        Optional<DiagnosisRecord> maybeRecord = STORE.findByDiagnosisId(diagnosisId);
        if (maybeRecord.isEmpty()) {
            return FreshnessCheck.missing("diagnosis_not_found");
        }
        DiagnosisRecord record = maybeRecord.get();

        final String liveSessionId;
        final String currentDimension;
        try {
            String[] state = GameBridge.onServer(() -> {
                MinecraftServer server = GameBridge.server();
                if (server.isPublished()) {
                    throw new IllegalStateException("world is open to LAN");
                }
                ServerPlayer player = GameBridge.player(playerName);
                String dim = player.level().dimension().location().toString();
                return new String[]{GameBridge.worldSessionId(), dim};
            }, ValidationCoordinator.DEFAULT_TIMEOUT_MS);
            liveSessionId = state[0];
            currentDimension = state[1];
        } catch (IllegalStateException ex) {
            String msg = ex.getMessage() == null ? "" : ex.getMessage();
            String reason = msg.contains("open to LAN") ? "open_to_lan" : "session_changed";
            STORE.invalidateIfCurrent(record.requestSeq(), diagnosisId, reason);
            return FreshnessCheck.sessionExpired(reason);
        }

        return STORE.verifyFreshness(
                diagnosisId,
                liveSessionId,
                currentDimension,
                () -> StructureCapture.captureFluidTank(
                        record.snapshot().dimension(),
                        record.snapshot().origin(),
                        record.snapshot().bounds().max(),
                        playerName));
    }
}
