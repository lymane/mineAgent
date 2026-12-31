package dev.mineagent.bridge;

import com.google.gson.JsonObject;
import dev.mineagent.bridge.quests.QuestApi;

/** Registers private singleplayer per-save FTB Quests management tool ({@code mc_private_quests}). */
public final class PrivateQuestTools {
    private PrivateQuestTools() {}

    public static void registerAll(ToolRegistry registry) {
        if (!QuestSupport.installed()) {
            MineAgentBridge.LOG.info("[mineagent] FTB Quests not detected; mc_private_quests not registered");
            return;
        }
        JsonObject schema = ToolRegistry.schema("action");
        ToolRegistry.strProp(schema, "action", "One of: get, upsert, remove, complete_checkmark.");
        ToolRegistry.strProp(schema, "player", "Optional online player name; defaults to the first online player.");
        ToolRegistry.strProp(schema, "locale", "Optional locale for titles/descriptions (default zh_cn).");
        ToolRegistry.strProp(schema, "chapterTitle", "Optional custom title for the MineAgent private chapter.");
        ToolRegistry.arrProp(schema, "quests", "Array of private quest specs for action=upsert.");
        ToolRegistry.strProp(schema, "questId", "Exact Java long quest ID string for remove or complete_checkmark.");
        ToolRegistry.strProp(schema, "questKey", "Stable private quest key for action=remove.");
        ToolRegistry.strProp(schema, "taskId", "Optional exact Java long task ID string for action=complete_checkmark.");
        ToolRegistry.boolProp(schema, "confirmed", "Must be true for action=complete_checkmark after explicit player approval.");
        ToolRegistry.strProp(schema, "expectedDefinitionHash",
                "Optional SHA-256 definitionHash captured at confirmation time for action=complete_checkmark; rejects completion with CONFLICT if the quest definition changed.");

        registry.add(new McpTool() {
            @Override
            public String name() {
                return "mc_private_quests";
            }

            @Override
            public String description() {
                return "Manage the current singleplayer save's private MineAgent chapter in FTB Quests "
                        + "without modifying pack quests or global config/ftbquests/quests/ files. "
                        + "Progress stays exclusively in FTB Quests' per-save TeamData.";
            }

            @Override
            public JsonObject inputSchema() {
                return schema;
            }

            @Override
            public McpResult call(JsonObject args) {
                return GameBridge.onServer(() -> {
                    QuestApi api = QuestSupport.get();
                    if (api == null || !api.available()) {
                        return McpResult.error("quest file not loaded (no world yet, or FTB Quests unavailable)");
                    }
                    JsonObject out = api.privateQuestAction(args);
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(out));
                }, 20000);
            }
        }, false);
    }
}
