package dev.mineagent.bridge.multiblock.ponder;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.nododiiiii.ponderer.runtime.api.CompilationResult;
import com.nododiiiii.ponderer.runtime.api.CompileRequest;
import com.nododiiiii.ponderer.runtime.api.RuntimeEngine;
import com.nododiiiii.ponderer.runtime.api.RuntimeFeature;
import com.nododiiiii.ponderer.runtime.api.RuntimeFeatures;
import com.nododiiiii.ponderer.runtime.spi.IngredientResolver;
import com.nododiiiii.ponderer.runtime.spi.RegistrationContribution;
import com.nododiiiii.ponderer.scene.DslScene;
import com.nododiiiii.ponderer.scene.LocalizedText;
import com.nododiiiii.ponderer.scene.SceneSnapshot;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.MineAgentBridge;
import dev.mineagent.bridge.multiblock.DiagnosisPlaybackLifecycle;
import dev.mineagent.bridge.multiblock.DiagnosisPlaybackLifecycle.GuardedRunResult;
import dev.mineagent.bridge.multiblock.DiagnosisPlaybackLifecycle.PresentationOutcome;
import dev.mineagent.bridge.multiblock.DiagnosisPlaybackLifecycle.PresentationResult;
import dev.mineagent.bridge.multiblock.DiagnosisStructureRegistry;
import dev.mineagent.bridge.multiblock.PonderDiagnosisApi;
import dev.mineagent.bridge.multiblock.PonderSceneSpec;
import dev.mineagent.bridge.multiblock.StructureSnapshot;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.resources.ResourceLocation;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

/**
 * Client-side single-scene Ponder diagnosis player backed by an isolated {@link RuntimeEngine}.
 *
 * <p>Never calls {@code PonderIndex.addPlugin(...)}, guaranteeing zero pollution of native
 * hold-W tutorials and the global Ponder catalog.
 */
final class DiagnosisPonderPlayer {
    private static final long CLIENT_TIMEOUT_SECONDS = 10L;

    private final PonderDiagnosisApi ownerApi;
    private final DiagnosisStructureRegistry registry = new DiagnosisStructureRegistry();
    private final DiagnosisStructureSource structureSource = new DiagnosisStructureSource(registry);
    private final DiagnosisPlaybackLifecycle<SessionHandle> lifecycle;

    private RuntimeEngine engine;
    private volatile boolean emptySpaceOutlineFallback = false;

    private final class SessionHandle implements AutoCloseable {
        final CompilationResult compiled;
        private final AtomicBoolean closed = new AtomicBoolean(false);
        DiagnosisPonderUI ui;

        SessionHandle(CompilationResult compiled) {
            this.compiled = compiled;
        }

        @Override
        public void close() {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            DiagnosisPonderUI currentUi = this.ui;
            this.ui = null;
            if (currentUi != null) {
                currentUi.closeSessionOnce();
                Minecraft mc = Minecraft.getInstance();
                if (mc.screen == currentUi) {
                    mc.setScreen(null);
                }
            } else if (compiled.playback() != null) {
                compiled.playback().close();
            }
        }
    }

    DiagnosisPonderPlayer(PonderDiagnosisApi ownerApi) {
        this.ownerApi = Objects.requireNonNull(ownerApi, "ownerApi");
        this.lifecycle = new DiagnosisPlaybackLifecycle<>(
                registry,
                new DiagnosisPlaybackLifecycle.ReadinessSink() {
                    @Override
                    public void onReady() {
                        ownerApi.markRuntimeReady();
                    }

                    @Override
                    public void onFailed(String reason) {
                        ownerApi.markRuntimeFailed(reason);
                    }

                    @Override
                    public void onReleased() {
                        ownerApi.markRuntimeReleased();
                    }
                });
    }

    void setEmptySpaceOutlineFallback(boolean enabled) {
        this.emptySpaceOutlineFallback = enabled;
    }

    boolean isEmptySpaceOutlineFallback() {
        return emptySpaceOutlineFallback;
    }

    private RuntimeEngine ensureEngineOnClient() {
        if (engine != null) {
            return engine;
        }
        if (!RuntimeFeatures.enabled(RuntimeFeature.CORE)) {
            ownerApi.markRuntimeFailed("ponder_core_feature_disabled");
            throw new IllegalStateException("ponder_core_feature_disabled");
        }
        try {
            engine = RuntimeEngine.create(
                    DiagnosisStructureRegistry.ALLOWED_NAMESPACE,
                    structureSource,
                    IngredientResolver.NONE,
                    RegistrationContribution.NONE,
                    () -> false);
            ownerApi.markRuntimeReady();
            MineAgentBridge.LOG.info("[mineagent] Ponder diagnosis RuntimeEngine initialized (isolated, not registered to PonderIndex)");
            return engine;
        } catch (Throwable t) {
            String reason = nonBlankOr(t.getMessage(), t.getClass().getSimpleName());
            ownerApi.markRuntimeFailed("ponder_runtime_init_failed: " + reason);
            throw new IllegalStateException("ponder_runtime_init_failed: " + reason, t);
        }
    }

    JsonObject playSingleScene(PonderSceneSpec spec, boolean openScreen) {
        Objects.requireNonNull(spec, "spec");
        return runOnClient(() -> playSingleSceneOnClient(spec, openScreen));
    }

    private JsonObject playSingleSceneOnClient(PonderSceneSpec spec, boolean openScreen) {
        Minecraft mc = Minecraft.getInstance();
        if (mc.level == null) {
            return error("world_not_loaded");
        }
        RuntimeEngine activeEngine = ensureEngineOnClient();
        Supplier<byte[]> nbtSupplier = () -> {
            try {
                return MemoryStructureTemplateBuilder.buildCompressedNbtBytes(spec.snapshot());
            } catch (IOException ex) {
                throw new UncheckedIOException(ex);
            }
        };

        boolean[] streamVerifiedHolder = new boolean[1];
        PresentationResult<SessionHandle> presentation = lifecycle.compileAndPresent(
                spec.resourceId(),
                spec.snapshot(),
                nbtSupplier,
                () -> {
                    DslScene dsl = toDslScene(spec);
                    SceneSnapshot sceneSnapshot = SceneSnapshot.of(dsl);
                    CompilationResult result = activeEngine.compile(new CompileRequest(sceneSnapshot, 0));
                    if (result == null) {
                        throw new IllegalStateException("ponder_compile_returned_null");
                    }
                    if (result.scene() == null || result.playback() == null) {
                        if (result.playback() != null) {
                            result.playback().close();
                        }
                        throw new IllegalStateException("ponder_compile_incomplete_result");
                    }
                    if (result.scene().getWorld() == null) {
                        result.playback().close();
                        throw new IllegalStateException("ponder_compile_missing_virtual_level");
                    }
                    return new SessionHandle(result);
                },
                openScreen,
                (handle, shouldOpen) -> {
                    // Verify in-memory stream open + close roundtrip on the whitelisted entry.
                    streamVerifiedHolder[0] = verifyTrackedStreamRoundtrip(spec.resourceId());

                    DiagnosisPonderUI ui = new DiagnosisPonderUI(
                            handle.compiled,
                            spec.emptySpaceOutlines(),
                            emptySpaceOutlineFallback,
                            lifecycle::recordReplay,
                            () -> lifecycle.notifySessionClosed(handle));
                    handle.ui = ui;

                    if (!shouldOpen) {
                        return PresentationOutcome.SKIPPED;
                    }
                    Screen prevScreen = mc.screen;
                    mc.setScreen(ui);
                    if (mc.screen == ui) {
                        return PresentationOutcome.MOUNTED;
                    }
                    if (mc.screen != null && mc.screen != prevScreen) {
                        return PresentationOutcome.REPLACED;
                    }
                    return PresentationOutcome.CANCELLED;
                });

        if (!presentation.ok()) {
            JsonObject fail = statusJson();
            fail.addProperty("ok", false);
            fail.addProperty("opened", false);
            fail.addProperty("outcome", presentation.outcome().name().toLowerCase(Locale.ROOT));
            fail.addProperty("reason", nonBlankOr(presentation.failureReason(), "ponder_screen_not_mounted"));
            fail.addProperty("resourceId", spec.resourceId());
            fail.addProperty("streamVerified", streamVerifiedHolder[0]);
            return fail;
        }

        SessionHandle handle = presentation.handle();
        JsonObject out = statusJson();
        out.addProperty("ok", true);
        out.addProperty("opened", presentation.opened());
        out.addProperty("outcome", presentation.outcome().name().toLowerCase(Locale.ROOT));
        out.addProperty("resourceId", spec.resourceId());
        out.addProperty("stepTickCount", handle.compiled.stepTicks().size());
        out.addProperty("streamVerified", streamVerifiedHolder[0]);
        out.addProperty("emptySpaceOutlineFallback", emptySpaceOutlineFallback);
        out.addProperty("totalTime", handle.compiled.scene().getTotalTime());
        return out;
    }

    private boolean verifyTrackedStreamRoundtrip(String resourceId) {
        try (InputStream in = structureSource.open(resourceId, null)) {
            if (in == null) {
                return false;
            }
            byte[] buf = new byte[64];
            return in.read(buf) > 0;
        } catch (IOException ex) {
            MineAgentBridge.LOG.warn("[mineagent] memory stream roundtrip failed for {}: {}", resourceId, ex.toString());
            return false;
        }
    }

    JsonObject replayActiveScene() {
        return runOnClient(() -> {
            SessionHandle active = lifecycle.activeHandle();
            if (active == null || active.ui == null) {
                return error("no_active_ponder_scene");
            }
            active.ui.triggerReplay();
            JsonObject out = statusJson();
            out.addProperty("ok", true);
            out.addProperty("action", "replay");
            out.addProperty("currentTime", active.compiled.scene().getCurrentTime());
            return out;
        });
    }

    JsonObject closeActiveScene() {
        return runOnClient(() -> {
            boolean closed = lifecycle.closeActive();
            JsonObject out = statusJson();
            out.addProperty("ok", true);
            out.addProperty("action", "close");
            out.addProperty("closedActive", closed);
            return out;
        });
    }

    void releaseRuntime() {
        Minecraft mc = Minecraft.getInstance();
        if (mc.isSameThread()) {
            releaseRuntimeOnClient();
        } else {
            mc.execute(this::releaseRuntimeOnClient);
        }
    }

    private void releaseRuntimeOnClient() {
        try {
            lifecycle.releaseAll();
        } finally {
            RuntimeEngine current = engine;
            engine = null;
            if (current != null) {
                try {
                    current.close();
                } catch (Throwable t) {
                    MineAgentBridge.LOG.warn("[mineagent] error closing Ponder RuntimeEngine: {}", t.toString());
                }
            }
            MineAgentBridge.LOG.info("[mineagent] Ponder diagnosis runtime released (activeStreams={})",
                    registry.activeStreamCount());
        }
    }

    JsonObject runDevSingleGapVerification(String rawAction) {
        String action = (rawAction == null || rawAction.isBlank())
                ? "open"
                : rawAction.trim().toLowerCase(Locale.ROOT);
        return switch (action) {
            case "open" -> playSingleScene(PonderSceneSpec.createSection62DevFixture(), true);
            case "open_fallback" -> {
                emptySpaceOutlineFallback = true;
                yield playSingleScene(PonderSceneSpec.createSection62DevFixture(), true);
            }
            case "open_native" -> {
                emptySpaceOutlineFallback = false;
                yield playSingleScene(PonderSceneSpec.createSection62DevFixture(), true);
            }
            case "replay" -> replayActiveScene();
            case "close" -> closeActiveScene();
            case "recompile" -> {
                closeActiveScene();
                yield playSingleScene(PonderSceneSpec.createSection62DevFixture(), true);
            }
            case "release" -> {
                releaseRuntime();
                JsonObject out = statusJson();
                out.addProperty("ok", true);
                out.addProperty("action", "release");
                yield out;
            }
            case "status" -> {
                JsonObject out = statusJson();
                out.addProperty("ok", true);
                yield out;
            }
            case "verify" -> runFullVerificationSequence(false);
            case "verify_close" -> runFullVerificationSequence(true);
            default -> error("unknown_dev_action: " + action);
        };
    }

    /**
     * Runs the full LYM-23 lifecycle verification on the client thread:
     * 1) unregistered resource ID rejection
     * 2) memory load + compile + backup restore check + tracked stream close
     * 3) open UI
     * 4) replay from backup
     * 5) close UI and verify PlaybackSession release
     * 6) recompile and reopen (optionally close & release at end)
     */
    private JsonObject runFullVerificationSequence(boolean closeAndReleaseAtEnd) {
        return runOnClient(() -> {
            Minecraft mc = Minecraft.getInstance();
            if (mc.level == null) {
                return error("world_not_loaded");
            }
            JsonArray checks = new JsonArray();
            boolean allOk = true;

            // 1. Unregistered resource ID must fail hard (no debug fallback).
            boolean rejectedUnknown = false;
            String rejectMessage = null;
            try {
                structureSource.loadSchematic(ResourceLocation.fromNamespaceAndPath("mineagent", "diagnosis/does_not_exist"));
            } catch (IllegalArgumentException ex) {
                rejectedUnknown = true;
                rejectMessage = ex.getMessage();
            }
            addCheck(checks, "reject_unregistered_id", rejectedUnknown,
                    rejectedUnknown ? rejectMessage : "unexpectedly succeeded");
            allOk &= rejectedUnknown;

            // 2. Foreign namespace must fail hard.
            boolean rejectedForeign = false;
            try {
                structureSource.loadSchematic(ResourceLocation.fromNamespaceAndPath("ponder", "debug/scene_1"));
            } catch (IllegalArgumentException ex) {
                rejectedForeign = true;
            }
            addCheck(checks, "reject_foreign_namespace", rejectedForeign,
                    rejectedForeign ? "disallowed namespace rejected" : "unexpectedly succeeded");
            allOk &= rejectedForeign;

            // 3. Compile & open fixed section 6.2 dev fixture.
            PonderSceneSpec fixture = PonderSceneSpec.createSection62DevFixture();
            JsonObject firstPlay = playSingleSceneOnClient(fixture, true);
            boolean firstOk = Json.b(firstPlay, "ok", false)
                    && Json.i(firstPlay, "stepTickCount", 0) > 0
                    && Json.b(firstPlay, "streamVerified", false)
                    && registry.activeStreamCount() == 0;
            addCheck(checks, "compile_and_open_first", firstOk,
                    "stepTicks=" + Json.i(firstPlay, "stepTickCount", 0)
                            + ", totalTime=" + Json.i(firstPlay, "totalTime", 0)
                            + ", activeStreams=" + registry.activeStreamCount());
            allOk &= firstOk;

            // 4. Verify PonderLevel backup exists and restore() does not throw.
            boolean backupOk = false;
            SessionHandle h1 = lifecycle.activeHandle();
            if (h1 != null && h1.compiled.scene().getWorld() != null) {
                h1.compiled.scene().getWorld().restore();
                backupOk = true;
            }
            addCheck(checks, "backup_restore", backupOk, backupOk ? "PonderLevel.restore() ok" : "missing world");
            allOk &= backupOk;

            // 5. Trigger replay.
            JsonObject replayRes = replayActiveScene();
            boolean replayOk = Json.b(replayRes, "ok", false);
            addCheck(checks, "replay_first", replayOk, "replayCount=" + lifecycle.stats().replayCount());
            allOk &= replayOk;

            // 6. Close first UI and confirm session released + idempotent double close.
            JsonObject close1 = closeActiveScene();
            JsonObject close2 = closeActiveScene();
            boolean closeOk = Json.b(close1, "closedActive", false)
                    && !Json.b(close2, "closedActive", true)
                    && lifecycle.stats().activeSessionCount() == 0
                    && registry.activeStreamCount() == 0;
            addCheck(checks, "close_and_idempotent_release", closeOk,
                    "released=" + lifecycle.stats().releasedSessionCount()
                            + ", activeStreams=" + registry.activeStreamCount());
            allOk &= closeOk;

            // 7. Recompile and reopen.
            JsonObject secondPlay = playSingleSceneOnClient(fixture, true);
            boolean secondOk = Json.b(secondPlay, "ok", false)
                    && lifecycle.stats().compileCount() >= 2
                    && ownerApi.runtimeReady();
            addCheck(checks, "recompile_and_reopen", secondOk,
                    "compileCount=" + lifecycle.stats().compileCount()
                            + ", runtimeReady=" + ownerApi.runtimeReady());
            allOk &= secondOk;

            if (closeAndReleaseAtEnd) {
                releaseRuntimeOnClient();
                boolean releasedOk = !ownerApi.runtimeReady()
                        && lifecycle.stats().activeSessionCount() == 0
                        && registry.activeStreamCount() == 0;
                addCheck(checks, "release_runtime_drops_ready", releasedOk,
                        "runtimeReady=" + ownerApi.runtimeReady()
                                + ", reason=" + ownerApi.unavailableReason());
                allOk &= releasedOk;
            }

            JsonObject summary = statusJson();
            summary.addProperty("ok", allOk);
            summary.addProperty("action", closeAndReleaseAtEnd ? "verify_close" : "verify");
            summary.add("checks", checks);
            MineAgentBridge.LOG.info("[mineagent] LYM-23 dev verification summary: {}", summary);
            return summary;
        });
    }

    private static void addCheck(JsonArray checks, String name, boolean passed, String detail) {
        JsonObject c = Json.obj();
        c.addProperty("name", name);
        c.addProperty("passed", passed);
        if (detail != null) c.addProperty("detail", detail);
        checks.add(c);
    }

    JsonObject statusJson() {
        DiagnosisPlaybackLifecycle.Stats st = lifecycle.stats();
        JsonObject o = Json.obj();
        o.addProperty("available", ownerApi.available());
        o.addProperty("runtimeReady", ownerApi.runtimeReady());
        if (ownerApi.unavailableReason() != null) {
            o.addProperty("unavailableReason", ownerApi.unavailableReason());
        }
        o.addProperty("engineInitialized", engine != null);
        o.addProperty("playerFeatureEnabled", RuntimeFeatures.enabled(RuntimeFeature.PLAYER));
        o.addProperty("playerEnhancedActive", RuntimeFeatures.playerEnabled());
        o.addProperty("emptySpaceOutlineFallback", emptySpaceOutlineFallback);
        o.addProperty("compileCount", st.compileCount());
        o.addProperty("openCount", st.openCount());
        o.addProperty("replayCount", st.replayCount());
        o.addProperty("closeCount", st.closeCount());
        o.addProperty("activeSessionCount", st.activeSessionCount());
        o.addProperty("releasedSessionCount", st.releasedSessionCount());
        if (st.lastResourceId() != null) o.addProperty("lastResourceId", st.lastResourceId());
        if (st.lastError() != null) o.addProperty("lastError", st.lastError());
        o.addProperty("registeredStructures", registry.registeredIds().size());
        o.addProperty("activeStreams", registry.activeStreamCount());
        o.addProperty("totalOpenedStreams", registry.totalOpenedStreams());
        o.addProperty("totalClosedStreams", registry.totalClosedStreams());
        return o;
    }

    private static DslScene toDslScene(PonderSceneSpec spec) {
        DslScene scene = new DslScene();
        scene.formatVersion = 1;
        scene.id = spec.sceneId();
        scene.title = LocalizedText.of(spec.title());
        scene.items = List.of(spec.carrierItemId());
        scene.structure = spec.resourceId();
        scene.structures = List.of(spec.resourceId());
        scene.editable = false;

        DslScene.SceneSegment segment = new DslScene.SceneSegment();
        segment.id = "diagnosis_1";
        segment.title = LocalizedText.of(spec.title());
        segment.explicitInitialization = true;
        segment.structure = spec.resourceId();

        List<DslScene.DslStep> dslSteps = new ArrayList<>(spec.steps().size());
        for (PonderSceneSpec.StepSpec s : spec.steps()) {
            DslScene.DslStep step = new DslScene.DslStep();
            step.type = s.type();
            step.structure = s.structure();
            step.duration = s.duration();
            step.degrees = s.degrees();
            step.degreesX = s.degreesX();
            step.direction = s.direction();
            step.color = s.color();
            step.block = s.block();
            step.text = s.text() != null ? LocalizedText.of(s.text()) : null;
            step.blockPos = s.blockPos() != null ? new ArrayList<>(s.blockPos()) : null;
            step.blockPos2 = s.blockPos2() != null ? new ArrayList<>(s.blockPos2()) : null;
            step.bounds = s.bounds() != null ? new ArrayList<>(s.bounds()) : null;
            step.point = s.point() != null ? new ArrayList<>(s.point()) : null;
            step.immediateDisplay = s.immediateDisplay();
            step.spawnParticles = s.spawnParticles();
            step.attachKeyFrame = s.attachKeyFrame();
            dslSteps.add(step);
        }
        segment.steps = dslSteps;
        scene.scenes = List.of(segment);
        return scene;
    }

    private JsonObject runOnClient(Supplier<JsonObject> task) {
        Minecraft mc = Minecraft.getInstance();
        GuardedRunResult<JsonObject> res = DiagnosisPlaybackLifecycle.runGuarded(
                mc.isSameThread(),
                mc::execute,
                task,
                TimeUnit.SECONDS.toMillis(CLIENT_TIMEOUT_SECONDS));
        if (res.completed()) {
            return res.value();
        }
        if (res.timedOut()) {
            return error("ponder_client_timeout");
        }
        if (res.interrupted()) {
            return error("ponder_client_interrupted");
        }
        Throwable cause = res.error();
        MineAgentBridge.LOG.warn("[mineagent] Ponder client task failed: {}", String.valueOf(cause));
        return error(cause == null
                ? "ponder_client_error"
                : nonBlankOr(cause.getMessage(), cause.getClass().getSimpleName()));
    }

    private static JsonObject error(String reason) {
        JsonObject o = Json.obj();
        o.addProperty("ok", false);
        o.addProperty("reason", reason);
        return o;
    }

    private static String nonBlankOr(String value, String fallback) {
        return (value == null || value.isBlank()) ? fallback : value.trim();
    }
}
