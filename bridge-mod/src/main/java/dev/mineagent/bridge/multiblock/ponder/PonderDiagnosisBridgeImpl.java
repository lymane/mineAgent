package dev.mineagent.bridge.multiblock.ponder;

import com.nododiiiii.ponderer.runtime.api.CompilationResult;
import com.nododiiiii.ponderer.runtime.api.CompileRequest;
import com.nododiiiii.ponderer.runtime.api.RuntimeEngine;
import com.nododiiiii.ponderer.runtime.spi.IngredientResolver;
import com.nododiiiii.ponderer.runtime.spi.RegistrationContribution;
import com.nododiiiii.ponderer.runtime.spi.StructureSource;
import com.nododiiiii.ponderer.scene.SceneSnapshot;
import dev.mineagent.bridge.multiblock.PonderDiagnosisApi;
import dev.mineagent.bridge.util.Dist2;
import net.createmod.ponder.foundation.ui.PonderUI;

import java.util.List;
import java.util.function.BooleanSupplier;

/**
 * Optional client-side Ponder + Ponderer Lib playback capability probe.
 * Does not require the full Ponderer editor mod and never mutates Ponder's global catalog.
 */
public final class PonderDiagnosisBridgeImpl implements PonderDiagnosisApi {
    private final boolean available;
    private final boolean runtimeReady;
    private final String unavailableReason;

    public PonderDiagnosisBridgeImpl() {
        if (!Dist2.isClient()) {
            this.available = false;
            this.runtimeReady = false;
            this.unavailableReason = "client_only";
            return;
        }
        String failure = verifyPlaybackApi();
        this.available = (failure == null);
        this.runtimeReady = (failure == null);
        this.unavailableReason = failure;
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
        return available;
    }

    @Override
    public boolean runtimeReady() {
        return runtimeReady;
    }

    @Override
    public String unavailableReason() {
        return unavailableReason;
    }
}
