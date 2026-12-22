import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectService } from "../projects/project-service.ts";
import type { ManagerRegistry } from "../registry/manager-registry.ts";
import type { SessionIndexRecord } from "../registry/types.ts";

const SCHEDULE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_SCHEDULE_JSON_BYTES = 256 * 1024;
const MAX_HISTORY_JSON_BYTES = 256 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;
const PROJECT_SUBAGENTS_SEGMENTS = [".pi", "subagents", "schedules"] as const;

/** schedule 扫描时跳过的原因类别. */
export type ScheduleSkipReason =
  | "symlink"
  | "corrupted"
  | "invalid"
  | "not_session_only"
  | "project_not_authorized"
  | "project_mismatch"
  | "cwd_mismatch"
  | "owner_file_missing"
  | "owner_file_invalid"
  | "owner_not_registered"
  | "owner_ambiguous"
  | "owner_corrupt"
  | "session_cwd_mismatch"
  | "session_project_mismatch"
  | "completed"
  | "paused";

/** 扫描时跳过的 schedule 或项目诊断, 不包含正文. */
export interface ScheduleScanIssue {
  projectAlias?: string;
  scheduleId?: string;
  reason: ScheduleSkipReason;
}

/** schedule 历史中的单次 run 摘要. */
export interface ScheduleRunSummary {
  id?: string;
  state: string;
  plannedAt?: string;
  completedAt?: string;
  asyncId?: string;
  asyncDir?: string;
}

/** 已核对项目、cwd、登记会话和真实文件的原生 sessionOnly schedule. */
export interface DiscoveredSchedule {
  scheduleKey: string;
  scheduleId: string;
  name: string;
  projectAlias: string;
  projectPath: string;
  scheduleDirectory: string;
  scheduleFile: string;
  sessionId: string;
  ownerSessionFile: string;
  triggerKind: "once" | "interval" | "calendar";
  paused: boolean;
  catchUp: "none" | "latest";
  nextRunAt?: string;
  nextRunAtMs?: number;
  activeRunId?: string;
  historyReadable: boolean;
  runs: ScheduleRunSummary[];
  hasUnfinishedRun: boolean;
  occurrenceTerminal?: boolean;
  occurrenceCompletedAt?: string;
  occurrenceTerminalState?: string;
}

/** 扫描结果. */
export interface ScheduleDiscoveryResult {
  schedules: DiscoveredSchedule[];
  issues: ScheduleScanIssue[];
}

/**
 * 扫描已授权项目中有效的原生 pi-subagents sessionOnly schedule.
 *
 * 只读取本机项目目录内非软链接的 schedule.json/history.json, 逐项核对项目授权、
 * 真实 cwd、registry 登记会话、session 文件真实路径与 header id; 任何不一致都跳过.
 *
 * @param options 项目服务、registry 与当前时间.
 * @returns 有效 schedule 列表与跳过诊断.
 */
export async function discoverSessionOnlySchedules(options: {
  projectService: ProjectService;
  registry: ManagerRegistry;
  now: number;
}): Promise<ScheduleDiscoveryResult> {
  const schedules: DiscoveredSchedule[] = [];
  const issues: ScheduleScanIssue[] = [];
  const { projects } = await options.projectService.list();
  const snapshot = await options.registry.readSnapshot();
  const normalizedSessions = Object.values(snapshot.sessions);

  for (const [alias] of projects) {
    let projectPath: string;
    try {
      projectPath = (await options.projectService.resolve(alias)).path;
    } catch {
      issues.push({ projectAlias: alias, reason: "project_not_authorized" });
      continue;
    }
    const rootResult = await resolveScheduleRoot(projectPath);
    if (rootResult.kind === "none") {
      continue;
    }
    if (rootResult.kind === "issue") {
      issues.push({ projectAlias: alias, reason: rootResult.reason });
      continue;
    }
    let entries;
    try {
      entries = await readdir(rootResult.path, { withFileTypes: true });
    } catch {
      issues.push({ projectAlias: alias, reason: "corrupted" });
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        issues.push({
          projectAlias: alias,
          ...(SCHEDULE_ID_PATTERN.test(entry.name) ? { scheduleId: entry.name } : {}),
          reason: "symlink",
        });
        continue;
      }
      if (!entry.isDirectory()) {
        continue;
      }
      if (!SCHEDULE_ID_PATTERN.test(entry.name)) {
        issues.push({ projectAlias: alias, scheduleId: entry.name.slice(0, 64), reason: "invalid" });
        continue;
      }
      const parsed = await inspectScheduleDirectory({
        projectAlias: alias,
        projectPath,
        scheduleRoot: rootResult.path,
        scheduleId: entry.name,
        sessions: normalizedSessions,
        now: options.now,
      });
      if (parsed.kind === "issue") {
        issues.push({ projectAlias: alias, scheduleId: entry.name, reason: parsed.reason });
      } else {
        schedules.push(parsed.schedule);
      }
    }
  }
  return { schedules, issues };
}

type RootResult =
  | { kind: "none" }
  | { kind: "issue"; reason: ScheduleSkipReason }
  | { kind: "path"; path: string };

/**
 * 逐级核对项目内 .pi/subagents/schedules 目录不是符号链接且未越界.
 *
 * @param projectPath 规范化项目真实路径.
 * @returns schedules 根目录或跳过原因.
 */
async function resolveScheduleRoot(projectPath: string): Promise<RootResult> {
  let current = projectPath;
  for (const segment of PROJECT_SUBAGENTS_SEGMENTS) {
    current = join(current, segment);
    let entryStat;
    try {
      entryStat = await lstat(current);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return { kind: "none" };
      }
      return { kind: "issue", reason: "corrupted" };
    }
    if (entryStat.isSymbolicLink()) {
      return { kind: "issue", reason: "symlink" };
    }
    if (!entryStat.isDirectory()) {
      return { kind: "none" };
    }
    try {
      const real = await realpath(current);
      if (!samePath(real, current)) {
        return { kind: "issue", reason: "symlink" };
      }
    } catch {
      return { kind: "issue", reason: "corrupted" };
    }
  }
  return { kind: "path", path: current };
}

async function inspectScheduleDirectory(options: {
  projectAlias: string;
  projectPath: string;
  scheduleRoot: string;
  scheduleId: string;
  sessions: SessionIndexRecord[];
  now: number;
}): Promise<{ kind: "schedule"; schedule: DiscoveredSchedule } | { kind: "issue"; reason: ScheduleSkipReason }> {
  const { projectAlias, projectPath, scheduleRoot, scheduleId, sessions, now } = options;
  const scheduleDirectory = join(scheduleRoot, scheduleId);
  try {
    const directoryStat = await lstat(scheduleDirectory);
    if (directoryStat.isSymbolicLink()) {
      return { kind: "issue", reason: "symlink" };
    }
    if (!directoryStat.isDirectory()) {
      return { kind: "issue", reason: "invalid" };
    }
    const canonicalDirectory = await realpath(scheduleDirectory);
    if (!samePath(canonicalDirectory, scheduleDirectory) || !isWithin(scheduleRoot, canonicalDirectory)) {
      return { kind: "issue", reason: "symlink" };
    }
  } catch {
    return { kind: "issue", reason: "corrupted" };
  }

  const scheduleFile = join(scheduleDirectory, "schedule.json");
  const fileContents = await readBoundedRegularFile(scheduleFile, MAX_SCHEDULE_JSON_BYTES, scheduleDirectory);
  if (fileContents.kind !== "ok") {
    return { kind: "issue", reason: fileContents.reason };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fileContents.contents);
  } catch {
    return { kind: "issue", reason: "corrupted" };
  }
  const record = parseNativeSchedule(raw, scheduleId);
  if (record.kind !== "ok") {
    return { kind: "issue", reason: record.reason };
  }
  const schedule = record.record;
  if (schedule.sessionOnly !== true) {
    return { kind: "issue", reason: "not_session_only" };
  }
  if (typeof schedule.cwd !== "string" || !isAbsolute(schedule.cwd)) {
    return { kind: "issue", reason: "cwd_mismatch" };
  }
  try {
    const cwdReal = await realpath(schedule.cwd);
    if (!samePath(cwdReal, projectPath)) {
      return { kind: "issue", reason: "cwd_mismatch" };
    }
  } catch {
    return { kind: "issue", reason: "cwd_mismatch" };
  }
  if (typeof schedule.ownerSessionFile !== "string" || !isAbsolute(schedule.ownerSessionFile)) {
    return { kind: "issue", reason: "owner_file_invalid" };
  }
  let ownerStat;
  try {
    ownerStat = await lstat(schedule.ownerSessionFile);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return { kind: "issue", reason: "owner_file_missing" };
    }
    return { kind: "issue", reason: "owner_file_invalid" };
  }
  if (ownerStat.isSymbolicLink()) {
    return { kind: "issue", reason: "symlink" };
  }
  if (!ownerStat.isFile()) {
    return { kind: "issue", reason: "owner_file_invalid" };
  }
  let ownerReal: string;
  try {
    ownerReal = await realpath(schedule.ownerSessionFile);
  } catch {
    return { kind: "issue", reason: "owner_file_invalid" };
  }
  if (!samePath(ownerReal, schedule.ownerSessionFile)) {
    return { kind: "issue", reason: "symlink" };
  }
  const matchingSessions = sessions.filter((session) =>
    typeof session.sessionFile === "string" && samePath(resolve(session.sessionFile), ownerReal),
  );
  if (matchingSessions.length === 0) {
    return { kind: "issue", reason: "owner_not_registered" };
  }
  if (matchingSessions.length > 1) {
    return { kind: "issue", reason: "owner_ambiguous" };
  }
  const session = matchingSessions[0];
  if (session.projectAlias !== projectAlias) {
    return { kind: "issue", reason: "session_project_mismatch" };
  }
  if (typeof session.cwd !== "string" || !isAbsolute(session.cwd)) {
    return { kind: "issue", reason: "session_cwd_mismatch" };
  }
  try {
    const sessionCwdReal = await realpath(session.cwd);
    if (!samePath(sessionCwdReal, projectPath)) {
      return { kind: "issue", reason: "session_cwd_mismatch" };
    }
  } catch {
    return { kind: "issue", reason: "session_cwd_mismatch" };
  }
  const headerResult = await readSessionHeader(ownerReal);
  if (headerResult.kind !== "ok") {
    return { kind: "issue", reason: headerResult.reason };
  }
  if (headerResult.id !== session.sessionId) {
    return { kind: "issue", reason: "owner_corrupt" };
  }
  if (typeof headerResult.cwd !== "string" || !isAbsolute(headerResult.cwd)) {
    return { kind: "issue", reason: "owner_corrupt" };
  }
  try {
    const headerCwdReal = await realpath(headerResult.cwd);
    if (!samePath(headerCwdReal, projectPath)) {
      return { kind: "issue", reason: "owner_corrupt" };
    }
  } catch {
    return { kind: "issue", reason: "owner_corrupt" };
  }

  const history = await readScheduleHistory(scheduleDirectory);
  const runs = history.runs;
  let nextRunAt = schedule.trigger.nextRunAt;
  if (nextRunAt && !schedule.paused && schedule.catchUp === "none" && Date.parse(nextRunAt) < now) {
    try {
      nextRunAt = projectNextOccurrence(schedule.trigger, Date.parse(nextRunAt), now);
    } catch {
      return { kind: "issue", reason: "invalid" };
    }
  }
  const nextRunAtMs = nextRunAt ? Date.parse(nextRunAt) : undefined;
  const activeRunId = typeof schedule.activeRunId === "string" && schedule.activeRunId ? schedule.activeRunId : undefined;
  const hasUnfinishedRun = Boolean(activeRunId) || runs.some((run) => run.state === "running");
  const occurrenceRun = nextRunAt
    ? runs.find((run) => run.plannedAt === nextRunAt)
    : undefined;
  const terminalStates = new Set(["completed", "failed_run", "failed_launch", "skipped", "stopped", "rejected"]);
  const occurrenceTerminal = occurrenceRun && terminalStates.has(occurrenceRun.state)
    ? true
    : undefined;
  const occurrenceCompletedAt = occurrenceRun?.completedAt && Number.isFinite(Date.parse(occurrenceRun.completedAt))
    ? occurrenceRun.completedAt
    : undefined;

  return {
    kind: "schedule",
    schedule: {
      scheduleKey: `${projectAlias}:${scheduleId}`,
      scheduleId,
      name: schedule.name,
      projectAlias,
      projectPath,
      scheduleDirectory,
      scheduleFile,
      sessionId: session.sessionId,
      ownerSessionFile: ownerReal,
      triggerKind: schedule.trigger.kind,
      paused: schedule.paused,
      catchUp: schedule.catchUp,
      ...(nextRunAt && nextRunAtMs !== undefined && Number.isFinite(nextRunAtMs)
        ? { nextRunAt, nextRunAtMs }
        : {}),
      ...(activeRunId ? { activeRunId } : {}),
      historyReadable: history.readable,
      runs,
      hasUnfinishedRun,
      ...(occurrenceTerminal !== undefined ? { occurrenceTerminal } : {}),
      ...(occurrenceCompletedAt ? { occurrenceCompletedAt } : {}),
      ...(occurrenceRun ? { occurrenceTerminalState: occurrenceRun.state } : {}),
    },
  };
}

interface ParsedNativeSchedule {
  id: string;
  name: string;
  cwd: string;
  trigger: { kind: "once" | "interval" | "calendar"; nextRunAt?: string } & Record<string, unknown>;
  triggerKind: "once" | "interval" | "calendar";
  paused: boolean;
  catchUp: "none" | "latest";
  sessionOnly?: boolean;
  ownerSessionFile?: string;
  activeRunId?: string;
}

/**
 * 只读预测 Pi 恢复时跳过过期周期后的下一时间. 不落盘, 不调用原生手动运行.
 * 日历按本地日期推进, 跳过不存在的墙钟时刻, 重复时刻只取首次.
 */
function projectNextOccurrence(trigger: ParsedNativeSchedule["trigger"], past: number, now: number): string | undefined {
  if (trigger.kind === "once") return undefined;
  if (trigger.kind === "interval") {
    const step = Number(trigger.everyMs);
    if (!Number.isSafeInteger(step) || step < 1) throw new Error("无效间隔");
    return new Date(past + (Math.floor((now - past) / step) + 1) * step).toISOString();
  }
  const at = String(trigger.at);
  const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const on = trigger.every === "week" ? trigger.on : weekdays;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at) || !Array.isArray(on) ||
      !on.length || !on.every(day => weekdays.includes(day))) throw new Error("无效日历");
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone: String(trigger.timezone), year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const wall = (time: number) => Date.parse(format.format(time).replace(" ", "T") + ":00Z");
  const dayMs = 86_400_000;
  const today = Math.floor(wall(now) / dayMs) * dayMs;
  const consumed = Math.floor(wall(past) / dayMs) * dayMs;
  const [hour, minute] = at.split(":").map(Number);
  for (let i = 0; i < 32; i++) {
    const day = today + i * dayMs;
    if (day <= consumed || !on.includes(weekdays[new Date(day).getUTCDay()])) continue;
    const local = day + (hour! * 60 + minute!) * 60_000;
    const offsets = [-dayMs, 0, dayMs].map(delta => wall(local + delta) - (local + delta));
    const matches = offsets.map(offset => local - offset).filter(time => wall(time) === local);
    const first = Math.min(...matches);
    if (Number.isFinite(first) && first > now) return new Date(first).toISOString();
  }
  throw new Error("无法解析未来日历周期");
}

function parseNativeSchedule(
  value: unknown,
  expectedId: string,
): { kind: "ok"; record: ParsedNativeSchedule } | { kind: "issue"; reason: ScheduleSkipReason } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { kind: "issue", reason: "corrupted" };
  }
  const record = value as Record<string, unknown>;
  if (
    (record.schemaVersion !== 1 && record.schemaVersion !== 2) ||
    typeof record.id !== "string" ||
    record.id !== expectedId ||
    !SCHEDULE_ID_PATTERN.test(record.id) ||
    typeof record.name !== "string" ||
    typeof record.cwd !== "string" ||
    typeof record.createdAt !== "string" ||
    typeof record.updatedAt !== "string" ||
    typeof record.paused !== "boolean" ||
    typeof record.overlap !== "string" ||
    record.overlap !== "skip" ||
    (record.catchUp !== "none" && record.catchUp !== "latest") ||
    typeof record.trigger !== "object" ||
    record.trigger === null ||
    Array.isArray(record.trigger) ||
    typeof record.target !== "object" ||
    record.target === null ||
    Array.isArray(record.target)
  ) {
    return { kind: "issue", reason: "invalid" };
  }
  const triggerRaw = record.trigger as Record<string, unknown>;
  const kind = triggerRaw.kind;
  if (kind !== "once" && kind !== "interval" && kind !== "calendar") {
    return { kind: "issue", reason: "invalid" };
  }
  if (kind === "once") {
    if (typeof triggerRaw.at !== "string") {
      return { kind: "issue", reason: "invalid" };
    }
    if (triggerRaw.nextRunAt !== undefined && typeof triggerRaw.nextRunAt !== "string") {
      return { kind: "issue", reason: "invalid" };
    }
  } else if (kind === "interval") {
    if (
      typeof triggerRaw.every !== "string" ||
      typeof triggerRaw.everyMs !== "number" ||
      !Number.isFinite(triggerRaw.everyMs) ||
      triggerRaw.everyMs <= 0 ||
      typeof triggerRaw.anchorAt !== "string"
    ) {
      return { kind: "issue", reason: "invalid" };
    }
    if (triggerRaw.nextRunAt !== undefined && typeof triggerRaw.nextRunAt !== "string") {
      return { kind: "issue", reason: "invalid" };
    }
  } else {
    if (
      typeof triggerRaw.every !== "string" ||
      (triggerRaw.every !== "day" && triggerRaw.every !== "week") ||
      typeof triggerRaw.at !== "string" ||
      typeof triggerRaw.timezone !== "string" ||
      typeof triggerRaw.nextLocalDate !== "string" ||
      typeof triggerRaw.nextRunAt !== "string"
    ) {
      return { kind: "issue", reason: "invalid" };
    }
  }
  const targetRaw = record.target as Record<string, unknown>;
  if (typeof targetRaw.workflowScript !== "string" || !targetRaw.workflowScript.trim()) {
    return { kind: "issue", reason: "invalid" };
  }
  const missionId = targetRaw.missionId;
  if (missionId !== undefined) {
    if (typeof missionId !== "string" || !missionId.trim() || record.schemaVersion !== 2) {
      return { kind: "issue", reason: "invalid" };
    }
  } else if (record.schemaVersion === 2) {
    return { kind: "issue", reason: "invalid" };
  }
  if (record.sessionOnly !== undefined && typeof record.sessionOnly !== "boolean") {
    return { kind: "issue", reason: "invalid" };
  }
  if (record.sessionOnly === true && typeof record.ownerSessionFile !== "string") {
    return { kind: "issue", reason: "owner_file_invalid" };
  }
  if (record.activeRunId !== undefined && typeof record.activeRunId !== "string") {
    return { kind: "issue", reason: "invalid" };
  }
  if (triggerRaw.nextRunAt !== undefined && !Number.isFinite(Date.parse(triggerRaw.nextRunAt as string))) {
    return { kind: "issue", reason: "invalid" };
  }
  return {
    kind: "ok",
    record: {
      id: record.id,
      name: record.name,
      cwd: record.cwd,
      triggerKind: kind,
      trigger: {
        ...triggerRaw,
        kind,
        ...(typeof triggerRaw.nextRunAt === "string" ? { nextRunAt: triggerRaw.nextRunAt } : {}),
      },
      paused: record.paused,
      catchUp: record.catchUp,
      ...(typeof record.sessionOnly === "boolean" ? { sessionOnly: record.sessionOnly } : {}),
      ...(typeof record.ownerSessionFile === "string" ? { ownerSessionFile: record.ownerSessionFile } : {}),
      ...(typeof record.activeRunId === "string" ? { activeRunId: record.activeRunId } : {}),
    },
  };
}

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  expectedDirectory: string,
): Promise<{ kind: "ok"; contents: string } | { kind: "issue"; reason: ScheduleSkipReason }> {
  try {
    const entryStat = await lstat(filePath);
    if (entryStat.isSymbolicLink()) {
      return { kind: "issue", reason: "symlink" };
    }
    if (!entryStat.isFile()) {
      return { kind: "issue", reason: "corrupted" };
    }
    if (entryStat.size > maxBytes) {
      return { kind: "issue", reason: "invalid" };
    }
    const canonical = await realpath(filePath);
    if (!samePath(canonical, filePath) || !isWithin(expectedDirectory, canonical)) {
      return { kind: "issue", reason: "symlink" };
    }
    return { kind: "ok", contents: await readFile(filePath, "utf8") };
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return { kind: "issue", reason: "corrupted" };
    }
    return { kind: "issue", reason: "corrupted" };
  }
}

async function readSessionHeader(
  sessionFile: string,
): Promise<{ kind: "ok"; id: string; cwd: string } | { kind: "issue"; reason: ScheduleSkipReason }> {
  let handle;
  try {
    handle = await open(sessionFile, "r");
    const buffer = Buffer.alloc(MAX_HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const line = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0]?.replace(/\r$/u, "") ?? "";
    if (!line) {
      return { kind: "issue", reason: "owner_corrupt" };
    }
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { kind: "issue", reason: "owner_corrupt" };
    }
    const header = parsed as Record<string, unknown>;
    if (header.type !== "session" || typeof header.id !== "string" || !header.id) {
      return { kind: "issue", reason: "owner_corrupt" };
    }
    return {
      kind: "ok",
      id: header.id,
      cwd: typeof header.cwd === "string" ? header.cwd : "",
    };
  } catch {
    return { kind: "issue", reason: "owner_corrupt" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readScheduleHistory(
  scheduleDirectory: string,
): Promise<{ readable: boolean; runs: ScheduleRunSummary[] }> {
  const historyPath = join(scheduleDirectory, "history.json");
  try {
    const historyStat = await lstat(historyPath);
    if (historyStat.isSymbolicLink() || !historyStat.isFile() || historyStat.size > MAX_HISTORY_JSON_BYTES) {
      return { readable: false, runs: [] };
    }
    const canonical = await realpath(historyPath);
    if (!samePath(canonical, historyPath) || !isWithin(scheduleDirectory, canonical)) {
      return { readable: false, runs: [] };
    }
    const parsed = JSON.parse(await readFile(historyPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { readable: false, runs: [] };
    }
    const record = parsed as Record<string, unknown>;
    if (record.schemaVersion !== 1 || !Array.isArray(record.runs)) {
      return { readable: false, runs: [] };
    }
    const runs: ScheduleRunSummary[] = [];
    for (const item of record.runs.slice(0, 100)) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        continue;
      }
      const run = item as Record<string, unknown>;
      if (typeof run.state !== "string") {
        continue;
      }
      runs.push({
        ...(typeof run.id === "string" ? { id: run.id } : {}),
        state: run.state,
        ...(typeof run.plannedAt === "string" ? { plannedAt: run.plannedAt } : {}),
        ...(typeof run.completedAt === "string" ? { completedAt: run.completedAt } : {}),
        ...(typeof run.asyncId === "string" ? { asyncId: run.asyncId } : {}),
        ...(typeof run.asyncDir === "string" ? { asyncDir: run.asyncDir } : {}),
      });
    }
    return { readable: true, runs };
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return { readable: true, runs: [] };
    }
    return { readable: false, runs: [] };
  }
}

function isWithin(root: string, candidate: string): boolean {
  if (samePath(root, candidate)) {
    return true;
  }
  const relativePath = relative(normalizeForComparison(root), normalizeForComparison(candidate));
  return relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

function normalizeForComparison(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(left: string, right: string): boolean {
  return normalizeForComparison(left) === normalizeForComparison(right);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
