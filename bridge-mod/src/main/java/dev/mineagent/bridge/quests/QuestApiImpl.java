// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge.quests;

import dev.ftb.mods.ftbquests.quest.Chapter;
import dev.ftb.mods.ftbquests.quest.Quest;
import dev.ftb.mods.ftbquests.quest.QuestObjectBase;
import dev.ftb.mods.ftbquests.quest.ServerQuestFile;
import dev.ftb.mods.ftbquests.quest.TeamData;
import dev.ftb.mods.ftbquests.quest.task.Task;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.MineAgentBridge;
import dev.mineagent.bridge.util.Dist2;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerPlayer;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/** FTB Quests implementation, loaded reflectively only when FTB Quests is present. */
public final class QuestApiImpl implements QuestApi {
    @Override
    public boolean available() {
        return ServerQuestFile.INSTANCE != null;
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
            String title = title(chapter, lang);
            if (filter != null && !title.toLowerCase(Locale.ROOT).contains(filter)
                    && !String.valueOf(chapter.getId()).equals(chapterFilter)) {
                continue;
            }
            List<Quest> quests = byChapter.getOrDefault(chapter.getId(), List.of());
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
                        .append(title(quest, lang))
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
        sb.append("title: ").append(title(base, lang)).append('\n');
        boolean completed = data.getCompletedTime(base.getId()).isPresent();
        sb.append("completed: ").append(completed);
        data.getCompletedTime(base.getId()).ifPresent(d -> sb.append(" at ").append(d));
        sb.append('\n');
        data.getStartedTime(base.getId()).ifPresent(d -> sb.append("started: ").append(d).append('\n'));
        sb.append("progress: ").append(data.getProgress(base.getId())).append('\n');

        if (base instanceof Quest quest) {
            sb.append("chapter: ").append(title(quest.getQuestChapter(), lang)).append('\n');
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
            file.forAllQuests(quest -> {
                totalCount[0]++;
                if (data.getCompletedTime(quest.getId()).isPresent()) {
                    JsonObject entry = Json.obj();
                    entry.addProperty("id", String.valueOf(quest.getId()));
                    entry.addProperty("title", stripFormatting(title(quest, lang)));
                    Chapter chapter = quest.getQuestChapter();
                    entry.addProperty("chapter", chapter == null ? "General" : stripFormatting(title(chapter, lang)));
                    completed.add(entry);
                }
            });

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

    private static String stripFormatting(String s) {
        if (s == null) return "";
        return s.replaceAll("[&§][0-9a-fk-orA-FK-OR]", "").trim();
    }

    private static final Pattern LANG_ENTRY_PATTERN = Pattern.compile(
            "^\\s*(?:[\"'])?(?:quest|chapter|task)\\.([0-9A-Fa-f]{1,16})\\.title(?:[\"'])?\\s*:\\s*(?:\"((?:[^\"\\\\]|\\\\.)*)\"|'((?:[^'\\\\]|\\\\.)*)')");
    private static final Pattern RAW_QUEST_LANG_KEY = Pattern.compile(
            "^(?:quest|chapter|task|reward|chapter_group)\\.[0-9A-Fa-f]{1,16}\\.[A-Za-z0-9_.-]+$");
    private static final Pattern CURLY_LANG_KEY = Pattern.compile(
            "^\\{[A-Za-z0-9_.-]+\\.[A-Za-z0-9_.-]+\\}$");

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

    private static String title(QuestObjectBase object, Map<String, String> lang) {
        if (object == null) {
            return "(untitled)";
        }
        String localized = lookupLangTitle(object.getId(), lang);
        if (localized != null) {
            return localized;
        }
        return safeTitle(object, lang);
    }
}
