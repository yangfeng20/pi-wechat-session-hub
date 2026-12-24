import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { GatewayLease } from "../registry/gateway-lease.ts";
import type { WorkerModel } from "../runtime/worker-model.ts";

/** 多候选项的待选状态, 只保存关键词和候选模型, 不含消息正文。 */
export interface PendingModelSelection {
  query: string;
  candidates: WorkerModel[];
  targetSessionId: string;
  createdAt: string;
}

/** 单个会话的模型状态; current 与 previous 均为最小模型标识。 */
export interface SessionModelRecord {
  sessionId: string;
  current?: WorkerModel;
  previous?: WorkerModel;
  currentVerified: boolean;
  verifiedFallback?: WorkerModel;
  defaultModel?: WorkerModel;
  /** 手动指定的入口模型优先于配置, 自动切换不覆盖该选择. */
  routerOverride?: WorkerModel;
  pending?: PendingModelSelection;
  updatedAt: string;
}

/** 原子持久化的模型状态快照。 */
export interface SessionModelSnapshot {
  schemaVersion: 1;
  sessions: Record<string, SessionModelRecord>;
}

/** 待选状态的过期时间, 超时后不再允许用序号切换。 */
export const MODEL_PENDING_TTL_MS = 5 * 60 * 1000;

/** 模型存储错误。 */
export class SessionModelStoreError extends Error {
  /**
   * 创建模型存储错误。
   *
   * @param code 稳定错误类别。
   * @param message 面向用户的中文说明。
   */
  constructor(readonly code: "model_store_corrupt", message: string) {
    super(message);
    this.name = "SessionModelStoreError";
  }
}

/**
 * 在 manager 目录内按 session 隔离持久化模型状态, 只允许当前 Gateway owner 写入。
 */
export class SessionModelStore {
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly filePath: string;

  /**
   * 创建模型状态存储。
   *
   * @param directory manager 数据目录。
   * @param lease 当前 Gateway lease。
   */
  constructor(
    directory: string,
    private readonly lease: GatewayLease,
  ) {
    this.filePath = join(resolve(directory), "session-models.json");
  }

  /**
   * 读取全部会话的模型状态快照。
   *
   * @returns 当前快照; 文件不存在时返回空快照。
   * @throws {SessionModelStoreError} 文件内容损坏时抛出, 不覆盖源文件。
   */
  async read(): Promise<SessionModelSnapshot> {
    try {
      const contents = await readFile(this.filePath, "utf8");
      let parsed: Partial<SessionModelSnapshot>;
      try {
        parsed = JSON.parse(contents) as Partial<SessionModelSnapshot>;
      } catch {
        throw new SessionModelStoreError("model_store_corrupt", "模型状态文件不是有效 JSON, 已拒绝覆盖。");
      }
      if (parsed.schemaVersion !== 1 || !isRecord(parsed.sessions)) {
        throw new SessionModelStoreError("model_store_corrupt", "模型状态文件结构不受支持, 已拒绝覆盖。");
      }
      return { schemaVersion: 1, sessions: parsed.sessions as Record<string, SessionModelRecord> };
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return { schemaVersion: 1, sessions: {} };
      }
      throw error;
    }
  }

  /**
   * 读取指定会话的模型状态。
   *
   * @param sessionId Pi session ID。
   * @returns 会话模型状态; 不存在时返回 undefined。
   */
  async get(sessionId: string): Promise<SessionModelRecord | undefined> {
    const snapshot = await this.read();
    return snapshot.sessions[sessionId];
  }

  /**
   * 在串行写锁内原子更新指定会话的模型状态。
   *
   * @param sessionId Pi session ID。
   * @param updater 基于旧记录生成新记录的函数; 返回 undefined 表示删除该会话记录。
   * @returns 更新函数结果。
   */
  async update<T>(
    sessionId: string,
    updater: (record: SessionModelRecord | undefined) => SessionModelRecord | undefined,
  ): Promise<T | undefined> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolveQueue) => {
      release = resolveQueue;
    });
    await previous;
    try {
      await this.lease.assertOwned();
      const snapshot = await this.read();
      const updated = updater(snapshot.sessions[sessionId]);
      if (updated) {
        snapshot.sessions[sessionId] = updated;
      } else {
        delete snapshot.sessions[sessionId];
      }
      await this.write(snapshot);
      return updated as T | undefined;
    } finally {
      release();
    }
  }

  /**
   * 原子写入模型状态快照。
   *
   * @param snapshot 要写入的快照。
   * @returns 无返回值。
   */
  private async write(snapshot: SessionModelSnapshot): Promise<void> {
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
 * 判断待选状态是否已过期。
 *
 * @param pending 待选状态。
 * @param nowMs 当前时间戳, 缺省使用系统时间。
 * @returns 已过期时返回 true。
 */
export function isPendingExpired(pending: PendingModelSelection, nowMs = Date.now()): boolean {
  const created = Date.parse(pending.createdAt);
  return !Number.isFinite(created) || nowMs - created > MODEL_PENDING_TTL_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
