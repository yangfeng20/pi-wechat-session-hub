import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ConfigurationStore } from "../src/config/store.ts";
import { ProjectService } from "../src/projects/project-service.ts";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import { ManagerRegistry } from "../src/registry/manager-registry.ts";
import type {
  SessionIndexRecord,
  WorkerInstanceRecord,
  WorkerState,
} from "../src/registry/types.ts";
import {
  BackgroundLifecycleCoordinator,
  type LifecycleBackgroundWorkers,
  type LifecycleQueueReader,
  type LifecycleReviewGuard,
  type LifecycleWorkerManager,
} from "../src/lifecycle/background-lifecycle-coordinator.ts";
import type { DurableQueueItem } from "../src/gateway/durable-message-queue.ts";
import { LifecycleStore, wakeRecordKey } from "../src/lifecycle/lifecycle-state.ts";
import {
  discoverSessionOnlySchedules,
  type ScheduleScanIssue,
} from "../src/lifecycle/schedule-discovery.ts";
import type { PiRuntimeActivitySnapshot } from "../src/runtime/background-pi-worker.ts";
import {
  BackgroundWorkerManager,
  BackgroundWorkerManagerError,
} from "../src/runtime/background-worker-manager.ts";
import type { PiCliInvocation } from "../src/runtime/pi-cli.ts";
import { GatewayWorkerManager } from "../src/runtime/gateway-worker-manager.ts";
import {
  classifyProcessIdentity,
  isRecordedProcessAlive,
  probeProcessStartTimeMs,
} from "../src/system/process-liveness.ts";

const SESSION_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi-session-manager.mjs");
const LEGACY_RPC_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi-rpc.mjs");

const originalTempRoot = process.env.PI_SUBAGENTS_TEMP_ROOT;
test.afterEach(() => {
  if (originalTempRoot === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
  else process.env.PI_SUBAGENTS_TEMP_ROOT = originalTempRoot;
});

async function saveSubagent(fixture: LifecycleFixture, owner: string, state: string) {
  const directory = join(fixture.root, "async-subagent-runs", "child");
  await mkdir(directory, { recursive: true });
  const file = join(directory, "status.json");
  await writeFile(file, JSON.stringify({
    sessionId: owner, state, pid: process.pid, mode: "single", steps: [{ status: state }],
    ...(state === "complete" ? { endedAt: Date.now() - 120_000 } : {}),
  }));
  return file;
}

interface LifecycleFixture {
  root: string;
  projectRoot: string;
  projectPath: string;
  managerDirectory: string;
  sessionDirectory: string;
  configPath: string;
  configStore: ConfigurationStore;
  projectService: ProjectService;
  lease: GatewayLease;
  registry: ManagerRegistry;
  store: LifecycleStore;
  clock: { now: number };
}

interface AlertSinkRecord {
  title?: string;
  text: string;
  source?: string;
}

async function createFixture(): Promise<LifecycleFixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-wechat-lifecycle-")));
  process.env.PI_SUBAGENTS_TEMP_ROOT = root;
  const projectRoot = join(root, "projects");
  const projectPath = join(projectRoot, "demo");
  await mkdir(projectPath, { recursive: true });
  const configPath = join(root, "manager.json");
  const managerDirectory = join(root, "manager-data");
  const sessionDirectory = join(root, "pi-sessions");
  const configStore = new ConfigurationStore(configPath);
  await configStore.update((config) => ({
    ...config,
    allowedProjectRoots: [projectRoot],
  }));
  const projectService = new ProjectService(configStore);
  await projectService.add("demo", "测试项目", projectPath);
  const lease = await GatewayLease.acquire(managerDirectory);
  const registry = new ManagerRegistry(managerDirectory, lease);
  const store = new LifecycleStore(managerDirectory, lease);
  return {
    root,
    projectRoot,
    projectPath,
    managerDirectory,
    sessionDirectory,
    configPath,
    configStore,
    projectService,
    lease,
    registry,
    store,
    clock: { now: Date.now() },
  };
}

async function cleanupFixture(fixture: LifecycleFixture): Promise<void> {
  await fixture.lease.release().catch(() => undefined);
  await rm(fixture.root, { recursive: true, force: true });
}

async function createSessionFixture(
  fixture: LifecycleFixture,
  sessionId: string,
  options: {
    headerId?: string;
    headerCwd?: string;
    registryCwd?: string;
    state?: SessionIndexRecord["state"];
    mode?: SessionIndexRecord["mode"];
    lastActivityAt?: number;
  } = {},
): Promise<SessionIndexRecord> {
  const directory = join(fixture.root, "sessions");
  await mkdir(directory, { recursive: true });
  const sessionFile = join(directory, `${sessionId}.jsonl`);
  await writeFile(
    sessionFile,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: options.headerId ?? sessionId,
      timestamp: new Date(fixture.clock.now).toISOString(),
      cwd: options.headerCwd ?? fixture.projectPath,
    })}\n`,
    "utf8",
  );
  const session: SessionIndexRecord = {
    sessionId,
    sessionFile,
    cwd: options.registryCwd ?? fixture.projectPath,
    projectAlias: "demo",
    name: "定时测试会话",
    mode: options.mode ?? "background",
    state: options.state ?? "saved",
    lastActivityAt: new Date(options.lastActivityAt ?? fixture.clock.now - 60 * 60 * 1000).toISOString(),
  };
  await fixture.registry.upsertSession(session);
  return session;
}

async function writeScheduleFixture(
  fixture: LifecycleFixture,
  session: SessionIndexRecord,
  scheduleId: string,
  options: {
    id?: string;
    cwd?: string;
    paused?: boolean;
    sessionOnly?: boolean;
    catchUp?: "latest" | "none";
    ownerSessionFile?: string | null;
    nextRunAt?: string | null;
    trigger?: Record<string, unknown>;
    activeRunId?: string;
    runs?: Array<Record<string, unknown>>;
    historyRaw?: string;
    rawSchedule?: string;
  } = {},
): Promise<string> {
  const directory = join(fixture.projectPath, ".pi", "subagents", "schedules", scheduleId);
  await mkdir(directory, { recursive: true });
  const nowIso = new Date(fixture.clock.now).toISOString();
  const nextRunAt = options.nextRunAt === null
    ? undefined
    : options.nextRunAt ?? new Date(fixture.clock.now + 60_000).toISOString();
  const trigger = options.trigger ?? (
    nextRunAt
      ? {
          kind: "interval",
          every: "1h",
          everyMs: 3_600_000,
          anchorAt: nowIso,
          nextRunAt,
        }
      : {
          kind: "once",
          at: nowIso,
        }
  );
  const record = {
    schemaVersion: 1,
    id: options.id ?? scheduleId,
    name: "定时任务",
    cwd: options.cwd ?? fixture.projectPath,
    createdAt: nowIso,
    updatedAt: nowIso,
    paused: options.paused ?? false,
    overlap: "skip",
    catchUp: options.catchUp ?? "none",
    trigger,
    target: { workflowScript: "/tmp/workflow.md" },
    sessionOnly: options.sessionOnly ?? true,
    ...(options.ownerSessionFile === null
      ? {}
      : { ownerSessionFile: options.ownerSessionFile ?? session.sessionFile }),
    ...(options.activeRunId ? { activeRunId: options.activeRunId } : {}),
  };
  await writeFile(
    join(directory, "schedule.json"),
    options.rawSchedule ?? `${JSON.stringify(record)}\n`,
    "utf8",
  );
  if (options.historyRaw !== undefined) {
    await writeFile(join(directory, "history.json"), options.historyRaw, "utf8");
  } else if (options.runs !== undefined) {
    await writeFile(
      join(directory, "history.json"),
      `${JSON.stringify({ schemaVersion: 1, runs: options.runs })}\n`,
      "utf8",
    );
  }
  return directory;
}

class FakeGatewayWorkers implements LifecycleWorkerManager {
  readonly resumeCalls: Array<{ sessionId: string; mode?: string }> = [];
  readonly stopCalls: Array<{ sessionId: string; instanceId: string }> = [];
  resumeError?: { code: string };
  resumeHook?: (sessionId: string, mode?: string) => Promise<void>;
  private readonly owners = new Map<string, WorkerInstanceRecord>();
  private counter = 0;

  constructor(
    private readonly fixture: LifecycleFixture,
    private readonly createOwnerOnResume = true,
  ) {}

  async setOwner(sessionId: string, overrides: Partial<WorkerInstanceRecord> = {}): Promise<WorkerInstanceRecord> {
    const snapshot = await this.fixture.registry.readSnapshot();
    const session = snapshot.sessions[sessionId];
    if (!session) {
      throw new Error(`missing session ${sessionId}`);
    }
    const instanceId = overrides.instanceId ?? `existing-${++this.counter}`;
    const instance: WorkerInstanceRecord = {
      instanceId,
      pid: 30_000 + this.counter,
      processBirthId: `${30_000 + this.counter}:1`,
      sessionId,
      sessionFile: session.sessionFile,
      cwd: session.cwd,
      projectAlias: session.projectAlias,
      mode: session.mode,
      state: "idle",
      heartbeatAt: new Date(this.fixture.clock.now).toISOString(),
      ...overrides,
    };
    await this.fixture.registry.upsertInstance(instance);
    this.owners.set(sessionId, instance);
    return instance;
  }

  async removeOwner(sessionId: string): Promise<void> {
    const instance = this.owners.get(sessionId);
    if (!instance) {
      return;
    }
    await this.fixture.registry.removeInstance(instance.instanceId);
    this.owners.delete(sessionId);
    const snapshot = await this.fixture.registry.readSnapshot();
    const session = snapshot.sessions[sessionId];
    if (session) {
      await this.fixture.registry.upsertSession({ ...session, state: "saved" });
    }
  }

  async getAvailableOwner(sessionId: string): Promise<WorkerInstanceRecord | undefined> {
    const instance = this.owners.get(sessionId);
    if (!instance) {
      return undefined;
    }
    const snapshot = await this.fixture.registry.readSnapshot();
    return snapshot.instances[instance.instanceId];
  }

  async resume(sessionId: string, mode?: "background" | "ui"): Promise<SessionIndexRecord> {
    this.resumeCalls.push({ sessionId, ...(mode ? { mode } : {}) });
    if (this.resumeHook) {
      await this.resumeHook(sessionId, mode);
    }
    if (this.resumeError) {
      throw Object.assign(new Error("模拟恢复失败"), this.resumeError);
    }
    const snapshot = await this.fixture.registry.readSnapshot();
    const session = snapshot.sessions[sessionId];
    if (!session) {
      throw Object.assign(new Error("session_not_found"), { code: "session_not_found" });
    }
    if (this.createOwnerOnResume && !this.owners.has(sessionId)) {
      const instance = await this.setOwner(sessionId, {
        instanceId: `woken-${++this.counter}`,
        mode: mode ?? "background",
      });
      await this.fixture.registry.upsertSession({
        ...session,
        mode: instance.mode,
        state: "active",
        lastActivityAt: new Date(this.fixture.clock.now).toISOString(),
      });
    }
    const after = await this.fixture.registry.readSnapshot();
    return after.sessions[sessionId] ?? session;
  }

  async stopUncommittedWorker(sessionId: string, instanceId: string): Promise<boolean> {
    const instance = this.owners.get(sessionId);
    if (!instance || instance.instanceId !== instanceId) {
      return false;
    }
    this.stopCalls.push({ sessionId, instanceId });
    await this.removeOwner(sessionId);
    return true;
  }
}

interface FakeActivity {
  workerState: WorkerState;
  runtime?: PiRuntimeActivitySnapshot;
  lastAgentActivityAt?: number;
}

class FakeBackgroundWorkers implements LifecycleBackgroundWorkers {
  readonly activities = new Map<string, FakeActivity>();
  readonly releaseCalls: Array<{ sessionId: string; instanceId: string }> = [];
  readonly guardDecisions: string[] = [];
  stopOwner?: (sessionId: string, instanceId: string) => Promise<boolean>;

  constructor(private readonly fixture: LifecycleFixture) {}

  setActivity(sessionId: string, activity: FakeActivity): void {
    this.activities.set(sessionId, activity);
  }

  hasWorker(): boolean {
    return false;
  }

  async getWorkerActivity(
    sessionId: string,
    instanceId?: string,
  ): Promise<{ workerState: WorkerState; runtime?: PiRuntimeActivitySnapshot; lastAgentActivityAt?: number } | undefined> {
    const snapshot = await this.fixture.registry.readSnapshot();
    if (instanceId) {
      const instance = snapshot.instances[instanceId];
      if (!instance || instance.sessionId !== sessionId) {
        return undefined;
      }
    }
    return this.activities.get(sessionId);
  }

  async releaseIdleIfEligible(
    sessionId: string,
    instanceId: string,
    guard: (context: {
      workerState: WorkerState;
      runtime: PiRuntimeActivitySnapshot;
      lastAgentActivityAt?: number;
    }) => Promise<{ eligible: boolean; reason: string }>,
  ): Promise<{ released: boolean; reason?: string }> {
    this.releaseCalls.push({ sessionId, instanceId });
    const snapshot = await this.fixture.registry.readSnapshot();
    const instance = snapshot.instances[instanceId];
    if (!instance) {
      return { released: false, reason: "instance_changed" };
    }
    const activity = this.activities.get(sessionId);
    if (!activity || !activity.runtime) {
      return { released: false, reason: "runtime_unknown" };
    }
    const decision = await guard({
      workerState: activity.workerState,
      runtime: activity.runtime,
      ...(activity.lastAgentActivityAt !== undefined
        ? { lastAgentActivityAt: activity.lastAgentActivityAt }
        : {}),
    });
    this.guardDecisions.push(decision.reason);
    if (!decision.eligible) {
      return { released: false, reason: decision.reason };
    }
    await this.fixture.registry.removeInstance(instanceId);
    const session = snapshot.sessions[sessionId];
    if (session) {
      await this.fixture.registry.upsertSession({
        ...session,
        state: "saved",
        lastActivityAt: new Date(this.fixture.clock.now).toISOString(),
      });
    }
    return { released: true };
  }

  async stopUncommittedWorker(sessionId: string, instanceId: string): Promise<boolean> {
    if (this.stopOwner) {
      return this.stopOwner(sessionId, instanceId);
    }
    return true;
  }
}

function createCoordinator(
  fixture: LifecycleFixture,
  gatewayWorkers: FakeGatewayWorkers,
  backgroundWorkers: FakeBackgroundWorkers,
  options: {
    queue?: LifecycleQueueReader;
    reviews?: LifecycleReviewGuard;
    alertSink?: { notify(input: { title?: string; text: string; source?: string }): Promise<unknown> };
    pollIntervalMs?: number;
    asyncHandoffQuietMs?: number;
    maxReleasesPerTick?: number;
  } = {},
): {
  coordinator: BackgroundLifecycleCoordinator;
  alerts: AlertSinkRecord[];
} {
  const alerts: AlertSinkRecord[] = [];
  const coordinator = new BackgroundLifecycleCoordinator({
    configStore: fixture.configStore,
    projectService: fixture.projectService,
    registry: fixture.registry,
    lease: fixture.lease,
    workerManager: gatewayWorkers,
    backgroundWorkers,
    store: fixture.store,
    now: () => fixture.clock.now,
    alertSink: options.alertSink ?? {
      async notify(input) {
        alerts.push({ ...(input.title ? { title: input.title } : {}), text: input.text, source: input.source });
        return { status: "sent" };
      },
    },
    pollIntervalMs: options.pollIntervalMs,
    asyncHandoffQuietMs: options.asyncHandoffQuietMs,
    ...(options.maxReleasesPerTick ? { maxReleasesPerTick: options.maxReleasesPerTick } : {}),
    ...(options.queue ? { queue: options.queue } : {}),
    ...(options.reviews ? { reviews: options.reviews } : {}),
  });
  return { coordinator, alerts };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

async function createBackgroundInstanceFixture(
  fixture: LifecycleFixture,
  session: SessionIndexRecord,
  options: {
    instanceId?: string;
    heartbeatAt?: number;
    state?: WorkerInstanceRecord["state"];
    mode?: WorkerInstanceRecord["mode"];
    saveSessionState?: SessionIndexRecord["state"];
    lastActivityAt?: number;
  } = {},
): Promise<WorkerInstanceRecord> {
  const instance: WorkerInstanceRecord = {
    instanceId: options.instanceId ?? `bg-${session.sessionId}`,
    pid: 50_000,
    processBirthId: "50000:1",
    sessionId: session.sessionId,
    sessionFile: session.sessionFile,
    cwd: session.cwd,
    projectAlias: session.projectAlias,
    mode: options.mode ?? "background",
    state: options.state ?? "idle",
    heartbeatAt: iso(options.heartbeatAt ?? fixture.clock.now - 31 * 60_000),
  };
  await fixture.registry.upsertInstance(instance);
  await fixture.registry.upsertSession({
    ...session,
    mode: instance.mode,
    state: options.saveSessionState ?? "active",
    lastActivityAt: iso(options.lastActivityAt ?? fixture.clock.now - 31 * 60_000),
  });
  return instance;
}

function idleRuntime(overrides: Partial<PiRuntimeActivitySnapshot> = {}): PiRuntimeActivitySnapshot {
  return {
    isStreaming: false,
    isCompacting: false,
    pendingMessageCount: 0,
    ...overrides,
  };
}

test("schedule 发现严格核对项目、cwd、owner 会话与真实文件并处理软链接/损坏/共享/暂停", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-valid");
    await writeScheduleFixture(fixture, session, "valid-1");
    await writeScheduleFixture(fixture, session, "paused-1", { paused: true });
    await writeScheduleFixture(fixture, session, "shared-1", { sessionOnly: false });
    await mkdir(join(fixture.root, "other"), { recursive: true });
    await writeScheduleFixture(fixture, session, "cwd-wrong", { cwd: join(fixture.root, "other") });
    await writeScheduleFixture(fixture, session, "owner-missing", {
      ownerSessionFile: join(fixture.root, "missing.jsonl"),
    });
    await writeScheduleFixture(fixture, session, "corrupt-1", { rawSchedule: "{not json" });
    await writeScheduleFixture(fixture, session, "id-wrong", { id: "other-id" });
    const terminalNext = iso(fixture.clock.now + 60_000);
    await writeScheduleFixture(fixture, session, "terminal-1", {
      nextRunAt: terminalNext,
      runs: [{
        id: "run-done",
        state: "completed",
        plannedAt: terminalNext,
        completedAt: iso(fixture.clock.now),
      }],
    });
    await writeScheduleFixture(fixture, session, "active-1", { activeRunId: "run-active" });
    const corruptSession = await createSessionFixture(fixture, "sess-corrupt", { headerId: "other-header" });
    await writeScheduleFixture(fixture, corruptSession, "owner-corrupt");

    const outside = join(fixture.root, "outside-schedule");
    await mkdir(outside, { recursive: true });
    let symlinkCreated = false;
    try {
      await symlink(
        outside,
        join(fixture.projectPath, ".pi", "subagents", "schedules", "link-1"),
        process.platform === "win32" ? "junction" : "dir",
      );
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const result = await discoverSessionOnlySchedules({
      projectService: fixture.projectService,
      registry: fixture.registry,
      now: fixture.clock.now,
    });
    const schedules = new Map(result.schedules.map((schedule) => [schedule.scheduleId, schedule]));
    assert.deepEqual([...schedules.keys()].sort(), ["active-1", "paused-1", "terminal-1", "valid-1"]);
    assert.equal(schedules.get("valid-1")?.sessionId, session.sessionId);
    assert.equal(
      (schedules.get("valid-1")?.ownerSessionFile ?? "").toLowerCase(),
      (await realpath(session.sessionFile)).toLowerCase(),
    );
    assert.equal(schedules.get("paused-1")?.paused, true);
    assert.equal(schedules.get("terminal-1")?.occurrenceTerminal, true);
    assert.equal(schedules.get("active-1")?.activeRunId, "run-active");
    assert.equal(schedules.get("active-1")?.hasUnfinishedRun, true);

    const issues = new Map<string, ScheduleScanIssue["reason"]>(
      result.issues.map((issue) => [issue.scheduleId ?? "", issue.reason]),
    );
    assert.equal(issues.get("shared-1"), "not_session_only");
    assert.equal(issues.get("cwd-wrong"), "cwd_mismatch");
    assert.equal(issues.get("owner-missing"), "owner_file_missing");
    assert.equal(issues.get("corrupt-1"), "corrupted");
    assert.equal(issues.get("id-wrong"), "invalid");
    assert.equal(issues.get("owner-corrupt"), "owner_corrupt");
    if (symlinkCreated) {
      assert.equal(issues.get("link-1"), "symlink");
    }
  } finally {
    await cleanupFixture(fixture);
  }
});

test("schedule 发现拒绝重复登记 owner、未授权项目与损坏 history", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-dup");
    await writeScheduleFixture(fixture, session, "ambiguous-1");
    await fixture.registry.upsertSession({
      sessionId: "sess-dup-2",
      sessionFile: session.sessionFile,
      cwd: fixture.projectPath,
      projectAlias: "demo",
      mode: "background",
      state: "saved",
      lastActivityAt: iso(fixture.clock.now),
    });
    const other = await createSessionFixture(fixture, "sess-history");
    await writeScheduleFixture(fixture, other, "history-bad", { historyRaw: "{broken" });
    const unauthorizedRoot = join(fixture.root, "unauthorized-project");
    const unauthorizedPath = join(unauthorizedRoot, ".pi", "subagents", "schedules", "rogue-1");
    await mkdir(unauthorizedPath, { recursive: true });

    const result = await discoverSessionOnlySchedules({
      projectService: fixture.projectService,
      registry: fixture.registry,
      now: fixture.clock.now,
    });
    const issues = new Map(result.issues.map((issue) => [issue.scheduleId ?? "", issue.reason]));
    assert.equal(issues.get("ambiguous-1"), "owner_ambiguous");
    assert.ok(!issues.has("rogue-1"));
    const historySchedule = result.schedules.find((schedule) => schedule.scheduleId === "history-bad");
    assert.ok(historySchedule);
    assert.equal(historySchedule.historyReadable, false);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("异常重启只提醒退出前仍在执行的任务, 去重且不拉起进程", async () => {
  const f = await createFixture();
  try {
    const session = await createSessionFixture(f, "lost");
    const instance = await createBackgroundInstanceFixture(f, session, {});
    const gateway = new FakeGatewayWorkers(f);
    const { coordinator, alerts } = createCoordinator(f, gateway, new FakeBackgroundWorkers(f));
    await coordinator.reportInterruptedWorkers([{ ...instance, state: "idle" }]);
    assert.equal(alerts.length, 0);
    await coordinator.reportInterruptedWorkers([{ ...instance, state: "running" }]);
    await coordinator.reportInterruptedWorkers([{ ...instance, state: "running" }]);
    assert.deepEqual(alerts.map(a => a.title), ["会话任务可能中断"]);
    assert.equal(gateway.resumeCalls.length, 0);
  } finally {
    await cleanupFixture(f);
  }
});

test("同会话存在过期 latest 时不借未来任务补跑, 暂停后下一周期可用", async () => {
  const f = await createFixture();
  try {
    const session = await createSessionFixture(f, "late");
    const old = iso(f.clock.now - 60_000);
    await writeScheduleFixture(f, session, "past", { nextRunAt: old, catchUp: "latest" });
    await writeScheduleFixture(f, session, "upcoming");
    const gateway = new FakeGatewayWorkers(f);
    const { coordinator, alerts } = createCoordinator(f, gateway, new FakeBackgroundWorkers(f));
    await coordinator.tick();
    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 0);
    assert.deepEqual(alerts.map(a => a.title), ["过期任务待确认"]);
    await writeScheduleFixture(f, session, "past", { nextRunAt: old, catchUp: "latest", paused: true });
    f.clock.now += 3600000;
    await writeScheduleFixture(f, session, "upcoming");
    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
  } finally {
    await cleanupFixture(f);
  }
});

test("关机跨周后按未来周期唤醒, 不改写过期记录, 不重放单次任务", async () => {
  const f = await createFixture();
  try {
    f.clock.now = Date.parse("2026-12-25T09:59:00Z");
    const old = "2026-12-11T10:00:00.000Z";
    const due = "2026-12-25T10:00:00.000Z";
    const triggers = {
      day: { kind: "calendar", every: "day", timezone: "Asia/Shanghai", at: "18:00", nextLocalDate: "2026-12-11" },
      week: { kind: "calendar", every: "week", on: ["fri"], timezone: "Asia/Shanghai", at: "18:00", nextLocalDate: "2026-12-11" },
      interval: { kind: "interval", every: "1h", everyMs: 3600000, anchorAt: old },
      once: { kind: "once", at: old },
    };
    const originals = new Map<string, string>();
    for (const [id, rule] of Object.entries(triggers)) {
      const session = await createSessionFixture(f, id);
      const dir = await writeScheduleFixture(f, session, id, { trigger: { ...rule, nextRunAt: old } });
      const file = join(dir, "schedule.json");
      originals.set(file, await readFile(file, "utf8"));
    }
    const gateway = new FakeGatewayWorkers(f);
    const { coordinator } = createCoordinator(f, gateway, new FakeBackgroundWorkers(f));
    await coordinator.reconcileOnStartup();
    await coordinator.tick();
    assert.deepEqual(gateway.resumeCalls.map(item => item.sessionId).sort(), ["day", "interval", "week"]);
    for (const wake of Object.values((await f.store.read()).wakes)) assert.equal(wake.occurrence, due);
    for (const [file, original] of originals) assert.equal(await readFile(file, "utf8"), original);
  } finally {
    await cleanupFixture(f);
  }
});

test("定时预唤醒只对临近且可核实的 sessionOnly schedule 恢复原会话, 复用在线 owner 且不重复", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-wake");
    await writeScheduleFixture(fixture, session, "valid-1");
    await writeScheduleFixture(fixture, session, "far-1", { nextRunAt: iso(fixture.clock.now + 5 * 60_000) });
    await writeScheduleFixture(fixture, session, "paused-1", { paused: true });
    await writeScheduleFixture(fixture, session, "completed-1", { nextRunAt: null });
    await writeScheduleFixture(fixture, session, "completed-run", {
      runs: [{
        id: "run-1",
        state: "completed",
        plannedAt: iso(fixture.clock.now + 60_000),
        completedAt: iso(fixture.clock.now),
      }],
    });
    await writeScheduleFixture(fixture, session, "shared-1", { sessionOnly: false });
    await writeScheduleFixture(fixture, session, "active-1", { activeRunId: "run-active" });
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background);

    await coordinator.tick();
    assert.deepEqual(gateway.resumeCalls, [{ sessionId: session.sessionId, mode: "background" }]);
    assert.equal(alerts.length, 0);
    const state = await fixture.store.read();
    const wake = state.wakes[wakeRecordKey("demo:valid-1", iso(fixture.clock.now + 60_000))];
    assert.equal(wake?.state, "woken");
    assert.equal(wake?.reusedOwner, false);
    assert.equal(wake?.instanceId, "woken-1");
    assert.equal(state.instanceOrigins["woken-1"]?.scheduleId, "valid-1");
    assert.equal(state.instanceOrigins["woken-1"]?.sessionId, session.sessionId);

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
    assert.equal((await fixture.store.read()).wakes[wakeRecordKey("demo:valid-1", iso(fixture.clock.now + 60_000))]?.state, "woken");
  } finally {
    await cleanupFixture(fixture);
  }
});

test("定时预唤醒复用在线 owner 且多 schedule 同会话不会重复恢复", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-online");
    const owner = await new FakeGatewayWorkers(fixture).setOwner(session.sessionId, { mode: "ui" });
    await writeScheduleFixture(fixture, session, "valid-a");
    await writeScheduleFixture(fixture, session, "valid-b");
    const gateway = new FakeGatewayWorkers(fixture);
    const existingGateway = gateway;
    // 用同一 owner 作为在线连接返回.
    gateway.getAvailableOwner = async (sessionId: string) => sessionId === session.sessionId ? owner : undefined;
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator } = createCoordinator(fixture, existingGateway, background);

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 0);
    const state = await fixture.store.read();
    for (const scheduleId of ["valid-a", "valid-b"]) {
      const wake = state.wakes[wakeRecordKey(`demo:${scheduleId}`, iso(fixture.clock.now + 60_000))];
      assert.equal(wake?.state, "woken");
      assert.equal(wake?.reusedOwner, true);
      assert.equal(wake?.instanceId, owner.instanceId);
    }
    assert.deepEqual(state.instanceOrigins, {});
  } finally {
    await cleanupFixture(fixture);
  }
});

test("scheduleWakeLeadMs 可配置并严格处理边界与活动 owner 批次限制", async () => {
  const fixture = await createFixture();
  try {
    await fixture.configStore.update((config) => ({
      ...config,
      runtime: { ...config.runtime, scheduleWakeLeadMs: 60_000 },
    }));
    const session = await createSessionFixture(fixture, "sess-lead");
    const occurrence = iso(fixture.clock.now + 90_000);
    await writeScheduleFixture(fixture, session, "lead-1", { nextRunAt: occurrence });
    await writeScheduleFixture(fixture, session, "far-1", { nextRunAt: iso(fixture.clock.now + 180_002) });
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator } = createCoordinator(fixture, gateway, background);

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 0);
    await fixture.configStore.update((config) => ({
      ...config,
      runtime: { ...config.runtime, scheduleWakeLeadMs: 120_000 },
    }));
    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
    assert.equal((await fixture.store.read()).wakes[wakeRecordKey("demo:lead-1", occurrence)]?.state, "woken");
  } finally {
    await cleanupFixture(fixture);
  }
});

test("同周期主动关闭抑制立即再唤醒, 未来周期仍可唤醒且暂停不唤醒", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-stop");
    const originalOccurrence = iso(fixture.clock.now + 60_000);
    await writeScheduleFixture(fixture, session, "stop-1", { nextRunAt: originalOccurrence });
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator } = createCoordinator(fixture, gateway, background);

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
    await coordinator.recordManualStop(session.sessionId);
    await gateway.removeOwner(session.sessionId);
    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
    let state = await fixture.store.read();
    assert.equal(state.wakes[wakeRecordKey("demo:stop-1", originalOccurrence)]?.state, "suppressed");

    const futureOccurrence = iso(fixture.clock.now + 90_000);
    await writeScheduleFixture(fixture, session, "stop-1", { nextRunAt: futureOccurrence });
    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 2);
    state = await fixture.store.read();
    assert.equal(state.wakes[wakeRecordKey("demo:stop-1", futureOccurrence)]?.state, "woken");

    await gateway.removeOwner(session.sessionId);
    const pausedOccurrence = iso(fixture.clock.now + 100_000);
    await writeScheduleFixture(fixture, session, "stop-1", { paused: true, nextRunAt: pausedOccurrence });
    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 2);
    assert.equal((await fixture.store.read()).wakes[wakeRecordKey("demo:stop-1", pausedOccurrence)], undefined);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("预唤醒失败只告警一次且同一周期不重试, 重启后不重复告警", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-fail");
    await writeScheduleFixture(fixture, session, "fail-1");
    const gateway = new FakeGatewayWorkers(fixture);
    gateway.resumeError = { code: "session_owned_by_other_process" };
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background);

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.title, "定时任务唤醒失败");
    assert.ok(alerts[0]?.text.includes("session_owned_by_other_process"));
    const wake = (await fixture.store.read()).wakes[wakeRecordKey("demo:fail-1", iso(fixture.clock.now + 60_000))];
    assert.equal(wake?.state, "failed");
    assert.equal(wake?.failureReason, "session_owned_by_other_process");

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
    assert.equal(alerts.length, 1);
    const restarted = createCoordinator(fixture, gateway, background);
    await restarted.coordinator.reconcileOnStartup();
    assert.equal(alerts.length, 1);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("关停或同周期手动关闭与预唤醒并发时不会留下启动后的 worker", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-race");
    await writeScheduleFixture(fixture, session, "race-1");
    const gateway = new FakeGatewayWorkers(fixture);
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolveGate) => {
      releaseResume = resolveGate;
    });
    let resumeEntered!: () => void;
    const entered = new Promise<void>((resolveEntered) => {
      resumeEntered = resolveEntered;
    });
    gateway.resumeHook = async () => {
      resumeEntered();
      await resumeGate;
    };
    const background = new FakeBackgroundWorkers(fixture);
    background.stopOwner = (sessionId, instanceId) => gateway.stopUncommittedWorker(sessionId, instanceId);
    const { coordinator } = createCoordinator(fixture, gateway, background);

    const tickPromise = coordinator.tick();
    await entered;
    assert.equal(gateway.resumeCalls.length, 1);
    const stopPromise = coordinator.stop();
    releaseResume();
    await Promise.all([tickPromise, stopPromise]);
    assert.equal(gateway.stopCalls.length, 1);
    assert.deepEqual((await fixture.registry.readSnapshot()).instances, {});
    const wake = (await fixture.store.read()).wakes[wakeRecordKey("demo:race-1", iso(fixture.clock.now + 60_000))];
    assert.equal(wake?.state, "interrupted");
    assert.equal(wake?.failureReason, "gateway_stopping");
    assert.deepEqual((await fixture.store.read()).instanceOrigins, {});

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("手动关闭在预唤醒恢复期间并发发生时回滚新 worker 并标记同周期抑制", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-manual-race");
    const occurrence = iso(fixture.clock.now + 60_000);
    await writeScheduleFixture(fixture, session, "manual-race-1", { nextRunAt: occurrence });
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    background.stopOwner = (sessionId, instanceId) => gateway.stopUncommittedWorker(sessionId, instanceId);
    const { coordinator } = createCoordinator(fixture, gateway, background);
    gateway.resumeHook = async () => {
      await coordinator.recordManualStop(session.sessionId);
    };

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
    assert.equal(gateway.stopCalls.length, 1);
    assert.deepEqual((await fixture.registry.readSnapshot()).instances, {});
    const state = await fixture.store.read();
    assert.equal(state.wakes[wakeRecordKey("demo:manual-race-1", occurrence)]?.state, "suppressed");
    assert.equal(state.suppressions["demo:manual-race-1"]?.occurrence, occurrence);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("重启核查只告警确有中断或未确认的唤醒, 不重放业务且去重", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-reconcile");
    const pastOccurrence = iso(fixture.clock.now - 60_000);
    await writeScheduleFixture(fixture, session, "recover-1", {
      nextRunAt: pastOccurrence,
      activeRunId: "run-active",
      runs: [{
        id: "run-active",
        state: "running",
        plannedAt: pastOccurrence,
      }],
    });
    const nowIso = iso(fixture.clock.now);
    await fixture.store.update((current) => ({
      ...current,
      wakes: {
        [wakeRecordKey("demo:recover-1", pastOccurrence)]: {
          scheduleKey: "demo:recover-1",
          scheduleId: "recover-1",
          projectAlias: "demo",
          sessionId: session.sessionId,
          occurrence: pastOccurrence,
          state: "woken",
          wakeStartedAt: iso(fixture.clock.now - 120_000),
          wokenAt: iso(fixture.clock.now - 120_000),
          updatedAt: iso(fixture.clock.now - 60_000),
          instanceId: "dead-instance",
          reusedOwner: false,
        },
      },
      instanceOrigins: {
        "dead-instance": {
          sessionId: session.sessionId,
          instanceId: "dead-instance",
          scheduleKey: "demo:recover-1",
          scheduleId: "recover-1",
          occurrence: pastOccurrence,
          wokenAt: iso(fixture.clock.now - 120_000),
        },
      },
    }));
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background);

    await coordinator.reconcileOnStartup();
    assert.equal(gateway.resumeCalls.length, 0);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.title, "定时任务可能中断");
    const state = await fixture.store.read();
    assert.equal(state.wakes[wakeRecordKey("demo:recover-1", pastOccurrence)]?.state, "interrupted");
    assert.equal(state.wakes[wakeRecordKey("demo:recover-1", pastOccurrence)]?.failureReason, "scheduled_task_interrupted");
    assert.deepEqual(state.instanceOrigins, {});
    assert.equal(state.alerts["schedule_interrupted:demo:recover-1:run-active"]?.kind, "task_interrupted");

    await coordinator.reconcileOnStartup();
    const restarted = createCoordinator(fixture, gateway, background);
    await restarted.coordinator.reconcileOnStartup();
    assert.equal(alerts.length, 1);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("重启核查发现未确认唤醒后只告警并允许未来周期重新预唤醒", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-future");
    const futureOccurrence = iso(fixture.clock.now + 60_000);
    await writeScheduleFixture(fixture, session, "future-1", { nextRunAt: futureOccurrence });
    await fixture.store.update((current) => ({
      ...current,
      wakes: {
        [wakeRecordKey("demo:future-1", futureOccurrence)]: {
          scheduleKey: "demo:future-1",
          scheduleId: "future-1",
          projectAlias: "demo",
          sessionId: session.sessionId,
          occurrence: futureOccurrence,
          state: "waking",
          wakeStartedAt: iso(fixture.clock.now - 30_000),
          updatedAt: iso(fixture.clock.now - 30_000),
        },
      },
    }));
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background);

    await coordinator.reconcileOnStartup();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.title, "定时唤醒未确认");
    assert.equal(gateway.resumeCalls.length, 0);
    assert.equal((await fixture.store.read()).wakes[wakeRecordKey("demo:future-1", futureOccurrence)]?.state, "interrupted");

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
    assert.equal((await fixture.store.read()).wakes[wakeRecordKey("demo:future-1", futureOccurrence)]?.state, "woken");
    assert.equal(alerts.length, 1);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("后台回收保护异步子代理, 串行复核能发现新启动的任务, 交接结束后可正常释放", async () => {
  const fixture = await createFixture();
  try {
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator } = createCoordinator(fixture, new FakeGatewayWorkers(fixture), background);
    const old = fixture.clock.now - 31 * 60_000;
    const session = await createSessionFixture(fixture, "parent", { lastActivityAt: old });
    const instance = await createBackgroundInstanceFixture(fixture, session, { heartbeatAt: old, lastActivityAt: old });
    background.setActivity(session.sessionId, { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old });
    const file = await saveSubagent(fixture, session.sessionFile, "running");
    await coordinator.tick();
    assert.equal(background.releaseCalls.length, 0);
    await saveSubagent(fixture, session.sessionId, "queued");
    await coordinator.tick();
    assert.equal(background.releaseCalls.length, 0);
    await writeFile(file, "{");
    await coordinator.tick();
    assert.equal(background.releaseCalls.length, 0);
    await writeFile(file, JSON.stringify({ state: "complete", sessionId: session.sessionId, endedAt: Date.now() }));
    await coordinator.tick();
    assert.equal(background.releaseCalls.length, 0);
    await saveSubagent(fixture, "other-session", "running");
    const index = join(fixture.root, "async-subagent-runs", ".active-runs");
    await mkdir(index);
    const marker = join(index, "starting");
    await writeFile(marker, "");
    await coordinator.tick();
    assert.equal(background.releaseCalls.length, 0);
    await rm(marker);
    const release = background.releaseIdleIfEligible.bind(background);
    background.releaseIdleIfEligible = async (...args) => {
      await saveSubagent(fixture, session.sessionId, "running");
      return release(...args);
    };
    await coordinator.tick();
    assert.equal(background.guardDecisions.at(-1), "subagent_active");
    assert.ok((await fixture.registry.readSnapshot()).instances[instance.instanceId]);
    background.releaseIdleIfEligible = release;
    await saveSubagent(fixture, session.sessionId, "complete");
    await coordinator.tick();
    assert.equal((await fixture.registry.readSnapshot()).instances[instance.instanceId], undefined);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("普通后台空闲 30 分钟才自动释放, 且 UI/路由入口/未落盘/队列/审核/异步活动/定时临近均保护", async () => {
  const fixture = await createFixture();
  try {
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const old = fixture.clock.now - 31 * 60_000;
    const queueItems = new Map<string, DurableQueueItem[]>();
    const queue: LifecycleQueueReader = {
      async list(routeId) {
        return queueItems.get(routeId) ?? [];
      },
    };
    const reviewPending = new Set<string>();
    const reviews: LifecycleReviewGuard = {
      async hasPendingOrActiveContinuation(sessionId) {
        return reviewPending.has(sessionId);
      },
    };
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background, {
      queue,
      reviews,
      maxReleasesPerTick: 30,
    });

    const setup = async (
      sessionId: string,
      options: {
        activity?: FakeActivity;
        saveState?: SessionIndexRecord["state"];
        heartbeatAt?: number;
        lastActivityAt?: number;
        mode?: SessionIndexRecord["mode"];
      } = {},
    ) => {
      const session = await createSessionFixture(fixture, sessionId, {
        ...(options.saveState ? { state: options.saveState } : {}),
        ...(options.lastActivityAt !== undefined ? { lastActivityAt: options.lastActivityAt } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
      });
      const instance = await createBackgroundInstanceFixture(fixture, session, {
        ...(options.heartbeatAt !== undefined ? { heartbeatAt: options.heartbeatAt } : {}),
        ...(options.saveState ? { saveSessionState: options.saveState } : {}),
        ...(options.lastActivityAt !== undefined ? { lastActivityAt: options.lastActivityAt } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
      });
      if (options.activity !== undefined) {
        background.setActivity(session.sessionId, options.activity);
      }
      return { session, instance };
    };

    const ok = await setup("ok-bg", {
      activity: { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    const recentNonHub = await setup("agent-recent", {
      activity: {
        workerState: "idle",
        runtime: idleRuntime(),
        lastAgentActivityAt: fixture.clock.now - 5 * 60_000,
      },
    });
    const idle29 = await setup("idle-29", {
      heartbeatAt: fixture.clock.now - 29 * 60_000,
      lastActivityAt: fixture.clock.now - 29 * 60_000,
      activity: {
        workerState: "idle",
        runtime: idleRuntime(),
        lastAgentActivityAt: fixture.clock.now - 29 * 60_000,
      },
    });
    const streaming = await setup("streaming", {
      activity: { workerState: "idle", runtime: idleRuntime({ isStreaming: true }), lastAgentActivityAt: old },
    });
    const compacting = await setup("compacting", {
      activity: { workerState: "idle", runtime: idleRuntime({ isCompacting: true }), lastAgentActivityAt: old },
    });
    const pending = await setup("pending-msg", {
      activity: { workerState: "idle", runtime: idleRuntime({ pendingMessageCount: 2 }), lastAgentActivityAt: old },
    });
    const runtimeUnknown = await setup("runtime-unknown", {
      activity: { workerState: "idle", lastAgentActivityAt: old },
    });
    const runningWorker = await setup("worker-running", {
      activity: { workerState: "running", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    const uiSession = await setup("ui-owner", {
      activity: { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    await fixture.registry.upsertInstance({
      instanceId: "ui-extra",
      pid: 60_000,
      processBirthId: "60000:1",
      sessionId: uiSession.session.sessionId,
      sessionFile: uiSession.session.sessionFile,
      cwd: uiSession.session.cwd,
      projectAlias: uiSession.session.projectAlias,
      mode: "ui",
      state: "idle",
      heartbeatAt: iso(fixture.clock.now - 60_000),
    });
    const routerSession = await setup("router-session", {
      activity: { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    await fixture.registry.setRouterState({
      mode: "smart",
      routerSessionId: routerSession.session.sessionId,
      updatedAt: iso(fixture.clock.now),
    });
    const queued = await setup("queued", {
      activity: { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    await fixture.registry.setRoute("wx:queue", {
      sessionId: queued.session.sessionId,
      workerInstanceId: queued.instance.instanceId,
      generation: 1,
      updatedAt: iso(fixture.clock.now),
    });
    queueItems.set("wx:queue", [{
      id: "q-1",
      messageId: "m-1",
      routeId: "wx:queue",
      text: "排队消息",
      receivedAt: iso(fixture.clock.now - 60_000),
      updatedAt: iso(fixture.clock.now - 60_000),
      state: "processing",
      attempts: 1,
    }]);
    const unrelated = join(fixture.root, "unregistered.jsonl");
    await writeFile(unrelated, "{}\n");
    await writeScheduleFixture(fixture, queued.session, "historical", { ownerSessionFile: unrelated, paused: true });
    const direct = await setup("direct", {
      activity: { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    await fixture.registry.setRoute("wx:direct", {
      sessionId: direct.session.sessionId, workerInstanceId: direct.instance.instanceId,
      generation: 1, updatedAt: iso(fixture.clock.now),
    });
    const reviewBlocked = await setup("review-blocked", {
      activity: { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    reviewPending.add(reviewBlocked.session.sessionId);
    const scheduleNear = await setup("schedule-near", {
      activity: { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    await writeScheduleFixture(fixture, scheduleNear.session, "near-1");
    const scheduleActive = await setup("schedule-active", {
      activity: { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    await writeScheduleFixture(fixture, scheduleActive.session, "active-release-1", {
      activeRunId: "run-release",
      nextRunAt: iso(fixture.clock.now + 3 * 60 * 60_000),
    });
    const schedulePaused = await setup("schedule-paused", {
      activity: { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old },
    });
    await writeScheduleFixture(fixture, schedulePaused.session, "paused-release-1", {
      paused: true,
      nextRunAt: iso(fixture.clock.now + 60_000),
    });
    const pendingSession = await createSessionFixture(fixture, "pending-session", { state: "pending" });
    const pendingInstance = await createBackgroundInstanceFixture(fixture, pendingSession, {
      heartbeatAt: old,
      lastActivityAt: old,
      saveSessionState: "pending",
    });
    background.setActivity(pendingSession.sessionId, {
      workerState: "idle",
      runtime: idleRuntime(),
      lastAgentActivityAt: old,
    });
    const missingFileSession = await createSessionFixture(fixture, "missing-file");
    const missingFileInstance = await createBackgroundInstanceFixture(fixture, missingFileSession, {
      heartbeatAt: old,
      lastActivityAt: old,
    });
    await rm(missingFileSession.sessionFile, { force: true });
    background.setActivity(missingFileSession.sessionId, {
      workerState: "idle",
      runtime: idleRuntime(),
      lastAgentActivityAt: old,
    });

    await coordinator.tick();
    const releasedSessions = background.releaseCalls.map((call) => call.sessionId).sort();
    assert.deepEqual(releasedSessions, ["ok-bg", "schedule-paused"]);
    const remaining = await fixture.registry.readSnapshot();
    assert.equal(remaining.instances[ok.instance.instanceId], undefined);
    assert.equal(remaining.sessions["ok-bg"]?.state, "saved");
    for (const entry of [recentNonHub, idle29, streaming, compacting, pending, runtimeUnknown, runningWorker, uiSession, routerSession, queued, direct, reviewBlocked, scheduleNear, scheduleActive]) {
      assert.ok(remaining.instances[entry.instance.instanceId], `${entry.session.sessionId} 不应被释放`);
    }
    assert.ok(remaining.instances[pendingInstance.instanceId]);
    assert.ok(remaining.instances[missingFileInstance.instanceId]);
    assert.ok(remaining.instances[uiSession.instance.instanceId]);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.title, "定时任务可能中断");

    // 29 分钟边界未到, 前进 1 分钟后满足 30 分钟才释放.
    fixture.clock.now += 60_000;
    await coordinator.tick();
    const afterBoundary = background.releaseCalls.map((call) => call.sessionId);
    assert.ok(afterBoundary.includes("idle-29"));
    assert.equal(alerts.length, 1);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("损坏 schedule 或不可读 history 让所属项目后台疑罪从有保留", async () => {
  const fixture = await createFixture();
  try {
    const projectPath = join(fixture.projectRoot, "demo2");
    await mkdir(projectPath, { recursive: true });
    await fixture.projectService.add("demo2", "项目二", projectPath);
    const session = await createSessionFixture(fixture, "sess-history-bad", {
      registryCwd: projectPath,
      headerCwd: projectPath,
    });
    await fixture.registry.upsertSession({ ...session, projectAlias: "demo2" });
    await writeScheduleFixture(fixture, { ...session, projectAlias: "demo2" }, "history-bad-release", {
      historyRaw: "{broken",
      cwd: projectPath,
    });
    const instance = await createBackgroundInstanceFixture(fixture, session, {
      heartbeatAt: fixture.clock.now - 31 * 60_000,
      lastActivityAt: fixture.clock.now - 31 * 60_000,
    });
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    background.setActivity(session.sessionId, {
      workerState: "idle",
      runtime: idleRuntime(),
      lastAgentActivityAt: fixture.clock.now - 31 * 60_000,
    });
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background);

    await coordinator.tick();
    assert.equal(background.releaseCalls.length, 0);
    assert.ok((await fixture.registry.readSnapshot()).instances[instance.instanceId]);
    assert.equal(alerts.length, 0);

    const corruptProjectPath = join(fixture.projectRoot, "demo3");
    await mkdir(corruptProjectPath, { recursive: true });
    await fixture.projectService.add("demo3", "项目三", corruptProjectPath);
    const corruptSession = await createSessionFixture(fixture, "sess-corrupt-project", {
      registryCwd: corruptProjectPath,
      headerCwd: corruptProjectPath,
    });
    await fixture.registry.upsertSession({ ...corruptSession, projectAlias: "demo3" });
    await writeScheduleFixture(fixture, { ...corruptSession, projectAlias: "demo3" }, "broken-project-schedule", {
      rawSchedule: "{broken",
      cwd: corruptProjectPath,
    });
    const corruptInstance = await createBackgroundInstanceFixture(fixture, corruptSession, {
      heartbeatAt: fixture.clock.now - 31 * 60_000,
      lastActivityAt: fixture.clock.now - 31 * 60_000,
    });
    background.setActivity(corruptSession.sessionId, {
      workerState: "idle",
      runtime: idleRuntime(),
      lastAgentActivityAt: fixture.clock.now - 31 * 60_000,
    });
    await coordinator.tick();
    assert.equal(background.releaseCalls.length, 0);
    assert.ok((await fixture.registry.readSnapshot()).instances[corruptInstance.instanceId]);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("仅定时拉起的实例在任务完整结束且无其它工作后释放, 异步交接窗口与活动保护不误回收", async () => {
  const fixture = await createFixture();
  try {
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background, {
      maxReleasesPerTick: 10,
    });
    const setup = async (sessionId: string, completionAt: number, userActivityAt?: number) => {
      const session = await createSessionFixture(fixture, sessionId, {
        lastActivityAt: userActivityAt ?? completionAt,
      });
      const instance = await createBackgroundInstanceFixture(fixture, session, {
        heartbeatAt: completionAt,
        lastActivityAt: userActivityAt ?? completionAt,
      });
      const previousOccurrence = iso(fixture.clock.now - 10 * 60_000);
      await writeScheduleFixture(fixture, session, `origin-${sessionId}`, {
        nextRunAt: iso(fixture.clock.now + 2 * 60 * 60_000),
        runs: [{
          id: `run-${sessionId}`,
          state: "completed",
          plannedAt: previousOccurrence,
          completedAt: iso(completionAt),
        }],
      });
      await fixture.store.update((current) => ({
        ...current,
        instanceOrigins: {
          ...current.instanceOrigins,
          [instance.instanceId]: {
            sessionId: session.sessionId,
            instanceId: instance.instanceId,
            scheduleKey: `demo:origin-${sessionId}`,
            scheduleId: `origin-${sessionId}`,
            occurrence: previousOccurrence,
            wokenAt: iso(fixture.clock.now - 20 * 60_000),
          },
        },
      }));
      background.setActivity(session.sessionId, {
        workerState: "idle",
        runtime: idleRuntime(),
        lastAgentActivityAt: userActivityAt ?? completionAt,
      });
      return { session, instance };
    };

    const done = await setup("timer-done", fixture.clock.now - 10 * 60_000);
    const justDone = await setup("timer-just-done", fixture.clock.now - 10_000);
    const userWorked = await setup(
      "timer-user-worked",
      fixture.clock.now - 20 * 60_000,
      fixture.clock.now - 5 * 60_000,
    );
    const missingSchedule = await createSessionFixture(fixture, "timer-missing-schedule");
    const missingInstance = await createBackgroundInstanceFixture(fixture, missingSchedule, {
      heartbeatAt: fixture.clock.now - 10 * 60_000,
      lastActivityAt: fixture.clock.now - 10 * 60_000,
    });
    await fixture.store.update((current) => ({
      ...current,
      instanceOrigins: {
        ...current.instanceOrigins,
        [missingInstance.instanceId]: {
          sessionId: missingSchedule.sessionId,
          instanceId: missingInstance.instanceId,
          scheduleKey: "demo:not-exist",
          scheduleId: "not-exist",
          occurrence: iso(fixture.clock.now - 10 * 60_000),
          wokenAt: iso(fixture.clock.now - 20 * 60_000),
        },
      },
    }));
    background.setActivity(missingSchedule.sessionId, {
      workerState: "idle",
      runtime: idleRuntime(),
      lastAgentActivityAt: fixture.clock.now - 10 * 60_000,
    });
    const unknownRun = await createSessionFixture(fixture, "timer-unknown-run");
    const unknownInstance = await createBackgroundInstanceFixture(fixture, unknownRun, {
      heartbeatAt: fixture.clock.now - 10 * 60_000,
      lastActivityAt: fixture.clock.now - 10 * 60_000,
    });
    const unknownOccurrence = iso(fixture.clock.now - 10 * 60_000);
    await writeScheduleFixture(fixture, unknownRun, "origin-unknown-run", {
      nextRunAt: iso(fixture.clock.now + 2 * 60 * 60_000),
      runs: [],
    });
    await fixture.store.update((current) => ({
      ...current,
      instanceOrigins: {
        ...current.instanceOrigins,
        [unknownInstance.instanceId]: {
          sessionId: unknownRun.sessionId,
          instanceId: unknownInstance.instanceId,
          scheduleKey: "demo:origin-unknown-run",
          scheduleId: "origin-unknown-run",
          occurrence: unknownOccurrence,
          wokenAt: iso(fixture.clock.now - 20 * 60_000),
        },
      },
    }));
    background.setActivity(unknownRun.sessionId, {
      workerState: "idle",
      runtime: idleRuntime(),
      lastAgentActivityAt: fixture.clock.now - 10 * 60_000,
    });

    await saveSubagent(fixture, done.session.sessionFile, "running");
    await coordinator.tick();
    assert.equal(background.releaseCalls.length, 0);
    await saveSubagent(fixture, done.session.sessionFile, "complete");
    await coordinator.tick();
    assert.deepEqual(background.releaseCalls.map((call) => call.sessionId), ["timer-done"]);
    const remaining = await fixture.registry.readSnapshot();
    assert.equal(remaining.instances[done.instance.instanceId], undefined);
    assert.ok(remaining.instances[justDone.instance.instanceId]);
    assert.ok(remaining.instances[userWorked.instance.instanceId]);
    assert.ok(remaining.instances[missingInstance.instanceId]);
    assert.ok(remaining.instances[unknownInstance.instanceId]);
    assert.equal((await fixture.store.read()).instanceOrigins[done.instance.instanceId], undefined);
    assert.equal(alerts.length, 0);

    fixture.clock.now += 60_000;
    await coordinator.tick();
    assert.ok(background.releaseCalls.some((call) => call.sessionId === "timer-just-done"));
    assert.ok(!background.releaseCalls.some((call) => call.sessionId === "timer-user-worked"));

    fixture.clock.now += 26 * 60_000;
    await coordinator.tick();
    assert.ok(background.releaseCalls.some((call) => call.sessionId === "timer-user-worked"));
  } finally {
    await cleanupFixture(fixture);
  }
});

async function readyTask(fixture: LifecycleFixture, background: FakeBackgroundWorkers, id: string, at: number) {
  const session = await createSessionFixture(fixture, id);
  const instance = await createBackgroundInstanceFixture(fixture, session, { heartbeatAt: at, lastActivityAt: at });
  await fixture.registry.upsertSession({
    ...session, state: "active", lastActivityAt: iso(at), taskProfile: { model: "demo/model", thinking: "high" },
    taskCompletion: { instanceId: instance.instanceId, at: iso(at) },
  });
  background.setActivity(id, { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: at });
  return instance;
}

test("独立任务成功收尾后 10 秒回收, 保护复用实例、当前目标、未结束续接与新活动", async () => {
  const fixture = await createFixture();
  try {
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator } = createCoordinator(fixture, new FakeGatewayWorkers(fixture), background, {
      reviews: { hasPendingOrActiveContinuation: async id => id === "approving" },
    });
    const at = fixture.clock.now;
    const ready = await readyTask(fixture, background, "done", at);
    await readyTask(fixture, background, "approving", at);
    await readyTask(fixture, background, "current", at);
    await readyTask(fixture, background, "busy", at);
    await readyTask(fixture, background, "recent", at);
    await readyTask(fixture, background, "resumed", at);
    await readyTask(fixture, background, "unconfirmed", at);
    const { sessions } = await fixture.registry.readSnapshot();
    await fixture.registry.upsertSession({ ...sessions.resumed, taskCompletion: { instanceId: "old", at: iso(at) } });
    await fixture.registry.upsertSession({ ...sessions.unconfirmed, taskCompletion: undefined });
    await fixture.registry.setRouterState({ mode: "smart", defaultTargetSessionId: "current", updatedAt: iso(at) });
    background.setActivity("busy", { workerState: "idle", runtime: idleRuntime({ pendingMessageCount: 1 }) });
    background.setActivity("recent", { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: at + 1 });
    fixture.clock.now = at + 9999;
    await coordinator.tick();
    assert.equal(background.releaseCalls.length, 0);
    fixture.clock.now++;
    await coordinator.tick();
    assert.deepEqual(background.releaseCalls.map(c => c.sessionId), ["done"]);
    const after = await fixture.registry.readSnapshot();
    assert.equal(after.instances[ready.instanceId], undefined);
    assert.equal(after.sessions.done.state, "saved");
    assert.equal(after.sessions.done.sessionFile, sessions.done.sessionFile);
    assert.equal(after.router.defaultTargetSessionId, "current");
  } finally {
    await cleanupFixture(fixture);
  }
});

test("满载时独立任务先于已空闲的普通会话释放, 即使尚未达到轮询阈值", async () => {
  const fixture = await createFixture();
  try {
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator, alerts } = createCoordinator(fixture, new FakeGatewayWorkers(fixture), background);
    const old = fixture.clock.now - 31 * 60_000;
    const normal = await createSessionFixture(fixture, "aaa");
    await createBackgroundInstanceFixture(fixture, normal);
    background.setActivity("aaa", { workerState: "idle", runtime: idleRuntime(), lastAgentActivityAt: old });
    await readyTask(fixture, background, "zzz", fixture.clock.now);
    await coordinator.reclaimCapacity({ activeCount: 2, maxWorkers: 2 });
    assert.deepEqual(background.releaseCalls.map(c => c.sessionId), ["zzz"]);
    assert.equal(alerts.length, 0);
    assert.equal((await fixture.registry.readSnapshot()).sessions.aaa.state, "active");
  } finally {
    await cleanupFixture(fixture);
  }
});

test("后台容量满载只回收安全候选, 无法回收时告警有界去重", async () => {
  const fixture = await createFixture();
  try {
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background, {
      maxReleasesPerTick: 10,
    });
    const old = fixture.clock.now - 10 * 60_000;
    const timerSession = await createSessionFixture(fixture, "capacity-timer");
    const timerInstance = await createBackgroundInstanceFixture(fixture, timerSession, {
      heartbeatAt: old,
      lastActivityAt: old,
    });
    const previousOccurrence = iso(fixture.clock.now - 10 * 60_000);
    await writeScheduleFixture(fixture, timerSession, "capacity-timer-schedule", {
      nextRunAt: iso(fixture.clock.now + 2 * 60 * 60_000),
      runs: [{
        id: "run-timer-complete",
        state: "failed_run",
        plannedAt: previousOccurrence,
        completedAt: iso(old),
      }],
    });
    await fixture.store.update((current) => ({
      ...current,
      instanceOrigins: {
        ...current.instanceOrigins,
        [timerInstance.instanceId]: {
          sessionId: timerSession.sessionId,
          instanceId: timerInstance.instanceId,
          scheduleKey: "demo:capacity-timer-schedule",
          scheduleId: "capacity-timer-schedule",
          occurrence: previousOccurrence,
          wokenAt: iso(fixture.clock.now - 20 * 60_000),
        },
      },
    }));
    background.setActivity(timerSession.sessionId, {
      workerState: "idle",
      runtime: idleRuntime(),
      lastAgentActivityAt: old,
    });

    await saveSubagent(fixture, timerSession.sessionId, "running");
    await coordinator.reclaimCapacity({ maxWorkers: 2, activeCount: 2 });
    assert.equal(background.releaseCalls.length, 0);
    assert.equal(alerts.pop()?.title, "后台会话容量已满");
    await saveSubagent(fixture, timerSession.sessionId, "complete");
    await coordinator.reclaimCapacity({ maxWorkers: 1, activeCount: 1 });
    assert.deepEqual(background.releaseCalls.map((call) => call.sessionId), ["capacity-timer"]);
    assert.equal(alerts.length, 0);

    const busySession = await createSessionFixture(fixture, "capacity-busy");
    const busyInstance = await createBackgroundInstanceFixture(fixture, busySession, {
      heartbeatAt: fixture.clock.now - 31 * 60_000,
      lastActivityAt: fixture.clock.now - 31 * 60_000,
    });
    background.setActivity(busySession.sessionId, {
      workerState: "idle",
      runtime: idleRuntime({ pendingMessageCount: 1 }),
      lastAgentActivityAt: fixture.clock.now - 31 * 60_000,
    });
    await coordinator.reclaimCapacity({ maxWorkers: 1, activeCount: 1 });
    assert.ok((await fixture.registry.readSnapshot()).instances[busyInstance.instanceId]);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.title, "后台会话容量已满");
    await coordinator.reclaimCapacity({ maxWorkers: 1, activeCount: 1 });
    assert.equal(alerts.length, 1);
  } finally {
    await cleanupFixture(fixture);
  }
});

function workerEnv(fixture: LifecycleFixture, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PI_CODING_AGENT_DIR: join(fixture.root, "pi-agent"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_PACKAGE_DIR: undefined,
    PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT: undefined,
    PI_CODING_AGENT: undefined,
    PI_MODEL: undefined,
    PI_PROVIDER: undefined,
    PI_SESSION_FILE: undefined,
    PI_SESSION_ID: undefined,
    ...extra,
  };
}

test("真实后台 worker 自动释放复核 get_state、实例身份与 per-session 串行, 不清默认目标和路由绑定", async () => {
  const fixture = await createFixture();
  const activityFile = join(fixture.root, "worker-activity.json");
  await writeFile(activityFile, JSON.stringify(idleRuntime()), "utf8");
  const workerManager = new BackgroundWorkerManager({
    projectService: fixture.projectService,
    registry: fixture.registry,
    invocation: { command: process.execPath, args: [SESSION_FIXTURE] },
    maxBackgroundWorkers: 2,
    sessionDirectory: fixture.sessionDirectory,
    env: workerEnv(fixture, { PI_FAKE_ACTIVITY_FILE: activityFile }),
    disableDiscoveredResources: true,
  });
  let sessionId: string | undefined;
  try {
    const created = await workerManager.startNew("demo", "自动释放测试");
    sessionId = created.sessionId;
    assert.equal(await workerManager.prompt(sessionId, "写入 transcript"), "测试回复: 写入 transcript");
    const snapshot = await fixture.registry.readSnapshot();
    const instance = Object.values(snapshot.instances).find((candidate) => candidate.sessionId === sessionId);
    assert.ok(instance);
    assert.ok(instance.processBirthId.startsWith(`${instance.pid}:`));

    await writeFile(activityFile, JSON.stringify(idleRuntime({ isStreaming: true })), "utf8");
    const streamingActivity = await workerManager.getWorkerActivity(sessionId, instance.instanceId);
    assert.equal(streamingActivity?.workerState, "idle");
    assert.equal(streamingActivity?.runtime?.isStreaming, true);
    assert.deepEqual(
      await workerManager.releaseIdleIfEligible(sessionId, instance.instanceId, async () => ({ eligible: true, reason: "guard_ok" })),
      { released: false, reason: "pi_not_idle" },
    );
    await writeFile(activityFile, JSON.stringify(idleRuntime({ isCompacting: true })), "utf8");
    assert.deepEqual(
      await workerManager.releaseIdleIfEligible(sessionId, instance.instanceId, async () => ({ eligible: true, reason: "guard_ok" })),
      { released: false, reason: "pi_not_idle" },
    );
    await writeFile(activityFile, JSON.stringify(idleRuntime({ pendingMessageCount: 1 })), "utf8");
    assert.deepEqual(
      await workerManager.releaseIdleIfEligible(sessionId, instance.instanceId, async () => ({ eligible: true, reason: "guard_ok" })),
      { released: false, reason: "pi_not_idle" },
    );
    await writeFile(activityFile, JSON.stringify(idleRuntime()), "utf8");
    assert.deepEqual(
      await workerManager.releaseIdleIfEligible(sessionId, "other-instance", async () => ({ eligible: true, reason: "guard_ok" })),
      { released: false, reason: "instance_changed" },
    );
    assert.deepEqual(
      await workerManager.releaseIdleIfEligible(sessionId, instance.instanceId, async () => ({ eligible: false, reason: "guard_rejected" })),
      { released: false, reason: "guard_rejected" },
    );
    assert.equal((await fixture.registry.readSnapshot()).instances[instance.instanceId]?.state, "idle");

    let reply: Promise<string> | undefined;
    const race = await workerManager.releaseIdleIfEligible(sessionId, instance.instanceId, async () => {
      reply = workerManager.prompt(created.sessionId, "回收检查期间到达");
      return { eligible: true, reason: "guard_ok" };
    });
    assert.equal(race.reason, "activity_changed");
    assert.equal(await reply, "测试回复: 回收检查期间到达");
    const now = new Date().toISOString();
    await fixture.registry.setRoute("wx:release", {
      sessionId,
      workerInstanceId: instance.instanceId,
      generation: 1,
      updatedAt: now,
    });
    await fixture.registry.setRouterState({
      mode: "smart",
      defaultTargetSessionId: sessionId,
      directSessionId: sessionId,
      updatedAt: now,
    });
    const outcomes = await Promise.all([
      workerManager.releaseIdleIfEligible(sessionId, instance.instanceId, async () => ({ eligible: true, reason: "guard_ok" })),
      workerManager.releaseIdleIfEligible(sessionId, instance.instanceId, async () => ({ eligible: true, reason: "guard_ok" })),
    ]);
    assert.equal(outcomes.filter((outcome) => outcome.released).length, 1);
    const rejected = outcomes.find((outcome) => !outcome.released);
    assert.ok(rejected);
    assert.ok(["instance_changed", "session_operation_pending"].includes(rejected.reason ?? ""));
    const after = await fixture.registry.readSnapshot();
    assert.deepEqual(after.instances, {});
    assert.equal(after.sessions[sessionId]?.state, "saved");
    assert.equal(after.routes["wx:release"]?.sessionId, sessionId);
    assert.equal(after.router.defaultTargetSessionId, sessionId);
    const events = await readFile(join(fixture.managerDirectory, "events.jsonl"), "utf8");
    assert.equal(events.split("\"worker.auto_released\"").length - 1, 1);
    assert.equal(events.includes("\"worker.stopped\""), false);
    const uncommitted = await workerManager.startNew("demo", "待回滚");
    const uncommittedInstance = Object.values((await fixture.registry.readSnapshot()).instances)
      .find((candidate) => candidate.sessionId === uncommitted.sessionId);
    assert.ok(uncommittedInstance);
    assert.equal(await workerManager.stopUncommittedWorker(uncommitted.sessionId, "other-instance"), false);
    assert.equal(await workerManager.stopUncommittedWorker(uncommitted.sessionId, uncommittedInstance.instanceId), true);
    assert.deepEqual((await fixture.registry.readSnapshot()).instances, {});
    const eventsAfterAbort = await readFile(join(fixture.managerDirectory, "events.jsonl"), "utf8");
    assert.equal(eventsAfterAbort.split("\"worker.wake_aborted\"").length - 1, 1);
  } finally {
    if (sessionId) {
      await workerManager.stop(sessionId).catch(() => undefined);
    }
    await workerManager.stopAll().catch(() => undefined);
    await cleanupFixture(fixture);
  }
});

test("真实后台 worker 记录非 Hub 发起的 agent 生命周期活动并读取严格 get_state", async () => {
  const fixture = await createFixture();
  const workerManager = new BackgroundWorkerManager({
    projectService: fixture.projectService,
    registry: fixture.registry,
    invocation: { command: process.execPath, args: [SESSION_FIXTURE] },
    maxBackgroundWorkers: 2,
    sessionDirectory: fixture.sessionDirectory,
    env: workerEnv(fixture, { PI_FAKE_AGENT_ON_GET_STATE: "1" }),
    disableDiscoveredResources: true,
  });
  let sessionId: string | undefined;
  try {
    const created = await workerManager.startNew("demo", "原生活动测试");
    sessionId = created.sessionId;
    const snapshot = await fixture.registry.readSnapshot();
    const instance = Object.values(snapshot.instances).find((candidate) => candidate.sessionId === sessionId);
    assert.ok(instance);
    const before = Date.now();
    const first = await workerManager.getWorkerActivity(sessionId, instance.instanceId);
    assert.equal(first?.runtime?.isCompacting, false);
    await new Promise((resolveWait) => setTimeout(resolveWait, 30));
    const second = await workerManager.getWorkerActivity(sessionId, instance.instanceId);
    assert.ok(second?.lastAgentActivityAt !== undefined);
    assert.ok(second.lastAgentActivityAt >= before - 1000);
    assert.equal(second.runtime?.isStreaming, false);
    assert.equal(second.runtime?.pendingMessageCount, 0);
    const result = await workerManager.releaseIdleIfEligible(sessionId, instance.instanceId,
      async () => ({ eligible: true, reason: "guard_ok" }));
    assert.equal(result.reason, "activity_changed");
  } finally {
    if (sessionId) {
      await workerManager.stop(sessionId).catch(() => undefined);
    }
    await workerManager.stopAll().catch(() => undefined);
    await cleanupFixture(fixture);
  }
});

test("get_state 缺少严格活动字段时按不确定保留 worker", async () => {
  const fixture = await createFixture();
  const workerManager = new BackgroundWorkerManager({
    projectService: fixture.projectService,
    registry: fixture.registry,
    invocation: { command: process.execPath, args: [LEGACY_RPC_FIXTURE] },
    maxBackgroundWorkers: 1,
    sessionDirectory: fixture.sessionDirectory,
    env: workerEnv(fixture),
    disableDiscoveredResources: true,
  });
  let sessionId: string | undefined;
  try {
    const created = await workerManager.startNew("demo");
    sessionId = created.sessionId;
    const snapshot = await fixture.registry.readSnapshot();
    const instance = Object.values(snapshot.instances).find((candidate) => candidate.sessionId === sessionId);
    assert.ok(instance);
    const activity = await workerManager.getWorkerActivity(sessionId, instance.instanceId);
    assert.equal(activity?.workerState, "idle");
    assert.equal(activity?.runtime, undefined);
    assert.deepEqual(
      await workerManager.releaseIdleIfEligible(sessionId, instance.instanceId, async () => ({ eligible: true, reason: "guard_ok" })),
      { released: false, reason: "runtime_unknown" },
    );
    assert.ok((await fixture.registry.readSnapshot()).instances[instance.instanceId]);
  } finally {
    if (sessionId) {
      await workerManager.stop(sessionId).catch(() => undefined);
    }
    await workerManager.stopAll().catch(() => undefined);
    await cleanupFixture(fixture);
  }
});

test("真实后台容量对 new 与 resume 统一触发安全回收, 无法回收时失败且不挤掉会话", async () => {
  const fixture = await createFixture();
  const workerManager = new BackgroundWorkerManager({
    projectService: fixture.projectService,
    registry: fixture.registry,
    invocation: { command: process.execPath, args: [SESSION_FIXTURE] },
    maxBackgroundWorkers: 1,
    sessionDirectory: fixture.sessionDirectory,
    env: workerEnv(fixture),
    disableDiscoveredResources: true,
  });
  const gateway = new GatewayWorkerManager(workerManager, {} as never, fixture.registry);
  try {
    const calls: Array<{ maxWorkers: number; activeCount: number }> = [];
    workerManager.setCapacityReclaimer(async (context) => {
      calls.push(context);
    });
    const first = await gateway.startNew("demo", "容量 A");
    const firstInstance = Object.values((await fixture.registry.readSnapshot()).instances)
      .find((instance) => instance.sessionId === first.sessionId);
    assert.ok(firstInstance);
    await createSessionFixture(fixture, "saved-b");

    await assert.rejects(
      gateway.resume("saved-b"),
      (error: unknown) => error instanceof BackgroundWorkerManagerError && error.code === "max_background_workers",
    );
    assert.deepEqual(calls, [{ maxWorkers: 1, activeCount: 1 }]);
    await assert.rejects(
      gateway.startNew("demo", "容量 C"),
      (error: unknown) => error instanceof BackgroundWorkerManagerError && error.code === "max_background_workers",
    );
    assert.equal(calls.length, 2);
    assert.ok((await fixture.registry.readSnapshot()).instances[firstInstance.instanceId]);

    let releasedDuringReclaim = 0;
    workerManager.setCapacityReclaimer(async (context) => {
      calls.push(context);
      const snapshot = await fixture.registry.readSnapshot();
      const idle = Object.values(snapshot.instances)
        .find((instance) => instance.mode === "background" && instance.state === "idle");
      if (!idle) {
        return;
      }
      const outcome = await workerManager.releaseIdleIfEligible(
        idle.sessionId,
        idle.instanceId,
        async () => ({ eligible: true, reason: "capacity_reclaim" }),
      );
      if (outcome.released) {
        releasedDuringReclaim += 1;
      }
    });
    const resumed = await gateway.resume("saved-b");
    assert.equal(resumed.sessionId, "saved-b");
    assert.equal(releasedDuringReclaim, 1);
    let snapshot = await fixture.registry.readSnapshot();
    assert.equal(snapshot.instances[firstInstance.instanceId], undefined);
    assert.equal(snapshot.sessions["saved-b"]?.state, "active");

    const third = await gateway.startNew("demo", "容量 D");
    assert.ok(third.sessionId);
    assert.equal(releasedDuringReclaim, 2);
    snapshot = await fixture.registry.readSnapshot();
    const remaining = Object.values(snapshot.instances);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.sessionId, third.sessionId);
  } finally {
    await workerManager.stopAll().catch(() => undefined);
    await cleanupFixture(fixture);
  }
});

test("预唤醒实例在触发前异常退出时有限重试并去重告警, 不无限拉起", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-crash");
    const occurrence = iso(fixture.clock.now + 60_000);
    await writeScheduleFixture(fixture, session, "crash-1", { nextRunAt: occurrence });
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background);

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 1);
    let wake = (await fixture.store.read()).wakes[wakeRecordKey("demo:crash-1", occurrence)];
    assert.equal(wake?.state, "woken");
    assert.equal(wake?.attempts, 1);

    await gateway.removeOwner(session.sessionId);
    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 2);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.title, "定时预唤醒失效");
    wake = (await fixture.store.read()).wakes[wakeRecordKey("demo:crash-1", occurrence)];
    assert.equal(wake?.state, "woken");
    assert.equal(wake?.attempts, 2);

    await gateway.removeOwner(session.sessionId);
    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 2);
    wake = (await fixture.store.read()).wakes[wakeRecordKey("demo:crash-1", occurrence)];
    assert.equal(wake?.state, "failed");
    assert.equal(wake?.failureReason, "prewake_owner_exited_after_retry");
    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 2);
    assert.equal(alerts.length, 1);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("运行中的定时任务失去 owner 时只告警一次, 不重放也不修改 schedule", async () => {
  const fixture = await createFixture();
  try {
    const session = await createSessionFixture(fixture, "sess-active-detect");
    const nextOccurrence = iso(fixture.clock.now + 3 * 60 * 60_000);
    const scheduleDirectory = await writeScheduleFixture(fixture, session, "active-live", {
      nextRunAt: nextOccurrence,
      activeRunId: "run-live",
      runs: [{
        id: "run-live",
        state: "running",
        plannedAt: iso(fixture.clock.now - 60_000),
      }],
    });
    await fixture.store.update((current) => ({
      ...current,
      wakes: {
        [wakeRecordKey("demo:active-live", nextOccurrence)]: {
          scheduleKey: "demo:active-live",
          scheduleId: "active-live",
          projectAlias: "demo",
          sessionId: session.sessionId,
          occurrence: nextOccurrence,
          state: "woken",
          wakeStartedAt: iso(fixture.clock.now - 120_000),
          wokenAt: iso(fixture.clock.now - 120_000),
          updatedAt: iso(fixture.clock.now - 120_000),
          attempts: 1,
        },
      },
    }));
    const beforeSchedule = await readFile(join(scheduleDirectory, "schedule.json"), "utf8");
    const gateway = new FakeGatewayWorkers(fixture);
    const background = new FakeBackgroundWorkers(fixture);
    const { coordinator, alerts } = createCoordinator(fixture, gateway, background);

    await coordinator.tick();
    assert.equal(gateway.resumeCalls.length, 0);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.title, "定时任务可能中断");
    const state = await fixture.store.read();
    assert.equal(state.wakes[wakeRecordKey("demo:active-live", nextOccurrence)]?.state, "interrupted");
    assert.equal(state.wakes[wakeRecordKey("demo:active-live", nextOccurrence)]?.failureReason, "scheduled_task_interrupted");
    assert.equal(await readFile(join(scheduleDirectory, "schedule.json"), "utf8"), beforeSchedule);

    await coordinator.tick();
    assert.equal(alerts.length, 1);
    assert.equal(gateway.resumeCalls.length, 0);
  } finally {
    await cleanupFixture(fixture);
  }
});

test("残留进程识别核对 birth identity, PID 复用时按已退出处理且不杀不明进程", async () => {
  const actualStart = probeProcessStartTimeMs(process.pid);
  if (actualStart !== undefined) {
    assert.ok(Math.abs(actualStart - Date.now()) < 10 * 60_000);
    assert.equal(
      classifyProcessIdentity(process.pid, `${process.pid}:${actualStart}`, actualStart),
      "match",
    );
  }
  const forgedOldStart = Date.now() - 24 * 60 * 60_000;
  assert.equal(
    isRecordedProcessAlive(process.pid, `${process.pid}:${forgedOldStart}`, () => Date.now()),
    false,
  );
  assert.equal(
    isRecordedProcessAlive(process.pid, `${process.pid}:${Date.now()}`, () => undefined),
    true,
  );
  assert.equal(isRecordedProcessAlive(process.pid, `${process.pid}:legacy`, () => Date.now() - 1), true);
  assert.equal(isRecordedProcessAlive(999_999_999, `999999999:${Date.now()}`, () => Date.now()), false);
});
