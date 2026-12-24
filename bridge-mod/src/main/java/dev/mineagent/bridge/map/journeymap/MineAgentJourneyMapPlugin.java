package dev.mineagent.bridge.map.journeymap;

import dev.mineagent.bridge.MineAgentBridge;
import journeymap.api.v2.client.IClientAPI;
import journeymap.api.v2.client.IClientPlugin;
import journeymap.api.v2.client.JourneyMapPlugin;
import journeymap.api.v2.client.event.MappingEvent;
import journeymap.api.v2.common.event.ClientEventRegistry;

/**
 * JourneyMap API v2 client plugin that captures {@link IClientAPI} so MineAgent
 * can display and clear {@code modId="mineagent"} region polygons and non-persistent waypoints.
 */
@JourneyMapPlugin(apiVersion = IClientAPI.API_VERSION)
public final class MineAgentJourneyMapPlugin implements IClientPlugin {
    private static volatile IClientAPI clientApi;

    @Override
    public String getModId() {
        return MineAgentBridge.MOD_ID;
    }

    @Override
    public void initialize(IClientAPI jmClientApi) {
        clientApi = jmClientApi;
        ClientEventRegistry.MAPPING_EVENT.subscribe(MineAgentBridge.MOD_ID, event -> {
            if (event != null && event.getStage() == MappingEvent.Stage.MAPPING_STOPPED) {
                JourneyMapBridgeImpl.onMappingStopped();
            }
        });
        MineAgentBridge.LOG.info("[mineagent] JourneyMap API v{} plugin initialized", IClientAPI.API_VERSION);
    }

    public static IClientAPI clientApi() {
        return clientApi;
    }

    public static boolean isReady() {
        return clientApi != null;
    }
}
