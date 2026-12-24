/**
 * Gateway 与 Pi worker 之间交换的最小模型标识。
 *
 * provider 与 id 直接从 Pi 的 Model 对象读取, 不拆分斜杠, 保证 `provider/name` 形式的 ID 无损往返。
 */
export interface WorkerModel {
  provider: string;
  id: string;
  name?: string;
}

/** 可安全展示给微信用户的脱敏模型错误类别。 */
export const WORKER_MODEL_ERROR_CODES = [
  "model_not_found",
  "model_unauthorized",
  "model_rate_limited",
  "model_timeout",
  "model_error",
  "model_verification_failed",
] as const;

/** 脱敏模型错误类别。 */
export type WorkerModelErrorCode = (typeof WORKER_MODEL_ERROR_CODES)[number];

const ERROR_MESSAGES: Record<WorkerModelErrorCode, string> = {
  model_not_found: "模型不存在或已下线, 请检查 provider 与模型 ID。",
  model_unauthorized: "模型认证失败, 请检查 provider 的密钥或权限配置。",
  model_rate_limited: "模型请求被限流或配额耗尽, 请稍后重试。",
  model_timeout: "模型请求超时, 本轮没有可验证的结果。",
  model_error: "模型调用失败, 本轮没有可展示的答复。",
  model_verification_failed: "模型切换后回读与请求不一致, 未确认切换成功。",
};

/**
 * 表示模型调用失败, 消息固定为预定义中文文案, 不携带 provider 返回原文或凭据。
 */
export class WorkerModelError extends Error {
  /**
   * 创建脱敏模型错误。
   *
   * @param code 稳定的错误类别。
   */
  constructor(readonly code: WorkerModelErrorCode,
    readonly retryKind?: import("./model-failover.ts").FailureKind) {
    super(ERROR_MESSAGES[code]);
    this.name = "WorkerModelError";
  }
}

/**
 * 判断未知值是否为已知模型错误类别。
 *
 * @param value 待检查值。
 * @returns 已知类别时返回 true。
 */
export function isWorkerModelErrorCode(value: unknown): value is WorkerModelErrorCode {
  return typeof value === "string" && (WORKER_MODEL_ERROR_CODES as readonly string[]).includes(value);
}

const ERROR_PATTERNS: ReadonlyArray<readonly [WorkerModelErrorCode, RegExp]> = [
  ["model_timeout", /timeout|timed[ -]?out|etimedout|deadline exceeded|请求超时|超时/i],
  ["model_unauthorized", /\b401\b|\b403\b|unauthoriz|forbidden|invalid api key|authentication failed|access denied|权限不足|认证失败/i],
  ["model_rate_limited", /\b429\b|rate[ -]?limit|too many requests|quota|throttl|限流|配额/i],
  ["model_not_found", /\b404\b|not found|does not exist|unknown model|invalid model|模型不存在|找不到模型/i],
  ["model_error", /\berror\b|failed|exception|失败|异常/i],
];

/**
 * 从 provider 或 RPC 原文中识别错误类别, 不返回原文。
 *
 * @param text 可能包含敏感信息的原始错误文本。
 * @returns 识别出的类别; 未匹配时返回 undefined。
 */
export function classifyModelError(text: unknown): WorkerModelErrorCode | undefined {
  if (typeof text !== "string" || !text.trim()) {
    return undefined;
  }
  for (const [code, pattern] of ERROR_PATTERNS) {
    if (pattern.test(text)) {
      return code;
    }
  }
  return undefined;
}

/**
 * 以原文分类并生成脱敏错误; 未匹配时使用默认类别。
 *
 * @param text 可能包含敏感信息的原始错误文本。
 * @param fallback 未匹配时使用的类别。
 * @returns 不含原文的脱敏模型错误。
 */
export function modelErrorFromText(
  text: unknown,
  fallback: WorkerModelErrorCode = "model_error",
): WorkerModelError {
  return new WorkerModelError(classifyModelError(text) ?? fallback);
}

/**
 * 将 Pi Model 或 IPC payload 转成最小模型标识, 保留含斜杠的 ID。
 *
 * @param value 待解析对象。
 * @returns 合法模型标识; 字段缺失时返回 undefined。
 */
export function toWorkerModel(value: unknown): WorkerModel | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const { provider, id, name } = record;
  if (typeof provider !== "string" || !provider || typeof id !== "string" || !id) {
    return undefined;
  }
  return typeof name === "string" && name ? { provider, id, name } : { provider, id };
}

/**
 * 比较模型目标是否一致, 使用完整字符串比较以保留斜杠。
 *
 * @param left 左侧模型。
 * @param right 右侧模型。
 * @returns provider 与 id 均相同时返回 true。
 */
export function modelsEqual(left: WorkerModel | undefined, right: WorkerModel): boolean {
  return left !== undefined && left.provider === right.provider && left.id === right.id;
}
