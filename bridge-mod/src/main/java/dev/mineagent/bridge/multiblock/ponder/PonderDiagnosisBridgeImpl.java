package dev.mineagent.bridge.multiblock.ponder;

import com.google.gson.JsonObject;
import com.mojang.brigadier.arguments.StringArgumentType;
import com.nododiiiii.ponderer.runtime.api.CompilationResult;
import com.nododiiiii.ponderer.runtime.api.CompileRequest;
import com.nododiiiii.ponderer.runtime.api.RuntimeEngine;
import com.nododiiiii.ponderer.runtime.api.RuntimeFeature;
import com.nododiiiii.ponderer.runtime.api.RuntimeFeatures;
import com.nododiiiii.ponderer.runtime.spi.IngredientResolver;
import com.nododiiiii.ponderer.runtime.spi.RegistrationContribution;
import com.nododiiiii.ponderer.runtime.spi.StructureSource;
import com.nododiiiii.ponderer.scene.DslScene;
import com.nododiiiii.ponderer.scene.LocalizedText;
import com.nododiiiii.ponderer.scene.SceneSnapshot;
import dev.mineagent.bridge.MineAgentBridge;
import dev.mineagent.bridge.multiblock.PonderDiagnosisApi;
import dev.mineagent.bridge.multiblock.PonderRuntimeState;
import dev.mineagent.bridge.multiblock.PonderSceneSpec;
import dev.mineagent.bridge.util.Dist2;
import net.createmod.ponder.foundation.ui.PonderUI;
import net.minecraft.commands.Commands;
import net.minecraft.network.chat.Component;
import net.neoforged.neoforge.client.event.ClientPlayerNetworkEvent;
import net.neoforged.neoforge.client.event.RegisterClientCommandsEvent;
import net.neoforged.neoforge.common.NeoForge;

import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;

/**
 * Optional client-side Ponder + Ponderer Lib playback adapter.
 * Probing only marks dependency/API availability; live runtime readiness becomes true only
 * after {@link DiagnosisPonderPlayer} successfully initializes {@link RuntimeEngine}, and drops
 * back to false upon release or world logout.
 */
public final class PonderDiagnosisBridgeImpl implements PonderDiagnosisApi {
    private static final AtomicBoolean CLIENT_LISTENERS_REGISTERED = new AtomicBoolean(false);

    private final PonderRuntimeState state;
    private final DiagnosisPonderPlayer player;

    public PonderDiagnosisBridgeImpl() {
        if (!Dist2.isClient()) {
            this.state = PonderRuntimeState.forUnavailableApi("client_only");
            this.player = null;
            return;
        }
        String failure = verifyPlaybackApi();
        this.state = (failure == null)
                ? PonderRuntimeState.forAvailableApi()
                : PonderRuntimeState.forUnavailableApi(failure);
        if (failure == null) {
            this.player = new DiagnosisPonderPlayer(this);
            registerClientListeners();
        } else {
            this.player = null;
        }
    }

    private void registerClientListeners() {
        if (!CLIENT_LISTENERS_REGISTERED.compareAndSet(false, true)) {
            return;
        }
        NeoForge.EVENT_BUS.addListener(RegisterClientCommandsEvent.class, event -> {
            // Client-only dev verification command (not exposed as an MCP tool).
            event.getDispatcher().register(
                    Commands.literal("mineagent_ponder_dev")
                            .executes(ctx -> executeDevCommand(ctx.getSource(), "open"))
                            .then(Commands.argument("action", StringArgumentType.word())
                                    .suggests((ctx, builder) -> {
                                        for (String opt : List.of(
                                                "open", "open_native", "open_fallback",
                                                "replay", "close", "recompile",
                                                "verify", "verify_close", "release", "status")) {
                                            builder.suggest(opt);
                                        }
                                        return builder.buildFuture();
                                    })
                                    .executes(ctx -> executeDevCommand(
                                            ctx.getSource(),
                                            StringArgumentType.getString(ctx, "action")))));
        });
        NeoForge.EVENT_BUS.addListener(ClientPlayerNetworkEvent.LoggingOut.class, event -> releaseRuntime());
    }

    private int executeDevCommand(net.minecraft.commands.CommandSourceStack source, String action) {
        JsonObject res = player.runDevSingleGapVerification(action);
        String line = "[mineagent_ponder_dev:" + action + "] " + res;
        MineAgentBridge.LOG.info(line);
        if (res.has("ok") && res.get("ok").getAsBoolean()) {
            source.sendSuccess(() -> Component.literal(line), false);
            return 1;
        }
        source.sendFailure(Component.literal(line));
        return 0;
    }

    private static String verifyPlaybackApi() {
        try {
            PonderUI.class.getDeclaredConstructor(List.class);
            RuntimeEngine.class.getMethod(
                    "create",
                    String.class,
                    StructureSource.class,
                    IngredientResolver.class,
                    RegistrationContribution.class,
                    BooleanSupplier.class);
            RuntimeEngine.class.getMethod("compile", CompileRequest.class);
            StructureSource.class.getMethod("loadSchematic", net.minecraft.resources.ResourceLocation.class);
            StructureSource.class.getMethod("open", String.class, String.class);
            CompileRequest.class.getDeclaredConstructor(SceneSnapshot.class, int.class);
            CompilationResult.class.getMethod("scene");
            CompilationResult.class.getMethod("stepTicks");
            CompilationResult.class.getMethod("playback");
            RuntimeFeatures.class.getMethod("enabled", RuntimeFeature.class);
            SceneSnapshot.class.getMethod("of", DslScene.class);
            LocalizedText.class.getMethod("of", String.class);
            return null;
        } catch (Throwable t) {
            return "ponder_runtime_api_mismatch: " + t.getClass().getSimpleName();
        }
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

    @Override
    public String playSingleSceneJson(PonderSceneSpec spec) {
        if (player == null) {
            return "{\"ok\":false,\"reason\":\"" + safeReason() + "\"}";
        }
        return player.playSingleScene(spec, true).toString();
    }

    @Override
    public String replayActiveSceneJson() {
        if (player == null) {
            return "{\"ok\":false,\"reason\":\"" + safeReason() + "\"}";
        }
        return player.replayActiveScene().toString();
    }

    @Override
    public String closeActiveSceneJson() {
        if (player == null) {
            return "{\"ok\":false,\"reason\":\"" + safeReason() + "\"}";
        }
        return player.closeActiveScene().toString();
    }

    @Override
    public String playbackStatusJson() {
        if (player == null) {
            return "{\"available\":" + available() + ",\"runtimeReady\":" + runtimeReady()
                    + ",\"unavailableReason\":\"" + safeReason() + "\"}";
        }
        return player.statusJson().toString();
    }

    @Override
    public void releaseRuntime() {
        if (player != null) {
            player.releaseRuntime();
        } else {
            state.markReleased();
        }
    }

    @Override
    public String runDevSingleGapVerificationJson(String action) {
        if (player == null) {
            return "{\"ok\":false,\"reason\":\"" + safeReason() + "\"}";
        }
        return player.runDevSingleGapVerification(action).toString();
    }

    private String safeReason() {
        String r = state.unavailableReason();
        return r == null ? "ponder_api_unavailable" : r.replace("\"", "'");
    }
}
