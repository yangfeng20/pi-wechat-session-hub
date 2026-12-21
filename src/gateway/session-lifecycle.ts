import type { RegistrySnapshot, SessionIndexRecord, WorkerInstanceRecord } from "../registry/types.ts";

/** 会话生命周期操作的稳定错误类别。 */
export type SessionLifecycleErrorCode =
  | "session_not_found"
  | "session_ambiguous"
  | "session_forbidden"
  | "session_busy"
  | "project_required"
  | "project_not_authorized"
  | "task_invalid"
  | "invalid_mode"
  | "worker_not_found"
  | "stop_failed"
  | "abort_failed";

/**
 * 表示微信命令或智能路由工具请求的会话生命周期操作无法安全完成。
 */
export class SessionLifecycleError extends Error {
  /**
   * 创建可安全展示的会话生命周期错误。
   *
   * @param code 稳定错误类别。
   * @param message 面向用户的中文说明。
   */
  constructor(
    readonly code: SessionLifecycleErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SessionLifecycleError";
  }
}

/**
 * 判断 worker 实例是否仍可能接收微信消息。
 *
 * stale 表示连接已断开等待重连, stopping 表示正在关闭; 两者都不算活跃。
 *
 * @param instance worker 实例记录。
 * @returns 活跃时返回 true。
 */
export function isActiveWorkerInstance(instance: WorkerInstanceRecord): boolean {
  return instance.state !== "stale" && instance.state !== "stopping";
}

/**
 * 判断用户原文是否明确要求强制关闭正在执行任务的会话。
 *
 * 疑问、条件、否定表达优先排除, 避免“不是强制关闭”“不需要强制关闭”
 * 或“强制关闭不是必须的”被误判为授权中断; 同时识别“强制把会话关掉”等正向表达。
 *
 * @param text 用户原始消息。
 * @returns 明确要求强制关闭时返回 true。
 */
export function hasExplicitForceIntent(text: string, session?: SessionIndexRecord): boolean {
  // 只接受完整指令, 不能因说明、转述或条件句中出现关键词就强制关停.
  const command = text.trim().replace(/[。!！]+$/u, "").replace(/[ \t]+/gu, "");
  const request = command.replace(/^(?:请|麻烦)?(?:帮我)?(?:现在|立即|马上)?/u, "").replace(/吧$/u, "");
  const direct = /^(?:强制|强行)(关闭|关掉|停止|停掉|中断|结束|终止)(.*)$/u.exec(request);
  const inverted = /^(?:(?:强制|强行)(?:把|将)(.+)|(?:把|将)(.+?)(?:强制|强行))(关闭|关掉|停止|停掉|中断|结束|终止)$/u.exec(request);
  const target = direct?.[2] ?? inverted?.[1] ?? inverted?.[2] ?? /^强停(.*)$/u.exec(request)?.[1];
  if (target === undefined) return false;
  if (session && (direct?.[1] === "中断" || inverted?.[3] === "中断" || target === "任务")) return false;
  if (/^(?:当前|这个|该|默认)?(?:工作)?(?:会话|任务)?$/u.test(target)) return true;
  if (!session) return /^#?[1-9]\d*$/u.test(target);
  const name = session.name?.replace(/[ \t]+/gu, "");
  if (name && target === name) return true;
  if (!session.publicIndex) return false;
  const index = String(session.publicIndex);
  const normalized = target.replace(/^#/u, "");
  return normalized === index || Boolean(name && normalized === index + name);
}

/**
 * 按会话 ID、公开索引或精确名称解析唯一目标会话。
 *
 * @param selector 用户输入的索引或名称。
 * @param snapshot registry 快照。
 * @returns 唯一匹配的会话记录。
 * @throws {SessionLifecycleError} 未找到或名称不唯一时抛出。
 */
export function resolveLifecycleSelector(
  selector: string,
  snapshot: RegistrySnapshot,
): SessionIndexRecord {
  const normalized = selector.trim().toLowerCase();
  if (!normalized) {
    throw new SessionLifecycleError("session_not_found", "未指定会话索引或名称。");
  }
  const indexMatch = normalized.match(/^#?([1-9]\d*)$/u);
  if (indexMatch) {
    const publicIndex = Number(indexMatch[1]);
    const indexed = Object.values(snapshot.sessions).find((session) => session.publicIndex === publicIndex);
    if (indexed) {
      return indexed;
    }
    throw new SessionLifecycleError("session_not_found", `未找到会话索引: ${selector}。`);
  }
  const matches = Object.values(snapshot.sessions).filter((session) =>
    session.name?.toLowerCase() === normalized,
  );
  if (matches.length === 0) {
    throw new SessionLifecycleError("session_not_found", `未找到会话索引或名称: ${selector}。`);
  }
  if (matches.length > 1) {
    throw new SessionLifecycleError("session_ambiguous", `会话名称匹配到多个结果: ${selector}; 请使用数字索引。`);
  }
  return matches[0];
}

/**
 * 格式化面向用户的会话标签。
 *
 * @param session 会话记录。
 * @returns 含公开索引和名称的标签。
 */
export function formatLifecycleSession(session: SessionIndexRecord): string {
  return `#${session.publicIndex ?? "?"} ${session.name ?? session.projectAlias}`;
}

/**
 * 从用户原文中提取唯一显式的会话 # 索引目标。
 *
 * 工单、PR 等正文编号不是会话地址; 多个不同索引视为冲突。
 *
 * @param text 用户原始消息。
 * @param snapshot registry 快照。
 * @param routerSessionId 路由入口会话 ID。
 * @returns 唯一目标; 未出现索引时返回 undefined; 冲突时返回错误说明。
 */
export function resolveExplicitLifecycleIndex(
  text: string,
  snapshot: RegistrySnapshot,
  routerSessionId: string | undefined,
): { session?: SessionIndexRecord; conflict?: string } {
  const indexes = new Set<number>();
  const pattern = /#(\d{1,5})\b/gu;
  for (const match of text.matchAll(pattern)) {
    const prefix = text.slice(Math.max(0, (match.index ?? 0) - 12), match.index ?? 0);
    if (/(?:issue|工单|pr|pull\s*request|编号|bug|问题)\s*$/iu.test(prefix)) {
      continue;
    }
    indexes.add(Number(match[1]));
  }
  if (indexes.size === 0) {
    return {};
  }
  if (indexes.size > 1) {
    return { conflict: "一次只能指定一个会话索引。" };
  }
  const index = [...indexes][0];
  const matches = Object.values(snapshot.sessions).filter((session) => session.publicIndex === index);
  if (matches.length !== 1) {
    return { conflict: `未找到索引 #${index} 对应的会话。` };
  }
  if (matches[0].sessionId === routerSessionId) {
    return { conflict: `索引 #${index} 指向智能路由入口, 不能作为工作会话操作。` };
  }
  return { session: matches[0] };
}

/**
 * 判断值是否为普通对象。
 *
 * @param value 待检查值。
 * @returns 非数组对象时返回 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 读取 registry 快照中的会话记录, 保持类型辅助函数集中。
 *
 * @param snapshot registry 快照。
 * @param sessionId 会话 ID。
 * @returns 会话记录或 undefined。
 */
export function findLifecycleSession(
  snapshot: RegistrySnapshot,
  sessionId: string,
): SessionIndexRecord | undefined {
  return isRecord(snapshot.sessions) ? snapshot.sessions[sessionId] : undefined;
}