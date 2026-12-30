// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge.quests;

/** Quest book access behind an interface so FTB Quests remains strictly optional. */
public interface QuestApi {
    boolean available();

    String summary(String playerName, String chapterFilter, int limit, String locale);

    String questDetail(long questId, String playerName, String locale);

    default com.google.gson.JsonObject completedSnapshot(String playerName, String locale) {
        return null;
    }
}
