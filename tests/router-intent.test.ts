import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayRuntime } from "../src/gateway/gateway-runtime.ts";
import {
  buildRouterPrompt,
  buildRouterTurnEnvelope,
  classifyRouterIntent,
} from "../src/router/intent-router.ts";
import { SmartRouterService, type RouterPlan } from "../src/router/smart-router-service.ts";
import { WorkerModelError } from "../src/runtime/worker-model.ts";

const routerSession = {
  sessionId: "router-1",
  publicIndex: 1,
  sessionFile: "router.jsonl",
  cwd: "D:/demo",
  projectAlias: "demo",
  name: "智能路由",
  mode: "background",
  state: "active",
  lastActivityAt: "2026-12-18T00:00:00.000Z",
} as const;

function createRegistry() {
  return {
    readSnapshot: async () => ({
      gateway: null,
      instances: { "instance-1": { instanceId: "instance-1", sessionId: "router-1", mode: "background", state: "idle" } },
      routes: {},
      sessions: { "router-1": routerSession },
      router: { mode: "smart", routerSessionId: "router-1", updatedAt: "2026-12-18T00:00:00.000Z" },
    }),
  };
}

function createService(promptImpl: (message: string) => Promise<string>) {
  let service!: SmartRouterService;
  const workerManager = {
    getAvailableOwner: async () => ({ instanceId: "instance-1", sessionId: "router-1" }),
    prompt: async (_sessionId: string, message: string) => promptImpl(message),
  };
  service = new SmartRouterService(
    {} as never,
    {} as never,
    createRegistry() as never,
    workerManager as never,
  );
  return { service };
}

test("路由意图规则区分 Hub 元问题和业务问题", () => {
  assert.equal(classifyRouterIntent("当前有哪些活跃会话？"), "router_direct");
  assert.equal(classifyRouterIntent("现在还有哪些任务在跑？"), "router_direct");
  assert.equal(classifyRouterIntent("现在有几个子代理在运行"), "router_direct");
  assert.equal(classifyRouterIntent("排查现在有哪些任务在跑"), "business");
  assert.equal(classifyRouterIntent("微信智能路由会话，推送到github吧。"), "business");
  assert.equal(classifyRouterIntent("查看当前路由状态"), "router_direct");
  assert.equal(classifyRouterIntent("帮我通过今天的日报"), "router_direct");
  assert.equal(classifyRouterIntent("短链那个会话任务，我觉得这样不够稳"), "business");
});

test("微信口语模型查询读取入口的实际状态, 不请求推理", async () => {
  const service = new SmartRouterService({} as never, {} as never, createRegistry() as never, {} as never, {
    status: async (origin: string, target: string) => {
      assert.equal(origin, "router-1");
      assert.equal(target, "router-1");
      return "magpie/workbuddy-ai/hy4flash-free";
    },
    hasPending: async () => false,
  } as never);
  for (const text of ["当前路由会话使用的是那个模型？", "当前路由会话使用的是哪个模型？"]) {
    assert.deepEqual(await service.planRouterTurn(text, "test", text), { kind: "meta", reply: "magpie/workbuddy-ai/hy4flash-free" });
  }
});

test("路由固定规则只进入系统提示词, 信封仅承载动态信息", () => {
  const envelope = buildRouterTurnEnvelope("turn-1", "继续排查短链问题", "business");
  assert.match(envelope, /\[HUB_ROUTING_TURN:turn-1\]/);
  const prompt = buildRouterPrompt("额外限制");
  assert.match(prompt, /router_dispatch/);
  assert.match(prompt, /router_ask_user/);
  assert.match(prompt, /不要用 bash\/read\/edit\/write/);
  assert.match(prompt, /额外限制/);
  assert.doesNotMatch(prompt, /turn-1|继续排查短链问题/);
  assert.doesNotMatch(envelope, /router_dispatch|router_ask_user/);
});

test("路由会话 dispatch 后返回目标会话结果而不是自己的最终文本", async () => {
  const { service } = createService(async () => {
    service.recordDispatchResult("router-1", "target-1", "目标会话回复");
    return "路由会话自己的改写";
  });
  assert.equal(await service.promptRouterTurn("继续排查短链问题"), "目标会话回复");
});

test("路由会话元问题查询后允许直接回答", async () => {
  const { service } = createService(async () => {
    service.recordToolCall("router-1", "router_sessions", {});
    return "当前有 6 个活跃会话";
  });
  assert.equal(await service.promptRouterTurn("当前有哪些活跃会话？"), "当前有 6 个活跃会话");
});

test("业务问题未 dispatch 或 ask 时拒绝路由会话自己回答", async () => {
  const { service } = createService(async () => "路由会话自己分析并回答业务问题");
  assert.match(await service.promptRouterTurn("继续排查短链问题"), /没有完成路由/);
});

test("路由会话询问用户时返回澄清问题", async () => {
  const { service } = createService(async () => {
    service.recordToolCall("router-1", "router_ask_user", { question: "你是指 #487 还是 #485？" });
    return "请确认目标会话";
  });
  assert.equal(await service.promptRouterTurn("帮我处理那个问题"), "你是指 #487 还是 #485？");
});

function createDecisionService(promptImpl: (message: string, service: SmartRouterService) => Promise<string>) {
  let service!: SmartRouterService;
  const workerManager = {
    getAvailableOwner: async () => ({ instanceId: "instance-1", sessionId: "router-1" }),
    prompt: async (_sessionId: string, message: string) => promptImpl(message, service),
  };
  service = new SmartRouterService(
    {} as never,
    {} as never,
    createRegistry() as never,
    workerManager as never,
  );
  return { service };
}

test("路由列表和状态共用执行状态, 保留在线筛选并区分主会话与子代理", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-router-activity-"));
  const previous = process.env.PI_SUBAGENTS_TEMP_ROOT;
  process.env.PI_SUBAGENTS_TEMP_ROOT = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
    else process.env.PI_SUBAGENTS_TEMP_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, "async-subagent-runs", "child");
  await mkdir(dir, { recursive: true });
  const target = { ...routerSession, sessionId: "work", sessionFile: join(root, "work.jsonl") };
  await writeFile(join(dir, "status.json"), JSON.stringify({
    sessionId: target.sessionFile, pid: process.pid, state: "running", mode: "single",
  }));
  const offline = { ...target, sessionId: "saved", sessionFile: "saved.jsonl", state: "saved" };
  const entries = [routerSession, target, offline];
  const worker = { sessionId: "work", state: "idle" };
  const registry = { readSnapshot: async () => ({
    router: { mode: "smart", routerSessionId: "router-1", defaultTargetSessionId: "work", directSessionId: "saved" },
    sessions: Object.fromEntries(entries.map(entry => [entry.sessionId, entry])),
    instances: [{ sessionId: "router-1", state: "running" }, worker, { sessionId: "work", state: "stale" }],
  }) };
  const smartRouter = new SmartRouterService({} as never, {} as never, registry as never, {} as never);
  const query = (operation: string) => GatewayRuntime.prototype.handleExtensionRequest.call({
    smartRouter, registry, gatewayWorkerManager: { listSessions: async () => entries },
  } as never, { operation, sourceSessionId: "router-1" });
  const list = await query("router_sessions") as { activeCount: number; sessions: Record<string, unknown>[] };
  assert.equal(list.activeCount, 2);
  assert.equal(list.sessions.length, 2);
  assert.equal(list.sessions[0].isRouterSession, true);
  assert.equal(list.sessions[1].state, "active");
  assert.equal(list.sessions[1].active, true);
  assert.equal(list.sessions[1].runtimeState, "subagent_running");
  assert.equal(list.sessions[1].workerState, "idle");
  assert.equal(list.sessions[1].subagentCount, 1);
  const status = await query("router_status") as Awaited<ReturnType<typeof smartRouter.status>>;
  assert.equal(status.routerSession?.runtimeState, "running");
  assert.equal(status.defaultTargetSession?.runtimeState, "subagent_running");
  assert.equal(status.directSession?.runtimeState, "offline");
  worker.state = "running";
  const both = await smartRouter.status();
  assert.equal(both.defaultTargetSession?.runtimeState, "running");
  assert.equal(both.defaultTargetSession?.subagentCount, 1);
});

test("活跃会话超过 50 个仍能读取最后一个的近期问答, 不混入入口和离线会话", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hub-active-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "history.jsonl");
  await writeFile(sessionFile, [
    { role: "user", content: "检查短链" }, { role: "assistant", content: "已修复, 要提交吗?", stopReason: "stop" },
  ].map(message => JSON.stringify({ type: "message", message })).join("\n"));
  const entries = [routerSession, ...Array.from({ length: 53 }, (_, i) => ({
    ...routerSession, sessionId: "work-" + i, sessionFile, publicIndex: i + 2,
  }))];
  const snapshot = {
    sessions: Object.fromEntries(entries.map(s => [s.sessionId, s])),
    instances: entries.map(s => ({ sessionId: s.sessionId, state: s.sessionId === "work-52" ? "stale" : "idle" })),
    router: { routerSessionId: routerSession.sessionId },
  };
  const { service } = createDecisionService(async (_prompt, smartRouter) => {
    const response = await GatewayRuntime.prototype.handleExtensionRequest.call({
      smartRouter, gatewayWorkerManager: { listSessions: async () => entries }, registry: { readSnapshot: async () => snapshot },
    } as never, { operation: "router_sessions", sourceSessionId: routerSession.sessionId, turnId: "active-test", includeRecent: true }) as {
      truncated: boolean; sessions: { sessionId: string; recentTopics?: string[] }[];
    };
    assert.equal(response.truncated, false);
    assert.equal(response.sessions.length, 53);
    assert.equal(response.sessions[0].recentTopics, undefined);
    assert.equal(response.sessions.at(-1)?.sessionId, "work-51");
    for (const row of response.sessions.slice(1)) assert.deepEqual(row.recentTopics, ["用户: 检查短链\n助手: 已修复, 要提交吗?"]);
    return "已查询";
  });
  assert.equal((await service.planRouterTurn("有哪些活跃会话", "active-test", "有哪些活跃会话")).kind, "meta");
});

test("结构化决策拒绝缺失、跨轮、重复与自投", async () => {
  const { service } = createDecisionService(async () => "unused");
  const valid = {
    kind: "dispatch" as const,
    message: "ok",
    turnId: "turn-1",
    sessionId: "target-1",
    createdAt: 1,
  };
  assert.equal(service.recordDecision(undefined, "turn-1", valid), false);
  assert.equal(service.recordDecision("router-1", undefined, valid), false);

  const { service: svc } = createDecisionService(async (message, current) => {
    const turnId = (message.match(/\[HUB_ROUTING_TURN:([^\]]+)\]/) ?? [])[1];
    assert.equal(current.canReadTopics("router-1", "wrong-turn", "other", true), false);
    assert.equal(current.canReadTopics("router-1", turnId, "router-1", true), false);
    for (const id of ["a", "b", "c", "d"]) assert.equal(current.canReadTopics("router-1", turnId, id, false), true);
    assert.equal(current.canReadTopics("router-1", turnId, "e", false), false);
    assert.equal(current.canReadTopics("router-1", turnId, "active-5", true), true);
    assert.equal(current.canReadTopics("router-1", turnId, "active-5", true), false);
    assert.equal(current.recordDecision("router-1", "wrong-turn", valid), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      ...valid,
      sessionId: "router-1",
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, { ...valid, message: " " }), false);
    assert.equal(current.recordDecision("router-1", turnId, valid), true);
    assert.equal(current.recordDecision("router-1", turnId, valid), false);
    return "决策已提交";
  });
  const plan = await svc.planRouterTurn("继续排查短链问题", "turn-1", "继续排查短链问题");
  assert.equal(plan.kind, "dispatch");
  if (plan.kind === "dispatch") {
    assert.equal(plan.decision.sessionId, "target-1");
  }
});

test("路由模型在决策后报错时仍返回已记录决策, 不触发二次处理", async () => {
  const { service } = createDecisionService(async (message, current) => {
    const turnId = (message.match(/\[HUB_ROUTING_TURN:([^\]]+)\]/) ?? [])[1] ?? "";
    current.recordDecision("router-1", turnId, {
      kind: "dispatch",
      message: "继续排查短链问题",
      turnId,
      sessionId: "target-1",
      createdAt: 1,
    });
    throw new Error("模型在决策后出错");
  });
  const plan = await service.planRouterTurn("继续排查短链问题", "turn-2", "继续排查短链问题");
  assert.equal(plan.kind, "dispatch");
});

test("紧接微信列表查询的短句可重新查状态并直接回复, 不能无依据复述", async () => {
  const context = { summaries: [{ status: "meta", exchange: { user: "目前有哪些活跃会话", assistant: "3 个" } }] };
  const { service } = createDecisionService(async (prompt, current) => {
    assert.match(prompt, /目前有哪些活跃会话/);
    assert.match(prompt, /初步意图: followup/);
    current.recordToolCall("router-1", "router_sessions", {});
    return "目前有 2 个活跃会话";
  });
  assert.deepEqual(await service.planRouterTurn("现在呢", "turn-f", "现在呢", context),
    { kind: "meta", reply: "目前有 2 个活跃会话" });
  const stale = createDecisionService(async () => "还是 3 个");
  assert.equal((await stale.service.planRouterTurn("现在呢", "turn-s", "现在呢", context)).kind, "none");
  assert.equal(classifyRouterIntent("继续排查短链问题", context), "business");
  assert.equal(classifyRouterIntent("现在呢", { summaries: [{ status: "meta" }] }), "business");
});

test("审核决策只能引用本轮可见审核版本, 不能重复或跨轮决定", async () => {
  const review = { reviewId: "r1", version: 2, title: "方案" };
  const decision = { ...review, kind: "review" as const, decision: "request_changes" as const, turnId: "rt", createdAt: 1 };
  const { service } = createDecisionService(async (_, current) => {
    assert.equal(current.recordDecision("router-1", "rt", { ...decision, version: 1 }), false);
    assert.equal(current.recordDecision("router-1", "rt", { ...decision, reviewId: "r2" }), false);
    assert.equal(current.recordDecision("router-1", "rt", decision), true);
    assert.equal(current.recordDecision("router-1", "rt", decision), false);
    return "已记录";
  });
  assert.equal((await service.planRouterTurn("第二项删掉", "rt", "第二项删掉", { summaries: [], reviews: [review] })).kind, "review");
  assert.equal(service.recordDecision("router-1", "rt", decision), false);
});

test("业务问题无决策时返回 none, 不采信模型自己回答", async () => {
  const { service } = createDecisionService(async () => "模型自己分析出的业务答案");
  const plan = await service.planRouterTurn("继续排查短链问题", "turn-3", "继续排查短链问题");
  assert.equal(plan.kind, "none");
});

test("路由信封携带有界上下文, 不含业务原文以外的工具大结果", () => {
  const envelope = buildRouterTurnEnvelope("turn-4", "原始问题", "business", {
    defaultTarget: "#12 短链排查",
    clarification: { question: "请选择目标", candidates: ["#12 短链排查"] },
    summaries: [{ status: "delivered", target: "#7 日报" }],
  });
  assert.match(envelope, /默认工作目标: #12 短链排查/u);
  assert.match(envelope, /未完成澄清: 请选择目标/u);
  assert.match(envelope, /delivered -> #7 日报/u);
  assert.match(buildRouterPrompt(), /只投递一次/u);
  assert.ok(envelope.endsWith("原始用户消息: 原始问题"));
});

test("router_direct 与模型指令失败不回退重投, 仅业务轮次允许一次兜底", async () => {
  const modelService = {
    hasPending: async () => false,
    onPromptFailure: async () => true,
    onPromptSuccess: async () => undefined,
    initializeRouterModel: async () => undefined,
  } as never;
  const createFailingService = () => {
    let calls = 0;
    const workerManager = {
      getAvailableOwner: async () => ({ instanceId: "instance-1", sessionId: "router-1" }),
      prompt: async () => {
        calls += 1;
        if (calls === 1) {
          throw new WorkerModelError("model_error");
        }
        return "重试成功";
      },
    };
    const service = new SmartRouterService(
      {} as never,
      {} as never,
      createRegistry() as never,
      workerManager as never,
      modelService,
    );
    return { service, getCalls: () => calls };
  };

  const direct = createFailingService();
  await assert.rejects(direct.service.promptRouterTurn("当前有哪些活跃会话？"), /模型失败/u);
  assert.equal(direct.getCalls(), 1, "router_direct 不应回退重投");

  const business = createFailingService();
  await business.service.promptRouterTurn("继续排查短链问题");
  assert.equal(business.getCalls(), 2, "业务轮次允许一次可恢复兜底重试");
});

test("路由固定规则暴露会话生命周期工具并强调项目与强制关闭边界", () => {
  const prompt = buildRouterPrompt();
  for (const tool of [
    "router_list_projects",
    "router_create_session",
    "router_resume_session",
    "router_stop_session",
    "router_abort_session",
  ]) {
    assert.match(prompt, new RegExp(tool));
  }
  assert.match(prompt, /禁止猜路径/);
  assert.match(prompt, /只有用户明确说强制关闭/);
  assert.match(prompt, /不能关闭路由入口自身/);
  assert.match(prompt, /不能中断路由入口自身/);
});

test("生命周期决策只接受合法字段并拒绝重复、路径、空任务和路由入口", async () => {
  const run = async (
    text: string,
    check: (current: SmartRouterService, turnId: string) => void,
  ): Promise<RouterPlan> => {
    const { service } = createDecisionService(async (message, current) => {
      const turnId = (message.match(/\[HUB_ROUTING_TURN:([^\]]+)\]/) ?? [])[1] ?? "";
      check(current, turnId);
      return "决策已提交";
    });
    return service.planRouterTurn(text, "turn-life", text);
  };
  const createdAt = 1;

  const createPlan = await run("创建一个前台会话, 探索一下微信会话记录查询", (current, turnId) => {
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "create", turnId, projectAlias: "", createdAt,
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "create", turnId, projectAlias: "D:/demo", createdAt,
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "create", turnId, projectAlias: "demo", task: "   ", createdAt,
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "create", turnId, projectAlias: "demo", mode: "terminal" as never, createdAt,
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "create", turnId, projectAlias: "demo", name: "探索", mode: "ui", task: "探索一下微信会话记录查询", createdAt,
    }), true);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "create", turnId, projectAlias: "demo", createdAt,
    }), false);
  });
  assert.equal(createPlan.kind, "create");
  if (createPlan.kind === "create") {
    assert.equal(createPlan.decision.projectAlias, "demo");
    assert.equal(createPlan.decision.mode, "ui");
    assert.equal(createPlan.decision.task, "探索一下微信会话记录查询");
  }

  const resumePlan = await run("恢复短链会话继续排查", (current, turnId) => {
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "resume", turnId, sessionId: "router-1", createdAt,
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "resume", turnId, sessionId: "shortlink", task: " ", createdAt,
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "resume", turnId, sessionId: "shortlink", task: "继续排查", createdAt,
    }), true);
  });
  assert.equal(resumePlan.kind, "resume");

  const stopPlan = await run("强制关闭短链会话", (current, turnId) => {
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "stop", turnId, sessionId: "router-1", force: true, createdAt,
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "stop", turnId, sessionId: "shortlink", force: "yes" as never, createdAt,
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "stop", turnId, sessionId: "shortlink", force: true, createdAt,
    }), true);
  });
  assert.equal(stopPlan.kind, "stop");

  const abortPlan = await run("中断当前任务", (current, turnId) => {
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "abort", turnId, sessionId: "router-1", createdAt,
    }), false);
    assert.equal(current.recordDecision("router-1", turnId, {
      kind: "abort", turnId, createdAt,
    }), true);
  });
  assert.equal(abortPlan.kind, "abort");
  if (abortPlan.kind === "abort") {
    assert.equal(abortPlan.decision.sessionId, undefined);
  }
});

test("扩展 IPC 受控工具提交生命周期决策并只读列出授权项目", async () => {
  let recorded: Record<string, unknown> | undefined;
  const smartRouter = {
    recordDecision: (_source: string, _turnId: string, decision: Record<string, unknown>) => {
      recorded = decision;
      return true;
    },
    recordToolCall: () => undefined,
  };
  const lifecycle = {
    listProjects: async () => ({
      defaultProject: "demo",
      projects: [{ alias: "demo", displayName: "演示项目", isDefault: true }],
    }),
  };
  const response = await GatewayRuntime.prototype.handleExtensionRequest.call(
    { smartRouter, sessionLifecycle: lifecycle } as never,
    {
      operation: "router_create_session",
      project: "demo",
      name: "探索",
      mode: "ui",
      task: "探索一下微信会话记录查询",
      turnId: "turn-ipc",
      sourceSessionId: "router-1",
    },
  ) as { accepted?: boolean };
  assert.equal(response.accepted, true);
  assert.equal(recorded?.kind, "create");
  assert.equal(recorded?.projectAlias, "demo");
  assert.equal(recorded?.mode, "ui");
  assert.equal(recorded?.task, "探索一下微信会话记录查询");

  const projects = await GatewayRuntime.prototype.handleExtensionRequest.call(
    { smartRouter, sessionLifecycle: lifecycle } as never,
    { operation: "router_list_projects", sourceSessionId: "router-1" },
  ) as { projects: Array<{ alias: string }> };
  assert.deepEqual(projects.projects.map((entry) => entry.alias), ["demo"]);
});
