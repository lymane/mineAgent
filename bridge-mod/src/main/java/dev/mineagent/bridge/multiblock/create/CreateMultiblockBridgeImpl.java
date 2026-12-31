package dev.mineagent.bridge.multiblock.create;

import com.simibubi.create.content.fluids.tank.CreativeFluidTankBlockEntity;
import com.simibubi.create.content.fluids.tank.FluidTankBlockEntity;
import dev.mineagent.bridge.multiblock.BlockBox;
import dev.mineagent.bridge.multiblock.BlockCoord;
import dev.mineagent.bridge.multiblock.CaptureBounds;
import dev.mineagent.bridge.multiblock.CellSample;
import dev.mineagent.bridge.multiblock.ControllerObservation;
import dev.mineagent.bridge.multiblock.ControllerObservation.Axis;
import dev.mineagent.bridge.multiblock.CreateMultiblockApi;
import dev.mineagent.bridge.multiblock.CreateTankAdapter;
import dev.mineagent.bridge.multiblock.CreateTankAdapter.ControllerSample;
import dev.mineagent.bridge.multiblock.CreateTankAdapter.TankMemberSample;
import dev.mineagent.bridge.multiblock.FluidTankValidator;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import net.neoforged.fml.ModList;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Optional Create read-only multiblock capability probe and fluid tank controller observer.
 *
 * <p>Strictly read-only: never invokes {@code getControllerBE()} (which calls {@code Level.getBlockEntity}
 * and can force-load chunks), never invokes {@code ConnectivityHandler.formMulti} or any mutating
 * connectivity method, never reads fluid contents or inventories, and explicitly excludes
 * {@link CreativeFluidTankBlockEntity}.
 */
public final class CreateMultiblockBridgeImpl implements CreateMultiblockApi {
    private final boolean available;
    private final String version;
    private final String unavailableReason;

    public CreateMultiblockBridgeImpl() {
        String detectedVersion = ModList.get().getModContainerById("create")
                .map(c -> c.getModInfo().getVersion().toString())
                .orElse(null);
        this.version = detectedVersion;

        String failure = verifyReadOnlyTankApi();
        this.available = (failure == null);
        this.unavailableReason = failure;
    }

    private static String verifyReadOnlyTankApi() {
        try {
            Class<FluidTankBlockEntity> cls = FluidTankBlockEntity.class;
            requireMethod(cls, "isController");
            requireMethod(cls, "getController");
            requireMethod(cls, "getControllerBE");
            requireMethod(cls, "getWidth");
            requireMethod(cls, "getHeight");
            requireMethod(cls, "getMainConnectionAxis");
            return null;
        } catch (Throwable t) {
            return "create_tank_api_mismatch: " + t.getClass().getSimpleName();
        }
    }

    private static Method requireMethod(Class<?> cls, String name, Class<?>... params) throws NoSuchMethodException {
        return cls.getMethod(name, params);
    }

    @Override
    public boolean available() {
        return available;
    }

    @Override
    public String adapterVersion() {
        return version;
    }

    @Override
    public String unavailableReason() {
        return unavailableReason;
    }

    @Override
    public ControllerObservation observeFluidTanks(
            Object serverLevel,
            BlockBox targetBounds,
            List<CellSample> cells
    ) {
        if (!available) {
            return ControllerObservation.unavailable(
                    unavailableReason != null ? unavailableReason : "create_adapter_unavailable");
        }
        if (!(serverLevel instanceof ServerLevel level)) {
            return ControllerObservation.unavailable("invalid_server_level");
        }
        if (level.getServer() == null || !level.getServer().isSameThread()) {
            return ControllerObservation.unavailable("off_server_thread");
        }
        if (targetBounds == null || cells == null || cells.size() != targetBounds.volume()) {
            return ControllerObservation.unavailable("invalid_snapshot_cells");
        }

        // Local chunk cache storing nulls as well so missing chunks are looked up only once.
        Map<CaptureBounds.ChunkKey, LevelChunk> chunkCache = new HashMap<>();
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();

        List<TankMemberSample> members = new ArrayList<>();
        Set<BlockCoord> uniqueControllers = new LinkedHashSet<>();

        for (CellSample cell : cells) {
            if (cell == null || cell.readState() != CellSample.ReadState.BLOCK
                    || !FluidTankValidator.MACHINE_ID.equals(cell.blockId())) {
                continue;
            }
            BlockCoord pos = cell.worldPos();
            LevelChunk chunk = getLoadedChunk(level, chunkCache, pos.x(), pos.z());
            if (chunk == null) {
                members.add(TankMemberSample.unreadableCell(pos));
                continue;
            }
            cursor.set(pos.x(), pos.y(), pos.z());
            BlockEntity be = chunk.getBlockEntity(cursor, LevelChunk.EntityCreationType.CHECK);
            if (be == null || be.isRemoved()) {
                members.add(TankMemberSample.blockEntityMissing(pos));
                continue;
            }
            if (!(be instanceof FluidTankBlockEntity tankBe) || (be instanceof CreativeFluidTankBlockEntity)) {
                members.add(TankMemberSample.typeMismatch(pos));
                continue;
            }
            // Safe read-only getter: returns stored controller BlockPos without loading chunks.
            BlockPos ctrlBp = tankBe.getController();
            if (ctrlBp == null) {
                members.add(TankMemberSample.controllerPosMissing(pos));
                continue;
            }
            BlockCoord ctrlCoord = new BlockCoord(ctrlBp.getX(), ctrlBp.getY(), ctrlBp.getZ());
            members.add(TankMemberSample.ok(pos, ctrlCoord));
            uniqueControllers.add(ctrlCoord);
        }

        Map<BlockCoord, ControllerSample> controllers = new LinkedHashMap<>(uniqueControllers.size() * 2);
        for (BlockCoord ctrl : uniqueControllers) {
            LevelChunk ctrlChunk = getLoadedChunk(level, chunkCache, ctrl.x(), ctrl.z());
            if (ctrlChunk == null) {
                controllers.put(ctrl, ControllerSample.chunkUnloaded(ctrl));
                continue;
            }
            cursor.set(ctrl.x(), ctrl.y(), ctrl.z());
            BlockState ctrlState = ctrlChunk.getBlockState(cursor);
            String ctrlBlockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(ctrlState.getBlock()));
            BlockEntity ctrlBe = ctrlChunk.getBlockEntity(cursor, LevelChunk.EntityCreationType.CHECK);
            if (ctrlBe == null || ctrlBe.isRemoved()) {
                controllers.put(ctrl, ControllerSample.blockEntityMissing(ctrl));
                continue;
            }
            if (!FluidTankValidator.MACHINE_ID.equals(ctrlBlockId)
                    || !(ctrlBe instanceof FluidTankBlockEntity ctrlTank)
                    || (ctrlBe instanceof CreativeFluidTankBlockEntity)) {
                controllers.put(ctrl, ControllerSample.typeMismatch(ctrl));
                continue;
            }
            if (!ctrlTank.isController()) {
                controllers.put(ctrl, ControllerSample.notController(ctrl));
                continue;
            }
            int width = ctrlTank.getWidth();
            int height = ctrlTank.getHeight();
            Axis axis = mapAxis(ctrlTank.getMainConnectionAxis());
            if (width <= 0 || height <= 0 || axis == null) {
                controllers.put(ctrl, ControllerSample.notReady(ctrl, "invalid_controller_dimensions"));
                continue;
            }
            controllers.put(ctrl, ControllerSample.ok(ctrl, width, height, axis, null));
        }

        String source = version != null
                ? "create:" + version + "/fluid_tank_adapter"
                : CreateTankAdapter.DEFAULT_SOURCE;
        return CreateTankAdapter.observe(targetBounds, cells, members, controllers, source);
    }

    private static LevelChunk getLoadedChunk(
            ServerLevel level,
            Map<CaptureBounds.ChunkKey, LevelChunk> cache,
            int blockX,
            int blockZ
    ) {
        CaptureBounds.ChunkKey key = CaptureBounds.ChunkKey.ofBlock(blockX, blockZ);
        if (cache.containsKey(key)) {
            return cache.get(key);
        }
        LevelChunk chunk = level.getChunkSource().getChunkNow(key.cx(), key.cz());
        cache.put(key, chunk);
        return chunk;
    }

    private static Axis mapAxis(Direction.Axis mcAxis) {
        if (mcAxis == null) {
            return null;
        }
        return switch (mcAxis) {
            case X -> Axis.X;
            case Y -> Axis.Y;
            case Z -> Axis.Z;
        };
    }
}
