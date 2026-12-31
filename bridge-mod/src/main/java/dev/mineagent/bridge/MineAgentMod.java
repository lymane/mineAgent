// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import dev.mineagent.bridge.client.ClientApi;
import dev.mineagent.bridge.client.MultiblockClientHooks;
import dev.mineagent.bridge.pattern.PatternOutputter;
import dev.mineagent.bridge.client.PatternOutputterScreen;
import dev.mineagent.bridge.util.Dist2;
import net.minecraft.server.level.ServerLevel;
import net.neoforged.bus.api.EventPriority;
import net.minecraft.server.level.ServerPlayer;
import net.neoforged.bus.api.IEventBus;
import net.neoforged.fml.ModContainer;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.event.OnDatapackSyncEvent;
import net.neoforged.neoforge.event.level.LevelEvent;
import net.neoforged.neoforge.event.entity.player.PlayerEvent;
import net.neoforged.neoforge.event.server.ServerStartedEvent;
import net.neoforged.neoforge.event.server.ServerStoppingEvent;
import net.neoforged.neoforge.event.tick.ServerTickEvent;

/** NeoForge entry point for the lightweight MineAgent read-only bridge mod. */
@Mod(MineAgentBridge.MOD_ID)
public final class MineAgentMod {
    public MineAgentMod(IEventBus modEventBus, ModContainer container) {
        PatternOutputter.register(modEventBus);
        if (Dist2.isClient()) {
            PatternOutputterScreen.register(modEventBus);
            MultiblockClientHooks.register(modEventBus);
        }
        try {
            BridgeConfig.load(Dist2.configDir());
            MineAgentBridge.LOG.info("[mineagent] v{} starting on {}", MineAgentBridge.VERSION, Dist2.string());
            if (Dist2.isClient()) {
                ClientSupport.get();
                MapSupport.initClient();
            }
            MultiblockSupport.init();
            MineAgentBridge.startHttp();
        } catch (Throwable t) {
            MineAgentBridge.LOG.error("[mineagent] failed to start HTTP bridge; game will still load", t);
        }

        IEventBus bus = NeoForge.EVENT_BUS;
        bus.addListener((ServerStartedEvent event) -> {
            GameBridge.attach(event.getServer());
            MultiblockDiagnosisManager.onServerStarted(event.getServer());
            PlaySessionTracker.onServerStarted(event.getServer(), GameBridge.worldSessionId());
            MineAgentBridge.LOG.info("[mineagent] world loaded: {}", event.getServer().overworld().dimension().location());
            MineAgentBridge.reloadConfig();
        });
        bus.addListener(EventPriority.LOWEST, (ServerStartedEvent event) ->
                QuestSupport.onServerStarted(event.getServer()));

        bus.addListener((ServerTickEvent.Post event) ->
                QuestSupport.onServerTick(event.getServer()));

        bus.addListener(EventPriority.HIGHEST, (LevelEvent.Save event) -> {
            if (event.getLevel() instanceof ServerLevel sl) {
                QuestSupport.onBeforeLevelSave(sl.getServer());
            }
        });

        bus.addListener(EventPriority.HIGHEST, (ServerStoppingEvent event) -> {
            // Capture final progress before detaching the private chapter for FTB's save.
            try {
                PlaySessionTracker.onServerStopping(event.getServer());
            } finally {
                QuestSupport.onServerStopping(event.getServer());
            }
        });

        bus.addListener((PlayerEvent.PlayerLoggedInEvent event) -> {
            if (event.getEntity() instanceof ServerPlayer sp && GameBridge.running()) {
                PlaySessionTracker.onPlayerLoggedIn(sp);
            }
        });

        bus.addListener((PlayerEvent.PlayerLoggedOutEvent event) -> {
            if (event.getEntity() instanceof ServerPlayer sp && GameBridge.running()) {
                PlaySessionTracker.onPlayerLoggedOut(sp);
                MultiblockDiagnosisManager.invalidate("player_logged_out");
            }
        });

        bus.addListener((PlayerEvent.PlayerChangedDimensionEvent event) -> {
            if (event.getEntity() instanceof ServerPlayer && GameBridge.running()) {
                MultiblockDiagnosisManager.invalidate("dimension_changed");
            }
        });

        bus.addListener((ServerTickEvent.Post event) -> {
            if (GameBridge.running()) {
                MultiblockDiagnosisManager.onServerTick(event.getServer());
                PlaySessionTracker.onServerTick(event.getServer());
            }
        });

        bus.addListener((ServerStoppingEvent event) -> {
            // Clear scan continuations, diagnosis records, and client UI overlays.
            NearbyScanner.clearContinuations();
            RegionScanner.clearContinuations();
            MultiblockDiagnosisManager.invalidate("server_stopping");
            ClientApi client = ClientSupport.get();
            if (client != null) {
                client.clearHighlights();
            }
            MapSupport.clearJourneyMapOverlays();
            MultiblockSupport.releasePonderRuntime();
            // Withdraw discovery pointer before detaching the server facade.
            BridgeDiscovery.withdraw();
            GameBridge.detach();
        });

        bus.addListener((OnDatapackSyncEvent event) -> {
            // event.getPlayer() == null indicates a broadcast /reload sync to all players.
            if (event.getPlayer() == null && GameBridge.running()) {
                int rev = GameBridge.bumpDataRevision();
                MultiblockDiagnosisManager.invalidate("datapack_reload");
                PlaySessionTracker.onDataRevisionChanged(rev);
                MineAgentBridge.LOG.info("[mineagent] datapack reload detected; dataRevision={}", rev);
            }
        });
    }
}
