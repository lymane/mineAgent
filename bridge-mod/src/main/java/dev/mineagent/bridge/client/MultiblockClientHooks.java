package dev.mineagent.bridge.client;

import dev.mineagent.bridge.MultiblockDiagnosisManager;
import net.minecraft.server.packs.resources.ResourceManagerReloadListener;
import net.neoforged.bus.api.IEventBus;
import net.neoforged.neoforge.client.event.RegisterClientReloadListenersEvent;

/**
 * Client-only reload listener registration for invalidating active multiblock diagnoses
 * on client resource reload without leaking client event types into dedicated server loading.
 */
public final class MultiblockClientHooks {
    private MultiblockClientHooks() {}

    public static void register(IEventBus modEventBus) {
        modEventBus.addListener((RegisterClientReloadListenersEvent event) ->
                event.registerReloadListener((ResourceManagerReloadListener) rm ->
                        MultiblockDiagnosisManager.invalidate("client_resource_reload")));
    }
}
