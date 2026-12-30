package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.util.Dist2;
import net.minecraft.commands.CommandResultCallback;
import net.minecraft.commands.CommandSource;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Registers the private-singleplayer two-tier command execution tool ({@code mc_run_command}).
 */
public final class CommandTools {
    private static final int MAX_COMMAND_LENGTH = 1024;
    private static final long DEFAULT_COMMAND_TIMEOUT_MS = 10_000L;
    private static final long RELOAD_COMMAND_TIMEOUT_MS = 110_000L;
    private static final Set<String> BLOCKED_COMMANDS = Set.of(
            "publish", "stop", "op", "deop", "ban", "ban-ip",
            "pardon", "pardon-ip", "whitelist", "kick", "save-off");

    private CommandTools() {}

    public static void registerAll(ToolRegistry registry) {
        JsonObject schema = ToolRegistry.schema("command");
        ToolRegistry.strProp(schema, "command", "Minecraft command to execute (optional single leading '/').");
        ToolRegistry.boolProp(schema, "confirmed", "Must be true for Tier-2 commands after explicit user confirmation.");
        ToolRegistry.strProp(schema, "confirmationToken", "Single-use confirmation token issued for Tier-2 commands.");
        ToolRegistry.strProp(schema, "player", "Optional online player name to run the command as (defaults to the first online player).");

        registry.add(new McpTool() {
            @Override
            public String name() {
                return "mc_run_command";
            }

            @Override
            public String description() {
                return "Execute a Minecraft command strictly inside a private singleplayer world when allowCommands is enabled "
                        + "(enforces unconditional blocklist and Tier-1 safe allowlist vs. Tier-2 confirmation gate).";
            }

            @Override
            public JsonObject inputSchema() {
                return schema;
            }

            @Override
            public McpResult call(JsonObject args) {
                return runCommand(args);
            }
        }, false);
    }

    private static McpResult runCommand(JsonObject args) {
        long timeoutMs = commandTimeoutMs(Json.str(args, "command", null));
        return GameBridge.onServer(() -> {
            MinecraftServer server = GameBridge.server();
            if (!Dist2.isClient()
                    || server.isDedicatedServer()
                    || !server.isSingleplayer()
                    || server.isPublished()
                    || server.getPlayerCount() > 1) {
                throw new IllegalStateException(
                        "not singleplayer: command execution is disabled outside private singleplayer");
            }
            if (!BridgeConfig.get().allowCommands) {
                throw new IllegalStateException("command execution disabled by config");
            }

            String rawCommand = Json.str(args, "command", null);
            String normalizedCommand = normalizeCommand(rawCommand);
            String[] tokens = normalizedCommand.split("[\\s\\u00A0]+");
            String rootCommand = stripNamespace(tokens[0]);
            if (rootCommand.isEmpty()) {
                throw new IllegalArgumentException("command root must not be empty");
            }

            enforceBlocklist(rootCommand, tokens);
            String tier = isTier1Safe(rootCommand, tokens) ? "safe_whitelist" : "confirmation_required";

            boolean confirmed = Json.b(args, "confirmed", false);
            String confirmationToken = Json.str(args, "confirmationToken", null);
            if ("confirmation_required".equals(tier)
                    && (!confirmed || confirmationToken == null || confirmationToken.isBlank())) {
                throw new IllegalStateException(
                        "confirmation required for Tier 2 command; call world_run_command confirmation flow first");
            }

            ServerPlayer player = GameBridge.player(Json.str(args, "player", null));
            List<String> outputLines = new ArrayList<>();
            CommandSource capturingSource = new CommandSource() {
                @Override
                public void sendSystemMessage(Component component) {
                    if (component == null) return;
                    String text = component.getString();
                    if (text != null && !text.isBlank()) {
                        outputLines.add(text);
                    }
                }

                @Override
                public boolean acceptsSuccess() {
                    return true;
                }

                @Override
                public boolean acceptsFailure() {
                    return true;
                }

                @Override
                public boolean shouldInformAdmins() {
                    return false;
                }
            };

            AtomicBoolean commandSuccess = new AtomicBoolean(false);
            AtomicInteger commandReturnValue = new AtomicInteger(0);
            CommandResultCallback callback = (success, returnValue) -> {
                commandSuccess.set(success);
                commandReturnValue.set(returnValue);
            };

            CommandSourceStack sourceStack = player.createCommandSourceStack()
                    .withPermission(2)
                    .withSource(capturingSource)
                    .withCallback(callback);

            server.getCommands().performPrefixedCommand(sourceStack, "/" + normalizedCommand);

            boolean success = commandSuccess.get();
            int returnValue = commandReturnValue.get();
            JsonArray outputArr = Json.arr();
            for (String line : outputLines) {
                outputArr.add(line);
            }
            String message = success
                    ? "Executed /" + normalizedCommand + (outputLines.isEmpty() ? "" : ": " + outputLines.get(0))
                    : "Command /" + normalizedCommand + " failed" + (outputLines.isEmpty() ? "" : ": " + outputLines.get(0));

            JsonObject result = Json.obj();
            result.addProperty("executed", true);
            result.addProperty("requiresConfirmation", false);
            result.addProperty("tier", tier);
            result.addProperty("normalizedCommand", normalizedCommand);
            result.addProperty("rootCommand", rootCommand);
            result.addProperty("success", success);
            result.addProperty("returnValue", returnValue);
            result.add("output", outputArr);
            result.addProperty("dataRevisionAfter", GameBridge.dataRevision());
            result.addProperty("message", message);
            return McpResult.text(Json.GSON.toJson(result));
        }, timeoutMs);
    }

    private static long commandTimeoutMs(String rawCommand) {
        if (rawCommand == null) {
            return DEFAULT_COMMAND_TIMEOUT_MS;
        }
        String trimmed = stripCommandWhitespace(rawCommand);
        String normalized = trimmed.startsWith("/") ? trimmed.substring(1) : trimmed;
        if (normalized.isEmpty()) {
            return DEFAULT_COMMAND_TIMEOUT_MS;
        }
        String[] tokens = normalized.split("[\\s\\u00A0]+");
        String root = stripNamespace(tokens[0]);
        return "reload".equals(root) ? RELOAD_COMMAND_TIMEOUT_MS : DEFAULT_COMMAND_TIMEOUT_MS;
    }

    static String normalizeCommand(String rawCommand) {
        if (rawCommand == null) {
            throw new IllegalArgumentException("command is required");
        }
        for (int i = 0; i < rawCommand.length(); i++) {
            char c = rawCommand.charAt(i);
            if (c == ';' || c == '\r' || c == '\n' || c == '\0') {
                throw new IllegalArgumentException("command contains forbidden separator or control characters");
            }
        }
        String trimmed = stripCommandWhitespace(rawCommand);
        String normalized = trimmed.startsWith("/") ? trimmed.substring(1) : trimmed;
        if (normalized.isEmpty()) {
            throw new IllegalArgumentException("command must not be empty");
        }
        if (normalized.startsWith("/") || isCommandWhitespace(normalized.charAt(0))) {
            throw new IllegalArgumentException("command must not start with multiple '/' or whitespace after '/'");
        }
        if (normalized.length() > MAX_COMMAND_LENGTH) {
            throw new IllegalArgumentException("command exceeds maximum length of " + MAX_COMMAND_LENGTH);
        }
        return normalized;
    }

    static void enforceBlocklist(String rootCommand, String[] tokens) {
        if (BLOCKED_COMMANDS.contains(rootCommand)) {
            throw new IllegalArgumentException("command '" + rootCommand + "' is unconditionally blocked");
        }
        if ("execute".equals(rootCommand)) {
            for (int i = 1; i < tokens.length; i++) {
                if ("run".equalsIgnoreCase(tokens[i]) && i + 1 < tokens.length) {
                    String subToken = tokens[i + 1];
                    if (subToken.startsWith("/")) {
                        subToken = subToken.substring(1);
                    }
                    if (subToken.startsWith("/")) {
                        throw new IllegalArgumentException(
                                "nested command after 'execute ... run' must not start with multiple '/'");
                    }
                    String subRoot = stripNamespace(subToken);
                    if (BLOCKED_COMMANDS.contains(subRoot)) {
                        throw new IllegalArgumentException(
                                "command '" + subRoot + "' is unconditionally blocked inside execute");
                    }
                }
            }
        }
    }

    static boolean isTier1Safe(String rootCommand, String[] tokens) {
        return switch (rootCommand) {
            case "reload" -> tokens.length == 1;
            case "seed" -> tokens.length == 1;
            case "list" -> tokens.length == 1 || (tokens.length == 2 && "uuids".equalsIgnoreCase(tokens[1]));
            case "time" -> tokens.length >= 2 && "query".equalsIgnoreCase(tokens[1]);
            case "gamerule" -> tokens.length == 2;
            case "difficulty" -> tokens.length == 1;
            case "locate" -> tokens.length >= 2;
            case "tps" -> tokens.length == 1;
            case "neoforge" -> tokens.length >= 2 && "tps".equalsIgnoreCase(tokens[1]);
            default -> false;
        };
    }

    private static String stripCommandWhitespace(String value) {
        String stripped = value.strip();
        int start = 0;
        int end = stripped.length();
        while (start < end && isCommandWhitespace(stripped.charAt(start))) {
            start++;
        }
        while (end > start && isCommandWhitespace(stripped.charAt(end - 1))) {
            end--;
        }
        return (start == 0 && end == stripped.length()) ? stripped : stripped.substring(start, end);
    }

    private static boolean isCommandWhitespace(char ch) {
        return Character.isWhitespace(ch) || ch == '\u00A0';
    }

    private static String stripNamespace(String token) {
        String lower = token.toLowerCase(Locale.ROOT);
        return lower.startsWith("minecraft:") ? lower.substring("minecraft:".length()) : lower;
    }
}
