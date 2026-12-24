export type WorkerMode = "ui" | "background";
export type WorkerState = "starting" | "idle" | "running" | "stopping" | "stale";
export type SessionState = "active" | "saved" | "pending";

export interface GatewayStatusRecord {
  ownerId: string;
  pid: number;
  processBirthId: string;
  startedAt: string;
  heartbeatAt: string;
  state: "starting" | "online" | "auth_required" | "stopping";
}

export interface WorkerInstanceRecord {
  instanceId: string;
  pid: number;
  processBirthId: string;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  projectAlias: string;
  mode: WorkerMode;
  state: WorkerState;
  heartbeatAt: string;
  launchId?: string;
  ipcAuthHash?: string;
}

export interface SessionIndexRecord {
  taskProfile?: { model: string; thinking: string; fallbackModels?: string[] };
  /** 只允许产生本轮成功结果的后台实例参与快速释放, 恢复后的新实例不能复用旧凭据. */
  taskCompletion?: { instanceId: string; at: string };
  sessionId: string;
  publicIndex?: number;
  sessionFile: string;
  cwd: string;
  projectAlias: string;
  name?: string;
  mode: WorkerMode;
  state: SessionState;
  lastActivityAt: string;
  lastEntryId?: string;
}

export interface RouteRecord {
  sessionId: string;
  workerInstanceId: string;
  generation: number;
  updatedAt: string;
}

/**
 * Hub 智能路由的持久状态。
 */
export interface RouterStateRecord {
  mode: "direct" | "smart";
  routerSessionId?: string;
  defaultTargetSessionId?: string;
  directSessionId?: string;
  updatedAt: string;
}

export interface RegistrySnapshot {
  gateway: GatewayStatusRecord | null;
  instances: Record<string, WorkerInstanceRecord>;
  routes: Record<string, RouteRecord>;
  sessions: Record<string, SessionIndexRecord>;
  router: RouterStateRecord;
}

export interface ManagerEventRecord {
  id: string;
  timestamp: string;
  type: string;
  data: Record<string, unknown>;
}
