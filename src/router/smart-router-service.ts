import { reasons } from "../runtime/model-failover.ts";
import { WorkerTurnAbortedError } from "../runtime/worker-turn.ts";
import type { ConfigurationStore } from "../config/store.ts";
import type { ManagerConfiguration } from "../config/types.ts";
import { ProjectService } from "../projects/project-service.ts";
import type { ManagerRegistry } from "../registry/manager-registry.ts";
import { readSessionActivity, type SessionActivity } from "../lifecycle/session-activity.ts";
import type { RouteRecord, RouterStateRecord, SessionIndexRecord, WorkerInstanceRecord } from "../registry/types.ts";
import { BackgroundWorkerManagerError } from "../runtime/background-worker-manager.ts";
import type { GatewayWorkerService } from "../runtime/gateway-worker-manager.ts";
import { WorkerModelError, type WorkerModelErrorCode } from "../runtime/worker-model.ts";
import {
  buildRouterTurnEnvelope,
  classifyRouterIntent,
  type RouterDecision,
  type RouterEnvelopeContext,
  type RouterIntentHint,
  type RouterTurnSnapshot,
} from "./intent-router.ts";
import {
  classifyModelMessage,
  modelKeywords,
  parseModelSelectionReply,
  type ModelIntent,
} from "./model-intent.ts";
import type { SessionModelService } from "./session-model-service.ts";

/** 面向用户的路由失败错误, 消息固定且不含 provider 或异常原文。 */
export class RouterPromptError extends Error {
  /**
   * 创建脱敏路由错误。
   *
   * @param message 固定中文说明。
   */
  constructor(message: string) {
    super(message);
    this.name = "RouterPromptError";
  }
}

/** 受控路由轮次有效期, 超时后决策视为过期。 */
export const ROUTER_TURN_TTL_MS = 5 * 60 * 1000;

/** 协调器从路由轮次得到的结构化计划。 */
export type RouterPlan = { notice?: string } & (
  | { kind: "task"; decision: Extract<RouterDecision, { kind: "task" }> }
  | { kind: "review"; decision: Extract<RouterDecision, { kind: "review" }> }
  | { kind: "dispatch"; decision: Extract<RouterDecision, { kind: "dispatch" }>; intentHint: RouterIntentHint }
  | { kind: "ask"; decision: Extract<RouterDecision, { kind: "ask" }> }
  | { kind: "create"; decision: Extract<RouterDecision, { kind: "create" }> }
  | { kind: "resume"; decision: Extract<RouterDecision, { kind: "resume" }> }
  | { kind: "stop"; decision: Extract<RouterDecision, { kind: "stop" }> }
  | { kind: "abort"; decision: Extract<RouterDecision, { kind: "abort" }> }
  | { kind: "meta"; reply: string }
  | { kind: "none"; intentHint: RouterIntentHint });

/** 模型错误类别对应的中文说明, 不含 provider 原文。 */
const MODEL_ERROR_LABELS: Record<WorkerModelErrorCode, string> = {
  model_not_found: "404/未找到",
  model_unauthorized: "401/403/认证失败",
  model_rate_limited: "429/限流",
  model_timeout: "模型请求超时",
  model_error: "模型调用失败",
  model_verification_failed: "模型回读不一致",
};

/**
 * 智能路由模式的状态和 route 管理。
 *
 * 路由会话是 smart 模式的微信入口, defaultTargetSessionId 是自然语言
 * 消息默认要委派的工作会话。两者始终分开保存。
 */
export class SmartRouterService {
  private readonly activeTurns = new Map<string, RouterTurnSnapshot>();

  /**
   * 创建智能路由服务。
   *
   * @param configStore 配置存储。
   * @param projectService 项目服务。
   * @param registry registry。
   * @param workerManager Pi worker facade。
   * @param sessionModels 可选的模型管理服务; 未接入时模型指令返回能力提示。
   */
  constructor(
    private readonly configStore: ConfigurationStore,
    private readonly projectService: ProjectService,
    private readonly registry: ManagerRegistry,
    private readonly workerManager: GatewayWorkerService,
    private readonly sessionModels?: SessionModelService,
  ) {}

  /**
   * 获取挂载的模型管理服务, 供网关命令层复用。
   *
   * @returns 模型管理服务; 未接入时为 undefined。
   */
  get modelService(): SessionModelService | undefined {
    return this.sessionModels;
  }

  /**
   * 列出路由会话的可用模型, 供 slash 命令复用。
   *
   * @returns 模型列表。
   */
  async listModels(): Promise<string> {
    const id = await this.routerSessionId();
    return id && this.sessionModels ? this.sessionModels.list(id, id) : this.modelUnavailableMessage(id);
  }

  /**
   * 展示路由会话模型状态, 供 slash 命令复用。
   *
   * @returns 模型状态。
   */
  async modelStatus(): Promise<string> {
    const id = await this.routerSessionId();
    return id && this.sessionModels ? this.sessionModels.status(id, id) : this.modelUnavailableMessage(id);
  }

  /**
   * 切换路由会话模型, 供 slash 命令复用。
   *
   * @param query 关键词或完整 provider/id。
   * @returns 切换结果。
   */
  async switchModel(query: string): Promise<string> {
    const id = await this.routerSessionId();
    return id && this.sessionModels ? this.sessionModels.switchByQuery(id, id, query) : this.modelUnavailableMessage(id);
  }

  /**
   * 用序号选择待选模型, 供 slash 命令复用。
   *
   * @param index 1 起的候选序号。
   * @returns 选择结果。
   */
  async selectModel(index: number): Promise<string> {
    const id = await this.routerSessionId();
    return id && this.sessionModels ? this.sessionModels.selectPending(id, index) : this.modelUnavailableMessage(id);
  }

  /**
   * 恢复路由会话默认模型, 供 slash 命令复用。
   *
   * @returns 恢复结果。
   */
  async restoreDefaultModel(): Promise<string> {
    const id = await this.routerSessionId();
    return id && this.sessionModels ? this.sessionModels.restoreDefault(id, id) : this.modelUnavailableMessage(id);
  }

  /**
   * 切回路由会话上一个模型, 供 slash 命令复用。
   *
   * @returns 切回结果。
   */
  async restorePreviousModel(): Promise<string> {
    const id = await this.routerSessionId();
    return id && this.sessionModels ? this.sessionModels.restorePrevious(id, id) : this.modelUnavailableMessage(id);
  }

  /**
   * 生成模型能力不可用时的提示。
   *
   * @param id 路由会话 ID。
   * @returns 中文提示。
   */
  private modelUnavailableMessage(id: string | undefined): string {
    return id ? "当前 Hub 未接入会话模型管理能力。" : "尚未创建智能路由会话。";
  }

  /**
   * 读取当前路由会话 ID。
   *
   * @returns 会话 ID 或 undefined。
   */
  private async routerSessionId(): Promise<string | undefined> {
    return (await this.registry.readSnapshot()).router.routerSessionId;
  }

  /**
   * 获取当前智能路由状态。
   *
   * @returns 路由状态和可读名称。
   */
  async status(): Promise<{
    mode: "direct" | "smart";
    routerSession?: SessionIndexRecord & SessionActivity;
    defaultTargetSession?: SessionIndexRecord & SessionActivity;
    directSession?: SessionIndexRecord & SessionActivity;
  }> {
    const snapshot = await this.registry.readSnapshot();
    const { mode, routerSessionId, defaultTargetSessionId, directSessionId } = snapshot.router;
    const activity = await readSessionActivity(snapshot, Object.values(snapshot.sessions));
    const describe = (id: string) => ({ ...snapshot.sessions[id], ...activity.get(id) });
    return {
      mode,
      ...(routerSessionId && snapshot.sessions[routerSessionId] ? { routerSession: describe(routerSessionId) } : {}),
      ...(defaultTargetSessionId && snapshot.sessions[defaultTargetSessionId]
        ? { defaultTargetSession: describe(defaultTargetSessionId) } : {}),
      ...(directSessionId && snapshot.sessions[directSessionId] ? { directSession: describe(directSessionId) } : {}),
    };
  }

  /**
   * 开启 smart 模式, 并将指定微信 route 切到路由 session。
   *
   * @param routeId 微信 sender route。
   * @param config 当前配置。
   * @returns 开启后的状态文本。
   */
  async enable(routeId: string, config: ManagerConfiguration): Promise<string> {
    const snapshot = await this.registry.readSnapshot();
    const existingRouterId = snapshot.router.routerSessionId;
    const routerSession = existingRouterId
      ? snapshot.sessions[existingRouterId]
      : undefined;
    const currentRoute = snapshot.routes[routeId];
    const routeDirectId = currentRoute && currentRoute.sessionId !== routerSession?.sessionId
      ? currentRoute.sessionId
      : undefined;
    const ensuredRouter = routerSession
      ? await this.ensureOwner(routerSession)
      : await this.ensureOwner(await this.createRouterSession(config));
    const preservedDefault = snapshot.router.defaultTargetSessionId;
    const preservedExists = Boolean(snapshot.router.mode === "smart" && preservedDefault && preservedDefault !== ensuredRouter.sessionId && snapshot.sessions[preservedDefault]);
    const targetSessionId = preservedExists
      ? preservedDefault
      : routeDirectId && snapshot.sessions[routeDirectId]
        ? routeDirectId
        : snapshot.router.directSessionId;
    const directSessionId = routeDirectId && snapshot.sessions[routeDirectId]
      ? routeDirectId
      : snapshot.router.directSessionId;
    const state: RouterStateRecord = {
      mode: "smart",
      routerSessionId: ensuredRouter.sessionId,
      ...(targetSessionId ? { defaultTargetSessionId: targetSessionId } : {}),
      ...(directSessionId ? { directSessionId } : {}),
      updatedAt: new Date().toISOString(),
    };
    await this.registry.setRouterState(state);
    await this.sessionModels?.initializeRouterModel(ensuredRouter.sessionId, ensuredRouter.instanceId);
    await this.configStore.update((current) => ({
      ...current,
      routing: { ...current.routing, mode: "smart" },
    }));
    await this.bindRoute(routeId, ensuredRouter);
    return formatRouterStatus(state, snapshot.sessions, "智能路由已开启");
  }

  /**
   * 关闭 smart 模式并将微信 route 直接切到默认工作目标。
   *
   * @param routeId 微信 sender route。
   * @param config 当前配置。
   * @returns 关闭后的状态文本。
   */
  async disable(routeId: string, config: ManagerConfiguration): Promise<string> {
    const snapshot = await this.registry.readSnapshot();
    const targetId = snapshot.router.defaultTargetSessionId ?? snapshot.router.directSessionId;
    const target = targetId && targetId !== snapshot.router.routerSessionId ? snapshot.sessions[targetId] : undefined;
    // 恢复失败时维持原智能模式, 不留下 direct 指向路由入口的半切换状态.
    const owner = target ? await this.ensureOwner(target) : undefined;
    const state: RouterStateRecord = {
      mode: "direct",
      ...(snapshot.router.routerSessionId ? { routerSessionId: snapshot.router.routerSessionId } : {}),
      ...(target ? { defaultTargetSessionId: target.sessionId, directSessionId: target.sessionId } : {}),
      updatedAt: new Date().toISOString(),
    };
    await this.registry.setRouterState(state);
    await this.configStore.update((current) => ({
      ...current,
      routing: { ...current.routing, mode: "direct" },
    }));
    if (owner) {
      await this.bindRoute(routeId, owner);
    } else {
      await this.registry.setRoute(routeId, null);
    }
    void config;
    return formatRouterStatus(state, snapshot.sessions, "智能路由已关闭");
  }

  /**
   * 将 smart 模式的普通消息作为受控路由轮次交给路由会话。
   *
   * @param text 用户原始消息。
   * @returns 路由后的最终回复。
   */
  async promptRouterTurn(text: string): Promise<string> {
    const snapshot = await this.registry.readSnapshot();
    const routerSessionId = snapshot.router.routerSessionId;
    const routerSession = routerSessionId ? snapshot.sessions[routerSessionId] : undefined;
    if (!routerSession) {
      throw new BackgroundWorkerManagerError(
        "session_not_found",
        "智能路由入口会话不存在; 请先执行 /router on 重新建立路由会话。",
      );
    }
    const modelIntent = await this.detectModelIntent(text, routerSession.sessionId);
    if (modelIntent) {
      return this.handleModelIntent(text, routerSession.sessionId, modelIntent);
    }
    await this.ensureOwner(routerSession);
    const intentHint = classifyRouterIntent(text);
    const turn = this.beginTurn(routerSession.sessionId, text, intentHint);
    try {
      const owner = await this.workerManager.getAvailableOwner?.(routerSession.sessionId);
      const reply = await this.promptWithFallback(
        routerSession.sessionId,
        buildRouterTurnEnvelope(turn.turnId, text, intentHint),
        owner?.instanceId,
        true,
        true,
      );
      const completed = this.finishTurn(routerSession.sessionId, turn.turnId);
      return resolveRouterTurnReply(completed, reply);
    } catch (error) {
      this.finishTurn(routerSession.sessionId, turn.turnId);
      throw error;
    }
  }

  /**
   * 用配置的兜底策略投递一次真实 prompt, 给上层复用。
   *
   * 配置模型链时只在空响应、未调用工具且轮次仍有效时重试; 未配置保留原业务兜底.
   * 业务失败只恢复模型并明确失败, 绝不重投。
   *
   * @param sessionId 被投递的会话 ID。
   * @param text 实际投递给会话的正文。
   * @param instanceId 可选的 Pi 实例 ID。
   * @param isRouter 是否为路由会话轮次, 决定是否检查路由副作用。
   * @param canRetry 本调用点是否允许兜底重试。
   * @returns Pi 最终回复。
   */
  async promptWithFallback(
    sessionId: string,
    text: string,
    instanceId: string | undefined,
    isRouter: boolean,
    canRetry: boolean,
    media?: import("../gateway/inbound-images.ts").PromptMedia,
  ): Promise<string> {
    const active = isRouter ? this.activeTurns.get(sessionId) : undefined;
    if (active && this.sessionModels?.routerChain) {
      try {
        const chain = await this.sessionModels.routerChain(sessionId);
        if (chain) return await this.promptRouterChain(active, chain, text, instanceId, canRetry, media);
      } catch (error) {
        if (error instanceof WorkerTurnAbortedError || error instanceof RouterPromptError) throw error;
        throw new RouterPromptError("路由模型状态未确认, 已停止, 请检查 /router model.");
      }
    }
    try {
      const reply = await this.workerManager.prompt(sessionId, text, instanceId, media);
      await this.safeConfirm(sessionId);
      return reply;
    } catch (error) {
      if (error instanceof WorkerTurnAbortedError) throw error;
      if (!(error instanceof WorkerModelError)) {
        throw new RouterPromptError("业务处理失败, 执行结果未确认, 未切换模型或重投。");
      }
      const restored = await this.safeRestore(sessionId, error);
      const turn = isRouter ? this.activeTurns.get(sessionId) : undefined;
      const hasSideEffect = isRouter
        ? Boolean(turn?.dispatched || turn?.asked || turn?.decision)
        : true;
      if (canRetry && (!turn || turn.intentHint === "business") && !hasSideEffect && restored) {
        try {
          const reply = await this.workerManager.prompt(sessionId, text, instanceId);
          await this.safeConfirm(sessionId);
          if (turn) turn.fallbackNotice = `路由模型失败(${MODEL_ERROR_LABELS[error.code]}), 已用原模型完成决策。`;
          return reply;
        } catch (retryError) {
          const reason = retryError instanceof WorkerModelError ? retryError.message : "请求未完成。";
          throw new RouterPromptError(`路由模型失败(${MODEL_ERROR_LABELS[error.code]}), 兜底模型也未完成: ${reason} 请用 /router model list 恢复。`);
        }
      }
      throw new RouterPromptError(
        `模型失败(${MODEL_ERROR_LABELS[error.code]}): ${error.message}; ${restored ? "已恢复已知可用模型。" : "未找到可恢复的已知可用模型, 请稍后重试。"}`,
      );
    }
  }

  /** 同一微信轮次只重复未产生输出的推理, 不重新进入消息队列或执行工作会话. */
  private async promptRouterChain(
    turn: RouterTurnSnapshot, chain: string[], text: string, instanceId: string | undefined,
    canRetry: boolean, media?: import("../gateway/inbound-images.ts").PromptMedia,
  ): Promise<string> {
    const id = turn.routerSessionId;
    const models = this.sessionModels!;
    const failures: string[] = [];
    const safe = () => this.activeTurns.get(id) === turn && !turn.decision && !turn.dispatched &&
      !turn.asked && !turn.routerToolUsed && Date.now() - turn.startedAt! <= ROUTER_TURN_TTL_MS;
    const attempt = async (start: number): Promise<string> => {
      if (!safe()) throw new RouterPromptError("路由轮次已失效或已执行操作, 未重投.");
      const index = await models.selectRouterModel(id, instanceId, chain, start);
      if (index === undefined) {
        const detail = failures.length ? failures.join(", ") :
          "当前进程没有可用候选, 若刚更新模型请在本机执行 /wx restart";
        throw new RouterPromptError("路由无可用模型. " + detail + ". 请检查 /router model list.");
      }
      if (!safe()) throw new RouterPromptError("路由轮次已变化, 未重投.");
      try {
        const reply = await this.workerManager.prompt(id, text, instanceId, media);
        await this.safeConfirm(id);
        if (index > 0) turn.fallbackNotice = "已使用第 " + index + " 个备用路由模型.";
        return reply;
      } catch (error) {
        if (error instanceof WorkerTurnAbortedError) throw error;
        if (!(error instanceof WorkerModelError)) throw new RouterPromptError("路由结果未确认, 未重投.");
        await models.invalidateRouterModel(id, chain[index]);
        if (!error.retryKind || !canRetry || !safe()) {
          throw new RouterPromptError("路由模型失败(" + MODEL_ERROR_LABELS[error.code] + "), 未重投.");
        }
        failures.push("#" + (index + 1) + " " + reasons[error.retryKind]);
        return attempt(index + 1);
      }
    };
    return attempt(0);
  }

  /**
   * 确认模型可用, 存储故障不影响已经成功的回复。
   *
   * @param sessionId 成功回复的会话 ID。
   * @returns 无返回值。
   */
  private async safeConfirm(sessionId: string): Promise<void> {
    try {
      await this.sessionModels?.onPromptSuccess(sessionId);
    } catch {
      // 状态持久化失败不改变真实回复结果, 也不触发重试。
    }
  }

  /**
   * 失败后尝试恢复兜底模型, 恢复过程中的异常只影响提示文案。
   *
   * @param sessionId 失败的会话 ID。
   * @param error 失败原因。
   * @returns 是否成功恢复。
   */
  private async safeRestore(sessionId: string, error: unknown): Promise<boolean> {
    try {
      return await this.sessionModels?.onPromptFailure(sessionId, error) ?? false;
    } catch {
      return false;
    }
  }

  /**
   * 检测普通消息中的模型操作意图; 接续序号只在存在有效待选时命中。
   *
   * @param text 用户原始消息。
   * @param routerSessionId 路由会话 ID。
   * @returns 模型意图; 非模型消息返回 undefined。
   */
  private async detectModelIntent(text: string, routerSessionId: string): Promise<ModelIntent | undefined> {
    const intent = classifyModelMessage(text);
    if (intent.kind !== "none") {
      return intent;
    }
    if (this.sessionModels && await this.sessionModels.hasPending(routerSessionId)) {
      const index = parseModelSelectionReply(text);
      if (index !== undefined) {
        return { kind: "index", index };
      }
    }
    return undefined;
  }

  /**
   * 用确定性方式处理模型意图, 不进入路由模型, 不调用 LLM。
   *
   * @param text 用户原始消息, 仅用于定位目标会话。
   * @param routerSessionId 路由会话 ID, 作为默认目标和待选归属。
   * @param intent 已解析的模型意图。
   * @returns 面向用户的处理结果。
   */
  private async handleModelIntent(
    text: string,
    routerSessionId: string,
    intent: ModelIntent,
  ): Promise<string> {
    const models = this.sessionModels;
    if (!models) {
      return "当前 Hub 未接入会话模型管理能力, 无法处理模型指令。";
    }
    if (intent.kind === "index") {
      return models.selectPending(routerSessionId, intent.index ?? 0);
    }
    const target = await this.resolveModelTarget(text, routerSessionId, intent);
    if (target.ambiguous) {
      return `目标会话不明确, 请写明会话名称或 #索引: ${target.options.join("、")}; 本轮未修改任何模型。`;
    }
    if (!target.sessionId) {
      return `未找到明确的模型操作目标: ${target.reason ?? "请写明会话名称或 #索引"}; 本轮未修改任何模型。`;
    }
    const targetSessionId = target.sessionId;
    switch (intent.kind) {
      case "list":
        return models.list(routerSessionId, targetSessionId);
      case "status":
        return models.status(routerSessionId, targetSessionId);
      case "default":
        return models.restoreDefault(routerSessionId, targetSessionId);
      case "previous":
        return models.restorePrevious(routerSessionId, targetSessionId);
      case "select":
        return models.switchByQuery(routerSessionId, targetSessionId, intent.query ?? "");
      default:
        return "无法识别的模型指令。";
    }
  }

  /**
   * 从消息中定位模型操作的目标会话, 复用 registry 索引与名称。
   *
   * @param text 用户原始消息。
   * @param routerSessionId 路由会话 ID。
   * @returns 唯一目标或歧义候选。
   */
  private async resolveModelTarget(
    text: string,
    routerSessionId: string,
    intent: ModelIntent,
  ): Promise<{ sessionId?: string; ambiguous?: boolean; options: string[]; reason?: string }> {
    const snapshot = await this.registry.readSnapshot();
    const sessions = Object.values(snapshot.sessions);
    const routerExists = Boolean(snapshot.sessions[routerSessionId]);
    const isWrite = intent.kind === "select" || intent.kind === "index" ||
      intent.kind === "default" || intent.kind === "previous";

    if (isWrite && (text.match(/#\d+/g) ?? []).length > 1) {
      return { options: [], reason: "每次只能指定一个会话" };
    }
    if (intent.kind === "status" && /^(?:请|帮我)?(?:当前|现在|目前)?(?:智能)?路由(?:会话)?(?:现在|当前|目前)?(?:使用|用|是|的)/u.test(text) && !/#\d/.test(text)) {
      return routerExists ? { sessionId: routerSessionId, options: [] } : { options: [], reason: "路由会话不存在" };
    }
    if (/(当前工作|当前会话|工作目标|默认工作)/.test(text)) {
      const id = snapshot.router.defaultTargetSessionId;
      return id && snapshot.sessions[id]
        ? { sessionId: id, options: [] }
        : { options: [], reason: "当前工作会话未设置或已不存在" };
    }
    if (/^(?:请|帮我|把|将|给|麻烦|\s)*(?:智能)?路由(?:会话|模型|现在|当前|恢复|切|换|改|用|使用|设置|的|\s|$)/.test(text)) {
      return routerExists
        ? { sessionId: routerSessionId, options: [] }
        : { options: [], reason: "路由会话不存在" };
    }

    const indexMatch = text.match(/#(\d{1,5})/) ?? text.match(/(?:第|会话)\s*(\d{1,5})/);
    if (indexMatch) {
      const index = Number(indexMatch[1]);
      const found = sessions.find((session) => session.publicIndex === index);
      return found
        ? { sessionId: found.sessionId, options: [] }
        : { options: [], reason: `未找到索引 ${indexMatch[1]} 对应的会话` };
    }

    let searchable = text.split(/换成|切换到|切成|切到|改为|设置为|设置成|改用|使用|用的?什么模型|恢复默认模型|切回上一个模型/u, 1)[0].replace(/^(?:请|帮我|把|将|给|麻烦|\s)+/u, "");
    if (intent.query) {
      for (const keyword of modelKeywords(intent.query)) {
        searchable = searchable.replace(new RegExp(escapeRegExp(keyword), "gi"), " ");
      }
    }
    const compact = compactSessionText(searchable);
    if (compact.length >= 2) {
      const scored = sessions.filter((session) => session.sessionId !== routerSessionId).map((session) => ({
        session,
        score: compactSessionText(session.name ?? "").length,
      })).filter((entry) => {
        const name = compactSessionText(entry.session.name ?? "");
        return name.length >= 2 && (name === compact || name.includes(compact));
      }).sort((left, right) => right.score - left.score);
      const best = scored[0];
      if (best && !scored[1]) {
        return { sessionId: best.session.sessionId, options: [] };
      }
      if (best && scored[1]) {
        return {
          ambiguous: true,
          options: scored.map((entry) => `#${entry.session.publicIndex ?? "?"} ${entry.session.name ?? "未命名"}`),
          reason: "目标会话名称匹配到多个结果",
        };
      }
      if (isWrite) {
        return { options: [], reason: `未找到匹配的会话名称“${compact}”` };
      }
    }
    if (isWrite) {
      return { options: [], reason: "未明确目标会话; 请写明名称、#索引、“当前工作会话”或“路由会话”" };
    }
    return routerExists
      ? { sessionId: routerSessionId, options: [] }
      : { options: [], reason: "路由会话不存在" };
  }

  /**
   * 记录路由会话在本次路由轮次中调用的工具。
   *
   * @param sourceSessionId 调用工具的来源会话。
   * @param operation Hub extension 操作名。
   * @param payload 工具参数。
   * @returns 无返回值。
   */
  recordToolCall(
    sourceSessionId: string | undefined,
    operation: string,
    payload: Record<string, unknown> = {},
  ): void {
    if (!sourceSessionId) {
      return;
    }
    const turn = this.activeTurns.get(sourceSessionId);
    if (!turn) {
      return;
    }
    if (turn.hasAttachments && operation === "router_set_default") throw new RouterPromptError("带附件时不能切换默认会话.");
    if (
      operation === "router_status" ||
      operation === "router_sessions" ||
      operation === "router_list_projects" ||
      operation === "router_set_default" ||
      operation === "review_list" ||
      operation === "review_get" ||
      operation === "review_decide"
    ) {
      turn.routerToolUsed = true;
    }
    if (operation === "router_ask_user") {
      turn.asked = true;
      if (typeof payload.question === "string") {
        turn.askQuestion = payload.question;
      }
    }
  }

  /**
   * 在受控轮次内记录模型提交的结构化决策, 只登记不执行。
   *
   * 缺少、过期、跨轮、重复或自投的决策一律拒绝, 避免模型多次 router_dispatch 造成重复副作用。
   *
   * @param sourceSessionId 来源路由会话 ID。
   * @param turnId extension 从本轮首行提取并注入的唯一轮次 ID。
   * @param decision 结构化决策。
   * @returns 决策是否被接受。
   */
  recordDecision(
    sourceSessionId: string | undefined,
    turnId: string | undefined,
    decision: RouterDecision,
  ): boolean {
    if (!sourceSessionId || !turnId) {
      return false;
    }
    const turn = this.activeTurns.get(sourceSessionId);
    if (!turn || turn.turnId !== turnId) {
      return false;
    }
    if (turn.decision || turn.startedAt === undefined || Date.now() - turn.startedAt > ROUTER_TURN_TTL_MS) {
      return false;
    }
    if (decision.turnId !== turnId) return false;
    let normalized: RouterDecision;
    if (decision.kind === "task") {
      const extra = decision.additionalInstructions;
      if (turn.hasAttachments || !turn.taskIds?.includes(decision.taskId) ||
          (extra && (extra.length > 2000 || !turn.originalMessage.includes(extra)))) return false;
      normalized = decision;
    } else if (decision.kind === "review") {
      if (!turn.reviews?.some(item => item.reviewId === decision.reviewId && item.version === decision.version) ||
          !["discuss", "approve", "request_changes", "cancel", "reject"].includes(decision.decision)) return false;
      normalized = decision;
    } else if (decision.kind === "dispatch") {
      if (
        typeof decision.message !== "string" || !decision.message.trim() ||
        typeof decision.sessionId !== "string" ||
        !decision.sessionId.trim() ||
        decision.sessionId === turn.routerSessionId
      ) {
        return false;
      }
      turn.dispatched = true;
      turn.dispatchSessionId = decision.sessionId;
      normalized = decision;
    } else if (decision.kind === "ask") {
      if (typeof decision.question !== "string" || !decision.question.trim()) {
        return false;
      }
      turn.asked = true;
      turn.askQuestion = decision.question;
      normalized = decision;
    } else if (decision.kind === "create") {
      const rawCreate = decision as typeof decision & { project?: unknown; initialTask?: unknown; message?: unknown };
      const rawProject = typeof decision.projectAlias === "string" ? decision.projectAlias : rawCreate.project;
      const projectAlias = typeof rawProject === "string" ? rawProject.trim() : "";
      if (!projectAlias || /[\\/]|^\.\.?$/u.test(projectAlias)) {
        return false;
      }
      const name = typeof decision.name === "string" ? decision.name.trim() : decision.name;
      if (name !== undefined && (typeof name !== "string" || !name || name.length > 100)) {
        return false;
      }
      if (decision.mode !== undefined && decision.mode !== "background" && decision.mode !== "ui") {
        return false;
      }
      const rawTask = decision.task !== undefined ? decision.task : rawCreate.initialTask ?? rawCreate.message;
      const task = typeof rawTask === "string" ? rawTask.trim() : rawTask;
      if (task !== undefined && (typeof task !== "string" || !task)) {
        return false;
      }
      normalized = {
        kind: "create",
        turnId,
        projectAlias,
        ...(name ? { name } : {}),
        ...(decision.mode ? { mode: decision.mode } : {}),
        ...(task ? { task } : {}),
        createdAt: decision.createdAt,
      };
    } else if (decision.kind === "resume") {
      const sessionId = typeof decision.sessionId === "string" ? decision.sessionId.trim() : "";
      if (!sessionId || sessionId === turn.routerSessionId) {
        return false;
      }
      const rawResume = decision as typeof decision & { initialTask?: unknown; message?: unknown };
      const rawTask = decision.task !== undefined ? decision.task : rawResume.initialTask ?? rawResume.message;
      const task = typeof rawTask === "string" ? rawTask.trim() : rawTask;
      if (task !== undefined && (typeof task !== "string" || !task)) {
        return false;
      }
      normalized = {
        kind: "resume",
        turnId,
        sessionId,
        ...(task ? { task } : {}),
        createdAt: decision.createdAt,
      };
    } else if (decision.kind === "stop") {
      const sessionId = typeof decision.sessionId === "string" ? decision.sessionId.trim() : "";
      if (!sessionId || sessionId === turn.routerSessionId) {
        return false;
      }
      if (decision.force !== undefined && typeof decision.force !== "boolean") {
        return false;
      }
      normalized = {
        kind: "stop",
        turnId,
        sessionId,
        force: decision.force === true,
        createdAt: decision.createdAt,
      };
    } else if (decision.kind === "abort") {
      if (decision.sessionId !== undefined && typeof decision.sessionId !== "string") {
        return false;
      }
      const sessionId = typeof decision.sessionId === "string" ? decision.sessionId.trim() : undefined;
      if (decision.sessionId !== undefined && !sessionId) {
        return false;
      }
      if (sessionId && sessionId === turn.routerSessionId) {
        return false;
      }
      normalized = {
        kind: "abort",
        turnId,
        ...(sessionId ? { sessionId } : {}),
        createdAt: decision.createdAt,
      };
    } else {
      return false;
    }
    turn.decision = normalized;
    turn.routerToolUsed = true;
    return true;
  }

  /**
   * 规划一次受控路由轮次, 返回模型只提交的结构化决策, 不执行业务投递。
   *
   * 仅在没有任何决策且模型失败时使用已知可用兜底重试一次; 业务投递绝不在此重试。
   *
   * @param text 队列原文。
   * @param turnId 本轮唯一 ID。
   * @param originalMessage 队列原始消息, 用于轮次快照。
   * @param context 可选的有界上下文摘要。
   * @returns 结构化路由计划。
   */
  async planRouterTurn(
    text: string,
    turnId: string,
    originalMessage: string,
    context?: RouterEnvelopeContext,
  ): Promise<RouterPlan> {
    const snapshot = await this.registry.readSnapshot();
    const routerSessionId = snapshot.router.routerSessionId;
    const routerSession = routerSessionId ? snapshot.sessions[routerSessionId] : undefined;
    if (!routerSession) {
      throw new BackgroundWorkerManagerError(
        "session_not_found",
        "智能路由入口会话不存在; 请先执行 /router on 重新建立路由会话。",
      );
    }
    const modelIntent = context?.attachmentKinds?.length ? undefined : await this.detectModelIntent(text, routerSession.sessionId);
    if (modelIntent) {
      return { kind: "meta", reply: await this.handleModelIntent(text, routerSession.sessionId, modelIntent) };
    }
    await this.ensureOwner(routerSession);
    const intentHint = classifyRouterIntent(text, context);
    const active = this.beginTurn(routerSession.sessionId, text, intentHint, turnId, originalMessage);
    active.hasAttachments = !!context?.attachmentKinds?.length;
    active.reviews = context?.reviews ?? [];
    active.taskIds = context?.tasks?.map(task => task.taskId);
    try {
      const owner = await this.workerManager.getAvailableOwner?.(routerSession.sessionId);
      const reply = await this.promptWithFallback(
        routerSession.sessionId,
        buildRouterTurnEnvelope(turnId, originalMessage, intentHint, context),
        owner?.instanceId,
        true,
        true,
      );
      const notice = this.activeTurns.get(routerSession.sessionId)?.fallbackNotice;
      const plan = this.resolvePlan(routerSession.sessionId, turnId, intentHint, reply);
      return notice ? { ...plan, notice } : plan;
    } catch (error) {
      const completed = this.finishTurn(routerSession.sessionId, turnId);
      if (completed.decision) {
        return toDecisionPlan(completed.decision, intentHint);
      }
      throw error;
    }
  }

  /**
   * 把完成的轮次快照转换为结构化计划。
   *
   * @param routerSessionId 路由会话 ID。
   * @param turnId 本轮 ID。
   * @param intentHint 初步意图。
   * @param reply 路由会话文本回复。
   * @returns 结构化计划。
   */
  private resolvePlan(
    routerSessionId: string,
    turnId: string,
    intentHint: RouterIntentHint,
    reply: string,
  ): RouterPlan {
    const completed = this.finishTurn(routerSessionId, turnId);
    if (completed.decision) {
      return toDecisionPlan(completed.decision, intentHint);
    }
    if (intentHint === "router_direct" || (intentHint === "followup" && completed.routerToolUsed && reply.trim())) {
      return { kind: "meta", reply };
    }
    return { kind: "none", intentHint };
  }

  /** 近期话题仅供尚未决策的有效路由轮次读取. */
  /** 受控轮次只可查询同一微信入口已送达的审核版本. */
  visibleReviews(source?: string) {
    return source ? this.activeTurns.get(source)?.reviews : undefined;
  }

  canReadTopics(source: string | undefined, turnId: string | undefined, candidate: string, active: boolean): boolean {
    const turn = source && this.activeTurns.get(source);
    if (!turn || !turnId || turn.turnId !== turnId || candidate === source || turn.decision ||
        !turn.startedAt || Date.now() - turn.startedAt > ROUTER_TURN_TTL_MS) return false;
    const seen = turn.topicSessions ??= new Set<string>();
    if (seen.has(candidate)) return false;
    if (!active) {
      const count = turn.historicalTopicCount ?? 0;
      if (count >= 4) return false;
      turn.historicalTopicCount = count + 1;
    }
    seen.add(candidate);
    return true;
  }

  /**
   * 记录 router_dispatch 返回的目标会话结果。
   *
   * @param sourceSessionId 路由会话 ID。
   * @param targetSessionId 目标会话 ID。
   * @param reply 目标会话最终回复。
   * @returns 无返回值。
   */
  recordDispatchResult(
    sourceSessionId: string | undefined,
    targetSessionId: string,
    reply: string,
  ): void {
    if (!sourceSessionId) {
      return;
    }
    const turn = this.activeTurns.get(sourceSessionId);
    if (!turn) {
      return;
    }
    turn.dispatched = true;
    turn.routerToolUsed = true;
    turn.dispatchSessionId = targetSessionId;
    turn.dispatchReply = reply;
  }

  /**
   * 设置 smart 模式下的默认工作目标。
   *
   * @param sessionId 目标 session ID。
   * @returns 设置后的状态。
   */
  async setDefaultTarget(sessionId: string): Promise<SessionIndexRecord> {
    const snapshot = await this.registry.readSnapshot();
    const session = snapshot.sessions[sessionId];
    if (!session || sessionId === snapshot.router.routerSessionId) {
      throw new BackgroundWorkerManagerError("session_not_found", `未找到目标会话: ${sessionId}。`);
    }
    await this.registry.setRouterState({
      ...snapshot.router,
      defaultTargetSessionId: sessionId,
      updatedAt: new Date().toISOString(),
    });
    return session;
  }

  /**
   * 获取 smart 模式下的默认工作目标。
   *
   * @returns 目标 session, 不存在时为 undefined。
   */
  async getDefaultTarget(): Promise<SessionIndexRecord | undefined> {
    const snapshot = await this.registry.readSnapshot();
    return snapshot.router.defaultTargetSessionId
      ? snapshot.sessions[snapshot.router.defaultTargetSessionId]
      : undefined;
  }

  /**
   * 确保指定 session 有可用 worker owner。
   *
   * @param session session 元数据。
   * @returns 可用 owner。
   */
  async ensureOwner(session: SessionIndexRecord): Promise<WorkerInstanceRecord> {
    const existing = await this.workerManager.getAvailableOwner?.(session.sessionId);
    if (existing) {
      return existing;
    }
    await this.workerManager.resume(session.sessionId, session.mode);
    const owner = await this.workerManager.getAvailableOwner?.(session.sessionId);
    if (!owner) {
      throw new BackgroundWorkerManagerError(
        "worker_not_found",
        `会话 ${session.publicIndex ?? session.sessionId} 恢复后没有可用 worker。`,
      );
    }
    return owner;
  }

  /**
   * 开始一次受控路由轮次。
   *
   * @param routerSessionId 路由会话 ID。
   * @param originalMessage 用户原始消息。
   * @param intentHint 初步意图。
   * @param turnId 可选的本轮唯一 ID; 缺省时生成。
   * @param queueOriginalMessage 可选队列原文; 缺省时使用 text。
   * @returns 新建的轮次状态。
   */
  private beginTurn(
    routerSessionId: string,
    originalMessage: string,
    intentHint: RouterIntentHint,
    turnId?: string,
    queueOriginalMessage?: string,
  ): RouterTurnSnapshot {
    if (this.activeTurns.has(routerSessionId)) throw new RouterPromptError("路由会话已有活动轮次, 本次未投递。");
    const turn: RouterTurnSnapshot = {
      turnId: turnId ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      routerSessionId,
      originalMessage: queueOriginalMessage ?? originalMessage,
      intentHint,
      routerToolUsed: false,
      dispatched: false,
      asked: false,
      startedAt: Date.now(),
    };
    this.activeTurns.set(routerSessionId, turn);
    return turn;
  }

  /**
   * 结束指定路由轮次。
   *
   * @param routerSessionId 路由会话 ID。
   * @param turnId 轮次 ID。
   * @returns 轮次快照。
   */
  private finishTurn(routerSessionId: string, turnId: string): RouterTurnSnapshot {
    const current = this.activeTurns.get(routerSessionId);
    if (!current || current.turnId !== turnId) {
      return {
        turnId,
        routerSessionId,
        originalMessage: "",
        intentHint: "business",
        routerToolUsed: false,
        dispatched: false,
        asked: false,
        startedAt: Date.now(),
      };
    }
    this.activeTurns.delete(routerSessionId);
    return current;
  }

  /**
   * 创建专属智能路由 session。
   *
   * @param config 当前配置。
   * @returns 新建 session。
   */
  private async createRouterSession(config: ManagerConfiguration): Promise<SessionIndexRecord> {
    const projectAlias = config.routing.routerProject ?? config.defaultProject;
    if (!projectAlias) {
      throw new BackgroundWorkerManagerError(
        "session_not_found",
        "尚未设置智能路由项目; 请先设置 defaultProject 或 routing.routerProject。",
      );
    }
    await this.projectService.resolve(projectAlias);
    return this.workerManager.startNew(projectAlias, config.routing.routerSessionName, "background");
  }

  /**
   * 将微信 route 绑定到指定 worker owner。
   *
   * @param routeId 微信 sender route。
   * @param owner worker owner。
   * @returns 无返回值。
   */
  private async bindRoute(routeId: string, owner: WorkerInstanceRecord): Promise<void> {
    const snapshot = await this.registry.readSnapshot();
    const oldRoute = snapshot.routes[routeId];
    const route: RouteRecord = {
      sessionId: owner.sessionId,
      workerInstanceId: owner.instanceId,
      generation: (oldRoute?.generation ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    await this.registry.setRoute(routeId, route);
  }
}

function toDecisionPlan(decision: RouterDecision, intentHint: RouterIntentHint): RouterPlan {
  switch (decision.kind) {
    case "dispatch":
      return { kind: "dispatch", decision, intentHint };
    case "task":
      return { kind: "task", decision };
    case "review":
      return { kind: "review", decision };
    case "ask":
      return { kind: "ask", decision };
    case "create":
      return { kind: "create", decision };
    case "resume":
      return { kind: "resume", decision };
    case "stop":
      return { kind: "stop", decision };
    case "abort":
      return { kind: "abort", decision };
  }
}

function resolveRouterTurnReply(turn: RouterTurnSnapshot, routerReply: string): string {
  if (turn.dispatched) {
    return turn.dispatchReply ?? routerReply;
  }
  if (turn.asked) {
    return turn.askQuestion ?? routerReply;
  }
  if (
    turn.decision?.kind === "create" ||
    turn.decision?.kind === "resume" ||
    turn.decision?.kind === "stop" ||
    turn.decision?.kind === "abort"
  ) {
    return "会话管理决策已记录。";
  }
  if (turn.intentHint === "router_direct" && turn.routerToolUsed) {
    return routerReply;
  }
  return "这条消息没有完成路由。请明确要交给哪个会话，或先查看可用会话后再重试。";
}

function compactSessionText(text: string): string {
  return text.replace(/那个|这个|智能|会话|模型|的|一下|请|帮我|麻烦/g, "").trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatRouterStatus(
  state: RouterStateRecord,
  sessions: Record<string, SessionIndexRecord>,
  prefix: string,
): string {
  const router = state.routerSessionId ? sessions[state.routerSessionId] : undefined;
  const target = state.defaultTargetSessionId ? sessions[state.defaultTargetSessionId] : undefined;
  return [
    `**${prefix}**`,
    `模式：${state.mode === "smart" ? "smart" : "direct"}`,
    `路由会话：${router ? formatSession(router) : "未创建"}`,
    `默认工作目标：${target ? formatSession(target) : "未设置"}`,
  ].join("\n\n");
}

function formatSession(session: SessionIndexRecord): string {
  return `#${session.publicIndex ?? "?"} ${session.name ?? session.projectAlias}`;
}
