import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { GatewayLease } from "../registry/gateway-lease.ts";

/** 生命周期状态文件名. */
export const LIFECYCLE_STATE_FILE = "lifecycle-state.json";

const MAX_STORED_WAKES = 200;
const MAX_STORED_ALERTS = 200;
const MAX_WAKE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** 一次定时唤醒尝试的生命周期状态. */
export type ScheduleWakeState = "waking" | "woken" | "failed" | "interrupted" | "completed" | "suppressed";

/** 单次 schedule 周期唤醒记录. */
export interface LifecycleWakeRecord {
  scheduleKey: string;
  scheduleId: string;
  projectAlias: string;
  sessionId: string;
  occurrence: string;
  state: ScheduleWakeState;
  wakeStartedAt: string;
  updatedAt: string;
  wokenAt?: string;
  instanceId?: string;
  reusedOwner?: boolean;
  failureReason?: string;
  attempts?: number;
}

/** 由定时唤醒拉起的 worker 实例来源. */
export interface LifecycleInstanceOrigin {
  sessionId: string;
  instanceId: string;
  scheduleKey: string;
  scheduleId: string;
  occurrence: string;
  wokenAt: string;
}

/** 同周期主动关闭的抑制记录. */
export interface LifecycleSuppression {
  occurrence: string;
  suppressedAt: string;
  reason: string;
}

/** 已发送告警的去重记录. */
export interface LifecycleAlertRecord {
  key: string;
  kind: string;
  sentAt: string;
}

/** 生命周期持久状态. */
export interface LifecycleStateSnapshot {
  schemaVersion: 1;
  wakes: Record<string, LifecycleWakeRecord>;
  instanceOrigins: Record<string, LifecycleInstanceOrigin>;
  suppressions: Record<string, LifecycleSuppression>;
  alerts: Record<string, LifecycleAlertRecord>;
}

/**
 * 创建空生命周期状态.
 *
 * @returns 空快照.
 */
export function createEmptyLifecycleState(): LifecycleStateSnapshot {
  return {
    schemaVersion: 1,
    wakes: {},
    instanceOrigins: {},
    suppressions: {},
    alerts: {},
  };
}

/**
 * 构造 schedule 周期记录键.
 *
 * @param scheduleKey 项目与 schedule 稳定键.
 * @param occurrence nextRunAt 周期时间.
 * @returns 唯一记录键.
 */
export function wakeRecordKey(scheduleKey: string, occurrence: string): string {
  return `${scheduleKey}#${occurrence}`;
}

/**
 * 在 manager 目录内原子持久化生命周期记录, 仅当前 Gateway owner 可写.
 */
export class LifecycleStore {
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly filePath: string;

  /**
   * 创建生命周期状态存储.
   *
   * @param directory manager 数据目录.
   * @param lease 当前 Gateway 租约.
   */
  constructor(
    directory: string,
    private readonly lease?: GatewayLease,
  ) {
    this.filePath = join(resolve(directory), LIFECYCLE_STATE_FILE);
  }

  /**
   * 读取状态; 文件不存在或损坏时返回空快照, 避免阻断 Hub 启动.
   *
   * @returns 当前状态快照.
   */
  async read(): Promise<LifecycleStateSnapshot> {
    try {
      const contents = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(contents) as unknown;
      return normalizeSnapshot(parsed);
    } catch {
      return createEmptyLifecycleState();
    }
  }

  /**
   * 串行读取、修改并原子保存状态.
   *
   * @param updater 根据当前快照生成新快照.
   * @returns 保存后的快照.
   */
  async update(
    updater: (current: LifecycleStateSnapshot) => LifecycleStateSnapshot | Promise<LifecycleStateSnapshot>,
  ): Promise<LifecycleStateSnapshot> {
    return this.withWriteQueue(async () => {
      await this.lease?.assertOwned();
      const current = await this.read();
      const next = normalizeSnapshot(await updater(cloneSnapshot(current)));
      await this.write(next);
      return next;
    });
  }

  /**
   * 串行执行写操作.
   *
   * @param operation 写操作.
   * @returns 操作结果.
   */
  private async withWriteQueue<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release = (): void => undefined;
    this.writeQueue = new Promise<void>((resolveWrite) => {
      release = resolveWrite;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  /**
   * 原子写入状态快照.
   *
   * @param snapshot 待写入状态.
   * @returns 无返回值.
   */
  private async write(snapshot: LifecycleStateSnapshot): Promise<void> {
    await mkdir(resolve(this.filePath, ".."), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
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
 * 校验并裁剪未知磁盘快照, 只保留受支持字段.
 *
 * @param value 解析后的 JSON 值.
 * @returns 规范化快照.
 */
function normalizeSnapshot(value: unknown): LifecycleStateSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return createEmptyLifecycleState();
  }
  const record = value as Record<string, unknown>;
  const now = Date.now();
  const wakes: Record<string, LifecycleWakeRecord> = {};
  for (const [key, raw] of Object.entries(asRecord(record.wakes))) {
    const wake = parseWakeRecord(raw);
    if (!wake) {
      continue;
    }
    if (now - Date.parse(wake.updatedAt) > MAX_WAKE_AGE_MS) {
      continue;
    }
    wakes[key] = wake;
  }
  const originals = asRecord(record.instanceOrigins);
  const instanceOrigins: Record<string, LifecycleInstanceOrigin> = {};
  for (const [key, raw] of Object.entries(originals)) {
    const origin = parseOrigin(raw);
    if (origin && now - Date.parse(origin.wokenAt) <= MAX_WAKE_AGE_MS) {
      instanceOrigins[key] = origin;
    }
  }
  const suppressions: Record<string, LifecycleSuppression> = {};
  for (const [key, raw] of Object.entries(asRecord(record.suppressions))) {
    const suppression = parseSuppression(raw);
    if (suppression && now - Date.parse(suppression.suppressedAt) <= MAX_WAKE_AGE_MS) {
      suppressions[key] = suppression;
    }
  }
  const alerts: Record<string, LifecycleAlertRecord> = {};
  for (const [key, raw] of Object.entries(asRecord(record.alerts))) {
    const alert = parseAlert(raw);
    if (alert && now - Date.parse(alert.sentAt) <= MAX_WAKE_AGE_MS) {
      alerts[key] = alert;
    }
  }
  return {
    schemaVersion: 1,
    wakes: pruneByUpdatedAt(wakes, MAX_STORED_WAKES, (entry) => entry.updatedAt),
    instanceOrigins,
    suppressions,
    alerts: pruneByUpdatedAt(alerts, MAX_STORED_ALERTS, (entry) => entry.sentAt),
  };
}

function parseWakeRecord(value: unknown): LifecycleWakeRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const states: ScheduleWakeState[] = ["waking", "woken", "failed", "interrupted", "completed", "suppressed"];
  if (
    typeof record.scheduleKey !== "string" ||
    typeof record.scheduleId !== "string" ||
    typeof record.projectAlias !== "string" ||
    typeof record.sessionId !== "string" ||
    typeof record.occurrence !== "string" ||
    typeof record.state !== "string" ||
    !states.includes(record.state as ScheduleWakeState) ||
    typeof record.wakeStartedAt !== "string" ||
    !Number.isFinite(Date.parse(record.wakeStartedAt)) ||
    typeof record.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(record.updatedAt))
  ) {
    return undefined;
  }
  return {
    scheduleKey: record.scheduleKey,
    scheduleId: record.scheduleId,
    projectAlias: record.projectAlias,
    sessionId: record.sessionId,
    occurrence: record.occurrence,
    state: record.state as ScheduleWakeState,
    wakeStartedAt: record.wakeStartedAt,
    updatedAt: record.updatedAt,
    ...(typeof record.wokenAt === "string" ? { wokenAt: record.wokenAt } : {}),
    ...(typeof record.instanceId === "string" ? { instanceId: record.instanceId } : {}),
    ...(typeof record.reusedOwner === "boolean" ? { reusedOwner: record.reusedOwner } : {}),
    ...(typeof record.failureReason === "string" ? { failureReason: record.failureReason } : {}),
    ...(typeof record.attempts === "number" && Number.isInteger(record.attempts) && record.attempts > 0
      ? { attempts: Math.min(record.attempts, 10) }
      : {}),
  };
}

function parseOrigin(value: unknown): LifecycleInstanceOrigin | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.sessionId !== "string" ||
    typeof record.instanceId !== "string" ||
    typeof record.scheduleKey !== "string" ||
    typeof record.scheduleId !== "string" ||
    typeof record.occurrence !== "string" ||
    typeof record.wokenAt !== "string" ||
    !Number.isFinite(Date.parse(record.wokenAt))
  ) {
    return undefined;
  }
  return {
    sessionId: record.sessionId,
    instanceId: record.instanceId,
    scheduleKey: record.scheduleKey,
    scheduleId: record.scheduleId,
    occurrence: record.occurrence,
    wokenAt: record.wokenAt,
  };
}

function parseSuppression(value: unknown): LifecycleSuppression | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.occurrence !== "string" ||
    typeof record.suppressedAt !== "string" ||
    !Number.isFinite(Date.parse(record.suppressedAt)) ||
    typeof record.reason !== "string"
  ) {
    return undefined;
  }
  return {
    occurrence: record.occurrence,
    suppressedAt: record.suppressedAt,
    reason: record.reason,
  };
}

function parseAlert(value: unknown): LifecycleAlertRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.key !== "string" ||
    typeof record.kind !== "string" ||
    typeof record.sentAt !== "string" ||
    !Number.isFinite(Date.parse(record.sentAt))
  ) {
    return undefined;
  }
  return { key: record.key, kind: record.kind, sentAt: record.sentAt };
}

function pruneByUpdatedAt<T>(
  records: Record<string, T>,
  limit: number,
  timestampOf: (entry: T) => string,
): Record<string, T> {
  const entries = Object.entries(records);
  if (entries.length <= limit) {
    return records;
  }
  entries.sort((left, right) => timestampOf(right[1]).localeCompare(timestampOf(left[1])));
  return Object.fromEntries(entries.slice(0, limit));
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function cloneSnapshot(snapshot: LifecycleStateSnapshot): LifecycleStateSnapshot {
  return {
    schemaVersion: 1,
    wakes: { ...snapshot.wakes },
    instanceOrigins: { ...snapshot.instanceOrigins },
    suppressions: { ...snapshot.suppressions },
    alerts: { ...snapshot.alerts },
  };
}
