// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge.quests;

import com.google.gson.JsonObject;
import net.minecraft.server.MinecraftServer;

/** Quest book access behind an interface so FTB Quests remains strictly optional. */
public interface QuestApi {
    boolean available();

    String summary(String playerName, String chapterFilter, int limit, String locale);

    String questDetail(long questId, String playerName, String locale);

    JsonObject queryGraph(String playerName, String chapterFilter, String locale, boolean privateOnly);

    JsonObject privateQuestAction(JsonObject args);

    void onServerStarted(MinecraftServer server);

    void onServerTick(MinecraftServer server);

    default void onBeforeLevelSave(MinecraftServer server) {}

    void onServerStopping(MinecraftServer server);

    default com.google.gson.JsonObject completedSnapshot(String playerName, String locale) {
        return null;
    }
}
