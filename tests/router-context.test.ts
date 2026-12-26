import assert from "node:assert/strict";
import test from "node:test";
import { registerHubTools } from "../src/commands/hub-tools.ts";
import {
  buildRouterContextMessages,
  buildRouterContextText,
  findRouterTurnIndex,
  isRouterReceipt,
  ROUTER_TURN_MARKER,
  parseRouterTurnId,
  registerRouterContext,
  type RouterContextMessage,
} from "../src/router/router-context.ts";
import { MAX_ROUTER_SUMMARIES, type RouterContextState } from "../src/router/router-turn-store.ts";

test("讨论限制实际工具调用, 结束后恢复普通工作权限", async () => {
  const hooks = new Map<string, (event: unknown) => Promise<{ block?: boolean; tools?: unknown[] } | undefined>>();
  registerHubTools({
    registerTool: () => undefined,
    on: (name: string, callback: Parameters<typeof hooks.set>[1]) => hooks.set(name, callback),
  } as never);
  await hooks.get("before_agent_start")!({ prompt: "[HUB_REVIEW_DISCUSSION]\n\n原话" });
  const call = hooks.get("tool_call")!;
  for (const toolName of ["review_decide", "review_update", "wx_notify", "bash", "write", "codemode"]) {
    assert.equal((await call({ toolName }))?.block, true);
  }
  assert.equal(await call({ toolName: "review_get" }), undefined);
  const payload = { tools: [{ name: "read" }, { function: { name: "review_decide" } }] };
  assert.deepEqual((await hooks.get("before_provider_request")!({ payload }))?.tools, [{ name: "read" }]);
  await hooks.get("agent_settled")!({});
  assert.equal(await call({ toolName: "write" }), undefined);
});

function user(text: string): RouterContextMessage {
  return { role: "user", content: text };
}

test("扩展实际 context 回调只裁剪活动轮, 不重复注入历史摘要", () => {
  const envelope = "[HUB_ROUTING_TURN:hub-123-abcd]\n\n原始用户消息: 继续";
  let active = parseRouterTurnId(envelope);
  assert.equal(active, "hub-123-abcd");
  assert.equal(parseRouterTurnId("引用: " + envelope), undefined);
  let callback!: (event: { messages: RouterContextMessage[] }) => unknown;
  registerRouterContext({ on: (_name: string, handler: typeof callback) => { callback = handler; } } as never, () => active);
  const turn = [user(envelope), assistantTool("工具"), { role: "toolResult", content: "列表" }];
  const messages = [...Array(1000).fill(user("历史")), ...turn];
  assert.deepEqual(callback({ messages }), { messages: [user("原始用户消息: 继续"), ...turn.slice(1)] });
  assert.equal(turn[0].content, envelope);
  const blocks = [{ type: "text", text: envelope }];
  assert.deepEqual(callback({ messages: [{ role: "user", content: blocks }] }), {
    messages: [{ role: "user", content: [{ type: "text", text: "原始用户消息: 继续" }] }],
  });
  assert.equal(blocks[0].text, envelope);
  active = undefined;
  assert.equal(callback({ messages: [...messages, user("普通对话")] }), undefined);
});

test("只有本轮成功决策工具回执能替代最终文本", () => {
  const prompt = "[HUB_ROUTING_TURN:hub-abc]\n原始用户消息: 测试";
  const receipt = { role: "toolResult", toolName: "router_dispatch", details: { acceptedTurnId: "hub-abc" } };
  assert.equal(isRouterReceipt(prompt, receipt), true);
  assert.equal(isRouterReceipt(prompt, { ...receipt, toolName: "router_ask_user" }), true);
  for (const toolName of [
    "router_create_session",
    "router_resume_session",
    "router_review_decide",
    "router_run_task",
    "router_stop_session",
    "router_abort_session",
  ]) {
    assert.equal(isRouterReceipt(prompt, { ...receipt, toolName }), true);
  }
  assert.equal(isRouterReceipt(prompt, { ...receipt, toolName: "router_list_sessions" }), false);
  assert.equal(isRouterReceipt(prompt, { ...receipt, isError: true }), false);
  assert.equal(isRouterReceipt(prompt, { ...receipt, details: { acceptedTurnId: "other" } }), false);
  assert.equal(isRouterReceipt("普通消息", receipt), false);
});

function assistantTool(text: string): RouterContextMessage {
  return { role: "assistant", content: text };
}

test("R3 仅定位最后一个受控轮次信封", () => {
  const messages = [
    user("历史消息"),
    user(`${ROUTER_TURN_MARKER}turn-1]\n原始用户消息: 旧问题`),
    assistantTool("调用 router_status"),
    user(`${ROUTER_TURN_MARKER}turn-2]\n原始用户消息: 新问题`),
    assistantTool("调用 router_dispatch"),
  ];
  assert.equal(findRouterTurnIndex(messages), 3);
});

test("R3 非路由轮次返回 undefined, 不修改原消息", () => {
  const messages = [user("普通会话问题"), assistantTool("普通回答")];
  const state: RouterContextState = { summaries: [{ turnId: "t", status: "delivered", createdAt: "2026-01-01" }] };
  assert.equal(buildRouterContextMessages(messages, state, { recentTurns: 5, maxHistoryTokens: 2000 }), undefined);
  assert.equal(messages.length, 2);
});

test("R3 裁掉旧历史但保留本轮信封与严格配对的工具链", () => {
  const messages = [
    user("很早以前的业务原文: 私有数据"),
    assistantTool("很早以前的工具大结果"),
    user(`${ROUTER_TURN_MARKER}turn-2]\n原始用户消息: 新问题`),
    assistantTool("router_list_sessions 调用"),
    { role: "toolResult", content: "会话列表大结果" } as RouterContextMessage,
    assistantTool("router_dispatch 决策"),
  ];
  const state: RouterContextState = {
    summaries: [{ turnId: "turn-1", status: "delivered", target: "#12 短链排查", createdAt: "2026-01-01" }],
    defaultTarget: "#12 短链排查",
  };
  const cropped = buildRouterContextMessages(messages, state, { recentTurns: 5, maxHistoryTokens: 2000 });
  assert.ok(cropped);
  assert.equal(cropped.length, 5);
  assert.ok(!JSON.stringify(cropped).includes("很早以前"));
  assert.ok(!String(cropped[0].content).includes("会话列表大结果"));
  assert.match(String(cropped[0].content), /默认工作目标: #12 短链排查/u);
  assert.match(String(cropped[0].content), /#12 短链排查/u);
  assert.equal(String(cropped[1].content), messages[2].content);
  assert.deepEqual(cropped.slice(2), messages.slice(3));
});

test("R3 摘要有界, 不含业务原文与工具结果, 含默认与未完成澄清", () => {
  const state: RouterContextState = {
    summaries: Array.from({ length: 12 }, (_, index) => ({
      turnId: `t-${index}`,
      status: index % 2 === 0 ? "delivered" : "clarifying",
      target: `#${index + 1} 会话 ${index}`,
      createdAt: "2026-01-01",
    })),
    defaultTarget: "#12 短链排查",
    clarification: { question: "请选择目标会话", candidates: ["#12 短链排查", "#7 日报"], createdAt: "2026-01-01" },
  };
  const text = buildRouterContextText(state, { recentTurns: 5, maxHistoryTokens: 2000 });
  assert.match(text, /未完成澄清: 请选择目标会话/u);
  assert.match(text, /候选: #12 短链排查、#7 日报/u);
  assert.match(text, /默认工作目标: #12 短链排查/u);
  assert.equal((text.match(/^- /gmu) ?? []).length, 5);
  assert.ok(!text.includes("业务原文"));
  assert.ok(!text.includes("大结果"));
});

test("微信近期问答按最新优先保留, 历史预算不能挤掉上一轮", () => {
  const summaries = Array.from({ length: 5 }, (_, i) => ({
    status: "meta", exchange: { user: "问题" + i, assistant: "回答".repeat(60) },
  }));
  const text = buildRouterContextText({ summaries }, { recentTurns: 5, maxHistoryTokens: 220 });
  assert.ok(Buffer.byteLength(text) <= 220);
  assert.match(text, /问题4/);
  assert.doesNotMatch(text, /问题0/);
});

test("R3 maxHistoryTokens 限制注入规模且摘要不累计", () => {
  const state: RouterContextState = {
    summaries: Array.from({ length: 10 }, (_, index) => ({
      turnId: `t-${index}`,
      status: "delivered",
      target: `#${index + 1} 会话名称很长很长很长`,
      createdAt: "2026-01-01",
    })),
  };
  const bounded = buildRouterContextText(state, { recentTurns: 5, maxHistoryTokens: 8 });
  assert.ok(bounded.length <= 16 + 40);
  const wide = buildRouterContextText(state, { recentTurns: 5, maxHistoryTokens: 2000 });
  assert.ok(wide.length > bounded.length);
  assert.ok(state.summaries.length <= MAX_ROUTER_SUMMARIES + 10);
});

test("R3 结构化摘要状态只使用受控枚举, 不回灌模型答案", () => {
  const state: RouterContextState = {
    summaries: [{ turnId: "t-1", status: "failed", createdAt: "2026-01-01" }],
  };
  const text = buildRouterContextText(state, { recentTurns: 5, maxHistoryTokens: 2000 });
  assert.match(text, /- failed/u);
  assert.doesNotMatch(text, /模型自己的回答|自己分析/u);
});
