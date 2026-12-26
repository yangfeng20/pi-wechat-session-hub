import type { NotificationService } from "../gateway/notification/notification-service.ts";
import type { GatewayWorkerService } from "../runtime/gateway-worker-manager.ts";
import { WorkerModelError } from "../runtime/worker-model.ts";
import { RouterPromptError } from "../router/smart-router-service.ts";
import { ReviewStore, ReviewStoreError } from "./store.ts";
import type { ReviewRecord } from "./types.ts";

/**
 * 通用审核服务, 负责审核记录、微信交互通知和来源会话续接。
 */
export class ReviewService {
  /**
   * 创建审核服务。
   *
   * @param store 审核记录存储。
   * @param notifications 微信通知服务。
   * @param workerManager Pi worker facade。
   */
  constructor(
    private readonly store: ReviewStore,
    private readonly notifications: NotificationService,
    private readonly workerManager: GatewayWorkerService,
    private readonly continueSession?: (sessionId: string, message: string) => Promise<string>,
  ) {}

  /**
   * 创建待审核版本并向微信发送审核消息。
   *
   * @param input 来源会话和内容。
   * @returns 已创建审核记录。
   */
  async request(input: {
    title: string;
    category: string;
    subject?: string;
    summary?: string;
    content: string;
    sourceSessionId: string;
    continuation: ReviewRecord["continuation"];
    confirmSubmit?: boolean;
    parent?: ReviewRecord["parent"];
    imagePath?: string;
  }): Promise<ReviewRecord> {
    const { imagePath, ...data } = input;
    const record = await this.store.create(data, !!imagePath);
    return this.publish(record, imagePath);
  }

  /**
   * 更新当前审核记录为新版本并再次通知用户。
   *
   * @param reviewId 审核 ID。
   * @param content 新正文。
   * @param summary 新摘要。
   * @returns 新版本记录。
   */
  async update(reviewId: string, content: string, summary?: string, imagePath?: string, session?: string): Promise<ReviewRecord> {
    const record = await this.store.updateRecord(reviewId, (current) => {
      if (current.sourceSessionId !== session || (current.image && !imagePath) ||
          !(current.status === "pending" || current.status === "queued" ||
            (current.decision === "request_changes" && ["revision_requested", "executing"].includes(current.status))) ||
          (current.decision && current.decision !== "request_changes")) {
        throw new ReviewStoreError("review_stale", "审核不可更新, 或需来源会话提供新版图片.");
      }
      return {
        ...current,
        content,
        ...(summary === undefined ? {} : { summary }),
        version: current.version + 1,
        status: imagePath ? "sending_image" : "notifying",
        image: undefined,
        decision: undefined,
        feedback: undefined,
        failureMessage: undefined,
        decidedAt: undefined,
      };
    });
    return this.publish(record, imagePath);
  }

  /** 未送达的版本不接受决定. 只有文字通知允许等待积压补发. */
  private async publish(record: ReviewRecord, imagePath?: string): Promise<ReviewRecord> {
    try {
      const image = imagePath ? await this.notifications.sendImage(imagePath) : undefined;
      const delivery = await this.sendReviewNotification({ ...record, image });
      if (delivery.kind !== "sent" && (image || delivery.kind !== "queued")) {
        throw new Error("审核通知发送未确认, 禁止审批.");
      }
      return await this.store.updateRecord(record.reviewId, current => {
        if (current.version !== record.version || current.status !== record.status) {
          throw new ReviewStoreError("review_stale", "审核版本已变化.");
        }
        return { ...current, status: delivery.kind === "sent" ? "pending" : "queued", ...(image ? { image } : {}) };
      });
    } catch (error) {
      await this.store.updateRecord(record.reviewId, current => {
        if (current.version !== record.version || current.status !== record.status) throw error;
        return { ...current, status: "failed", failureMessage: "审核通知未确认, 禁止审批." };
      });
      throw error;
    }
  }

  /**
   * 查询指定审核记录。
   *
   * @param reviewId 审核 ID。
   * @returns 审核记录。
   */
  async get(reviewId: string): Promise<ReviewRecord> {
    const snapshot = await this.store.read();
    const record = snapshot.records[reviewId];
    if (!record) {
      throw new ReviewStoreError("review_not_found", `未找到审核记录: ${reviewId}。`);
    }
    return record;
  }

  /**
   * 列出仍可人工处理的审核记录。
   *
   * @returns 待处理审核记录。
   */
  async listPending(): Promise<ReviewRecord[]> {
    const snapshot = await this.store.read();
    return Object.values(snapshot.records)
      .filter(record => record.status === "pending" && !record.decision && !record.decidedAt)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  /**
   * 仅保护已认领的审核续接. 纯待审记录已持久化, 收到决定时再恢复来源会话.
   *
   * @param sessionId 来源 Pi session ID.
   * @returns 存在待处理或执行中的续接时返回 true; 读取失败时保守返回 true.
   */
  async hasPendingOrActiveContinuation(sessionId: string): Promise<boolean> {
    try {
      const snapshot = await this.store.read();
      return Object.values(snapshot.records).some((record) =>
        record.sourceSessionId === sessionId &&
        (record.status === "executing" || (record.status === "approved" && !!record.continuation.onApprovePrompt)),
      );
    } catch {
      return true;
    }
  }

  /**
   * 按用户决定更新审核状态, 并在需要时续接来源会话。
   *
   * 状态比对与落盘在同一 store 写锁内完成, 只有一个决定可成功; 状态落盘后
   * 才派发来源续接, 且最多派发一次。续接失败只记录脱敏原因, 不自动重投或恢复副作用。
   *
   * @param reviewId 审核 ID。
   * @param decision 用户决定。
   * @param feedback 修改意见。
   * @param expectedVersion 用户看到并据此决定的版本; 过期决定被拒绝。
   * @returns 更新后的审核记录。
   */
  async decide(
    reviewId: string,
    decision: "approve" | "request_changes" | "cancel" | "reject",
    feedback: string | undefined,
    expectedVersion: number,
  ): Promise<ReviewRecord> {
    return (await this.decideOnce(reviewId, decision, feedback, expectedVersion)).record;
  }

  /**
   * 原子认领一次审核决定, 返回是否由本次调用实际生效。
   *
   * @param reviewId 审核 ID。
   * @param decision 用户决定。
   * @param feedback 修改意见。
   * @param expectedVersion 用户看到并据此决定的版本; 过期决定被拒绝。
   * @returns 最终记录与本次是否认领成功。
   */
  async decideOnce(
    reviewId: string,
    decision: "approve" | "request_changes" | "cancel" | "reject",
    feedback: string | undefined,
    expectedVersion: number,
    explicitSubmit = false,
    originalText?: string,
  ): Promise<{ record: ReviewRecord; claimed: boolean }> {
    let claimed: ReviewRecord;
    try {
      claimed = await this.store.updateRecord(reviewId, (record) => {
        if (
          record.status !== "pending" ||
          (decision === "approve" && !!record.confirmSubmit !== explicitSubmit) ||
          record.decision ||
          record.decidedAt
        ) {
          throw new ReviewStoreError(
            "review_stale",
            `审核 ${reviewId} 已存在决定或状态为 ${record.status}, 不会重复执行。`,
          );
        }
        if (record.version !== expectedVersion) {
          throw new ReviewStoreError(
            "review_stale",
            `审核 ${reviewId} 版本已变化(当前 v${record.version}), 请按最新版本重新决定。`,
          );
        }
        const status = decision === "approve"
          ? "approved"
          : decision === "request_changes"
            ? "revision_requested"
            : decision === "cancel"
              ? "cancelled"
              : "rejected";
        return {
          ...record,
          status,
          decision,
          ...(feedback ? { feedback } : {}),
          decidedAt: new Date().toISOString(),
        };
      });
    } catch (error) {
      if (error instanceof ReviewStoreError && error.code === "review_stale") {
        return { record: await this.get(reviewId), claimed: false };
      }
      throw error;
    }

    const prompt = decision === "approve"
      ? claimed.continuation.onApprovePrompt
      : decision === "request_changes"
        ? claimed.continuation.onChangesRequestedPrompt
        : undefined;
    if (prompt) await this.dispatchContinuation(claimed, prompt, originalText);
    return { record: await this.get(reviewId), claimed: true };
  }

  /** 只记录来源续接结果, 不从模型的文字回复推断外部动作成功. */
  private async dispatchContinuation(record: ReviewRecord, prompt: string, originalText?: string): Promise<void> {
    await this.store.updateRecord(record.reviewId, current => {
      if (current.version !== record.version || current.status !== record.status || current.decision !== record.decision) {
        throw new ReviewStoreError("review_stale", "续接版本已变化.");
      }
      return { ...current, status: "executing" };
    });
    let failureMessage: string | undefined;
    try {
      await this.workerManager.resume(record.sourceSessionId);
      const message = [
        prompt,
        `审核记录 ID: ${record.reviewId}`,
        `当前版本: ${record.version}`,
        `当前内容:\n${record.content}`,
        ...(originalText ? [`微信用户原话:\n${originalText}`] : record.feedback ? [`用户意见:\n${record.feedback}`] : []),
      ].join("\n\n");
      if (this.continueSession) {
        await this.continueSession(record.sourceSessionId, message);
      } else {
        await this.workerManager.prompt(record.sourceSessionId, message);
      }
    } catch (error) {
      failureMessage = describeReviewFailure(error);
    }
    await this.store.updateRecord(record.reviewId, current => {
      // 改稿可能在本轮发布了新版本, 迟到的成功或失败均不能覆盖它.
      if (current.version !== record.version || current.status !== "executing") return current;
      if (failureMessage) return { ...current, status: "failed", failureMessage };
      return { ...current, status: record.decision === "approve" ? "continued" : "revision_requested" };
    });
  }

  /**
   * 发送可回复审核通知。
   *
   * @param record 审核记录。
   * @returns 通知发送完成。
   */
  private async sendReviewNotification(record: ReviewRecord) {
    const lines = [
      `**${record.title}**${record.subject ? ` · ${record.subject}` : ""}`,
      ...(record.image ? ["请一并核对上一条图片."] : []),
      record.summary ?? "请审核以下内容。",
      record.content,
      "",
      record.confirmSubmit ? "回复: `确认提交`、`修改: <意见>`、`取消`." : "回复：`通过`、`修改: <意见>`、`取消`。",
      `审核编号: ${record.number} · v${record.version}`,
    ];
    return this.notifications.notifyInteractive({
      title: `${record.title}待审核`,
      text: lines.join("\n\n"),
      source: `review:${record.category}`,
      review: { reviewId: record.reviewId, version: record.version },
    }, !!record.image);
  }
}

/**
 * 将审核记录格式化为微信可读的短列表。
 *
 * @param records 审核记录。
 * @returns markdown 列表。
 */
export function formatPendingReviews(records: ReviewRecord[]): string {
  if (records.length === 0) {
    return "当前没有待审核内容。";
  }
  return [
    `当前有 ${records.length} 条待审核内容：`,
    ...records.map(record =>
      `[${record.number ?? "按标题"}] ${record.title}${record.subject ? ` · ${record.subject}` : ""} · v${record.version}`,
    ),
  ].join("\n");
}

/**
 * 按用户自然语言选择审核记录。
 *
 * @param records 待审核记录。
 * @param text 用户消息。
 * @returns 唯一匹配记录, 无法确定时返回 undefined。
 */
export function matchReview(records: ReviewRecord[], text: string): ReviewRecord | undefined {
  const selector = reviewSelector(text);
  if (selector === undefined) return undefined;
  if (!selector) return records.length === 1 ? records[0] : undefined;
  if (/^[1-9]\d*$/.test(selector)) return records.find(record => record.number === Number(selector));
  const matches = records.filter((record) => record.title.trim().toLowerCase() === selector.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

/** 只把独立动作、完整标题或版本编号当作审核指令. 修改意见须以冒号分隔. */
export function reviewSelector(text: string): string | undefined {
  const input = text.trim();
  const submit = input.match(/^确认提交(?:\s+([^\n]+))?$/u);
  if (submit) return submit[1]?.trim() ?? "";
  const change = input.match(/^(?:修改|调整|补充)\s*([^:：\n]*)[:：]\s*\S/u);
  if (change) return change[1].trim();
  return input.match(/^(?:通过|批准|取消|放弃|拒绝)([^\n]*)$/u)?.[1].trim();
}

/**
 * 将来源会话异常转为可安全展示的脱敏说明, 不携带 provider 原文或凭据。
 *
 * @param error 原始异常。
 * @returns 中文失败说明。
 */
function describeReviewFailure(error: unknown): string {
  if (error instanceof WorkerModelError || error instanceof RouterPromptError) {
    return error.message;
  }
  return "来源会话执行失败, 结果未确认, 不会自动重投或恢复副作用。";
}

/**
 * 从审核回复中提取决定和修改意见。
 *
 * @param text 用户消息。
 * @returns 解析结果, 非审核消息返回 undefined。
 */
export function parseReviewDecision(text: string): {
  decision: "approve" | "request_changes" | "cancel" | "reject";
  feedback?: string;
} | undefined {
  const normalized = text.trim();
  if (/^(通过|批准|确认提交)(?:\s|$)/i.test(normalized)) return { decision: "approve" };
  if (/^(取消|放弃)(?:\s|$)/i.test(normalized)) return { decision: "cancel" };
  if (/^(拒绝)(?:\s|$)/i.test(normalized)) return { decision: "reject" };
  const match = normalized.match(/^(?:修改|调整|补充)[^:：\n]*[:：]\s*([\s\S]+)$/u);
  if (match?.[1]?.trim()) return { decision: "request_changes", feedback: match[1].trim() };
  return undefined;
}
