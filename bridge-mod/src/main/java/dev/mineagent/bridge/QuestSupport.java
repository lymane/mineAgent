// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import dev.mineagent.bridge.quests.QuestApi;

/** Reflective entry point for optional FTB Quests integration. */
public final class QuestSupport {
    private static final QuestApi API = load();

    private QuestSupport() {}

    private static QuestApi load() {
        try {
            Class.forName("dev.ftb.mods.ftbquests.quest.ServerQuestFile");
        } catch (Throwable absent) {
            return null;
        }
        try {
            Class<?> cls = Class.forName("dev.mineagent.bridge.quests.QuestApiImpl");
            return (QuestApi) cls.getDeclaredConstructor().newInstance();
        } catch (Throwable broken) {
            MineAgentBridge.LOG.warn("[mineagent] FTB Quests is installed but quest bridge failed to load: {}",
                    broken.toString());
            return null;
        }
    }

    public static QuestApi get() {
        return API;
    }

    public static boolean installed() {
        return API != null;
    }
}
