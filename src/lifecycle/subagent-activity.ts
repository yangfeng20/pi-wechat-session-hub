import { lstat, readdir, readFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, normalize } from "node:path";
import type { SessionIndexRecord } from "../registry/types.ts";
import { isProcessAlive } from "../system/process-liveness.ts";

interface Activity {
  counts: Map<string, number>;
  protectedSessions: Map<string, string>;
  uncertain: boolean;
}

const terminal = new Set(["complete", "completed", "failed", "stopped", "cancelled", "canceled", "paused"]);

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** 与 pi-subagents 的用户级临时目录约定保持一致. */
function runDirectory(): string {
  const root = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
  if (root) return join(root, "async-subagent-runs");
  const scope = process.getuid ? `uid-${process.getuid()}` : `user-${userScope()}`;
  return join(tmpdir(), `pi-subagents-${scope}`, "async-subagent-runs");
}

function userScope(): string {
  const name = process.env.USERNAME || process.env.USER || process.env.LOGNAME || userInfo().username;
  return name.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

function ownerKey(value: string): string {
  const key = normalize(value);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

/** 工作流只是容器. 有独立运行目录的子任务以自己的状态为准, 不重复统计. */
function activeCount(run: Record<string, unknown>, ids: Set<string>): number {
  if (!Array.isArray(run.steps) || !run.steps.length) return run.mode === "workflow" ? 0 : 1;
  return run.steps.filter(step => {
    if (step?.status !== "running") return false;
    return run.mode !== "workflow" || !ids.has(step.runId);
  }).length;
}

/** 仅展示确认运行中的数量. 回收保护还覆盖排队、工作流容器和结果回写窗口. */
async function readRun(directory: string, owners: Map<string, string>, ids: Set<string>,
  activity: Activity, quietMs: number, markedActive: boolean) {
  const file = join(directory, "status.json");
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) {
      activity.uncertain = true;
      return;
    }
    const run: Record<string, unknown> = JSON.parse(await readFile(file, "utf8"));
    if (typeof run.sessionId !== "string" || !run.sessionId.trim()) {
      activity.uncertain = true;
      return;
    }
    const owner = owners.get(ownerKey(run.sessionId));
    if (!owner) return;
    if (typeof run.state === "string" && terminal.has(run.state)) {
      const ended = typeof run.endedAt === "number" ? run.endedAt : stat.mtimeMs;
      if (Date.now() - ended < quietMs && !activity.protectedSessions.has(owner)) {
        activity.protectedSessions.set(owner, "subagent_handoff");
      }
      return;
    }
    if (run.state === "queued") {
      activity.protectedSessions.set(owner, "subagent_active");
      return;
    }
    const pid = run.pid;
    if (run.state !== "running" || run.endedAt || (pid != null &&
      (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0))) {
      activity.protectedSessions.set(owner, "subagent_unknown");
      return;
    }
    // 长工具调用可能长时间不写状态. 无进程号的旧记录仅对展示使用时间兜底.
    if (typeof pid === "number" && !isProcessAlive(pid)) return;
    activity.protectedSessions.set(owner, "subagent_active");
    if (pid == null && Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) return;
    const count = activeCount(run, ids);
    if (count) activity.counts.set(owner, (activity.counts.get(owner) ?? 0) + count);
  } catch (error) {
    // 插件可能留下只有 mission.json 的旧目录. 新建或正在替换的记录先保留一轮.
    if (missing(error) && !markedActive) {
      const dir = await lstat(directory).catch(() => undefined);
      if (dir && Date.now() - dir.mtimeMs > 60_000) return;
    }
    activity.uncertain = true;
  }
}

/** 每次总览只扫描一次, 同时兼容父会话文件路径和裸会话 ID. */
export async function readSubagentActivity(sessions: SessionIndexRecord[], quietMs = 0): Promise<Activity> {
  const activity: Activity = { counts: new Map(), protectedSessions: new Map(), uncertain: false };
  if (!sessions.length) return activity;
  const owners = new Map<string, string>();
  for (const session of sessions) {
    owners.set(ownerKey(session.sessionId), session.sessionId);
    if (session.sessionFile) owners.set(ownerKey(session.sessionFile), session.sessionId);
  }
  let root: string;
  let runs: string[];
  try {
    root = runDirectory();
    const entries = await readdir(root, { withFileTypes: true });
    runs = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).map(entry => entry.name);
  } catch (error) {
    // 没有异步任务目录是正常情况, 其它读取错误不能视为空闲.
    activity.uncertain = !missing(error);
    return activity;
  }
  const ids = new Set(runs);
  // 活跃索引仅用于识别缺失记录, 不能代替状态扫描, 旧插件没有该索引.
  const active = new Set<string>();
  try {
    const markers = await readdir(join(root, ".active-runs"), { withFileTypes: true });
    for (const marker of markers) {
      if (!marker.isFile()) continue;
      active.add(marker.name);
      if (!ids.has(marker.name)) activity.uncertain = true;
    }
  } catch (error) {
    if (!missing(error)) activity.uncertain = true;
  }
  for (let i = 0; i < runs.length; i += 16) {
    await Promise.all(runs.slice(i, i + 16).map(id =>
      readRun(join(root, id), owners, ids, activity, quietMs, active.has(id))));
  }
  return activity;
}
