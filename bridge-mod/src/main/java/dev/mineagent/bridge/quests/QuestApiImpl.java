// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge.quests;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import dev.ftb.mods.ftblibrary.config.Tristate;
import dev.ftb.mods.ftblibrary.util.NetworkHelper;
import dev.ftb.mods.ftbquests.net.SyncQuestsMessage;
import dev.ftb.mods.ftbquests.quest.BaseQuestFile;
import dev.ftb.mods.ftbquests.quest.Chapter;
import dev.ftb.mods.ftbquests.quest.DependencyRequirement;
import dev.ftb.mods.ftbquests.quest.Quest;
import dev.ftb.mods.ftbquests.quest.QuestObject;
import dev.ftb.mods.ftbquests.quest.QuestObjectBase;
import dev.ftb.mods.ftbquests.quest.ServerQuestFile;
import dev.ftb.mods.ftbquests.quest.TeamData;
import dev.ftb.mods.ftbquests.quest.task.CheckmarkTask;
import dev.ftb.mods.ftbquests.quest.task.CustomTask;
import dev.ftb.mods.ftbquests.quest.task.ItemTask;
import dev.ftb.mods.ftbquests.quest.task.Task;
import dev.ftb.mods.ftbquests.quest.translation.TranslationKey;
import dev.ftb.mods.ftbquests.quest.translation.TranslationManager;
import dev.ftb.mods.ftbquests.quest.translation.TranslationTable;
import dev.ftb.mods.ftbquests.util.FTBQuestsInventoryListener;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.MineAgentBridge;
import dev.mineagent.bridge.util.Dist2;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.storage.LevelResource;

import java.io.IOException;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ThreadLocalRandom;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/** FTB Quests implementation, loaded reflectively only when FTB Quests is present. */
public final class QuestApiImpl implements QuestApi {
    private static final int PRIVATE_SCHEMA_VERSION = 1;
    private static final String DEFAULT_CHAPTER_TITLE = "MineAgent 私人任务";
    private static final String PRIVATE_CHAPTER_FILENAME = "mineagent_private";
    private static final String DEFAULT_ICON_ITEM_ID = "minecraft:compass";

    private static final Pattern LANG_ENTRY_PATTERN = Pattern.compile(
            "^\\s*(?:[\"'])?(?:quest|chapter|task)\\.([0-9A-Fa-f]{1,16})\\.title(?:[\"'])?\\s*:\\s*(?:\"((?:[^\"\\\\]|\\\\.)*)\"|'((?:[^'\\\\]|\\\\.)*)')");
    private static final Pattern RAW_QUEST_LANG_KEY = Pattern.compile(
            "^(?:quest|chapter|task|reward|chapter_group)\\.[0-9A-Fa-f]{1,16}\\.[A-Za-z0-9_.-]+$");
    private static final Pattern CURLY_LANG_KEY = Pattern.compile(
            "^\\{[A-Za-z0-9_.-]+\\.[A-Za-z0-9_.-]+\\}$");
    private static final Pattern HEX_16_PATTERN = Pattern.compile("^[0-9A-Fa-f]{1,16}$");

    // Reflection handles for private FTB Quests fields (verified on 2101.1.30).
    private static final Field SERVER_SHOULD_SAVE_FIELD = findField(ServerQuestFile.class, "shouldSave");
    private static final Field BASE_QUEST_OBJECT_MAP_FIELD = findField(BaseQuestFile.class, "questObjectMap");
    private static final Field QUEST_DEP_REQUIREMENT_FIELD = findField(Quest.class, "dependencyRequirement");
    private static final Field QUEST_INVISIBLE_UNTIL_COMPLETED_FIELD = findField(Quest.class, "invisibleUntilCompleted");
    private static final Field TRANSLATION_MAP_FIELD = findField(TranslationManager.class, "map");
    private static final Field TRANSLATION_SAVE_NEEDED_FIELD = findField(TranslationTable.class, "saveNeeded");

    // In-memory state for the currently loaded singleplayer save only (never shared across saves).
    private volatile boolean pendingMount;
    private volatile boolean pendingRemount;
    private volatile String corruptedDefError;
    private volatile PrivateChapterDef activeDef;
    private long activeChapterId;
    private long syntheticBlockerQuestId;
    private final Map<String, Set<String>> injectedTranslations = new HashMap<>();
    private final Map<Long, List<Long>> missingDepsByQuest = new HashMap<>();
    private final Map<Long, List<String>> missingItemsByQuest = new HashMap<>();
    private final Set<Long> missingItemTaskIds = new HashSet<>();
    private final Set<Long> blockedByMissingRefsQuestIds = new HashSet<>();

    public QuestApiImpl() {
    }

    @Override
    public boolean available() {
        return ServerQuestFile.INSTANCE != null;
    }

    @Override
    public void onServerStarted(MinecraftServer server) {
        this.pendingMount = true;
        this.pendingRemount = false;
        this.corruptedDefError = null;
        this.activeDef = null;
        this.activeChapterId = 0L;
        this.syntheticBlockerQuestId = 0L;
        this.injectedTranslations.clear();
        clearMissingRefState();

        ServerQuestFile file = ServerQuestFile.INSTANCE;
        if (file == null) return;

        LoadResult result = loadPrivateDef(server);
        if (result.state == LoadState.LOADED && result.def != null) {
            this.activeDef = result.def;
            this.corruptedDefError = null;
            mountAndSync(server, file, result.def, false);
        } else if (result.state == LoadState.CORRUPTED) {
            this.corruptedDefError = result.errorMessage;
            MineAgentBridge.LOG.warn("[mineagent] private_quests.json is corrupted or unreadable; preserving original file: {}",
                    result.errorMessage);
        }
        this.pendingMount = false;
    }

    @Override
    public void onServerTick(MinecraftServer server) {
        ServerQuestFile file = ServerQuestFile.INSTANCE;
        if (file == null) return;

        if (pendingMount) {
            pendingMount = false;
            pendingRemount = false;
            LoadResult result = loadPrivateDef(server);
            if (result.state == LoadState.LOADED && result.def != null) {
                activeDef = result.def;
                corruptedDefError = null;
                mountAndSync(server, file, result.def, true);
            } else if (result.state == LoadState.CORRUPTED) {
                corruptedDefError = result.errorMessage;
            }
            return;
        }

        if (pendingRemount || (activeDef != null && activeChapterId != 0L && file.getChapter(activeChapterId) == null)) {
            pendingRemount = false;
            if (activeDef != null) {
                mountAndSync(server, file, activeDef, true);
            } else {
                LoadResult result = loadPrivateDef(server);
                if (result.state == LoadState.LOADED && result.def != null) {
                    activeDef = result.def;
                    corruptedDefError = null;
                    mountAndSync(server, file, result.def, true);
                } else if (result.state == LoadState.CORRUPTED) {
                    corruptedDefError = result.errorMessage;
                }
            }
        }
    }

    @Override
    public void onBeforeLevelSave(MinecraftServer server) {
        ServerQuestFile file = ServerQuestFile.INSTANCE;
        if (file == null || (activeChapterId == 0L && injectedTranslations.isEmpty())) return;
        if (!isShouldSave(file) && !anyInjectedTranslationTableDirty(file)) return;

        // Preserve FTB's own shouldSave and TranslationTable.saveNeeded intent so legitimate pack edits
        // (including edits made before turning off editing_mode) still persist to disk.
        // Save per-save TeamData first, silently detach private objects/translations, and remount next tick.
        for (TeamData td : file.getAllTeamData()) {
            try {
                td.saveIfChanged();
            } catch (RuntimeException e) {
                MineAgentBridge.LOG.warn("[mineagent] failed to save TeamData {} before save-time isolation: {}",
                        td.getTeamId(), e.toString());
            }
        }
        unmountSilently(file);
        pendingRemount = true;
    }

    @Override
    public void onServerStopping(MinecraftServer server) {
        pendingMount = false;
        pendingRemount = false;
        ServerQuestFile file = ServerQuestFile.INSTANCE;
        if (file != null && (activeChapterId != 0L || !injectedTranslations.isEmpty())) {
            // Save all TeamData progress BEFORE unmounting so per-save FTB progress is never lost,
            // while preserving FTB's own shouldSave / saveNeeded flags so pack edits persist on shutdown.
            for (TeamData td : file.getAllTeamData()) {
                try {
                    td.saveIfChanged();
                } catch (RuntimeException e) {
                    MineAgentBridge.LOG.warn("[mineagent] failed to save TeamData {} before unmount: {}",
                            td.getTeamId(), e.toString());
                }
            }
            unmountSilently(file);
        }
        activeDef = null;
        activeChapterId = 0L;
        syntheticBlockerQuestId = 0L;
        corruptedDefError = null;
        injectedTranslations.clear();
        clearMissingRefState();
    }

    @Override
    public String summary(String playerName, String chapterFilter, int limit, String locale) {
        ServerQuestFile file = ServerQuestFile.INSTANCE;
        if (file == null) return "quest file not loaded";
        ServerPlayer player = GameBridge.player(playerName);
        TeamData data = file.getOrCreateTeamData(player);
        Map<String, String> lang = loadLangTitles(locale);

        List<Chapter> chapters = new ArrayList<>();
        file.forAllChapters(chapters::add);

        Map<Long, List<Quest>> byChapter = new LinkedHashMap<>();
        file.forAllQuests(quest -> byChapter
                .computeIfAbsent(quest.getQuestChapter().getId(), k -> new ArrayList<>())
                .add(quest));

        String filter = chapterFilter == null || chapterFilter.isBlank() ? null : chapterFilter.toLowerCase(Locale.ROOT);
        StringBuilder sb = new StringBuilder();
        sb.append("team: ").append(data.getName()).append(" (").append(data.getTeamId()).append(")\n");

        int printed = 0;
        int chaptersShown = 0;
        for (Chapter chapter : chapters) {
            String title = title(chapter, file, locale, lang);
            if (filter != null && !title.toLowerCase(Locale.ROOT).contains(filter)
                    && !String.valueOf(chapter.getId()).equals(chapterFilter)) {
                continue;
            }
            List<Quest> quests = byChapter.getOrDefault(chapter.getId(), List.of()).stream()
                    .filter(q -> syntheticBlockerQuestId == 0L || q.getId() != syntheticBlockerQuestId)
                    .toList();
            long done = quests.stream().filter(q -> data.getCompletedTime(q.getId()).isPresent()).count();
            sb.append("\n== ").append(title).append("  [id=").append(chapter.getId()).append("]  ")
                    .append(done).append('/').append(quests.size()).append(" completed ==\n");
            chaptersShown++;
            for (Quest quest : quests) {
                if (printed >= limit) {
                    sb.append("  … limit reached, narrow with the chapter filter\n");
                    return sb.toString();
                }
                boolean completed = data.getCompletedTime(quest.getId()).isPresent();
                sb.append(completed ? "  [x] " : "  [ ] ")
                        .append(title(quest, file, locale, lang))
                        .append("  id=").append(quest.getId())
                        .append("  tasks=").append(quest.getTasks().size());
                if (!completed && data.getStartedTime(quest.getId()).isPresent()) {
                    sb.append(" (started)");
                }
                sb.append('\n');
                printed++;
            }
        }
        if (chaptersShown == 0) {
            sb.append("(no chapter matched '").append(chapterFilter).append("')\n");
        }
        sb.append("\n").append(printed).append(" quests listed, ").append(chaptersShown).append(" chapters shown");
        return sb.toString();
    }

    @Override
    public String questDetail(long questId, String playerName, String locale) {
        ServerQuestFile file = ServerQuestFile.INSTANCE;
        if (file == null) return "quest file not loaded";
        QuestObjectBase base = file.getBase(questId);
        if (base == null) return "no quest object with id " + questId;
        ServerPlayer player = GameBridge.player(playerName);
        TeamData data = file.getOrCreateTeamData(player);
        Map<String, String> lang = loadLangTitles(locale);

        StringBuilder sb = new StringBuilder();
        sb.append("type: ").append(base.getObjectType()).append('\n');
        sb.append("id: ").append(base.getId()).append('\n');
        sb.append("title: ").append(title(base, file, locale, lang)).append('\n');
        boolean completed = data.getCompletedTime(base.getId()).isPresent();
        sb.append("completed: ").append(completed);
        data.getCompletedTime(base.getId()).ifPresent(d -> sb.append(" at ").append(d));
        sb.append('\n');
        data.getStartedTime(base.getId()).ifPresent(d -> sb.append("started: ").append(d).append('\n'));
        sb.append("progress: ").append(data.getProgress(base.getId())).append('\n');

        if (base instanceof Quest quest) {
            sb.append("chapter: ").append(title(quest.getQuestChapter(), file, locale, lang)).append('\n');
            List<Task> tasks = new ArrayList<>(quest.getTasks());
            sb.append("tasks (").append(tasks.size()).append("):\n");
            for (Task task : tasks) {
                sb.append("  - ").append(task.getClass().getSimpleName())
                        .append(" id=").append(task.getId())
                        .append(" progress=").append(data.getProgress(task))
                        .append('\n');
            }
            sb.append("rewards (").append(quest.getRewards().size()).append(")\n");
        }
        return sb.toString();
    }

    @Override
    public JsonObject completedSnapshot(String playerName, String locale) {
        try {
            ServerQuestFile file = ServerQuestFile.INSTANCE;
            if (file == null) return null;
            ServerPlayer player = GameBridge.player(playerName);
            TeamData data = file.getOrCreateTeamData(player);
            Map<String, String> lang = loadLangTitles(locale);

            JsonArray completed = Json.arr();
            int[] totalCount = new int[]{0};
            Set<Long> seenIds = new HashSet<>();
            file.forAllQuests(quest -> {
                if (syntheticBlockerQuestId != 0L && quest.getId() == syntheticBlockerQuestId) return;
                if (!seenIds.add(quest.getId())) return;
                totalCount[0]++;
                if (data.getCompletedTime(quest.getId()).isPresent()) {
                    JsonObject entry = Json.obj();
                    entry.addProperty("id", String.valueOf(quest.getId()));
                    entry.addProperty("title", stripFormatting(title(quest, file, locale, lang)));
                    Chapter chapter = quest.getQuestChapter();
                    entry.addProperty("chapter", chapter == null ? "General" : stripFormatting(title(chapter, file, locale, lang)));
                    completed.add(entry);
                }
            });

            // Read-only fallback for private quests that are temporarily detached during LevelEvent.Save
            // (pendingRemount) or not yet mounted at very early player login (pendingMount).
            // Never remount into ServerQuestFile here so save/shutdown isolation remains strictly untouched.
            PrivateChapterDef detachedDef = this.activeDef;
            if (detachedDef == null && pendingMount) {
                MinecraftServer server = GameBridge.server();
                if (server != null) {
                    LoadResult loaded = loadPrivateDef(server);
                    if (loaded.state == LoadState.LOADED && loaded.def != null) {
                        detachedDef = loaded.def;
                    }
                }
            }
            if (detachedDef != null && detachedDef.quests != null) {
                String privateChapterTitle = stripFormatting(
                        detachedDef.chapterTitle == null || detachedDef.chapterTitle.isBlank()
                                ? DEFAULT_CHAPTER_TITLE
                                : detachedDef.chapterTitle
                );
                for (PrivateQuestDef qd : detachedDef.quests) {
                    if (qd == null || qd.id == 0L || !seenIds.add(qd.id)) continue;
                    totalCount[0]++;
                    if (data.getCompletedTime(qd.id).isPresent()) {
                        JsonObject entry = Json.obj();
                        entry.addProperty("id", String.valueOf(qd.id));
                        String qTitle = qd.title == null || qd.title.isBlank() ? String.valueOf(qd.id) : qd.title;
                        entry.addProperty("title", stripFormatting(qTitle));
                        entry.addProperty("chapter", privateChapterTitle);
                        completed.add(entry);
                    }
                }
            }

            JsonObject out = Json.obj();
            out.addProperty("available", true);
            out.addProperty("teamId", String.valueOf(data.getTeamId()));
            out.addProperty("teamName", data.getName());
            out.addProperty("totalQuestCount", totalCount[0]);
            out.add("completed", completed);
            return out;
        } catch (Throwable t) {
            MineAgentBridge.LOG.debug("[mineagent] failed to capture completed quest snapshot: {}", t.toString());
            return null;
        }
    }

    @Override
    public JsonObject queryGraph(String playerName, String chapterFilter, String locale, boolean privateOnly) {
        ServerQuestFile file = ServerQuestFile.INSTANCE;
        if (file == null) throw new IllegalStateException("quest file not loaded");
        if (pendingRemount && activeDef != null && activeChapterId == 0L) {
            pendingRemount = false;
            mountAndSync(GameBridge.server(), file, activeDef, true);
        }
        ServerPlayer player = GameBridge.player(playerName);
        TeamData data = file.getOrCreateTeamData(player);
        String effectiveLocale = normalizeLocale(locale);
        Map<String, String> lang = loadLangTitles(effectiveLocale);

        Map<Long, PrivateQuestDef> privateDefById = new HashMap<>();
        if (activeDef != null) {
            for (PrivateQuestDef qd : activeDef.quests) {
                privateDefById.put(qd.id, qd);
            }
        }

        String filter = chapterFilter == null || chapterFilter.isBlank() ? null : chapterFilter.toLowerCase(Locale.ROOT);
        List<Chapter> chapters = new ArrayList<>();
        file.forAllChapters(chapters::add);

        Map<Long, List<Quest>> byChapter = new LinkedHashMap<>();
        file.forAllQuests(quest -> byChapter
                .computeIfAbsent(quest.getQuestChapter().getId(), k -> new ArrayList<>())
                .add(quest));

        JsonArray nodes = new JsonArray();
        for (Chapter chapter : chapters) {
            boolean isPrivateChapter = activeChapterId != 0L && chapter.getId() == activeChapterId;
            if (privateOnly && !isPrivateChapter) continue;

            String chapterTitle = isPrivateChapter && activeDef != null
                    ? activeDef.chapterTitle
                    : title(chapter, file, effectiveLocale, lang);
            if (filter != null
                    && !chapterTitle.toLowerCase(Locale.ROOT).contains(filter)
                    && !String.valueOf(chapter.getId()).equals(chapterFilter)) {
                continue;
            }

            for (Quest quest : byChapter.getOrDefault(chapter.getId(), List.of())) {
                if (syntheticBlockerQuestId != 0L && quest.getId() == syntheticBlockerQuestId) continue;
                nodes.add(buildQuestJson(quest, chapter, chapterTitle, isPrivateChapter,
                        privateDefById.get(quest.getId()), data, file, effectiveLocale, lang));
            }
        }

        JsonObject out = Json.obj();
        out.addProperty("teamId", data.getTeamId().toString());
        out.addProperty("teamName", data.getName());
        if (activeChapterId != 0L && activeDef != null) {
            out.addProperty("privateChapterId", Long.toString(activeChapterId));
            out.addProperty("privateChapterTitle", activeDef.chapterTitle);
        } else {
            out.add("privateChapterId", null);
            out.add("privateChapterTitle", null);
        }
        if (corruptedDefError != null) {
            out.addProperty("privateChapterError", corruptedDefError);
        }
        out.add("nodes", nodes);
        return out;
    }

    @Override
    public JsonObject privateQuestAction(JsonObject args) {
        MinecraftServer server = GameBridge.server();
        assertPrivateSingleplayer(server);
        ServerQuestFile file = ServerQuestFile.INSTANCE;
        if (file == null) throw new IllegalStateException("quest file not loaded");

        String action = Json.str(args, "action", "").trim().toLowerCase(Locale.ROOT);
        String playerName = Json.str(args, "player", null);
        String locale = normalizeLocale(Json.str(args, "locale", "zh_cn"));
        ServerPlayer player = GameBridge.player(playerName);
        TeamData data = file.getOrCreateTeamData(player);

        // Fail closed when private_quests.json is corrupted/unreadable; re-check so manual repair recovers automatically.
        ensurePrivateDefLoadedOrThrow(server, file);
        if (pendingRemount && activeDef != null && activeChapterId == 0L) {
            pendingRemount = false;
            mountAndSync(server, file, activeDef, true);
        }

        return switch (action) {
            case "get" -> buildPrivateSnapshot(file, data, locale, "get", null, null);
            case "upsert" -> handleUpsert(server, file, player, data, locale, args);
            case "remove" -> handleRemove(server, file, player, data, locale, args);
            case "complete_checkmark" -> handleCompleteCheckmark(server, file, player, data, locale, args);
            default -> throw new IllegalArgumentException("INVALID_ARGUMENT: unknown private quest action: " + action);
        };
    }

    private void ensurePrivateDefLoadedOrThrow(MinecraftServer server, ServerQuestFile file) {
        if (activeDef != null && corruptedDefError == null) {
            return;
        }
        LoadResult result = loadPrivateDef(server);
        if (result.state == LoadState.CORRUPTED) {
            corruptedDefError = result.errorMessage;
            throw new IllegalStateException(
                    "CONFLICT: existing private_quests.json at " + result.path
                            + " is corrupted or unreadable (" + result.errorMessage
                            + "). Original file has been preserved untouched; please inspect, repair, or manually remove it to recover.");
        }
        corruptedDefError = null;
        if (result.state == LoadState.LOADED && result.def != null) {
            activeDef = result.def;
            mountAndSync(server, file, activeDef, false);
        }
    }

    private JsonObject handleUpsert(
            MinecraftServer server,
            ServerQuestFile file,
            ServerPlayer player,
            TeamData data,
            String locale,
            JsonObject args
    ) {
        JsonElement questsEl = args.get("quests");
        if (questsEl == null || !questsEl.isJsonArray() || questsEl.getAsJsonArray().isEmpty()) {
            throw new IllegalArgumentException("INVALID_ARGUMENT: quests must be a non-empty array for action=upsert");
        }

        PrivateChapterDef baseDef;
        if (activeDef != null) {
            baseDef = activeDef.copy();
        } else {
            LoadResult loadRes = loadPrivateDef(server);
            if (loadRes.state == LoadState.CORRUPTED) {
                corruptedDefError = loadRes.errorMessage;
                throw new IllegalStateException(
                        "CONFLICT: existing private_quests.json at " + loadRes.path
                                + " is corrupted or unreadable (" + loadRes.errorMessage
                                + "). Original file has been preserved untouched; please inspect, repair, or manually remove it to recover.");
            }
            baseDef = loadRes.def != null
                    ? loadRes.def
                    : new PrivateChapterDef(
                            allocateUniqueId(file, Set.of()),
                            DEFAULT_CHAPTER_TITLE,
                            PRIVATE_CHAPTER_FILENAME,
                            new ArrayList<>());
        }
        String customChapterTitle = Json.str(args, "chapterTitle", null);
        if (customChapterTitle != null && !customChapterTitle.isBlank()) {
            baseDef.chapterTitle = customChapterTitle.trim();
        }

        Set<Long> reservedIds = new HashSet<>();
        reservedIds.add(baseDef.chapterId);
        for (PrivateQuestDef qd : baseDef.quests) {
            reservedIds.add(qd.id);
            for (PrivateTaskDef td : qd.tasks) {
                reservedIds.add(td.id);
            }
        }

        // First pass: create/match quest entries and build id/key -> quest maps.
        Map<String, PrivateQuestDef> byKey = new LinkedHashMap<>();
        Map<Long, PrivateQuestDef> byId = new LinkedHashMap<>();
        for (PrivateQuestDef existing : baseDef.quests) {
            byId.put(existing.id, existing);
            if (existing.key != null && !existing.key.isBlank()) {
                byKey.put(existing.key.trim(), existing);
            }
        }

        record ParsedSpec(
                PrivateQuestDef questDef,
                List<String> rawDeps,
                boolean explicitPos,
                double x,
                double y,
                String prevSignature,
                boolean isNew
        ) {}

        List<ParsedSpec> touched = new ArrayList<>();
        Set<Long> touchedQuestIds = new HashSet<>();
        Set<String> declaredBatchKeys = new HashSet<>();
        Map<String, Long> keyToQuestId = new HashMap<>();
        for (PrivateQuestDef existing : baseDef.quests) {
            if (existing.key != null && !existing.key.isBlank()) {
                keyToQuestId.put(existing.key.trim(), existing.id);
            }
        }

        JsonArray specs = questsEl.getAsJsonArray();
        for (int i = 0; i < specs.size(); i++) {
            JsonElement el = specs.get(i);
            if (!el.isJsonObject()) {
                throw new IllegalArgumentException("INVALID_ARGUMENT: quests[" + i + "] must be an object");
            }
            JsonObject spec = el.getAsJsonObject();
            String reqIdStr = Json.str(spec, "id", null);
            String reqKey = trimOrNull(Json.str(spec, "key", null));
            String reqTitle = trimOrNull(Json.str(spec, "title", null));
            if (reqTitle == null) {
                throw new IllegalArgumentException("INVALID_ARGUMENT: quests[" + i + "].title must be non-empty");
            }
            if (reqKey != null && !declaredBatchKeys.add(reqKey)) {
                throw new IllegalArgumentException("INVALID_ARGUMENT: duplicate quest key '" + reqKey + "' in upsert batch");
            }
            String reqSubtitle = Json.str(spec, "subtitle", "");
            if (reqSubtitle == null) reqSubtitle = "";
            List<String> reqDesc = readStringArray(spec, "description");
            String depMode = normalizeDepMode(Json.str(spec, "dependencyMode", "all"));
            List<String> rawDeps = readStringArray(spec, "dependencies");
            String iconItemId = trimOrNull(Json.str(spec, "iconItemId", null));

            boolean hasX = spec.has("x") && !spec.get("x").isJsonNull();
            boolean hasY = spec.has("y") && !spec.get("y").isJsonNull();
            boolean explicitPos = hasX && hasY;
            double reqX = explicitPos ? spec.get("x").getAsDouble() : 0.0;
            double reqY = explicitPos ? spec.get("y").getAsDouble() : 0.0;

            JsonElement tasksEl = spec.get("tasks");
            if (tasksEl == null || !tasksEl.isJsonArray() || tasksEl.getAsJsonArray().isEmpty()) {
                throw new IllegalArgumentException("INVALID_ARGUMENT: quests[" + i + "].tasks must be a non-empty array");
            }

            PrivateQuestDef existing = null;
            if (reqIdStr != null && !reqIdStr.isBlank()) {
                long parsedId = parseQuestIdStrict(reqIdStr);
                PrivateQuestDef existingById = byId.get(parsedId);
                if (existingById == null) {
                    if (file.getBase(parsedId) != null) {
                        throw new IllegalArgumentException(
                                "INVALID_ARGUMENT: cannot modify pack quest " + parsedId + "; only MineAgent private chapter quests may be updated");
                    }
                    throw new IllegalArgumentException(
                            "NOT_FOUND: private quest id " + parsedId + " not found (it may have been removed); omit id to create a new quest");
                }
                if (reqKey != null) {
                    PrivateQuestDef existingByKey = byKey.get(reqKey);
                    if (existingByKey != null && existingByKey.id != existingById.id) {
                        throw new IllegalArgumentException(
                                "INVALID_ARGUMENT: quest id and key refer to different private quests");
                    }
                }
                existing = existingById;
            } else if (reqKey != null) {
                existing = byKey.get(reqKey);
                // When an explicit key does not match, create a new quest instead of overwriting another quest with the same title.
            } else {
                String normTitle = normalizeKeyText(reqTitle);
                List<PrivateQuestDef> titleMatches = new ArrayList<>();
                for (PrivateQuestDef candidate : baseDef.quests) {
                    if (normalizeKeyText(candidate.title).equals(normTitle)) {
                        titleMatches.add(candidate);
                    }
                }
                if (titleMatches.size() > 1) {
                    throw new IllegalArgumentException(
                            "INVALID_ARGUMENT: multiple private quests share title '" + reqTitle + "'; specify key or id");
                }
                if (titleMatches.size() == 1) {
                    existing = titleMatches.get(0);
                }
            }
            if (existing != null && !touchedQuestIds.add(existing.id)) {
                throw new IllegalArgumentException(
                        "INVALID_ARGUMENT: duplicate quest target or key in upsert batch for quest " + existing.id);
            }

            boolean isNew = existing == null;
            String prevSig = isNew ? "" : existing.signature();
            String oldTitle = isNew ? "" : existing.title;
            List<String> oldDesc = isNew ? List.of() : new ArrayList<>(existing.description);
            boolean questCriteriaChanged = !isNew
                    && (!normalizeCriterionText(oldTitle).equals(normalizeCriterionText(reqTitle))
                        || !normalizeCriterionLines(oldDesc).equals(normalizeCriterionLines(reqDesc)));

            PrivateQuestDef qd;
            if (isNew) {
                long qid = allocateUniqueId(file, reservedIds);
                reservedIds.add(qid);
                String finalKey = reqKey != null ? reqKey : deriveStableKey(reqTitle, qid);
                if (byKey.containsKey(finalKey)) {
                    finalKey = finalKey + "_" + Long.toUnsignedString(qid, 16);
                }
                qd = new PrivateQuestDef(qid, finalKey, reqTitle, reqSubtitle, new ArrayList<>(reqDesc),
                        iconItemId != null ? iconItemId : DEFAULT_ICON_ITEM_ID, reqX, reqY,
                        depMode, new ArrayList<>(), new ArrayList<>());
                baseDef.quests.add(qd);
                byId.put(qd.id, qd);
                byKey.put(qd.key, qd);
                touchedQuestIds.add(qd.id);
            } else {
                qd = existing;
                qd.title = reqTitle;
                qd.subtitle = reqSubtitle;
                qd.description = new ArrayList<>(reqDesc);
                qd.dependencyMode = depMode;
                if (iconItemId != null) {
                    qd.iconItemId = iconItemId;
                }
                if (reqKey != null && !reqKey.isBlank()) {
                    byKey.remove(qd.key);
                    qd.key = reqKey;
                    byKey.put(qd.key, qd);
                }
                if (explicitPos) {
                    qd.x = reqX;
                    qd.y = reqY;
                }
            }
            keyToQuestId.put(qd.key, qd.id);

            // Parse tasks with strict one-to-one matching and semantic equivalence checks.
            List<PrivateTaskDef> oldTasks = new ArrayList<>(qd.tasks);
            Map<Long, PrivateTaskDef> oldTaskById = new HashMap<>();
            for (PrivateTaskDef ot : oldTasks) {
                oldTaskById.put(ot.id, ot);
            }

            record RawParsedTask(
                    int index,
                    long explicitId,
                    String type,
                    String title,
                    String itemId,
                    int count,
                    boolean consumeItems
            ) {}

            List<RawParsedTask> rawTasks = new ArrayList<>();
            boolean hasCheckmark = false;
            JsonArray taskArr = tasksEl.getAsJsonArray();
            for (int t = 0; t < taskArr.size(); t++) {
                JsonElement te = taskArr.get(t);
                if (!te.isJsonObject()) {
                    throw new IllegalArgumentException("INVALID_ARGUMENT: quests[" + i + "].tasks[" + t + "] must be an object");
                }
                JsonObject tObj = te.getAsJsonObject();
                String tType = Json.str(tObj, "type", "").trim().toLowerCase(Locale.ROOT);
                String tTitle = trimOrNull(Json.str(tObj, "title", null));
                String tIdStr = Json.str(tObj, "id", null);

                if (!"item".equals(tType) && !"checkmark".equals(tType)) {
                    throw new IllegalArgumentException("INVALID_ARGUMENT: unsupported task type '" + tType + "'; expected 'item' or 'checkmark'");
                }
                if ("checkmark".equals(tType)) {
                    hasCheckmark = true;
                }

                String itemId = null;
                int count = 1;
                boolean consumeItems = false;
                if ("item".equals(tType)) {
                    itemId = trimOrNull(Json.str(tObj, "itemId", null));
                    if (itemId == null) {
                        throw new IllegalArgumentException("INVALID_ARGUMENT: quests[" + i + "].tasks[" + t + "].itemId is required for item task");
                    }
                    Item item = resolveItemStrict(itemId);
                    if (item == Items.AIR) {
                        throw new IllegalArgumentException("INVALID_ARGUMENT: unknown or air itemId: " + itemId);
                    }
                    itemId = BuiltInRegistries.ITEM.getKey(item).toString();
                    count = Json.i(tObj, "count", 1);
                    if (count < 1) {
                        throw new IllegalArgumentException("INVALID_ARGUMENT: item task count must be >= 1");
                    }
                    consumeItems = Json.b(tObj, "consumeItems", false);
                }

                long explicitTid = (tIdStr != null && !tIdStr.isBlank()) ? parseQuestIdStrict(tIdStr) : 0L;
                rawTasks.add(new RawParsedTask(t, explicitTid, tType, tTitle != null ? tTitle : "", itemId, count, consumeItems));
            }
            if (hasCheckmark && qd.description.stream().noneMatch(line -> line != null && !line.isBlank())) {
                throw new IllegalArgumentException(
                        "INVALID_ARGUMENT: quests[" + i + "] contains a checkmark task and must include non-empty observable acceptance criteria in description");
            }

            // Phase 1: validate and claim all explicit task IDs (strict 1:1, reject duplicates/foreign/type/criteria changes).
            Set<Long> claimedOldTaskIds = new HashSet<>();
            long[] assignedTaskIds = new long[rawTasks.size()];
            for (int t = 0; t < rawTasks.size(); t++) {
                RawParsedTask rt = rawTasks.get(t);
                if (rt.explicitId == 0L) continue;
                if (!claimedOldTaskIds.add(rt.explicitId)) {
                    throw new IllegalArgumentException(
                            "INVALID_ARGUMENT: duplicate task id " + rt.explicitId + " in quest '" + reqTitle + "'");
                }
                PrivateTaskDef ot = oldTaskById.get(rt.explicitId);
                if (ot == null) {
                    throw new IllegalArgumentException(
                            "INVALID_ARGUMENT: task id " + rt.explicitId + " does not belong to quest '" + reqTitle
                                    + "' (cannot reuse foreign or unknown task id)");
                }
                if (!ot.type.equals(rt.type)) {
                    throw new IllegalArgumentException(
                            "INVALID_ARGUMENT: cannot change task type while reusing task id " + rt.explicitId);
                }
                boolean taskCriteriaChanged = isTaskCriteriaChanged(ot, rt.itemId, rt.count, rt.consumeItems, rt.title, questCriteriaChanged);
                if (taskCriteriaChanged) {
                    throw new IllegalArgumentException(
                            "INVALID_ARGUMENT: cannot reuse task id " + rt.explicitId
                                    + " when task criteria changed; omit task id to allocate a fresh task or create a new quest");
                }
                assignedTaskIds[t] = ot.id;
            }

            // Phase 2: match tasks without explicit IDs strictly 1:1 only when semantics are unchanged.
            for (int t = 0; t < rawTasks.size(); t++) {
                if (assignedTaskIds[t] != 0L) continue;
                RawParsedTask rt = rawTasks.get(t);
                PrivateTaskDef matched = null;
                if (t < oldTasks.size()) {
                    PrivateTaskDef posCandidate = oldTasks.get(t);
                    if (!claimedOldTaskIds.contains(posCandidate.id)
                            && posCandidate.type.equals(rt.type)
                            && !isTaskCriteriaChanged(posCandidate, rt.itemId, rt.count, rt.consumeItems, rt.title, questCriteriaChanged)) {
                        matched = posCandidate;
                    }
                }
                if (matched == null) {
                    for (PrivateTaskDef ot : oldTasks) {
                        if (!claimedOldTaskIds.contains(ot.id)
                                && ot.type.equals(rt.type)
                                && !isTaskCriteriaChanged(ot, rt.itemId, rt.count, rt.consumeItems, rt.title, questCriteriaChanged)) {
                            matched = ot;
                            break;
                        }
                    }
                }
                if (matched != null) {
                    claimedOldTaskIds.add(matched.id);
                    assignedTaskIds[t] = matched.id;
                } else {
                    long freshId = allocateUniqueId(file, reservedIds);
                    reservedIds.add(freshId);
                    assignedTaskIds[t] = freshId;
                }
            }

            List<PrivateTaskDef> newTasks = new ArrayList<>();
            for (int t = 0; t < rawTasks.size(); t++) {
                RawParsedTask rt = rawTasks.get(t);
                newTasks.add(new PrivateTaskDef(assignedTaskIds[t], rt.type, rt.title, rt.itemId, rt.count, rt.consumeItems));
            }
            qd.tasks = newTasks;
            touched.add(new ParsedSpec(qd, rawDeps, explicitPos, reqX, reqY, prevSig, isNew));
        }

        // Second pass: resolve dependencies against private quests + pack quests (never modifying pack quests).
        Set<Long> privateQuestIds = new HashSet<>(byId.keySet());
        for (ParsedSpec ps : touched) {
            List<Long> resolvedDeps = new ArrayList<>();
            Set<Long> dedup = new LinkedHashSet<>();
            for (String rawDep : ps.rawDeps) {
                if (rawDep == null || rawDep.isBlank()) continue;
                String trimmed = rawDep.trim();
                Long targetId = keyToQuestId.get(trimmed);
                if (targetId == null) {
                    targetId = parseQuestIdStrict(trimmed);
                }
                if (targetId == ps.questDef.id) {
                    throw new IllegalArgumentException("INVALID_ARGUMENT: quest '" + ps.questDef.title + "' cannot depend on itself");
                }
                boolean isPrivateTarget = privateQuestIds.contains(targetId);
                boolean isPackTarget = false;
                if (!isPrivateTarget) {
                    QuestObjectBase existingObj = file.getBase(targetId);
                    if (existingObj instanceof QuestObject && !(activeChapterId != 0L && existingObj.getQuestChapter() != null && existingObj.getQuestChapter().getId() == activeChapterId)) {
                        isPackTarget = true;
                    }
                }
                if (!isPrivateTarget && !isPackTarget) {
                    throw new IllegalArgumentException("INVALID_ARGUMENT: dependency quest id not found: " + rawDep);
                }
                if (dedup.add(targetId)) {
                    resolvedDeps.add(targetId);
                }
            }
            ps.questDef.dependencies = resolvedDeps;
        }

        // Validate no dependency cycles inside the private chapter.
        assertNoCycles(baseDef.quests);

        // Auto-layout any quest without explicit coordinates.
        Map<Long, Boolean> explicitFlags = new HashMap<>();
        for (ParsedSpec ps : touched) {
            explicitFlags.put(ps.questDef.id, ps.explicitPos);
        }
        autoLayout(baseDef.quests, explicitFlags);

        // Persist definition atomically to <saveDir>/mineagent/private_quests.json (NEVER global config).
        writePrivateDefAtomic(server, baseDef);
        activeDef = baseDef;
        corruptedDefError = null;

        // Remount cleanly without marking global quest file or lang tables dirty.
        mountAndSync(server, file, baseDef, false);

        // Reconcile parent quest/chapter completion states when task IDs changed so stale completions never stick.
        reconcilePrivateCompletionStates(file, baseDef);
        broadcastQuestSync(server, file);

        // Trigger inventory detection for online players so already-held items complete immediately.
        for (ServerPlayer online : server.getPlayerList().getPlayers()) {
            try {
                FTBQuestsInventoryListener.detect(online, ItemStack.EMPTY, 0L);
            } catch (RuntimeException ignored) {
                // Non-fatal; FTB tick/inventory events will also check.
            }
        }

        JsonArray statuses = new JsonArray();
        for (ParsedSpec ps : touched) {
            JsonObject st = Json.obj();
            st.addProperty("id", Long.toString(ps.questDef.id));
            st.addProperty("key", ps.questDef.key);
            st.addProperty("title", ps.questDef.title);
            String state = ps.isNew ? "created" : (ps.prevSignature.equals(ps.questDef.signature()) ? "unchanged" : "updated");
            st.addProperty("status", state);
            statuses.add(st);
        }

        return buildPrivateSnapshot(file, data, locale, "upsert", statuses, null);
    }

    private JsonObject handleRemove(
            MinecraftServer server,
            ServerQuestFile file,
            ServerPlayer player,
            TeamData data,
            String locale,
            JsonObject args
    ) {
        if (activeDef == null || activeDef.quests.isEmpty()) {
            throw new IllegalArgumentException("NOT_FOUND: no MineAgent private quests exist in this save");
        }

        String questIdRaw = trimOrNull(Json.str(args, "questId", null));
        String questKey = trimOrNull(Json.str(args, "questKey", null));
        if (questIdRaw == null && questKey == null) {
            throw new IllegalArgumentException("INVALID_ARGUMENT: questId or questKey is required for action=remove");
        }

        long targetId = questIdRaw != null ? parseQuestIdStrict(questIdRaw) : 0L;
        int byIdIdx = -1;
        int byKeyIdx = -1;
        for (int i = 0; i < activeDef.quests.size(); i++) {
            PrivateQuestDef qd = activeDef.quests.get(i);
            if (targetId != 0L && qd.id == targetId) {
                byIdIdx = i;
            }
            if (questKey != null && questKey.equals(qd.key)) {
                byKeyIdx = i;
            }
        }

        int matchIdx;
        if (questIdRaw != null && questKey != null) {
            if (byIdIdx >= 0 && byKeyIdx >= 0) {
                if (byIdIdx != byKeyIdx) {
                    throw new IllegalArgumentException(
                            "INVALID_ARGUMENT: questId and questKey refer to different private quests; refusing to remove");
                }
                matchIdx = byIdIdx;
            } else if (byIdIdx >= 0 || byKeyIdx >= 0) {
                throw new IllegalArgumentException(
                        "INVALID_ARGUMENT: questId and questKey do not match the same private quest; refusing to remove");
            } else {
                if (targetId != 0L && file.getBase(targetId) != null) {
                    throw new IllegalArgumentException(
                            "INVALID_ARGUMENT: cannot remove pack quest " + targetId + "; only MineAgent private chapter quests may be removed");
                }
                throw new IllegalArgumentException("NOT_FOUND: private quest not found");
            }
        } else {
            matchIdx = questIdRaw != null ? byIdIdx : byKeyIdx;
            if (matchIdx < 0) {
                if (targetId != 0L && file.getBase(targetId) != null) {
                    throw new IllegalArgumentException(
                            "INVALID_ARGUMENT: cannot remove pack quest " + targetId + "; only MineAgent private chapter quests may be removed");
                }
                throw new IllegalArgumentException("NOT_FOUND: private quest not found");
            }
        }

        // Modify a copy first and switch activeDef only AFTER atomic disk write succeeds.
        PrivateChapterDef working = activeDef.copy();
        PrivateQuestDef removed = working.quests.remove(matchIdx);
        for (PrivateQuestDef qd : working.quests) {
            qd.dependencies.remove(Long.valueOf(removed.id));
        }
        writePrivateDefAtomic(server, working);
        activeDef = working;
        mountAndSync(server, file, activeDef, true);

        JsonObject extra = Json.obj();
        extra.addProperty("removedQuestId", Long.toString(removed.id));
        extra.addProperty("removedQuestKey", removed.key);
        extra.addProperty("removedTitle", removed.title);
        return buildPrivateSnapshot(file, data, locale, "remove", null, extra);
    }

    private JsonObject handleCompleteCheckmark(
            MinecraftServer server,
            ServerQuestFile file,
            ServerPlayer player,
            TeamData data,
            String locale,
            JsonObject args
    ) {
        if (!Json.b(args, "confirmed", false)) {
            throw new IllegalStateException("CONFLICT: confirmed=true is required to complete a checkmark task");
        }
        if (activeDef == null || activeChapterId == 0L) {
            throw new IllegalArgumentException("NOT_FOUND: no MineAgent private chapter exists in this save");
        }

        String questIdRaw = trimOrNull(Json.str(args, "questId", null));
        if (questIdRaw == null) {
            throw new IllegalArgumentException("INVALID_ARGUMENT: questId is required for action=complete_checkmark");
        }
        long questId = parseQuestIdStrict(questIdRaw);

        PrivateQuestDef privateDef = null;
        for (PrivateQuestDef qd : activeDef.quests) {
            if (qd.id == questId) {
                privateDef = qd;
                break;
            }
        }
        if (privateDef == null) {
            throw new IllegalStateException("CONFLICT: private quest definition not found for " + questId);
        }

        Quest quest = file.getQuest(questId);
        if (quest == null || quest.getQuestChapter() == null || quest.getQuestChapter().getId() != activeChapterId) {
            throw new IllegalArgumentException(
                    "INVALID_ARGUMENT: quest " + questId + " is not in the current save's MineAgent private chapter");
        }

        if (blockedByMissingRefsQuestIds.contains(questId)) {
            throw new IllegalStateException(
                    "CONFLICT: private quest " + questId
                            + " has missing dependencies or missing item definitions; fix before completing");
        }

        String expectedHash = trimOrNull(Json.str(args, "expectedDefinitionHash", null));
        String actualHash = privateDef.definitionHash();
        if (expectedHash != null && !expectedHash.equals(actualHash)) {
            throw new IllegalStateException(
                    "CONFLICT: private quest definition changed since confirmation (expected "
                            + expectedHash + ", actual " + actualHash + "); re-verify criteria and re-confirm");
        }

        String taskIdRaw = trimOrNull(Json.str(args, "taskId", null));
        CheckmarkTask targetTask = null;
        if (taskIdRaw != null) {
            long taskId = parseQuestIdStrict(taskIdRaw);
            Task t = file.getTask(taskId);
            if (t == null || t.getQuest() == null || t.getQuest().getId() != questId) {
                throw new IllegalArgumentException("INVALID_ARGUMENT: task " + taskId + " does not belong to quest " + questId);
            }
            if (!(t instanceof CheckmarkTask cm)) {
                throw new IllegalArgumentException(
                        "INVALID_ARGUMENT: only CheckmarkTask may be completed via agent assistance; task " + taskId
                                + " is " + t.getClass().getSimpleName());
            }
            targetTask = cm;
        } else {
            List<CheckmarkTask> cms = new ArrayList<>();
            for (Task t : quest.getTasks()) {
                if (t instanceof CheckmarkTask cm) cms.add(cm);
            }
            if (cms.isEmpty()) {
                throw new IllegalArgumentException("INVALID_ARGUMENT: quest " + questId + " has no CheckmarkTask to complete");
            }
            if (cms.size() > 1) {
                throw new IllegalArgumentException("INVALID_ARGUMENT: quest " + questId + " has multiple CheckmarkTasks; pass taskId");
            }
            targetTask = cms.get(0);
        }

        if (data.isLocked()) {
            throw new IllegalStateException("CONFLICT: team quest data is locked; cannot update task progress");
        }

        boolean alreadyDone = data.isCompleted(targetTask);
        boolean applied = false;
        if (!alreadyDone) {
            if (!data.canStartTasks(quest)) {
                throw new IllegalStateException("CONFLICT: quest dependencies are not yet complete; cannot complete checkmark task");
            }
            CheckmarkTask finalTask = targetTask;
            file.withPlayerContext(player, () -> finalTask.submitTask(data, player));
            data.saveIfChanged();
            applied = data.isCompleted(targetTask);
        }

        // Read back state from FTB Quests TeamData as the single source of truth.
        boolean taskCompletedAfter = data.isCompleted(targetTask);
        boolean questCompletedAfter = data.isCompleted(quest);
        long progressAfter = data.getProgress(targetTask);
        Optional<Date> completedTime = data.getCompletedTime(quest.getId());

        JsonObject completion = Json.obj();
        completion.addProperty("applied", applied);
        completion.addProperty("alreadyCompleted", alreadyDone);
        completion.addProperty("questId", Long.toString(quest.getId()));
        completion.addProperty("taskId", Long.toString(targetTask.getId()));
        completion.addProperty("taskCompleted", taskCompletedAfter);
        completion.addProperty("questCompleted", questCompletedAfter);
        completion.addProperty("progress", progressAfter);
        completion.addProperty("completedAt", completedTime.map(d -> Instant.ofEpochMilli(d.getTime()).toString()).orElse(null));

        JsonObject out = buildPrivateSnapshot(file, data, locale, "complete_checkmark", null, completion);
        return out;
    }

    private JsonObject buildPrivateSnapshot(
            ServerQuestFile file,
            TeamData data,
            String locale,
            String action,
            JsonArray upsertStatuses,
            JsonObject extra
    ) {
        JsonObject out = Json.obj();
        out.addProperty("action", action);
        out.addProperty("teamId", data.getTeamId().toString());
        out.addProperty("teamName", data.getName());
        if (activeChapterId != 0L && activeDef != null) {
            out.addProperty("chapterId", Long.toString(activeChapterId));
            out.addProperty("chapterTitle", activeDef.chapterTitle);
        } else {
            out.add("chapterId", null);
            out.add("chapterTitle", null);
        }

        Map<String, String> lang = loadLangTitles(locale);
        JsonArray questsArr = new JsonArray();
        if (activeChapterId != 0L) {
            Chapter ch = file.getChapter(activeChapterId);
            if (ch != null) {
                Map<Long, PrivateQuestDef> defById = new HashMap<>();
                if (activeDef != null) {
                    for (PrivateQuestDef qd : activeDef.quests) defById.put(qd.id, qd);
                }
                for (Quest q : ch.getQuests()) {
                    if (syntheticBlockerQuestId != 0L && q.getId() == syntheticBlockerQuestId) continue;
                    questsArr.add(buildQuestJson(q, ch,
                            activeDef != null ? activeDef.chapterTitle : title(ch, file, locale, lang),
                            true, defById.get(q.getId()), data, file, locale, lang));
                }
            }
        }
        out.add("quests", questsArr);
        if (upsertStatuses != null) {
            out.add("results", upsertStatuses);
        }
        if (extra != null) {
            for (Map.Entry<String, JsonElement> e : extra.entrySet()) {
                out.add(e.getKey(), e.getValue());
            }
        }
        return out;
    }

    private JsonObject buildQuestJson(
            Quest quest,
            Chapter chapter,
            String chapterTitle,
            boolean isPrivate,
            PrivateQuestDef privateDef,
            TeamData data,
            ServerQuestFile file,
            String locale,
            Map<String, String> lang
    ) {
        JsonObject node = Json.obj();
        long qid = quest.getId();
        boolean completed = data.getCompletedTime(qid).isPresent();
        boolean started = !completed && data.getStartedTime(qid).isPresent();
        boolean blockedByMissing = isPrivate && blockedByMissingRefsQuestIds.contains(qid);
        boolean unlocked = completed || (!blockedByMissing && data.areDependenciesComplete(quest));

        node.addProperty("id", Long.toString(qid));
        node.addProperty("title", isPrivate && privateDef != null ? privateDef.title : title(quest, file, locale, lang));
        node.addProperty("subtitle", isPrivate && privateDef != null
                ? (privateDef.subtitle == null ? "" : privateDef.subtitle)
                : safeSubtitle(quest, file, locale));
        JsonArray descArr = new JsonArray();
        List<String> descLines = isPrivate && privateDef != null ? privateDef.description : safeDescription(quest, file, locale);
        for (String line : descLines) {
            descArr.add(line);
        }
        node.add("description", descArr);
        node.addProperty("chapter", chapterTitle);
        node.addProperty("chapterId", Long.toString(chapter.getId()));
        node.addProperty("isPrivate", isPrivate);
        if (isPrivate && privateDef != null) {
            node.addProperty("key", privateDef.key);
            node.addProperty("definitionHash", privateDef.definitionHash());
        }
        node.addProperty("completed", completed);
        node.addProperty("started", started);
        node.addProperty("unlocked", unlocked);
        node.addProperty("dependencyMode", readDependencyMode(quest));

        JsonArray deps = new JsonArray();
        if (isPrivate && privateDef != null) {
            for (Long depId : privateDef.dependencies) {
                if (depId != null) deps.add(Long.toString(depId));
            }
        } else {
            quest.streamDependencies().forEach(dep -> {
                if (dep != null && (syntheticBlockerQuestId == 0L || dep.getId() != syntheticBlockerQuestId)) {
                    deps.add(Long.toString(dep.getId()));
                }
            });
        }
        node.add("dependencies", deps);

        Map<Long, PrivateTaskDef> privateTaskById = new HashMap<>();
        if (isPrivate && privateDef != null) {
            for (PrivateTaskDef td : privateDef.tasks) {
                privateTaskById.put(td.id, td);
            }
            List<Long> missingDeps = missingDepsByQuest.get(qid);
            List<String> missingItems = missingItemsByQuest.get(qid);
            JsonArray warningsArr = new JsonArray();
            if (missingDeps != null && !missingDeps.isEmpty()) {
                JsonArray mdArr = new JsonArray();
                List<String> mdStrings = new ArrayList<>();
                for (Long md : missingDeps) {
                    String ms = Long.toString(md);
                    mdArr.add(ms);
                    mdStrings.add(ms);
                }
                node.add("missingDependencies", mdArr);
                warningsArr.add("缺少前置任务，已保留原始定义" + (blockedByMissing ? "并锁定等待修复" : "") + ": " + String.join(", ", mdStrings));
            }
            if (missingItems != null && !missingItems.isEmpty()) {
                warningsArr.add("缺少物品定义，已阻止自动完成（未替换为石头）: " + String.join(", ", missingItems));
            }
            if (!warningsArr.isEmpty()) {
                node.add("warnings", warningsArr);
            }
            if (blockedByMissing) {
                node.addProperty("blockedByMissingRefs", true);
            }
        }

        JsonArray tasksArr = new JsonArray();
        for (Task task : quest.getTasks()) {
            JsonObject to = Json.obj();
            long prog = data.getProgress(task);
            long maxProg = Math.max(1L, task.getMaxProgress());
            to.addProperty("id", Long.toString(task.getId()));
            to.addProperty("rawType", task.getClass().getSimpleName());
            if (isPrivate && missingItemTaskIds.contains(task.getId())) {
                PrivateTaskDef orig = privateTaskById.get(task.getId());
                to.addProperty("type", "item");
                if (orig != null) {
                    if (orig.itemId != null) to.addProperty("itemId", orig.itemId);
                    to.addProperty("count", Math.max(1, orig.count));
                    to.addProperty("consumeItems", orig.consumeItems);
                    if (orig.title != null && !orig.title.isBlank()) to.addProperty("title", orig.title);
                    maxProg = Math.max(1L, orig.count);
                }
                to.addProperty("missingItem", true);
            } else if (task instanceof ItemTask itemTask) {
                to.addProperty("type", "item");
                ItemStack st = itemTask.getItemStack();
                if (st != null && !st.isEmpty()) {
                    to.addProperty("itemId", BuiltInRegistries.ITEM.getKey(st.getItem()).toString());
                }
                to.addProperty("count", maxProg);
                to.addProperty("consumeItems", itemTask.consumesResources());
                String tTitle = title(task, file, locale, lang);
                if (!"(untitled)".equals(tTitle)) {
                    to.addProperty("title", tTitle);
                }
            } else if (task instanceof CheckmarkTask) {
                to.addProperty("type", "checkmark");
                String tTitle = title(task, file, locale, lang);
                if (!"(untitled)".equals(tTitle)) {
                    to.addProperty("title", tTitle);
                }
            } else {
                to.addProperty("type", "other");
                String tTitle = title(task, file, locale, lang);
                if (!"(untitled)".equals(tTitle)) {
                    to.addProperty("title", tTitle);
                }
            }
            to.addProperty("progress", prog);
            to.addProperty("maxProgress", maxProg);
            to.addProperty("completed", data.isCompleted(task));
            tasksArr.add(to);
        }
        node.add("tasks", tasksArr);
        return node;
    }

    // -------------------------------------------------------------------------
    // Dynamic mount/unmount with zero global config pollution
    // -------------------------------------------------------------------------

    private void clearMissingRefState() {
        missingDepsByQuest.clear();
        missingItemsByQuest.clear();
        missingItemTaskIds.clear();
        blockedByMissingRefsQuestIds.clear();
    }

    private void reconcilePrivateCompletionStates(ServerQuestFile file, PrivateChapterDef def) {
        if (def == null) return;
        Chapter ch = activeChapterId != 0L ? file.getChapter(activeChapterId) : null;
        for (TeamData td : file.getAllTeamData()) {
            boolean changed = false;
            for (PrivateQuestDef qd : def.quests) {
                Quest q = file.getQuest(qd.id);
                if (q == null) continue;
                boolean allDone = !q.getTasks().isEmpty() && q.allTasksCompleted(td);
                if (!allDone && td.isCompleted(q)) {
                    td.setCompleted(q.getId(), null);
                    changed = true;
                }
            }
            if (changed) {
                if (ch != null && td.isCompleted(ch)) {
                    td.setCompleted(ch.getId(), null);
                }
                try {
                    td.saveIfChanged();
                } catch (RuntimeException e) {
                    MineAgentBridge.LOG.warn("[mineagent] failed to save TeamData {} after reconciling private completion: {}",
                            td.getTeamId(), e.toString());
                }
            }
        }
    }

    private synchronized void mountAndSync(MinecraftServer server, ServerQuestFile file, PrivateChapterDef def, boolean syncPlayers) {
        unmountSilently(file);
        if (def == null || def.quests.isEmpty()) {
            activeChapterId = 0L;
            if (syncPlayers) {
                broadcastQuestSync(server, file);
            }
            return;
        }
        withoutMarkingFileDirty(file, () -> {
            Set<Long> usedIds = new HashSet<>();
            usedIds.add(def.chapterId);
            for (PrivateQuestDef qd : def.quests) {
                usedIds.add(qd.id);
                for (PrivateTaskDef td : qd.tasks) usedIds.add(td.id);
            }

            Chapter chapter = new Chapter(def.chapterId, file, file.getDefaultChapterGroup(), def.chapterFilename);
            chapter.setRawIcon(new ItemStack(Items.COMPASS));
            chapter.setDefaultQuestShape("rsquare");
            chapter.onCreated();
            injectStringTranslation(file, chapter, TranslationKey.TITLE, def.chapterTitle);

            Map<Long, Quest> questById = new LinkedHashMap<>();
            for (PrivateQuestDef qd : def.quests) {
                Quest quest = new Quest(qd.id, chapter);
                quest.setX(qd.x);
                quest.setY(qd.y);
                Item iconItem = resolveItemOrDefault(qd.iconItemId, Items.COMPASS);
                quest.setRawIcon(new ItemStack(iconItem));
                writeDependencyMode(quest, qd.dependencyMode);
                quest.onCreated();
                injectStringTranslation(file, quest, TranslationKey.TITLE, qd.title);
                if (qd.subtitle != null && !qd.subtitle.isBlank()) {
                    injectStringTranslation(file, quest, TranslationKey.QUEST_SUBTITLE, qd.subtitle);
                }

                List<String> missingItemsForQuest = new ArrayList<>();
                for (PrivateTaskDef td : qd.tasks) {
                    Task task;
                    if ("item".equals(td.type)) {
                        Optional<Item> resolvedItem = resolveItemOptional(td.itemId);
                        if (resolvedItem.isPresent()) {
                            ItemTask it = new ItemTask(td.id, quest);
                            it.setStackAndCount(new ItemStack(resolvedItem.get(), 1), Math.max(1, td.count));
                            it.setConsumeItems(td.consumeItems ? Tristate.TRUE : Tristate.FALSE);
                            task = it;
                            task.onCreated();
                            if (td.title != null && !td.title.isBlank()) {
                                injectStringTranslation(file, task, TranslationKey.TITLE, td.title);
                            }
                        } else {
                            // Never silently fall back to STONE; mount an uncompletable CustomTask and retain original def.
                            CustomTask ct = new CustomTask(td.id, quest);
                            ct.setEnableButton(false);
                            ct.setMaxProgress(Math.max(1, td.count));
                            ct.setCheck(null);
                            task = ct;
                            task.onCreated();
                            String label = (td.itemId != null && !td.itemId.isBlank() ? td.itemId : "(empty)") + " ×" + Math.max(1, td.count);
                            missingItemsForQuest.add(label);
                            missingItemTaskIds.add(td.id);
                            blockedByMissingRefsQuestIds.add(qd.id);
                            injectStringTranslation(file, task, TranslationKey.TITLE, "[物品缺失] " + label);
                        }
                    } else {
                        task = new CheckmarkTask(td.id, quest);
                        task.onCreated();
                        if (td.title != null && !td.title.isBlank()) {
                            injectStringTranslation(file, task, TranslationKey.TITLE, td.title);
                        }
                    }
                }
                if (!missingItemsForQuest.isEmpty()) {
                    missingItemsByQuest.put(qd.id, missingItemsForQuest);
                }
                questById.put(qd.id, quest);
            }

            // Wire dependencies after all private quests exist in the ID map.
            Quest blockerQuest = null;
            for (PrivateQuestDef qd : def.quests) {
                Quest q = questById.get(qd.id);
                if (q == null) continue;
                List<QuestObject> resolvedDeps = new ArrayList<>();
                List<Long> missingDeps = new ArrayList<>();
                for (Long depId : qd.dependencies) {
                    QuestObjectBase depBase = file.getBase(depId);
                    if (depBase instanceof QuestObject depObj && (syntheticBlockerQuestId == 0L || depObj.getId() != syntheticBlockerQuestId)) {
                        resolvedDeps.add(depObj);
                    } else {
                        missingDeps.add(depId);
                    }
                }
                if (!missingDeps.isEmpty()) {
                    missingDepsByQuest.put(qd.id, missingDeps);
                }
                boolean blockedByDeps = ("all".equalsIgnoreCase(qd.dependencyMode) && !missingDeps.isEmpty())
                        || ("any".equalsIgnoreCase(qd.dependencyMode) && resolvedDeps.isEmpty() && !missingDeps.isEmpty());
                for (QuestObject depObj : resolvedDeps) {
                    q.addDependency(depObj);
                }
                if (blockedByDeps) {
                    blockedByMissingRefsQuestIds.add(qd.id);
                    if (blockerQuest == null) {
                        long blockerId = allocateUniqueId(file, usedIds);
                        usedIds.add(blockerId);
                        long blockerTaskId = allocateUniqueId(file, usedIds);
                        usedIds.add(blockerTaskId);
                        blockerQuest = new Quest(blockerId, chapter);
                        blockerQuest.setX(-999.0);
                        blockerQuest.setY(-999.0);
                        setQuestInvisibleUntilCompleted(blockerQuest, true);
                        blockerQuest.onCreated();
                        CustomTask bt = new CustomTask(blockerTaskId, blockerQuest);
                        bt.setEnableButton(false);
                        bt.setMaxProgress(1L);
                        bt.setCheck(null);
                        bt.onCreated();
                        syntheticBlockerQuestId = blockerId;
                    }
                    q.addDependency(blockerQuest);
                }

                // Inject description with warning lines prepended ONLY in memory (never mutating qd.description).
                List<String> displayDesc = new ArrayList<>();
                if (!missingDeps.isEmpty()) {
                    List<String> mdStrs = new ArrayList<>();
                    for (Long md : missingDeps) mdStrs.add(Long.toString(md));
                    displayDesc.add("[警告] 缺少前置任务，已" + (blockedByDeps ? "锁定" : "保留记录") + "等待修复: " + String.join(", ", mdStrs));
                }
                List<String> mi = missingItemsByQuest.get(qd.id);
                if (mi != null && !mi.isEmpty()) {
                    displayDesc.add("[警告] 缺少物品定义，已阻止自动完成: " + String.join(", ", mi));
                }
                if (qd.description != null && !qd.description.isEmpty()) {
                    displayDesc.addAll(qd.description);
                }
                if (!displayDesc.isEmpty()) {
                    injectListTranslation(file, q, TranslationKey.QUEST_DESC, displayDesc);
                }
            }

            activeChapterId = chapter.getId();
        });

        file.clearCachedData();
        if (syncPlayers) {
            broadcastQuestSync(server, file);
        }
    }

    /**
     * Removes the in-memory private chapter and its injected translations WITHOUT calling
     * {@code Task.deleteSelf()} (which would wipe per-save {@code TeamData} progress!) and
     * WITHOUT marking {@code ServerQuestFile.shouldSave} or {@code TranslationTable.saveNeeded}.
     */
    private synchronized void unmountSilently(ServerQuestFile file) {
        withoutMarkingFileDirty(file, () -> {
            removeInjectedTranslations(file);
            clearMissingRefState();
            syntheticBlockerQuestId = 0L;
            if (activeChapterId == 0L) return;
            Chapter ch = file.getChapter(activeChapterId);
            if (ch == null) {
                activeChapterId = 0L;
                return;
            }

            Object mapObj = getQuestObjectMap(file);
            List<Quest> quests = new ArrayList<>(ch.getQuests());
            for (Quest q : quests) {
                q.clearDependencies();
                for (Task t : new ArrayList<>(q.getTasks())) {
                    removeFromQuestObjectMap(mapObj, t.getId());
                }
                removeFromQuestObjectMap(mapObj, q.getId());
            }
            ch.getGroup().removeChapter(ch);
            removeFromQuestObjectMap(mapObj, ch.getId());
            activeChapterId = 0L;
        });
    }

    private void broadcastQuestSync(MinecraftServer server, ServerQuestFile file) {
        try {
            NetworkHelper.sendToAll(server, new SyncQuestsMessage(file));
            TranslationManager tm = file.getTranslationManager();
            for (ServerPlayer p : server.getPlayerList().getPlayers()) {
                tm.sendTranslationsToPlayer(p);
            }
        } catch (RuntimeException e) {
            MineAgentBridge.LOG.warn("[mineagent] failed to broadcast quest sync: {}", e.toString());
        }
    }

    // -------------------------------------------------------------------------
    // Zero-dirty translation helpers
    // -------------------------------------------------------------------------

    private void injectStringTranslation(ServerQuestFile file, QuestObjectBase obj, TranslationKey key, String value) {
        if (value == null) return;
        String entryKey = makeTranslationKey(obj, key);
        TranslationManager tm = file.getTranslationManager();
        Map<String, TranslationTable> tables = getTranslationMap(tm);
        if (tables == null) return;
        for (String loc : targetLocales(file)) {
            TranslationTable table = tables.computeIfAbsent(loc, k -> new TranslationTable());
            withoutMarkingTranslationDirty(table, () -> table.put(entryKey, value));
            injectedTranslations.computeIfAbsent(loc, k -> new HashSet<>()).add(entryKey);
        }
        obj.clearCachedData();
    }

    private void injectListTranslation(ServerQuestFile file, QuestObjectBase obj, TranslationKey key, List<String> value) {
        if (value == null) return;
        String entryKey = makeTranslationKey(obj, key);
        TranslationManager tm = file.getTranslationManager();
        Map<String, TranslationTable> tables = getTranslationMap(tm);
        if (tables == null) return;
        List<String> copy = new ArrayList<>(value);
        for (String loc : targetLocales(file)) {
            TranslationTable table = tables.computeIfAbsent(loc, k -> new TranslationTable());
            withoutMarkingTranslationDirty(table, () -> table.put(entryKey, copy));
            injectedTranslations.computeIfAbsent(loc, k -> new HashSet<>()).add(entryKey);
        }
        obj.clearCachedData();
    }

    private void removeInjectedTranslations(ServerQuestFile file) {
        if (injectedTranslations.isEmpty()) return;
        TranslationManager tm = file.getTranslationManager();
        Map<String, TranslationTable> tables = getTranslationMap(tm);
        if (tables != null) {
            for (Map.Entry<String, Set<String>> e : injectedTranslations.entrySet()) {
                TranslationTable table = tables.get(e.getKey());
                if (table == null) continue;
                Set<String> keys = e.getValue();
                withoutMarkingTranslationDirty(table, () -> {
                    for (String k : keys) table.remove(k);
                });
            }
        }
        injectedTranslations.clear();
    }

    private static Set<String> targetLocales(ServerQuestFile file) {
        Set<String> locales = new LinkedHashSet<>();
        locales.add("zh_cn");
        locales.add("en_us");
        String fallback = file.getLocale();
        if (fallback != null && !fallback.isBlank()) {
            locales.add(fallback.trim().toLowerCase(Locale.ROOT));
        }
        return locales;
    }

    private static String makeTranslationKey(QuestObjectBase obj, TranslationKey key) {
        return String.format(Locale.ROOT, "%s.%s.%s",
                obj.getObjectType().getId(),
                QuestObjectBase.getCodeString(obj),
                key.getName());
    }

    // -------------------------------------------------------------------------
    // Reflection utilities
    // -------------------------------------------------------------------------

    private static Field findField(Class<?> cls, String name) {
        try {
            Field f = cls.getDeclaredField(name);
            f.setAccessible(true);
            return f;
        } catch (ReflectiveOperationException e) {
            MineAgentBridge.LOG.warn("[mineagent] failed to reflect {}.{}", cls.getSimpleName(), name, e);
            return null;
        }
    }

    private static boolean isShouldSave(ServerQuestFile file) {
        if (SERVER_SHOULD_SAVE_FIELD == null) return false;
        try {
            return SERVER_SHOULD_SAVE_FIELD.getBoolean(file);
        } catch (IllegalAccessException ignored) {
            return false;
        }
    }

    private boolean anyInjectedTranslationTableDirty(ServerQuestFile file) {
        if (injectedTranslations.isEmpty() || TRANSLATION_SAVE_NEEDED_FIELD == null) {
            return false;
        }
        Map<String, TranslationTable> tables = getTranslationMap(file.getTranslationManager());
        if (tables == null) return false;
        for (String loc : injectedTranslations.keySet()) {
            TranslationTable table = tables.get(loc);
            if (table == null) continue;
            try {
                if (TRANSLATION_SAVE_NEEDED_FIELD.getBoolean(table)) {
                    return true;
                }
            } catch (IllegalAccessException ignored) {
                // ignore
            }
        }
        return false;
    }

    private static void withoutMarkingFileDirty(ServerQuestFile file, Runnable action) {
        if (SERVER_SHOULD_SAVE_FIELD == null) {
            action.run();
            return;
        }
        boolean prev = false;
        try {
            prev = SERVER_SHOULD_SAVE_FIELD.getBoolean(file);
        } catch (IllegalAccessException ignored) {
            action.run();
            return;
        }
        try {
            action.run();
        } finally {
            try {
                SERVER_SHOULD_SAVE_FIELD.setBoolean(file, prev);
            } catch (IllegalAccessException ignored) {
                // ignore
            }
        }
    }

    private static void withoutMarkingTranslationDirty(TranslationTable table, Runnable action) {
        if (TRANSLATION_SAVE_NEEDED_FIELD == null) {
            action.run();
            return;
        }
        boolean prev = false;
        try {
            prev = TRANSLATION_SAVE_NEEDED_FIELD.getBoolean(table);
        } catch (IllegalAccessException ignored) {
            action.run();
            return;
        }
        try {
            action.run();
        } finally {
            try {
                TRANSLATION_SAVE_NEEDED_FIELD.setBoolean(table, prev);
            } catch (IllegalAccessException ignored) {
                // ignore
            }
        }
    }

    private static Object getQuestObjectMap(ServerQuestFile file) {
        if (BASE_QUEST_OBJECT_MAP_FIELD == null) return null;
        try {
            return BASE_QUEST_OBJECT_MAP_FIELD.get(file);
        } catch (IllegalAccessException e) {
            return null;
        }
    }

    private static void removeFromQuestObjectMap(Object mapObj, long id) {
        if (mapObj == null) return;
        try {
            mapObj.getClass().getMethod("remove", long.class).invoke(mapObj, id);
        } catch (ReflectiveOperationException e) {
            if (mapObj instanceof Map<?, ?> m) {
                m.remove(id);
            }
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, TranslationTable> getTranslationMap(TranslationManager tm) {
        if (TRANSLATION_MAP_FIELD == null) return null;
        try {
            return (Map<String, TranslationTable>) TRANSLATION_MAP_FIELD.get(tm);
        } catch (IllegalAccessException e) {
            return null;
        }
    }

    private static String readDependencyMode(Quest quest) {
        if (QUEST_DEP_REQUIREMENT_FIELD == null) return "all";
        try {
            Object val = QUEST_DEP_REQUIREMENT_FIELD.get(quest);
            if (val instanceof DependencyRequirement dr) {
                return dr.needOnlyOne() ? "any" : "all";
            }
        } catch (IllegalAccessException ignored) {
            // fall through
        }
        return "all";
    }

    private static void writeDependencyMode(Quest quest, String mode) {
        if (QUEST_DEP_REQUIREMENT_FIELD == null) return;
        DependencyRequirement req = "any".equalsIgnoreCase(mode)
                ? DependencyRequirement.ONE_COMPLETED
                : DependencyRequirement.ALL_COMPLETED;
        try {
            QUEST_DEP_REQUIREMENT_FIELD.set(quest, req);
        } catch (IllegalAccessException ignored) {
            // ignore
        }
    }

    private static void setQuestInvisibleUntilCompleted(Quest quest, boolean value) {
        if (QUEST_INVISIBLE_UNTIL_COMPLETED_FIELD == null) return;
        try {
            QUEST_INVISIBLE_UNTIL_COMPLETED_FIELD.setBoolean(quest, value);
        } catch (IllegalAccessException ignored) {
            // ignore
        }
    }

    // -------------------------------------------------------------------------
    // Per-save private_quests.json storage
    // -------------------------------------------------------------------------

    private enum LoadState {
        ABSENT,
        LOADED,
        CORRUPTED
    }

    private static final class LoadResult {
        final LoadState state;
        final PrivateChapterDef def;
        final String errorMessage;
        final Path path;

        private LoadResult(LoadState state, PrivateChapterDef def, String errorMessage, Path path) {
            this.state = state;
            this.def = def;
            this.errorMessage = errorMessage;
            this.path = path;
        }

        static LoadResult absent(Path path) {
            return new LoadResult(LoadState.ABSENT, null, null, path);
        }

        static LoadResult loaded(Path path, PrivateChapterDef def) {
            return new LoadResult(LoadState.LOADED, def, null, path);
        }

        static LoadResult corrupted(Path path, String errorMessage) {
            return new LoadResult(LoadState.CORRUPTED, null, errorMessage, path);
        }
    }

    private static Path privateDefPath(MinecraftServer server) {
        return server.getWorldPath(LevelResource.ROOT).resolve("mineagent").resolve("private_quests.json");
    }

    private static LoadResult loadPrivateDef(MinecraftServer server) {
        Path path = privateDefPath(server);
        if (!Files.exists(path)) {
            return LoadResult.absent(path);
        }
        if (!Files.isRegularFile(path)) {
            return LoadResult.corrupted(path, "path is not a regular file");
        }
        try {
            String raw = Files.readString(path, StandardCharsets.UTF_8);
            JsonElement rootEl = JsonParser.parseString(raw);
            if (rootEl == null || !rootEl.isJsonObject()) {
                return LoadResult.corrupted(path, "root JSON value must be an object");
            }
            JsonObject obj = rootEl.getAsJsonObject();
            String chapterIdRaw = trimOrNull(Json.str(obj, "chapterId", null));
            if (chapterIdRaw == null) {
                return LoadResult.corrupted(path, "missing required field 'chapterId'");
            }
            long chapterId = parseQuestIdStrict(chapterIdRaw);
            if (chapterId == 0L) {
                return LoadResult.corrupted(path, "chapterId must be non-zero");
            }
            String chapterTitle = trimOrNull(Json.str(obj, "chapterTitle", DEFAULT_CHAPTER_TITLE));
            String chapterFilename = trimOrNull(Json.str(obj, "chapterFilename", PRIVATE_CHAPTER_FILENAME));
            List<PrivateQuestDef> quests = new ArrayList<>();
            JsonElement qArrEl = obj.get("quests");
            if (qArrEl != null && !qArrEl.isJsonNull()) {
                if (!qArrEl.isJsonArray()) {
                    return LoadResult.corrupted(path, "field 'quests' must be an array");
                }
                int qi = 0;
                for (JsonElement qe : qArrEl.getAsJsonArray()) {
                    if (qe == null || !qe.isJsonObject()) {
                        return LoadResult.corrupted(path, "quests[" + qi + "] must be an object");
                    }
                    JsonObject qo = qe.getAsJsonObject();
                    String qidRaw = trimOrNull(Json.str(qo, "id", null));
                    if (qidRaw == null) {
                        return LoadResult.corrupted(path, "quests[" + qi + "] missing required 'id'");
                    }
                    long qid = parseQuestIdStrict(qidRaw);
                    if (qid == 0L) {
                        return LoadResult.corrupted(path, "quests[" + qi + "].id must be non-zero");
                    }
                    String key = Json.str(qo, "key", "quest_" + Long.toUnsignedString(qid, 16));
                    String qTitle = Json.str(qo, "title", "(untitled)");
                    String qSubtitle = Json.str(qo, "subtitle", "");
                    List<String> qDesc = readStringArray(qo, "description");
                    String iconItemId = Json.str(qo, "iconItemId", DEFAULT_ICON_ITEM_ID);
                    double x = qo.has("x") && qo.get("x").isJsonPrimitive() ? qo.get("x").getAsDouble() : 0.0;
                    double y = qo.has("y") && qo.get("y").isJsonPrimitive() ? qo.get("y").getAsDouble() : 0.0;
                    String depMode = normalizeDepMode(Json.str(qo, "dependencyMode", "all"));
                    List<Long> deps = new ArrayList<>();
                    JsonElement depsEl = qo.get("dependencies");
                    if (depsEl != null && !depsEl.isJsonNull()) {
                        if (!depsEl.isJsonArray()) {
                            return LoadResult.corrupted(path, "quests[" + qi + "].dependencies must be an array");
                        }
                        for (JsonElement de : depsEl.getAsJsonArray()) {
                            if (de == null || !de.isJsonPrimitive()) {
                                return LoadResult.corrupted(path, "quests[" + qi + "].dependencies contains non-string entry");
                            }
                            long did = parseQuestIdStrict(de.getAsString());
                            if (did == 0L) {
                                return LoadResult.corrupted(path, "quests[" + qi + "].dependencies contains zero id");
                            }
                            deps.add(did);
                        }
                    }
                    List<PrivateTaskDef> tasks = new ArrayList<>();
                    JsonElement tArrEl = qo.get("tasks");
                    if (tArrEl != null && !tArrEl.isJsonNull()) {
                        if (!tArrEl.isJsonArray()) {
                            return LoadResult.corrupted(path, "quests[" + qi + "].tasks must be an array");
                        }
                        int ti = 0;
                        for (JsonElement te : tArrEl.getAsJsonArray()) {
                            if (te == null || !te.isJsonObject()) {
                                return LoadResult.corrupted(path, "quests[" + qi + "].tasks[" + ti + "] must be an object");
                            }
                            JsonObject to = te.getAsJsonObject();
                            String tidRaw = trimOrNull(Json.str(to, "id", null));
                            if (tidRaw == null) {
                                return LoadResult.corrupted(path, "quests[" + qi + "].tasks[" + ti + "] missing required 'id'");
                            }
                            long tid = parseQuestIdStrict(tidRaw);
                            if (tid == 0L) {
                                return LoadResult.corrupted(path, "quests[" + qi + "].tasks[" + ti + "].id must be non-zero");
                            }
                            String tType = trimOrNull(Json.str(to, "type", null));
                            if (!"item".equals(tType) && !"checkmark".equals(tType)) {
                                return LoadResult.corrupted(path, "quests[" + qi + "].tasks[" + ti + "].type invalid: " + tType);
                            }
                            tasks.add(new PrivateTaskDef(
                                    tid,
                                    tType,
                                    Json.str(to, "title", ""),
                                    Json.str(to, "itemId", null),
                                    Math.max(1, Json.i(to, "count", 1)),
                                    Json.b(to, "consumeItems", false)));
                            ti++;
                        }
                    }
                    quests.add(new PrivateQuestDef(qid, key, qTitle, qSubtitle, qDesc, iconItemId, x, y, depMode, deps, tasks));
                    qi++;
                }
            }
            return LoadResult.loaded(path, new PrivateChapterDef(
                    chapterId,
                    chapterTitle != null ? chapterTitle : DEFAULT_CHAPTER_TITLE,
                    chapterFilename != null ? chapterFilename : PRIVATE_CHAPTER_FILENAME,
                    quests));
        } catch (IOException | RuntimeException e) {
            MineAgentBridge.LOG.warn("[mineagent] failed to read private_quests.json at {}: {}", path, e.toString());
            return LoadResult.corrupted(path, e.toString());
        }
    }

    private static void writePrivateDefAtomic(MinecraftServer server, PrivateChapterDef def) {
        Path path = privateDefPath(server);
        JsonObject root = Json.obj();
        root.addProperty("version", PRIVATE_SCHEMA_VERSION);
        root.addProperty("chapterId", Long.toString(def.chapterId));
        root.addProperty("chapterTitle", def.chapterTitle);
        root.addProperty("chapterFilename", def.chapterFilename);
        JsonArray qArr = new JsonArray();
        for (PrivateQuestDef qd : def.quests) {
            JsonObject qo = Json.obj();
            qo.addProperty("id", Long.toString(qd.id));
            qo.addProperty("key", qd.key);
            qo.addProperty("title", qd.title);
            qo.addProperty("subtitle", qd.subtitle == null ? "" : qd.subtitle);
            JsonArray dArr = new JsonArray();
            for (String line : qd.description) dArr.add(line);
            qo.add("description", dArr);
            qo.addProperty("iconItemId", qd.iconItemId == null ? DEFAULT_ICON_ITEM_ID : qd.iconItemId);
            qo.addProperty("x", qd.x);
            qo.addProperty("y", qd.y);
            qo.addProperty("dependencyMode", qd.dependencyMode);
            JsonArray depArr = new JsonArray();
            for (Long dep : qd.dependencies) depArr.add(Long.toString(dep));
            qo.add("dependencies", depArr);
            JsonArray tArr = new JsonArray();
            for (PrivateTaskDef td : qd.tasks) {
                JsonObject to = Json.obj();
                to.addProperty("id", Long.toString(td.id));
                to.addProperty("type", td.type);
                to.addProperty("title", td.title == null ? "" : td.title);
                if (td.itemId != null) to.addProperty("itemId", td.itemId);
                to.addProperty("count", td.count);
                to.addProperty("consumeItems", td.consumeItems);
                tArr.add(to);
            }
            qo.add("tasks", tArr);
            qArr.add(qo);
        }
        root.add("quests", qArr);

        try {
            Files.createDirectories(path.getParent());
            Path tmp = path.resolveSibling(path.getFileName().toString() + ".tmp");
            Files.writeString(tmp, Json.GSON.toJson(root), StandardCharsets.UTF_8);
            try {
                Files.move(tmp, path, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp, path, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException e) {
            throw new IllegalStateException("failed to write private_quests.json: " + e.getMessage(), e);
        }
    }

    // -------------------------------------------------------------------------
    // Validation, layout, and ID helpers
    // -------------------------------------------------------------------------

    private static void assertPrivateSingleplayer(MinecraftServer server) {
        if (!Dist2.isClient()
                || server.isDedicatedServer()
                || !server.isSingleplayer()
                || server.isPublished()
                || server.getPlayerCount() > 1) {
            throw new IllegalStateException("not singleplayer: private quest writes require private singleplayer");
        }
    }

    private static long allocateUniqueId(ServerQuestFile file, Set<Long> reserved) {
        // Generate IDs without calling file.newID(), because BaseQuestFile.readID(0L) calls markDirty()
        // and would set ServerQuestFile.shouldSave = true, leaking the private chapter into global config/.
        ThreadLocalRandom rng = ThreadLocalRandom.current();
        for (int tries = 0; tries < 64; tries++) {
            long id = rng.nextLong(2L, Long.MAX_VALUE);
            if (!reserved.contains(id) && file.getBase(id) == null) {
                return id;
            }
        }
        throw new IllegalStateException("failed to allocate unique FTB Quests object id");
    }

    private static long parseQuestIdStrict(String raw) {
        if (raw == null || raw.isBlank()) {
            throw new IllegalArgumentException("quest id must not be empty");
        }
        String s = raw.trim();
        try {
            if (s.matches("^-?\\d+$")) {
                return Long.parseLong(s);
            }
            if (s.startsWith("0x") || s.startsWith("0X")) {
                return Long.parseUnsignedLong(s.substring(2), 16);
            }
            if (HEX_16_PATTERN.matcher(s).matches()) {
                return Long.parseUnsignedLong(s, 16);
            }
        } catch (NumberFormatException ignored) {
            // fall through
        }
        throw new IllegalArgumentException("invalid quest id: " + raw);
    }

    private static Item resolveItemStrict(String itemId) {
        ResourceLocation rl = ResourceLocation.tryParse(itemId.trim());
        if (rl == null) {
            throw new IllegalArgumentException("invalid item id: " + itemId);
        }
        return BuiltInRegistries.ITEM.getOptional(rl)
                .orElseThrow(() -> new IllegalArgumentException("unknown item id: " + itemId));
    }

    private static Item resolveItemOrDefault(String itemId, Item fallback) {
        return resolveItemOptional(itemId).orElse(fallback);
    }

    private static Optional<Item> resolveItemOptional(String itemId) {
        if (itemId == null || itemId.isBlank()) return Optional.empty();
        ResourceLocation rl = ResourceLocation.tryParse(itemId.trim());
        if (rl == null) return Optional.empty();
        return BuiltInRegistries.ITEM.getOptional(rl).filter(i -> i != Items.AIR);
    }

    private static boolean isTaskCriteriaChanged(
            PrivateTaskDef oldTask,
            String newItemId,
            int newCount,
            boolean newConsumeItems,
            String newTitle,
            boolean questCriteriaChanged
    ) {
        if ("item".equals(oldTask.type)) {
            return !Objects.equals(oldTask.itemId, newItemId)
                    || oldTask.count != newCount
                    || oldTask.consumeItems != newConsumeItems;
        }
        return questCriteriaChanged
                || !normalizeCriterionText(oldTask.title).equals(normalizeCriterionText(newTitle));
    }

    private static String normalizeCriterionText(String raw) {
        if (raw == null) return "";
        String s = raw.replace('\u3000', ' ').trim().replaceAll("\\s+", " ");
        return s.replaceAll("[。\\.,，；;！!？\\?：:、]+$", "").trim();
    }

    private static List<String> normalizeCriterionLines(List<String> lines) {
        if (lines == null || lines.isEmpty()) return List.of();
        List<String> out = new ArrayList<>();
        for (String line : lines) {
            String n = normalizeCriterionText(line);
            if (!n.isEmpty()) out.add(n);
        }
        return out;
    }

    private static String sha256Hex(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    private static void assertNoCycles(List<PrivateQuestDef> quests) {
        Map<Long, List<Long>> graph = new HashMap<>();
        for (PrivateQuestDef q : quests) {
            graph.put(q.id, q.dependencies);
        }
        Set<Long> visiting = new HashSet<>();
        Set<Long> visited = new HashSet<>();
        for (PrivateQuestDef q : quests) {
            if (hasCycle(q.id, graph, visiting, visited)) {
                throw new IllegalArgumentException("dependency cycle detected involving quest '" + q.title + "'");
            }
        }
    }

    private static boolean hasCycle(long id, Map<Long, List<Long>> graph, Set<Long> visiting, Set<Long> visited) {
        if (visited.contains(id)) return false;
        if (!visiting.add(id)) return true;
        for (Long dep : graph.getOrDefault(id, List.of())) {
            if (graph.containsKey(dep) && hasCycle(dep, graph, visiting, visited)) {
                return true;
            }
        }
        visiting.remove(id);
        visited.add(id);
        return false;
    }

    private static void autoLayout(List<PrivateQuestDef> quests, Map<Long, Boolean> explicitFlags) {
        Map<Long, PrivateQuestDef> byId = new HashMap<>();
        for (PrivateQuestDef q : quests) byId.put(q.id, q);

        Map<Long, Integer> depths = new HashMap<>();
        for (PrivateQuestDef q : quests) {
            depths.put(q.id, computeDepth(q.id, byId, depths, new HashSet<>()));
        }

        Map<Integer, Integer> rowCounters = new HashMap<>();
        for (PrivateQuestDef q : quests) {
            int depth = depths.getOrDefault(q.id, 0);
            int row = rowCounters.getOrDefault(depth, 0);
            rowCounters.put(depth, row + 1);
            if (!Boolean.TRUE.equals(explicitFlags.get(q.id))) {
                q.x = depth * 2.0;
                q.y = row * 1.5;
            }
        }
    }

    private static int computeDepth(long id, Map<Long, PrivateQuestDef> byId, Map<Long, Integer> memo, Set<Long> seen) {
        if (memo.containsKey(id)) return memo.get(id);
        if (!seen.add(id)) return 0;
        PrivateQuestDef q = byId.get(id);
        int maxParent = -1;
        if (q != null) {
            for (Long dep : q.dependencies) {
                if (byId.containsKey(dep)) {
                    maxParent = Math.max(maxParent, computeDepth(dep, byId, memo, seen));
                }
            }
        }
        seen.remove(id);
        int depth = maxParent + 1;
        memo.put(id, depth);
        return depth;
    }

    private static String normalizeDepMode(String raw) {
        if (raw == null) return "all";
        String lower = raw.trim().toLowerCase(Locale.ROOT);
        if ("any".equals(lower) || "one_completed".equals(lower) || "one_started".equals(lower)) return "any";
        return "all";
    }

    private static String deriveStableKey(String title, long id) {
        String norm = title.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9\\p{IsHan}]+", "_").replaceAll("^_+|_+$", "");
        if (norm.isEmpty()) return "q_" + Long.toUnsignedString(id, 16);
        return norm;
    }

    private static String normalizeKeyText(String raw) {
        return raw == null ? "" : raw.trim().toLowerCase(Locale.ROOT).replaceAll("\\s+", " ");
    }

    private static String trimOrNull(String raw) {
        if (raw == null) return null;
        String t = raw.trim();
        return t.isEmpty() ? null : t;
    }

    private static List<String> readStringArray(JsonObject obj, String key) {
        List<String> out = new ArrayList<>();
        JsonElement el = obj.get(key);
        if (el == null || !el.isJsonArray()) return out;
        for (JsonElement item : el.getAsJsonArray()) {
            if (item != null && item.isJsonPrimitive()) {
                out.add(item.getAsString());
            }
        }
        return out;
    }

    // -------------------------------------------------------------------------
    // Title / subtitle / description resolution
    // -------------------------------------------------------------------------

    private static String safeSubtitle(Quest quest, ServerQuestFile file, String locale) {
        try {
            Optional<String> t = file.getTranslationManager().getStringTranslation(quest, locale, TranslationKey.QUEST_SUBTITLE);
            if (t.isPresent() && !t.get().isBlank() && !isUnresolvedLangKey(t.get())) {
                return t.get().trim();
            }
        } catch (RuntimeException ignored) {
            // fall through
        }
        try {
            String raw = quest.getRawSubtitle();
            if (raw != null && !raw.isBlank() && !isUnresolvedLangKey(raw)) return raw.trim();
        } catch (RuntimeException ignored) {
            // fall through
        }
        return "";
    }

    private static List<String> safeDescription(Quest quest, ServerQuestFile file, String locale) {
        try {
            Optional<List<String>> t = file.getTranslationManager().getStringListTranslation(quest, locale, TranslationKey.QUEST_DESC);
            if (t.isPresent() && !t.get().isEmpty()) {
                return new ArrayList<>(t.get());
            }
        } catch (RuntimeException ignored) {
            // fall through
        }
        try {
            List<String> raw = quest.getRawDescription();
            if (raw != null && !raw.isEmpty()) return new ArrayList<>(raw);
        } catch (RuntimeException ignored) {
            // fall through
        }
        return List.of();
    }

    private static String title(QuestObjectBase object, ServerQuestFile file, String locale, Map<String, String> lang) {
        if (object == null) return "(untitled)";
        try {
            Optional<String> tmVal = file.getTranslationManager().getStringTranslation(object, locale, TranslationKey.TITLE);
            if (tmVal.isPresent()) {
                String cleaned = sanitizeTitle(tmVal.get());
                if (!cleaned.isEmpty() && !isUnresolvedLangKey(cleaned)) {
                    return cleaned;
                }
            }
        } catch (RuntimeException ignored) {
            // fall through
        }
        String localized = lookupLangTitle(object.getId(), lang);
        if (localized != null) {
            return localized;
        }
        return safeTitle(object, lang);
    }

    private static String stripFormatting(String s) {
        if (s == null) return "";
        return s.replaceAll("[&§][0-9a-fk-orA-FK-OR]", "").trim();
    }

    private static String safeTitle(QuestObjectBase object, Map<String, String> lang) {
        String raw = safeRawTitle(object);
        if (raw != null) {
            return raw;
        }
        String resolved = safeResolvedTitle(object);
        if (resolved != null) {
            return resolved;
        }
        if (object instanceof Quest quest) {
            try {
                for (Task task : quest.getTasks()) {
                    if (task == null) continue;
                    String taskLang = lookupLangTitle(task.getId(), lang);
                    if (taskLang != null) {
                        return taskLang;
                    }
                    String taskRaw = safeRawTitle(task);
                    if (taskRaw != null) {
                        return taskRaw;
                    }
                    String taskResolved = safeResolvedTitle(task);
                    if (taskResolved != null) {
                        return taskResolved;
                    }
                }
            } catch (RuntimeException ignored) {
                // fall through to (untitled)
            }
        }
        return "(untitled)";
    }

    private static String safeRawTitle(QuestObjectBase object) {
        try {
            String raw = sanitizeTitle(object.getRawTitle());
            if (!raw.isEmpty() && !isUnresolvedLangKey(raw)) {
                return raw;
            }
        } catch (RuntimeException ignored) {
            // fall through
        }
        return null;
    }

    private static String safeResolvedTitle(QuestObjectBase object) {
        try {
            Component comp = object.getTitle();
            if (comp == null) {
                return null;
            }
            String resolved = sanitizeTitle(comp.getString());
            if (!resolved.isEmpty() && !isUnresolvedLangKey(resolved)) {
                return resolved;
            }
        } catch (RuntimeException ignored) {
            // fall through
        }
        return null;
    }

    private static boolean isUnresolvedLangKey(String s) {
        if (s == null) return true;
        String trimmed = s.trim();
        if (trimmed.isEmpty()) return true;
        if (RAW_QUEST_LANG_KEY.matcher(trimmed).matches() || CURLY_LANG_KEY.matcher(trimmed).matches()) {
            return true;
        }
        return trimmed.toLowerCase(Locale.ROOT).startsWith("ftbquests.");
    }

    private static String sanitizeTitle(String raw) {
        if (raw == null) return "";
        return raw.replaceAll("[\\r\\n]+", " ").trim();
    }

    private static String normalizeLocale(String locale) {
        if (locale == null || locale.isBlank()) {
            return "zh_cn";
        }
        String trimmed = locale.trim().toLowerCase(Locale.ROOT);
        if (trimmed.contains("..") || trimmed.contains("/") || trimmed.contains("\\")) {
            return "zh_cn";
        }
        return trimmed;
    }

    private static String normalizeHexId(String rawHex) {
        if (rawHex == null) return "";
        String cleaned = rawHex.trim().toUpperCase(Locale.ROOT);
        if (cleaned.isEmpty()) return "";
        if (cleaned.length() >= 16) {
            return cleaned;
        }
        return "0".repeat(16 - cleaned.length()) + cleaned;
    }

    private static Map<String, String> loadLangTitles(String locale) {
        String effectiveLocale = normalizeLocale(locale);
        Path langDir = Dist2.gameDir()
                .resolve("config").resolve("ftbquests").resolve("quests").resolve("lang");
        if (!Files.isDirectory(langDir)) {
            return Map.of();
        }
        Map<String, String> out = new HashMap<>();
        loadLocaleInto(langDir, "en_us", out);
        if (!"en_us".equals(effectiveLocale)) {
            loadLocaleInto(langDir, effectiveLocale, out);
        }
        return out;
    }

    private static void loadLocaleInto(Path langDir, String locale, Map<String, String> out) {
        Path singleFile = langDir.resolve(locale + ".snbt");
        if (Files.isRegularFile(singleFile)) {
            readLangFileInto(singleFile, out);
        }
        Path splitDir = langDir.resolve(locale);
        if (Files.isDirectory(splitDir)) {
            List<Path> snbtFiles = new ArrayList<>();
            try (Stream<Path> walk = Files.walk(splitDir)) {
                walk.filter(Files::isRegularFile)
                        .filter(p -> p.getFileName().toString().toLowerCase(Locale.ROOT).endsWith(".snbt"))
                        .sorted()
                        .forEach(snbtFiles::add);
            } catch (IOException e) {
                MineAgentBridge.LOG.warn("[mineagent] could not scan quest lang dir {}", splitDir, e);
            }
            for (Path file : snbtFiles) {
                readLangFileInto(file, out);
            }
        }
    }

    private static void readLangFileInto(Path file, Map<String, String> out) {
        try {
            for (String line : Files.readAllLines(file, StandardCharsets.UTF_8)) {
                if (line.startsWith("\uFEFF")) {
                    line = line.substring(1);
                }
                Matcher m = LANG_ENTRY_PATTERN.matcher(line);
                if (!m.find()) continue;
                String rawVal = m.group(2) != null ? m.group(2) : m.group(3);
                String cleaned = sanitizeTitle(unescapeSnbt(rawVal));
                if (!cleaned.isEmpty() && !isUnresolvedLangKey(cleaned)) {
                    String normalizedId = normalizeHexId(m.group(1));
                    if (!normalizedId.isEmpty()) {
                        out.put(normalizedId, cleaned);
                    }
                }
            }
        } catch (IOException e) {
            MineAgentBridge.LOG.warn("[mineagent] could not read quest lang file {}", file, e);
        }
    }

    private static String unescapeSnbt(String raw) {
        if (raw == null || raw.indexOf('\\') < 0) {
            return raw;
        }
        StringBuilder sb = new StringBuilder(raw.length());
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c == '\\' && i + 1 < raw.length()) {
                char next = raw.charAt(++i);
                switch (next) {
                    case 'n' -> sb.append('\n');
                    case 'r' -> sb.append('\r');
                    case 't' -> sb.append('\t');
                    case '\\' -> sb.append('\\');
                    case '"' -> sb.append('"');
                    case '\'' -> sb.append('\'');
                    default -> sb.append(next);
                }
            } else {
                sb.append(c);
            }
        }
        return sb.toString();
    }

    private static String lookupLangTitle(long id, Map<String, String> lang) {
        if (lang == null || lang.isEmpty()) {
            return null;
        }
        String codeKey = "";
        try {
            codeKey = normalizeHexId(QuestObjectBase.getCodeString(id));
        } catch (RuntimeException ignored) {
            // fall back to String.format
        }
        if (!codeKey.isEmpty()) {
            String hit = lang.get(codeKey);
            if (hit != null && !hit.isBlank() && !isUnresolvedLangKey(hit)) {
                return hit;
            }
        }
        String formattedKey = String.format(Locale.ROOT, "%016X", id);
        if (!formattedKey.equals(codeKey)) {
            String hit = lang.get(formattedKey);
            if (hit != null && !hit.isBlank() && !isUnresolvedLangKey(hit)) {
                return hit;
            }
        }
        return null;
    }

    // -------------------------------------------------------------------------
    // Internal POJOs for save-scoped private quest definitions (no progress!)
    // -------------------------------------------------------------------------

    private static final class PrivateChapterDef {
        final long chapterId;
        String chapterTitle;
        final String chapterFilename;
        final List<PrivateQuestDef> quests;

        PrivateChapterDef(long chapterId, String chapterTitle, String chapterFilename, List<PrivateQuestDef> quests) {
            this.chapterId = chapterId;
            this.chapterTitle = chapterTitle;
            this.chapterFilename = chapterFilename;
            this.quests = quests;
        }

        PrivateChapterDef copy() {
            List<PrivateQuestDef> qc = new ArrayList<>();
            for (PrivateQuestDef q : quests) qc.add(q.copy());
            return new PrivateChapterDef(chapterId, chapterTitle, chapterFilename, qc);
        }
    }

    private static final class PrivateQuestDef {
        final long id;
        String key;
        String title;
        String subtitle;
        List<String> description;
        String iconItemId;
        double x;
        double y;
        String dependencyMode;
        List<Long> dependencies;
        List<PrivateTaskDef> tasks;

        PrivateQuestDef(long id, String key, String title, String subtitle, List<String> description,
                        String iconItemId, double x, double y, String dependencyMode,
                        List<Long> dependencies, List<PrivateTaskDef> tasks) {
            this.id = id;
            this.key = key;
            this.title = title;
            this.subtitle = subtitle;
            this.description = description;
            this.iconItemId = iconItemId;
            this.x = x;
            this.y = y;
            this.dependencyMode = dependencyMode;
            this.dependencies = dependencies;
            this.tasks = tasks;
        }

        PrivateQuestDef copy() {
            List<PrivateTaskDef> tc = new ArrayList<>();
            for (PrivateTaskDef t : tasks) tc.add(t.copy());
            return new PrivateQuestDef(id, key, title, subtitle, new ArrayList<>(description), iconItemId,
                    x, y, dependencyMode, new ArrayList<>(dependencies), tc);
        }

        String definitionHash() {
            JsonObject canonical = new JsonObject();
            canonical.addProperty("id", Long.toString(id));
            canonical.addProperty("key", key == null ? "" : key);
            canonical.addProperty("title", title == null ? "" : title);
            canonical.addProperty("subtitle", subtitle == null ? "" : subtitle);
            JsonArray dArr = new JsonArray();
            if (description != null) {
                for (String line : description) dArr.add(line == null ? "" : line);
            }
            canonical.add("description", dArr);
            canonical.addProperty("dependencyMode", dependencyMode == null ? "all" : dependencyMode);
            JsonArray depArr = new JsonArray();
            if (dependencies != null) {
                for (Long d : dependencies) depArr.add(Long.toString(d));
            }
            canonical.add("dependencies", depArr);
            JsonArray tArr = new JsonArray();
            if (tasks != null) {
                for (PrivateTaskDef t : tasks) {
                    JsonObject to = new JsonObject();
                    to.addProperty("id", Long.toString(t.id));
                    to.addProperty("type", t.type == null ? "" : t.type);
                    to.addProperty("title", t.title == null ? "" : t.title);
                    if (t.itemId != null) to.addProperty("itemId", t.itemId);
                    else to.add("itemId", null);
                    to.addProperty("count", t.count);
                    to.addProperty("consumeItems", t.consumeItems);
                    tArr.add(to);
                }
            }
            canonical.add("tasks", tArr);
            return sha256Hex(Json.GSON_WITH_NULLS.toJson(canonical));
        }

        String signature() {
            StringBuilder sb = new StringBuilder();
            sb.append(key).append('|').append(title).append('|').append(subtitle).append('|')
                    .append(iconItemId).append('|').append(x).append('|').append(y).append('|')
                    .append(dependencyMode).append('|').append(String.join("\n", description)).append('|');
            for (Long d : dependencies) sb.append(d).append(',');
            sb.append('|');
            for (PrivateTaskDef t : tasks) {
                sb.append(t.type).append(':').append(t.title).append(':').append(t.itemId)
                        .append(':').append(t.count).append(':').append(t.consumeItems).append(';');
            }
            return sb.toString();
        }
    }

    private static final class PrivateTaskDef {
        final long id;
        final String type;
        final String title;
        final String itemId;
        final int count;
        final boolean consumeItems;

        PrivateTaskDef(long id, String type, String title, String itemId, int count, boolean consumeItems) {
            this.id = id;
            this.type = type;
            this.title = title;
            this.itemId = itemId;
            this.count = count;
            this.consumeItems = consumeItems;
        }

        PrivateTaskDef copy() {
            return new PrivateTaskDef(id, type, title, itemId, count, consumeItems);
        }
    }
}
