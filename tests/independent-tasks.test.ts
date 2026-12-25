import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigurationStore } from "../src/config/store.ts";
import { GatewayCommandRouter } from "../src/gateway/command-router.ts";
import { DurableMessageQueue } from "../src/gateway/durable-message-queue.ts";
import { SessionLifecycleService } from "../src/gateway/session-lifecycle-service.ts";
import { TaskModelFailure } from "../src/runtime/model-failover.ts";
import { IndependentTasks, dueTasks } from "../src/lifecycle/independent-tasks.ts";
import { ProjectService } from "../src/projects/project-service.ts";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import { ManagerRegistry } from "../src/registry/manager-registry.ts";
import { BackgroundWorkerManager } from "../src/runtime/background-worker-manager.ts";

const trigger = { type: "daily", time: "18:00", timezone: "Asia/Shanghai" };
const task = { id: "sample", project: "demo", sessionName: "任务-{date}", task: "检查 {date}",
  model: "demo/model", thinking: "max", trigger };
const at = "2026-12-25T10:00:00Z";
const now = Date.parse(at);

test("备用链保持顺序和统一思考等级, 拒绝重复、无效或过长的配置", () => {
  const fallbackModels = ["second/model", "third/org/model"];
  assert.deepEqual(dueTasks([{ ...task, fallbackModels }], now)[0].task.fallbackModels, fallbackModels);
  for (const invalid of [null, "bad", [task.model], ["a/b", "a/b"], ["a/"], [42], [" a/b"], ["a/b\n"],
      Array.from({ length: 6 }, (_, i) => "a/b" + i)]) {
    assert.throws(() => dueTasks([{ ...task, fallbackModels: invalid }], now));
  }
});

test("上海周五日程, 暂停与跨期", () => {
  const weekly = { ...task, trigger: { ...trigger, type: "weekly", on: [5] } };
  assert.equal(dueTasks([weekly], now - 1).length, 0);
  assert.equal(dueTasks([weekly], now + 59999)[0]?.key, "sample.2026-12-25");
  assert.equal(dueTasks([weekly], now + 60000).length, 0);
  assert.equal(dueTasks([weekly], now + 86400000).length, 0);
  assert.equal(dueTasks([weekly], now + 7 * 86400000)[0]?.date, "2027-01-01");
  assert.equal(dueTasks([{ ...weekly, paused: true, manualAt: at }], now).length, 0);
});

test("一次触发和主动重生成独立计次, 不改变未来计划", () => {
  const one = { ...task, trigger: { type: "once", timezone: "UTC", at } };
  assert.equal(dueTasks([one], now)[0]?.key, "sample.once");
  assert.equal(dueTasks([one], now + 60000).length, 0);
  const extra = { ...task, manualAt: at };
  const keys = dueTasks([extra], now).map(t => t.key);
  assert.deepEqual(keys, ["sample.2026-12-25", `sample.manual-${now}`]);
  assert.deepEqual(dueTasks([extra], now + 86400000).map(t => t.key), ["sample.2026-12-26"]);
});

test("回拨分钟同键, 不补跑不存在的分钟", () => {
  const dst = { ...task, trigger: { ...trigger, timezone: "America/New_York", time: "01:30" } };
  const first = dueTasks([dst], Date.parse("2026-11-01T05:30Z"));
  assert.equal(first[0]?.key, "sample.2026-11-01");
  assert.deepEqual(dueTasks([dst], Date.parse("2026-11-01T06:30Z")), first);
  dst.trigger.time = "02:30";
  assert.equal(dueTasks([dst], Date.parse("2026-03-08T07:30Z")).length, 0);
});

test("配置拒绝非法时区、无效日期、重复 ID、路由抢占和任意路径", () => {
  for (const bad of [{ id: "../bad" }, { activate: true }, { manualAt: "2026-02-30T00:00:00Z" },
    { trigger: { ...trigger, timezone: "invalid" } }, { enabled: false }, { thinking: "auto" }, { task: "" }]) {
    assert.throws(() => dueTasks([{ ...task, ...bad }], now));
  }
  assert.throws(() => dueTasks([task, task], now));
});

test("备用链透传, 全部失败只汇总一次且不重投", { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "hub-model-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fallbackModels = ["secondary/other"];
  await writeFile(join(directory, "independent-tasks.json"), JSON.stringify([{ ...task, fallbackModels }]));
  const alerts: string[] = [];
  let signal!: () => void;
  const done = new Promise<void>(resolve => { signal = resolve; });
  let prompts = 0;
  const scheduler = new IndependentTasks({
    directory, assertOwned: async () => {},
    alert: async text => { alerts.push(text); signal(); },
    create: async request => {
      assert.deepEqual(request.taskProfile, { model: task.model, thinking: task.thinking, fallbackModels });
      return { smartMode: true, created: true, resumed: false, session: { sessionId: "x", sessionFile: "x",
        cwd: directory, projectAlias: "demo", mode: "background", state: "pending", lastActivityAt: at } };
    },
    prompt: async () => { prompts++; throw new TaskModelFailure(["quota", "transient"]); },
  });
  await scheduler.tick(now);
  await done;
  await scheduler.tick(now + 100);
  await scheduler.stop();
  assert.equal(prompts, 1);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /#1 额度不足, #2 临时故障/);
  assert.ok(!alerts[0].includes(fallbackModels[0]));
});

test("占用落盘后不等待模型, 重启不重投, 显式重生成用全新会话", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hub-tick-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, "independent-tasks.json");
  await writeFile(config, JSON.stringify([task]));
  const alerts: string[] = [];
  const calls: string[] = [];
  let created = 0;
  let signal!: () => void;
  const nextDispatch = () => new Promise<void>(resolve => { signal = resolve; });
  const firstDispatch = nextDispatch();
  const build = () => new IndependentTasks({
    directory, assertOwned: async () => {}, alert: async text => alerts.push(text),
    create: async request => {
      assert.equal(request.activate, false);
      assert.equal(request.name, "任务-2026-12-25");
      return { smartMode: true, created: true, resumed: false, session: { sessionId: `s${++created}`, sessionFile: "x",
        cwd: directory, projectAlias: "demo", mode: "background", state: "pending", lastActivityAt: at } };
    },
    prompt: async (id, text) => {
      calls.push(id + text);
      signal();
      return new Promise(() => {});
    },
  });
  const first = build();
  await first.tick(now);
  await first.tick(now + 10);
  await first.tick(now + 20);
  await firstDispatch;
  await first.stop();
  const second = build();
  await second.tick(now + 30);
  assert.equal(alerts.length, 1);
  assert.equal(created, 1);
  await writeFile(config, JSON.stringify([{ ...task, manualAt: at }]));
  const secondDispatch = nextDispatch();
  await second.tick(now + 40);
  await secondDispatch;
  await second.stop();
  assert.deepEqual(calls, ["s1检查 2026-12-25", "s2检查 2026-12-25"]);
});

test("微信入口按授权、消息 ID、完整短语隔离, 不读取普通消息作为指令", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hub-manual-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configStore = new ConfigurationStore(join(directory, "config.json"));
  await configStore.update(c => ({ ...c, wechat: { ...c.wechat, authorizedUserId: "tester" } }));
  const lease = await GatewayLease.acquire(directory);
  const registry = new ManagerRegistry(directory, lease);
  const projectService = new ProjectService(configStore);
  const workerManager = new BackgroundWorkerManager({ projectService, registry,
    invocation: { command: process.execPath, args: ["--version"] }, maxBackgroundWorkers: 2 });
  const file = join(directory, "independent-tasks.json");
  const sample = { ...task, task: "检查 {trigger}", manualAliases: ["检查文档链接"] };
  await writeFile(file, JSON.stringify([sample]));
  const calls: string[] = [];
  let resolve!: () => void;
  const next = () => new Promise<void>(done => { resolve = done; });
  let serial = 0;
  const independentTasks = new IndependentTasks({
    directory, assertOwned: () => lease.assertOwned(), alert: async () => {},
    create: async () => ({ smartMode: false, created: true, resumed: false,
      session: { sessionId: String(++serial), sessionFile: "x", cwd: directory, projectAlias: "demo",
        mode: "background", state: "pending", lastActivityAt: at } }),
    prompt: async (id, content) => {
      calls.push(id + ":" + content);
      resolve();
      return new Promise(() => {});
    },
  });
  const router = new GatewayCommandRouter({ configStore, projectService, workerManager, registry,
    queue: new DurableMessageQueue(directory, lease), lease, independentTasks });
  const send = (messageId: string, text: string) => router.receive({ senderId: "tester", messageId, text });
  try {
    await assert.rejects(router.receive({ senderId: "other", messageId: "0", text: "/task run sample" }));
    await writeFile(file, JSON.stringify([sample, { ...task, id: "other", paused: true }]));
    const listing = (await send("1", "/task list")).reply ?? "";
    assert.match(listing, /共 2 个 · Asia\/Shanghai/);
    assert.deepEqual(listing.split("\n").filter(line => line.startsWith("|")), [
      "| 任务 | 执行时间 | 状态 | 任务 ID |",
      "| --- | --- | --- | --- |",
      "| 任务 | 每天 18:00 | 启用 | sample |",
      "| 任务 | 每天 18:00 | 暂停 | other |",
    ]);
    assert.doesNotMatch(listing, /\{date\}/);
    assert.deepEqual(await independentTasks.candidates(), [{ taskId: "sample", name: task.sessionName, aliases: sample.manualAliases }]);
    assert.match((await send("2", "/task run unknown")).reply ?? "", /未找到/);
    assert.match((await send("3", "/task run")).reply ?? "", /用法/);
    assert.equal(await independentTasks.inbound("请检查文档链接", "tester", "4", at, now), undefined);
    assert.match(await independentTasks.inbound("检查文档链接", "tester", "5", at, now + 86400000) ?? "", /跨日/);
    assert.equal(serial, 0);
    const first = next();
    assert.match((await send("6", "/task run sample")).reply ?? "", /已受理/);
    await first;
    assert.equal((await send("6", "/task run sample")).duplicate, true);
    const second = next();
    assert.match((await send("7", "检查文档链接")).reply ?? "", /已受理/);
    await second;
    assert.deepEqual(calls, ["1:检查 manual", "2:检查 manual"]);
    const extra = next();
    assert.match((await send("extra", "/task run sample 仅检查首页\n保留 {date}")).reply ?? "", /已受理/);
    await extra;
    assert.match(calls[2], /^3:检查 manual[\s\S]*仅检查首页\n保留 \{date\}$/);
    const routed = next();
    assert.match(await independentTasks.inbound({ taskId: "sample", additionalInstructions: "仅检查目录" },
      "tester", "natural", at, now) ?? "", /已受理/);
    await routed;
    assert.match(calls[3], /仅检查目录$/);
    assert.doesNotMatch(calls[3], /仅检查首页/);
    assert.match(await independentTasks.inbound("/task run sample", "tester", "natural", at, now) ?? "", /不重复/);
    assert.match(await independentTasks.inbound("/task run sample " + "长".repeat(2001), "tester", "long", at, now) ?? "", /2000/);
    await writeFile(file, JSON.stringify([{ ...sample, paused: true }]));
    assert.match((await send("8", "检查文档链接")).reply ?? "", /暂停/);
    assert.equal(serial, 4);
  } finally {
    await independentTasks.stop();
    await lease.release();
  }
});

/** 显式指定本机 Pi 与模型后运行, 不提交模型请求或业务消息. */
test("真实 Pi 空白会话启动不改变 direct 和 smart 路由", {
  skip: !process.env.HUB_TEST_PI_CLI || !process.env.HUB_TEST_MODEL,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-native-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "projects", "demo");
  await mkdir(project, { recursive: true });
  const configStore = new ConfigurationStore(join(root, "config.json"));
  await configStore.update(config => ({ ...config, allowedProjectRoots: [join(root, "projects")] }));
  const projectService = new ProjectService(configStore);
  await projectService.add("demo", "临时项目", project);
  const lease = await GatewayLease.acquire(join(root, "state"));
  const registry = new ManagerRegistry(join(root, "state"), lease);
  const workerManager = new BackgroundWorkerManager({ registry, projectService, maxBackgroundWorkers: 2,
    invocation: { command: process.execPath, args: [process.env.HUB_TEST_PI_CLI!, "--offline", "--no-approve"] },
    sessionDirectory: join(root, "sessions"), disableDiscoveredResources: true });
  const lifecycle = new SessionLifecycleService({ configStore, registry, workerManager, projectService });
  const ids = new Set<string>();
  try {
    await registry.setRoute("user", { sessionId: "existing", workerInstanceId: "old", generation: 2, updatedAt: at });
    for (const mode of ["direct", "smart"] as const) {
      await registry.setRouterState({ mode, defaultTargetSessionId: "existing", updatedAt: at });
      const before = await registry.readSnapshot();
      const result = await lifecycle.createSession({ projectAlias: "demo", name: "隔离启动", activate: false, routeId: "user",
        taskProfile: { model: process.env.HUB_TEST_MODEL!, thinking: "max" } });
      const after = await registry.readSnapshot();
      assert.deepEqual(before.router, after.router);
      assert.deepEqual(before.routes, after.routes);
      ids.add(result.session.sessionId);
      assert.equal(after.sessions[result.session.sessionId].taskProfile?.thinking, "max");
      await workerManager.stop(result.session.sessionId);
    }
    assert.equal(ids.size, 2);
  } finally {
    await workerManager.stopAll();
    await lease.release();
  }
});
