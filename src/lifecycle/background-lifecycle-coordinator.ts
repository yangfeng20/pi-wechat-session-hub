import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ConfigurationStore } from "../config/store.ts";
import type { ManagerConfiguration, RuntimeMode } from "../config/types.ts";
import type { DurableQueueItem } from "../gateway/durable-message-queue.ts";
import type { ProjectService } from "../projects/project-service.ts";
import type { GatewayLease } from "../registry/gateway-lease.ts";
import type { ManagerRegistry } from "../registry/manager-registry.ts";
import type {
  RegistrySnapshot,
  SessionIndexRecord,
  WorkerInstanceRecord,
  WorkerState,
} from "../registry/types.ts";
import type { PiRuntimeActivitySnapshot } from "../runtime/background-pi-worker.ts";
import { readSubagentActivity } from "./subagent-activity.ts";
import { LifecycleAlerts, type LifecycleAlertSink } from "./lifecycle-alerts.ts";
import {
  LifecycleStore,
  wakeRecordKey,
  type LifecycleInstanceOrigin,
  type LifecycleStateSnapshot,
  type LifecycleSuppression,
  type LifecycleWakeRecord,
} from "./lifecycle-state.ts";
import {
  discoverSessionOnlySchedules,
  type DiscoveredSchedule,
  type ScheduleScanIssue,
  type ScheduleDiscoveryResult,
} from "./schedule-discovery.ts";

const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_ASYNC_HANDOFF_QUIET_MS = 60_000;
const TASK_RELEASE_DELAY_MS = 10_000;

/** 独立任务完成后可回收其后台进程, 不清除会话索引、审核或历史. */
function completedTask(snapshot: RegistrySnapshot, instance: WorkerInstanceRecord): boolean {
  const session = snapshot.sessions[instance.sessionId];
  return Boolean(session?.taskProfile && session.taskCompletion?.instanceId === instance.instanceId &&
    session.taskCompletion.at === session.lastActivityAt && parseTime(session.lastActivityAt) !== undefined &&
    snapshot.router.defaultTargetSessionId !== session.sessionId &&
    snapshot.router.directSessionId !== session.sessionId);
}

function idleCandidates(snapshot: RegistrySnapshot): WorkerInstanceRecord[] {
  return Object.values(snapshot.instances)
    .filter(instance => instance.mode === "background" && instance.state === "idle")
    .sort((a, b) => Number(completedTask(snapshot, b)) - Number(completedTask(snapshot, a)) ||
      a.instanceId.localeCompare(b.instanceId));
}
const DEFAULT_MAX_WAKES_PER_TICK = 4;
const DEFAULT_MAX_RELEASES_PER_TICK = 4;
const DEFAULT_MAX_ALERTS_PER_TICK = 3;
const MAX_WAKE_ATTEMPTS = 2;
const ALERT_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const ACTIVE_QUEUE_STATES = new Set(["queued", "processing", "failed", "interrupted"]);
const TERMINAL_RUN_STATES = new Set([
  "completed",
  "failed_run",
  "missed",
  "failed_launch",
  "skipped",
  "stopped",
  "rejected",
]);
const SKIPPED_WAKE_STATES = new Set(["waking", "woken", "failed", "completed", "suppressed"]);

/** 协调器所需的 worker 路由与恢复能力. */
export interface LifecycleWorkerManager {
  getAvailableOwner?(sessionId: string, preferredInstanceId?: string): Promise<WorkerInstanceRecord | undefined>;
  resume(sessionId: string, mode?: RuntimeMode): Promise<SessionIndexRecord>;
}

/** 协调器所需的后台 worker 活动查询与安全释放能力. */
export interface LifecycleBackgroundWorkers {
  hasWorker?(sessionId: string): boolean;
  stopUncommittedWorker?(sessionId: string, instanceId: string): Promise<boolean>;
  getWorkerActivity?(sessionId: string, instanceId?: string): Promise<{
    workerState: WorkerState;
    runtime?: PiRuntimeActivitySnapshot;
    lastAgentActivityAt?: number;
  } | undefined>;
  releaseIdleIfEligible(
    sessionId: string,
    instanceId: string,
    guard: (context: {
      workerState: WorkerState;
      runtime: PiRuntimeActivitySnapshot;
      lastAgentActivityAt?: number;
    }) => Promise<{ eligible: boolean; reason: string }>,
  ): Promise<{ released: boolean; reason?: string }>;
}

/** 协调器所需的 durable queue 只读能力. */
export interface LifecycleQueueReader {
  list(routeId: string): Promise<DurableQueueItem[]>;
}

/** 协调器所需的审核续接保护能力. */
export interface LifecycleReviewGuard {
  hasPendingOrActiveContinuation(sessionId: string): Promise<boolean>;
}

/** 后台生命周期协调器构造参数. */
export interface BackgroundLifecycleCoordinatorOptions {
  configStore: ConfigurationStore;
  projectService: ProjectService;
  registry: ManagerRegistry;
  lease?: GatewayLease;
  workerManager: LifecycleWorkerManager;
  backgroundWorkers: LifecycleBackgroundWorkers;
  queue?: LifecycleQueueReader;
  reviews?: LifecycleReviewGuard;
  alertSink?: LifecycleAlertSink;
  store?: LifecycleStore;
  now?: () => number;
  pollIntervalMs?: number;
  asyncHandoffQuietMs?: number;
  maxWakesPerTick?: number;
  independentTasks?: Pick<import("./independent-tasks.ts").IndependentTasks, "tick" | "stop">;
  maxReleasesPerTick?: number;
  maxAlertsPerTick?: number;
}

type ReleaseMode = "idle" | "capacity";

interface ReleaseContext {
  snapshot: RegistrySnapshot;
  session: SessionIndexRecord;
  instance: WorkerInstanceRecord;
  origin?: LifecycleInstanceOrigin;
  schedules: DiscoveredSchedule[];
  issues: ScheduleScanIssue[];
  now: number;
  leadMs: number;
  idleMs: number;
  quietMs: number;
  mode: ReleaseMode;
  subagents?: () => ReturnType<typeof readSubagentActivity>;
  activity?: {
    workerState: WorkerState;
    runtime?: PiRuntimeActivitySnapshot;
    lastAgentActivityAt?: number;
  };
}

/**
 * 通用后台生命周期协调器.
 *
 * 负责三件事:
 * 1. 仅对已授权项目中可核实的原生 pi-subagents sessionOnly schedule 在临近未来周期时恢复原会话.
 * 2. 对真正空闲的后台 worker 做可配置的空闲释放, 并在满载时只回收安全候选.
 * 3. 在启动/重启后核查未完成唤醒或有中断痕迹的定时任务, 只检查未来任务并发送有界去重告警.
 */
export class BackgroundLifecycleCoordinator {
  private readonly store: LifecycleStore;
  private readonly alerts: LifecycleAlerts;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly quietMs: number;
  private readonly maxWakesPerTick: number;
  private readonly maxReleasesPerTick: number;
  private readonly maxAlertsPerTick: number;
  private readonly inFlightWakeKeys = new Set<string>();
  private readonly inFlightReleaseInstances = new Set<string>();
  private timer?: NodeJS.Timeout;
  private tickChain: Promise<void> = Promise.resolve();
  private started = false;
  private stopped = false;

  /**
   * 创建后台生命周期协调器.
   *
   * @param options 配置、registry、worker facade、通知与可注入时钟等依赖.
   */
  constructor(private readonly options: BackgroundLifecycleCoordinatorOptions) {
    this.store = options.store ?? new LifecycleStore(options.registry.directory, options.lease);
    this.now = options.now ?? Date.now;
    this.alerts = new LifecycleAlerts(this.store, options.alertSink, this.now);
    this.pollIntervalMs = Math.max(250, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.quietMs = Math.max(0, options.asyncHandoffQuietMs ?? DEFAULT_ASYNC_HANDOFF_QUIET_MS);
    this.maxWakesPerTick = Math.max(1, options.maxWakesPerTick ?? DEFAULT_MAX_WAKES_PER_TICK);
    this.maxReleasesPerTick = Math.max(1, options.maxReleasesPerTick ?? DEFAULT_MAX_RELEASES_PER_TICK);
    this.maxAlertsPerTick = Math.max(1, options.maxAlertsPerTick ?? DEFAULT_MAX_ALERTS_PER_TICK);
  }

  /** 仅对上次运行中且进程已确认消失的实例做一次汇总提示, 不恢复或重投其业务. */
  async reportInterruptedWorkers(dead: WorkerInstanceRecord[]): Promise<void> {
    const running = dead.filter(item => item.state === "running");
    if (!running.length) return;
    const { sessions } = await this.options.registry.readSnapshot();
    const labels = running.slice(0, 6).map(item => {
      const index = sessions[item.sessionId]?.publicIndex;
      return index ? "#" + index : item.sessionId.slice(0, 8);
    });
    await this.alerts.send({
      key: "worker_interrupted:" + running.map(item => item.instanceId).sort().join(":"),
      kind: "worker_interrupted",
      title: "会话任务可能中断",
      text: "重启时发现 " + running.length + " 个执行中的实例已退出 (" + labels.join(", ") +
        "). 结果未确认, 没有自动重投. 请先核实已执行的操作.",
    });
  }

  /**
   * 启动协调器: 先做一次重启核查, 再做一次检查并安装有界周期定时器.
   *
   * @returns 首次核查和检查完成后正常结束.
   */
  async start(): Promise<void> {
    if (this.started && !this.stopped) {
      return;
    }
    this.started = true;
    this.stopped = false;
    await this.reconcileOnStartup().catch(() => undefined);
    if (this.stopped) {
      return;
    }
    await this.tick();
    if (this.stopped) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  /**
   * 停止协调器并等待当前串行检查退出, 防止关停后继续唤醒或启动.
   *
   * @returns 当前检查退出后正常结束.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.options.independentTasks?.stop();
    await this.tickChain.catch(() => undefined);
  }

  /**
   * 串行执行一轮 schedule 唤醒与空闲释放检查.
   *
   * @returns 本轮检查完成后正常结束.
   */
  async tick(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const next = this.tickChain.then(async () => {
      if (this.stopped) {
        return;
      }
      try {
        const now = this.now();
        await this.options.independentTasks?.tick(now);
        if (this.stopped) return;
        const config = await this.loadConfig();
        // 每轮共享发现快照, 真正启动和回收前再读取磁盘复核.
        const discovery = await this.loadDiscovery(now);
        await this.wakeSchedules(now, config, discovery);
        if (this.stopped) {
          return;
        }
        await this.detectInterruptedSchedules(now, discovery);
        if (this.stopped) {
          return;
        }
        await this.releaseIdleWorkers(now, config, discovery);
      } catch {
        // 生命周期检查失败不中断 Gateway; 下一轮重新扫描并重新校验.
      }
    });
    this.tickChain = next.catch(() => undefined);
    await this.tickChain;
  }

  /**
   * 启动/重启后核查未完成唤醒、运行中定时任务和残留实例来源, 只检查未来任务不重放执行.
   *
   * @returns 核查完成后正常结束.
   */
  async reconcileOnStartup(): Promise<void> {
    const now = this.now();
    const snapshot = await this.options.registry.readSnapshot();
    const discovery = await this.loadDiscovery(now);
    const scheduleByKey = new Map(discovery.schedules.map((schedule) => [schedule.scheduleKey, schedule]));
    const state = await this.store.read();
    const wakeUpdates: Record<string, LifecycleWakeRecord> = {};
    let alertsAttempted = 0;
    const nowIso = new Date(now).toISOString();

    for (const [instanceId, origin] of Object.entries(state.instanceOrigins)) {
      const instance = snapshot.instances[instanceId];
      if (!instance || instance.sessionId !== origin.sessionId) {
        await this.store.update((current) => removeOrigin(current, instanceId));
      }
    }

    for (const [key, wake] of Object.entries(state.wakes)) {
      if (wake.state !== "waking" && wake.state !== "woken") {
        continue;
      }
      const schedule = scheduleByKey.get(wake.scheduleKey);
      const liveOwner = await this.findAvailableOwner(wake.sessionId);
      if (wake.state === "waking") {
        wakeUpdates[key] = {
          ...wake,
          state: "interrupted",
          failureReason: "wake_not_confirmed_after_restart",
          updatedAt: nowIso,
        };
        if (alertsAttempted < this.maxAlertsPerTick) {
          alertsAttempted += 1;
          await this.alerts.send({
            key: `wake_interrupted:${wake.scheduleKey}:${wake.occurrence}`,
            kind: "wake_interrupted",
            title: "定时唤醒未确认",
            text: [
              `项目 ${wake.projectAlias} 的定时任务 ${wake.scheduleId} 在上次预唤醒期间被中断或重启.`,
              "Hub 不会重放执行结果不明的任务, 只会重新检查后续未来周期.",
            ].join("\n"),
          });
        }
        continue;
      }
      if (!schedule) {
        wakeUpdates[key] = {
          ...wake,
          state: "interrupted",
          failureReason: "schedule_unavailable_after_restart",
          updatedAt: nowIso,
        };
        continue;
      }
      if (liveOwner) {
        continue;
      }
      const occurrenceMs = Date.parse(wake.occurrence);
      if (Number.isFinite(occurrenceMs) && occurrenceMs > now) {
        wakeUpdates[key] = {
          ...wake,
          state: "interrupted",
          failureReason: schedule.paused ? "schedule_paused" : "prewake_owner_exited_before_task",
          updatedAt: nowIso,
        };
        if (!schedule.paused && !wake.reusedOwner && alertsAttempted < this.maxAlertsPerTick) {
          alertsAttempted += 1;
          await this.alerts.send({
            key: `wake_interrupted:${wake.scheduleKey}:${wake.occurrence}`,
            kind: "wake_interrupted",
            title: "定时预唤醒失效",
            text: [
              `项目 ${wake.projectAlias} 的定时任务 ${wake.scheduleId} 预唤醒实例在任务触发前已退出.`,
              "Hub 将按未来任务处理, 不会重放失败的业务或调用手动执行.",
            ].join("\n"),
          });
        }
        continue;
      }
      const completion = occurrenceCompletion(schedule, wake.occurrence);
      if (completion.kind === "terminal" || isOccurrenceConsideredPastComplete(schedule, wake.occurrence)) {
        wakeUpdates[key] = { ...wake, state: "completed", updatedAt: nowIso };
        continue;
      }
      wakeUpdates[key] = {
        ...wake,
        state: "interrupted",
        failureReason: "scheduled_task_interrupted",
        updatedAt: nowIso,
      };
      if (alertsAttempted < this.maxAlertsPerTick) {
        alertsAttempted += 1;
        const interruptionTarget = schedule.activeRunId ?? wake.occurrence;
        const alertKey = `schedule_interrupted:${wake.scheduleKey}:${interruptionTarget}`;
        await this.alerts.send({
          key: alertKey,
          kind: "task_interrupted",
          title: "定时任务可能中断",
          text: [
            `项目 ${wake.projectAlias} 的定时任务 ${wake.scheduleId} 在上次运行期间中断, 且无法确认任务已完成.`,
            "Hub 不会重放执行结果不明的业务; 请到对应会话检查结果并按需手动处理.",
          ].join("\n"),
        });
      }
    }

    for (const schedule of discovery.schedules) {
      if (!schedule.activeRunId && !schedule.hasUnfinishedRun) {
        continue;
      }
      const liveOwner = await this.findAvailableOwner(schedule.sessionId);
      if (liveOwner) {
        continue;
      }
      const occurrenceKey = schedule.activeRunId ?? schedule.runs.find((run) => run.state === "running")?.id ?? schedule.nextRunAt ?? "unknown";
      const alreadyHandled = Object.values(state.wakes).some((wake) =>
        wake.scheduleKey === schedule.scheduleKey &&
        wake.state === "woken",
      );
      if (alreadyHandled) {
        continue;
      }
      if (alertsAttempted >= this.maxAlertsPerTick) {
        break;
      }
      alertsAttempted += 1;
      const alertKey = `schedule_interrupted:${schedule.scheduleKey}:${occurrenceKey}`;
      await this.alerts.send({
        key: alertKey,
        kind: "task_interrupted",
        title: "定时任务可能中断",
        text: [
          `项目 ${schedule.projectAlias} 的定时任务 ${schedule.scheduleId} 存在未确认完成的运行记录, 且当前没有存活会话持有它.`,
          "Hub 不会自动重放或中断其他进程; 请到对应会话检查结果.",
        ].join("\n"),
      });
    }

    if (Object.keys(wakeUpdates).length > 0) {
      await this.store.update((current) => ({
        ...current,
        wakes: {
          ...current.wakes,
          ...wakeUpdates,
        },
      }));
    }
  }

  /**
   * 手动关闭会话后抑制同一 schedule 周期的立即再次唤醒; 未来不同周期不受影响.
   *
   * @param sessionOrId 被关闭的会话记录或 session ID.
   * @returns 无返回值.
   */
  async recordManualStop(sessionOrId: SessionIndexRecord | string): Promise<void> {
    const snapshot = await this.options.registry.readSnapshot();
    const session = typeof sessionOrId === "string"
      ? snapshot.sessions[sessionOrId]
      : sessionOrId;
    if (!session) {
      return;
    }
    const now = this.now();
    const config = await this.loadConfig();
    const { leadMs } = this.runtimeSettings(config);
    const discovery = await this.loadDiscovery(now);
    const nowIso = new Date(now).toISOString();
    const suppressions: Record<string, LifecycleSuppression> = {};
    for (const schedule of discovery.schedules) {
      if (schedule.sessionId !== session.sessionId || schedule.paused || !schedule.nextRunAt) {
        continue;
      }
      const occurrence = schedule.nextRunAt;
      const occurrenceMs = schedule.nextRunAtMs;
      const withinLead = occurrenceMs !== undefined && occurrenceMs <= now + leadMs;
      if (!withinLead) {
        continue;
      }
      suppressions[schedule.scheduleKey] = {
        occurrence,
        suppressedAt: nowIso,
        reason: "manual_stop",
      };
    }
    if (Object.keys(suppressions).length === 0) {
      return;
    }
    await this.store.update((current) => {
      const wakes = { ...current.wakes };
      for (const [key, wake] of Object.entries(wakes)) {
        if (
          (wake.state === "waking" || wake.state === "woken") &&
          Object.hasOwn(suppressions, wake.scheduleKey) &&
          suppressions[wake.scheduleKey].occurrence === wake.occurrence
        ) {
          wakes[key] = {
            ...wake,
            state: "suppressed",
            updatedAt: nowIso,
          };
        }
      }
      return {
        ...current,
        wakes,
        suppressions: {
          ...current.suppressions,
          ...suppressions,
        },
      };
    });
    await this.options.registry.appendEvent("lifecycle.manual_stop_suppressed", {
      sessionId: session.sessionId,
      scheduleCount: Object.keys(suppressions).length,
    }).catch(() => undefined);
  }

  /**
   * 后台容量满载时为 BackgroundWorkerManager 尝试安全回收空闲 worker.
   *
   * 只回收已完整结束且无其它工作的定时唤醒实例, 或已满足正常空闲阈值的后台实例;
   * 绝不中断运行中的 turn、用户 UI 或临近触发的会话. 无法回收时发送有界去重告警.
   *
   * @param context 当前后台容量计数.
   * @returns 尝试回收并告警后正常结束.
   */
  async reclaimCapacity(context: { maxWorkers: number; activeCount: number }): Promise<void> {
    if (this.stopped) {
      return;
    }
    const now = this.now();
    const config = await this.loadConfig();
    const { leadMs, idleMs } = this.runtimeSettings(config);
    const discovery = await this.loadDiscovery(now);
    const snapshot = await this.options.registry.readSnapshot();
    const state = await this.store.read();
    const needed = Math.max(1, context.activeCount - context.maxWorkers + 1);
    let released = 0;
    const subagents = this.batchSubagents(snapshot);
    const candidates = idleCandidates(snapshot);
    for (const instance of candidates) {
      if (released >= needed || released >= this.maxReleasesPerTick || this.stopped) {
        break;
      }
      if (this.inFlightReleaseInstances.has(instance.instanceId)) {
        continue;
      }
      const session = snapshot.sessions[instance.sessionId];
      if (!session) {
        continue;
      }
      const outcome = await this.tryReleaseCandidate({
        snapshot,
        session,
        instance,
        origin: state.instanceOrigins[instance.instanceId],
        schedules: discovery.schedules,
        issues: discovery.issues,
        now,
        leadMs,
        idleMs,
        quietMs: this.quietMs,
        mode: "capacity",
        subagents,
      });
      if (outcome.released) {
        released += 1;
      }
    }
    if (released < needed) {
      await this.alerts.send({
        key: `capacity_full:${context.maxWorkers}`,
        kind: "capacity",
        title: "后台会话容量已满",
        text: [
          `后台 worker 已达到上限 ${context.maxWorkers}, 且没有可安全自动释放的后台实例.`,
          "未中断任何运行中、排队或用户会话; 请等待任务结束或在微信 /sessions 检查后关闭空闲会话.",
        ].join("\n"),
      });
    }
  }

  /**
   * 扫描已授权项目中临近触发的 sessionOnly schedule, 按需恢复原会话并复用在线 owner.
   *
   * @param now 当前毫秒时间.
   * @param config 已校验配置.
   * @returns 本轮唤醒处理完成后正常结束.
   */
  private async wakeSchedules(now: number, config: ManagerConfiguration, discovery: ScheduleDiscoveryResult): Promise<void> {
    const { leadMs } = this.runtimeSettings(config);
    if (leadMs <= 0) {
      return;
    }
    const snapshot = await this.options.registry.readSnapshot();
    const state = await this.store.read();
    let wakesRemaining = this.maxWakesPerTick;
    let alertsAttempted = 0;

    for (const schedule of discovery.schedules) {
      if (this.stopped || wakesRemaining <= 0) {
        break;
      }
      if (schedule.paused || !schedule.nextRunAt || schedule.nextRunAtMs === undefined) {
        continue;
      }
      const occurrence = schedule.nextRunAt;
      const occurrenceMs = schedule.nextRunAtMs;
      if (occurrenceMs < now && schedule.catchUp === "latest" && alertsAttempted < this.maxAlertsPerTick &&
          !await this.findAvailableOwner(schedule.sessionId)) {
        if (await this.alerts.send({
          key: "overdue:" + schedule.scheduleKey + ":" + occurrence,
          kind: "wake_overdue",
          title: "过期任务待确认",
          text: "任务 " + schedule.scheduleId + " 可能在恢复会话时自动补跑, 未自动启动. 请核实后手动恢复或暂停任务.",
        })) alertsAttempted++;
      }
      if (occurrenceMs <= now || occurrenceMs - now > leadMs) {
        continue;
      }
      if (schedule.activeRunId) {
        continue;
      }
      if (schedule.occurrenceTerminal === true) {
        continue;
      }
      const key = wakeRecordKey(schedule.scheduleKey, occurrence);
      const suppression = state.suppressions[schedule.scheduleKey];
      if (suppression?.occurrence === occurrence) {
        if (state.wakes[key]?.state !== "suppressed") {
          await this.setWakeRecord(key, {
            scheduleKey: schedule.scheduleKey,
            scheduleId: schedule.scheduleId,
            projectAlias: schedule.projectAlias,
            sessionId: schedule.sessionId,
            occurrence,
            state: "suppressed",
            wakeStartedAt: state.wakes[key]?.wakeStartedAt ?? new Date(now).toISOString(),
            updatedAt: new Date(now).toISOString(),
            ...(state.wakes[key]?.attempts !== undefined ? { attempts: state.wakes[key]!.attempts } : {}),
          });
        }
        continue;
      }
      let existingWake = state.wakes[key];
      if (existingWake?.state === "woken") {
        const ownerStillAvailable = await this.findAvailableOwner(schedule.sessionId);
        if (ownerStillAvailable && ownerStillAvailable.state !== "stale" && ownerStillAvailable.state !== "stopping") {
          continue;
        }
        const previousAttempts = existingWake.attempts ?? 1;
        if (previousAttempts >= MAX_WAKE_ATTEMPTS) {
          await this.setWakeRecord(key, {
            ...existingWake,
            state: "failed",
            failureReason: "prewake_owner_exited_after_retry",
            updatedAt: new Date(now).toISOString(),
          });
          if (!existingWake.reusedOwner && alertsAttempted < this.maxAlertsPerTick) {
            alertsAttempted += 1;
            await this.alerts.send({
              key: `wake_interrupted:${schedule.scheduleKey}:${occurrence}`,
              kind: "wake_interrupted",
              title: "定时预唤醒失效",
              text: [
                `项目 ${schedule.projectAlias} 的定时任务 ${schedule.scheduleId} 预唤醒实例在任务触发前已退出, 且重试后仍未能保持会话.`,
                "Hub 将停止本周期重试, 不会重放失败的业务或调用手动执行.",
              ].join("\n"),
            });
          }
          continue;
        }
        const interruptedRecord: LifecycleWakeRecord = {
          ...existingWake,
          state: "interrupted",
          failureReason: "prewake_owner_exited",
          updatedAt: new Date(now).toISOString(),
        };
        await this.setWakeRecord(key, interruptedRecord);
        existingWake = interruptedRecord;
        if (!existingWake.reusedOwner && alertsAttempted < this.maxAlertsPerTick) {
          alertsAttempted += 1;
          await this.alerts.send({
            key: `wake_interrupted:${schedule.scheduleKey}:${occurrence}`,
            kind: "wake_interrupted",
            title: "定时预唤醒失效",
            text: [
              `项目 ${schedule.projectAlias} 的定时任务 ${schedule.scheduleId} 预唤醒实例在任务触发前已退出.`,
              "Hub 将按未来任务处理, 不会重放失败的业务或调用手动执行.",
            ].join("\n"),
          });
        }
      }
      const existingAttempts = existingWake?.attempts ?? 0;
      if (existingWake?.state === "interrupted" && existingAttempts >= MAX_WAKE_ATTEMPTS) {
        await this.setWakeRecord(key, {
          ...existingWake,
          state: "failed",
          failureReason: existingWake.failureReason ?? "prewake_attempts_exhausted",
          updatedAt: new Date(now).toISOString(),
        });
        continue;
      }
      if (existingWake && SKIPPED_WAKE_STATES.has(existingWake.state)) {
        continue;
      }
      const attemptNumber = existingAttempts + 1;
      if (this.inFlightWakeKeys.has(key)) {
        continue;
      }
      const session = snapshot.sessions[schedule.sessionId];
      if (!session || session.sessionId !== schedule.sessionId) {
        continue;
      }
      const sessionInstances = Object.values(snapshot.instances).filter((instance) =>
        instance.sessionId === schedule.sessionId,
      );
      if (sessionInstances.some((instance) => instance.state === "stale" || instance.state === "stopping")) {
        continue;
      }
      const availableOwner = await this.findAvailableOwner(schedule.sessionId);
      if (availableOwner && availableOwner.state !== "stale" && availableOwner.state !== "stopping") {
        wakesRemaining -= 1;
        await this.setWakeRecord(key, {
          scheduleKey: schedule.scheduleKey,
          scheduleId: schedule.scheduleId,
          projectAlias: schedule.projectAlias,
          sessionId: schedule.sessionId,
          occurrence,
          state: "woken",
          wakeStartedAt: existingWake?.wakeStartedAt ?? new Date(now).toISOString(),
          wokenAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
          instanceId: availableOwner.instanceId,
          reusedOwner: true,
          attempts: existingWake?.attempts ?? 1,
        });
        await this.options.registry.appendEvent("lifecycle.schedule_reused_owner", {
          projectAlias: schedule.projectAlias,
          scheduleId: schedule.scheduleId,
          sessionId: schedule.sessionId,
          occurrence,
          instanceId: availableOwner.instanceId,
        }).catch(() => undefined);
        continue;
      }
      if (sessionInstances.length > 0) {
        // 存在 registry 记录但当前 manager 无法确认可用连接, 不确定时不拉起第二个实例.
        continue;
      }
      // 不能借另一个任务的预唤醒触发同会话的过期补跑. 未认领, 用户暂停旧任务后仍可赶上本周期.
      if (discovery.schedules.some(item => item.sessionId === schedule.sessionId && !item.paused &&
        item.catchUp === "latest" && item.nextRunAtMs !== undefined && item.nextRunAtMs <= now)) continue;
      wakesRemaining -= 1;
      this.inFlightWakeKeys.add(key);
      try {
        await this.setWakeRecord(key, {
          scheduleKey: schedule.scheduleKey,
          scheduleId: schedule.scheduleId,
          projectAlias: schedule.projectAlias,
          sessionId: schedule.sessionId,
          occurrence,
          state: "waking",
          wakeStartedAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
          attempts: attemptNumber,
        });
        if (this.stopped) {
          await this.markWakeInterruptedWithoutAlert(key, schedule, occurrence, "gateway_stopping");
          continue;
        }
        const freshDiscovery = await this.loadDiscovery(this.now());
        const freshSchedule = freshDiscovery.schedules.find((candidate) =>
          candidate.scheduleKey === schedule.scheduleKey,
        );
        if (
          !freshSchedule ||
          freshSchedule.paused ||
          freshSchedule.nextRunAt !== occurrence ||
          occurrenceMs <= this.now() || !freshSchedule.historyReadable || freshSchedule.hasUnfinishedRun ||
          freshSchedule.activeRunId ||
          freshSchedule.sessionId !== schedule.sessionId
        ) {
          await this.setWakeRecord(key, {
            scheduleKey: schedule.scheduleKey,
            scheduleId: schedule.scheduleId,
            projectAlias: schedule.projectAlias,
            sessionId: schedule.sessionId,
            occurrence,
            state: "failed",
            wakeStartedAt: new Date(now).toISOString(),
            updatedAt: new Date().toISOString(),
            failureReason: "schedule_changed_before_wake",
            attempts: attemptNumber,
          });
          continue;
        }
        if (this.stopped) {
          await this.markWakeInterruptedWithoutAlert(key, schedule, occurrence, "gateway_stopping");
          continue;
        }
        const preResumeState = await this.store.read();
        if (preResumeState.suppressions[schedule.scheduleKey]?.occurrence === occurrence) {
          await this.setWakeRecord(key, {
            scheduleKey: schedule.scheduleKey,
            scheduleId: schedule.scheduleId,
            projectAlias: schedule.projectAlias,
            sessionId: schedule.sessionId,
            occurrence,
            state: "suppressed",
            wakeStartedAt: preResumeState.wakes[key]?.wakeStartedAt ?? new Date(now).toISOString(),
            updatedAt: new Date().toISOString(),
            attempts: attemptNumber,
          });
          continue;
        }
        if (this.stopped || this.now() >= occurrenceMs) continue;
        const blocked = freshDiscovery.schedules.find(item =>
          item.sessionId === schedule.sessionId && !item.paused && item.catchUp === "latest" &&
          item.nextRunAtMs !== undefined && item.nextRunAtMs <= this.now());
        if (blocked) throw new Error("同会话存在可能自动补跑的过期任务: " + blocked.scheduleId);
        await this.options.workerManager.resume(schedule.sessionId, session.mode);
        const ownerAfter = await this.findAvailableOwner(schedule.sessionId);
        if (!ownerAfter || ownerAfter.state === "stale" || ownerAfter.state === "stopping") {
          throw new Error("worker_not_available_after_resume");
        }
        const reusedOwner = Boolean(snapshot.instances[ownerAfter.instanceId]);
        const postResumeState = await this.store.read();
        const manualStopRace = postResumeState.suppressions[schedule.scheduleKey]?.occurrence === occurrence;
        if (this.stopped || manualStopRace) {
          const stopReason = this.stopped ? "gateway_stopping" : "manual_stop_suppressed";
          let stoppedNewWorker = reusedOwner;
          if (!reusedOwner) {
            stoppedNewWorker = this.options.backgroundWorkers.stopUncommittedWorker
              ? await this.options.backgroundWorkers
                  .stopUncommittedWorker(schedule.sessionId, ownerAfter.instanceId)
                  .catch(() => false)
              : false;
          }
          if (stoppedNewWorker || reusedOwner) {
            if (manualStopRace) {
              await this.setWakeRecord(key, {
                scheduleKey: schedule.scheduleKey,
                scheduleId: schedule.scheduleId,
                projectAlias: schedule.projectAlias,
                sessionId: schedule.sessionId,
                occurrence,
                state: "suppressed",
                wakeStartedAt: postResumeState.wakes[key]?.wakeStartedAt ?? new Date(now).toISOString(),
                updatedAt: new Date().toISOString(),
                failureReason: stopReason,
                attempts: attemptNumber,
              });
            } else {
              await this.markWakeInterruptedWithoutAlert(key, schedule, occurrence, stopReason);
            }
            continue;
          }
        }
        const wokenAt = new Date(this.now()).toISOString();
        await this.store.update((current) => ({
          ...current,
          wakes: {
            ...current.wakes,
            [key]: {
              scheduleKey: schedule.scheduleKey,
              scheduleId: schedule.scheduleId,
              projectAlias: schedule.projectAlias,
              sessionId: schedule.sessionId,
              occurrence,
              state: "woken",
              wakeStartedAt: current.wakes[key]?.wakeStartedAt ?? wokenAt,
              wokenAt,
              updatedAt: wokenAt,
              instanceId: ownerAfter.instanceId,
              reusedOwner,
              attempts: attemptNumber,
            },
          },
          instanceOrigins: reusedOwner
            ? current.instanceOrigins
            : {
                ...current.instanceOrigins,
                [ownerAfter.instanceId]: {
                  sessionId: schedule.sessionId,
                  instanceId: ownerAfter.instanceId,
                  scheduleKey: schedule.scheduleKey,
                  scheduleId: schedule.scheduleId,
                  occurrence,
                  wokenAt,
                },
              },
        }));
        await this.options.registry.appendEvent("lifecycle.schedule_woken", {
          projectAlias: schedule.projectAlias,
          scheduleId: schedule.scheduleId,
          sessionId: schedule.sessionId,
          occurrence,
          instanceId: ownerAfter.instanceId,
          mode: session.mode,
          reusedOwner,
        }).catch(() => undefined);
      } catch (error) {
        const reason = describeErrorCode(error);
        await this.setWakeRecord(key, {
          scheduleKey: schedule.scheduleKey,
          scheduleId: schedule.scheduleId,
          projectAlias: schedule.projectAlias,
          sessionId: schedule.sessionId,
          occurrence,
          state: "failed",
          wakeStartedAt: new Date(now).toISOString(),
          updatedAt: new Date().toISOString(),
          failureReason: reason,
          attempts: attemptNumber,
        });
        if (!this.stopped && alertsAttempted < this.maxAlertsPerTick) {
          alertsAttempted += 1;
          await this.alerts.send({
            key: `wake_failed:${schedule.scheduleKey}:${occurrence}`,
            kind: "wake_failed",
            title: "定时任务唤醒失败",
            text: [
              `项目 ${schedule.projectAlias} 的定时任务 ${schedule.scheduleId} 在预唤醒时未能恢复原会话 (${reason}).`,
              "Hub 未调用手动执行, 也不会重放执行结果不明的业务; 本次周期保持未唤醒.",
            ].join("\n"),
          });
        }
      } finally {
        this.inFlightWakeKeys.delete(key);
      }
    }
  }

  /**
   * 检测运行中的原生定时任务失去存活 owner 的情况, 仅告警不重放也不修改任务文件.
   *
   * 用于 Hub 未重启但 worker 异常退出或休眠恢复后发现 owner 消失的场景.
   *
   * @param now 当前毫秒时间.
   * @returns 检测与告警完成后正常结束.
   */
  private async detectInterruptedSchedules(now: number, discovery: ScheduleDiscoveryResult): Promise<void> {
    if (!discovery.schedules.some((schedule) => schedule.activeRunId || schedule.hasUnfinishedRun)) {
      return;
    }
    const state = await this.store.read();
    const nowIso = new Date(now).toISOString();
    const wakeUpdates: Record<string, LifecycleWakeRecord> = {};
    let alertsAttempted = 0;
    for (const schedule of discovery.schedules) {
      if (!schedule.activeRunId && !schedule.hasUnfinishedRun) {
        continue;
      }
      const liveOwner = await this.findAvailableOwner(schedule.sessionId);
      if (liveOwner) {
        continue;
      }
      for (const [key, wake] of Object.entries(state.wakes)) {
        if (
          wake.scheduleKey === schedule.scheduleKey &&
          (wake.state === "woken" || wake.state === "waking")
        ) {
          wakeUpdates[key] = {
            ...wake,
            state: "interrupted",
            failureReason: "scheduled_task_interrupted",
            updatedAt: nowIso,
          };
        }
      }
      const target = schedule.activeRunId ??
        schedule.runs.find((run) => run.state === "running")?.id ??
        schedule.nextRunAt ??
        "unknown";
      const alertKey = `schedule_interrupted:${schedule.scheduleKey}:${target}`;
      const existingAlert = state.alerts[alertKey];
      const duplicate = Boolean(
        existingAlert &&
        now - Date.parse(existingAlert.sentAt) < ALERT_DEDUPE_WINDOW_MS,
      );
      if (duplicate || alertsAttempted >= this.maxAlertsPerTick) {
        continue;
      }
      alertsAttempted += 1;
      await this.alerts.send({
        key: alertKey,
        kind: "task_interrupted",
        title: "定时任务可能中断",
        text: [
          `项目 ${schedule.projectAlias} 的定时任务 ${schedule.scheduleId} 存在未确认完成的运行记录, 且当前没有存活会话持有它.`,
          "Hub 不会自动重放或中断其他进程; 请到对应会话检查结果.",
        ].join("\n"),
      });
    }
    if (Object.keys(wakeUpdates).length > 0) {
      await this.store.update((current) => ({
        ...current,
        wakes: {
          ...current.wakes,
          ...wakeUpdates,
        },
      }));
    }
  }

  /**
   * 扫描空闲后台 worker 并在满足真实空闲条件后安全释放.
   *
   * @param now 当前毫秒时间.
   * @param config 已校验配置.
   * @returns 本轮释放检查完成后正常结束.
   */
  private async releaseIdleWorkers(now: number, config: ManagerConfiguration, discovery: ScheduleDiscoveryResult): Promise<void> {
    const { leadMs, idleMs } = this.runtimeSettings(config);
    if (idleMs <= 0) {
      return;
    }
    const snapshot = await this.options.registry.readSnapshot();
    const state = await this.store.read();
    const candidates = idleCandidates(snapshot);
    const subagents = this.batchSubagents(snapshot);
    let releases = 0;
    for (const instance of candidates) {
      if (this.stopped || releases >= this.maxReleasesPerTick) {
        break;
      }
      if (this.inFlightReleaseInstances.has(instance.instanceId)) {
        continue;
      }
      const session = snapshot.sessions[instance.sessionId];
      if (!session) {
        if (state.instanceOrigins[instance.instanceId]) {
          await this.store.update((current) => removeOrigin(current, instance.instanceId));
        }
        continue;
      }
      const result = await this.tryReleaseCandidate({
        snapshot,
        session,
        instance,
        origin: state.instanceOrigins[instance.instanceId],
        schedules: discovery.schedules,
        issues: discovery.issues,
        now,
        leadMs,
        idleMs,
        quietMs: this.quietMs,
        mode: "idle",
        subagents,
      });
      if (result.released) releases++;
    }
  }

  /** 仅在存在合格候选时扫描一次. 串行区复核不使用这份快照. */
  private batchSubagents(snapshot: RegistrySnapshot) {
    let pending: ReturnType<typeof readSubagentActivity> | undefined;
    return () => pending ??= readSubagentActivity(Object.values(snapshot.sessions), this.quietMs);
  }

  /**
   * 对外层候选做快速预检, 再在 BackgroundWorkerManager 的 per-session 串行区内复核并释放.
   *
   * @param context 候选与阈值上下文.
   * @returns 是否释放及未释放原因.
   */
  private async tryReleaseCandidate(context: ReleaseContext): Promise<{ released: boolean; reason: string }> {
    const instanceId = context.instance.instanceId;
    if (this.inFlightReleaseInstances.has(instanceId)) {
      return { released: false, reason: "release_in_flight" };
    }
    this.inFlightReleaseInstances.add(instanceId);
    try {
      const preliminary = await this.evaluateReleaseCandidate(context);
      if (!preliminary.eligible) {
        return { released: false, reason: preliminary.reason };
      }
      const sessionId = context.session.sessionId;
      const result = await this.options.backgroundWorkers.releaseIdleIfEligible(
        sessionId,
        instanceId,
        async (activity) => {
          const now = this.now();
          const freshSnapshot = await this.options.registry.readSnapshot();
          const freshInstance = freshSnapshot.instances[instanceId];
          const freshSession = freshSnapshot.sessions[sessionId];
          if (!freshInstance || !freshSession || freshInstance.sessionId !== sessionId) {
            return { eligible: false, reason: "instance_changed" };
          }
          const freshDiscovery = await this.loadDiscovery(now);
          const freshState = await this.store.read();
          const config = await this.loadConfig();
          const { leadMs, idleMs } = this.runtimeSettings(config);
          return this.evaluateReleaseCandidate({
            snapshot: freshSnapshot,
            session: freshSession,
            instance: freshInstance,
            origin: freshState.instanceOrigins[instanceId],
            schedules: freshDiscovery.schedules,
            issues: freshDiscovery.issues,
            now,
            leadMs,
            idleMs,
            quietMs: this.quietMs,
            mode: context.mode,
            activity,
          });
        },
      );
      if (result.released) {
        await this.store.update((current) => removeOrigin(current, instanceId));
      }
      return { released: result.released, reason: result.reason ?? (result.released ? "released" : "not_released") };
    } catch {
      return { released: false, reason: "release_error" };
    } finally {
      this.inFlightReleaseInstances.delete(instanceId);
    }
  }

  /**
   * 评估后台 worker 是否可安全释放, 检查 UI/路由/落盘/队列/审核/定时/异步交接与真实空闲时间.
   *
   * @param context 候选与阈值上下文.
   * @returns 是否可释放及原因.
   */
  private async evaluateReleaseCandidate(
    context: ReleaseContext,
  ): Promise<{ eligible: boolean; reason: string }> {
    const { snapshot, session, instance, origin, schedules, issues, now, leadMs, idleMs, quietMs } = context;
    if (instance.mode !== "background" || instance.state !== "idle") {
      return { eligible: false, reason: "worker_not_idle_background" };
    }
    if (snapshot.router.routerSessionId === session.sessionId) {
      return { eligible: false, reason: "router_entry_session" };
    }
    if (session.state === "pending" || !(await isPersistedRegularFile(session.sessionFile))) {
      return { eligible: false, reason: "session_not_persisted" };
    }
    if (
      Object.values(snapshot.instances).some((candidate) =>
        candidate.sessionId === session.sessionId &&
        candidate.mode === "ui" &&
        candidate.instanceId !== instance.instanceId &&
        candidate.state !== "stopping",
      )
    ) {
      return { eligible: false, reason: "ui_owner_present" };
    }
    if (issues.some((issue) => issue.projectAlias === session.projectAlias && isConcerningIssue(issue))) {
      return { eligible: false, reason: "schedule_scan_uncertain" };
    }
    const activity = context.activity ?? await this.options.backgroundWorkers.getWorkerActivity?.(
      session.sessionId,
      instance.instanceId,
    );
    if (!activity) {
      return { eligible: false, reason: "worker_not_managed" };
    }
    if (activity.workerState !== "idle") {
      return { eligible: false, reason: "worker_not_idle" };
    }
    const runtime = activity.runtime;
    if (!runtime) {
      return { eligible: false, reason: "runtime_unknown" };
    }
    if (runtime.isStreaming || runtime.isCompacting || runtime.pendingMessageCount > 0) {
      return { eligible: false, reason: "pi_not_idle" };
    }
    const routeIds = Object.entries(snapshot.routes)
      .filter(([, route]) => route.sessionId === session.sessionId)
      .map(([routeId]) => routeId);
    if (routeIds.length > 0) {
      return { eligible: false, reason: "bound_route" };
    }
    if (this.options.queue && snapshot.router.defaultTargetSessionId === session.sessionId) {
      for (const routeId of Object.keys(snapshot.routes)) {
        try {
          const items = await this.options.queue.list(routeId);
          if (items.some((item) => ACTIVE_QUEUE_STATES.has(item.state))) {
            return { eligible: false, reason: "queue_pending" };
          }
        } catch {
          return { eligible: false, reason: "queue_unknown" };
        }
      }
    }
    if (this.options.reviews) {
      try {
        if (await this.options.reviews.hasPendingOrActiveContinuation(session.sessionId)) {
          return { eligible: false, reason: "review_continuation_pending" };
        }
      } catch {
        return { eligible: false, reason: "review_state_unknown" };
      }
    }
    const sessionSchedules = schedules.filter((schedule) => schedule.sessionId === session.sessionId);
    for (const schedule of sessionSchedules) {
      if (schedule.activeRunId || schedule.hasUnfinishedRun) {
        return { eligible: false, reason: "schedule_active_run" };
      }
      if (!schedule.historyReadable) {
        return { eligible: false, reason: "schedule_history_unknown" };
      }
      if (
        !schedule.paused &&
        schedule.nextRunAtMs !== undefined &&
        schedule.nextRunAtMs <= now + leadMs
      ) {
        return { eligible: false, reason: "schedule_near_trigger" };
      }
    }
    let completionMs: number | undefined;
    if (origin) {
      const schedule = schedules.find((candidate) => candidate.scheduleKey === origin.scheduleKey);
      if (!schedule) {
        return { eligible: false, reason: "origin_schedule_missing" };
      }
      if (schedule.sessionId !== session.sessionId) {
        return { eligible: false, reason: "origin_session_mismatch" };
      }
      const completion = occurrenceCompletion(schedule, origin.occurrence);
      if (completion.kind !== "terminal") {
        return { eligible: false, reason: completion.reason };
      }
      completionMs = completion.completedAtMs;
    }
    const sessionActivityMs = parseTime(session.lastActivityAt);
    const activityTimes: number[] = [];
    for (const value of [
      parseTime(instance.heartbeatAt),
      sessionActivityMs,
      activity.lastAgentActivityAt,
      parseTime(origin?.wokenAt),
      completionMs,
    ]) {
      if (value !== undefined && Number.isFinite(value)) {
        activityTimes.push(value);
      }
    }
    if (activityTimes.length === 0) {
      return { eligible: false, reason: "activity_unknown" };
    }
    const lastActivityMs = Math.max(...activityTimes);
    const idleFor = now - lastActivityMs;
    if (origin && idleFor < quietMs) {
      return { eligible: false, reason: "async_handoff_quiet_window" };
    }
    const activityAfterCompletion = completionMs !== undefined && (
      (sessionActivityMs !== undefined && sessionActivityMs > completionMs + 2000) ||
      (activity.lastAgentActivityAt !== undefined && activity.lastAgentActivityAt > completionMs + 2000)
    );
    const timerCompleted = Boolean(origin) && completionMs !== undefined && !activityAfterCompletion;
    // 独立任务不加载原生调度扩展. 正常回收留出一轮交接时间, 满载时完成双重空闲核查即可优先释放.
    const taskFinished = !origin && completedTask(snapshot, instance) &&
      sessionActivityMs !== undefined && (activity.lastAgentActivityAt ?? 0) <= sessionActivityMs &&
      idleFor >= (context.mode === "capacity" ? 0 : TASK_RELEASE_DELAY_MS);
    const idleSatisfied = idleFor >= idleMs;
    if (!idleSatisfied && !timerCompleted && !taskFinished) {
      return {
        eligible: false,
        reason: origin ? "other_work_after_task" : "idle_not_reached",
      };
    }
    const agents = await (context.subagents?.() ?? readSubagentActivity([session], quietMs));
    const protection = agents.protectedSessions.get(session.sessionId);
    if (protection || agents.uncertain) {
      return { eligible: false, reason: protection ?? "subagent_unknown" };
    }
    return { eligible: true, reason: "eligible" };
  }

  /**
   * 记录一条 wake 状态且保留其它字段.
   *
   * @param key wake 记录键.
   * @param record 新记录.
   * @returns 无返回值.
   */
  private async setWakeRecord(key: string, record: LifecycleWakeRecord): Promise<void> {
    await this.store.update((current) => ({
      ...current,
      wakes: {
        ...current.wakes,
        [key]: record,
      },
    }));
  }

  private async markWakeInterruptedWithoutAlert(
    key: string,
    schedule: DiscoveredSchedule,
    occurrence: string,
    reason: string,
  ): Promise<void> {
    const record = (await this.store.read()).wakes[key];
    await this.setWakeRecord(key, {
      scheduleKey: schedule.scheduleKey,
      scheduleId: schedule.scheduleId,
      projectAlias: schedule.projectAlias,
      sessionId: schedule.sessionId,
      occurrence,
      state: "interrupted",
      wakeStartedAt: record?.wakeStartedAt ?? new Date(this.now()).toISOString(),
      updatedAt: new Date(this.now()).toISOString(),
      failureReason: reason,
      ...(record?.instanceId ? { instanceId: record.instanceId } : {}),
      ...(record?.reusedOwner !== undefined ? { reusedOwner: record.reusedOwner } : {}),
      ...(record?.attempts !== undefined ? { attempts: record.attempts } : {}),
    });
  }

  private async findAvailableOwner(sessionId: string): Promise<WorkerInstanceRecord | undefined> {
    if (this.options.workerManager.getAvailableOwner) {
      const owner = await this.options.workerManager.getAvailableOwner(sessionId);
      if (owner) {
        return owner;
      }
    }
    const snapshot = await this.options.registry.readSnapshot();
    const candidates = [...Object.values(snapshot.instances)].reverse().filter((instance) =>
      instance.sessionId === sessionId &&
      instance.state !== "stale" &&
      instance.state !== "stopping",
    );
    if (this.options.backgroundWorkers.hasWorker) {
      return candidates.find((instance) =>
        instance.mode === "ui" || this.options.backgroundWorkers.hasWorker!(sessionId),
      );
    }
    return candidates[0];
  }

  private async loadConfig(): Promise<ManagerConfiguration> {
    return (await this.options.configStore.load()).config;
  }

  private async loadDiscovery(now: number) {
    return discoverSessionOnlySchedules({
      projectService: this.options.projectService,
      registry: this.options.registry,
      now,
    });
  }

  private runtimeSettings(config: ManagerConfiguration): { leadMs: number; idleMs: number } {
    return {
      leadMs: Math.max(0, config.runtime.scheduleWakeLeadMs ?? 2 * 60 * 1000),
      idleMs: Math.max(0, config.runtime.backgroundIdleReleaseMs ?? 30 * 60 * 1000),
    };
  }
}

function removeOrigin(
  snapshot: LifecycleStateSnapshot,
  instanceId: string,
): LifecycleStateSnapshot {
  if (!Object.hasOwn(snapshot.instanceOrigins, instanceId)) {
    return snapshot;
  }
  const instanceOrigins = { ...snapshot.instanceOrigins };
  delete instanceOrigins[instanceId];
  return { ...snapshot, instanceOrigins };
}

function isConcerningIssue(issue: ScheduleScanIssue): boolean {
  return !(
    // 该路径已核实不属于任何已登记会话, 不能让历史任务阻塞整个项目的回收.
    issue.reason === "owner_not_registered" ||
    issue.reason === "not_session_only" ||
    issue.reason === "paused" ||
    issue.reason === "completed" ||
    issue.reason === "project_not_authorized"
  );
}

function occurrenceCompletion(
  schedule: DiscoveredSchedule,
  occurrence: string,
): { kind: "terminal"; completedAtMs: number } | { kind: "pending" | "unknown"; reason: string } {
  if (schedule.activeRunId) {
    return { kind: "pending", reason: "schedule_active_run" };
  }
  if (schedule.hasUnfinishedRun) {
    return { kind: "pending", reason: "schedule_run_running" };
  }
  let run = schedule.runs.find((candidate) => candidate.plannedAt === occurrence);
  if (!run) {
    const occurrenceMs = Date.parse(occurrence);
    const nextMs = schedule.nextRunAtMs;
    if (Number.isFinite(occurrenceMs) && nextMs !== undefined && nextMs > occurrenceMs) {
      const catchUpRuns = schedule.runs
        .filter((candidate) => {
          const plannedMs = candidate.plannedAt ? Date.parse(candidate.plannedAt) : Number.NaN;
          return Number.isFinite(plannedMs) && plannedMs > occurrenceMs && TERMINAL_RUN_STATES.has(candidate.state);
        })
        .sort((left, right) => (Date.parse(right.plannedAt ?? "") - Date.parse(left.plannedAt ?? "")));
      run = catchUpRuns[0];
    }
  }
  if (run && TERMINAL_RUN_STATES.has(run.state)) {
    const completedAtMs = run.completedAt ? Date.parse(run.completedAt) : Number.NaN;
    if (!Number.isFinite(completedAtMs)) {
      return { kind: "unknown", reason: "occurrence_completion_time_unknown" };
    }
    return { kind: "terminal", completedAtMs };
  }
  if (run) {
    return { kind: "pending", reason: "schedule_occurrence_running" };
  }
  return { kind: "unknown", reason: "schedule_occurrence_unknown" };
}

function isOccurrenceConsideredPastComplete(schedule: DiscoveredSchedule, occurrence: string): boolean {
  if (schedule.activeRunId || schedule.hasUnfinishedRun) {
    return false;
  }
  if (schedule.nextRunAt === occurrence) {
    return false;
  }
  const nextMs = schedule.nextRunAtMs;
  const occurrenceMs = Date.parse(occurrence);
  return nextMs !== undefined && Number.isFinite(occurrenceMs) && nextMs > occurrenceMs;
}

async function isPersistedRegularFile(filePath: string): Promise<boolean> {
  try {
    if (typeof filePath !== "string" || !isAbsolute(filePath)) {
      return false;
    }
    const entryStat = await lstat(filePath);
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
      return false;
    }
    const real = await realpath(filePath);
    return normalizePath(real) === normalizePath(filePath);
  } catch {
    return false;
  }
}

function normalizePath(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseTime(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function describeErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.trim()) {
      return code.trim().slice(0, 80);
    }
  }
  if (error instanceof Error && error.name) {
    return error.name.slice(0, 80);
  }
  return "unknown_error";
}
