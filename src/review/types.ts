/**
 * 通用人工审核对象的生命周期。
 */
export type ReviewStatus =
  | "notifying"
  | "queued"
  | "continued"
  | "sending_image"
  | "pending"
  | "revision_requested"
  | "approved"
  | "executing"
  | "completed"
  | "cancelled"
  | "rejected"
  | "failed"
  | "expired";

/**
 * 审核通过或要求修改后交给来源会话的动作。
 */
export interface ReviewContinuation {
  /** 审核通过后发送给来源会话的提示词。 */
  onApprovePrompt?: string;
  /** 用户要求修改后发送给来源会话的提示词模板。 */
  onChangesRequestedPrompt?: string;
}

/**
 * 一条通用人工审核记录。
 */
export interface ReviewRecord {
  reviewId: string;
  title: string;
  category: string;
  subject?: string;
  summary?: string;
  content: string;
  /** 固定绑定本版本, 不因其他审核增删而变化. */
  number?: number;
  version: number;
  status: ReviewStatus;
  sourceSessionId: string;
  sourceSessionFile?: string;
  confirmSubmit?: boolean;
  parent?: { reviewId: string; version: number };
  image?: { messageId: string; sha256: string };
  continuation: ReviewContinuation;
  decision?: "approve" | "request_changes" | "cancel" | "reject";
  feedback?: string;
  failureMessage?: string;
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
}

/**
 * 审核存储文件结构。
 */
export interface ReviewSnapshot {
  schemaVersion: 1;
  records: Record<string, ReviewRecord>;
}
