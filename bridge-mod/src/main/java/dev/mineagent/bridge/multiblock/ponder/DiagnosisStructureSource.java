package dev.mineagent.bridge.multiblock.ponder;

import com.nododiiiii.ponderer.runtime.spi.StructureSource;
import dev.mineagent.bridge.multiblock.DiagnosisStructureRegistry;
import dev.mineagent.bridge.multiblock.StructureSnapshot;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.level.levelgen.structure.templatesystem.StructureTemplate;

import java.io.IOException;
import java.io.InputStream;
import java.util.Objects;

/**
 * Memory-only {@link StructureSource} backed strictly by {@link DiagnosisStructureRegistry}.
 *
 * <p>Throws on any unregistered or mismatched resource ID so Ponderer Lib compilation terminates
 * immediately instead of falling back to {@code ponder:debug/scene_1}.
 */
public final class DiagnosisStructureSource implements StructureSource {
    private final DiagnosisStructureRegistry registry;

    public DiagnosisStructureSource(DiagnosisStructureRegistry registry) {
        this.registry = Objects.requireNonNull(registry, "registry");
    }

    @Override
    public StructureTemplate loadSchematic(ResourceLocation id) {
        if (id == null) {
            throw new IllegalArgumentException("unregistered_diagnosis_structure: null resource id");
        }
        StructureSnapshot snapshot = registry.requireSnapshot(id.toString());
        return MemoryStructureTemplateBuilder.buildTemplate(snapshot);
    }

    @Override
    public InputStream open(String path, String pack) throws IOException {
        return registry.openTrackedStream(path, pack);
    }
}
