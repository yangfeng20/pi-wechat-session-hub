import { WorkerTurnAbortedError } from "../runtime/worker-turn.ts";
import { reviewSelector, type ReviewService } from "../review/service.ts";
import type { ReviewRecord } from "../review/types.ts";
import { applyReview, explicitWork, previewContent, REVIEW_CLARIFY } from "./wechat-history.ts";
import { randomUUID } from "node:crypto";
import type { ConfigurationStore } from "../config/store.ts";
import { ProjectServiceError } from "../projects/project-service.ts";
import type { ManagerRegistry } from "../registry/manager-registry.ts";
import type { RegistrySnapshot, SessionIndexRecord, WorkerInstanceRecord } from "../registry/types.ts";
import { BackgroundWorkerManagerError } from "../runtime/background-worker-manager.ts";
import type { GatewayWorkerService } from "../runtime/gateway-worker-manager.ts";
import { UiWorkerManagerError } from "../runtime/ui-worker-manager.ts";
import {
  formatLifecycleSession,
  hasExplicitForceIntent,
  resolveExplicitLifecycleIndex,
  SessionLifecycleError,
} from "../gateway/session-lifecycle.ts";
import type { SessionLifecycleService } from "../gateway/session-lifecycle-service.ts";
import type { RouterEnvelopeContext } from "./intent-router.ts";
import { excerpt } from "./session-topics.ts";
import { parseModelSelectionReply } from "./model-intent.ts";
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

/** 仅保存微信侧可见的问答片段, 不把工作会话标签当成首行答案. */
function summarizeExchange(userText: string, reply?: string, label?: string) {
  const user = excerpt(userText, false);
  if (!user) return undefined;
  const prefix = label ? `[${label}]\n` : "";
  const assistant = excerpt(reply?.startsWith(prefix) ? reply.slice(prefix.length) : reply, true);
  return assistant ? { user, assistant } : { user };
}

/** 一次协调输入, 来自 durable queue 的 routeId 与 messageId。 */
export interface RouterCoordinateInput {
  attachments?: import("../gateway/channel-types.ts").IlinkAttachment[];
  receivedAt?: string;
  routeId: string;
  messageId: string;
  text: string;
}

/** 只给模型提供本条原文提及的候选, 不依据历史消息单独启动任务. */
function mentionsTask(text: string, task: { taskId: string; name: string; aliases: string[] }): boolean {
  const request = text.trim().split(/[，,。！!；;\n]/u, 1)[0];
  if (/^(?:请)?(?:不要|别|不用|取消|暂停|停止|修改|如果|假如)|[?？]|(?:怎么|如何|能否|是否|什么时候)/u.test(request)) return false;
  const terms = [task.name.replaceAll("{date}", ""), ...task.aliases];
  return request.split(/[^a-z0-9_-]+/iu).includes(task.taskId) ||
    terms.some(term => term.match(/[\p{L}\p{N}]+/gu)?.some(word =>
      word.length >= 2 && (request.includes(word) || request.includes(word.slice(-2)))));
}

/**
 * 智能路由投递协调器。
 *
 * 路由模型只提交结构化决策, 本类负责最终消息投递一次、持久化 attempted 防重放、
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
    attachmentService?: import("../gateway/inbound-attachments.ts").InboundAttachmentService;
    store: RouterTurnStore;
    registry: ManagerRegistry;
    workerManager: GatewayWorkerService;
    configStore: ConfigurationStore;
    sessionLifecycle?: SessionLifecycleService;
    reviews?: ReviewService;
    independentTasks?: Pick<import("../lifecycle/independent-tasks.ts").IndependentTasks, "candidates" | "inbound">;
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

    const receivedAt = input.receivedAt ?? new Date().toISOString();
    const context = await this.buildContext(input.routeId, input.messageId, receivedAt);
    const hasAttachments = !!input.attachments?.length;
    if (hasAttachments) context.attachmentKinds = input.attachments?.map(item => item.kind);
    if (!hasAttachments && this.options.independentTasks && !input.text.trim().startsWith("/")) {
      const list = await this.options.independentTasks.candidates().catch(() => []);
      context.tasks = list.filter(task => mentionsTask(input.text, task)).slice(0, 12);
    }
    const clarificationReply = hasAttachments ? undefined : await this.matchClarification(input.routeId, input.text);
    if (clarificationReply && context.focusedReview && !input.text.trim().startsWith("#")) return REVIEW_CLARIFY;
    if (clarificationReply) {
      const replyKey = RouterTurnStore.keyFor(input.routeId, input.messageId);
      const attempt = await store.recordAttempt({
        routeId: input.routeId,
        messageId: input.messageId,
        turnId: clarificationReply.record.turnId ?? replyKey,
        attachmentTurn: !!clarificationReply.record.clarification?.attachments?.length,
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
          delete consumed.clarification;
          consumed.updatedAt = new Date().toISOString();
        }
      });
      return this.deliverClarified(clarificationReply.record, clarificationReply.sessionId, replyKey);
    }

    // 新话题不能让后续数字回复继续确认旧附件.
    if (context.clarification) {
      await store.update(snapshot => {
        for (const record of Object.values(snapshot.attempts)) {
          if (record.routeId !== input.routeId || record.status !== "clarifying" || !record.clarification?.attachments?.length) continue;
          record.status = "uncertain";
          delete record.clarification;
          if (snapshot.context.clarification?.routeId === input.routeId) delete snapshot.context.clarification;
        }
      });
    }
    const managedDefault = hasAttachments ? undefined : await this.tryDefaultManagement(input.text);
    if (managedDefault) return managedDefault;
    const turnId = `hub-${randomUUID()}`;
    const attempt = await store.recordAttempt({
      routeId: input.routeId,
      messageId: input.messageId,
      attachmentTurn: hasAttachments,
      turnId,
    });
    if (!attempt.created) return this.replayReply(attempt.record);

    let plan: RouterPlan;
    try {
      plan = await this.options.smartRouter.planRouterTurn(input.text, turnId, input.text, context);
    } catch (error) {
      const reason = describeFailure(error);
      await this.finish(key, "failed", undefined, reason, input.text, "failed");
      return reason;
    }

    if (hasAttachments && plan.kind !== "dispatch" && plan.kind !== "ask" && plan.kind !== "none") {
      const reply = "带附件的消息只支持投递工作会话. 请单独发送审核或管理指令, 附件未派发.";
      await this.finish(key, "failed", undefined, reply, input.text, "failed");
      return reply;
    }
    // 用户的短审核指令不能因模型误判而成为普通工作指令.
    const selector = reviewSelector(input.text);
    if (plan.kind !== "review" && selector !== undefined && (!selector || /^\d+$/u.test(selector) ||
        context.reviews?.some(item => item.title === selector))) {
      const reply = "未确认对应的待审核版本, 本次没有执行. 请核实通知并指定审核标题.";
      await this.finish(key, "failed", undefined, reply, input.text, "failed", reply);
      return reply;
    }
    if (plan.kind === "review") {
      let reply = REVIEW_CLARIFY;
      let reviewContext: RouterAttemptRecord["reviewContext"];
      if (this.options.reviews) {
        try {
          reply = await applyReview(this.options.reviews, plan.decision, input.text, context.reviews ?? [],
            receivedAt, context.focusedReview, row => this.discussReview(row, input.text, key, turnId),
            ({ reviewId, version }) => { reviewContext = { reviewId, version }; });
        } catch {
          reply = plan.decision.decision === "discuss"
            ? "未能确认来源会话的答复, 本轮未认领审核, 不自动重试."
            : "审核结果未确认, 请查询审核状态. 未转交其他会话, 不自动重试.";
        }
      }
      await this.finish(key, "delivered", undefined, undefined, input.text, "meta", reply, reviewContext);
      return reply;
    }
    if (plan.kind === "task") {
      const { taskId, additionalInstructions } = plan.decision;
      const valid = context.tasks?.some(t => t.taskId === taskId) &&
        (!additionalInstructions || input.text.includes(additionalInstructions));
      const reply = valid && this.options.independentTasks
        ? await this.options.independentTasks.inbound({ taskId, additionalInstructions }, input.routeId, input.messageId, receivedAt)
        : undefined;
      const result = reply ?? "任务或附加要求未确认, 未执行. 请用 /task list 核对.";
      await this.finish(key, "delivered", undefined, undefined, input.text, "meta", result);
      return result;
    }
    let forwardOriginal = plan.kind === "dispatch" && plan.decision.independent;
    if (context.focusedReview && plan.kind !== "meta" && plan.kind !== "ask") {
      const decision = plan.kind === "none" ? undefined : plan.decision;
      const target = decision && "sessionId" in decision && decision.sessionId
        ? (await this.options.registry.readSnapshot()).sessions[decision.sessionId] : undefined;
      const newSession = decision?.kind === "create" && /^(?:请|帮我)?(?:创建|新建|开)(?:一个|个)?(?:前台|后台)?会话/u.test(input.text.trim());
      // 独立工作只传原话. 已点名的转述按用户指定目标处理, 不能把审核稿里的会话名当作授权.
      const independent = decision?.kind === "dispatch" && !hasAttachments && target &&
        (decision.independent || (target.name && target.name.length >= 2 && input.text.includes(target.name))) &&
        !context.reviews?.some(r => input.text.includes(r.title) || r.source === formatSession(target));
      const addressed = explicitWork(input.text, target);
      if (independent && !addressed) forwardOriginal = true;
      if (!newSession && !independent && !addressed) {
        await this.finish(key, "failed", undefined, "待审核回复需确认", input.text, "failed", REVIEW_CLARIFY);
        return REVIEW_CLARIFY;
      }
    }
    // 澄清可以保留候选目标, 但不能用后续的选择把审核原话改写成新指令.
    if (context.focusedReview && plan.kind === "ask" && plan.decision.message) {
      plan = { ...plan, decision: { ...plan.decision, message: input.text } };
    }
    if (plan.kind === "dispatch" && forwardOriginal) {
      plan = { ...plan, decision: { ...plan.decision, message: input.text } };
    }
    const result = await this.applyPlan(input, key, turnId, plan);
    return plan.notice ? plan.notice + "\n" + result : result;
  }

  /** 不认领审核或切换默认目标, 只将本轮问题交给实际来源. */
  private async discussReview(row: ReviewRecord, text: string, key: string, turnId: string): Promise<string> {
    const snapshot = await this.options.registry.readSnapshot();
    const target = snapshot.sessions[row.sourceSessionId];
    if (!target || target.sessionId === snapshot.router.routerSessionId) throw new Error("审核来源不可用.");
    const label = formatSession(target);
    await this.setAttemptTarget(key, target.sessionId, label, turnId);
    const message = [
      "[HUB_REVIEW_DISCUSSION]",
      "这是待审核内容的讨论, 不是批准、提交或改稿续接. 只读核实并直接回答, 不改审核状态、不执行外部动作、不另发通知.",
      "关联版本: " + JSON.stringify({ reviewId: row.reviewId, version: row.version }),
      "微信用户原话:\n" + text,
    ].join("\n\n");
    return this.deliverOnce(target, message, label, undefined, row);
  }

  /** 按路由决策原样发送最终正文, 不拼接原始请求或再次解析命令. */
  private async deliverExplicit(input: RouterCoordinateInput, key: string, turnId: string, target: SessionIndexRecord, message: string): Promise<string> {
    const label = formatSession(target);
    await this.setAttemptTarget(key, target.sessionId, label, turnId);
    try {
      const reply = await this.deliverOnce(target, message, label, input.attachments);
      await this.finish(key, "delivered", label, undefined, input.text, "delivered", reply);
      return reply;
    } catch (error) {
      const reason = error instanceof WorkerTurnAbortedError
        ? `${label} ${error.message}`
        : `${label} 投递失败: ${describeFailure(error)}`;
      await this.finish(key, "failed", label, reason, input.text, "failed");
      return reason;
    }
  }

  /** 执行一份已锁定的路由决策, 结果与模型切换通知分开生成. */
  private async applyPlan(input: RouterCoordinateInput, key: string, turnId: string, plan: Exclude<RouterPlan, { kind: "review" | "task" }>): Promise<string> {
    if (plan.kind === "meta") {
      await this.finish(key, "delivered", undefined, undefined, input.text, "meta", plan.reply);
      return plan.reply;
    }
    if (plan.kind === "create" || plan.kind === "resume" || plan.kind === "stop" || plan.kind === "abort") {
      return this.applyLifecyclePlan(input, key, turnId, plan);
    }

    const snapshot = await this.options.registry.readSnapshot();
    const routerSessionId = snapshot.router.routerSessionId;

    // 不再通过正文包含会话名或默认目标推翻 AI 判断. 明确索引是用户给出的目标约束.
    const decision = plan.kind === "none" ? undefined : plan.decision;
    // 工单、PR 等正文编号不是会话地址. 仅保留用户明确指定的会话约束.
    const address = input.text.match(/(?:^\s*|(?:交给|转给|发给|派给|会话|排查|处理|让)\s*)(#\d{1,5})\b/u);
    const explicit = address && !/#\d+\s*(?:和|或|、|与|及)\s*#\d+/u.test(input.text)
      ? this.resolveExplicitTarget(address[1], snapshot, routerSessionId) : undefined;
    const chosen = decision?.kind === "dispatch" && Object.hasOwn(snapshot.sessions, decision.sessionId)
      ? snapshot.sessions[decision.sessionId] : undefined;
    if (decision?.kind === "dispatch" && decision.message?.trim() && chosen && chosen.sessionId !== routerSessionId &&
        (!address || explicit?.sessionId === chosen.sessionId)) {
      if (input.attachments?.length && (!explicitWork(input.text, chosen) || !address)) {
        return this.saveClarification(key, input.text, "请确认微信附件的接收会话:", [formatSession(chosen)],
          [chosen.sessionId], decision.message, input.attachments);
      }
      return this.deliverExplicit(input, key, turnId, chosen, decision.message);
    }

    const ask = decision?.kind === "ask" ? decision : undefined;
    // 纯附件只有适配器生成的占位文案, 即使模型仅给出候选也应保留待选附件.
    const placeholder = input.attachments?.length && (input.text === "请查看这张图片。" || input.text === "请查看这条微信消息附带的内容。");
    const message = ask?.message?.trim() || (placeholder && ask ? input.text : undefined);
    if (!message) {
      const question = ask?.question ?? "目标会话不明确或缺少有效正文, 请补充目标和要发送的内容。";
      await this.finish(key, "failed", undefined, "未形成可投递的决策", input.text, "failed", question);
      return question;
    }
    const resolved = this.resolveCandidateSessionIds(ask?.candidates ?? [], snapshot);
    const activeIds = new Set(Object.values(snapshot.instances)
      .filter(owner => owner.state !== "stale" && owner.state !== "stopping")
      .map(owner => owner.sessionId));
    const candidates = resolved.length ? resolved : Array.from(activeIds, id => snapshot.sessions[id])
      .filter(session => session && session.sessionId !== routerSessionId)
      .map(session => ({ sessionId: session.sessionId, label: formatSession(session) }));
    return this.saveClarification(key, input.text, ask?.question ?? "目标会话不明确, 请选择工作会话:",
      candidates.map(entry => entry.label), candidates.map(entry => entry.sessionId), message, input.attachments);
  }

  /**
   * 执行会话创建、恢复、关闭或中断决策, 每轮只产生一次副作用。
   *
   * 显式索引与模型目标冲突时拒绝; 关闭会话的强制中断只采信用户原文,
   * 不盲信模型传入的 force 参数。
   *
   * @param input 队列原文与标识。
   * @param key 投递记录键。
   * @param turnId 本轮唯一 ID。
   * @param plan 已记录的生命周期决策计划。
   * @returns 面向用户的最终回复。
   */
  private async applyLifecyclePlan(
    input: RouterCoordinateInput,
    key: string,
    turnId: string,
    plan: RouterPlan,
  ): Promise<string> {
    const lifecycle = this.options.sessionLifecycle;
    if (!lifecycle) {
      const reason = "当前 Hub 未接入会话生命周期服务, 本次未执行会话操作。";
      await this.finish(key, "failed", undefined, reason, input.text, "failed");
      return reason;
    }
    const snapshot = await this.options.registry.readSnapshot();
    const routerSessionId = snapshot.router.routerSessionId;
    if (plan.kind === "create") {
      const decision = plan.decision;
      try {
        const result = await lifecycle.createSession({
          projectAlias: decision.projectAlias,
          ...(decision.name ? { name: decision.name } : {}),
          ...(decision.mode ? { mode: decision.mode } : {}),
          ...(decision.task ? { initialTask: decision.task } : {}),
          routeId: input.routeId,
        });
        const label = formatLifecycleSession(result.session);
        if (result.taskError) {
          const reason = `已创建会话 ${label}, 但初始任务投递失败: ${result.taskError}; 不会自动重建或重投。`;
          await this.finish(key, "failed", label, reason, input.text, "failed", reason);
          return reason;
        }
        const effectiveMode = decision.mode ?? result.session.mode;
        const lines = [
          `已创建会话 ${label}`,
          `项目：${result.session.projectAlias || decision.projectAlias}`,
          `模式：${effectiveMode === "ui" ? "可见 UI" : "后台"}`,
        ];
        if (result.taskReply !== undefined) {
          lines.push(`[${label}]\n${result.taskReply}`);
        }
        if (result.smartMode) {
          lines.push("已设为智能路由的默认工作目标, 微信入口仍保持在智能路由会话。");
        }
        const reply = lines.join("\n\n");
        await this.finish(key, "delivered", label, undefined, input.text, "delivered", reply);
        return reply;
      } catch (error) {
        const reason = describeLifecycleFailure(error);
        await this.finish(key, "failed", undefined, reason, input.text, "failed");
        return reason;
      }
    }
    if (plan.kind === "resume") {
      const decision = plan.decision;
      const conflict = this.lifecycleIndexConflict(input.text, snapshot, routerSessionId, decision.sessionId);
      if (conflict) {
        await this.finish(key, "failed", undefined, conflict, input.text, "failed");
        return conflict;
      }
      try {
        const result = await lifecycle.resumeSession({
          sessionId: decision.sessionId,
          ...(decision.task ? { initialTask: decision.task } : {}),
          routeId: input.routeId,
        });
        const label = formatLifecycleSession(result.session);
        if (result.taskError) {
          const reason = `已恢复会话 ${label}, 但任务投递失败: ${result.taskError}; 不会重复创建或重投。`;
          await this.finish(key, "failed", label, reason, input.text, "failed", reason);
          return reason;
        }
        const lines = [
          `已恢复会话 ${label}`,
          `项目：${result.session.projectAlias}`,
          `模式：${result.session.mode === "ui" ? "可见 UI" : "后台"}`,
        ];
        if (result.taskReply !== undefined) {
          lines.push(`[${label}]\n${result.taskReply}`);
        }
        if (result.smartMode) {
          lines.push("已设为智能路由的默认工作目标, 微信入口仍保持在智能路由会话。");
        }
        const reply = lines.join("\n\n");
        await this.finish(key, "delivered", label, undefined, input.text, "delivered", reply);
        return reply;
      } catch (error) {
        const reason = describeLifecycleFailure(error);
        await this.finish(key, "failed", undefined, reason, input.text, "failed");
        return reason;
      }
    }
    if (plan.kind === "stop") {
      const decision = plan.decision;
      const conflict = this.lifecycleIndexConflict(input.text, snapshot, routerSessionId, decision.sessionId);
      if (conflict) {
        await this.finish(key, "failed", undefined, conflict, input.text, "failed");
        return conflict;
      }
      const targetLabel = snapshot.sessions[decision.sessionId]
        ? formatLifecycleSession(snapshot.sessions[decision.sessionId])
        : undefined;
      try {
        const allowForce = decision.force === true && hasExplicitForceIntent(input.text, snapshot.sessions[decision.sessionId]);
        const result = await lifecycle.stopSession({
          sessionId: decision.sessionId,
          routeId: input.routeId,
          force: allowForce,
          userMessage: input.text,
        });
        const label = formatLifecycleSession(result.session);
        await this.finish(key, "delivered", label, undefined, input.text, "delivered", result.reply);
        return result.reply;
      } catch (error) {
        const reason = describeLifecycleFailure(error);
        await this.finish(key, "failed", targetLabel, reason, input.text, "failed", reason);
        return reason;
      }
    }
    if (plan.kind !== "abort") {
      const reason = "未识别的会话生命周期决策, 未执行任何操作。";
      await this.finish(key, "failed", undefined, reason, input.text, "failed");
      return reason;
    }
    const decision = plan.decision;
    const explicit = resolveExplicitLifecycleIndex(input.text, snapshot, routerSessionId);
    if (explicit.conflict) {
      await this.finish(key, "failed", undefined, explicit.conflict, input.text, "failed");
      return explicit.conflict;
    }
    if (decision.sessionId && explicit.session && explicit.session.sessionId !== decision.sessionId) {
      const conflict = `显式索引与路由决策冲突: 决策目标 ${formatLifecycleSession(snapshot.sessions[decision.sessionId] ?? { sessionId: decision.sessionId, sessionFile: "", cwd: "", projectAlias: "", mode: "background", state: "pending", lastActivityAt: "" })} 与 ${formatLifecycleSession(explicit.session)} 不一致, 未执行中断。`;
      await this.finish(key, "failed", undefined, conflict, input.text, "failed");
      return conflict;
    }
    const targetSessionId = decision.sessionId ?? explicit.session?.sessionId;
    try {
      const result = await lifecycle.abortSession({
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        routeId: input.routeId,
      });
      const label = formatLifecycleSession(result.session);
      await this.finish(key, "delivered", label, undefined, input.text, "delivered", result.reply);
      return result.reply;
    } catch (error) {
      const reason = describeLifecycleFailure(error);
      await this.finish(key, "failed", undefined, reason, input.text, "failed", reason);
      return reason;
    }
  }

  /**
   * 检查用户原文显式 # 索引是否与模型决策目标冲突。
   *
   * @param text 用户原文。
   * @param snapshot registry 快照。
   * @param routerSessionId 路由入口 ID。
   * @param targetSessionId 模型决策目标 ID。
   * @returns 冲突说明; 无冲突时返回 undefined。
   */
  private lifecycleIndexConflict(
    text: string,
    snapshot: RegistrySnapshot,
    routerSessionId: string | undefined,
    targetSessionId: string,
  ): string | undefined {
    const explicit = resolveExplicitLifecycleIndex(text, snapshot, routerSessionId);
    if (explicit.conflict) {
      return `${explicit.conflict} 未执行会话操作。`;
    }
    if (explicit.session && explicit.session.sessionId !== targetSessionId) {
      const target = snapshot.sessions[targetSessionId];
      const targetLabel = target ? formatLifecycleSession(target) : targetSessionId;
      return `显式索引与路由决策冲突: 决策目标 ${targetLabel} 与 ${formatLifecycleSession(explicit.session)} 不一致, 未执行会话操作。`;
    }
    return undefined;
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
  private async buildContext(routeId: string, messageId: string, receivedAt: string): Promise<RouterEnvelopeContext> {
    const { configStore, store } = this.options;
    const { config } = await configStore.load();
    const options = config.routing.context;
    const recentTurns = options?.recentTurns ?? 5;
    const snapshot = await store.read();
    const state = snapshot.context;
    const current = await this.options.smartRouter.getDefaultTarget();
    const pending = await this.options.reviews?.listPending() ?? [];
    const visible = (state.receipts ?? []).filter(e => e.routeId === routeId && Date.parse(e.at) <= Date.parse(receivedAt))
      .reverse().flatMap(e => pending.filter(r => r.reviewId === e.review?.reviewId && r.version === e.review.version &&
        r.status === "pending" && !r.decision && Date.parse(r.updatedAt) <= Date.parse(receivedAt)));
    const sessions = visible.length ? (await this.options.registry.readSnapshot()).sessions : {};
    const reviews = visible.map((row, index) => ({
      reviewId: row.reviewId, version: row.version, title: previewContent(row.title, 64),
      index: row.number, confirmSubmit: !!row.confirmSubmit,
      subject: previewContent(row.subject ?? "", 48),
      source: sessions[row.sourceSessionId] ? formatSession(sessions[row.sourceSessionId]) : undefined,
      ...(index === 0 ? { content: previewContent(row.content), summary: previewContent(row.summary ?? "", 120) } : {}),
    }));
    const events = (state.events ?? []).filter(e => e.routeId === routeId && e.messageId !== messageId &&
      Date.parse(e.at) <= Date.parse(receivedAt)).slice(-Math.min(10, recentTurns * 2)).reverse();
    const latest = events.find(e => e.kind !== "user");
    // 续接可能先发下阶段通知, 再返回上阶段回执. 只沿同一审核链追踪, 不靠回复正文猜测.
    const ref = latest?.review ?? latest?.reviewContext;
    let focusedReview = ref && visible.find(r => r.reviewId === ref.reviewId && r.version === ref.version)?.reviewId;
    if (!focusedReview && latest?.reviewContext && ref) {
      const previous = events.find(e => e.kind !== "user" && e !== latest)?.review;
      const next = visible.find(r => r.reviewId === previous?.reviewId && r.version === previous.version);
      if (next && ((next.parent?.reviewId === ref.reviewId && next.parent.version === ref.version) ||
          (next.reviewId === ref.reviewId && next.version === ref.version + 1))) focusedReview = next.reviewId;
    }
    const timeline = events.map(e => {
        const linked = reviews.find(r => r.reviewId === e.review?.reviewId && r.version === e.review?.version);
        const role = { user: "微信用户", reply: "微信回复", notice: "主动通知", review: "审核通知" }[e.kind];
        return JSON.stringify({ at: e.at, [role]: e.review ? (linked ? linked.title + " v" + linked.version + " 待回复" : "旧版或已处理") : e.text,
          source: linked?.source ?? e.source });
      });
    return {
      timeline, reviews, focusedReview,
      unshownReviews: pending.length > reviews.length,
      summaries: state.summaries.filter(entry => entry.routeId === routeId).slice(-recentTurns),
      defaultTarget: current && formatSession(current),
      clarification: state.clarification?.routeId === routeId && !isClarificationExpired(state.clarification)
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
   * 用串行锁确保同一目标会话上一次投递完成后才发下一条, 不循环 prompt。
   *
   * @param session 目标会话。
   * @param text 队列原文。
   * @param label 目标标签。
   * @returns 最终回复。
   */
  private async deliverOnce(session: SessionIndexRecord, text: string, label: string,
    attachments?: RouterCoordinateInput["attachments"], discussion?: ReviewRecord): Promise<string> {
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
      if (discussion) {
        const current = await this.options.reviews?.get(discussion.reviewId);
        if (!current || current.status !== "pending" || current.decision || current.version !== discussion.version ||
            current.sourceSessionId !== session.sessionId) throw new Error("待审版本已变化.");
      }
      const instanceId = owner.instanceId;
      const dispatch = (prompt: string, media?: import("../gateway/inbound-images.ts").PromptMedia) =>
        this.options.smartRouter.promptWithFallback(session.sessionId, prompt, instanceId, false, false, media);
      if (attachments?.length && !this.options.attachmentService) throw new RouterPromptError("附件服务不可用, 未派发.");
      const reply = attachments?.length
        ? await this.options.attachmentService!.run(text, attachments, dispatch)
        : await dispatch(text);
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
    message: string,
    attachments?: RouterCoordinateInput["attachments"],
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
        ...(attachments?.length ? { attachments } : {}),
        question,
        candidates,
        candidateSessionIds,
        originalMessage,
        message,
        createdAt: now,
      };
      snapshot.context.clarification = { routeId: record.routeId, question, candidates, createdAt: now };
      snapshot.context.summaries = [
        ...snapshot.context.summaries,
        { turnId: record.turnId ?? key, routeId: record.routeId, status: "clarifying", createdAt: now,
          exchange: summarizeExchange(originalMessage, question) },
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
    if (latest.clarification.attachments?.length && !/^(?:选|选择|第)?\s*#?\d{1,5}\s*(?:个|项|号)?[。!！]?$/u.test(text.trim())) return undefined;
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
   * 用户选择候选后, 只投递已确认的 AI 正文并清除澄清。
   *
   * @param record 澄清记录。
   * @param sessionId 用户选择的会话 ID。
   * @param replyKey 澄清回复自身的投递键。
   * @returns 最终回复。
   */
  private async deliverClarified(record: RouterAttemptRecord, sessionId: string, replyKey: string): Promise<string> {
    const snapshot = await this.options.registry.readSnapshot();
    const session = snapshot.sessions[sessionId];
    const message = record.clarification?.message;
    const label = session ? formatSession(session) : "所选会话";
    const settle = async (status: "attempted" | "failed" | "delivered", reason?: string, reply?: string) => {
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
        if (current.context.clarification?.routeId === record.routeId) delete current.context.clarification;
        if (status !== "attempted") {
          current.context.summaries.push({
            turnId: record.turnId ?? record.key, routeId: record.routeId, status, target: label, createdAt: now,
            exchange: summarizeExchange(record.clarification?.originalMessage ?? "", record.clarification?.attachments?.length ? undefined : reply, label),
          });
        }
      });
    };
    if (!session || sessionId === snapshot.router.routerSessionId || typeof message !== "string" || !message.trim()) {
      const reason = "所选会话不可用或缺少待发正文, 请重新说明目标和内容, 未派发。";
      await settle("failed", reason);
      return reason;
    }
    await settle("attempted");
    let result: string;
    try {
      result = await this.deliverOnce(session, message, label, record.clarification?.attachments);
    } catch (error) {
      const reason = describeFailure(error);
      await settle("failed", reason);
      if (error instanceof WorkerTurnAbortedError) return `${label} ${error.message}`;
      return `${label} 投递失败: ${reason}`;
    }
    await settle("delivered", undefined, result);
    return result;
  }

  /**
   * 原子更新投递记录与短摘要。
   *
   * @param key 投递键。
   * @param status 终态。
   * @param targetLabel 目标标签。
   * @param failureReason 脱敏失败原因。
   * @param originalMessage 用于提取微信问题片段的队列原文。
   * @param summaryStatus 摘要状态。
   * @param reply 微信侧最终回复, 仅提取有限片段.
   * @returns 无返回值。
   */
  private async finish(
    key: string,
    status: "delivered" | "failed",
    targetLabel: string | undefined,
    failureReason: string | undefined,
    originalMessage: string,
    summaryStatus: RouterSummaryStatus,
    reply?: string,
    reviewContext?: RouterAttemptRecord["reviewContext"],
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.options.store.update((snapshot) => {
      const record = snapshot.attempts[key];
      if (!record) {
        return;
      }
      record.status = status;
      if (reviewContext) record.reviewContext = reviewContext;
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
          routeId: record.routeId,
          exchange: summarizeExchange(originalMessage, record.attachmentTurn ? undefined : reply, targetLabel),
          ...(targetLabel ? { target: targetLabel } : {}),
          createdAt: now,
        },
      ];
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
  if (error instanceof WorkerTurnAbortedError || error instanceof RouterPromptError) {
    return error.message;
  }
  return "目标会话处理失败, 执行结果未确认, 不会自动重投。";
}

/**
 * 生成生命周期决策失败的脱敏说明。
 *
 * @param error 异常。
 * @returns 中文说明。
 */
function describeLifecycleFailure(error: unknown): string {
  if (
    error instanceof SessionLifecycleError ||
    error instanceof ProjectServiceError ||
    error instanceof BackgroundWorkerManagerError ||
    error instanceof UiWorkerManagerError
  ) {
    return error.message;
  }
  return "会话操作失败, 结果未确认, 不会自动重试或重建。";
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
  const ordinal = text.match(/^(?:第|选择|选)?\s*(\d{1,5})\s*(?:个|项|号)?$/);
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
