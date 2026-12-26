import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ReviewService } from "../src/review/service.ts";
import { ReviewStore } from "../src/review/store.ts";
import { WechatHistory } from "../src/router/wechat-history.ts";
import { buildRouterTurnEnvelope } from "../src/router/intent-router.ts";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import type { RouterEnvelopeContext } from "../src/router/intent-router.ts";
import { readRecentTopics } from "../src/router/session-topics.ts";
import { InboundAttachmentService } from "../src/gateway/inbound-attachments.ts";
import type { PromptMedia } from "../src/gateway/inbound-images.ts";
import { TEST_PNG } from "./fixtures/test-png.ts";
import { RouterCoordinator } from "../src/router/router-coordinator.ts";
import { RouterPromptError, type RouterPlan, SmartRouterService } from "../src/router/smart-router-service.ts";
import { RouterTurnStore } from "../src/router/router-turn-store.ts";
import type { SessionLifecycleService } from "../src/gateway/session-lifecycle-service.ts";
import { hasExplicitForceIntent } from "../src/gateway/session-lifecycle.ts";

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
  download?: () => Promise<Buffer>;
  onMedia?: (media?: PromptMedia) => void;
  plan?: RouterPlan;
  defaultTarget?: string;
  failTarget?: boolean;
  sessions?: Session[];
  busyOnce?: boolean;
  modelPending?: boolean;
  sessionLifecycle?: Partial<SessionLifecycleService>;
  review?: boolean;
  independentTasks?: ConstructorParameters<typeof RouterCoordinator>[0]["independentTasks"];
}

interface Environment {
  coordinator: RouterCoordinator;
  history: WechatHistory;
  reviews: ReviewService;
  continued: string[];
  store: RouterTurnStore;
  directory: string;
  targetPrompts: Array<{ sessionId: string; message: string; instanceId?: string }>;
  planned: string[];
  contexts: RouterEnvelopeContext[];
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
  const planned: string[] = [];
  const contexts: RouterEnvelopeContext[] = [];
  const fakeService = {
    get modelService() {
      return {
        hasPending: async () => modelPending,
      };
    },
    planRouterTurn: async (text: string, _turn: string, _original: string, context: RouterEnvelopeContext) => {
      planned.push(text);
      contexts.push(context);
      return plan;
    },
    promptWithFallback: async (sessionId: string, message: string, instanceId?: string, _router?: boolean, _retry?: boolean, media?: PromptMedia) => {
      options.onMedia?.(media);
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
  const history = new WechatHistory(store);
  const continued: string[] = [];
  const reviews = new ReviewService(new ReviewStore(directory, lease), {
    notifyInteractive: async (notice: { text: string; review?: { reviewId: string; version: number } }) =>
      history.sent("wx", notice.text, "notice", notice.review).then(() => ({ kind: "sent" })),
  } as never, { resume: async () => undefined } as never, async (id, message) => {
    continued.push(id + ":" + message);
    return "收到";
  });
  const deps = {
    independentTasks: options.independentTasks,
    ...(options.review ? { reviews } : {}),
    smartRouter: fakeService as unknown as SmartRouterService,
    attachmentService: new InboundAttachmentService(directory, options.download ?? (async () => TEST_PNG)),
    store,
    registry: registry as never,
    workerManager: workerManager as never,
    configStore: configStore as never,
    ...(options.sessionLifecycle ? { sessionLifecycle: options.sessionLifecycle as SessionLifecycleService } : {}),
  };
  return {
    coordinator: new RouterCoordinator(deps), history, reviews, continued,
    store,
    directory,
    targetPrompts,
    planned,
    contexts,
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

const correction = "修改一下吧，年度工作梳理不要提。然后还有ma的一个需求，目前是在开发中。";

test("独立任务只接受当轮候选和原文要求, 不派发默认会话, 重复消息不重跑", async t => {
  const calls: unknown[] = [];
  const decision = { kind: "task" as const, turnId: "one", createdAt: Date.now(), taskId: "links",
    additionalInstructions: "只查首页" };
  const env = await createEnvironment(t, {
    plan: { kind: "task", decision },
    independentTasks: {
      candidates: async () => [
        { taskId: "links", name: "文档链接-{date}", aliases: ["检查文档链接"] },
        { taskId: "images", name: "图片整理", aliases: ["整理图片"] },
      ],
      inbound: async input => { calls.push(input); return "已受理"; },
    },
  });
  const msg = { routeId: "wx", messageId: "run", text: "帮我检查文档链接, 只查首页" };
  assert.match(await env.coordinator.coordinate(msg), /已受理/);
  await env.coordinator.coordinate(msg);
  assert.deepEqual(env.contexts[0].tasks?.map(t => t.taskId), ["links"]);
  assert.match(buildRouterTurnEnvelope("t", msg.text, "business", env.contexts[0]), /检查文档链接/);
  for (const text of ["帮我检查文档链接", "不要检查文档链接, 只查首页", "如何检查文档链接, 只查首页", "整理图片, 只查首页"]) {
    assert.match(await env.coordinator.coordinate({ ...msg, text, messageId: text }), /未执行/);
  }
  assert.deepEqual(calls, [{ taskId: "links", additionalInstructions: "只查首页" }]);
  assert.deepEqual(env.targetPrompts, []);
});

async function reviewFixture(t: TestContext) {
  const env = await createEnvironment(t, { review: true, plan: dispatch("shortlink", correction) });
  const input = { title: "工作报告", category: "test", sourceSessionId: "daily", content: "第一条\n年度工作梳理\n第三条",
    continuation: { onChangesRequestedPrompt: "更新当前版本", onApprovePrompt: "仅回执" } };
  const row = await env.reviews.request(input);
  const plan = (decision: "approve" | "request_changes" | "discuss" | "cancel" = "request_changes") => env.setPlan({
    kind: "review", decision: { kind: "review", reviewId: row.reviewId, version: 1, decision, turnId: "turn", createdAt: 1 },
  });
  return { ...env, row, plan, input };
}

test("讨论只回送原文到来源, 不认领、不改版本, 重启不重放, 之后可按原稿批准", async t => {
  const env = await reviewFixture(t);
  env.plan("discuss");
  const question = { routeId: "wx", messageId: "q", text: "第二项的数据从哪来的?\n  先不要改" };
  const reply = await env.coordinator.coordinate(question);
  assert.match(reply, /目标会话已完成处理/);
  await env.history.replied("wx", "q", reply);
  await env.createCoordinator().coordinate(question);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "daily");
  assert.ok(env.targetPrompts[0].message.endsWith(question.text));
  assert.equal(env.continued.length, 0);
  assert.deepEqual(await env.reviews.get(env.row.reviewId), env.row);
  env.plan("approve");
  await env.createCoordinator().coordinate({ routeId: "wx", messageId: "a", text: "没问题, 发吧" });
  assert.equal(env.continued.length, 1);
  assert.ok(env.continued[0].endsWith("微信用户原话:\n没问题, 发吧"));
});

test("审稿附带新条件不能按原计划批准, 跨入口、歧义和旧版本不能借讨论派发", async t => {
  const env = await reviewFixture(t);
  const msg = { routeId: "wx", text: "通过, 但换个接收方", messageId: "changed" };
  env.plan("approve");
  await env.coordinator.coordinate(msg);
  assert.equal(env.continued.length, 0);
  env.plan("discuss");
  await env.coordinator.coordinate({ ...msg, routeId: "other" });
  await env.coordinator.coordinate({ ...msg, messageId: "discuss" });
  assert.equal(env.targetPrompts.length, 1);
  assert.ok(env.targetPrompts[0].message.endsWith(msg.text));
  assert.equal((await env.reviews.get(env.row.reviewId)).status, "pending");
  await env.reviews.request({ ...env.input, title: "其他审核" });
  await env.coordinator.coordinate({ ...msg, messageId: "many" });
  await env.reviews.update(env.row.reviewId, "新版", undefined, undefined, "daily");
  await env.coordinator.coordinate({ ...msg, messageId: "old", text: "工作报告的数据哪来的?" });
  assert.equal(env.targetPrompts.length, 1);
});

test("有待审稿时独立话题可以继续, 短批准不能误派, 其他回复文字不能伪造审核焦点", async t => {
  const env = await reviewFixture(t);
  const send = (text: string) => env.coordinator.coordinate({ routeId: "wx", messageId: text, text });
  env.setPlan(dispatch("shortlink", "改写后的指令"));
  await send("短链排查进展如何");
  assert.equal(env.targetPrompts[0].message, "短链排查进展如何");
  assert.equal(env.targetPrompts.length, 1);
  await env.history.sent("wx", "工作报告审核这个词只在普通回复出现", "reply");
  env.setPlan(dispatch("shortlink", "再看下进展"));
  await send("再看下进展");
  await send("通过");
  assert.equal(env.targetPrompts.length, 2);
  env.plan("approve");
  await send("没问题, 发吧");
  assert.equal(env.continued.length, 0);
});

test("上一阶段回执不遮住同链的新审核, 其他通知不能继承确认", async t => {
  const env = await reviewFixture(t);
  env.plan("approve");
  const reply = await env.coordinator.coordinate({ routeId: "wx", messageId: "approve", text: "通过" });
  const page = await env.reviews.request({ ...env.input, title: "页面预览", confirmSubmit: true,
    parent: { reviewId: env.row.reviewId, version: 1 } });
  await env.history.replied("wx", "approve", reply);
  env.setPlan({ kind: "review", decision: { kind: "review", reviewId: page.reviewId, version: 1,
    decision: "approve", turnId: "t", createdAt: 1 } });
  await env.createCoordinator().coordinate({ routeId: "wx", messageId: "submit", text: "确认提交" });
  assert.equal((await env.reviews.get(page.reviewId)).status, "continued");
  assert.equal(env.continued.length, 2);
});

test("确认提交仍须原文明确, 智能模式审核序号必须与真实目标匹配", async t => {
  const env = await reviewFixture(t);
  const next = await env.reviews.request({ ...env.input, title: "最终稿", confirmSubmit: true });
  env.setPlan({ kind: "review", decision: { kind: "review", reviewId: next.reviewId,
    version: 1, decision: "approve", turnId: "t", createdAt: 1 } });
  const index = next.number!;
  for (const text of ["通过 最终稿", "确认提交", "确认提交 " + env.row.number, "确认提交 " + index]) {
    await env.coordinator.coordinate({ routeId: "wx", messageId: text, text });
  }
  assert.equal(env.continued.length, 1);
  assert.ok(env.continued[0].endsWith("确认提交 " + index));
});

test("微信审核通知重启后可见, 即使模型误派或保存候选也不能让修改意见进入工作会话", async t => {
  const env = await reviewFixture(t);
  const router = env.createCoordinator();
  for (const text of [correction, "第二条删了吧", "MA 那个还没开发完", "帮我改一下", "先不发了"]) {
    assert.match(await router.coordinate({ routeId: "wx", messageId: text, text }), /审核/);
  }
  const prompt = buildRouterTurnEnvelope("t", correction, "business", env.contexts[0]);
  assert.match(prompt, /年度工作梳理.*第三条/);
  assert.match(prompt, /工作报告/);
  assert.doesNotMatch(prompt, /更新当前版本/);
  assert.equal(env.targetPrompts.length, 0);
  assert.equal(env.continued.length, 0);
  env.setPlan(dispatch("shortlink", "继续排查"));
  await router.coordinate({ routeId: "wx", messageId: "task", text: "让短链那个会话继续排查" });
  assert.equal(env.targetPrompts.length, 1);
  assert.equal((await env.reviews.get(env.row.reviewId)).status, "pending");
});

test("附件澄清只交给确认目标, 重启后仍可确认, 重放不下载, 路由模型看不到引用和语音", async t => {
  let downloads = 0;
  const env = await createEnvironment(t, {
    plan: { kind: "ask", decision: { kind: "ask", question: "选哪个?", candidates: ["#12", "#7"], message: "看图", turnId: "t", createdAt: 1 } },
    download: async () => { downloads++; return TEST_PNG; },
    onMedia: media => assert.deepEqual(media?.images[0]?.data, TEST_PNG),
  });
  const input = { routeId: "wx", messageId: "a", text: "看图", attachments: [
    { kind: "image" as const, media: { query: "secret-query" } },
    { kind: "voice" as const, transcript: "示例转写" },
  ] };
  await env.coordinator.coordinate(input);
  assert.equal(downloads, 0);
  const envelope = buildRouterTurnEnvelope("t", input.text, "business", env.contexts[0]);
  assert.match(envelope, /image, voice/);
  assert.doesNotMatch(envelope, /secret-query|示例转写/);
  const answer = { routeId: "wx", messageId: "b", text: "2" };
  await env.createCoordinator().coordinate(answer);
  await env.createCoordinator().coordinate(answer);
  await env.createCoordinator().coordinate(input);
  assert.equal(downloads, 1);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "daily");
  assert.match(env.targetPrompts[0].message, /示例转写/);
  await env.history.replied("wx", "b", "示例转写");
  assert.doesNotMatch(JSON.stringify(await env.store.read()), /目标会话已完成处理/);
  assert.doesNotMatch(JSON.stringify(await env.store.read()), /secret-query|示例转写/);
});

test("附件没有明确索引时需确认, 新话题使旧附件失效, 索引冲突不下载", async t => {
  let downloads = 0;
  const env = await createEnvironment(t, { plan: dispatch("shortlink", "看图"), download: async () => { downloads++; return TEST_PNG; } });
  const input = { routeId: "wx", messageId: "a", text: "看图", attachments: [{ kind: "image" as const, media: { query: "secret-query" } }] };
  assert.match(await env.coordinator.coordinate(input), /确认/);
  env.setPlan({ kind: "none", intentHint: "business" });
  await env.coordinator.coordinate({ routeId: "wx", messageId: "b", text: "新话题" });
  await env.coordinator.coordinate({ routeId: "wx", messageId: "c", text: "1" });
  env.setPlan(dispatch("shortlink", "看图"));
  await env.coordinator.coordinate({ ...input, messageId: "d", text: "#7 看图" });
  assert.equal(downloads, 0);
  await env.coordinator.coordinate({ ...input, messageId: "e", text: "#12 看图" });
  assert.equal(downloads, 1);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
});

test("纯图片询问只返回候选时仍保存附件, 过期后不下载", async t => {
  let downloads = 0;
  const env = await createEnvironment(t, {
    download: async () => { downloads++; return TEST_PNG; },
    plan: { kind: "ask", decision: { kind: "ask", question: "请选", candidates: ["#12"], turnId: "t", createdAt: 1 } },
  });
  await env.coordinator.coordinate({ routeId: "wx", messageId: "photo", text: "请查看这张图片。",
    attachments: [{ kind: "image", media: { query: "example" } }] });
  await env.store.update(snapshot => {
    const choice = snapshot.attempts[RouterTurnStore.keyFor("wx", "photo")].clarification!;
    assert.equal(choice.attachments?.length, 1);
    choice.createdAt = new Date(0).toISOString();
  });
  env.setPlan({ kind: "none", intentHint: "business" });
  await env.createCoordinator().coordinate({ routeId: "wx", messageId: "later", text: "1" });
  assert.equal(downloads, 0);
  assert.equal(env.targetPrompts.length, 0);
});

test("附件无法读取时不发送裸正文, 审核反馈带附件不能续接", async t => {
  const env = await createEnvironment(t, { plan: dispatch("shortlink", "读附件"), download: async () => { throw new Error("私密地址"); } });
  const input = { routeId: "wx", messageId: "a", text: "#12 读附件", attachments: [{ kind: "file" as const, media: { query: "example" } }] };
  const reply = await env.coordinator.coordinate(input);
  assert.match(reply, /无法读取/);
  assert.doesNotMatch(reply, /私密地址/);
  assert.equal(env.targetPrompts.length, 0);
  const review = await reviewFixture(t);
  review.plan();
  await review.coordinator.coordinate({ ...input, text: correction });
  assert.equal(review.continued.length, 0);
  assert.equal(review.targetPrompts.length, 0);
});

test("自然语言修改只续接审核来源一次, 即使消息重复或其他路由猜到编号", async t => {
  const env = await reviewFixture(t);
  env.plan();
  const input = { routeId: "wx", messageId: "revise", text: correction };
  await env.coordinator.coordinate({ ...input, routeId: "other" });
  assert.equal(env.continued.length, 0);
  assert.doesNotMatch(JSON.stringify(env.contexts[0]), /年度工作梳理/);
  await env.coordinator.coordinate(input);
  await env.createCoordinator().coordinate(input);
  assert.equal(env.continued.length, 1);
  assert.ok(env.continued[0].startsWith("daily:") && env.continued[0].includes(correction));
  assert.equal(env.targetPrompts.length, 0);
});

test("查询和提醒后可继续追问、明确取消或修改, 不凭失焦短句批准", async t => {
  for (const [decision, text] of [["discuss", "第二条是哪来的?"], ["cancel", "取消"],
      ["request_changes", "修改: 去掉第二条"], ["approve", "通过"]] as const) {
    const env = await reviewFixture(t);
    await env.history.replied("wx", "list", "已列出任务");
    await env.history.sent("wx", "仍待审核", "notice");
    env.plan(decision);
    await env.createCoordinator().coordinate({ routeId: "wx", messageId: "next", text });
    const row = await env.reviews.get(env.row.reviewId);
    assert.equal(row.status, decision === "cancel" ? "cancelled" : decision === "request_changes" ? "revision_requested" : "pending");
    assert.equal(env.targetPrompts.length, decision === "discuss" ? 1 : 0);
    assert.equal(env.continued.length, decision === "request_changes" ? 1 : 0);
  }
});

test("审核焦点下独立工作不需指定会话, 不采用模型额外添加的动作", async t => {
  const env = await reviewFixture(t);
  const plan = dispatch("shortlink", "检查后发布");
  if (plan.kind !== "dispatch") assert.fail();
  plan.decision.independent = true;
  env.setPlan(plan);
  const text = "查一下今天有没有新增问题";
  await env.coordinator.coordinate({ routeId: "wx", messageId: "independent", text });
  assert.equal(env.targetPrompts[0].message, text);
  assert.equal(env.continued.length, 0);
  assert.equal((await env.reviews.get(env.row.reviewId)).status, "pending");
});

test("审批须有明确授权, 拒绝猜测、旧版本、多单歧义和过早回复", async t => {
  const env = await reviewFixture(t);
  env.plan("approve");
  for (const text of ["没问题", "先不发了", "通过日志排查", "可以发吗", "第二条删掉", "先改再发"]) {
    await env.coordinator.coordinate({ routeId: "wx", messageId: text, text });
  }
  await env.coordinator.coordinate({ routeId: "wx", messageId: "early", text: "没问题, 发吧", receivedAt: "2020-01-01" });
  assert.equal(env.continued.length, 0);
  await env.coordinator.coordinate({ routeId: "wx", messageId: "yes", text: "没问题, 发吧" });
  assert.equal(env.continued.length, 1);
  const more = await reviewFixture(t);
  more.plan("approve");
  await more.reviews.request({ ...more.input, title: "另一份" });
  await more.coordinator.coordinate({ routeId: "wx", messageId: "ambiguous", text: "没问题, 发吧" });
  await more.reviews.update(more.row.reviewId, "新内容", undefined, undefined, "daily");
  await more.coordinator.coordinate({ routeId: "wx", messageId: "changed", text: "通过 工作报告" });
  assert.equal(more.continued.length, 0);
});

test("主动通知、回复和用户原话同一时间线, 过滤凭证、其他入口及当前输入, 插入新话题后不凭短句批准", async t => {
  const env = await reviewFixture(t);
  await env.history.received("wx", "查询进度", "p", new Date().toISOString());
  await env.history.sent("wx", "检查完成", "reply");
  await env.history.sent("other", "另一个入口的通知", "notice");
  await env.history.sent("wx", "API_KEY: 机密值", "notice");
  await env.history.sent("wx", "另一项任务待确认", "notice");
  await env.history.received("wx", "没问题, 发吧", "q", new Date().toISOString());
  env.plan("approve");
  await env.createCoordinator().coordinate({ routeId: "wx", messageId: "q", text: "没问题, 发吧" });
  const timeline = env.contexts[0].timeline!.join(" ");
  assert.match(timeline, /另一项任务待确认.*检查完成.*查询进度.*工作报告/);
  assert.doesNotMatch(timeline, /另一个入口|机密值|没问题/);
  assert.equal(env.continued.length, 0);
  const direct = new WechatHistory(env.store, async () => false);
  const count = (await env.store.read()).context.events!.length;
  await direct.sent("wx", "direct 消息", "notice");
  assert.equal((await env.store.read()).context.events!.length, count);
  assert.equal(await direct.permits("wx", { reviewId: "old", version: 8 }, new Date().toISOString()), true);
});

function dispatch(sessionId: string, message: string): RouterPlan {
  return { kind: "dispatch", intentHint: "business", decision: { kind: "dispatch", sessionId, message, turnId: "turn", createdAt: 1 } };
}

test("重建协调器后仍能接续微信问答, 不混入其他入口、历史工具或敏感字段", async t => {
  const env = await createEnvironment(t, { plan: { kind: "meta", reply: "3 个活跃会话\n中间表格\n#488 智能路由" } });
  await env.coordinator.coordinate({ routeId: "wx", messageId: "1", text: "目前有哪些活跃会话" });
  const next = env.createCoordinator();
  await next.coordinate({ routeId: "other", messageId: "2", text: "另一个用户" });
  assert.equal(env.contexts[1].summaries.length, 0);
  await next.coordinate({ routeId: "wx", messageId: "3", text: "现在呢" });
  assert.deepEqual(env.contexts[2].summaries.at(-1)?.exchange, {
    user: "目前有哪些活跃会话", assistant: "3 个活跃会话 … #488 智能路由",
  });
  assert.equal(env.contexts[2].summaries.length, 1);
  env.setPlan({ kind: "meta", reply: "密码: 敏感答案" });
  await next.coordinate({ routeId: "wx", messageId: "4", text: "查看状态" });
  await next.coordinate({ routeId: "wx", messageId: "5", text: "token: 敏感问题" });
  assert.doesNotMatch(JSON.stringify((await env.store.read()).context), /敏感问题|敏感答案|中间表格/);
  env.setPlan(dispatch("shortlink", "检查"));
  await next.coordinate({ routeId: "wx", messageId: "6", text: "去短链检查" });
  assert.equal((await env.store.read()).context.summaries.at(-1)?.exchange?.assistant, "目标会话已完成处理");
  assert.equal((await env.store.read()).context.summaries[0].exchange, undefined);
});

test("微信代传答复: 仅投递模型决定的正文, 不是从原文剪切", async t => {
  const env = await createEnvironment(t, {
    sessions: [session("router", 488, "智能路由"), session("shortlink", 487, "排查短链试听免登报错")],
    plan: dispatch("shortlink", "ok"),
  });
  const input = { routeId: "wx", messageId: "relay", text: "短链免登那个任务。回复ok吧。" };
  await env.coordinator.coordinate(input);
  await env.coordinator.coordinate(input);
  assert.deepEqual(env.planned, [input.text]);
  assert.deepEqual(env.targetPrompts.map(p => [p.sessionId, p.message]), [["shortlink", "ok"]]);
  env.setPlan(dispatch("shortlink", "OK\n只读检查, 不要提交"));
  await env.coordinator.coordinate({ ...input, messageId: "rewrite", text: "跟短链那边说好, 先看看就行, 禁止提交" });
  assert.equal(env.targetPrompts[1].message, "OK\n只读检查, 不要提交");
});

test("拒绝空正文、目标冲突, 不回退原文或改投其他会话", async t => {
  const env = await createEnvironment(t, { plan: dispatch("shortlink", "   ") });
  await env.coordinator.coordinate({ routeId: "wx", messageId: "empty", text: "回复一下" });
  env.setPlan(dispatch("daily", "ok"));
  await env.coordinator.coordinate({ routeId: "wx", messageId: "wrong", text: "交给 #12 回复ok" });
  env.setPlan({ kind: "ask", decision: { kind: "ask", question: "需要发什么?", candidates: ["#12"], turnId: "turn", createdAt: 1 } });
  assert.equal(await env.coordinator.coordinate({ routeId: "wx", messageId: "ask", text: "#12 回复一下" }), "需要发什么?");
  assert.equal(env.targetPrompts.length, 0);
});

test("近期话题仅返回有界用户片段", async t => {
  const { directory } = await createEnvironment(t);
  const path = join(directory, "sample.jsonl");
  const line = (role: string, text: string) => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });
  await writeFile(path, [line("user", "历史内容"), line("toolResult", "x".repeat(270000)), line("user", "检查路由模块\n附加详情"),
    line("assistant", "助手回复"), line("user", "token: 1234"), line("user", "[HUB_ROUTING_TURN:x]"), line("user", "检查 https://example.com"), "{"
  ].join("\n"));
  assert.deepEqual(await readRecentTopics(path), ["检查 [已隐藏]", "检查路由模块"]);
});

test("近期问答按轮配对, 最近两条最终回复保留结论和追问, 不含工具与思考", async t => {
  const { directory } = await createEnvironment(t);
  const path = join(directory, "pairs.jsonl");
  const line = (role: string, text: string, stopReason?: string) => JSON.stringify({
    type: "message", message: { role, stopReason, content: [
      { type: "thinking", thinking: "隐藏思考" }, { type: "text", text },
    ] },
  });
  await writeFile(path, [
    line("user", "旧话题"), line("assistant", "旧答案", "stop"),
    line("user", "进度"), line("assistant", "旧进度", "stop"),
    line("user", "进度"), line("assistant", "调用工具", "toolUse"), line("toolResult", "工具结果".repeat(10000)),
    line("assistant", "已修复免登\n```\n代码\n```\n要提交吗?", "stop"),
    line("user", "再查一次"), line("assistant", "好".repeat(150) + "确认吗?", "stop"),
  ].join("\n"));
  const topics = await readRecentTopics(path);
  assert.equal(topics.length, 3);
  assert.equal(topics[0].split("助手: ")[1].length, 120);
  assert.ok(topics[0].endsWith("确认吗?"));
  assert.equal(topics[1], "用户: 进度\n助手: 已修复免登 … 要提交吗?");
  assert.equal(topics[2], "进度");
});

test("不跨分支配对, 敏感问答、中断和未回复消息不借用上一轮答案", async t => {
  const { directory } = await createEnvironment(t);
  const path = join(directory, "branch.jsonl");
  const entries = [
    ["a", null, "user", "检查分支"], ["b", "a", "assistant", "密码: 不应显示", "stop"],
    ["c", "b", "user", "token: 敏感"], ["d", "c", "assistant", "关联内容", "stop"],
    ["e", "d", "user", "执行测试"], ["f", "e", "assistant", "未完成", "aborted"],
    ["g", "f", "user", "另一个分支"], ["h", "g", "assistant", "无关回复", "stop"],
    ["i", "f", "user", "继续"],
  ];
  await writeFile(path, entries.map(([id, parentId, role, content, stopReason]) =>
    JSON.stringify({ id, parentId, type: "message", message: { role, content, stopReason } })).join("\n"));
  assert.deepEqual(await readRecentTopics(path), ["继续", "执行测试", "检查分支"]);
});

test("GitHub 工单编号不是会话索引", async t => {
  const env = await createEnvironment(t, { plan: dispatch("shortlink", "看看 GitHub issue #7") });
  await env.coordinator.coordinate({ routeId: "wx", messageId: "issue", text: "刚才那个，看看 GitHub issue #7" });
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
  assert.equal(env.targetPrompts[0].message, "看看 GitHub issue #7");
});

test("语义目标优先于业务正文中的其他会话, 澄清后只投递原任务", async t => {
  const env = await createEnvironment(t, { plan: dispatch("shortlink", "看看日报里短链的情况") });
  await env.coordinator.coordinate({ routeId: "wx", messageId: "1", text: "刚才那个，看看日报里短链的情况" });
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
  assert.equal(env.targetPrompts[0].message, "看看日报里短链的情况");
  env.setPlan({ kind: "ask", decision: { kind: "ask", question: "哪一个?", candidates: ["#12", "#7"], message: "继续排查", turnId: "turn", createdAt: 1 } });
  await env.coordinator.coordinate({ routeId: "wx", messageId: "2", text: "那个会话，继续排查" });
  await env.createCoordinator().coordinate({ routeId: "wx", messageId: "3", text: "2" });
  assert.equal(env.targetPrompts[1].sessionId, "daily");
  assert.equal(env.targetPrompts[1].message, "继续排查");
});

test("微信点名工作会话优先于路由入口和默认目标, 重放不再投递", async (t) => {
  const env = await createEnvironment(t, {
    sessions: [session("router", 488, "智能路由"), session("shortlink", 492, "微信智能路由+日报"), session("daily", 485, "默认")],
    defaultTarget: "daily",
    plan: dispatch("shortlink", "推送到github吧。"),
  });
  const input = { routeId: "wx", messageId: "push", text: "微信智能路由会话，推送到github吧。" };
  await env.coordinator.coordinate(input);
  await env.coordinator.coordinate(input);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "shortlink");
  assert.deepEqual(env.planned, [input.text]);
  assert.equal(env.targetPrompts[0].message, "推送到github吧。");
});

test("点名业务会话存在多个同前缀候选或无匹配时不能误投", async (t) => {
  const env = await createEnvironment(t, {
    sessions: [session("router", 488, "智能路由"), session("shortlink", 492, "微信智能路由+日报"), session("daily", 485, "微信智能路由+测试")],
    defaultTarget: "daily",
    plan: { kind: "ask", decision: { kind: "ask", message: "推送到 GitHub", question: "请选择", candidates: ["#492", "#485"], turnId: "turn", createdAt: 1 } },
  });
  const reply = await env.coordinator.coordinate({ routeId: "wx", messageId: "amb", text: "微信智能路由会话, 推送到 GitHub" });
  assert.match(reply, /#492/);
  assert.match(reply, /#485/);
  await env.coordinator.coordinate({ routeId: "wx", messageId: "missing", text: "不存在的名字会话, 推送到 GitHub" });
  assert.equal(env.targetPrompts.length, 0);
});

test("R1 目标 404 时按有效决策 只投递一次, 失败不回退澄清", async (t) => {
  const env = await createEnvironment(t, {
    failTarget: true,
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "shortlink", message: "继续排查 #12 短链排查 这个问题", createdAt: 1 }, intentHint: "business" },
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
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "shortlink", message: "继续排查短链", createdAt: 1 }, intentHint: "business" },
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
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "shortlink", message: "继续排查短链", createdAt: 1 }, intentHint: "business" },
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

test("R2 业务没有决策时澄清, 不盲投默认目标", async t => {
  const env = await createEnvironment(t, { defaultTarget: "shortlink" });
  const reply = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "msg-3", text: "继续排查短链问题" });
  assert.equal(env.targetPrompts.length, 0);
  assert.match(reply, /目标会话不明确/);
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
  env.setPlan({ kind: "ask", decision: { kind: "ask", message: original, question: "目标会话不明确", candidates: ["#12", "#13"], turnId: "turn", createdAt: 1 } });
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
  env.setPlan({ kind: "ask", decision: { kind: "ask", question: "请选择", candidates: ["#12", "#13"], message: original, turnId: "turn", createdAt: 1 } });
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

test("R2 同名普通会话不会被当成自投, 使用模型确认的明确索引", async (t) => {
  const env = await createEnvironment(t, {
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "same-name", message: "处理", createdAt: 1 }, intentHint: "business" },
  });
  const reply = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "self-1", text: "交给 #20 智能路由处理" });
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].sessionId, "same-name");
  assert.match(reply, /#20 智能路由/u);
});

test("R1 并发两轮到同一目标串行投递, 不串话", async (t) => {
  const env = await createEnvironment(t, {
    plan: { kind: "dispatch", decision: { kind: "dispatch", turnId: "turn-1", sessionId: "shortlink", message: "继续排查短链", createdAt: 1 }, intentHint: "business" },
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
      message: "帮我排查短链问题",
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
      message: "帮我排查短链问题",
      candidates: ["#12 短链排查", "#13 短链分析"],
      createdAt: 1,
    },
  });
  await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-1", text: "短链问题" });
  const wrong = await env.coordinator.coordinate({ routeId: "wx-1", messageId: "ask-2", text: "#1" });
  assert.equal(env.targetPrompts.length, 0, "#1 不应匹配候选 #12");
  assert.match(wrong, /请确认目标会话/u);

  env.setPlan(dispatch("shortlink", "再查一下支付链路"));
  const newTask = await env.coordinator.coordinate({
    routeId: "wx-1",
    messageId: "ask-3",
    text: "#12 再查一下支付链路",
  });
  assert.match(newTask, /#12 短链排查/u);
  assert.equal(env.targetPrompts.length, 1);
  assert.equal(env.targetPrompts[0].message, "再查一下支付链路");
});

test("B 含默认的业务问题不被默认管理命令拦截", async (t) => {
  const env = await createEnvironment(t, { defaultTarget: "daily" });
  const original = "默认目标的配置是什么意思, 帮我解释一下";
  env.setPlan(dispatch("daily", original));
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
      message: "帮我排查短链问题",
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
    plan: dispatch("shortlink", "继续排查短链问题"),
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

test("创建会话决策只把初始任务交给新会话, 重放与重启不重复创建", async t => {
  const calls: Array<Record<string, unknown>> = [];
  const lifecycle = {
    createSession: async (options: Record<string, unknown>) => {
      calls.push(options);
      return {
        session: session("new-session", 30, "探索会话"),
        created: true,
        resumed: false,
        smartMode: true,
        taskReply: "探索完成",
      };
    },
  };
  const plan: RouterPlan = {
    kind: "create",
    decision: {
      kind: "create",
      turnId: "turn",
      projectAlias: "demo",
      name: "探索会话",
      mode: "ui",
      task: "探索一下微信会话记录查询",
      createdAt: 1,
    },
  };
  const env = await createEnvironment(t, {
    plan,
    sessionLifecycle: lifecycle as never,
  });
  const input = {
    routeId: "wx-create",
    messageId: "create-1",
    text: "创建一个前台会话, 探索一下微信会话记录查询",
  };
  const reply = await env.coordinator.coordinate(input);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].projectAlias, "demo");
  assert.equal(calls[0].mode, "ui");
  assert.equal(calls[0].initialTask, "探索一下微信会话记录查询");
  assert.notEqual(calls[0].initialTask, input.text);
  assert.match(reply, /已创建会话 #30 探索会话/);
  assert.match(reply, /探索完成/);
  assert.match(reply, /默认工作目标/);

  const replay = await env.coordinator.coordinate(input);
  assert.match(replay, /不重复投递/);
  const afterRestart = await env.createCoordinator().coordinate(input);
  assert.match(afterRestart, /不重复投递/);
  assert.equal(calls.length, 1);
});

test("创建会话后初始任务失败不重建, 重放也不再次创建", async t => {
  let calls = 0;
  const lifecycle = {
    createSession: async () => {
      calls += 1;
      return {
        session: session("new-failed", 31, "新会话"),
        created: true,
        resumed: false,
        smartMode: true,
        taskError: "目标会话忙碌",
      };
    },
  };
  const env = await createEnvironment(t, {
    sessionLifecycle: lifecycle as never,
    plan: {
      kind: "create",
      decision: {
        kind: "create",
        turnId: "turn",
        projectAlias: "demo",
        task: "探索一下",
        createdAt: 1,
      },
    },
  });
  const input = { routeId: "wx-create-fail", messageId: "create-fail", text: "创建会话并探索一下" };
  const reply = await env.coordinator.coordinate(input);
  assert.match(reply, /已创建会话 #31 新会话/);
  assert.match(reply, /初始任务投递失败/);
  assert.match(reply, /不会自动重建或重投/);
  assert.equal(calls, 1);
  const replay = await env.coordinator.coordinate(input);
  assert.match(replay, /不会自动再投/);
  const afterRestart = await env.createCoordinator().coordinate(input);
  assert.match(afterRestart, /不会自动再投/);
  assert.equal(calls, 1);
  const record = await env.store.get(RouterTurnStore.keyFor("wx-create-fail", "create-fail"));
  assert.equal(record?.status, "failed");
});

test("恢复会话决策校验显式索引冲突, 透传可选任务且不重复创建", async t => {
  const calls: Array<Record<string, unknown>> = [];
  const lifecycle = {
    resumeSession: async (options: Record<string, unknown>) => {
      calls.push(options);
      return {
        session: session("shortlink", 12, "短链排查"),
        created: false,
        resumed: true,
        smartMode: true,
        taskReply: "继续排查完成",
      };
    },
  };
  const env = await createEnvironment(t, { sessionLifecycle: lifecycle as never });
  env.setPlan({
    kind: "resume",
    decision: { kind: "resume", turnId: "turn", sessionId: "shortlink", task: "继续排查", createdAt: 1 },
  });
  const conflict = await env.coordinator.coordinate({
    routeId: "wx-resume",
    messageId: "resume-conflict",
    text: "恢复 #7 会话并继续排查",
  });
  assert.match(conflict, /显式索引与路由决策冲突/);
  assert.equal(calls.length, 0);

  const input = {
    routeId: "wx-resume",
    messageId: "resume-ok",
    text: "恢复 #12 短链排查并继续排查",
  };
  const reply = await env.coordinator.coordinate(input);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, "shortlink");
  assert.equal(calls[0].initialTask, "继续排查");
  assert.match(reply, /已恢复会话 #12 短链排查/);
  assert.match(reply, /继续排查完成/);
  await env.createCoordinator().coordinate(input);
  assert.equal(calls.length, 1);
});

test("关闭会话决策的强制中断只采信用户原文, 不盲信模型 force", async t => {
  const calls: Array<Record<string, unknown>> = [];
  const lifecycle = {
    stopSession: async (options: Record<string, unknown>) => {
      calls.push(options);
      return {
        session: session("shortlink", 12, "短链排查"),
        reply: "会话 #12 短链排查 已停止并保存, 可恢复。",
        stoppedInstances: 1,
        forced: options.force === true,
      };
    },
  };
  const env = await createEnvironment(t, {
    sessionLifecycle: lifecycle as never,
    plan: {
      kind: "stop",
      decision: { kind: "stop", turnId: "turn", sessionId: "shortlink", force: true, createdAt: 1 },
    },
  });
  await env.coordinator.coordinate({
    routeId: "wx-stop",
    messageId: "stop-ordinary",
    text: "关闭 #12 短链排查",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].force, false);
  assert.equal(calls[0].userMessage, "关闭 #12 短链排查");

  await env.coordinator.coordinate({
    routeId: "wx-stop",
    messageId: "stop-force",
    text: "强制关闭 #12 短链排查",
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].force, true);

  for (const [index, text] of [
    "不要强制关闭 #12 短链排查",
    "关闭 #12 短链排查, 不是强制关闭",
    "关闭 #12 短链排查, 不需要强制关闭",
    "我不希望强制关闭 #12 短链排查",
    "不建议强制关闭 #12 短链排查",
  ].entries()) {
    await env.coordinator.coordinate({
      routeId: "wx-stop",
      messageId: `stop-no-force-${index}`,
      text,
    });
    assert.equal(calls.at(-1)?.force, false, text);
  }

  env.setPlan({
    kind: "stop",
    decision: { kind: "stop", turnId: "turn", sessionId: "shortlink", force: false, createdAt: 1 },
  });
  await env.coordinator.coordinate({
    routeId: "wx-stop",
    messageId: "stop-ai-no-force",
    text: "强制关闭 #12 短链排查",
  });
  assert.equal(calls.at(-1)?.force, false);
});

test("强制关闭意图只识别明确正向表达, 否定、疑问与条件表达一律拒绝", () => {
  for (const text of [
    "强制关闭 #12",
    "帮我强制停止任务",
    "强停",
    "立即强制关闭",
    "强制把会话关掉",
    "强制把这个会话关闭",
    "强行将任务中断",
    "请强制关闭会话",
  ]) {
    assert.equal(hasExplicitForceIntent(text), true, text);
  }
  for (const text of [
    "关闭 #12, 不是强制关闭",
    "我不希望强制关闭",
    "不建议强制关闭",
    "关闭 #12, 不需要强制关闭",
    "不要求强制关闭",
    "没必要强制关闭",
    "无须强制关闭",
    "没有强制关闭",
    "强制关闭不是必须的",
    "能不能强制关闭 #12",
    "强制关闭？",
    "如果强制关闭会怎样",
    "强制关闭 #12 的后果是什么",
    "请解释强制关闭 #12",
    "强制关闭 #12 的话就会丢记录",
    "强制关闭 #12, 先别执行",
    "立即强制",
    "只强制中断任务, 保留会话",
    "关闭 #12",
  ]) {
    assert.equal(hasExplicitForceIntent(text), false, text);
  }
});

test("中断任务决策省略目标时使用默认目标, 显式索引冲突拒绝", async t => {
  const calls: Array<Record<string, unknown>> = [];
  const lifecycle = {
    abortSession: async (options: Record<string, unknown>) => {
      calls.push(options);
      return {
        session: session("shortlink", 12, "短链排查"),
        aborted: true,
        reply: "已中断会话 #12 短链排查 正在执行的任务, 会话保持活跃。",
      };
    },
  };
  const env = await createEnvironment(t, {
    sessionLifecycle: lifecycle as never,
    plan: {
      kind: "abort",
      decision: { kind: "abort", turnId: "turn", createdAt: 1 },
    },
  });
  const reply = await env.coordinator.coordinate({
    routeId: "wx-abort",
    messageId: "abort-default",
    text: "中断当前任务",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, undefined);
  assert.match(reply, /已中断会话/);

  env.setPlan({
    kind: "abort",
    decision: { kind: "abort", turnId: "turn", sessionId: "shortlink", createdAt: 1 },
  });
  const conflict = await env.coordinator.coordinate({
    routeId: "wx-abort",
    messageId: "abort-conflict",
    text: "中断 #7 的任务",
  });
  assert.match(conflict, /显式索引与路由决策冲突/);
  assert.equal(calls.length, 1);
});
