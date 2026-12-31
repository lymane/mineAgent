package dev.mineagent.bridge;

import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.mineagent.bridge.multiblock.BlockBox;
import dev.mineagent.bridge.multiblock.CellSample;
import dev.mineagent.bridge.multiblock.ControllerObservation;
import dev.mineagent.bridge.multiblock.CreateMultiblockApi;
import dev.mineagent.bridge.multiblock.PonderDiagnosisApi;
import dev.mineagent.bridge.multiblock.PonderSceneSpec;
import dev.mineagent.bridge.util.Dist2;
import net.minecraft.server.level.ServerLevel;
import net.neoforged.fml.ModList;

import java.util.List;

/**
 * Classloader-isolated entry point for optional Create multiblock validation and
 * client-side Ponder + Ponderer Lib playback capabilities.
 * Never imports {@code com.simibubi.*}, {@code net.createmod.*}, or {@code com.nododiiiii.*}.
 */
public final class MultiblockSupport {
    private static final String CREATE_MOD_ID = "create";
    private static final String PONDER_MOD_ID = "ponder";
    private static final String PONDERER_LIB_MOD_ID = "pondererlib";
    private static final String PONDERER_EDITOR_MOD_ID = "ponderer";
    private static final String FLUID_TANK_MACHINE_ID = "create:fluid_tank";

    private static volatile boolean initialized;
    private static volatile CreateMultiblockApi createApi;
    private static volatile String createUnavailableReason = "not_initialized";
    private static volatile PonderDiagnosisApi ponderApi;
    private static volatile String ponderUnavailableReason = "not_initialized";
    private static volatile boolean createInstalled;
    private static volatile String createVersion;
    private static volatile boolean ponderModInstalled;
    private static volatile boolean pondererLibInstalled;
    private static volatile boolean pondererEditorInstalled;

    private MultiblockSupport() {}

    public static synchronized void init() {
        if (initialized) return;
        initialized = true;
        probeCreate();
        probePonderPlayback();
        MineAgentBridge.LOG.info(
                "[mineagent] multiblock capabilities: createReady={} (installed={}, reason={}), "
                        + "ponderApiAvailable={}, ponderReady={} (ponder={}, pondererlib={}, editor={}, reason={})",
                isCreateReady(), createInstalled, createUnavailableReason(),
                isPonderApiAvailable(), isPonderReady(),
                ponderModInstalled, pondererLibInstalled, pondererEditorInstalled,
                ponderUnavailableReason());
    }

    private static void probeCreate() {
        createInstalled = ModList.get().isLoaded(CREATE_MOD_ID);
        if (!createInstalled) {
            createApi = null;
            createVersion = null;
            createUnavailableReason = "create_mod_not_loaded";
            return;
        }
        createVersion = ModList.get().getModContainerById(CREATE_MOD_ID)
                .map(c -> c.getModInfo().getVersion().toString())
                .orElse(null);
        try {
            Class.forName("com.simibubi.create.content.fluids.tank.FluidTankBlockEntity");
        } catch (Throwable absent) {
            createApi = null;
            createUnavailableReason = "create_api_unavailable";
            MineAgentBridge.LOG.info("[mineagent] Create detected, but FluidTankBlockEntity API is unavailable");
            return;
        }
        Class<?> implCls;
        try {
            implCls = Class.forName("dev.mineagent.bridge.multiblock.create.CreateMultiblockBridgeImpl");
        } catch (ClassNotFoundException notCompiled) {
            createApi = null;
            createUnavailableReason = "create_adapter_not_compiled";
            return;
        }
        try {
            CreateMultiblockApi api = (CreateMultiblockApi) implCls.getDeclaredConstructor().newInstance();
            if (api.available()) {
                createApi = api;
                if (api.adapterVersion() != null) createVersion = api.adapterVersion();
                createUnavailableReason = null;
            } else {
                createApi = null;
                createUnavailableReason = nonBlankOr(api.unavailableReason(), "create_adapter_init_failed");
            }
        } catch (Throwable broken) {
            createApi = null;
            createUnavailableReason = "create_adapter_init_failed";
            MineAgentBridge.LOG.warn("[mineagent] Create multiblock adapter failed to initialize: {}", broken.toString());
        }
    }

    private static void probePonderPlayback() {
        ponderModInstalled = ModList.get().isLoaded(PONDER_MOD_ID);
        pondererLibInstalled = ModList.get().isLoaded(PONDERER_LIB_MOD_ID);
        pondererEditorInstalled = ModList.get().isLoaded(PONDERER_EDITOR_MOD_ID);

        if (!Dist2.isClient()) {
            ponderApi = null;
            ponderUnavailableReason = "client_only";
            return;
        }
        if (!ponderModInstalled) {
            ponderApi = null;
            ponderUnavailableReason = "ponder_mod_not_loaded";
            return;
        }
        if (!pondererLibInstalled) {
            ponderApi = null;
            ponderUnavailableReason = "pondererlib_mod_not_loaded";
            return;
        }
        try {
            Class.forName("net.createmod.ponder.foundation.ui.PonderUI");
            Class.forName("com.nododiiiii.ponderer.runtime.api.RuntimeEngine");
            Class.forName("com.nododiiiii.ponderer.runtime.spi.StructureSource");
            Class.forName("com.nododiiiii.ponderer.runtime.api.CompileRequest");
            Class.forName("com.nododiiiii.ponderer.scene.SceneSnapshot");
        } catch (Throwable absent) {
            ponderApi = null;
            ponderUnavailableReason = "ponder_api_unavailable";
            MineAgentBridge.LOG.info("[mineagent] Ponder/Ponderer Lib detected, but required runtime API is unavailable: {}", absent.toString());
            return;
        }
        Class<?> implCls;
        try {
            implCls = Class.forName("dev.mineagent.bridge.multiblock.ponder.PonderDiagnosisBridgeImpl");
        } catch (ClassNotFoundException notCompiled) {
            ponderApi = null;
            ponderUnavailableReason = "ponder_adapter_not_compiled";
            return;
        }
        try {
            PonderDiagnosisApi api = (PonderDiagnosisApi) implCls.getDeclaredConstructor().newInstance();
            // Cache whenever API signatures are available so LYM-23 can transition runtimeReady
            // from false (not initialized) to true and back to false upon release.
            if (api.available()) {
                ponderApi = api;
                ponderUnavailableReason = api.unavailableReason();
            } else {
                ponderApi = null;
                ponderUnavailableReason = nonBlankOr(api.unavailableReason(), "ponder_adapter_init_failed");
            }
        } catch (Throwable broken) {
            ponderApi = null;
            ponderUnavailableReason = "ponder_adapter_init_failed";
            MineAgentBridge.LOG.warn("[mineagent] Ponder diagnosis adapter failed to initialize: {}", broken.toString());
        }
    }

    private static String nonBlankOr(String value, String fallback) {
        return (value == null || value.isBlank()) ? fallback : value;
    }

    public static CreateMultiblockApi createApi() {
        if (!initialized) init();
        return createApi;
    }

    public static PonderDiagnosisApi ponderApi() {
        if (!initialized) init();
        return ponderApi;
    }

    public static boolean isCreateInstalled() {
        if (!initialized) init();
        return createInstalled;
    }

    public static boolean isCreateReady() {
        CreateMultiblockApi api = createApi();
        if (api == null) return false;
        try {
            return api.available();
        } catch (Throwable t) {
            return false;
        }
    }

    public static boolean isTextDiagnosisAvailable() {
        return isCreateReady();
    }

    public static boolean isMachineAvailable(String machineId) {
        return FLUID_TANK_MACHINE_ID.equals(machineId) && isCreateReady();
    }

    /**
     * Reads Create fluid tank controller observations synchronously on the server thread
     * via the classloader-isolated optional Create adapter.
     */
    public static ControllerObservation observeFluidTanks(
            ServerLevel level,
            BlockBox targetBounds,
            List<CellSample> cells
    ) {
        CreateMultiblockApi api = createApi();
        if (api == null || !api.available()) {
            return ControllerObservation.unavailable(
                    nonBlankOr(createUnavailableReason(), "create_adapter_unavailable"));
        }
        try {
            ControllerObservation observation = api.observeFluidTanks(level, targetBounds, cells);
            return observation != null
                    ? observation
                    : ControllerObservation.unavailable("controller_observation_missing");
        } catch (Throwable t) {
            MineAgentBridge.LOG.warn("[mineagent] Create fluid tank controller read failed: {}", t.toString());
            return ControllerObservation.unavailable("create_controller_read_failed");
        }
    }

    public static boolean isPonderModInstalled() {
        if (!initialized) init();
        return ponderModInstalled;
    }

    public static boolean isPondererLibInstalled() {
        if (!initialized) init();
        return pondererLibInstalled;
    }

    public static boolean isPondererEditorInstalled() {
        if (!initialized) init();
        return pondererEditorInstalled;
    }

    public static boolean isPonderApiAvailable() {
        PonderDiagnosisApi api = ponderApi();
        if (api == null) return false;
        try {
            return api.available();
        } catch (Throwable t) {
            return false;
        }
    }

    public static boolean isPonderReady() {
        PonderDiagnosisApi api = ponderApi();
        if (api == null) return false;
        try {
            return api.available() && api.runtimeReady();
        } catch (Throwable t) {
            return false;
        }
    }

    /** Transitions cached Ponder adapter to ready after live runtime initialization succeeds (LYM-23). */
    public static boolean markPonderRuntimeReady() {
        PonderDiagnosisApi api = ponderApi();
        if (api == null) return false;
        try {
            return api.markRuntimeReady();
        } catch (Throwable t) {
            MineAgentBridge.LOG.warn("[mineagent] failed to mark Ponder runtime ready: {}", t.toString());
            return false;
        }
    }

    /** Records live Ponder runtime initialization/playback failure (LYM-23). */
    public static void markPonderRuntimeFailed(String reason) {
        PonderDiagnosisApi api = ponderApi();
        if (api == null) return;
        try {
            api.markRuntimeFailed(reason);
        } catch (Throwable t) {
            MineAgentBridge.LOG.warn("[mineagent] failed to mark Ponder runtime failed: {}", t.toString());
        }
    }

    /** Drops Ponder runtime readiness after session release or world teardown (LYM-23). */
    public static void markPonderRuntimeReleased() {
        PonderDiagnosisApi api = ponderApi();
        if (api == null) return;
        try {
            api.markRuntimeReleased();
        } catch (Throwable t) {
            MineAgentBridge.LOG.warn("[mineagent] failed to mark Ponder runtime released: {}", t.toString());
        }
    }

    /** Production entry point: compiles and opens a single temporary Ponder scene from an external spec. */
    public static JsonObject playPonderScene(PonderSceneSpec spec) {
        PonderDiagnosisApi api = ponderApi();
        if (api == null) {
            return unavailablePonderJson();
        }
        try {
            return parseObjectOrWrap(api.playSingleSceneJson(spec));
        } catch (Throwable t) {
            return errorPonderJson("ponder_play_failed", t);
        }
    }

    /** Replays the currently active temporary Ponder scene from its PonderLevel backup. */
    public static JsonObject replayPonderScene() {
        PonderDiagnosisApi api = ponderApi();
        if (api == null) {
            return unavailablePonderJson();
        }
        try {
            return parseObjectOrWrap(api.replayActiveSceneJson());
        } catch (Throwable t) {
            return errorPonderJson("ponder_replay_failed", t);
        }
    }

    /** Idempotently closes the currently active temporary Ponder scene. */
    public static JsonObject closePonderScene() {
        PonderDiagnosisApi api = ponderApi();
        if (api == null) {
            return unavailablePonderJson();
        }
        try {
            return parseObjectOrWrap(api.closeActiveSceneJson());
        } catch (Throwable t) {
            return errorPonderJson("ponder_close_failed", t);
        }
    }

    /** Releases active UI, PlaybackSession, RuntimeEngine, and cached diagnosis structures. */
    public static void releasePonderRuntime() {
        PonderDiagnosisApi api = ponderApi;
        if (api == null) return;
        try {
            api.releaseRuntime();
        } catch (Throwable t) {
            MineAgentBridge.LOG.warn("[mineagent] failed to release Ponder runtime: {}", t.toString());
        }
    }

    /** Client-only dev verification runner (never exposed as an MCP tool). */
    public static JsonObject runPonderDevCommand(String action) {
        PonderDiagnosisApi api = ponderApi();
        if (api == null) {
            return unavailablePonderJson();
        }
        try {
            return parseObjectOrWrap(api.runDevSingleGapVerificationJson(action));
        } catch (Throwable t) {
            return errorPonderJson("ponder_dev_command_failed", t);
        }
    }

    private static JsonObject unavailablePonderJson() {
        JsonObject o = Json.obj();
        o.addProperty("ok", false);
        o.addProperty("reason", nonBlankOr(ponderUnavailableReason(), "ponder_api_unavailable"));
        return o;
    }

    private static JsonObject errorPonderJson(String fallbackCode, Throwable t) {
        JsonObject o = Json.obj();
        o.addProperty("ok", false);
        String msg = t.getMessage();
        o.addProperty("reason", (msg == null || msg.isBlank()) ? fallbackCode : msg);
        return o;
    }

    private static JsonObject parseObjectOrWrap(String raw) {
        if (raw == null || raw.isBlank()) {
            JsonObject o = Json.obj();
            o.addProperty("ok", false);
            o.addProperty("reason", "empty_response");
            return o;
        }
        JsonElement el = JsonParser.parseString(raw);
        if (el.isJsonObject()) {
            return el.getAsJsonObject();
        }
        JsonObject o = Json.obj();
        o.add("value", el);
        return o;
    }

    public static String createUnavailableReason() {
        if (!initialized) init();
        return isCreateReady() ? null : createUnavailableReason;
    }

    public static String ponderUnavailableReason() {
        if (!initialized) init();
        if (isPonderReady()) return null;
        PonderDiagnosisApi api = ponderApi;
        if (api != null) {
            try {
                return nonBlankOr(api.unavailableReason(), "ponder_runtime_not_initialized");
            } catch (Throwable t) {
                return "ponder_adapter_init_failed";
            }
        }
        return ponderUnavailableReason;
    }

    public static JsonObject statusJson() {
        if (!initialized) init();
        JsonObject o = Json.obj();
        boolean cReady = isCreateReady();
        boolean pApiAvailable = isPonderApiAvailable();
        boolean pReady = isPonderReady();
        o.addProperty("createInstalled", createInstalled);
        o.addProperty("createReady", cReady);
        addNullableString(o, "createVersion", createVersion);
        addNullableString(o, "createUnavailableReason", cReady ? null : createUnavailableReason);
        o.addProperty("textDiagnosisAvailable", cReady);
        o.addProperty("ponderModInstalled", ponderModInstalled);
        o.addProperty("pondererLibInstalled", pondererLibInstalled);
        o.addProperty("pondererEditorInstalled", pondererEditorInstalled);
        o.addProperty("ponderApiAvailable", pApiAvailable);
        o.addProperty("ponderReady", pReady);
        addNullableString(o, "ponderUnavailableReason", pReady ? null : ponderUnavailableReason());
        return o;
    }

    private static void addNullableString(JsonObject obj, String key, String value) {
        if (value == null) obj.add(key, JsonNull.INSTANCE);
        else obj.addProperty(key, value);
    }
}
