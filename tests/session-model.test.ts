import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { validateConfiguration } from "../src/config/validation.ts";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import {
  classifyModelMessage,
  matchModelsByQuery,
  parseModelCommandArgument,
  parseModelSelectionReply,
} from "../src/router/model-intent.ts";
import { isPendingExpired, SessionModelStore } from "../src/router/model-store.ts";
import { SessionModelService } from "../src/router/session-model-service.ts";
import { RouterPromptError, SmartRouterService } from "../src/router/smart-router-service.ts";
import { WorkerModelError, type WorkerModel } from "../src/runtime/worker-model.ts";

const hunyuanFree: WorkerModel = { provider: "tencent", id: "hunyuan-free", name: "混元 HY4 Flash" };
const hunyuanPro: WorkerModel = { provider: "tencent", id: "hunyuan-pro", name: "混元 Pro" };
const deepseek: WorkerModel = { provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" };
const gpt: WorkerModel = { provider: "openrouter", id: "openai/gpt-4o", name: "GPT-4o" };
const AVAILABLE: WorkerModel[] = [hunyuanFree, hunyuanPro, deepseek, gpt];

interface SwitchCall {
  sessionId: string;
  model: WorkerModel;
}

interface EnvironmentOptions {
  configuredModel?: { provider: string; id: string };
  fallbackModels?: string[];
  current?: WorkerModel;
  available?: WorkerModel[];
  failOnSwitchCall?: number;
  failModels?: string[];
  wrongReadback?: boolean;
  promptError?: Error;
  promptHook?: () => void;
  ownerState?: string;
  noOwner?: boolean;
  defaultTarget?: string | null;
  routerSessionId?: string | null;
}

interface Environment {
  directory: string;
  lease: GatewayLease;
  store: SessionModelStore;
  service: SessionModelService;
  smartRouter: SmartRouterService;
  switchCalls: SwitchCall[];
  promptMessages: string[];
  resumeCalls: string[];
  get promptCalls(): number;
  setFailOnSwitchCall(value: number | undefined): void;
  setPromptError(value: Error | undefined): void;
  setAvailable(value: WorkerModel[]): void;
  setCurrentModel(value: WorkerModel): void;
}

async function createEnvironment(t: TestContext, options: EnvironmentOptions = {}): Promise<Environment> {
  const directory = await mkdtemp(join(tmpdir(), "pi-session-model-"));
  const lease = await GatewayLease.acquire(directory);
  t.after(async () => {
    await lease.release().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });
  const store = new SessionModelStore(directory, lease);
  let available = options.available ?? AVAILABLE;
  let current = options.current ?? deepseek;
  const switchCalls: SwitchCall[] = [];
  const promptMessages: string[] = [];
  const resumeCalls: string[] = [];
  let switchCallCount = 0;
  let failOnSwitchCall = options.failOnSwitchCall;
  let promptError = options.promptError;
  let promptCalls = 0;
  let ownerAvailable = !options.noOwner;

  const sessionList = {
    router: { sessionId: "router", publicIndex: 1, name: "智能路由", projectAlias: "demo", sessionFile: "router.jsonl", cwd: "D:/demo", mode: "background", state: "active", lastActivityAt: "2026-12-18T00:00:00.000Z" },
    shortlink: { sessionId: "shortlink", publicIndex: 12, name: "短链排查", projectAlias: "demo", sessionFile: "shortlink.jsonl", cwd: "D:/demo", mode: "background", state: "active", lastActivityAt: "2026-12-18T00:00:00.000Z" },
    daily: { sessionId: "daily", publicIndex: 7, name: "日报", projectAlias: "demo", sessionFile: "daily.jsonl", cwd: "D:/demo", mode: "background", state: "active", lastActivityAt: "2026-12-18T00:00:00.000Z" },
    namedHunyuan: { sessionId: "named-hunyuan", publicIndex: 99, name: "混元", projectAlias: "demo", sessionFile: "hunyuan.jsonl", cwd: "D:/demo", mode: "background", state: "active", lastActivityAt: "2026-12-18T00:00:00.000Z" },
  };
  const defaultTarget = options.defaultTarget === undefined ? "shortlink" : options.defaultTarget;
  const routerSessionId = options.routerSessionId === undefined ? "router" : options.routerSessionId;

  const workerManager = {
    getAvailableOwner: async () => ownerAvailable
      ? { instanceId: "instance-1", sessionId: "router", mode: "background", state: options.ownerState ?? "idle" }
      : undefined,
    inspectModels: async () => ({ current, available }),
    setSessionModel: async (sessionId: string, model: WorkerModel) => {
      switchCallCount += 1;
      if (switchCallCount === failOnSwitchCall || options.failModels?.includes(model.id)) {
        throw new WorkerModelError("model_not_found");
      }
      switchCalls.push({ sessionId, model });
      current = model;
      return options.wrongReadback ? gpt : model;
    },
    prompt: async (_sessionId: string, message: string) => {
      promptCalls += 1;
      promptMessages.push(message);
      options.promptHook?.();
      if (promptError) {
        throw promptError;
      }
      return "目标会话回复";
    },
    resume: async (sessionId: string) => {
      resumeCalls.push(sessionId);
      ownerAvailable = true;
    },
  };

  const configStore = {
    load: async () => ({ config: { routing: options.configuredModel ? { model: options.configuredModel, fallbackModels: options.fallbackModels } : {} } }),
    update: async () => undefined,
  };

  const registry = {
    readSnapshot: async () => ({
      gateway: null,
      instances: {},
      routes: {},
      sessions: sessionList,
      router: {
        mode: "smart",
        ...(routerSessionId ? { routerSessionId } : {}),
        ...(defaultTarget ? { defaultTargetSessionId: defaultTarget } : {}),
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    }),
    setRouterState: async () => undefined,
    setRoute: async () => undefined,
  };

  const service = new SessionModelService({
    store,
    workerManager: workerManager as never,
    registry: registry as never,
    configStore: configStore as never,
  });
  const smartRouter = new SmartRouterService(
    configStore as never,
    {} as never,
    registry as never,
    workerManager as never,
    service,
  );

  return {
    directory,
    lease,
    store,
    service,
    smartRouter,
    switchCalls,
    promptMessages,
    resumeCalls,
    get promptCalls() { return promptCalls; },
    setFailOnSwitchCall(value) { failOnSwitchCall = value; },
    setPromptError(value) { promptError = value; },
    setAvailable(value) { available = value; },
    setCurrentModel(value) { current = value; },
  };
}

test("M1 自然语言模型指令确定性识别, 否定/引用/疑问锚定后不误触", () => {
  assert.equal(classifyModelMessage("路由模型换成 HY4 Flash").kind, "select");
  assert.equal(classifyModelMessage("路由换成免费的那个混元").kind, "select");
  assert.equal(classifyModelMessage("有哪些模型可以用").kind, "list");
  assert.equal(classifyModelMessage("路由现在用的什么模型").kind, "status");
  assert.equal(classifyModelMessage("路由恢复默认模型").kind, "default");
  assert.equal(classifyModelMessage("当前工作会话切回上一个模型").kind, "previous");
  assert.equal(classifyModelMessage("把短链排查那个会话换成 DeepSeek").kind, "select");
  assert.equal(classifyModelMessage("日报会话换成免费的混元").kind, "select");
  assert.equal(classifyModelMessage("路由恢复默认模型吧").kind, "none");
  assert.equal(classifyModelMessage("恢复默认模型吗?").kind, "none");

  for (const text of [
    "他说路由换成 HY4 Flash",
    "路由能换成 HY4 Flash 吗?",
    "不要把路由换成 HY4 Flash",
    "不要恢复默认模型",
    "别切回上一个模型",
    "我在讨论把模型换成 HY4 Flash 的功能",
    "把日报改成 markdown",
    "继续排查短链问题",
  ]) {
    assert.equal(classifyModelMessage(text).kind, "none", text);
  }
});

test("M1 命令参数与关键词匹配保留完整 provider/id, 接续序号排除无关数字", () => {
  assert.deepEqual(parseModelCommandArgument("list"), { kind: "list" });
  assert.deepEqual(parseModelCommandArgument("status"), { kind: "status" });
  assert.deepEqual(parseModelCommandArgument("default"), { kind: "default" });
  assert.deepEqual(parseModelCommandArgument("previous"), { kind: "previous" });
  assert.deepEqual(parseModelCommandArgument("2"), { kind: "index", index: 2 });
  assert.equal(parseModelCommandArgument("能换成混元吗").kind, "none");
  assert.deepEqual(parseModelCommandArgument("openrouter/deepseek-chat"), { kind: "select", query: "openrouter/deepseek-chat" });
  assert.deepEqual(matchModelsByQuery(AVAILABLE, "HY4 Flash"), [hunyuanFree]);
  assert.deepEqual(matchModelsByQuery(AVAILABLE, "免费的那个混元"), [hunyuanFree]);
  assert.equal(matchModelsByQuery(AVAILABLE, "混元").length, 2);
  assert.deepEqual(matchModelsByQuery(AVAILABLE, "openrouter/openai/gpt-4o"), [gpt]);
  assert.equal(parseModelSelectionReply("2"), 2);
  assert.equal(parseModelSelectionReply("用第2个"), 2);
  assert.equal(parseModelSelectionReply("把4个会话改成日报"), undefined);
  assert.equal(parseModelSelectionReply("继续排查短链"), undefined);
});

test("M1 真实入口解析: 路由/日报/短链排查/当前工作目标落到正确会话", async (t) => {
  const cases: Array<{ text: string; current?: WorkerModel; sessionId: string; model: WorkerModel }> = [
    { text: "路由模型换成 HY4 Flash", sessionId: "router", model: hunyuanFree },
    { text: "把短链排查那个会话换成 DeepSeek", current: gpt, sessionId: "shortlink", model: deepseek },
    { text: "日报会话换成免费的混元", sessionId: "daily", model: hunyuanFree },
  ];
  for (const item of cases) {
    const env = await createEnvironment(t, { current: item.current });
    const reply = await env.smartRouter.promptRouterTurn(item.text);
    assert.match(reply, /切换为/, item.text);
    assert.equal(env.switchCalls[0]?.sessionId, item.sessionId, item.text);
    assert.deepEqual(env.switchCalls[0]?.model, item.model, item.text);
    assert.equal(env.promptCalls, 0, item.text);
  }

  const workEnv = await createEnvironment(t);
  await workEnv.store.update("shortlink", (record) => ({
    ...(record ?? { sessionId: "shortlink", current: deepseek, currentVerified: true, verifiedFallback: deepseek, defaultModel: deepseek, updatedAt: "2026-12-18T00:00:00.000Z" }),
    sessionId: "shortlink",
    previous: gpt,
    updatedAt: new Date().toISOString(),
  }));
  await workEnv.smartRouter.promptRouterTurn("当前工作会话切回上一个模型");
  assert.equal(workEnv.switchCalls[0]?.sessionId, "shortlink");
  assert.deepEqual(workEnv.switchCalls[0]?.model, gpt);
});

test("M1 真实入口反例: 否定/引用/疑问/不存在目标/无工作目标均不写模型", async (t) => {
  for (const text of ["不要恢复默认模型", "他说路由换成 HY4 Flash", "路由能换成 HY4 Flash 吗?"]) {
    const env = await createEnvironment(t);
    await env.smartRouter.promptRouterTurn(text);
    assert.equal(env.switchCalls.length, 0, text);
    assert.equal(env.promptCalls, 1, text);
    assert.match(env.promptMessages[0], /HUB_ROUTING_TURN/, text);
  }
  const missingEnv = await createEnvironment(t);
  const missing = await missingEnv.smartRouter.promptRouterTurn("把 #999 会话换成 DeepSeek");
  assert.match(missing, /未找到明确的模型操作目标/);
  assert.equal(missingEnv.switchCalls.length, 0);

  const noWorkEnv = await createEnvironment(t, { defaultTarget: null });
  const noWork = await noWorkEnv.smartRouter.promptRouterTurn("当前工作会话切回上一个模型");
  assert.match(noWork, /当前工作会话未设置或已不存在/);
  assert.equal(noWorkEnv.switchCalls.length, 0);

  const modelNameEnv = await createEnvironment(t);
  const modelName = await modelNameEnv.smartRouter.promptRouterTurn("换成混元");
  assert.match(modelName, /未找到明确的模型操作目标/);
  assert.equal(modelNameEnv.switchCalls.length, 0);
});

test("M3 状态按会话隔离原子持久化, 损坏文件不被覆盖", async (t) => {
  const { directory, store } = await createEnvironment(t);
  await store.update("session-a", () => ({ sessionId: "session-a", current: hunyuanFree, currentVerified: true, updatedAt: new Date().toISOString() }));
  await store.update("session-b", () => ({ sessionId: "session-b", current: deepseek, currentVerified: false, updatedAt: new Date().toISOString() }));
  const snapshot = await store.read();
  assert.equal(snapshot.sessions["session-a"].current?.id, "hunyuan-free");
  assert.equal(snapshot.sessions["session-b"].current?.id, "deepseek-chat");
  await writeFile(join(directory, "session-models.json"), "not-json", "utf8");
  await assert.rejects(store.read(), /不是有效 JSON/);
});

test("M2 切换成功保留上一个可用且不同的兜底, 回读不冒充远端成功", async (t) => {
  const env = await createEnvironment(t);
  await env.service.switchByQuery("router", "router", "HY4 Flash");
  const record = await env.store.get("router");
  assert.deepEqual(record?.current, hunyuanFree);
  assert.deepEqual(record?.previous, deepseek);
  assert.deepEqual(record?.verifiedFallback, deepseek);
  assert.equal(record?.currentVerified, false);

  await env.service.onPromptSuccess("router");
  const confirmed = await env.store.get("router");
  assert.equal(confirmed?.currentVerified, true);
  assert.deepEqual(confirmed?.verifiedFallback, deepseek);
  assert.deepEqual(confirmed?.defaultModel, deepseek);
});

test("M2 切换失败脱敏反馈并恢复已知可用模型, 不误写状态", async (t) => {
  const env = await createEnvironment(t, { failOnSwitchCall: 1 });
  await env.service.status("router", "router");
  const before = await env.store.get("router");
  const reply = await env.service.switchByQuery("router", "router", "HY4 Flash");
  assert.match(reply, /切换失败\(model_not_found\)/);
  assert.match(reply, /已知可用模型/);
  assert.equal(env.switchCalls.length, 1);
  assert.deepEqual(env.switchCalls[0].model, deepseek);
  assert.equal(reply.includes("undefined"), false);
  const after = await env.store.get("router");
  assert.deepEqual(after?.current, before?.current);
  assert.equal(after?.currentVerified, before?.currentVerified);
});

test("切换第三个模型失败时优先恢复刚验证成功的模型", async (t) => {
  const env = await createEnvironment(t, { failOnSwitchCall: 2 });
  await env.service.switchByQuery("router", "router", "HY4 Flash");
  await env.service.onPromptSuccess("router");
  await env.service.switchByQuery("router", "router", "openrouter/openai/gpt-4o");
  assert.deepEqual(env.switchCalls.at(-1)?.model, hunyuanFree);
  assert.deepEqual((await env.store.get("router"))?.current, hunyuanFree);
});

test("M2 /router model 离线恢复与切换不触发业务 prompt", async (t) => {
  const env = await createEnvironment(t);
  await env.service.status("router", "router");
  await env.smartRouter.restoreDefaultModel();
  await env.service.switchByQuery("router", "router", "HY4 Flash");
  await env.smartRouter.restorePreviousModel();
  assert.equal(env.promptCalls, 0);
  assert.ok(env.switchCalls.length >= 2);
});

test("M1 多候选给编号绑定目标, 陈旧候选与过期序号均不误写", async (t) => {
  const env = await createEnvironment(t);
  const listed = await env.service.switchByQuery("router", "router", "混元");
  assert.match(listed, /匹配到 2 个模型/);
  const pendingRecord = await env.store.get("router");
  assert.equal(pendingRecord?.pending?.candidates.length, 2);
  assert.equal(pendingRecord?.pending?.targetSessionId, "router");
  env.setAvailable([deepseek]);
  const stale = await env.service.selectPending("router", 1);
  assert.match(stale, /候选模型已变化/);
  assert.equal(env.switchCalls.length, 0);

  await env.store.update("router", (record) => record && ({
    ...record,
    pending: { query: "混元", candidates: [hunyuanFree, hunyuanPro], targetSessionId: "router", createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() },
  }));
  assert.equal(isPendingExpired((await env.store.get("router"))!.pending!), true);
  const expired = await env.service.selectPending("router", 1);
  assert.match(expired, /已过期/);
  assert.equal(env.switchCalls.length, 0);
});

test("M2 routing.model 仅作路由默认, 不作为业务会话默认且重启不覆盖", async (t) => {
  const env = await createEnvironment(t, { configuredModel: { provider: "openrouter", id: "openai/gpt-4o" } });
  await env.service.status("shortlink", "shortlink");
  const business = await env.store.get("shortlink");
  assert.deepEqual(business?.defaultModel, deepseek);
  await env.service.restoreDefault("shortlink", "shortlink");
  assert.deepEqual(env.switchCalls.at(-1)?.model, deepseek);
  assert.equal(env.switchCalls.some((call) => call.model.id === "openai/gpt-4o"), false);

  await env.service.switchByQuery("router", "router", "HY4 Flash");
  const beforeRestart = await env.store.get("router");
  const restarted = new SessionModelService({
    store: new SessionModelStore(env.directory, env.lease),
    workerManager: {
      getAvailableOwner: async () => ({ instanceId: "i", sessionId: "router", mode: "background", state: "idle" }),
      inspectModels: async () => ({ current: deepseek, available: AVAILABLE }),
      setSessionModel: async () => deepseek,
    } as never,
    registry: { readSnapshot: async () => ({ router: { routerSessionId: "router" }, sessions: {} }) } as never,
    configStore: { load: async () => ({ config: { routing: { model: { provider: "openrouter", id: "openai/gpt-4o" } } } }) } as never,
  });
  const afterRestart = await restarted.status("router", "router");
  assert.match(afterRestart, /混元 HY4 Flash|hunyuan-free/);
  assert.deepEqual((await env.store.get("router"))?.current, beforeRestart?.current);
});

test("路由链校验拒绝无主模型、重复和无效标识", () => {
  const routing = { mode: "smart", routerSessionName: "入口", model: deepseek };
  assert.throws(() => validateConfiguration({ routing: { ...routing, model: undefined, fallbackModels: ["a/b"] } }));
  for (const fallbackModels of [["deepseek/deepseek-chat"], ["a/b", "a/b"], ["invalid"], "a/b"]) {
    assert.throws(() => validateConfiguration({ routing: { ...routing, fallbackModels } }));
  }
  const fallbackModels = ["openrouter/openai/gpt-4o"];
  assert.deepEqual(validateConfiguration({ routing: { ...routing, fallbackModels } }).routing.fallbackModels, fallbackModels);
});

test("目录更新但旧进程缺少新默认模型, 提示刷新, 不把切回旧模型当成真实可用", async t => {
  const env = await createEnvironment(t, { configuredModel: gpt, available: [deepseek], failModels: [gpt.id] });
  const message = await env.service.restoreDefault("router", "router");
  assert.match(message, /当前 Pi 进程.*\/wx restart/);
  assert.doesNotMatch(message, /已恢复已知可用模型/);
  await assert.rejects(env.smartRouter.planRouterTurn("有哪些会话", "route-old", "有哪些会话"), /\/wx restart/);
  assert.equal(env.promptCalls, 0);
  env.setAvailable(AVAILABLE);
  env.setCurrentModel(gpt);
  const plan = await env.smartRouter.planRouterTurn("有哪些会话", "route-new", "有哪些会话");
  assert.equal(plan.kind, "meta");
  assert.equal((await env.store.get("router"))?.current?.id, gpt.id);
});

test("入口查询空响应遇到下线, 同轮跳过缺失模型, 下一轮重新优先主模型", async t => {
  let calls = 0;
  const env = await createEnvironment(t, {
    configuredModel: hunyuanFree, fallbackModels: ["gone/model", "openrouter/openai/gpt-4o"],
    promptHook: () => {
      if (++calls === 1) throw new WorkerModelError("model_not_found", "unavailable");
    },
  });
  await env.service.status("router", "router");
  const plan = await env.smartRouter.planRouterTurn("现在有哪些会话活跃", "route-1", "现在有哪些会话活跃");
  assert.equal(plan.kind, "meta");
  assert.match(plan.notice ?? "", /备用/);
  assert.deepEqual(env.switchCalls.map(x => x.model.id), [hunyuanFree.id, gpt.id]);
  assert.equal(env.promptMessages[0], env.promptMessages[1]);
  assert.equal((await env.store.get("router"))?.currentVerified, true);
  await env.smartRouter.planRouterTurn("现在有哪些会话活跃", "route-2", "现在有哪些会话活跃");
  assert.equal(env.switchCalls.at(-1)?.model.id, hunyuanFree.id);
  assert.equal(env.promptCalls, 3);
});

test("接到创建决策后模型失败, 沿用唯一决策且不再投递", async t => {
  const env = await createEnvironment(t, {
    configuredModel: deepseek, fallbackModels: ["tencent/hunyuan-free"],
    promptHook: () => {
      assert.ok(env.smartRouter.recordDecision("router", "route-create", {
        kind: "create", projectAlias: "demo", turnId: "route-create", mode: "background", createdAt: Date.now(),
      }));
      throw new WorkerModelError("model_timeout", "transient");
    },
  });
  const plan = await env.smartRouter.planRouterTurn("新建会话", "route-create", "新建会话");
  assert.equal(plan.kind, "create");
  assert.equal(env.promptCalls, 1);
  assert.equal(env.switchCalls.length, 0);
});

test("入口已操作、权限问题或状态不明均不切换; 链耗尽每个候选只走一次", async t => {
  for (const scenario of ["tool", "auth", "rpc", "exhausted"]) {
    const env = await createEnvironment(t, {
      configuredModel: deepseek, fallbackModels: ["tencent/hunyuan-free"],
      promptHook: () => {
        if (scenario === "tool") env.smartRouter.recordToolCall("router", "router_set_default");
        if (scenario === "auth") throw new WorkerModelError("model_unauthorized");
        if (scenario === "rpc") throw new Error("内部错误原文");
        throw new WorkerModelError("model_rate_limited", "quota");
      },
    });
    await assert.rejects(env.smartRouter.planRouterTurn("有哪些会话", "route-f", "有哪些会话"),
      error => error instanceof RouterPromptError && !error.message.includes("内部错误原文"));
    assert.equal(env.promptCalls, scenario === "exhausted" ? 2 : 1);
    assert.equal(env.switchCalls.length, scenario === "exhausted" ? 1 : 0);
  }
});

test("手动指定入口模型仍有效, 恢复默认后重新遵循配置", async t => {
  const env = await createEnvironment(t, { configuredModel: deepseek, fallbackModels: ["tencent/hunyuan-free"] });
  await env.service.switchByQuery("router", "router", "HY4 Flash");
  await env.smartRouter.planRouterTurn("有哪些会话", "one", "有哪些会话");
  assert.equal(env.switchCalls.at(-1)?.model.id, hunyuanFree.id);
  await env.service.restoreDefault("router", "router");
  await env.smartRouter.planRouterTurn("有哪些会话", "two", "有哪些会话");
  assert.equal(env.switchCalls.at(-1)?.model.id, deepseek.id);
});

test("M2 有 dispatch 尝试或 canRetry=false 时仅恢复兜底, 不重投且反馈脱敏", async (t) => {
  const env = await createEnvironment(t);
  await env.service.switchByQuery("router", "router", "HY4 Flash");
  env.setPromptError(new WorkerModelError("model_error"));
  await assert.rejects(
    env.smartRouter.promptWithFallback("router", "继续排查短链", undefined, false, false),
    RouterPromptError,
  );
  assert.equal(env.promptCalls, 1);
  assert.equal((await env.store.get("router"))?.current?.id, "deepseek-chat");
});

test("M2 模型失败且无副作用时用兜底重试一次", async (t) => {
  const env = await createEnvironment(t);
  await env.service.switchByQuery("router", "router", "HY4 Flash");
  let callCount = 0;
  const workerWithRetry = {
    getAvailableOwner: async () => ({ instanceId: "instance-1", sessionId: "router", mode: "background", state: "idle" }),
    inspectModels: async () => ({ current: hunyuanFree, available: AVAILABLE }),
    setSessionModel: async (_sessionId: string, model: WorkerModel) => model,
    prompt: async () => {
      callCount += 1;
      if (callCount === 1) {
        throw new WorkerModelError("model_error");
      }
      return "目标会话回复";
    },
    resume: async () => undefined,
  };
  const retryRouter = new SmartRouterService(
    {} as never,
    {} as never,
    { readSnapshot: async () => ({ gateway: null, instances: {}, routes: {}, sessions: {}, router: { mode: "smart", routerSessionId: "router", updatedAt: "2026-12-18T00:00:00.000Z" } }) } as never,
    workerWithRetry as never,
    env.service,
  );
  assert.equal(await retryRouter.promptWithFallback("router", "继续排查短链", undefined, true, true), "目标会话回复");
  assert.equal(callCount, 2);
});

test("M3 A成功→B成功→B后续404恢复A且不反弹, 未确认B后切C失败仍回A", async (t) => {
  const env = await createEnvironment(t);
  await env.service.switchByQuery("router", "router", "HY4 Flash");
  await env.service.onPromptSuccess("router");
  assert.equal((await env.store.get("router"))?.verifiedFallback?.id, "deepseek-chat");

  env.setPromptError(new WorkerModelError("model_not_found"));
  await assert.rejects(env.smartRouter.promptWithFallback("router", "继续排查短链", undefined, false, false), RouterPromptError);
  const restored = await env.store.get("router");
  assert.equal(restored?.current?.id, "deepseek-chat");
  assert.equal(restored?.verifiedFallback, undefined);
  assert.equal(restored?.previous, undefined);
  const switchCount = env.switchCalls.length;
  await assert.rejects(env.smartRouter.promptWithFallback("router", "继续排查短链", undefined, false, false), RouterPromptError);
  assert.equal(env.switchCalls.length, switchCount);
  assert.equal(env.switchCalls.some((call) => call.model.id === "hunyuan-free"), true);
  assert.equal((await env.store.get("router"))?.current?.id, "deepseek-chat");

  const chain = await createEnvironment(t);
  await chain.service.switchByQuery("router", "router", "HY4 Flash");
  await chain.service.switchByQuery("router", "router", "openrouter/openai/gpt-4o");
  assert.equal((await chain.store.get("router"))?.verifiedFallback?.id, "deepseek-chat");
  chain.setPromptError(new WorkerModelError("model_not_found"));
  await assert.rejects(chain.smartRouter.promptWithFallback("router", "继续排查短链", undefined, false, false), RouterPromptError);
  assert.equal((await chain.store.get("router"))?.current?.id, "deepseek-chat");
});

test("用实际 HY4 标识筛选免费候选, 直接回复序号仍指向日报会话", async (t) => {
  const available = ["opencode-zen-free/hy4-flash-free", "workbuddy-ai/hy4flash-free", "other/hy4-flash"].map(id => ({ provider: "magpie", id }));
  const env = await createEnvironment(t, { available });
  const list = await env.smartRouter.promptRouterTurn("日报会话换成免费的混元");
  assert.match(list, /匹配到 2 个模型/);
  assert.equal(env.switchCalls.length, 0);
  await env.smartRouter.promptRouterTurn("2");
  assert.deepEqual(env.switchCalls, [{ sessionId: "daily", model: available[1] }]);
  assert.equal(env.promptCalls, 0);
});

test("M3 非模型异常不切换且反馈脱敏, 业务不重投", async (t) => {
  const env = await createEnvironment(t);
  await env.service.switchByQuery("router", "router", "HY4 Flash");
  env.setPromptError(new Error("sk-secret 业务失败原文 404"));
  let caught: unknown;
  try {
    await env.smartRouter.promptWithFallback("router", "继续排查短链", undefined, true, true);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof RouterPromptError);
  assert.equal(caught.message.includes("sk-secret"), false);
  assert.match(caught.message, /业务处理失败/);
  assert.equal(env.promptCalls, 1);
  assert.equal((await env.store.get("router"))?.current?.id, "hunyuan-free");
  assert.equal(env.switchCalls.length, 1);
});

test("M3 回读不一致与忙时拒绝均不写入模型状态", async (t) => {
  const mismatch = await createEnvironment(t, { wrongReadback: true });
  await mismatch.service.status("router", "router");
  const before = await mismatch.store.get("router");
  const reply = await mismatch.service.switchByQuery("router", "router", "HY4 Flash");
  assert.match(reply, /切换失败\(model_verification_failed\)/);
  assert.deepEqual((await mismatch.store.get("router"))?.current, before?.current);

  const busy = await createEnvironment(t, { ownerState: "running" });
  await busy.service.status("router", "router");
  const replyBusy = await busy.service.switchByQuery("router", "router", "HY4 Flash");
  assert.match(replyBusy, /正在执行任务/);
  assert.equal(busy.switchCalls.length, 0);
});

test("M3 成功确认时存储故障不触发重试, 已保存会话先恢复 owner", async (t) => {
  const env = await createEnvironment(t, { noOwner: true });
  env.service.onPromptSuccess = async () => {
    throw new Error("store write failed");
  };
  const reply = await env.smartRouter.promptWithFallback("router", "继续排查短链", undefined, true, true);
  assert.equal(reply, "目标会话回复");
  assert.equal(env.promptCalls, 1);

  const saved = await createEnvironment(t, { noOwner: true });
  const prepared = await saved.service.prepareTarget("shortlink");
  assert.equal(prepared, undefined);
  assert.equal(saved.resumeCalls[0], "shortlink");
});
