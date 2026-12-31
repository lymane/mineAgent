package dev.mineagent.bridge.multiblock.ponder;

import dev.mineagent.bridge.MineAgentBridge;
import dev.mineagent.bridge.multiblock.BlockCoord;
import dev.mineagent.bridge.multiblock.CellSample;
import dev.mineagent.bridge.multiblock.StructureSnapshot;
import net.minecraft.SharedConstants;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.IntTag;
import net.minecraft.nbt.ListTag;
import net.minecraft.nbt.NbtIo;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.StateDefinition;
import net.minecraft.world.level.block.state.properties.Property;
import net.minecraft.world.level.levelgen.structure.templatesystem.StructureTemplate;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;

/**
 * Converts an immutable {@link StructureSnapshot} directly into an in-memory
 * {@link StructureTemplate} or compressed NBT byte array.
 *
 * <p>Strictly strips entities, block entities, inventories, fluids, energy, and text NBT.
 * Never reads from a live {@code ServerLevel} and never writes to disk.
 */
final class MemoryStructureTemplateBuilder {
    private static final int MAX_STATE_PROPERTIES = 32;

    private MemoryStructureTemplateBuilder() {}

    static StructureTemplate buildTemplate(StructureSnapshot snapshot) {
        CompoundTag root = buildSafeNbt(snapshot);
        StructureTemplate template = new StructureTemplate();
        template.load(BuiltInRegistries.BLOCK.asLookup(), root);
        return template;
    }

    static byte[] buildCompressedNbtBytes(StructureSnapshot snapshot) throws IOException {
        CompoundTag root = buildSafeNbt(snapshot);
        ByteArrayOutputStream baos = new ByteArrayOutputStream(2048);
        NbtIo.writeCompressed(root, baos);
        return baos.toByteArray();
    }

    static CompoundTag buildSafeNbt(StructureSnapshot snapshot) {
        BlockCoord size = snapshot.size();
        CompoundTag root = new CompoundTag();
        root.putInt("DataVersion", SharedConstants.getCurrentVersion().getDataVersion().getVersion());

        ListTag sizeTag = new ListTag();
        sizeTag.add(IntTag.valueOf(size.x()));
        sizeTag.add(IntTag.valueOf(size.y()));
        sizeTag.add(IntTag.valueOf(size.z()));
        root.put("size", sizeTag);

        Map<BlockState, Integer> paletteIndex = new LinkedHashMap<>();
        ListTag paletteTag = new ListTag();
        ListTag blocksTag = new ListTag();

        for (CellSample cell : snapshot.cells()) {
            if (!cell.isReadable() || cell.isAir()) {
                continue;
            }
            BlockState state = resolveBlockState(cell);
            Integer idx = paletteIndex.get(state);
            if (idx == null) {
                idx = paletteIndex.size();
                paletteIndex.put(state, idx);
                paletteTag.add(encodeState(state));
            }
            BlockCoord local = cell.localPos();
            CompoundTag blockEntry = new CompoundTag();
            ListTag posTag = new ListTag();
            posTag.add(IntTag.valueOf(local.x()));
            posTag.add(IntTag.valueOf(local.y()));
            posTag.add(IntTag.valueOf(local.z()));
            blockEntry.put("pos", posTag);
            blockEntry.putInt("state", idx);
            // Intentionally omit `nbt` so no block entity data can enter the virtual scene.
            blocksTag.add(blockEntry);
        }

        root.put("palette", paletteTag);
        root.put("blocks", blocksTag);
        root.put("entities", new ListTag());
        return root;
    }

    private static BlockState resolveBlockState(CellSample cell) {
        ResourceLocation loc = ResourceLocation.tryParse(cell.blockId());
        if (loc == null) {
            MineAgentBridge.LOG.warn(
                    "[mineagent] invalid block id '{}' at {}; using barrier placeholder",
                    cell.blockId(), cell.worldPos());
            return Blocks.BARRIER.defaultBlockState();
        }
        Optional<Block> blockOpt = BuiltInRegistries.BLOCK.getOptional(loc);
        if (blockOpt.isEmpty()) {
            MineAgentBridge.LOG.warn(
                    "[mineagent] unknown block '{}' at {}; using barrier placeholder",
                    cell.blockId(), cell.worldPos());
            return Blocks.BARRIER.defaultBlockState();
        }
        Block block = blockOpt.get();
        BlockState state = block.defaultBlockState();
        Map<String, String> props = cell.stateProperties();
        if (props != null && !props.isEmpty()) {
            StateDefinition<Block, BlockState> definition = block.getStateDefinition();
            int applied = 0;
            for (Map.Entry<String, String> entry : props.entrySet()) {
                if (applied >= MAX_STATE_PROPERTIES) break;
                Property<?> prop = definition.getProperty(entry.getKey());
                if (prop == null) continue;
                state = applyProperty(state, prop, entry.getValue());
                applied++;
            }
        }
        return state;
    }

    private static <T extends Comparable<T>> BlockState applyProperty(
            BlockState state, Property<T> prop, String rawValue) {
        Optional<T> parsed = prop.getValue(rawValue);
        return parsed.map(v -> state.setValue(prop, v)).orElse(state);
    }

    private static CompoundTag encodeState(BlockState state) {
        CompoundTag tag = new CompoundTag();
        ResourceLocation key = BuiltInRegistries.BLOCK.getKey(state.getBlock());
        tag.putString("Name", key.toString());
        if (!state.getValues().isEmpty()) {
            CompoundTag props = new CompoundTag();
            for (Map.Entry<Property<?>, Comparable<?>> entry : state.getValues().entrySet()) {
                Property<?> prop = entry.getKey();
                props.putString(prop.getName(), formatPropertyValue(prop, entry.getValue()));
            }
            tag.put("Properties", props);
        }
        return tag;
    }

    @SuppressWarnings("unchecked")
    private static <T extends Comparable<T>> String formatPropertyValue(Property<T> prop, Comparable<?> value) {
        return prop.getName((T) value);
    }
}
