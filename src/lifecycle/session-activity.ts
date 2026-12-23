import type { RegistrySnapshot, SessionIndexRecord, WorkerInstanceRecord, WorkerState } from "../registry/types.ts";
import { readSubagentActivity } from "./subagent-activity.ts";

/** 在线、主进程状态和实际执行状态互相独立. 不将派生状态写回注册表. */
export interface SessionActivity {
  active: boolean;
  workerState: WorkerState | "offline";
  runtimeState: WorkerState | "offline" | "subagent_running";
  subagentCount: number;
}

const priority = { running: 5, starting: 4, idle: 3, stopping: 2, stale: 1 };

/** 多实例交接时优先展示运行中的实例, 其次选择在线实例. 每次查询只扫描一遍子代理. */
export async function readSessionActivity(snapshot: RegistrySnapshot, sessions: SessionIndexRecord[]) {
  const workers = new Map<string, WorkerInstanceRecord>();
  for (const worker of Object.values(snapshot.instances)) {
    const current = workers.get(worker.sessionId);
    if (!current || priority[worker.state] > priority[current.state]) workers.set(worker.sessionId, worker);
  }
  const isActive = (id: string) => {
    const state = workers.get(id)?.state;
    return !!state && state !== "stale" && state !== "stopping";
  };
  const { counts } = await readSubagentActivity(sessions.filter(session => isActive(session.sessionId)));
  function get(id: string): SessionActivity {
    const workerState = workers.get(id)?.state ?? "offline";
    const subagentCount = counts.get(id) ?? 0;
    return {
      active: isActive(id), workerState, subagentCount,
      runtimeState: workerState === "idle" && subagentCount > 0 ? "subagent_running" : workerState,
    };
  }
  return { workers, isActive, get };
}

/** 命令共用短标签. /watch 的异常、断连及中断提示由健康检查优先展示. */
export function formatSessionActivity({ runtimeState, subagentCount }: SessionActivity): string {
  switch (runtimeState) {
    case "subagent_running": return `🟣 子代理运行中 ×${subagentCount}`;
    case "running": return subagentCount ? `运行中 (+${subagentCount})` : "运行中";
    case "starting": return "启动中";
    case "idle": return "空闲";
    case "stopping": return "停止中";
    case "stale": return "断连待恢复";
    case "offline": return "未运行";
  }
}
