import type { PromptMedia } from "../gateway/inbound-images.ts";
import type { RuntimeMode } from "../config/types.ts";
import { ManagerRegistry } from "../registry/manager-registry.ts";
import type { SessionIndexRecord, WorkerInstanceRecord } from "../registry/types.ts";
import { BackgroundWorkerManager, BackgroundWorkerManagerError } from "./background-worker-manager.ts";
import { UiWorkerManager } from "./ui-worker-manager.ts";
import type { WorkerModel } from "./worker-model.ts";

/**
 * Gateway router 所需的统一 Pi worker 生命周期接口。
 */
export interface GatewayWorkerService {
  startNew(projectAlias: string, name?: string, mode?: RuntimeMode, profile?: SessionIndexRecord["taskProfile"]): Promise<SessionIndexRecord>;
  resume(sessionId: string, mode?: RuntimeMode): Promise<SessionIndexRecord>;
  prompt(sessionId: string, message: string, instanceId?: string, media?: PromptMedia): Promise<string>;
  abort?(sessionId: string, instanceId?: string): Promise<boolean>;
  stop(sessionId: string, abortRunning?: boolean, instanceId?: string): Promise<void>;
  getAvailableOwner?(sessionId: string, preferredInstanceId?: string): Promise<WorkerInstanceRecord | undefined>;
  inspectModels?(sessionId: string, instanceId?: string): Promise<{ current?: WorkerModel; available: WorkerModel[] }>;
  setSessionModel?(sessionId: string, model: WorkerModel, instanceId?: string): Promise<WorkerModel>;
  stopAll(): Promise<void>;
  listSessions(): Promise<SessionIndexRecord[]>;
}

/**
 * 按微信 route 选中的 Pi runtime mode 将消息和生命周期操作分发给后台或 UI worker manager。
 */
export class GatewayWorkerManager implements GatewayWorkerService {
  /**
   * 创建跨模式的 worker manager facade。
   *
   * @param background 后台 Pi RPC worker manager。
   * @param ui 可见 Pi TUI worker manager。
   * @param registry session owner registry。
   */
  constructor(
    private readonly background: BackgroundWorkerManager,
    private readonly ui: UiWorkerManager,
    private readonly registry: ManagerRegistry,
  ) {}

  /**
   * 按请求模式创建一个 Pi session。
   *
   * @param projectAlias 已登记项目 alias。
   * @param name 可选显示名称。
   * @param mode background 或 ui, 缺省按配置选择。
   * @returns 新创建 session 索引。
   */
  async startNew(
    projectAlias: string,
    name?: string,
    mode: RuntimeMode = "background",
    profile?: SessionIndexRecord["taskProfile"],
  ): Promise<SessionIndexRecord> {
    if (mode === "ui") {
      return this.ui.startNew(projectAlias, name);
    }
    return this.background.startNew(projectAlias, name, mode, profile);
  }

  /**
   * 绑定到已可用 runtime; 需要指定模式时启动或复用该模式的 runtime, 允许与其他 Pi runtime 并存。
   *
   * @param sessionId Pi session ID。
   * @param mode 可选强制恢复模式。
   * @returns 已恢复或已绑定的 session。
   */
  async resume(sessionId: string, mode?: RuntimeMode): Promise<SessionIndexRecord> {
    const snapshot = await this.registry.readSnapshot();
    const session = snapshot.sessions[sessionId];
    if (!session) {
      return this.background.resume(sessionId);
    }
    const availableOwner = await this.getAvailableOwner(sessionId);
    const requestedMode = mode ?? availableOwner?.mode ?? "background";
    if (availableOwner?.mode === requestedMode) {
      return session;
    }
    return requestedMode === "ui"
      ? this.ui.resume(sessionId)
      : this.background.resume(sessionId);
  }

  /**
   * 根据 registry owner 模式向 Pi session 投递消息。
   *
   * @param sessionId Pi session ID。
   * @param message 用户消息正文。
   * @param instanceId 可选的指定路由 Pi runtime 实例 ID。
   * @returns 最终 assistant 回复文本。
   */
  async prompt(sessionId: string, message: string, instanceId?: string, media?: PromptMedia): Promise<string> {
    const owner = await this.getAvailableOwner(sessionId, instanceId);
    if (!owner) {
      throw new BackgroundWorkerManagerError(
        "worker_not_found",
        `session ${sessionId} 当前没有可用于微信路由的 Pi runtime。`,
      );
    }
    return owner.mode === "ui"
      ? this.ui.prompt(sessionId, message, owner.instanceId, media)
      : this.background.prompt(sessionId, message, owner.instanceId, media);
  }

  /**
   * 仅中断指定 session 某个 runtime 正在执行的任务, 不关闭 runtime。
   *
   * @param sessionId Pi session ID。
   * @param instanceId 可选的目标 runtime 实例 ID。
   * @returns 实际中断运行中的 turn 时返回 true; 当前空闲时返回 false。
   */
  async abort(sessionId: string, instanceId?: string): Promise<boolean> {
    const owner = instanceId
      ? await this.getAvailableOwner(sessionId, instanceId)
      : await this.getAvailableOwner(sessionId);
    if (!owner || (instanceId && owner.instanceId !== instanceId)) {
      throw new BackgroundWorkerManagerError(
        "worker_not_found",
        `session ${sessionId} 当前没有可中断任务的 Pi runtime。`,
      );
    }
    return owner.mode === "ui"
      ? this.ui.abort(sessionId, owner.instanceId)
      : this.background.abort(sessionId, owner.instanceId);
  }

  /**
   * 停止一个 session 当前的 runtime owner。
   *
   * @param sessionId Pi session ID。
   * @param abortRunning 是否明确允许 abort 正在运行的 turn。
   * @param instanceId 可选的指定路由 Pi runtime 实例 ID。
   * @returns 无返回值。
   */
  async stop(sessionId: string, abortRunning = false, instanceId?: string): Promise<void> {
    const owner = await this.getAvailableOwner(sessionId, instanceId);
    if (!owner || (instanceId && owner.instanceId !== instanceId)) {
      throw new BackgroundWorkerManagerError(
        "worker_not_found",
        `session ${sessionId} 当前没有可停止的 Pi runtime。`,
      );
    }
    if (owner.mode === "ui") {
      await this.ui.stop(sessionId, abortRunning, owner.instanceId);
      return;
    }
    await this.background.stop(sessionId, abortRunning);
  }

  /**
   * 按 route 选中的 owner 读取当前模型与可用模型, 不向用户 session 发送探针。
   *
   * @param sessionId Pi session ID。
   * @param instanceId 可选的目标实例 ID。
   * @returns 当前模型与可用模型列表。
   * @throws {BackgroundWorkerManagerError} 没有可用 owner 时抛出。
   */
  async inspectModels(
    sessionId: string,
    instanceId?: string,
  ): Promise<{ current?: WorkerModel; available: WorkerModel[] }> {
    const owner = await this.getAvailableOwner(sessionId, instanceId);
    if (!owner) {
      throw new BackgroundWorkerManagerError(
        "worker_not_found",
        `session ${sessionId} 当前没有可用于模型查询的 Pi runtime。`,
      );
    }
    return owner.mode === "ui"
      ? this.ui.inspectModels(sessionId, owner.instanceId)
      : this.background.inspectModels(sessionId, owner.instanceId);
  }

  /**
   * 按 route 选中的 owner 切换模型, 并返回回读核实的实际模型。
   *
   * @param sessionId Pi session ID。
   * @param model 目标模型。
   * @param instanceId 可选的目标实例 ID。
   * @returns 回读核实后的实际模型。
   * @throws {BackgroundWorkerManagerError} 没有可用 owner 时抛出。
   */
  async setSessionModel(
    sessionId: string,
    model: WorkerModel,
    instanceId?: string,
  ): Promise<WorkerModel> {
    const owner = await this.getAvailableOwner(sessionId, instanceId);
    if (!owner) {
      throw new BackgroundWorkerManagerError(
        "worker_not_found",
        `session ${sessionId} 当前没有可用于模型切换的 Pi runtime。`,
      );
    }
    return owner.mode === "ui"
      ? this.ui.setSessionModel(sessionId, model, owner.instanceId)
      : this.background.setSessionModel(sessionId, model, owner.instanceId);
  }

  /**
   * 只停止由 Gateway 管理的 background 子进程, UI tab 在 Gateway 停止时可断线后重连。
   *
   * @returns background worker 全部停止时正常结束。
   */
  async stopAll(): Promise<void> {
    await this.background.stopAll();
  }

  /**
   * 列出 registry 中的全部 Pi session。
   *
   * @returns 按最近活动时间倒序排列的 session。
   */
  async listSessions(): Promise<SessionIndexRecord[]> {
    const snapshot = await this.registry.readSnapshot();
    return Object.values(snapshot.sessions).sort((left, right) =>
      right.lastActivityAt.localeCompare(left.lastActivityAt),
    );
  }

  /**
   * 按首选实例或最近接入的可用 TUI 查找一个微信路由目标。
   *
   * @param sessionId Pi session ID。
   * @param preferredInstanceId 可选的路由绑定实例 ID。
   * @returns 可用路由目标; 没有可用实例时返回 undefined。
   */
  async getAvailableOwner(
    sessionId: string,
    preferredInstanceId?: string,
  ): Promise<WorkerInstanceRecord | undefined> {
    const snapshot = await this.registry.readSnapshot();
    if (preferredInstanceId) {
      const preferred = snapshot.instances[preferredInstanceId];
      if (
        preferred?.sessionId === sessionId &&
        this.hasAvailableOwner(preferred)
      ) {
        return preferred;
      }
    }
    const candidates = [...Object.values(snapshot.instances)].reverse().filter((instance) =>
      instance.sessionId === sessionId && this.hasAvailableOwner(instance),
    );
    return candidates.find((instance) => instance.mode === "ui") ?? candidates[0];
  }

  /**
   * 判断 registry owner 是否由当前 Gateway manager 持有可用连接。
   *
   * @param instance worker owner 记录。
   * @returns 运行态且当前 manager 可向其投递时返回 true。
   */
  hasAvailableOwner(instance: WorkerInstanceRecord): boolean {
    if (instance.state === "stale" || instance.state === "stopping") {
      return false;
    }
    return instance.mode === "background"
      ? this.background.hasWorker(instance.sessionId)
      : this.ui.hasConnection(instance.instanceId);
  }
}
