import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { computeSaveFingerprint } from "./aim-mcp-data-source.js";
import type {
  BridgeSessionEventFile,
  PlayLogDraftNotes,
  PlayLogEditInput,
  PlayLogEditResult,
  PlayLogListInput,
  PlayLogListResult,
  PlayLogLiveSessionInfo,
  PlayLogProfileSummary,
  PlayLogQuestItem,
  PlayLogQuestProgress,
  PlayLogResolvedIssue,
  PlayLogSessionRecord,
  PlayLogTimingPolicy,
  WorldIdentity,
  WorldPlayLogArchive,
} from "./contracts.js";
import { AdvisorError } from "./errors.js";
import { resolveDefaultWorkspaceDir } from "./regions.js";
import { computeWorkspaceId } from "./workspace.js";

export const DEFAULT_TIMING_POLICY: PlayLogTimingPolicy = "exclude_singleplayer_pause";
const MAX_FIELD_LENGTH = 1200;

export type AtomicWriteFn = (filePath: string, content: string) => void;

export interface PlayLogStoreOptions {
  baseDir?: string;
  sessionEventsDir?: string | null;
  inMemory?: boolean;
  writeFileAtomic?: AtomicWriteFn;
}

export function resolveDefaultSessionEventsDir(): string {
  const envDir = process.env.MINEAGENT_SESSION_EVENTS_DIR?.trim();
  return envDir && envDir.length > 0 ? envDir : join(homedir(), ".mineagent", "sessions");
}

function stripMcFormatting(text: string): string {
  return text.replace(/[&§][0-9a-fk-or]/gi, "").trim();
}

function defaultAtomicWrite(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `playlog.json.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "w", 0o600);
    writeSync(fd, content, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup errors
      }
    }
    throw err;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const SENSITIVE_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bBearer\s+[A-Za-z0-9._-]{8,}/i, reason: "Bearer token" },
  { pattern: /\bmineagent\.json\b/i, reason: "connection config filename (mineagent.json)" },
  { pattern: /\bactive\.json\b/i, reason: "bridge discovery filename (active.json)" },
  { pattern: /\bagentinminecraft\.json\b/i, reason: "connection config filename (agentinminecraft.json)" },
  { pattern: /"token"\s*:/i, reason: "JSON token field" },
  { pattern: /\b127\.0\.0\.1:\d+\b/, reason: "local bridge endpoint address" },
  { pattern: /\bauthorization\s*:/i, reason: "authorization header" },
  { pattern: /\bplayer=\S+\s+selected=\d+\b/i, reason: "raw inventory snapshot header" },
];

function assertTextSafe(text: string, fieldName: string): void {
  if (text.length > MAX_FIELD_LENGTH) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `${fieldName} exceeds max length (${MAX_FIELD_LENGTH} chars). Save concise confirmed facts, not raw transcripts.`
    );
  }
  for (const { pattern, reason } of SENSITIVE_PATTERNS) {
    if (pattern.test(text)) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        `${fieldName} contains disallowed content (${reason}). Play logs must not store connection configs, tokens, raw inventory snapshots, or raw chat transcripts.`
      );
    }
  }
  const slotMatches = text.match(/\bslot\d+:\s+\S+\s+x\d+\b/gi);
  if (slotMatches && slotMatches.length >= 2) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `${fieldName} appears to contain a raw inventory snapshot. Save only concise confirmed facts.`
    );
  }
  const transcriptMatches = text.match(/^(?:user|assistant|用户|助手)\s*[:：]/gmi);
  if (transcriptMatches && transcriptMatches.length >= 2) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `${fieldName} appears to contain a raw conversation transcript. Summarize confirmed outcomes instead.`
    );
  }
}

export function assertPlayLogContentSafe(input: {
  summary?: string;
  completedItems?: readonly string[];
  issuesResolved?: readonly PlayLogResolvedIssue[];
  openIssues?: readonly string[];
  nextSteps?: readonly string[];
  questProgress?: unknown;
}): void {
  if (input.summary !== undefined) {
    assertTextSafe(input.summary, "summary");
  }
  for (const [idx, item] of (input.completedItems ?? []).entries()) {
    assertTextSafe(item, `completedItems[${idx}]`);
  }
  for (const [idx, issue] of (input.issuesResolved ?? []).entries()) {
    if (issue.topic !== undefined) assertTextSafe(issue.topic, `issuesResolved[${idx}].topic`);
    assertTextSafe(issue.cause, `issuesResolved[${idx}].cause`);
    assertTextSafe(issue.resolution, `issuesResolved[${idx}].resolution`);
  }
  for (const [idx, item] of (input.openIssues ?? []).entries()) {
    assertTextSafe(item, `openIssues[${idx}]`);
  }
  for (const [idx, item] of (input.nextSteps ?? []).entries()) {
    assertTextSafe(item, `nextSteps[${idx}]`);
  }
  if (input.questProgress !== undefined && isPlainObject(input.questProgress)) {
    const qp = input.questProgress;
    if (typeof qp.teamId === "string") assertTextSafe(qp.teamId, "questProgress.teamId");
    if (typeof qp.teamName === "string") assertTextSafe(qp.teamName, "questProgress.teamName");
    if (typeof qp.note === "string") assertTextSafe(qp.note, "questProgress.note");
    for (const key of ["newlyCompleted", "reopened"] as const) {
      const arr = qp[key];
      if (!Array.isArray(arr)) continue;
      for (const [idx, item] of arr.entries()) {
        if (!isPlainObject(item)) continue;
        if (typeof item.id === "string") assertTextSafe(item.id, `questProgress.${key}[${idx}].id`);
        if (typeof item.title === "string") assertTextSafe(item.title, `questProgress.${key}[${idx}].title`);
        if (typeof item.chapter === "string") assertTextSafe(item.chapter, `questProgress.${key}[${idx}].chapter`);
      }
    }
  }
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function dedupeIssues(items: readonly PlayLogResolvedIssue[]): PlayLogResolvedIssue[] {
  const seen = new Set<string>();
  const out: PlayLogResolvedIssue[] = [];
  for (const raw of items) {
    const topic = raw.topic?.trim();
    const cause = raw.cause.trim();
    const resolution = raw.resolution.trim();
    if (!cause && !resolution) continue;
    const key = `${topic ?? ""}::${cause}::${resolution}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...(topic ? { topic } : {}),
      cause,
      resolution,
    });
  }
  return out;
}

function normalizeQuestItems(raw: unknown): PlayLogQuestItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PlayLogQuestItem[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const cleanTitle =
      typeof item.title === "string" ? stripMcFormatting(item.title) : "";
    const cleanChapter =
      typeof item.chapter === "string" ? stripMcFormatting(item.chapter) : "";
    out.push({
      id,
      title: cleanTitle || id,
      chapter: cleanChapter || "General",
    });
  }
  return out;
}

function normalizeQuestProgress(raw: unknown): PlayLogQuestProgress | undefined {
  if (!isPlainObject(raw)) return undefined;
  const available = raw.available === true;
  const newlyCompleted = normalizeQuestItems(raw.newlyCompleted);
  const reopened = normalizeQuestItems(raw.reopened);
  return {
    available,
    ...(typeof raw.teamId === "string" && raw.teamId.trim() ? { teamId: raw.teamId.trim() } : {}),
    ...(typeof raw.teamName === "string" && raw.teamName.trim()
      ? { teamName: raw.teamName.trim() }
      : {}),
    newlyCompleted,
    ...(reopened.length > 0 ? { reopened } : {}),
    ...(typeof raw.totalCompletedCount === "number" && Number.isFinite(raw.totalCompletedCount)
      ? { totalCompletedCount: Math.max(0, Math.floor(raw.totalCompletedCount)) }
      : {}),
    ...(typeof raw.totalQuestCount === "number" && Number.isFinite(raw.totalQuestCount)
      ? { totalQuestCount: Math.max(0, Math.floor(raw.totalQuestCount)) }
      : {}),
    ...(typeof raw.note === "string" && raw.note.trim() ? { note: raw.note.trim() } : {}),
  };
}

function formatDurationZh(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "时长未知";
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const h = Math.floor(rounded / 3600);
  const m = Math.floor((rounded % 3600) / 60);
  if (h > 0) return `${h}h${m}m`;
  return `${m}m`;
}

export function formatPlayLogWorldMarkdownLine(record: PlayLogSessionRecord): string {
  const dateSource = record.endedAt ?? record.lastHeartbeatAt ?? record.startedAt;
  const dateStr = /^\d{4}-\d{2}-\d{2}/.test(dateSource) ? dateSource.slice(0, 10) : dateSource;
  const metaParts: string[] = [dateStr, `session:${record.sessionId}`];

  if (record.activePlaySeconds !== null) {
    const pauseNote =
      record.pausedSeconds !== null && record.pausedSeconds > 0
        ? `（不含暂停 ${formatDurationZh(record.pausedSeconds)}）`
        : "（不含单机暂停）";
    metaParts.push(`有效游玩 ${formatDurationZh(record.activePlaySeconds)}${pauseNote}`);
  }
  if (record.endTimeUncertain || record.exitKind === "abnormal_exit") {
    metaParts.push("异常退出·结束时间不确定");
  }

  const bodyParts: string[] = [];
  if (record.summary?.trim()) {
    bodyParts.push(record.summary.trim());
  }
  if (record.completedItems.length > 0) {
    bodyParts.push(`完成：${record.completedItems.join("、")}`);
  }
  if (record.issuesResolved.length > 0) {
    const issueText = record.issuesResolved
      .map((i) => `${i.topic ? `${i.topic}：` : ""}原因=${i.cause}，解决=${i.resolution}`)
      .join("；");
    bodyParts.push(`故障处理：${issueText}`);
  }
  if (record.questProgress?.available && record.questProgress.newlyCompleted.length > 0) {
    const qText = record.questProgress.newlyCompleted
      .map((q) => `${stripMcFormatting(q.title)}（${stripMcFormatting(q.chapter)}, id=${q.id}）`)
      .join("、");
    bodyParts.push(`任务进度：新增完成 ${qText}`);
  }
  if (record.openIssues.length > 0) {
    bodyParts.push(`遗留问题：${record.openIssues.join("、")}`);
  }
  if (record.nextSteps.length > 0) {
    bodyParts.push(`下次计划：${record.nextSteps.join("、")}`);
  }
  const body = bodyParts.length > 0 ? bodyParts.join("；") : "本次会话已记录。";
  return `- [${metaParts.join(" | ")}] ${body}`;
}

/**
 * Pure helper that appends a saved play log entry into an existing WORLD.md's
 * `## 历史记录` section while preserving all player-edited header fields and custom
 * sections. Deduplicates strictly by `session:<sessionId>`.
 */
export function mergePlayLogIntoWorldMarkdown(
  existingMarkdown: string,
  record: PlayLogSessionRecord
): { markdown: string; added: boolean; line: string } {
  const line = record.worldArchiveMarkdownLine ?? formatPlayLogWorldMarkdownLine(record);
  const marker = `session:${record.sessionId}`;
  if (existingMarkdown.includes(marker)) {
    return { markdown: existingMarkdown, added: false, line };
  }

  const eol = existingMarkdown.includes("\r\n") ? "\r\n" : "\n";
  const headingRegex = /^##\s+历史记录\s*$/m;
  const match = headingRegex.exec(existingMarkdown);
  if (!match || match.index === undefined) {
    const base = existingMarkdown.trimEnd();
    const prefix = base.length > 0 ? `${base}${eol}${eol}` : "";
    return {
      markdown: `${prefix}## 历史记录${eol}${eol}${line}${eol}`,
      added: true,
      line,
    };
  }

  const afterHeadingIdx = match.index + match[0].length;
  const rest = existingMarkdown.slice(afterHeadingIdx);
  const nextHeadingMatch = /^##\s+/m.exec(rest);
  if (!nextHeadingMatch || nextHeadingMatch.index === undefined) {
    const trimmed = existingMarkdown.trimEnd();
    return {
      markdown: `${trimmed}${eol}${line}${eol}`,
      added: true,
      line,
    };
  }

  const insertAt = afterHeadingIdx + nextHeadingMatch.index;
  const before = existingMarkdown.slice(0, insertAt).trimEnd();
  const after = existingMarkdown.slice(insertAt);
  return {
    markdown: `${before}${eol}${line}${eol}${eol}${after}`,
    added: true,
    line,
  };
}

function validateArchiveSchema(parsed: unknown, filePath: string): WorldPlayLogArchive {
  const fail = (reason: string): never => {
    throw new AdvisorError(
      "CORRUPT_DATA",
      `Play log archive at "${filePath}" is corrupt: ${reason}`,
      {
        reason: "corrupt_playlog_file",
        filePath,
        preservedOriginal: true,
      }
    );
  };
  if (!isPlainObject(parsed)) return fail("root must be a JSON object.");
  if (parsed.schemaVersion !== 1) return fail(`unsupported schemaVersion (${String(parsed.schemaVersion)}).`);
  if (typeof parsed.worldId !== "string" || !parsed.worldId.trim()) return fail("missing worldId.");
  if (typeof parsed.revision !== "number" || !Number.isInteger(parsed.revision) || parsed.revision < 0) {
    return fail("invalid revision.");
  }
  if (!Array.isArray(parsed.sessions)) return fail("sessions must be an array.");
  for (let i = 0; i < parsed.sessions.length; i += 1) {
    const s = parsed.sessions[i];
    if (!isPlainObject(s)) return fail(`sessions[${i}] must be an object.`);
    if (typeof s.sessionId !== "string" || !s.sessionId.trim()) {
      return fail(`sessions[${i}].sessionId is invalid.`);
    }
    if (
      s.status !== "active" &&
      s.status !== "pending_summary" &&
      s.status !== "saved" &&
      s.status !== "skipped"
    ) {
      return fail(`sessions[${i}].status is invalid.`);
    }
  }
  return parsed as unknown as WorldPlayLogArchive;
}

function createEmptyArchive(world: WorldIdentity, worldId: string): WorldPlayLogArchive {
  return {
    schemaVersion: 1,
    worldId,
    instancePath: world.instancePath,
    savePath: world.savePath,
    displayName: world.displayName,
    ...(world.saveFingerprint ? { saveFingerprint: world.saveFingerprint } : {}),
    revision: 0,
    updatedAt: new Date(0).toISOString(),
    sessions: [],
  };
}

function resolveEventWorldId(event: BridgeSessionEventFile): string | null {
  if (event.instancePath && event.savePath) {
    const fp = event.saveFingerprint?.trim() || computeSaveFingerprint(event.savePath);
    return computeWorkspaceId({
      instancePath: event.instancePath,
      savePath: event.savePath,
      ...(fp ? { saveFingerprint: fp } : {}),
    });
  }
  if (typeof event.worldId === "string" && event.worldId.trim().length > 0) {
    return event.worldId.trim();
  }
  return null;
}

function worldIdentityFromArchive(archive: WorldPlayLogArchive): WorldIdentity {
  return {
    instancePath: archive.instancePath,
    savePath: archive.savePath,
    displayName: archive.displayName || archive.worldId,
    ...(archive.saveFingerprint ? { saveFingerprint: archive.saveFingerprint } : {}),
    isSingleplayer: true,
    openToLan: false,
  };
}

function matchesSearch(record: PlayLogSessionRecord, needle: string): boolean {
  const haystack: string[] = [
    record.sessionId,
    record.startedAt,
    record.endedAt ?? "",
    record.summary ?? "",
    ...record.completedItems,
    ...record.openIssues,
    ...record.nextSteps,
    ...record.issuesResolved.flatMap((i) => [i.topic ?? "", i.cause, i.resolution]),
    ...(record.draftNotes
      ? [
          ...record.draftNotes.completedItems,
          ...record.draftNotes.openIssues,
          ...record.draftNotes.nextSteps,
          ...record.draftNotes.issuesResolved.flatMap((i) => [i.topic ?? "", i.cause, i.resolution]),
        ]
      : []),
    ...(record.questProgress?.newlyCompleted.flatMap((q) => [q.id, q.title, q.chapter]) ?? []),
  ];
  return haystack.some((text) => text.toLowerCase().includes(needle));
}

function compareNewestFirst(a: PlayLogSessionRecord, b: PlayLogSessionRecord): number {
  const ta = a.endedAt ?? a.lastHeartbeatAt ?? a.startedAt;
  const tb = b.endedAt ?? b.lastHeartbeatAt ?? b.startedAt;
  if (ta !== tb) return tb.localeCompare(ta);
  return b.sessionId.localeCompare(a.sessionId);
}

export class PlayLogStore {
  private readonly baseDir: string;
  private readonly sessionEventsDir: string | null;
  private readonly explicitSessionEventsDir: boolean;
  private readonly inMemory: boolean;
  private readonly writeFileAtomic: AtomicWriteFn;
  private readonly memoryArchives = new Map<string, WorldPlayLogArchive>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private discoveredSessionsDirs = new Set<string>();

  constructor(options?: PlayLogStoreOptions) {
    this.baseDir = options?.baseDir?.trim() || resolveDefaultWorkspaceDir();
    this.explicitSessionEventsDir = options?.sessionEventsDir !== undefined;
    this.sessionEventsDir =
      options?.sessionEventsDir === undefined
        ? resolveDefaultSessionEventsDir()
        : options.sessionEventsDir;
    this.inMemory = options?.inMemory ?? false;
    this.writeFileAtomic = options?.writeFileAtomic ?? defaultAtomicWrite;
  }

  getSessionEventsDir(): string | null {
    return this.sessionEventsDir;
  }

  getArchivePath(world: WorldIdentity): string {
    return join(this.baseDir, computeWorkspaceId(world), "playlog.json");
  }

  private resolveCandidateEventDirs(overrideDir?: string | null): string[] {
    const dirs: string[] = [];
    const seen = new Set<string>();
    const pushDir = (d: string | null | undefined) => {
      if (!d || !d.trim()) return;
      const norm = resolve(d.trim());
      const key = process.platform === "win32" ? norm.toLowerCase() : norm;
      if (seen.has(key)) return;
      seen.add(key);
      dirs.push(norm);
    };

    if (this.explicitSessionEventsDir) {
      pushDir(this.sessionEventsDir);
      // Allow explicit dynamic override only when it is not null and caller explicitly passed a non-null dir.
      if (this.sessionEventsDir !== null && overrideDir) {
        pushDir(overrideDir);
      }
    } else {
      // Production mode (no env/option lock): merge Bridge-advertised sessionsDir with default dir.
      pushDir(overrideDir);
      for (const discovered of this.discoveredSessionsDirs) {
        pushDir(discovered);
      }
      pushDir(this.sessionEventsDir);
    }
    return dirs;
  }

  registerDiscoveredSessionsDir(dir: string | undefined): void {
    if (!dir || !dir.trim()) return;
    if (this.explicitSessionEventsDir && this.sessionEventsDir === null) return;
    this.discoveredSessionsDirs.add(resolve(dir.trim()));
  }

  private async withLock<T>(worldId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.locks.get(worldId) ?? Promise.resolve();
    const run = prev.then(
      () => fn(),
      () => fn()
    );
    this.locks.set(worldId, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(worldId) === run) {
        this.locks.delete(worldId);
      }
    }
  }

  private loadArchive(world: WorldIdentity): WorldPlayLogArchive {
    const worldId = computeWorkspaceId(world);
    if (this.inMemory) {
      const existing = this.memoryArchives.get(worldId);
      return existing ? structuredClone(existing) : createEmptyArchive(world, worldId);
    }
    const filePath = this.getArchivePath(world);
    if (!existsSync(filePath)) {
      return createEmptyArchive(world, worldId);
    }
    let rawText: string;
    try {
      rawText = readFileSync(filePath, "utf8");
    } catch (err) {
      throw new AdvisorError(
        "CORRUPT_DATA",
        `Failed to read play log archive at "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
        { reason: "corrupt_playlog_file", filePath, preservedOriginal: true }
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new AdvisorError(
        "CORRUPT_DATA",
        `Play log archive at "${filePath}" contains invalid JSON.`,
        { reason: "corrupt_playlog_file", filePath, preservedOriginal: true }
      );
    }
    return validateArchiveSchema(parsed, filePath);
  }

  private persistArchive(archive: WorldPlayLogArchive): void {
    if (this.inMemory) {
      this.memoryArchives.set(archive.worldId, structuredClone(archive));
      return;
    }
    const filePath = join(this.baseDir, archive.worldId, "playlog.json");
    this.writeFileAtomic(filePath, JSON.stringify(archive, null, 2) + "\n");
  }

  private readAllEventFiles(overrideDir?: string | null): BridgeSessionEventFile[] {
    const dirs = this.resolveCandidateEventDirs(overrideDir);
    const bySession = new Map<string, BridgeSessionEventFile>();
    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.startsWith("session-") || !file.endsWith(".json")) continue;
        const fullPath = join(dir, file);
        try {
          const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as unknown;
          if (!isPlainObject(parsed)) continue;
          if (parsed.schemaVersion !== 1) continue;
          if (typeof parsed.sessionId !== "string" || !parsed.sessionId.trim()) continue;
          if (parsed.status !== "active" && parsed.status !== "ended_normal") continue;
          if (typeof parsed.startedAt !== "string" || !parsed.startedAt.trim()) continue;
          const event = parsed as unknown as BridgeSessionEventFile;
          const prev = bySession.get(event.sessionId);
          // Prefer openedToLan or ended_normal over stale active if duplicates appear across dirs.
          if (!prev) {
            bySession.set(event.sessionId, event);
          } else if (
            (event.openedToLan === true && prev.openedToLan !== true) ||
            (event.status === "ended_normal" && prev.status !== "ended_normal")
          ) {
            bySession.set(event.sessionId, event);
          }
        } catch {
          // Ignore unreadable or partially written event files without crashing.
        }
      }
    }
    return [...bySession.values()];
  }

  private readMatchingEventFiles(worldId: string, overrideDir?: string | null): BridgeSessionEventFile[] {
    return this.readAllEventFiles(overrideDir).filter((event) => resolveEventWorldId(event) === worldId);
  }

  /**
   * Resolves a verified WorldIdentity for offline read/finalize flows by checking
   * existing playlog.json archives first, then matching ended_normal session events.
   */
  resolveKnownWorldById(worldId: string, overrideSessionsDir?: string | null): WorldIdentity | null {
    const trimmed = worldId.trim();
    if (!trimmed) return null;

    if (this.inMemory) {
      const mem = this.memoryArchives.get(trimmed);
      if (mem) return worldIdentityFromArchive(mem);
    } else {
      const filePath = join(this.baseDir, trimmed, "playlog.json");
      if (existsSync(filePath)) {
        const rawText = readFileSync(filePath, "utf8");
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw new AdvisorError(
            "CORRUPT_DATA",
            `Play log archive at "${filePath}" contains invalid JSON.`,
            { reason: "corrupt_playlog_file", filePath, preservedOriginal: true }
          );
        }
        const archive = validateArchiveSchema(parsed, filePath);
        return worldIdentityFromArchive(archive);
      }
    }

    const matching = this.readMatchingEventFiles(trimmed, overrideSessionsDir).find(
      (ev) => ev.status === "ended_normal" && ev.openedToLan !== true && ev.instancePath && ev.savePath
    );
    if (matching && matching.instancePath && matching.savePath) {
      const fp = matching.saveFingerprint?.trim() || computeSaveFingerprint(matching.savePath);
      return {
        instancePath: matching.instancePath,
        savePath: matching.savePath,
        displayName: matching.displayName ?? matching.saveFolder ?? trimmed,
        ...(fp ? { saveFingerprint: fp } : {}),
        isSingleplayer: true,
        openToLan: false,
      };
    }

    return null;
  }

  private applyEventToArchive(
    archive: WorldPlayLogArchive,
    event: BridgeSessionEventFile,
    activeSessionId: string | undefined,
    mode: "live_verify" | "background_poll"
  ): { changed: boolean; newlyPending: PlayLogSessionRecord | null } {
    const sessionId = event.sessionId.trim();
    const existing = archive.sessions.find((s) => s.sessionId === sessionId);

    // P2 #1: Retire an already-archived private session when it transitions to LAN.
    if (event.openedToLan === true) {
      if (!existing || existing.status === "saved" || existing.status === "skipped") {
        return { changed: false, newlyPending: null };
      }
      existing.status = "skipped";
      existing.skipReason = "opened_to_lan";
      existing.summary = undefined;
      existing.completedItems = [];
      existing.issuesResolved = [];
      existing.openIssues = [];
      existing.nextSteps = [];
      existing.worldArchiveMarkdownLine = undefined;
      delete existing.draftNotes;
      delete existing.exitKind;
      existing.endTimeUncertain = false;
      return { changed: true, newlyPending: null };
    }

    // Strict idempotent dedup: never reopen or overwrite saved or skipped sessions.
    if (existing && (existing.status === "saved" || existing.status === "skipped")) {
      return { changed: false, newlyPending: null };
    }

    const timingPolicy: PlayLogTimingPolicy = event.timingPolicy ?? DEFAULT_TIMING_POLICY;
    const qp = normalizeQuestProgress(event.questProgress);
    const wallSeconds =
      typeof event.wallDurationSeconds === "number" && Number.isFinite(event.wallDurationSeconds)
        ? Math.max(0, Math.round(event.wallDurationSeconds))
        : null;
    const activeSeconds =
      typeof event.activePlaySeconds === "number" && Number.isFinite(event.activePlaySeconds)
        ? Math.max(0, Math.round(event.activePlaySeconds))
        : null;
    const pausedSeconds =
      typeof event.pausedSeconds === "number" && Number.isFinite(event.pausedSeconds)
        ? Math.max(0, Math.round(event.pausedSeconds))
        : null;

    if (event.status === "ended_normal") {
      const endedAt =
        typeof event.endedAt === "string" && event.endedAt.trim().length > 0
          ? event.endedAt.trim()
          : event.lastHeartbeatAt ?? new Date().toISOString();
      const endTimeUncertain = !(typeof event.endedAt === "string" && event.endedAt.trim().length > 0);
      if (existing) {
        const wasPending = existing.status === "pending_summary";
        const prevJson = JSON.stringify(existing);
        existing.status = "pending_summary";
        existing.exitKind = "normal_exit";
        existing.endTimeUncertain = endTimeUncertain;
        existing.startedAt = event.startedAt;
        if (event.lastHeartbeatAt) existing.lastHeartbeatAt = event.lastHeartbeatAt;
        existing.endedAt = endedAt;
        existing.timingPolicy = timingPolicy;
        if (wallSeconds !== null) existing.wallDurationSeconds = wallSeconds;
        if (activeSeconds !== null) existing.activePlaySeconds = activeSeconds;
        if (pausedSeconds !== null) existing.pausedSeconds = pausedSeconds;
        if (typeof event.serverTicksElapsed === "number") {
          existing.serverTicksElapsed = event.serverTicksElapsed;
        }
        if (typeof event.dataRevision === "number") existing.dataRevision = event.dataRevision;
        if (qp) existing.questProgress = qp;
        const changed = JSON.stringify(existing) !== prevJson;
        return {
          changed,
          newlyPending: !wasPending ? structuredClone(existing) : null,
        };
      }

      const created: PlayLogSessionRecord = {
        sessionId,
        worldId: archive.worldId,
        status: "pending_summary",
        exitKind: "normal_exit",
        endTimeUncertain,
        startedAt: event.startedAt,
        ...(event.lastHeartbeatAt ? { lastHeartbeatAt: event.lastHeartbeatAt } : {}),
        endedAt,
        timingPolicy,
        wallDurationSeconds: wallSeconds,
        activePlaySeconds: activeSeconds,
        pausedSeconds,
        ...(typeof event.serverTicksElapsed === "number"
          ? { serverTicksElapsed: event.serverTicksElapsed }
          : {}),
        ...(typeof event.dataRevision === "number" ? { dataRevision: event.dataRevision } : {}),
        ...(qp ? { questProgress: qp } : {}),
        completedItems: [],
        issuesResolved: [],
        openIssues: [],
        nextSteps: [],
      };
      archive.sessions.push(created);
      return { changed: true, newlyPending: structuredClone(created) };
    }

    // Active event handling:
    // In background_poll mode we NEVER infer abnormal_exit for another active session,
    // because the cached sessionId may be stale while the player already launched a new session.
    if (mode === "background_poll") {
      return { changed: false, newlyPending: null };
    }

    const isCurrentActive = activeSessionId !== undefined && sessionId === activeSessionId;
    if (isCurrentActive) {
      if (existing) {
        // Never downgrade a confirmed normal_exit pending_summary back to active on stale replay.
        if (existing.status === "pending_summary" && existing.exitKind === "normal_exit") {
          return { changed: false, newlyPending: null };
        }
        const prevJson = JSON.stringify(existing);
        // Self-heal if a session was mistakenly marked abnormal_exit before live_verify confirmed it active.
        existing.status = "active";
        delete existing.exitKind;
        existing.endTimeUncertain = false;
        existing.endedAt = null;
        existing.startedAt = event.startedAt;
        if (event.lastHeartbeatAt) existing.lastHeartbeatAt = event.lastHeartbeatAt;
        existing.timingPolicy = timingPolicy;
        if (wallSeconds !== null) existing.wallDurationSeconds = wallSeconds;
        if (activeSeconds !== null) existing.activePlaySeconds = activeSeconds;
        if (pausedSeconds !== null) existing.pausedSeconds = pausedSeconds;
        if (typeof event.serverTicksElapsed === "number") {
          existing.serverTicksElapsed = event.serverTicksElapsed;
        }
        if (typeof event.dataRevision === "number") existing.dataRevision = event.dataRevision;
        if (qp) existing.questProgress = qp;
        return { changed: JSON.stringify(existing) !== prevJson, newlyPending: null };
      }

      archive.sessions.push({
        sessionId,
        worldId: archive.worldId,
        status: "active",
        endTimeUncertain: false,
        startedAt: event.startedAt,
        ...(event.lastHeartbeatAt ? { lastHeartbeatAt: event.lastHeartbeatAt } : {}),
        endedAt: null,
        timingPolicy,
        wallDurationSeconds: wallSeconds,
        activePlaySeconds: activeSeconds,
        pausedSeconds,
        ...(typeof event.serverTicksElapsed === "number"
          ? { serverTicksElapsed: event.serverTicksElapsed }
          : {}),
        ...(typeof event.dataRevision === "number" ? { dataRevision: event.dataRevision } : {}),
        ...(qp ? { questProgress: qp } : {}),
        completedItems: [],
        issuesResolved: [],
        openIssues: [],
        nextSteps: [],
      });
      return { changed: true, newlyPending: null };
    }

    // Stale active event for a DIFFERENT sessionId (live_verify confirmed another session is now active).
    if (existing) {
      if (existing.status === "pending_summary") {
        if (existing.exitKind === "normal_exit") {
          return { changed: false, newlyPending: null };
        }
        const prevJson = JSON.stringify(existing);
        if (event.lastHeartbeatAt && (!existing.lastHeartbeatAt || event.lastHeartbeatAt > existing.lastHeartbeatAt)) {
          existing.lastHeartbeatAt = event.lastHeartbeatAt;
        }
        if (wallSeconds !== null && (existing.wallDurationSeconds === null || wallSeconds > existing.wallDurationSeconds)) {
          existing.wallDurationSeconds = wallSeconds;
        }
        if (activeSeconds !== null && (existing.activePlaySeconds === null || activeSeconds > existing.activePlaySeconds)) {
          existing.activePlaySeconds = activeSeconds;
        }
        if (pausedSeconds !== null && (existing.pausedSeconds === null || pausedSeconds > existing.pausedSeconds)) {
          existing.pausedSeconds = pausedSeconds;
        }
        if (qp) existing.questProgress = qp;
        return { changed: JSON.stringify(existing) !== prevJson, newlyPending: null };
      }

      existing.status = "pending_summary";
      existing.exitKind = "abnormal_exit";
      existing.endTimeUncertain = true;
      existing.endedAt = null;
      if (event.lastHeartbeatAt) existing.lastHeartbeatAt = event.lastHeartbeatAt;
      if (wallSeconds !== null) existing.wallDurationSeconds = wallSeconds;
      if (activeSeconds !== null) existing.activePlaySeconds = activeSeconds;
      if (pausedSeconds !== null) existing.pausedSeconds = pausedSeconds;
      if (qp) existing.questProgress = qp;
      return { changed: true, newlyPending: structuredClone(existing) };
    }

    const abnormal: PlayLogSessionRecord = {
      sessionId,
      worldId: archive.worldId,
      status: "pending_summary",
      exitKind: "abnormal_exit",
      endTimeUncertain: true,
      startedAt: event.startedAt,
      ...(event.lastHeartbeatAt ? { lastHeartbeatAt: event.lastHeartbeatAt } : {}),
      endedAt: null,
      timingPolicy,
      wallDurationSeconds: wallSeconds,
      activePlaySeconds: activeSeconds,
      pausedSeconds,
      ...(typeof event.serverTicksElapsed === "number"
        ? { serverTicksElapsed: event.serverTicksElapsed }
        : {}),
      ...(typeof event.dataRevision === "number" ? { dataRevision: event.dataRevision } : {}),
      ...(qp ? { questProgress: qp } : {}),
      completedItems: [],
      issuesResolved: [],
      openIssues: [],
      nextSteps: [],
    };
    archive.sessions.push(abnormal);
    return { changed: true, newlyPending: structuredClone(abnormal) };
  }

  /**
   * Background polling mode: ingests ONLY confirmed `ended_normal` and `openedToLan` events.
   * Never marks any `active` session as `abnormal_exit`, preventing premature finalization
   * when a new session starts before the next live `pack_get_profile`.
   */
  async pollEndedSessionEvents(
    world: WorldIdentity,
    options?: { overrideSessionEventsDir?: string | null; nowIso?: string }
  ): Promise<{ summary: PlayLogProfileSummary; newlyPending: PlayLogSessionRecord[] }> {
    return this.syncWorldSession(world, undefined, {
      mode: "background_poll",
      overrideSessionEventsDir: options?.overrideSessionEventsDir,
      nowIso: options?.nowIso,
    });
  }

  async syncWorldSession(
    world: WorldIdentity,
    activeSessionId?: string,
    options?: {
      dataRevision?: number;
      liveSession?: PlayLogLiveSessionInfo;
      nowIso?: string;
      mode?: "live_verify" | "background_poll";
      overrideSessionEventsDir?: string | null;
    }
  ): Promise<{ summary: PlayLogProfileSummary; newlyPending: PlayLogSessionRecord[] }> {
    const mode = options?.mode ?? (activeSessionId ? "live_verify" : "background_poll");
    if (options?.liveSession?.sessionsDir) {
      this.registerDiscoveredSessionsDir(options.liveSession.sessionsDir);
    }
    const overrideDir = options?.overrideSessionEventsDir ?? options?.liveSession?.sessionsDir;
    const worldId = computeWorkspaceId(world);

    return this.withLock(worldId, () => {
      const archive = this.loadArchive(world);
      const nowIso = options?.nowIso ?? new Date().toISOString();
      let changed = false;
      const newlyPending: PlayLogSessionRecord[] = [];

      // 1. Ingest Bridge session event files matching this worldId ONLY.
      const events = this.readMatchingEventFiles(worldId, overrideDir);
      for (const event of events) {
        const res = this.applyEventToArchive(archive, event, activeSessionId, mode);
        if (res.changed) changed = true;
        if (res.newlyPending) newlyPending.push(res.newlyPending);
      }

      if (mode === "live_verify" && activeSessionId) {
        // 2. Any leftover active session in archive with a different sessionId exited abnormally.
        for (const rec of archive.sessions) {
          if (rec.status === "active" && rec.sessionId !== activeSessionId) {
            rec.status = "pending_summary";
            rec.exitKind = "abnormal_exit";
            rec.endTimeUncertain = true;
            rec.endedAt = null;
            changed = true;
            newlyPending.push(structuredClone(rec));
          }
        }

        // 3. Ensure current activeSessionId exists as active (self-healing abnormal_exit if needed).
        let active = archive.sessions.find((s) => s.sessionId === activeSessionId);
        if (!active) {
          active = {
            sessionId: activeSessionId,
            worldId,
            status: "active",
            endTimeUncertain: false,
            startedAt: options?.liveSession?.startedAt ?? nowIso,
            lastHeartbeatAt: nowIso,
            endedAt: null,
            timingPolicy: options?.liveSession?.timingPolicy ?? DEFAULT_TIMING_POLICY,
            wallDurationSeconds: options?.liveSession?.wallDurationSeconds ?? 0,
            activePlaySeconds: options?.liveSession?.activePlaySeconds ?? 0,
            pausedSeconds: options?.liveSession?.pausedSeconds ?? 0,
            ...(options?.dataRevision !== undefined ? { dataRevision: options.dataRevision } : {}),
            completedItems: [],
            issuesResolved: [],
            openIssues: [],
            nextSteps: [],
          };
          archive.sessions.push(active);
          changed = true;
        } else if (active.status === "active") {
          const prevJson = JSON.stringify(active);
          if (options?.liveSession) {
            active.startedAt = options.liveSession.startedAt;
            active.timingPolicy = options.liveSession.timingPolicy;
            active.wallDurationSeconds = options.liveSession.wallDurationSeconds;
            active.activePlaySeconds = options.liveSession.activePlaySeconds;
            active.pausedSeconds = options.liveSession.pausedSeconds;
          }
          if (options?.dataRevision !== undefined) {
            active.dataRevision = options.dataRevision;
          }
          if (JSON.stringify(active) !== prevJson) {
            changed = true;
          }
        }
      }

      if (changed) {
        archive.instancePath = world.instancePath;
        archive.savePath = world.savePath;
        archive.displayName = world.displayName;
        if (world.saveFingerprint) archive.saveFingerprint = world.saveFingerprint;
        archive.revision += 1;
        archive.updatedAt = nowIso;
        this.persistArchive(archive);
      }

      return {
        summary: buildProfileSummary(archive),
        newlyPending,
      };
    });
  }

  async ingestEvent(
    world: WorldIdentity,
    event: BridgeSessionEventFile,
    activeSessionId?: string
  ): Promise<{ changed: boolean; newlyPending: PlayLogSessionRecord | null }> {
    const worldId = computeWorkspaceId(world);
    const eventWorldId = resolveEventWorldId(event);
    if (eventWorldId !== null && eventWorldId !== worldId) {
      return { changed: false, newlyPending: null };
    }
    const mode = activeSessionId ? "live_verify" : "background_poll";
    return this.withLock(worldId, () => {
      const archive = this.loadArchive(world);
      const res = this.applyEventToArchive(archive, event, activeSessionId, mode);
      if (res.changed) {
        archive.instancePath = world.instancePath;
        archive.savePath = world.savePath;
        archive.displayName = world.displayName;
        if (world.saveFingerprint) archive.saveFingerprint = world.saveFingerprint;
        archive.revision += 1;
        archive.updatedAt = new Date().toISOString();
        this.persistArchive(archive);
      }
      return res;
    });
  }

  async list(world: WorldIdentity, input?: PlayLogListInput, offlineMode = false): Promise<PlayLogListResult> {
    const worldId = computeWorkspaceId(world);
    return this.withLock(worldId, () => {
      const archive = this.loadArchive(world);
      const statusFilter = input?.status ?? "all";
      const query = input?.query?.trim().toLowerCase();
      const order = input?.order ?? "newest_first";
      const limit = input?.limit ?? 50;

      const activeSession = archive.sessions.find((s) => s.status === "active") ?? null;
      const pendingSummaries = archive.sessions
        .filter((s) => s.status === "pending_summary")
        .sort(compareNewestFirst);
      const totalSavedCount = archive.sessions.filter((s) => s.status === "saved").length;
      const skippedCount = archive.sessions.filter((s) => s.status === "skipped").length;

      let entries = archive.sessions.filter((s) => {
        if (statusFilter === "all") return s.status !== "skipped";
        return s.status === statusFilter;
      });
      if (query && query.length > 0) {
        entries = entries.filter((s) => matchesSearch(s, query));
      }
      entries.sort((a, b) =>
        order === "oldest_first" ? -compareNewestFirst(a, b) : compareNewestFirst(a, b)
      );
      entries = entries.slice(0, limit);

      return {
        worldId,
        revision: archive.revision,
        timingPolicy: DEFAULT_TIMING_POLICY,
        activeSession: activeSession ? structuredClone(activeSession) : null,
        pendingSummaries: structuredClone(pendingSummaries),
        entries: structuredClone(entries),
        totalSavedCount,
        skippedCount,
        ...(offlineMode ? { offlineMode: true } : {}),
      };
    });
  }

  async recordActiveNote(
    world: WorldIdentity,
    activeSessionId: string,
    input: PlayLogEditInput
  ): Promise<PlayLogEditResult> {
    assertPlayLogContentSafe({
      summary: input.summary,
      completedItems: input.completedItems,
      issuesResolved: input.issuesResolved,
      openIssues: input.openIssues,
      nextSteps: input.nextSteps,
      questProgress: input.questProgress,
    });
    const worldId = computeWorkspaceId(world);
    return this.withLock(worldId, () => {
      const archive = this.loadArchive(world);
      if (input.expectedRevision !== undefined && input.expectedRevision !== archive.revision) {
        throw new AdvisorError(
          "CONFLICT",
          `Play log revision mismatch: expected ${input.expectedRevision}, actual ${archive.revision}.`,
          { expectedRevision: input.expectedRevision, actualRevision: archive.revision }
        );
      }
      const nowIso = new Date().toISOString();
      let rec = archive.sessions.find((s) => s.sessionId === activeSessionId);
      if (!rec) {
        rec = {
          sessionId: activeSessionId,
          worldId,
          status: "active",
          endTimeUncertain: false,
          startedAt: nowIso,
          lastHeartbeatAt: nowIso,
          endedAt: null,
          timingPolicy: DEFAULT_TIMING_POLICY,
          wallDurationSeconds: 0,
          activePlaySeconds: 0,
          pausedSeconds: 0,
          completedItems: [],
          issuesResolved: [],
          openIssues: [],
          nextSteps: [],
        };
        archive.sessions.push(rec);
      }
      if (rec.status !== "active") {
        throw new AdvisorError(
          "CONFLICT",
          `Session "${activeSessionId}" is no longer active (status=${rec.status}); cannot append live notes.`
        );
      }

      const mode = input.mode ?? "append";
      const prev: PlayLogDraftNotes = rec.draftNotes ?? {
        completedItems: [],
        issuesResolved: [],
        openIssues: [],
        nextSteps: [],
      };
      const completedItems =
        input.completedItems === undefined
          ? prev.completedItems
          : mode === "replace"
            ? dedupeStrings(input.completedItems)
            : dedupeStrings([...prev.completedItems, ...input.completedItems]);
      const issuesResolved =
        input.issuesResolved === undefined
          ? prev.issuesResolved
          : mode === "replace"
            ? dedupeIssues(input.issuesResolved)
            : dedupeIssues([...prev.issuesResolved, ...input.issuesResolved]);
      const openIssues =
        input.openIssues === undefined
          ? prev.openIssues
          : mode === "replace"
            ? dedupeStrings(input.openIssues)
            : dedupeStrings([...prev.openIssues, ...input.openIssues]);
      const nextSteps =
        input.nextSteps === undefined
          ? prev.nextSteps
          : mode === "replace"
            ? dedupeStrings(input.nextSteps)
            : dedupeStrings([...prev.nextSteps, ...input.nextSteps]);

      rec.draftNotes = {
        completedItems,
        issuesResolved,
        openIssues,
        nextSteps,
        updatedAt: nowIso,
      };
      if (input.summary !== undefined && input.summary.trim().length > 0) {
        rec.summary = input.summary.trim();
      }
      if (input.questProgress !== undefined) {
        const qp = normalizeQuestProgress(input.questProgress);
        if (qp) rec.questProgress = qp;
      }

      archive.instancePath = world.instancePath;
      archive.savePath = world.savePath;
      archive.displayName = world.displayName;
      if (world.saveFingerprint) archive.saveFingerprint = world.saveFingerprint;
      archive.revision += 1;
      archive.updatedAt = nowIso;
      this.persistArchive(archive);

      return {
        worldId,
        revision: archive.revision,
        action: "note",
        duplicate: false,
        session: structuredClone(rec),
      };
    });
  }

  async saveSummary(
    world: WorldIdentity,
    input: PlayLogEditInput,
    fallbackQuestProgress?: PlayLogQuestProgress,
    offlineMode = false
  ): Promise<PlayLogEditResult> {
    assertPlayLogContentSafe({
      summary: input.summary,
      completedItems: input.completedItems,
      issuesResolved: input.issuesResolved,
      openIssues: input.openIssues,
      nextSteps: input.nextSteps,
      questProgress: input.questProgress,
    });
    const worldId = computeWorkspaceId(world);
    return this.withLock(worldId, () => {
      const archive = this.loadArchive(world);
      if (input.expectedRevision !== undefined && input.expectedRevision !== archive.revision) {
        throw new AdvisorError(
          "CONFLICT",
          `Play log revision mismatch: expected ${input.expectedRevision}, actual ${archive.revision}.`,
          { expectedRevision: input.expectedRevision, actualRevision: archive.revision }
        );
      }

      let targetId = input.targetSessionId?.trim();
      if (!targetId) {
        const pending = archive.sessions.filter((s) => s.status === "pending_summary");
        if (pending.length === 1) {
          targetId = pending[0]!.sessionId;
        } else if (pending.length === 0) {
          throw new AdvisorError(
            "NOT_FOUND",
            "No pending ended session found to summarize. Wait until exiting the world or specify targetSessionId."
          );
        } else {
          throw new AdvisorError(
            "INVALID_ARGUMENT",
            `Multiple pending sessions found (${pending.map((p) => p.sessionId).join(", ")}); specify targetSessionId.`
          );
        }
      }

      const rec = archive.sessions.find((s) => s.sessionId === targetId);
      if (!rec) {
        throw new AdvisorError(
          "NOT_FOUND",
          `Session "${targetId}" was not found in active world "${worldId}".`
        );
      }

      if (rec.status === "active") {
        throw new AdvisorError(
          "CONFLICT",
          `Session "${targetId}" is still active and has not ended. Use action="note" during play and save_summary after exiting the world.`
        );
      }
      if (rec.status === "skipped" && !input.overwriteExisting) {
        throw new AdvisorError(
          "CONFLICT",
          `Session "${targetId}" was marked skipped ("${rec.skipReason ?? "user_do_not_record"}").`
        );
      }
      if (rec.status === "saved" && !input.overwriteExisting) {
        return {
          worldId,
          revision: archive.revision,
          action: "save_summary",
          duplicate: true,
          session: structuredClone(rec),
          ...(rec.worldArchiveMarkdownLine
            ? { worldArchiveMarkdownLine: rec.worldArchiveMarkdownLine }
            : {}),
          ...(offlineMode ? { offlineMode: true } : {}),
        };
      }

      const draft = rec.draftNotes;
      const nowIso = new Date().toISOString();
      const summary = input.summary?.trim() || rec.summary?.trim() || undefined;
      const completedItems =
        input.completedItems !== undefined
          ? dedupeStrings(input.completedItems)
          : dedupeStrings(draft?.completedItems ?? rec.completedItems);
      const issuesResolved =
        input.issuesResolved !== undefined
          ? dedupeIssues(input.issuesResolved)
          : dedupeIssues(draft?.issuesResolved ?? rec.issuesResolved);
      const openIssues =
        input.openIssues !== undefined
          ? dedupeStrings(input.openIssues)
          : dedupeStrings(draft?.openIssues ?? rec.openIssues);
      const nextSteps =
        input.nextSteps !== undefined
          ? dedupeStrings(input.nextSteps)
          : dedupeStrings(draft?.nextSteps ?? rec.nextSteps);
      const questProgress =
        (input.questProgress ? normalizeQuestProgress(input.questProgress) : undefined) ??
        (rec.questProgress ? normalizeQuestProgress(rec.questProgress) : undefined) ??
        fallbackQuestProgress;

      rec.status = "saved";
      rec.summary = summary;
      rec.completedItems = completedItems;
      rec.issuesResolved = issuesResolved;
      rec.openIssues = openIssues;
      rec.nextSteps = nextSteps;
      if (questProgress) rec.questProgress = questProgress;
      rec.savedAt = nowIso;
      delete rec.skipReason;
      rec.worldArchiveMarkdownLine = formatPlayLogWorldMarkdownLine(rec);

      archive.instancePath = world.instancePath;
      archive.savePath = world.savePath;
      archive.displayName = world.displayName;
      if (world.saveFingerprint) archive.saveFingerprint = world.saveFingerprint;
      archive.revision += 1;
      archive.updatedAt = nowIso;
      this.persistArchive(archive);

      return {
        worldId,
        revision: archive.revision,
        action: "save_summary",
        duplicate: false,
        session: structuredClone(rec),
        worldArchiveMarkdownLine: rec.worldArchiveMarkdownLine,
        ...(offlineMode ? { offlineMode: true } : {}),
      };
    });
  }

  async skipSession(
    world: WorldIdentity,
    activeSessionId: string | undefined,
    input: PlayLogEditInput,
    offlineMode = false
  ): Promise<PlayLogEditResult> {
    const worldId = computeWorkspaceId(world);
    return this.withLock(worldId, () => {
      const archive = this.loadArchive(world);
      if (input.expectedRevision !== undefined && input.expectedRevision !== archive.revision) {
        throw new AdvisorError(
          "CONFLICT",
          `Play log revision mismatch: expected ${input.expectedRevision}, actual ${archive.revision}.`,
          { expectedRevision: input.expectedRevision, actualRevision: archive.revision }
        );
      }

      const explicitTarget = input.targetSessionId?.trim();
      let targetId: string;
      if (explicitTarget) {
        targetId = explicitTarget;
      } else if (activeSessionId) {
        // Explicit contract: omitting targetSessionId while in an active session ALWAYS targets
        // the current active session so prior pending summaries are never accidentally cleared.
        targetId = activeSessionId;
      } else {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          "targetSessionId is required when skipping a session while offline."
        );
      }

      let rec = archive.sessions.find((s) => s.sessionId === targetId);
      const nowIso = new Date().toISOString();
      if (!rec) {
        if (explicitTarget && targetId !== activeSessionId) {
          throw new AdvisorError(
            "NOT_FOUND",
            `Session "${targetId}" was not found in active world "${worldId}".`
          );
        }
        rec = {
          sessionId: targetId,
          worldId,
          status: "skipped",
          endTimeUncertain: false,
          startedAt: nowIso,
          endedAt: null,
          timingPolicy: DEFAULT_TIMING_POLICY,
          wallDurationSeconds: null,
          activePlaySeconds: null,
          pausedSeconds: null,
          completedItems: [],
          issuesResolved: [],
          openIssues: [],
          nextSteps: [],
          skipReason: input.reason?.trim() || "user_do_not_record",
        };
        archive.sessions.push(rec);
      } else {
        if (offlineMode && rec.status === "active") {
          throw new AdvisorError(
            "CONFLICT",
            `Session "${targetId}" is still active; cannot skip it while Bridge is offline.`
          );
        }
        if (rec.status === "saved" && !input.overwriteExisting) {
          throw new AdvisorError(
            "CONFLICT",
            `Session "${targetId}" is already saved. Pass overwriteExisting=true to explicitly clear it.`
          );
        }
        if (rec.status === "skipped") {
          return {
            worldId,
            revision: archive.revision,
            action: "skip",
            duplicate: true,
            session: structuredClone(rec),
            ...(offlineMode ? { offlineMode: true } : {}),
          };
        }
        rec.status = "skipped";
        rec.skipReason = input.reason?.trim() || "user_do_not_record";
        rec.summary = undefined;
        rec.completedItems = [];
        rec.issuesResolved = [];
        rec.openIssues = [];
        rec.nextSteps = [];
        rec.worldArchiveMarkdownLine = undefined;
        delete rec.draftNotes;
      }

      archive.instancePath = world.instancePath;
      archive.savePath = world.savePath;
      archive.displayName = world.displayName;
      if (world.saveFingerprint) archive.saveFingerprint = world.saveFingerprint;
      archive.revision += 1;
      archive.updatedAt = nowIso;
      this.persistArchive(archive);

      return {
        worldId,
        revision: archive.revision,
        action: "skip",
        duplicate: false,
        session: structuredClone(rec),
        ...(offlineMode ? { offlineMode: true } : {}),
      };
    });
  }
}

function buildProfileSummary(archive: WorldPlayLogArchive): PlayLogProfileSummary {
  const pending = archive.sessions
    .filter((s) => s.status === "pending_summary")
    .sort(compareNewestFirst);
  const saved = archive.sessions
    .filter((s) => s.status === "saved")
    .sort(compareNewestFirst);
  const latestSaved = saved[0];
  return {
    pendingSummaryCount: pending.length,
    pendingSessionIds: pending.map((p) => p.sessionId),
    ...(latestSaved ? { latestSavedSessionId: latestSaved.sessionId } : {}),
    ...(latestSaved?.savedAt ? { latestSavedAt: latestSaved.savedAt } : {}),
  };
}
