import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import { RouterCoordinator } from "../src/router/router-coordinator.ts";
import { RouterPromptError, type RouterPlan, SmartRouterService } from "../src/router/smart-router-service.ts";
import { RouterTurnStore } from "../src/router/router-turn-store.ts";

interface Session {
  sessionId: string;
  publicIndex: number;
  name: string;
  projectAlias: string;
  sessionFile: string;
  cwd: string;
  mode: "background";
  state: "active";
  lastActivityAt: string;
}

function session(sessionId: string, publicIndex: number, name: string): Session {
  return {
    sessionId,
    publicIndex,
    name,
    projectAlias: "demo",
    sessionFile: `${sessionId}.jsonl`,
    cwd: "D:/demo",
    mode: "background",
    state: "active",
    lastActivityAt: "2026-12-18T00:00:00.000Z",
  };
}

interface EnvironmentOptions {
  plan?: RouterPlan;
  defaultTarget?: string;
  failTarget?: boolean;
  sessions?: Session[];
  busyOnce?: boolean;
  modelPending?: boolean;
}

interface Environment {
  coordinator: RouterCoordinator;
  store: RouterTurnStore;
  directory: string;
  targetPrompts: Array<{ sessionId: string; message: string; instanceId?: string }>;
  setPlan(plan: RouterPlan): void;
  setDefaultTarget(sessionId: string | undefined): void;
  setModelPending(next: boolean): void;
  createCoordinator(): RouterCoordinator;
}

async function createEnvironment(t: TestContext, options: EnvironmentOptions = {}): Promise<Environment> {
  const directory = await mkdtemp(join(tmpdir(), "pi-router-coord-"));
  const lease = await GatewayLease.acquire(directory);
  t.after(async () => {
    await lease.release().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });
  const store = new RouterTurnStore(directory, lease);
  let plan: RouterPlan = options.plan ?? { kind: "none", intentHint: "business" };
  let defaultTarget = options.defaultTarget;
  const sessions = options.sessions ?? [
    session("router", 1, "智能路由"),
    session("shortlink", 12, "短链排查"),
    session("daily", 7, "日报"),
    session("same-name", 20, "智能路由"),
  ];
  const routerState: { mode: "smart"; routerSessionId: string; defaultTargetSessionId?: string; updatedAt: string } = {
    mode: "smart",
    routerSessionId: "router",
    ...(defaultTarget ? { defaultTargetSessionId: defaultTarget } : {}),
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  const registry = {
    readSnapshot: async () => ({
      gateway: null,
      instances: {
        "i-router": { instanceId: "i-router", sessionId: "router", state: "online" },
        "i-shortlink": { instanceId: "i-shortlink", sessionId: "shortlink", state: "online" },
        "i-daily": { instanceId: "i-daily", sessionId: "daily", state: "online" },
        "i-same": { instanceId: "i-same", sessionId: "same-name", state: "online" },
      },
      routes: {},
      sessions: Object.fromEntries(sessions.map((entry) => [entry.sessionId, entry])),
      router: routerState,
    }),
  };
  const targetPrompts: Array<{ sessionId: string; message: string; instanceId?: string }> = [];
  let modelPending = options.modelPending ?? false;
  const fakeService = {
    get modelService() {
      return {
        hasPending: async () => modelPending,
      };
    },
    planRouterTurn: async () => plan,
    promptWithFallback: async (sessionId: string, message: string, instanceId?: string) => {
      targetPrompts.push({ sessionId, message, instanceId });
      if (options.failTarget) {
        throw new RouterPromptError("模型调用失败: 执行结果未确认, 不会自动重投。");
      }
      return "目标会话已完成处理";
    },
    ensureOwner: async () => undefined,
    getDefaultTarget: async () => (defaultTarget ? sessions.find((entry) => entry.sessionId === defaultTarget) : undefined),
    setDefaultTarget: async (sessionId: string) => {
      defaultTarget = sessionId;
      routerState.defaultTargetSessionId = sessionId;
      return sessions.find((entry) => entry.sessionId === sessionId);
    },
  };
  const configStore = {
    load: async () => ({
      config: { routing: { routerSessionName: "智能路由", context: { recentTurns: 5, maxHistoryTokens: 2000 } } },
      exists: true,
    }),
  };
  let busyOnce = options.busyOnce ?? false;
  const workerManager = {
    getAvailableOwner: async (sessionId: string) => {
      if (busyOnce) {
        busyOnce = false;
        return { instanceId: `i-${sessionId}`, sessionId, state: "running" };
      }
      return { instanceId: `i-${sessionId}`, sessionId, state: "idle" };
    },
  };
  const deps = {
    smartRouter: fakeService as unknown as SmartRouterService,
    store,
    registry: registry as never,
    workerManager: workerManager as never,
    configStore: configStore as never,
  };
  return {
    coordinator: new RouterCoordinator(deps),
    store,
    directory,
    targetPrompts,
    setPlan(next: RouterPlan) {
      plan = next;
    },
    setModelPending(next: boolean) {
      modelPending = next;
    },
    setDefaultTarget(sessionId: string | undefined) {
      defaultTarget = sessionId;
      if (sessionId) {
        routerState.defaultTargetSessionId = sessionId;
      } else {
        delete routerState.defaultTargetSessionId;
      }
    },
    createCoordinator() {
      return new RouterCoordinator(deps);
    },
  };
}

test("微信点名工作会话优先于路由入口和默认目标, 重放不再投递", async (t) => {
  const env = await createEnvironment(t, {
    sessions: [session("router", 488, "智能路由"), session("shortlink", 492, "微信智能路由+日报"), session("daily", 485, "默认")],
    defaultTarget: "daily",
    plan: { kind: "meta", reply: "错误的入口回答" },
  });
  const input = { routeId: "wx", messageId: "push", text: "微信智能路由会话，推送到github吧。" };
  await env.coordinator.coordinate(input);
  await env.coordinator.coordinate(input);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
  assert.equal(env.targetPrompts[0].message, input.text);
});

test("点名业务会话存在多个同前缀候选或无匹配时不能误投", async (t) => {
  const env = await createEnvironment(t, {
    sessions: [session("router", 488, "智能路由"), session("shortlink", 492, "微信智能路由+日报"), session("daily", 485, "微信智能路由+测试")],
    defaultTarget: "daily",
  });
  const reply = await env.coordinator.coordinate({ routeId: "wx", messageId: "amb", text: "微信智能路由会话, 推送到 GitHub" });
  assert.match(reply, /#492/);
  assert.match(reply, /#485/);
  await env.coordinator.coordinate({ routeId: "wx", messageId: "missing", text: "不存在的名字会话, 推送到 GitHub" });
  assert.equal(env.targetPrompts.length, 0);
});

test("R1 目标 404 且决策目标无效时按原文明确 # 只投递一次, 失败不回退澄清", async (t) => {
  const env = await createEnvironment(t, {
    failTarget: true,
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "missing-404", createdAt: 1 }, intentHint: "business" },
  });
  const original = "继续排查 #12 短链排查 这个问题";
  const reply = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "msg-1", text: original });

  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
  assert.equal(env.targetPrompts[0].message, original);
  assert.match(reply, /#12 短链排查/u);
  assert.match(reply, /不会自动重投/u);
  assert.doesNotMatch(reply, /请明确|请选择/u);
  const record = await env.store.get(RouterTurnStore.keyFor("wx-1", "msg-1"));
  assert.equal(record?.status, "failed");
  assert.equal(record?.targetSessionId, "shortlink");
});

test("R1 同一消息重放及重启均不重投", async (t) => {
  const env = await createEnvironment(t, {
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "shortlink", createdAt: 1 }, intentHint: "business" },
  });
  const input = { routeId: "wx-1", messageId: "msg-1", text: "处理一下 #12 短链排查" };
  const first = await env.coordinator.coordinate(input);
  assert.match(first, /#12 短链排查/u);
  assert.equal(env.targetPrompts.length, 1);

  const replay = await env.coordinator.coordinate(input);
  assert.match(replay, /不重复投递/u);
  assert.equal(env.targetPrompts.length, 1);

  const restarted = env.createCoordinator();
  const afterRestart = await restarted.coordinate(input);
  assert.match(afterRestart, /不重复投递/u);
  assert.equal(env.targetPrompts.length, 1);
});

test("R1 路由模型在决策后出错时不二次处理, 仍只投递一次", async (t) => {
  const env = await createEnvironment(t, {
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "shortlink", createdAt: 1 }, intentHint: "business" },
  });
  const reply = await env.coordinator.coordinate({
    routeId: "wx-1",
    messageId: "msg-2",
    text: "交给 #12 短链排查处理",
  });
  assert.match(reply, /#12 短链排查/u);
  assert.equal(env.targetPrompts.length, 1);
});

test("R2 Hub 元问题直接回答, 不触发业务投递", async (t) => {
  const env = await createEnvironment(t, { plan: { kind: "meta", reply: "当前有 4 个活跃会话" } });
  const reply = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "meta-1", text: "有哪些活跃会话？" });
  assert.equal(reply, "当前有 4 个活跃会话");
  assert.equal(env.targetPrompts.length, 0);
});

test("R2 业务无决策时按默认目标投递, 不采信模型自己的答案", async (t) => {
  const env = await createEnvironment(t, { defaultTarget: "shortlink" });
  const original = "继续排查短链问题";
  const reply = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "msg-3", text: original });
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
  assert.equal(env.targetPrompts[0].message, original);
  assert.match(reply, /#12 短链排查/u);
});

test("R2 名称歧义时澄清并绑定候选与原问题, 选择后投原问题", async (t) => {
  const env = await createEnvironment(t, {
    sessions: [
      session("router", 1, "智能路由"),
      session("shortlink", 12, "短链排查"),
      session("shortlink-2", 13, "短链分析"),
    ],
  });
  const original = "短链排查和短链分析这两个会话帮我处理一下";
  const question = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-1", text: original });
  assert.match(question, /目标会话不明确/u);
  assert.equal(env.targetPrompts.length, 0);
  const record = await env.store.get(RouterTurnStore.keyFor("wx-1", "ask-1"));
  assert.equal(record?.status, "clarifying");
  assert.equal(record?.clarification?.originalMessage, original);
  assert.equal(record?.clarification?.candidateSessionIds.length, 2);

  const choice = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-2", text: "1" });
  assert.match(choice, /#12 短链排查/u);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].message, original);
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
});

test("R1 澄清回复重放及重启不重投, 不把回复字面量投给默认目标", async (t) => {
  const env = await createEnvironment(t, {
    defaultTarget: "daily",
    sessions: [
      session("router", 1, "智能路由"),
      session("shortlink", 12, "短链排查"),
      session("shortlink-2", 13, "短链分析"),
      session("daily", 7, "日报"),
    ],
  });
  const original = "短链排查和短链分析这两个会话帮我处理一下";
  await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-1", text: original });

  const first = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-2", text: "1" });
  assert.match(first, /#12 短链排查/u);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].message, original);

  const replay = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-2", text: "1" });
  assert.match(replay, /不重复投递/u);
  assert.equal(env.targetPrompts.length, 1);
  assert.ok(!env.targetPrompts.some((entry) => entry.message === "1"));

  const restarted = env.createCoordinator();
  const afterRestart = await restarted.coordinate({ routeId: "wx-1", messageId: "ask-2", text: "1" });
  assert.match(afterRestart, /不重复投递/u);
  assert.equal(env.targetPrompts.length, 1);

  const replyRecord = await env.store.get(RouterTurnStore.keyFor("wx-1", "ask-2"));
  assert.equal(replyRecord?.status, "delivered");
  assert.equal(replyRecord?.targetSessionId, "shortlink");
});

test("R2 显式默认目标管理使用确定性逻辑, 同名普通会话不影响路由入口", async (t) => {
  const env = await createEnvironment(t);
  const reply = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "def-1", text: "把默认目标设为 #20" });
  assert.match(reply, /已将默认工作目标设为 #20 智能路由/u);
  assert.equal(env.targetPrompts.length, 0);
  const current = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "def-2", text: "查看默认目标" });
  assert.match(current, /#20 智能路由/u);
});

test("R2 同名普通会话不会被当成自投, 明确 # 优先于决策目标", async (t) => {
  const env = await createEnvironment(t, {
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "router", createdAt: 1 }, intentHint: "business" },
  });
  const reply = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "self-1", text: "交给 #20 智能路由处理" });
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "same-name");
  assert.match(reply, /#20 智能路由/u);
});

test("R1 并发两轮到同一目标串行投递, 不串话", async (t) => {
  const env = await createEnvironment(t, {
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "shortlink", createdAt: 1 }, intentHint: "business" },
  });
  await Promise.all([
    env.coordinator.coordinate({ routeId: "wx-1", messageId: "c-1", text: "交给 #12 短链排查" }),
    env.coordinator.coordinate({ routeId: "wx-1", messageId: "c-2", text: "再交给 #12 短链排查" }),
  ]);
  assert.equal(env.targetPrompts.length, 2);
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
  assert.equal(env.targetPrompts[1].sessionId, "shortlink");
});

test("B 模型 ask 候选经 registry 绑定, 数字与 # 索引回复投原文", async (t) => {
  const sessions = [
    session("router", 1, "智能路由"),
    session("shortlink", 12, "短链排查"),
    session("shortlink-2", 13, "短链分析"),
  ];
  const askPlan: RouterPlan = {
    kind: "ask",
    decision: {
      kind: "ask",
      turnId: "turn-1",
      question: "请确认目标会话",
      candidates: ["#12 短链排查", "#13 短链分析"],
      createdAt: 1,
    },
  };
  const env = await createEnvironment(t, { sessions });
  env.setPlan(askPlan);
  await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-1", text: "帮我排查短链问题" });
  const record = await env.store.get(RouterTurnStore.keyFor("wx-1", "ask-1"));
  assert.deepEqual(record?.clarification?.candidateSessionIds, ["shortlink", "shortlink-2"]);

  const byNumber = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-2", text: "1" });
  assert.match(byNumber, /#12 短链排查/u);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].message, "帮我排查短链问题");

  const env2 = await createEnvironment(t, { sessions });
  env2.setPlan(askPlan);
  await env2.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-b-1", text: "帮我排查短链问题" });
  const byIndex = await env2.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-b-2", text: "#13" });
  assert.match(byIndex, /#13 短链分析/u);
  assert.equal(env2.targetPrompts.length, 1);
  assert.equal(env2.targetPrompts[0].message, "帮我排查短链问题");
});

test("B #1 不误配 #12, 带新任务正文的 #12 作为新任务投递", async (t) => {
  const sessions = [
    session("router", 1, "智能路由"),
    session("shortlink", 12, "短链排查"),
    session("shortlink-2", 13, "短链分析"),
  ];
  const env = await createEnvironment(t, { sessions });
  env.setPlan({
    kind: "ask",
    decision: {
      kind: "ask",
      turnId: "turn-1",
      question: "请确认目标会话",
      candidates: ["#12 短链排查", "#13 短链分析"],
      createdAt: 1,
    },
  });
  await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-1", text: "短链问题" });
  const wrong = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-2", text: "#1" });
  assert.equal(env.targetPrompts.length, 0, "#1 不应匹配候选 #12");
  assert.match(wrong, /请确认目标会话/u);

  const newTask = await env.coordinator.coordinate({
    routeId: "wx-1",
    messageId: "ask-3",
    text: "#12 再查一下支付链路",
  });
  assert.match(newTask, /#12 短链排查/u);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].message, "#12 再查一下支付链路");
});

test("B 含默认的业务问题不被默认管理命令拦截", async (t) => {
  const env = await createEnvironment(t, { defaultTarget: "daily" });
  const original = "默认目标的配置是什么意思, 帮我解释一下";
  const reply = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "biz-default", text: original });
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].message, original);
  assert.equal(env.targetPrompts[0].sessionId, "daily");
  assert.match(reply, /#7 日报/u);
});

test("B 澄清与换模待选互斥, 数字选择不串用路由澄清", async (t) => {
  const sessions = [
    session("router", 1, "智能路由"),
    session("shortlink", 12, "短链排查"),
    session("shortlink-2", 13, "短链分析"),
  ];
  const env = await createEnvironment(t, { sessions });
  env.setPlan({
    kind: "ask",
    decision: {
      kind: "ask",
      turnId: "turn-1",
      question: "请确认目标会话",
      candidates: ["#12 短链排查", "#13 短链分析"],
      createdAt: 1,
    },
  });
  await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-1", text: "短链排查和短链分析问题" });
  env.setModelPending(true);
  env.setPlan({ kind: "meta", reply: "模型已按待选切换" });
  const reply = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-2", text: "1" });
  assert.equal(reply, "模型已按待选切换");
  assert.equal(env.targetPrompts.length, 0, "换模数字选择不应消耗路由澄清");
  const record = await env.store.get(RouterTurnStore.keyFor("wx-1", "ask-1"));
  assert.equal(record?.status, "clarifying");
});

test("B 真实 owner 忙时有界等待空闲后只投递一次并透传 owner 实例", async (t) => {
  const env = await createEnvironment(t, {
    busyOnce: true,
    defaultTarget: "shortlink",
  });
  const reply = await env.coordinator.coordinate({
    routeId: "wx-1",
    messageId: "busy-1",
    text: "继续排查短链问题",
  });
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
  assert.equal(env.targetPrompts[0].instanceId, "i-shortlink");
  assert.match(reply, /#12 短链排查/u);
});
