import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { GatewayLease } from "../registry/gateway-lease.ts";
import type { ReviewRecord, ReviewSnapshot } from "./types.ts";

/**
 * 持久化通用审核记录, 只允许当前 Gateway owner 写入。
 */
export class ReviewStore {
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly filePath: string;

  /**
   * 创建审核记录存储。
   *
   * @param directory Hub 私有数据目录。
   * @param lease 当前 Gateway lease。
   */
  constructor(
    directory: string,
    private readonly lease: GatewayLease,
  ) {
    this.filePath = join(resolve(directory), "reviews.json");
  }

  /**
   * 读取全部审核记录。
   *
   * @returns 当前审核快照。
   */
  async read(): Promise<ReviewSnapshot> {
    try {
      const contents = await readFile(this.filePath, "utf8");
      let parsed: Partial<ReviewSnapshot>;
      try {
        parsed = JSON.parse(contents) as Partial<ReviewSnapshot>;
      } catch {
        throw new ReviewStoreError("review_corrupt", "审核记录文件不是有效 JSON, 已拒绝覆盖。");
      }
      if (parsed.schemaVersion !== 1 || !isRecord(parsed.records)) {
        throw new ReviewStoreError("review_corrupt", "审核记录文件结构不受支持, 已拒绝覆盖。");
      }
      return { schemaVersion: 1, records: parsed.records as Record<string, ReviewRecord> };
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return { schemaVersion: 1, records: {} };
      }
      throw error;
    }
  }

  /**
   * 创建审核记录。
   *
   * @param input 不含 ID 和时间戳的审核数据。
   * @returns 已持久化记录。
   */
  async create(input: Omit<ReviewRecord, "reviewId" | "createdAt" | "updatedAt" | "version" | "status">, withImage = false): Promise<ReviewRecord> {
    return this.update((snapshot) => {
      if (input.parent) {
        const parent = snapshot.records[input.parent.reviewId];
        if (!parent || parent.version !== input.parent.version || parent.sourceSessionId !== input.sourceSessionId ||
            parent.decision !== "approve" || !["executing", "continued", "completed"].includes(parent.status) ||
            Object.values(snapshot.records).some(child => child.parent?.reviewId === parent.reviewId &&
              child.parent.version === parent.version && !(child.status === "failed" && !child.decision && !child.image))) {
          throw new ReviewStoreError("review_stale", "上一阶段未批准、版本不符、来源不符或已有后续审核.");
        }
      }
      const now = new Date().toISOString();
      const record: ReviewRecord = {
        ...input,
        reviewId: randomUUID(),
        version: 1,
        number: nextNumber(snapshot),
        status: withImage ? "sending_image" : "notifying",
        createdAt: now,
        updatedAt: now,
      };
      snapshot.records[record.reviewId] = record;
      return record;
    });
  }

  /** 积压补发只为对应完整版本开放审核, 摘要或淘汰不算送达. */
  async resolveQueued(ref: Pick<ReviewRecord, "reviewId" | "version">, full: boolean): Promise<void> {
    await this.updateRecord(ref.reviewId, row => {
      if (row.status !== "queued" || row.version !== ref.version) return row;
      return full ? { ...row, status: "pending" }
        : { ...row, status: "failed", failureMessage: "未补发完整通知, 未开放审批." };
    });
  }

  /**
   * 原子更新指定审核记录。
   *
   * @param reviewId 审核 ID。
   * @param updater 记录更新函数。
   * @returns 更新后的记录。
   */
  async updateRecord(reviewId: string, updater: (record: ReviewRecord) => ReviewRecord): Promise<ReviewRecord> {
    return this.update((snapshot) => {
      const current = snapshot.records[reviewId];
      if (!current) {
        throw new ReviewStoreError("review_not_found", `未找到审核记录: ${reviewId}。`);
      }
      const updated = updater(current);
      if (updated === current) return current;
      const saved = { ...updated, number: updated.version === current.version ? current.number : nextNumber(snapshot), updatedAt: new Date().toISOString() };
      snapshot.records[reviewId] = saved;
      return saved;
    });
  }

  /**
   * 在写锁内读取并保存审核快照。
   *
   * @param updater 快照更新函数。
   * @returns 更新函数结果。
   */
  private async update<T>(updater: (snapshot: ReviewSnapshot) => T): Promise<T> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolveQueue) => {
      release = resolveQueue;
    });
    await previous;
    try {
      await this.lease.assertOwned();
      const snapshot = await this.read();
      const result = updater(snapshot);
      await this.write(snapshot);
      return result;
    } finally {
      release();
    }
  }

  /**
   * 原子写入审核快照。
   *
   * @param snapshot 要写入的快照。
   * @returns 无返回值。
   */
  private async write(snapshot: ReviewSnapshot): Promise<void> {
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
 * 审核记录存储错误。
 */
export class ReviewStoreError extends Error {
  /**
   * 创建审核存储错误。
   *
   * @param code 稳定错误代码。
   * @param message 面向用户的中文说明。
   */
  constructor(readonly code: "review_not_found" | "review_corrupt" | "review_stale", message: string) {
    super(message);
    this.name = "ReviewStoreError";
  }
}

/** 旧数据没有编号, 不将过去的位置号解释为新版编号. */
function nextNumber(snapshot: ReviewSnapshot): number {
  return Object.values(snapshot.records).reduce((n, row) => Math.max(n, row.number ?? 0), 1000) + 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
