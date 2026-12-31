package dev.mineagent.bridge.multiblock.ponder;

import com.nododiiiii.ponderer.runtime.api.CompilationResult;
import com.nododiiiii.ponderer.runtime.api.CompileRequest;
import com.nododiiiii.ponderer.runtime.api.RuntimeEngine;
import com.nododiiiii.ponderer.runtime.spi.IngredientResolver;
import com.nododiiiii.ponderer.runtime.spi.RegistrationContribution;
import com.nododiiiii.ponderer.runtime.spi.StructureSource;
import com.nododiiiii.ponderer.scene.SceneSnapshot;
import dev.mineagent.bridge.multiblock.PonderDiagnosisApi;
import dev.mineagent.bridge.multiblock.PonderRuntimeState;
import dev.mineagent.bridge.util.Dist2;
import net.createmod.ponder.foundation.ui.PonderUI;

import java.util.List;
import java.util.function.BooleanSupplier;

/**
 * Optional client-side Ponder + Ponderer Lib playback capability probe.
 * Probing only marks dependency/API availability; live runtime readiness remains false
 * until LYM-23 explicitly signals successful initialization via {@link #markRuntimeReady()}.
 */
public final class PonderDiagnosisBridgeImpl implements PonderDiagnosisApi {
    private final PonderRuntimeState state;

    public PonderDiagnosisBridgeImpl() {
        if (!Dist2.isClient()) {
            this.state = PonderRuntimeState.forUnavailableApi("client_only");
            return;
        }
        String failure = verifyPlaybackApi();
        this.state = (failure == null)
                ? PonderRuntimeState.forAvailableApi()
                : PonderRuntimeState.forUnavailableApi(failure);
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
}
