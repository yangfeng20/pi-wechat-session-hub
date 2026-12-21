import { randomUUID } from "node:crypto";
import type { ConfigurationStore } from "../config/store.ts";
import type { ManagerRegistry } from "../registry/manager-registry.ts";
import type { RegistrySnapshot, SessionIndexRecord, WorkerInstanceRecord } from "../registry/types.ts";
import type { GatewayWorkerService } from "../runtime/gateway-worker-manager.ts";
import { classifyRouterIntent, type RouterEnvelopeContext } from "./intent-router.ts";
import { classifyModelMessage, parseModelSelectionReply } from "./model-intent.ts";
import {
  isClarificationExpired,
  RouterTurnStore,
  type RouterAttemptRecord,
  type RouterSummaryStatus,
} from "./router-turn-store.ts";
import {
  RouterPromptError,
  type RouterPlan,
  SmartRouterService,
} from "./smart-router-service.ts";

/** 一次协调输入, 来自 durable queue 的 routeId 与 messageId。 */
export interface RouterCoordinateInput {
  routeId: string;
  messageId: string;
  text: string;
}

/** 目标解析结果。 */
type TargetResolution =
  | { kind: "target"; session: SessionIndexRecord; label: string; reason: "explicit" | "content" | "decision" | "default" }
  | { kind: "ask"; question: string; candidates: Array<{ label: string; sessionId: string }> };

/**
 * 智能路由投递协调器。
 *
 * 路由模型只提交结构化决策, 本类负责原文投递一次、持久化 attempted 防重放、
 * 结构化澄清和目标解析。所有副作用都在路由轮次结束后发生。
 */
export class RouterCoordinator {
  private readonly chains = new Map<string, Promise<void>>();

  /**
   * 创建协调器。
   *
   * @param options 依赖。
   */
  constructor(private readonly options: {
    smartRouter: SmartRouterService;
    store: RouterTurnStore;
    registry: ManagerRegistry;
    workerManager: GatewayWorkerService;
    configStore: ConfigurationStore;
  }) {}

  /**
   * 协调一次微信入站消息, 返回面向用户的最终回复。
   *
   * @param input 队列原文与标识。
   * @returns 最终回复。
   */
  async coordinate(input: RouterCoordinateInput): Promise<string> {
    return this.withLock("router", () => this.coordinateLocked(input));
  }

  /**
   * 在同一串行链内执行, 避免并发轮次互相覆盖 activeTurns。
   *
   * @param key 串行键。
   * @param fn 实际工作。
   * @returns 工作结果。
   */
  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.chains.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.chains.get(key) === tail) {
        this.chains.delete(key);
      }
    }
  }

  /**
   * 串行协调实现。
   *
   * @param input 队列原文与标识。
   * @returns 最终回复。
   */
  private async coordinateLocked(input: RouterCoordinateInput): Promise<string> {
    const { store } = this.options;
    const key = RouterTurnStore.keyFor(input.routeId, input.messageId);
    const previous = await store.get(key);
    if (previous) {
      return this.replayReply(previous);
    }

    const managedDefault = await this.tryDefaultManagement(input.text);
    if (managedDefault) {
      return managedDefault;
    }

    const clarificationReply = await this.matchClarification(input.routeId, input.text);
    if (clarificationReply) {
      const replyKey = RouterTurnStore.keyFor(input.routeId, input.messageId);
      const attempt = await store.recordAttempt({
        routeId: input.routeId,
        messageId: input.messageId,
        turnId: clarificationReply.record.turnId ?? replyKey,
      });
      if (!attempt.created) {
        return this.replayReply(attempt.record);
      }
      if (!clarificationReply.sessionId) {
        const question = clarificationReply.record.clarification?.question ?? "请确认目标会话";
        await this.finish(replyKey, "failed", undefined, "选择不明确", input.text, "failed");
        return question + "\n该选项不明确, 请回复有效的 #会话索引。";
      }
      await store.update((snapshot) => {
        const consumed = snapshot.attempts[clarificationReply.record.key];
        if (consumed && consumed.status === "clarifying") {
          consumed.status = "attempted";
          consumed.updatedAt = new Date().toISOString();
        }
      });
      return this.deliverClarified(clarificationReply.record, clarificationReply.sessionId, replyKey);
    }

    const turnId = `hub-${randomUUID()}`;
    const attempt = await store.recordAttempt({
      routeId: input.routeId,
      messageId: input.messageId,
      turnId,
    });
    if (!attempt.created) return this.replayReply(attempt.record);

    // 仅处理明确称呼工作会话的业务指令, 模型管理和显式索引保留原路径.
    const addressed = input.text.trim().match(/^(?:请交给|交给|让|请)?([^,，:：。！？!?\n]{2,48}?)会话\s*[,，:：]\s*(\S[\s\S]*)$/u);
    if (addressed && !/#\d/.test(input.text) && classifyRouterIntent(input.text) === "business" &&
        classifyModelMessage(input.text).kind === "none" && !/^(当前|默认|当前工作|默认工作|工作)$/u.test(addressed[1].trim())) {
      const snapshot = await this.options.registry.readSnapshot();
      const normalize = (value: string) => value.replace(/\s+/gu, "").toLowerCase();
      const name = normalize(addressed[1]);
      const active = new Set(Object.values(snapshot.instances)
        .filter(owner => owner.state !== "stale" && owner.state !== "stopping").map(owner => owner.sessionId));
      const candidates = Object.values(snapshot.sessions).filter(entry =>
        entry.sessionId !== snapshot.router.routerSessionId && active.has(entry.sessionId) && entry.name);
      const exact = candidates.filter(entry => normalize(entry.name!) === name);
      const matches = exact.length ? exact : candidates.filter(entry => {
        const title = normalize(entry.name!);
        return title.startsWith(name) && /^[+＋/·、|:：_-]/u.test(title.slice(name.length));
      });
      if (matches.length !== 1 || /^(智能)?路由$/u.test(name)) {
        const choices = (matches.length ? matches : candidates).slice(0, 8);
        return this.saveClarification(key, input.text, "请确认要处理这条消息的工作会话:",
          choices.map(formatSession), choices.map(entry => entry.sessionId));
      }
      return this.deliverExplicit(input, key, turnId, matches[0]);
    }

    const context = await this.buildContext();
    let plan: RouterPlan;
    try {
      plan = await this.options.smartRouter.planRouterTurn(input.text, turnId, input.text, context);
    } catch (error) {
      const reason = describeFailure(error);
      await this.finish(key, "failed", undefined, reason, input.text, "failed");
      return reason;
    }

    const result = await this.applyPlan(input, key, turnId, plan);
    return plan.notice ? plan.notice + "\n" + result : result;
  }

  /** 确定性目标和显式索引共用同一条投递路径. */
  private async deliverExplicit(input: RouterCoordinateInput, key: string, turnId: string, target: SessionIndexRecord): Promise<string> {
    const label = formatSession(target);
    await this.setAttemptTarget(key, target.sessionId, label, turnId);
    try {
      const reply = await this.deliverOnce(target, input.text, label);
      await this.finish(key, "delivered", label, undefined, input.text, "delivered");
      return reply;
    } catch (error) {
      const reason = `${label} 投递失败: ${describeFailure(error)}`;
      await this.finish(key, "failed", label, reason, input.text, "failed");
      return reason;
    }
  }

  /** 执行一份已锁定的路由决策, 结果与模型切换通知分开生成. */
  private async applyPlan(input: RouterCoordinateInput, key: string, turnId: string, plan: RouterPlan): Promise<string> {
    if (plan.kind === "meta") {
      await this.finish(key, "delivered", undefined, undefined, input.text, "meta");
      return plan.reply;
    }

    const snapshot = await this.options.registry.readSnapshot();
    const routerSessionId = snapshot.router.routerSessionId;

    // 原文明确 # 目标优先于模型澄清, 直接投原文; 普通连续对话仍由默认目标兜底。
    const explicit = this.resolveExplicitTarget(input.text, snapshot, routerSessionId);
    if (explicit) {
      return this.deliverExplicit(input, key, turnId, explicit);
    }

    if (plan.kind === "ask") {
      const resolved = this.resolveCandidateSessionIds(plan.decision.candidates, snapshot);
      return this.saveClarification(
        key,
        input.text,
        plan.decision.question,
        resolved.map((entry) => entry.label),
        resolved.map((entry) => entry.sessionId),
      );
    }

    const resolution = await this.resolveTarget(input.text, plan, snapshot.sessions, routerSessionId);
    if (resolution.kind === "ask") {
      return this.saveClarification(
        key,
        input.text,
        resolution.question,
        resolution.candidates.map((entry) => entry.label),
        resolution.candidates.map((entry) => entry.sessionId),
      );
    }

    const target = resolution.session;
    const label = formatSession(target);
    await this.setAttemptTarget(key, target.sessionId, label, turnId);
    try {
      const reply = await this.deliverOnce(target, input.text, label);
      await this.finish(key, "delivered", label, undefined, input.text, "delivered");
      return reply;
    } catch (error) {
      const reason = `${label} 投递失败: ${describeFailure(error)}`;
      await this.finish(key, "failed", label, reason, input.text, "failed");
      return reason;
    }
  }

  /**
   * 确定性处理显式的默认工作目标管理, 不调用路由模型, 不暗改默认。
   *
   * @param text 队列原文。
   * @returns 处理结果; 非默认管理消息返回 undefined。
   */
  private async tryDefaultManagement(text: string): Promise<string | undefined> {
    const trimmed = text.trim();
    if (trimmed.length > 60) {
      return undefined;
    }
    const statusOnly = /^(?:查看|当前|查询)?默认(?:工作)?(?:目标|会话)?(?:是什么|是哪|有哪些)?\??$/u.test(trimmed);
    if (statusOnly) {
      const current = await this.options.smartRouter.getDefaultTarget();
      return current ? `当前默认工作目标: ${formatSession(current)}。` : "当前未设置默认工作目标。";
    }
    // 只接收带明确设置动词的完整指令, 含"默认"的业务问题一律不拦截。
    const setting = trimmed.match(
      /^(?:请|帮我|麻烦)?(?:把|将)?默认(?:工作)?(?:目标|会话)?(?:设(?:置)?为|设成|改成|改为|切换到|切到|指定为|用)\s*(#[1-9]\d*|[^\s#]+)\s*[。!！]?$/u,
    );
    if (!setting?.[1]) {
      return undefined;
    }
    const query = setting[1];
    const snapshot = await this.options.registry.readSnapshot();
    const routerId = snapshot.router.routerSessionId;
    const candidates = Object.values(snapshot.sessions).filter((entry) => entry.sessionId !== routerId);
    const indexMatch = query.match(/^#([1-9]\d*)$/u);
    const needle = compactText(query);
    const matches = indexMatch
      ? candidates.filter((entry) => entry.publicIndex === Number(indexMatch[1]))
      : candidates.filter((entry) => {
          const name = compactText(entry.name ?? "");
          return name.length >= 2 && needle.length >= 2 && (name.includes(needle) || needle.includes(name));
        });
    if (matches.length !== 1) {
      return `未能唯一确定默认工作目标“${query}”, 请写明 #索引 或唯一会话名称; 默认目标未被修改。`;
    }
    const target = matches[0];
    await this.options.smartRouter.setDefaultTarget(target.sessionId);
    await this.options.store.update((current) => {
      current.context.defaultTarget = formatSession(target);
    });
    return `已将默认工作目标设为 ${formatSession(target)}。`;
  }

  /**
   * 已存在的投递记录不再重投, 返回明确的受控说明。
   *
   * @param record 已有记录。
   * @returns 面向用户的说明。
   */
  private replayReply(record: RouterAttemptRecord): string {
    if (record.status === "delivered") {
      return record.targetLabel
        ? `该消息已投递到 ${record.targetLabel}, 本次不重复投递。`
        : "该消息已处理完成, 本次不重复投递。";
    }
    if (record.status === "clarifying" && record.clarification && !isClarificationExpired(record.clarification)) {
      return record.clarification.question;
    }
    if (record.status === "failed" || record.status === "uncertain") {
      const reason = record.failureReason ? `原因: ${record.failureReason}。` : "";
      return `该消息${record.targetLabel ? `已尝试投递到 ${record.targetLabel}` : "已尝试路由"}, 结果未确认, 为避免重复副作用不会自动再投。${reason}`;
    }
    return "该消息已尝试投递, 结果未确认, 为避免重复副作用不会自动再投。";
  }

  /**
   * 构造有界的结构化上下文。
   *
   * @returns 路由上下文。
   */
  private async buildContext(): Promise<RouterEnvelopeContext> {
    const { configStore, store } = this.options;
    const { config } = await configStore.load();
    const options = config.routing.context;
    const recentTurns = options?.recentTurns ?? 5;
    const snapshot = await store.read();
    const state = snapshot.context;
    const current = await this.options.smartRouter.getDefaultTarget();
    return {
      ...state,
      defaultTarget: current && formatSession(current),
      clarification: state.clarification && !isClarificationExpired(state.clarification)
        ? state.clarification : undefined,
      recentTurns,
      maxHistoryTokens: options?.maxHistoryTokens ?? 2000,
    };
  }

  /**
   * 解析原文中唯一明确的 # 索引目标; 同名或不存在时返回 undefined, 不猜第一个。
   *
   * @param text 队列原文。
   * @param snapshot registry 快照。
   * @param routerSessionId 路由入口会话 ID。
   * @returns 唯一目标会话或 undefined。
   */
  private resolveExplicitTarget(
    text: string,
    snapshot: RegistrySnapshot,
    routerSessionId: string | undefined,
  ): SessionIndexRecord | undefined {
    const indexMatch = text.match(/(?:^|\s)#(\d{1,5})\b/u);
    if (!indexMatch) {
      return undefined;
    }
    const matches = Object.values(snapshot.sessions).filter((entry) =>
      entry.sessionId !== routerSessionId && entry.publicIndex === Number(indexMatch[1]),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  /**
   * 用 registry 核实模型澄清候选, 只保留能唯一绑定到合法会话的标签。
   *
   * @param candidates 模型给出的候选标签。
   * @param snapshot registry 快照。
   * @returns 可选择的标签与会话 ID。
   */
  private resolveCandidateSessionIds(
    candidates: string[],
    snapshot: RegistrySnapshot,
  ): Array<{ label: string; sessionId: string }> {
    const sessions = Object.values(snapshot.sessions);
    const resolved: Array<{ label: string; sessionId: string }> = [];
    for (const label of candidates) {
      const index = label.match(/(?:^|\s)#(\d{1,5})\b/u);
      const byIndex = index
        ? sessions.filter((entry) => entry.publicIndex === Number(index[1]))
        : [];
      const compact = compactText(label);
      const byName = compact.length >= 2
        ? sessions.filter((entry) => {
            const name = compactText(entry.name ?? "");
            return name.length >= 2 && (name.includes(compact) || compact.includes(name));
          })
        : [];
      const matches = index ? byIndex : byName;
      if (matches.length === 1 && matches[0].sessionId !== snapshot.router.routerSessionId && !resolved.some(entry => entry.sessionId === matches[0].sessionId)) {
        resolved.push({ label: formatSession(matches[0]), sessionId: matches[0].sessionId });
      }
    }
    return resolved;
  }

  /**
   * 解析目标: 明确 # 优先, 其次内容唯一匹配, 再普通连续对话默认目标; 模糊则澄清。
   *
   * @param text 队列原文。
   * @param plan 路由计划。
   * @param sessions 会话索引。
   * @param routerSessionId 路由入口会话 ID。
   * @returns 目标或澄清。
   */
  private async resolveTarget(
    text: string,
    plan: RouterPlan,
    sessions: Record<string, SessionIndexRecord>,
    routerSessionId: string | undefined,
  ): Promise<TargetResolution> {
    const candidates = Object.values(sessions).filter((session) => session.sessionId !== routerSessionId);
    const activeIds = new Set(
      Object.values((await this.options.registry.readSnapshot()).instances)
        .filter((instance) => instance.state !== "stale" && instance.state !== "stopping")
        .map((instance) => instance.sessionId),
    );
    const askCandidates = candidates
      .filter((session) => activeIds.has(session.sessionId))
      .slice(0, 8)
      .map((session) => ({ label: formatSession(session), sessionId: session.sessionId }));

    const indexMatch = text.match(/(?:^|\s)#(\d{1,5})\b/);
    if (indexMatch) {
      const found = candidates.find((session) => session.publicIndex === Number(indexMatch[1]));
      if (found) {
        return { kind: "target", session: found, label: formatSession(found), reason: "explicit" };
      }
      return {
        kind: "ask",
        question: `未找到 #${indexMatch[1]} 对应的会话, 请确认目标。`,
        candidates: askCandidates,
      };
    }

    const compact = compactText(text);
    const matched = compact.length < 2 ? [] : candidates.filter((session) => {
      const name = compactText(session.name ?? "");
      return name.length >= 2 && (compact.includes(name) || name.includes(compact));
    });
    if (matched.length === 1) {
      return { kind: "target", session: matched[0], label: formatSession(matched[0]), reason: "content" };
    }
    if (matched.length > 1) {
      return {
        kind: "ask",
        question: `目标会话不明确, 请从候选中选择: ${matched.map(formatSession).join("、")}。`,
        candidates: matched.slice(0, 8).map((session) => ({ label: formatSession(session), sessionId: session.sessionId })),
      };
    }

    if (plan.kind === "dispatch") {
      const session = candidates.find((entry) => entry.sessionId === plan.decision.sessionId);
      if (session) {
        return { kind: "target", session, label: formatSession(session), reason: "decision" };
      }
      return {
        kind: "ask",
        question: "模型提交的目标会话不存在或不可用, 请明确选择目标会话。",
        candidates: askCandidates,
      };
    }

    const snapshot = await this.options.registry.readSnapshot();
    const defaultId = snapshot.router.defaultTargetSessionId;
    const defaultSession = defaultId ? candidates.find((entry) => entry.sessionId === defaultId) : undefined;
    if (defaultSession) {
      return { kind: "target", session: defaultSession, label: formatSession(defaultSession), reason: "default" };
    }
    return {
      kind: "ask",
      question: "请明确要交给哪个会话处理这条消息。",
      candidates: askCandidates,
    };
  }

  /**
   * 用串行锁确保同一目标会话上一次投递完成后才发下一条, 不循环 prompt。
   *
   * @param session 目标会话。
   * @param text 队列原文。
   * @param label 目标标签。
   * @returns 最终回复。
   */
  private async deliverOnce(session: SessionIndexRecord, text: string, label: string): Promise<string> {
    return this.withLock(`target:${session.sessionId}`, async () => {
      let owner = await this.options.workerManager.getAvailableOwner?.(session.sessionId);
      if (!owner) {
        await this.options.smartRouter.ensureOwner(session);
        owner = await this.options.workerManager.getAvailableOwner?.(session.sessionId);
      }
      if (owner?.state === "running") {
        owner = await this.waitForIdleOwner(session.sessionId);
      }
      if (!owner || owner.state === "running") {
        throw new RouterPromptError("目标会话忙碌或已离线, 本轮未派发, 不会自动重投。");
      }
      const reply = await this.options.smartRouter.promptWithFallback(
        session.sessionId,
        text,
        owner.instanceId,
        false,
        false,
      );
      return `[${label}]\n${reply}`;
    });
  }

  /**
   * 真实 owner 忙时有界等待其空闲, 超时不派发也不重复 prompt。
   *
   * @param sessionId 目标会话 ID。
   * @param maxWaitMs 最长等待毫秒数。
   * @param pollMs 轮询间隔毫秒数。
   * @returns 空闲 owner; 超时或无 owner 时返回 undefined。
   */
  private async waitForIdleOwner(
    sessionId: string,
    maxWaitMs = 8000,
    pollMs = 100,
  ): Promise<WorkerInstanceRecord | undefined> {
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const owner = await this.options.workerManager.getAvailableOwner?.(sessionId);
      if (!owner || owner.state !== "running") {
        return owner;
      }
      if (Date.now() >= deadline) {
        return undefined;
      }
      await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, pollMs));
    }
  }

  /**
   * 保存结构化澄清, 绑定候选与队列原问题, 仅未完成项保留正文。
   *
   * @param key 投递键。
   * @param originalMessage 队列原文。
   * @param question 澄清问题。
   * @param candidates 候选标签。
   * @param candidateSessionIds 候选会话 ID。
   * @returns 澄清问题。
   */
  private async saveClarification(
    key: string,
    originalMessage: string,
    question: string,
    candidates: string[],
    candidateSessionIds: string[],
  ): Promise<string> {
    const now = new Date().toISOString();
    await this.options.store.update((snapshot) => {
      const record = snapshot.attempts[key];
      if (!record) {
        return;
      }
      for (const previous of Object.values(snapshot.attempts)) {
        if (previous.key !== record.key && previous.routeId === record.routeId && previous.status === "clarifying") {
          previous.status = "uncertain";
          delete previous.clarification;
          previous.updatedAt = now;
        }
      }
      record.status = "clarifying";
      record.updatedAt = now;
      record.clarification = {
        question,
        candidates,
        candidateSessionIds,
        originalMessage,
        createdAt: now,
      };
      snapshot.context.clarification = { question, candidates, createdAt: now };
      snapshot.context.summaries = [
        ...snapshot.context.summaries,
        { turnId: record.turnId ?? key, status: "clarifying", createdAt: now },
      ];
    });
    return candidates.length
      ? [question, ...candidates.map((label, i) => `${i + 1}. ${label}`), "请回复序号或 #会话索引。"].join("\n")
      : question + "\n请回复 #会话索引。";
  }

  /**
   * 匹配用户对澄清的选择, 返回原问题与目标会话。
   *
   * @param routeId 微信 route。
   * @param text 用户回复。
   * @returns 匹配到的记录与目标会话 ID。
   */
  private async matchClarification(
    routeId: string,
    text: string,
  ): Promise<{ record: RouterAttemptRecord; sessionId: string } | undefined> {
    if (text.trim().length > 40) {
      return undefined;
    }
    // 模型待选与路由澄清互斥: 有模型待选时数字选择只交给模型, 不消耗路由澄清。
    if (await this.hasModelSelectionPending(text)) {
      return undefined;
    }
    const snapshot = await this.options.store.read();
    const latest = Object.values(snapshot.attempts)
      .filter((record) =>
        record.routeId === routeId &&
        record.status === "clarifying" &&
        record.clarification &&
        !isClarificationExpired(record.clarification),
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    if (!latest?.clarification || !isChoiceOnlyReply(text, latest.clarification.candidates)) {
      return undefined;
    }
    const choice = text.trim().replace(/[。!！]$/u, "");
    let sessionId = matchChoice(choice, latest.clarification.candidates, latest.clarification.candidateSessionIds);
    if (!sessionId && !latest.clarification.candidateSessionIds.length && /^#\d+$/u.test(choice)) {
      const registry = await this.options.registry.readSnapshot();
      sessionId = this.resolveExplicitTarget(choice, registry, registry.router.routerSessionId)?.sessionId;
    }
    return { record: latest, sessionId: sessionId ?? "" };
  }

  /**
   * 判断当前回复是否应留给模型待选, 避免与路由数字选择串用。
   *
   * @param text 用户回复。
   * @returns 存在模型待选且回复是明确序号时返回 true。
   */
  private async hasModelSelectionPending(text: string): Promise<boolean> {
    const models = this.options.smartRouter.modelService;
    if (!models || parseModelSelectionReply(text) === undefined) {
      return false;
    }
    try {
      const snapshot = await this.options.registry.readSnapshot();
      const routerSessionId = snapshot.router.routerSessionId;
      return Boolean(routerSessionId && await models.hasPending(routerSessionId));
    } catch {
      return false;
    }
  }

  /**
   * 用户选择候选后, 用队列原文向所选会话投递一次并清除澄清。
   *
   * @param record 澄清记录。
   * @param sessionId 用户选择的会话 ID。
   * @param replyKey 澄清回复自身的投递键。
   * @returns 最终回复。
   */
  private async deliverClarified(record: RouterAttemptRecord, sessionId: string, replyKey: string): Promise<string> {
    const snapshot = await this.options.registry.readSnapshot();
    const session = snapshot.sessions[sessionId];
    const originalMessage = record.clarification?.originalMessage ?? "";
    const label = session ? formatSession(session) : "所选会话";
    const settle = async (status: "attempted" | "failed" | "delivered", reason?: string) => {
      const now = new Date().toISOString();
      await this.options.store.update((current) => {
        for (const key of [record.key, replyKey]) {
          const existing = current.attempts[key];
          if (!existing || existing.status !== "attempted") throw new Error("澄清投递状态已变化");
          existing.status = status;
          existing.targetSessionId = sessionId;
          existing.targetLabel = label;
          existing.updatedAt = now;
          if (reason) existing.failureReason = reason;
          delete existing.clarification;
        }
        delete current.context.clarification;
        if (status !== "attempted") {
          current.context.summaries.push({ turnId: record.turnId ?? record.key, status, target: label, createdAt: now });
        }
      });
    };
    if (!session || sessionId === snapshot.router.routerSessionId || !originalMessage) {
      const reason = "所选会话不存在或不可用, 未派发。";
      await settle("failed", reason);
      return reason;
    }
    await settle("attempted");
    let result: string;
    try {
      result = await this.deliverOnce(session, originalMessage, label);
    } catch (error) {
      const reason = describeFailure(error);
      await settle("failed", reason);
      return `${label} 投递失败: ${reason}`;
    }
    await settle("delivered");
    return result;
  }

  /**
   * 原子更新投递记录与短摘要。
   *
   * @param key 投递键。
   * @param status 终态。
   * @param targetLabel 目标标签。
   * @param failureReason 脱敏失败原因。
   * @param originalMessage 队列原文, 仅用于纠正未完成澄清时保留。
   * @param summaryStatus 摘要状态。
   * @returns 无返回值。
   */
  private async finish(
    key: string,
    status: "delivered" | "failed",
    targetLabel: string | undefined,
    failureReason: string | undefined,
    originalMessage: string,
    summaryStatus: RouterSummaryStatus,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.options.store.update((snapshot) => {
      const record = snapshot.attempts[key];
      if (!record) {
        return;
      }
      record.status = status;
      record.updatedAt = now;
      if (targetLabel) {
        record.targetLabel = targetLabel;
      }
      if (failureReason) {
        record.failureReason = failureReason;
      }
      delete record.clarification;
      snapshot.context.summaries = [
        ...snapshot.context.summaries,
        {
          turnId: record.turnId ?? key,
          status: summaryStatus,
          ...(targetLabel ? { target: targetLabel } : {}),
          createdAt: now,
        },
      ];
      void originalMessage;
    });
  }

  /**
   * 原子写入已选定的目标, 忙时恢复已保存目标而不重新选择。
   *
   * @param key 投递键。
   * @param sessionId 目标会话 ID。
   * @param label 目标标签。
   * @param turnId 本轮 ID。
   * @returns 无返回值。
   */
  private async setAttemptTarget(
    key: string,
    sessionId: string,
    label: string,
    turnId: string,
  ): Promise<void> {
    await this.options.store.update((snapshot) => {
      const record = snapshot.attempts[key];
      if (!record) {
        return;
      }
      record.targetSessionId = sessionId;
      record.targetLabel = label;
      record.turnId = turnId;
      record.updatedAt = new Date().toISOString();
    });
  }
}

/**
 * 生成脱敏失败说明, 不暴露 provider 或异常原文。
 *
 * @param error 异常。
 * @returns 中文说明。
 */
function describeFailure(error: unknown): string {
  if (error instanceof RouterPromptError) {
    return error.message;
  }
  return "目标会话处理失败, 执行结果未确认, 不会自动重投。";
}

/**
 * 匹配用户对澄清的显式选择, 不信任模糊文本。
 *
 * @param text 用户回复。
 * @param candidates 候选标签。
 * @param candidateSessionIds 候选会话 ID。
 * @returns 命中的会话 ID 或 undefined。
 */
function matchChoice(
  text: string,
  candidates: string[],
  candidateSessionIds: string[],
): string | undefined {
  const indexMatch = text.match(/^(?:选|选择)?\s*#(\d{1,5})\b/);
  if (indexMatch) {
    const label = candidates.find((entry) => labelIndex(entry) === Number(indexMatch[1]));
    return label ? candidateSessionIds[candidates.indexOf(label)] : undefined;
  }
  const ordinal = text.match(/^(?:第|选择|选)?\s*(\d{1,2})\s*(?:个|项)?$/);
  if (ordinal) {
    const index = Number(ordinal[1]) - 1;
    if (index >= 0 && index < candidateSessionIds.length) {
      return candidateSessionIds[index];
    }
  }
  const compact = compactText(text);
  if (compact.length >= 2) {
    const exact = candidates.map((entry, i) => ({ name: compactText(entry.replace(/^#\d+\s*/u, "")), i }))
      .filter(({ name }) => name === compact);
    if (exact.length === 1) return candidateSessionIds[exact[0].i];
  }
  return undefined;
}

/** 提取候选标签里的精确 # 索引, 避免 #1 误匹配 #12。 */
function labelIndex(label: string): number | undefined {
  const match = label.match(/(?:^|\s)#(\d{1,5})\b/u);
  return match ? Number(match[1]) : undefined;
}

/**
 * 判断是否纯选择回复, 避免把带新任务正文的 # 消息当成历史澄清选择。
 *
 * @param text 用户回复。
 * @param candidates 候选标签。
 * @returns 仅表达选择时返回 true。
 */
function isChoiceOnlyReply(text: string, candidates: string[]): boolean {
  const trimmed = text.trim();
  if (/^(?:选|选择|第)?\s*\d{1,5}\s*(?:个|项|号)?\s*[。!！]?$/u.test(trimmed)) {
    return true;
  }
  const indexed = trimmed.match(/^(?:选|选择)?\s*#(\d{1,5})\s*(.*)$/u);
  if (indexed) {
    const rest = (indexed[2] ?? "").replace(/[。!！]/gu, "").trim();
    if (!rest) {
      return true;
    }
    const label = candidates.find((entry) => labelIndex(entry) === Number(indexed[1]));
    if (!label) {
      return false;
    }
    return compactText(rest) === compactText(label.replace(/#\d{1,5}\b/u, "").trim());
  }
  const compact = compactText(trimmed);
  return candidates.some((entry) => {
    const namePart = compactText(entry.replace(/#\d{1,5}\b/u, "").trim());
    return namePart.length >= 2 && namePart === compact;
  });
}

/** 紧凑化会话文本用于匹配。 */
function compactText(text: string): string {
  return text.replace(/那个|这个|智能|会话|模型|的|一下|请|帮我|麻烦/g, "").replace(/\s+/g, "").trim();
}

/** 格式化会话标签。 */
function formatSession(session: SessionIndexRecord): string {
  return `#${session.publicIndex ?? "?"} ${session.name ?? session.projectAlias}`;
}
