package dev.mineagent.bridge.multiblock.create;

import com.simibubi.create.content.fluids.tank.FluidTankBlockEntity;
import dev.mineagent.bridge.multiblock.CreateMultiblockApi;
import net.neoforged.fml.ModList;

import java.lang.reflect.Method;

/**
 * Optional Create read-only multiblock capability probe.
 * Verifies required read-only FluidTankBlockEntity signatures without invoking mutating methods.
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
}
