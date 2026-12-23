import { lstat, readdir, readFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, normalize } from "node:path";
import type { SessionIndexRecord } from "../registry/types.ts";
import { isProcessAlive } from "../system/process-liveness.ts";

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

/** 长工具调用可能长时间不写状态. 仅旧版无进程号记录使用文件时间兜底. */
async function readRun(file: string, owners: Map<string, string>, ids: Set<string>) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return;
    const run: Record<string, unknown> = JSON.parse(await readFile(file, "utf8"));
    if (run.state !== "running" || run.endedAt || typeof run.sessionId !== "string") return;
    const owner = owners.get(ownerKey(run.sessionId));
    if (!owner) return;
    const pid = run.pid;
    if (pid != null) {
      if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return;
    } else if (Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) return;
    return { owner, count: activeCount(run, ids) };
  } catch {
    // 单条记录损坏或正在替换不影响其他任务.
    return undefined;
  }
}

/** 每次总览只扫描一次, 同时兼容父会话文件路径和裸会话 ID. */
export async function readSubagentCounts(sessions: SessionIndexRecord[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!sessions.length) return counts;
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
    runs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch {
    // 未安装插件或尚未运行过异步任务.
    return counts;
  }
  const ids = new Set(runs);
  for (let i = 0; i < runs.length; i += 16) {
    const batch = await Promise.all(runs.slice(i, i + 16).map(id =>
      readRun(join(root, id, "status.json"), owners, ids)));
    for (const run of batch) {
      if (run?.count) counts.set(run.owner, (counts.get(run.owner) ?? 0) + run.count);
    }
  }
  return counts;
}
