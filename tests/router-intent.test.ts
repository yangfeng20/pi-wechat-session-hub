import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRouterTurnEnvelope,
  classifyRouterIntent,
} from "../src/router/intent-router.ts";
import { SmartRouterService } from "../src/router/smart-router-service.ts";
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

test("路由轮次信封要求业务问题调用 router_dispatch 或 router_ask_user", () => {
  const envelope = buildRouterTurnEnvelope("turn-1", "继续排查短链问题", "business");
  assert.match(envelope, /\[HUB_ROUTING_TURN:turn-1\]/);
  assert.match(envelope, /router_dispatch/);
  assert.match(envelope, /router_ask_user/);
  assert.match(envelope, /不要用 bash\/read\/edit\/write/);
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
    assert.equal(current.canReadTopics("router-1", "wrong-turn", "other"), false);
    assert.equal(current.canReadTopics("router-1", turnId, "router-1"), false);
    for (const id of ["a", "b", "c", "d"]) assert.equal(current.canReadTopics("router-1", turnId, id), true);
    assert.equal(current.canReadTopics("router-1", turnId, "e"), false);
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
  assert.match(envelope, /只投递一次/u);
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
