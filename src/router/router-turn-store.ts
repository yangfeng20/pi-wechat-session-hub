import type { WechatEvent } from "./wechat-history.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { GatewayLease } from "../registry/gateway-lease.ts";

/** 路由投递记录文件名。 */
export const ROUTER_TURN_FILE = "router-turns.json";
/** 最多保留的投递记录数, 超出后按时间淘汰已完成的旧记录。 */
export const MAX_ROUTER_ATTEMPTS = 200;
/** 最多保留的短摘要数。 */
export const MAX_ROUTER_SUMMARIES = 20;
/** 澄清记录有效期, 超时后正文与候选不再保留。 */
export const ROUTER_CLARIFICATION_TTL_MS = 10 * 60 * 1000;

/** 单次投递记录的生命周期状态。 */
export type RouterAttemptStatus = "attempted" | "clarifying" | "delivered" | "failed" | "uncertain";
/** 注入上下文用的短摘要状态。 */
export type RouterSummaryStatus = "delivered" | "clarifying" | "failed" | "uncertain" | "meta";

/** 同一微信会话的近期问答片段, 不保存完整历史或工具结果. */
export interface RouterSummary {
  turnId: string;
  routeId?: string;
  exchange?: { user: string; assistant?: string };
  status: RouterSummaryStatus;
  target?: string;
  createdAt: string;
}

/** 结构化澄清, 仅未完成项保留原文与候选。 */
export interface RouterClarification {
  attachments?: import("../gateway/channel-types.ts").IlinkAttachment[];
  question: string;
  candidates: string[];
  candidateSessionIds: string[];
  originalMessage: string;
  message?: string;
  createdAt: string;
}

/** 一次投递的原子记录。key 为 routeId 与 messageId 的哈希, 不保存已完成正文或回复。 */
export interface RouterAttemptRecord {
  key: string;
  routeId: string;
  messageId: string;
  turnId?: string;
  status: RouterAttemptStatus;
  attachmentTurn?: boolean;
  reviewContext?: import("./wechat-history.ts").ReviewRef;
  targetSessionId?: string;
  targetLabel?: string;
  failureReason?: string;
  clarification?: RouterClarification;
  createdAt: string;
  updatedAt: string;
}

/** 供 context 注入的有界结构化状态。 */
export interface RouterContextState {
  events?: WechatEvent[];
  receipts?: WechatEvent[];
  summaries: RouterSummary[];
  defaultTarget?: string;
  clarification?: { routeId?: string; question: string; candidates: string[]; createdAt: string };
}

/** 路由器轮次持久化快照。 */
export interface RouterTurnStoreSnapshot {
  schemaVersion: 1;
  attempts: Record<string, RouterAttemptRecord>;
  context: RouterContextState;
}

/** 路由记录文件损坏错误。 */
export class RouterTurnStoreError extends Error {
  /**
   * 创建路由记录损坏错误。
   *
   * @param code 稳定错误类别。
   * @param message 面向用户的中文说明。
   */
  constructor(readonly code: "router_store_corrupt", message: string) {
    super(message);
    this.name = "RouterTurnStoreError";
  }
}

/**
 * 在 manager 目录内原子持久化路由投递记录, 只有当前 Gateway owner 可写。
 * 写入采用临时文件加 rename, 读不需要 lease, 便于微信 Pi 扩展只读注入上下文。
 */
export class RouterTurnStore {
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly filePath: string;

  /**
   * 创建路由投递记录存储。
   *
   * @param directory manager 数据目录。
   * @param lease 当前 Gateway lease; 只读场景可省略。
   */
  constructor(
    directory: string,
    private readonly lease?: GatewayLease,
  ) {
    this.filePath = join(resolve(directory), ROUTER_TURN_FILE);
  }

  /**
   * 由 routeId 与 messageId 生成稳定哈希键。
   *
   * @param routeId 微信 sender route。
   * @param messageId durable queue 消息 ID。
   * @returns 定长十六进制哈希。
   */
  static keyFor(routeId: string, messageId: string): string {
    return createHash("sha256").update(`${routeId}\u0000${messageId}`).digest("hex").slice(0, 32);
  }

  /**
   * 读取完整快照, 文件不存在时返回空快照。
   *
   * @returns 路由快照。
   */
  async read(): Promise<RouterTurnStoreSnapshot> {
    try {
      const contents = await readFile(this.filePath, "utf8");
      let parsed: Partial<RouterTurnStoreSnapshot>;
      try {
        parsed = JSON.parse(contents) as Partial<RouterTurnStoreSnapshot>;
      } catch {
        throw new RouterTurnStoreError("router_store_corrupt", "路由记录文件不是有效 JSON, 已拒绝覆盖。");
      }
      if (parsed.schemaVersion !== 1 || !isRecord(parsed.attempts) || !isRecord(parsed.context)) {
        throw new RouterTurnStoreError("router_store_corrupt", "路由记录文件结构不受支持, 已拒绝覆盖。");
      }
      const context = parsed.context as Partial<RouterContextState>;
      return {
        schemaVersion: 1,
        attempts: parsed.attempts as Record<string, RouterAttemptRecord>,
        context: {
          ...(Array.isArray(context.events) ? { events: context.events } : {}),
          ...(Array.isArray(context.receipts) ? { receipts: context.receipts } : {}),
          ...(Array.isArray(context.summaries) ? { summaries: context.summaries } : { summaries: [] }),
          ...(typeof context.defaultTarget === "string" ? { defaultTarget: context.defaultTarget } : {}),
          ...(isRecord(context.clarification)
            ? { clarification: context.clarification as RouterContextState["clarification"] }
            : {}),
        },
      };
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return { schemaVersion: 1, attempts: {}, context: { summaries: [] } };
      }
      throw error;
    }
  }

  /**
   * 读取单条投递记录。
   *
   * @param key 哈希键。
   * @returns 记录或 undefined。
   */
  async get(key: string): Promise<RouterAttemptRecord | undefined> {
    const snapshot = await this.read();
    return snapshot.attempts[key];
  }

  /**
   * 在串行写锁内原子更新快照。
   *
   * @param updater 基于旧快照生成新快照; 返回 undefined 表示不写入。
   * @returns 更新函数结果。
   */
  async update<T>(updater: (snapshot: RouterTurnStoreSnapshot) => T): Promise<T | undefined> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolveQueue) => {
      release = resolveQueue;
    });
    await previous;
    try {
      await this.lease?.assertOwned();
      const snapshot = await this.read();
      const result = updater(snapshot);
      prune(snapshot);
      await this.write(snapshot);
      return result;
    } finally {
      release();
    }
  }

  /**
   * 投递前原子登记 attempted; 已存在时绝不覆盖, 用于拒绝重放和重启重投。
   *
   * @param input 投递标识与轮次。
   * @returns 记录及是否新建。
   */
  async recordAttempt(input: {
    routeId: string;
    messageId: string;
    turnId: string;
    attachmentTurn?: boolean;
  }): Promise<{ record: RouterAttemptRecord; created: boolean }> {
    const key = RouterTurnStore.keyFor(input.routeId, input.messageId);
    const now = new Date().toISOString();
    let created = false;
    const record = await this.update((snapshot) => {
      const existing = snapshot.attempts[key];
      if (existing) {
        return existing;
      }
      created = true;
      const fresh: RouterAttemptRecord = {
        key,
        routeId: input.routeId,
        messageId: input.messageId,
        turnId: input.turnId,
        ...(input.attachmentTurn ? { attachmentTurn: true } : {}),
        status: "attempted",
        createdAt: now,
        updatedAt: now,
      };
      snapshot.attempts[key] = fresh;
      return fresh;
    });
    return { record: record!, created };
  }

  /**
   * 只读读取供 context 注入的结构化状态, 不需要 lease。
   *
   * @param directory manager 数据目录。
   * @returns 上下文状态。
   */
  static async readContext(directory: string): Promise<RouterContextState> {
    return new RouterTurnStore(directory).read().then((snapshot) => snapshot.context);
  }

  /**
   * 原子写入快照。
   *
   * @param snapshot 要写入的快照。
   * @returns 无返回值。
   */
  private async write(snapshot: RouterTurnStoreSnapshot): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close();
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

/**
 * 判断澄清是否已过期。
 *
 * @param clarification 澄清记录。
 * @param nowMs 当前时间戳。
 * @returns 过期时返回 true。
 */
export function isClarificationExpired(
  clarification: { createdAt: string },
  nowMs = Date.now(),
): boolean {
  const created = Date.parse(clarification.createdAt);
  return !Number.isFinite(created) || nowMs - created > ROUTER_CLARIFICATION_TTL_MS;
}

/**
 * 淘汰超限记录并清理已完成正文, 保持持久化有界。
 *
 * @param snapshot 快照, 原地修改。
 * @returns 无返回值。
 */
function prune(snapshot: RouterTurnStoreSnapshot): void {
  if (snapshot.context.clarification && isClarificationExpired(snapshot.context.clarification)) {
    delete snapshot.context.clarification;
  }
  for (const record of Object.values(snapshot.attempts)) {
    const completed = record.status === "delivered" || record.status === "failed" || record.status === "uncertain";
    if (completed && record.clarification) {
      delete record.clarification;
    }
    if (record.status === "clarifying" && record.clarification && isClarificationExpired(record.clarification)) {
      record.status = "uncertain";
      delete record.clarification;
      record.failureReason = "澄清已过期, 未执行投递。";
    }
  }
  const entries = Object.values(snapshot.attempts);
  if (entries.length > MAX_ROUTER_ATTEMPTS) {
    const removable = entries
      .filter((entry) => entry.status !== "attempted" && entry.status !== "clarifying")
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    let excess = entries.length - MAX_ROUTER_ATTEMPTS;
    for (const entry of removable) {
      if (excess <= 0) {
        break;
      }
      delete snapshot.attempts[entry.key];
      excess -= 1;
    }
  }
  if (snapshot.context.summaries.length > MAX_ROUTER_SUMMARIES) {
    snapshot.context.summaries = snapshot.context.summaries.slice(-MAX_ROUTER_SUMMARIES);
  }
  // 旧状态标签可保留, 仅最近五轮允许附带问答片段.
  for (const summary of snapshot.context.summaries.slice(0, -5)) delete summary.exchange;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
