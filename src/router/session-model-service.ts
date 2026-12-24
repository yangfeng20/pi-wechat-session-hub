import type { ConfigurationStore } from "../config/store.ts";
import type { ManagerRegistry } from "../registry/manager-registry.ts";
import type { GatewayWorkerService } from "../runtime/gateway-worker-manager.ts";
import {
  modelsEqual,
  WorkerModelError,
  type WorkerModel,
} from "../runtime/worker-model.ts";
import {
  isPendingExpired,
  SessionModelStore,
  type SessionModelRecord,
} from "./model-store.ts";
import { selectCandidate } from "../runtime/model-failover.ts";
import { matchModelsByQuery } from "./model-intent.ts";

/** 模型管理服务所需的隔离依赖。 */
export interface SessionModelServiceOptions {
  store: SessionModelStore;
  workerManager: GatewayWorkerService;
  registry: ManagerRegistry;
  configStore: ConfigurationStore;
}

/**
 * 管理各会话独立的模型状态: 查询、切换、默认恢复、上一个模型恢复与失败兜底。
 *
 * 切换只写最小模型标识; 回读不等于远端成功, 只有后续真实回复成功才确认模型可用。
 */
export class SessionModelService {
  private readonly store: SessionModelStore;
  private readonly workerManager: GatewayWorkerService;
  private readonly registry: ManagerRegistry;
  private readonly configStore: ConfigurationStore;
  private readonly switchQueues = new Map<string, Promise<void>>();

  /**
   * 创建模型管理服务。
   *
   * @param options 隔离依赖。
   */
  constructor(options: SessionModelServiceOptions) {
    this.store = options.store;
    this.workerManager = options.workerManager;
    this.registry = options.registry;
    this.configStore = options.configStore;
  }

  /**
   * 准备目标会话: 忙时拒绝, 已保存会话先恢复原 owner 再管理。
   *
   * @param sessionId 目标会话 ID。
   * @param instanceId 可选实例 ID。
   * @returns 不可管理时返回中文原因; 可管理时返回 undefined。
   */
  async prepareTarget(sessionId: string, instanceId?: string): Promise<string | undefined> {
    if (!this.workerManager.getAvailableOwner) {
      return undefined;
    }
    let owner = await this.workerManager.getAvailableOwner(sessionId, instanceId);
    if (owner?.state === "running") {
      return "会话正在执行任务, 请等待当前任务结束后再切换模型。";
    }
    if (!owner) {
      const snapshot = await this.registry.readSnapshot();
      const session = snapshot.sessions[sessionId];
      if (!session) {
        return `未找到目标会话 ${sessionId}, 本轮未修改任何模型。`;
      }
      await this.workerManager.resume(session.sessionId, session.mode);
      owner = await this.workerManager.getAvailableOwner(sessionId, instanceId);
    }
    if (!owner) {
      return "会话没有可用 worker, 请先恢复会话后再切换模型。";
    }
    return owner.state === "running"
      ? "会话正在执行任务, 请等待当前任务结束后再切换模型。"
      : undefined;
  }

  /**
   * 初始化路由会话模型: 仅首次应用显式配置, 重启不覆盖已选模型。
   *
   * @param sessionId 路由会话 ID。
   * @param instanceId 可选实例 ID。
   * @returns 无返回值。
   */
  async initializeRouterModel(sessionId: string, instanceId?: string): Promise<void> {
    if (await this.store.get(sessionId)) {
      return;
    }
    const configured = await this.readConfiguredModel(sessionId);
    if (!configured || !this.workerManager.setSessionModel) {
      return;
    }
    const prepared = await this.prepareTarget(sessionId, instanceId);
    if (prepared) {
      return;
    }
    const piCurrent = (await this.inspectSafe(sessionId, instanceId))?.current;
    try {
      await this.workerManager.setSessionModel(sessionId, configured, instanceId);
      await this.store.update<SessionModelRecord>(sessionId, () => ({
        sessionId,
        current: configured,
        ...(piCurrent ? { previous: piCurrent, verifiedFallback: piCurrent } : {}),
        currentVerified: false,
        defaultModel: configured,
        updatedAt: new Date().toISOString(),
      }));
    } catch {
      // 初始化失败不阻断路由开启, 后续沿用 Pi 当前模型。
    }
  }

  /**
   * 列出目标会话的可用模型, 并标注当前模型。
   *
   * @param originSessionId 指令来源会话, 用于待选绑定。
   * @param targetSessionId 要切换模型的目标会话。
   * @param instanceId 可选的目标实例 ID。
   * @returns 面向用户的模型列表。
   */
  async list(
    originSessionId: string,
    targetSessionId: string,
    instanceId?: string,
  ): Promise<string> {
    const prepared = await this.prepareTarget(targetSessionId, instanceId);
    if (prepared) {
      return prepared;
    }
    const inspected = await this.inspect(targetSessionId, instanceId);
    if (!inspected) {
      return MODEL_CAPABILITY_MESSAGE;
    }
    const record = await this.ensureRecord(targetSessionId, inspected.current);
    const current = record.current ?? inspected.current;
    if (inspected.available.length === 0) {
      return "未查询到可用模型; 可在 Pi 中确认 provider 配置后重试。";
    }
    const rows = inspected.available.map((model, index) =>
      `${index + 1}. ${formatModel(model)}${modelsEqual(current, model) ? "（当前）" : ""}`
    );
    await this.store.update(originSessionId, (record) => ({
      ...(record ?? { sessionId: originSessionId, currentVerified: false }),
      sessionId: originSessionId,
      pending: {
        query: "可用模型列表",
        candidates: inspected.available,
        targetSessionId,
        createdAt: new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
    }));
    return [
      `**可用模型** · ${await this.label(targetSessionId)}`,
      rows.join("\n"),
      "选择模型: 直接发送序号, 或使用 `/router model <序号或关键词>`; 5 分钟内有效。",
    ].join("\n\n");
  }

  /**
   * 展示目标会话的模型状态与兜底信息。
   *
   * @param originSessionId 指令来源会话。
   * @param targetSessionId 目标会话。
   * @param instanceId 可选的目标实例 ID。
   * @returns 面向用户的状态文本。
   */
  async status(
    originSessionId: string,
    targetSessionId: string,
    instanceId?: string,
  ): Promise<string> {
    void originSessionId;
    const prepared = await this.prepareTarget(targetSessionId, instanceId);
    if (prepared) {
      return prepared;
    }
    const inspected = await this.inspectSafe(targetSessionId, instanceId);
    const record = await this.ensureRecord(targetSessionId, inspected?.current);
    const current = inspected?.current;
    const verified = current && record.currentVerified && modelsEqual(record.current, current);
    const defaultModel = await this.resolveDefaultModel(targetSessionId, record);
    const lines = [
      `**模型状态** · ${await this.label(targetSessionId)}`,
      `当前模型: ${current ? formatModel(current) : "未知"}${!current ? "(Pi 读取失败)" : verified ? "（已由真实回复确认）" : "（等待本轮真实回复确认）"}`,
      `上一个模型: ${record.previous ? formatModel(record.previous) : "无"}`,
      `已知可用兜底: ${record.verifiedFallback ? formatModel(record.verifiedFallback) : "无"}`,
      `默认模型: ${defaultModel ? formatModel(defaultModel) : "未配置, 沿用 Pi 设置"}`,
    ];
    if (!current && record.current) {
      lines.push(`Hub 上次记录: ${formatModel(record.current)}, 不是实时状态。`);
    } else if (inspected?.current && record.current && !modelsEqual(inspected.current, record.current)) {
      lines.push(`Hub 上次记录: ${formatModel(record.current)}。当前以 Pi 实测为准。`);
    }
    if (record.pending) {
      lines.push(isPendingExpired(record.pending)
        ? "待选模型: 已过期, 请重新选择。"
        : `待选模型: “${record.pending.query}” 有 ${record.pending.candidates.length} 个候选, 发送序号选择。`);
    }
    return lines.join("\n\n");
  }

  /**
   * 按关键词或完整 provider/id 切换模型; 多候选时先给编号并保存待选。
   *
   * @param originSessionId 指令来源会话, 用于绑定待选。
   * @param targetSessionId 要切换模型的目标会话。
   * @param query 用户关键词或完整 provider/id。
   * @param instanceId 可选的目标实例 ID。
   * @returns 面向用户的切换结果。
   */
  async switchByQuery(
    originSessionId: string,
    targetSessionId: string,
    query: string,
    instanceId?: string,
  ): Promise<string> {
    const prepared = await this.prepareTarget(targetSessionId, instanceId);
    if (prepared) {
      return prepared;
    }
    const inspected = await this.inspect(targetSessionId, instanceId);
    if (!inspected) {
      return MODEL_CAPABILITY_MESSAGE;
    }
    await this.ensureRecord(targetSessionId, inspected.current);
    const matches = matchModelsByQuery(inspected.available, query);
    if (matches.length === 0) {
      return `未找到匹配“${query}”的模型。发送 \`/router model list\` 查看可用模型。`;
    }
    if (matches.length > 1) {
      await this.store.update(originSessionId, (record) => ({
        ...(record ?? { sessionId: originSessionId, currentVerified: false }),
        sessionId: originSessionId,
        pending: {
          query,
          candidates: matches,
          targetSessionId,
          createdAt: new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      }));
      const rows = matches.map((model, index) => `${index + 1}. ${formatModel(model)}`);
      return [
        `“${query}” 匹配到 ${matches.length} 个模型:`,
        rows.join("\n"),
        "发送序号选择; 5 分钟内有效, 超时需重新选择。",
      ].join("\n\n");
    }
    return this.applySwitch(originSessionId, targetSessionId, matches[0], instanceId);
  }

  /**
   * 判断指令来源会话是否存在未过期的待选模型。
   *
   * @param originSessionId 指令来源会话。
   * @returns 存在有效待选时返回 true。
   */
  async hasPending(originSessionId: string): Promise<boolean> {
    const record = await this.store.get(originSessionId);
    return Boolean(record?.pending && !isPendingExpired(record.pending));
  }

  /**
   * 用序号选择上一次保存的待选模型。
   *
   * @param originSessionId 指令来源会话, 待选以该会话为键保存。
   * @param index 1 起的候选序号。
   * @param instanceId 可选的目标实例 ID。
   * @returns 面向用户的选择结果。
   */
  async selectPending(
    originSessionId: string,
    index: number,
    instanceId?: string,
  ): Promise<string> {
    const record = await this.store.get(originSessionId);
    if (!record?.pending) {
      return "当前没有待选模型。请先发送要使用的模型名称或关键词。";
    }
    if (isPendingExpired(record.pending)) {
      await this.clearPending(originSessionId);
      return "待选模型已过期, 请重新选择模型。";
    }
    if (!Number.isSafeInteger(index) || index < 1 || index > record.pending.candidates.length) {
      return `序号超出范围, 当前共有 ${record.pending.candidates.length} 个候选模型。`;
    }
    const pending = record.pending;
    const model = pending.candidates[index - 1];
    const snapshot = await this.registry.readSnapshot();
    if (!snapshot.sessions[pending.targetSessionId]) {
      await this.clearPending(originSessionId);
      return "目标会话已不存在, 待选已失效, 未修改任何模型。";
    }
    const inspected = await this.inspectSafe(pending.targetSessionId, instanceId);
    if (!inspected?.available.some((candidate) => modelsEqual(candidate, model))) {
      await this.clearPending(originSessionId);
      return "候选模型已变化, 请重新查询可用模型后再选择, 未修改任何模型。";
    }
    return this.applySwitch(originSessionId, pending.targetSessionId, model, instanceId);
  }

  /**
   * 恢复默认模型: 优先使用配置中的 routing.model, 否则沿用首次实测的 Pi 默认模型。
   *
   * @param originSessionId 指令来源会话。
   * @param targetSessionId 目标会话。
   * @param instanceId 可选的目标实例 ID。
   * @returns 面向用户的恢复结果。
   */
  async restoreDefault(
    originSessionId: string,
    targetSessionId: string,
    instanceId?: string,
  ): Promise<string> {
    const prepared = await this.prepareTarget(targetSessionId, instanceId);
    if (prepared) {
      return prepared;
    }
    const inspected = await this.inspectSafe(targetSessionId, instanceId);
    const record = await this.ensureRecord(targetSessionId, inspected?.current);
    const defaultModel = await this.resolveDefaultModel(targetSessionId, record);
    if (!defaultModel) {
      return "尚未确定默认模型; 请先让会话成功回复一次或配置 routing.model。";
    }
    return this.applySwitch(originSessionId, targetSessionId, defaultModel, instanceId, true);
  }

  /**
   * 切回上一个模型。
   *
   * @param originSessionId 指令来源会话。
   * @param targetSessionId 目标会话。
   * @param instanceId 可选的目标实例 ID。
   * @returns 面向用户的恢复结果。
   */
  async restorePrevious(
    originSessionId: string,
    targetSessionId: string,
    instanceId?: string,
  ): Promise<string> {
    const prepared = await this.prepareTarget(targetSessionId, instanceId);
    if (prepared) {
      return prepared;
    }
    const inspected = await this.inspectSafe(targetSessionId, instanceId);
    const record = await this.ensureRecord(targetSessionId, inspected?.current);
    if (!record.previous) {
      return "没有上一个模型可切回。";
    }
    return this.applySwitch(originSessionId, targetSessionId, record.previous, instanceId);
  }

  /** 路由入口专用. 只使用配置中的候选, 不把旧会话里已失效的自身当作兜底. */
  async routerChain(sessionId: string): Promise<string[] | undefined> {
    const { config } = await this.configStore.load();
    const { model, fallbackModels } = config.routing;
    if (!model) return;
    const { router } = await this.registry.readSnapshot();
    if (router.routerSessionId !== sessionId) throw new WorkerModelError("model_verification_failed");
    const record = await this.store.get(sessionId);
    const override = record?.routerOverride;
    const primary = model.provider + "/" + model.id;
    return [...new Set([...(override ? [override.provider + "/" + override.id] : []),
      primary, ...(fallbackModels ?? [])])];
  }

  /** 仅对同一入口实例按序选型, 回读不一致或状态未知时停止, 不把选型当成调用成功. */
  async selectRouterModel(sessionId: string, instanceId: string | undefined, chain: string[], start: number) {
    return this.runSerialized(sessionId, async () => {
      const live = await this.inspect(sessionId, instanceId);
      if (!live || !this.workerManager.setSessionModel) throw new WorkerModelError("model_verification_failed");
      return selectCandidate(chain, start, async name => {
        const target = live.available.find(item => item.provider + "/" + item.id === name);
        if (!target) return false;
        if (!modelsEqual(live.current, target)) {
          try {
            const actual = await this.workerManager.setSessionModel!(sessionId, target, instanceId);
            if (!modelsEqual(actual, target)) throw new WorkerModelError("model_verification_failed");
          } catch (error) {
            if (error instanceof WorkerModelError && error.code === "model_not_found") return false;
            throw error;
          }
        }
        await this.store.update(sessionId, record => ({
          ...record, sessionId, current: target,
          currentVerified: Boolean(record?.currentVerified && modelsEqual(record.current, target)),
          verifiedFallback: undefined, updatedAt: new Date().toISOString(),
        }));
        return true;
      });
    });
  }

  /** 标记已失败的模型不可用, 避免状态页继续声称该模型已验证. */
  async invalidateRouterModel(sessionId: string, name: string) {
    await this.store.update(sessionId, record => record?.current &&
      record.current.provider + "/" + record.current.id === name
      ? { ...record, currentVerified: false, updatedAt: new Date().toISOString() } : record);
  }

  /**
   * 在真实回复成功后确认当前模型可用。
   *
   * @param sessionId 刚刚成功回复的会话 ID。
   * @returns 无返回值。
   */
  async onPromptSuccess(sessionId: string): Promise<void> {
    const record = await this.store.get(sessionId);
    if (!record?.current) {
      return;
    }
    await this.store.update(sessionId, (current) => current && ({
      ...current,
      currentVerified: true,
      updatedAt: new Date().toISOString(),
    }));
  }

  /**
   * 在真实回复失败后恢复已知可用兜底模型; 未确认的新模型不会被当作可用。
   *
   * @param sessionId 刚刚失败的会话 ID。
   * @param error 失败原因, 只用于脱敏分类。
   * @returns 是否成功恢复了兜底模型。
   */
  async onPromptFailure(sessionId: string, error: unknown): Promise<boolean> {
    if (!(error instanceof WorkerModelError)) {
      return false;
    }
    const record = await this.store.get(sessionId);
    if (!record?.current || !this.workerManager.setSessionModel) {
      return false;
    }
    const fallback = record.verifiedFallback;
    if (!fallback || modelsEqual(record.current, fallback)) {
      return false;
    }
    return this.runSerialized(sessionId, async () => {
      const fresh = await this.store.get(sessionId);
      if (!fresh?.current || !fresh.verifiedFallback || modelsEqual(fresh.current, fresh.verifiedFallback)) {
        return false;
      }
      const target = fresh.verifiedFallback;
      try {
        const actual = await this.workerManager.setSessionModel!(sessionId, target);
        if (!modelsEqual(actual, target)) return false;
        await this.store.update(sessionId, (current) => current && ({
          ...current,
          previous: undefined,
          current: target,
          currentVerified: true,
          verifiedFallback: undefined,
          updatedAt: new Date().toISOString(),
        }));
        return true;
      } catch {
        return false;
      }
    });
  }

  /**
   * 容错读取模型状态, 查询失败时只使用本地已持久化状态。
   *
   * @param sessionId 目标会话。
   * @param instanceId 可选实例 ID。
   * @returns 模型查询结果或 undefined。
   */
  private async inspectSafe(
    sessionId: string,
    instanceId?: string,
  ): Promise<{ current?: WorkerModel; available: WorkerModel[] } | undefined> {
    try {
      return await this.inspect(sessionId, instanceId);
    } catch {
      return undefined;
    }
  }

  /**
   * 读取当前模型与可用模型; 不支持时返回 undefined, 不向用户会话发送探针。
   *
   * @param sessionId 目标会话。
   * @param instanceId 可选实例 ID。
   * @returns 模型查询结果或 undefined。
   */
  private async inspect(
    sessionId: string,
    instanceId?: string,
  ): Promise<{ current?: WorkerModel; available: WorkerModel[] } | undefined> {
    if (!this.workerManager.inspectModels) {
      return undefined;
    }
    return this.workerManager.inspectModels(sessionId, instanceId);
  }

  /**
   * 首次接触会话时建立基线: 记录 Pi 当前模型为已知可用兜底和默认模型。
   *
   * @param sessionId 目标会话。
   * @param current Pi 当前模型。
   * @returns 当前模型状态记录。
   */
  private async ensureRecord(
    sessionId: string,
    current?: WorkerModel,
  ): Promise<SessionModelRecord> {
    const existing = await this.store.get(sessionId);
    if (existing && (existing.current || !current)) {
      return existing;
    }
    const baseline = current;
    const record: SessionModelRecord = {
      ...existing,
      sessionId,
      currentVerified: false,
      updatedAt: new Date().toISOString(),
    };
    if (baseline) {
      record.current = baseline;
      record.verifiedFallback = baseline;
      record.defaultModel = baseline;
    }
    const created = await this.store.update<SessionModelRecord>(sessionId, (latest) => latest?.current ? latest : record);
    return created ?? record;
  }

  /**
   * 解析默认模型: 配置优先, 否则首次实测基线。
   *
   * @param sessionId 目标会话。
   * @param record 当前模型状态。
   * @returns 默认模型或 undefined。
   */
  private async resolveDefaultModel(
    sessionId: string,
    record: SessionModelRecord,
  ): Promise<WorkerModel | undefined> {
    const configured = await this.readConfiguredModel(sessionId);
    return configured ?? record.defaultModel;
  }

  /**
   * 读取配置中的可选默认模型。
   *
   * @returns 最小模型标识或 undefined。
   */
  private async readConfiguredModel(sessionId?: string): Promise<WorkerModel | undefined> {
    if (sessionId === undefined) {
      return undefined;
    }
    const snapshot = await this.registry.readSnapshot();
    if (snapshot.router.routerSessionId !== sessionId) {
      return undefined;
    }
    try {
      const { config } = await this.configStore.load();
      const configured = config.routing.model;
      return configured ? { provider: configured.provider, id: configured.id } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 清除指令来源会话上的待选状态。
   *
   * @param originSessionId 指令来源会话。
   * @returns 无返回值。
   */
  private async clearPending(originSessionId: string): Promise<void> {
    await this.store.update(originSessionId, (record) =>
      record && ({ ...record, pending: undefined, updatedAt: new Date().toISOString() })
    );
  }

  /**
   * 实际执行模型切换, 并在失败时保留或恢复原可用模型。
   *
   * @param originSessionId 指令来源会话。
   * @param targetSessionId 目标会话。
   * @param model 目标模型。
   * @param instanceId 可选实例 ID。
   * @returns 面向用户的切换结果。
   */
  private async applySwitch(
    originSessionId: string,
    targetSessionId: string,
    model: WorkerModel,
    instanceId?: string,
    resetDefault = false,
  ): Promise<string> {
    return this.runSerialized(targetSessionId, async () => {
      if (!this.workerManager.setSessionModel) {
        return MODEL_CAPABILITY_MESSAGE;
      }
      const prepared = await this.prepareTarget(targetSessionId, instanceId);
      if (prepared) {
        return prepared;
      }
      const before = await this.store.get(targetSessionId);
      const catalogue = await this.inspectSafe(targetSessionId, instanceId);
      const live = catalogue?.current;
      const old = live ?? before?.current;
      const targetLabel = await this.label(targetSessionId);
      const prior = old && !modelsEqual(old, model) && (before?.currentVerified || !modelsEqual(before?.current, old))
        ? old
        : before?.verifiedFallback;
      const fallback = modelsEqual(prior, model) ? undefined : prior;
      let verified: WorkerModel;
      try {
        verified = await this.workerManager.setSessionModel(targetSessionId, model, instanceId);
        if (!modelsEqual(verified, model)) throw new WorkerModelError("model_verification_failed");
      } catch (error) {
        const restoreTarget = fallback ?? old;
        let restored = false;
        if (restoreTarget && !modelsEqual(restoreTarget, model)) {
          try {
            const actual = await this.workerManager.setSessionModel(targetSessionId, restoreTarget, instanceId);
            restored = modelsEqual(actual, restoreTarget);
            if (restored && !modelsEqual(old, restoreTarget)) {
              await this.store.update(targetSessionId, (record) => record && ({
                ...record,
                current: restoreTarget,
                currentVerified: true,
                previous: undefined,
                verifiedFallback: undefined,
                updatedAt: new Date().toISOString(),
              }));
            }
          } catch {
            restored = false;
          }
        }
        const code = error instanceof WorkerModelError ? error.code : "model_error";
        const missing = code === "model_not_found" && catalogue && !catalogue.available.some(item => modelsEqual(item, model));
        const reason = error instanceof WorkerModelError
          ? error.message
          : "模型切换失败, 本轮没有可验证的结果。";
        return [
          `切换失败(${code}): ${reason}`,
          ...(missing ? ["当前 Pi 进程的模型列表没有该型号. 若刚更新过模型, 请在本机执行 /wx restart 后再切换."] : []),
          restored
            ? missing
              ? `已切回 ${formatModel(restoreTarget)}, 不代表该模型当前可用.`
              : `已恢复已知可用模型 ${formatModel(restoreTarget)}。`
            : restoreTarget
              ? `已知可用模型 ${formatModel(restoreTarget)} 仍保留在记录中, 请稍后重试。`
              : "没有可恢复的已知可用模型, 请稍后重试。",
        ].join("\n");
      }
      await this.store.update(targetSessionId, (record) => ({
        ...(record ?? { sessionId: targetSessionId, currentVerified: false }),
        sessionId: targetSessionId,
        previous: modelsEqual(old, model) ? record?.previous : old ?? record?.previous,
        current: model,
        currentVerified: Boolean(record?.currentVerified && modelsEqual(record.current, model)),
        ...(targetSessionId === originSessionId ? { routerOverride: resetDefault ? undefined : model } : {}),
        verifiedFallback: fallback,
        defaultModel: record?.defaultModel,
        updatedAt: new Date().toISOString(),
      }));
      await this.clearPending(originSessionId);
      return [
        `已将 ${targetLabel} 的模型切换为 ${formatModel(model)}。`,
        `以真实回复确认可用性; 兜底: ${fallback ? formatModel(fallback) : "暂无其他模型"}。`,
      ].join("\n");
    });
  }

  /**
   * 按目标会话串行执行写操作, 避免并发切换互相覆盖。
   *
   * @param sessionId 目标会话 ID。
   * @param task 待串行执行的任务。
   * @returns 任务结果。
   */
  private async runSerialized<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.switchQueues.get(sessionId) ?? Promise.resolve();
    let release = (): void => undefined;
    const current = new Promise<void>((resolveQueue) => {
      release = resolveQueue;
    });
    this.switchQueues.set(sessionId, current);
    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.switchQueues.get(sessionId) === current) {
        this.switchQueues.delete(sessionId);
      }
    }
  }

  /**
   * 生成会话的简短可读标签。
   *
   * @param sessionId 会话 ID。
   * @returns 含索引与名称的标签。
   */
  private async label(sessionId: string): Promise<string> {
    const snapshot = await this.registry.readSnapshot();
    const session = snapshot.sessions[sessionId];
    return session ? `#${session.publicIndex ?? "?"} ${session.name ?? session.projectAlias}` : sessionId;
  }
}

/** 未接入模型能力时的统一提示。 */
const MODEL_CAPABILITY_MESSAGE = "当前 Hub 未接入会话模型管理能力, 无法执行模型切换。";

/**
 * 以 provider/id 形式可读地展示模型。
 *
 * @param model 模型标识。
 * @returns 可读模型名称; 未提供时返回“未知模型”。
 */
function formatModel(model: WorkerModel | undefined): string {
  if (!model) {
    return "未知模型";
  }
  return `${model.provider}/${model.id}${model.name ? ` (${model.name})` : ""}`;
}
