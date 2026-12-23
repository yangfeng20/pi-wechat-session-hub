import { WorkerTurnAbortedError } from "../runtime/worker-turn.ts";
import { stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ConfigurationStore } from "../config/store.ts";
import type { RuntimeMode } from "../config/types.ts";
import { ProjectService, ProjectServiceError } from "../projects/project-service.ts";
import type { ManagerRegistry } from "../registry/manager-registry.ts";
import type { RouteRecord, SessionIndexRecord, WorkerInstanceRecord } from "../registry/types.ts";
import type { GatewayWorkerService } from "../runtime/gateway-worker-manager.ts";
import {
  formatLifecycleSession,
  hasExplicitForceIntent,
  isActiveWorkerInstance,
  resolveLifecycleSelector,
  SessionLifecycleError,
} from "./session-lifecycle.ts";

/** 项目查询结果中的已授权项目条目。 */
export interface AuthorizedProjectSummary {
  alias: string;
  displayName: string;
  isDefault: boolean;
}

/** 项目查询结果, 不包含本地路径。 */
export interface AuthorizedProjectList {
  defaultProject?: string;
  projects: AuthorizedProjectSummary[];
}

/** 会话创建或恢复的结果。 */
export interface SessionLifecycleResult {
  session: SessionIndexRecord;
  owner?: WorkerInstanceRecord;
  created: boolean;
  resumed: boolean;
  smartMode: boolean;
  taskReply?: string;
  taskError?: string;
}

/** 关闭会话的结果。 */
export interface StopSessionResult {
  session: SessionIndexRecord;
  reply: string;
  stoppedInstances: number;
  forced: boolean;
}

/** 中断任务的结果。 */
export interface AbortSessionResult {
  session: SessionIndexRecord;
  reply: string;
  aborted: boolean;
}

/**
 * 统一微信命令与智能路由工具的会话生命周期服务。
 *
 * 负责项目查询、创建、恢复、关闭和任务中断; 所有操作都重新校验项目授权、
 * 目标唯一性、忙碌状态和路由入口保护, 不直接接触用户路径或 shell。
 */
export class SessionLifecycleService {
  /**
   * 创建会话生命周期服务。
   *
   * @param options 配置、项目、registry 和 worker facade 依赖。
   */
  constructor(private readonly options: {
    configStore: ConfigurationStore;
    projectService: ProjectService;
    registry: ManagerRegistry;
    workerManager: GatewayWorkerService;
    onSessionStopped?: (session: SessionIndexRecord) => Promise<void> | void;
  }) {}

  /**
   * 列出已登记且当前仍位于授权根内的项目, 不暴露本地路径。
   *
   * @returns 已授权项目列表与默认项目。
   */
  async listProjects(): Promise<AuthorizedProjectList> {
    const { config, projects } = await this.options.projectService.list();
    const authorized: AuthorizedProjectSummary[] = [];
    for (const [alias, project] of projects) {
      let allowed = false;
      try {
        await this.options.projectService.resolve(alias);
        allowed = true;
      } catch (error) {
        if (
          error instanceof ProjectServiceError &&
          error.code === "project_directory_not_found" &&
          isLexicallyWithinAllowedRoots(project.path, config.allowedProjectRoots)
        ) {
          allowed = true;
        }
      }
      if (allowed) {
        authorized.push({
          alias,
          displayName: project.displayName,
          isDefault: config.defaultProject === alias,
        });
      }
    }
    const defaultProject = authorized.some((entry) => entry.isDefault)
      ? config.defaultProject
      : undefined;
    return {
      ...(defaultProject ? { defaultProject } : {}),
      projects: authorized,
    };
  }

  /**
   * 创建新会话并切换 smart 默认目标或 direct route 绑定。
   *
   * @param options 项目 alias、名称、模式、可选初始任务和 route。
   * @returns 创建结果; 初始任务失败以 taskError 返回, 不重建会话。
   */
  async createSession(options: {
    projectAlias?: string;
    name?: string;
    mode?: RuntimeMode;
    initialTask?: string;
    routeId?: string;
    activate?: boolean;
    taskProfile?: SessionIndexRecord["taskProfile"];
  }): Promise<SessionLifecycleResult> {
    const alias = options.projectAlias?.trim();
    if (!alias) {
      throw new SessionLifecycleError(
        "project_required",
        "未指定项目; 请先通过 router_list_projects 确认并明确项目, 不会静默使用默认项目或路径。",
      );
    }
    const mode = options.mode ?? "background";
    if (mode !== "background" && mode !== "ui") {
      throw new SessionLifecycleError("invalid_mode", "会话模式只能是 background 或 ui。");
    }
    const name = options.name?.trim();
    if (name !== undefined && (!name || name.length > 100)) {
      throw new SessionLifecycleError("task_invalid", "session name 需为 1-100 个字符。");
    }
    const task = normalizeTask(options.initialTask);

    try {
      await this.options.projectService.resolve(alias);
    } catch (error) {
      if (error instanceof Error) {
        throw error;
      }
      throw new SessionLifecycleError("project_not_authorized", "项目未登记或不在授权根内, 未创建会话。");
    }

    if (options.taskProfile && (mode !== "background" || options.activate !== false)) {
      throw new SessionLifecycleError("task_invalid", "独立任务仅允许静默后台启动.");
    }
    const created = await this.options.workerManager.startNew(alias, name || undefined, mode, options.taskProfile);
    const indexedSnapshot = await this.options.registry.readSnapshot();
    let session = indexedSnapshot.sessions[created.sessionId] ?? created;
    const smartMode = indexedSnapshot.router.mode === "smart";
    let owner = await this.resolveOwner(session.sessionId, mode);

    try {
      if (options.activate !== false && smartMode) {
        await this.setSmartDefaultTarget(session.sessionId);
      } else if (options.activate !== false && options.routeId) {
        if (!owner) {
          throw new SessionLifecycleError(
            "worker_not_found",
            "Pi worker 已启动, 但 registry 未登记 owner; 已尝试优雅停止。",
          );
        }
        await this.bindRoute(options.routeId, owner);
      }
    } catch (error) {
      await this.options.workerManager.stop(session.sessionId, false).catch(() => undefined);
      throw error;
    }

    let taskReply: string | undefined;
    let taskError: string | undefined;
    if (task !== undefined) {
      try {
        const reply = await this.options.workerManager.prompt(
          session.sessionId,
          task,
          owner?.instanceId,
        );
        taskReply = reply;
        session = (await this.options.registry.readSnapshot()).sessions[session.sessionId] ?? session;
        owner = await this.resolveOwner(session.sessionId, mode) ?? owner;
      } catch (error) {
        if (error instanceof WorkerTurnAbortedError) taskReply = error.message;
        else taskError = describeLifecycleError(error);
      }
    }

    return {
      session,
      ...(owner ? { owner } : {}),
      created: true,
      resumed: false,
      smartMode,
      ...(taskReply !== undefined ? { taskReply } : {}),
      ...(taskError ? { taskError } : {}),
    };
  }

  /**
   * 恢复历史会话或复用已有活跃 owner, 并切换默认目标或 route 绑定。
   *
   * @param options 会话 ID 或选择器、可选初始任务和 route。
   * @returns 恢复结果; 已活跃时不重复启动 worker。
   */
  async resumeSession(options: {
    sessionId?: string;
    selector?: string;
    initialTask?: string;
    routeId?: string;
  }): Promise<SessionLifecycleResult> {
    const task = normalizeTask(options.initialTask);
    const snapshot = await this.options.registry.readSnapshot();
    const target = this.resolveTarget(snapshot, {
      sessionId: options.sessionId,
      selector: options.selector,
      allowDefault: false,
      routeId: options.routeId,
    });
    if (target.sessionId === snapshot.router.routerSessionId) {
      throw new SessionLifecycleError(
        "session_forbidden",
        "不能通过恢复操作重建智能路由入口会话。",
      );
    }

    let owner = await this.resolveOwner(target.sessionId, target.mode);
    let resumed = false;
    if (!owner) {
      await this.options.workerManager.resume(target.sessionId, target.mode);
      resumed = true;
      owner = await this.resolveOwner(target.sessionId, target.mode);
      if (target.mode === "ui" && owner?.mode !== "ui") {
        throw new SessionLifecycleError("worker_not_found", "未确认前台会话恢复, 未切换默认目标或投递任务。");
      }
    }
    const smartMode = snapshot.router.mode === "smart";
    if (!owner && !smartMode) {
      throw new SessionLifecycleError(
        "worker_not_found",
        `会话 ${formatLifecycleSession(target)} 恢复后没有可用 worker。`,
      );
    }

    try {
      if (smartMode) {
        await this.setSmartDefaultTarget(target.sessionId);
      } else if (options.routeId) {
        if (!owner) {
          throw new SessionLifecycleError(
            "worker_not_found",
            `会话 ${formatLifecycleSession(target)} 恢复后没有可用 worker。`,
          );
        }
        await this.bindRoute(options.routeId, owner);
      }
    } catch (error) {
      throw error;
    }

    let session = (await this.options.registry.readSnapshot()).sessions[target.sessionId] ?? target;
    let taskReply: string | undefined;
    let taskError: string | undefined;
    if (task !== undefined) {
      try {
        const reply = await this.options.workerManager.prompt(
          target.sessionId,
          task,
          owner?.instanceId,
        );
        taskReply = reply;
        session = (await this.options.registry.readSnapshot()).sessions[target.sessionId] ?? session;
        owner = await this.resolveOwner(target.sessionId, target.mode) ?? owner;
      } catch (error) {
        if (error instanceof WorkerTurnAbortedError) taskReply = error.message;
        else taskError = describeLifecycleError(error);
      }
    }

    return {
      session,
      ...(owner ? { owner } : {}),
      created: false,
      resumed,
      smartMode,
      ...(taskReply !== undefined ? { taskReply } : {}),
      ...(taskError ? { taskError } : {}),
    };
  }

  /**
   * 关闭工作会话的全部前后台实例, 复核不再活跃并清理默认目标和失效绑定。
   *
   * 任一实例正在执行任务时拒绝普通关闭; 只有用户明确要求强制关闭才允许中断后关闭。
   *
   * @param options 会话 ID 或选择器、route、强制关闭意图和用户原文。
   * @returns 关闭结果。
   */
  async stopSession(options: {
    sessionId?: string;
    selector?: string;
    routeId?: string;
    force?: boolean;
    userMessage?: string;
  }): Promise<StopSessionResult> {
    const snapshot = await this.options.registry.readSnapshot();
    const target = this.resolveTarget(snapshot, {
      sessionId: options.sessionId,
      selector: options.selector,
      allowDefault: true,
      routeId: options.routeId,
    });
    if (target.sessionId === snapshot.router.routerSessionId) {
      throw new SessionLifecycleError(
        "session_forbidden",
        "不能关闭智能路由入口会话。",
      );
    }
    const instances = Object.values(snapshot.instances).filter((instance) =>
      instance.sessionId === target.sessionId,
    );
    const busy = instances.some((instance) => instance.state === "running");
    const forceAllowed = options.force === true &&
      (options.userMessage === undefined || hasExplicitForceIntent(options.userMessage, target));
    if (busy && !forceAllowed) {
      throw new SessionLifecycleError(
        "session_busy",
        `会话 ${formatLifecycleSession(target)} 正在执行任务, 已拒绝普通关闭; 请先中断任务, 或由用户明确要求强制关闭。`,
      );
    }

    const failures: string[] = [];
    const successfullyStopped = new Set<string>();
    let stoppedInstances = 0;
    for (const instance of instances) {
      try {
        await this.options.workerManager.stop(target.sessionId, forceAllowed, instance.instanceId);
        stoppedInstances += 1;
        successfullyStopped.add(instance.instanceId);
      } catch (error) {
        failures.push(describeLifecycleError(error));
      }
    }

    const afterStop = await this.options.registry.readSnapshot();
    const remainingInstances = Object.values(afterStop.instances).filter((instance) =>
      instance.sessionId === target.sessionId,
    );
    const unresolved = remainingInstances.filter((instance) =>
      !successfullyStopped.has(instance.instanceId),
    );
    if (unresolved.length > 0) {
      throw new SessionLifecycleError(
        "stop_failed",
        `会话 ${formatLifecycleSession(target)} 仍有实例未能确认关闭, 已按 fail-closed 保留 registry 记录; ${
          failures.length > 0 ? `原因: ${failures.join("; ")}。` : "默认目标和绑定未清理。"
        }`,
      );
    }
    for (const instance of remainingInstances) {
      await this.options.registry.removeInstance(instance.instanceId);
    }

    const verified = await this.options.registry.readSnapshot();
    const activeAfter = Object.values(verified.instances).filter((instance) =>
      instance.sessionId === target.sessionId && isActiveWorkerInstance(instance),
    );
    if (activeAfter.length > 0) {
      throw new SessionLifecycleError(
        "stop_failed",
        `会话 ${formatLifecycleSession(target)} 关闭后复核仍存在活跃实例, 默认目标和绑定未清理。`,
      );
    }

    const currentSession = verified.sessions[target.sessionId] ?? target;
    const persisted = await isPersistedSessionFile(currentSession.sessionFile);
    const normalizedState = persisted ? "saved" : "pending";
    const normalizedSession: SessionIndexRecord = currentSession.state === normalizedState
      ? currentSession
      : await this.options.registry.upsertSession({
          ...currentSession,
          state: normalizedState,
          lastActivityAt: new Date().toISOString(),
        });
    await this.clearTargetReferences(target.sessionId);
    try {
      await this.options.onSessionStopped?.(normalizedSession);
    } catch {
      // 生命周期观察回调失败不影响会话关闭结果; 下次调度扫描会重新校验.
    }

    const reply = persisted
      ? `会话 ${formatLifecycleSession(normalizedSession)} 已停止并保存, 可恢复。`
      : `会话 ${formatLifecycleSession(normalizedSession)} 已停止, 但尚无 transcript 文件, 因此不能恢复。`;
    return {
      session: normalizedSession,
      reply: forceAllowed && busy ? `已中断正在执行的任务。${reply}` : reply,
      stoppedInstances,
      forced: forceAllowed && busy,
    };
  }

  /**
   * 仅中断指定工作会话正在执行的任务并保留会话活跃。
   *
   * 未指定目标时 smart 模式取默认工作会话, direct 模式取当前 route 绑定会话。
   *
   * @param options 会话 ID 或选择器与 route。
   * @returns 中断结果。
   */
  async abortSession(options: {
    sessionId?: string;
    selector?: string;
    routeId?: string;
  }): Promise<AbortSessionResult> {
    const snapshot = await this.options.registry.readSnapshot();
    const target = this.resolveTarget(snapshot, {
      sessionId: options.sessionId,
      selector: options.selector,
      allowDefault: true,
      routeId: options.routeId,
    });
    if (target.sessionId === snapshot.router.routerSessionId) {
      throw new SessionLifecycleError(
        "session_forbidden",
        "不能中断智能路由入口会话。",
      );
    }
    const runningInstances = Object.values(snapshot.instances).filter((instance) =>
      instance.sessionId === target.sessionId && instance.state === "running",
    );
    if (runningInstances.length === 0) {
      return {
        session: target,
        aborted: false,
        reply: `会话 ${formatLifecycleSession(target)} 当前没有正在执行的任务, 无需中断。`,
      };
    }
    const abort = this.options.workerManager.abort?.bind(this.options.workerManager);
    if (!abort) {
      throw new SessionLifecycleError("abort_failed", "当前 Hub 未接入任务中断能力, 未中断任务。");
    }
    const failures: string[] = [];
    let aborted = false;
    for (const instance of runningInstances) {
      try {
        const result = await abort(target.sessionId, instance.instanceId);
        if (result) {
          aborted = true;
        }
      } catch (error) {
        failures.push(describeLifecycleError(error));
      }
    }
    if (failures.length > 0) {
      throw new SessionLifecycleError(
        "abort_failed",
        `会话 ${formatLifecycleSession(target)} 中断失败: ${failures.join("; ")}。`,
      );
    }
    if (!aborted) {
      return {
        session: target,
        aborted: false,
        reply: `会话 ${formatLifecycleSession(target)} 当前没有正在执行的任务, 无需中断。`,
      };
    }
    return {
      session: target,
      aborted: true,
      reply: `已中断会话 ${formatLifecycleSession(target)} 正在执行的任务, 会话保持活跃。`,
    };
  }

  /**
   * 解析显式目标或按当前模式回退默认目标/route 绑定。
   *
   * @param snapshot registry 快照。
   * @param options 选择条件。
   * @returns 唯一目标会话。
   */
  private resolveTarget(
    snapshot: Awaited<ReturnType<ManagerRegistry["readSnapshot"]>>,
    options: {
      sessionId?: string;
      selector?: string;
      allowDefault: boolean;
      routeId?: string;
    },
  ): SessionIndexRecord {
    if (options.sessionId?.trim()) {
      const session = snapshot.sessions[options.sessionId.trim()];
      if (!session) {
        throw new SessionLifecycleError("session_not_found", `未找到会话: ${options.sessionId}。`);
      }
      return session;
    }
    if (options.selector?.trim()) {
      return resolveLifecycleSelector(options.selector, snapshot);
    }
    if (!options.allowDefault) {
      throw new SessionLifecycleError("session_not_found", "未指定目标会话。");
    }
    if (snapshot.router.mode === "smart") {
      const defaultId = snapshot.router.defaultTargetSessionId;
      const session = defaultId ? snapshot.sessions[defaultId] : undefined;
      if (!session) {
        throw new SessionLifecycleError(
          "session_not_found",
          "当前没有默认工作会话, 没有可操作的目标; 请指定会话索引或名称。",
        );
      }
      return session;
    }
    const route = options.routeId && Object.hasOwn(snapshot.routes, options.routeId)
      ? snapshot.routes[options.routeId]
      : undefined;
    const session = route ? snapshot.sessions[route.sessionId] : undefined;
    if (!session) {
      throw new SessionLifecycleError(
        "session_not_found",
        "当前 route 没有绑定会话, 请指定会话索引或名称。",
      );
    }
    return session;
  }

  /**
   * 按 worker facade 或 registry 查找活跃 owner。
   *
   * @param sessionId 会话 ID。
   * @param preferredMode 可选首选模式。
   * @returns 活跃 owner 或 undefined。
   */
  private async resolveOwner(
    sessionId: string,
    preferredMode?: RuntimeMode,
  ): Promise<WorkerInstanceRecord | undefined> {
    if (this.options.workerManager.getAvailableOwner) {
      const available = await this.options.workerManager.getAvailableOwner(sessionId);
      if (available) {
        return available;
      }
    }
    const snapshot = await this.options.registry.readSnapshot();
    const owners = [...Object.values(snapshot.instances)].reverse().filter((instance) =>
      instance.sessionId === sessionId && isActiveWorkerInstance(instance),
    );
    return (preferredMode ? owners.find((instance) => instance.mode === preferredMode) : undefined) ??
      owners[0];
  }

  /**
   * 将 smart 模式默认工作目标切换到指定会话, 不改变微信入口绑定。
   *
   * @param sessionId 目标会话 ID。
   * @returns 无返回值。
   */
  private async setSmartDefaultTarget(sessionId: string): Promise<void> {
    const snapshot = await this.options.registry.readSnapshot();
    await this.options.registry.setRouterState({
      ...snapshot.router,
      defaultTargetSessionId: sessionId,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * 将指定微信 route 绑定到 owner, 并递增 generation。
   *
   * @param routeId 微信 route。
   * @param owner 目标 worker owner。
   * @returns 无返回值。
   */
  private async bindRoute(routeId: string, owner: WorkerInstanceRecord): Promise<void> {
    const snapshot = await this.options.registry.readSnapshot();
    const oldRoute = Object.hasOwn(snapshot.routes, routeId)
      ? snapshot.routes[routeId]
      : undefined;
    const route: RouteRecord = {
      sessionId: owner.sessionId,
      workerInstanceId: owner.instanceId,
      generation: (oldRoute?.generation ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    await this.options.registry.setRoute(routeId, route);
  }

  /**
   * 清理指向已关闭会话的默认目标与失效 route 绑定。
   *
   * @param sessionId 已关闭会话 ID。
   * @returns 无返回值。
   */
  private async clearTargetReferences(sessionId: string): Promise<void> {
    const snapshot = await this.options.registry.readSnapshot();
    if (
      snapshot.router.defaultTargetSessionId === sessionId ||
      snapshot.router.directSessionId === sessionId
    ) {
      const router = { ...snapshot.router };
      if (router.defaultTargetSessionId === sessionId) delete router.defaultTargetSessionId;
      if (router.directSessionId === sessionId) delete router.directSessionId;
      await this.options.registry.setRouterState({
        ...router,
        updatedAt: new Date().toISOString(),
      });
    }
    for (const [routeId, route] of Object.entries(snapshot.routes)) {
      if (route.sessionId === sessionId) {
        await this.options.registry.setRoute(routeId, null);
      }
    }
  }
}

/**
 * 规范化可选初始任务, 空白字符串视为非法。
 *
 * @param value 原始任务正文。
 * @returns 去除首尾空白后的任务或 undefined。
 */
function normalizeTask(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new SessionLifecycleError("task_invalid", "初始任务正文不能为空。");
  }
  return trimmed;
}

/**
 * 提取可安全展示的生命周期错误说明。
 *
 * @param error 原始异常。
 * @returns 中文错误说明。
 */
function describeLifecycleError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return "会话操作失败, 结果未确认。";
}

/**
 * 仅用于只读项目列表的路径边界判断, 不替代创建/恢复时的真实路径校验。
 *
 * @param projectPath 项目登记路径。
 * @param allowedRoots 授权根目录列表。
 * @returns 路径位于任一授权根内时返回 true。
 */
function isLexicallyWithinAllowedRoots(projectPath: string, allowedRoots: string[]): boolean {
  if (!isAbsolute(projectPath)) {
    return false;
  }
  const normalizedProject = normalizeForComparison(resolve(projectPath));
  return allowedRoots.some((root) => {
    if (!isAbsolute(root)) {
      return false;
    }
    const normalizedRoot = normalizeForComparison(resolve(root));
    const relativePath = relative(normalizedRoot, normalizedProject);
    return relativePath === "" || (
      relativePath !== ".." &&
      !relativePath.startsWith(`..${sep}`) &&
      !isAbsolute(relativePath)
    );
  });
}

/**
 * 按当前平台规范化路径比较文本。
 *
 * @param value 已 resolve 的路径。
 * @returns Windows 忽略大小写后的路径。
 */
function normalizeForComparison(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/**
 * 判断 Pi session transcript 是否已落盘。
 *
 * @param sessionFile session JSONL 路径。
 * @returns 普通文件存在时返回 true。
 */
async function isPersistedSessionFile(sessionFile: string): Promise<boolean> {
  try {
    return (await stat(sessionFile)).isFile();
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/**
 * 判断值是否为 Node.js 文件系统错误。
 *
 * @param error 待检查值。
 * @returns 带有错误代码时返回 true。
 */
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
