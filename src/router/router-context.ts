import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RouterEnvelopeContext } from "./intent-router.ts";
import type { RouterContextState } from "./router-turn-store.ts";

/** 路由轮次上下文消息的结构化类型。 */
export interface RouterContextMessage {
  role?: string;
  content?: unknown;
  [key: string]: unknown;
}

/** 上下文注入的可配参数。 */
export interface RouterContextOptions {
  recentTurns: number;
  maxHistoryTokens: number;
}

/** 路由轮次标记, 与 buildRouterTurnEnvelope 首行一致。 */
export const ROUTER_TURN_MARKER = "[HUB_ROUTING_TURN:";

/**
 * 提取消息的纯文本, 兼容字符串和分块 content。
 *
 * @param message 消息。
 * @returns 文本。
 */
function messageText(message: RouterContextMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    return message.content
      .map((block) => {
        if (typeof block === "string") {
          return block;
        }
        if (isRecord(block) && typeof block.text === "string") {
          return block.text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

/** 严格解析信封首行, 不接受正文中引用的路由标记. */
export function parseRouterTurnId(prompt: string): string | undefined {
  return /^\[HUB_ROUTING_TURN:([A-Za-z0-9_-]{1,128})\](?:\r?\n|$)/u.exec(prompt)?.[1];
}

/** 受控路由轮次允许提交并终止本轮的结构化决策工具. */
const ROUTER_DECISION_TOOLS = new Set([
  "router_run_task",
  "router_review_decide",
  "router_dispatch",
  "router_ask_user",
  "router_create_session",
  "router_resume_session",
  "router_stop_session",
  "router_abort_session",
]);

/** 终止型工具不会再生成 assistant 文本. 只承认本轮成功的 Hub 决策回执. */
export function isRouterReceipt(prompt: string, message: Record<string, unknown>): boolean {
  if (message.role !== "toolResult" || message.isError ||
      typeof message.toolName !== "string" || !ROUTER_DECISION_TOOLS.has(message.toolName)) return false;
  const turnId = parseRouterTurnId(prompt);
  return !!turnId && isRecord(message.details) && message.details.acceptedTurnId === turnId;
}

/** 仅允许最后一条用户消息开启受控轮次, 不向历史信封回溯. */
export function findRouterTurnIndex(messages: RouterContextMessage[], turnId?: string): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "user") {
      const id = parseRouterTurnId(messageText(message));
      return id && (!turnId || id === turnId) ? index : -1;
    }
  }
  return -1;
}

/**
 * 按新到旧构造有界微信问答摘录, 不带工具结果.
 *
 * @param state 持久化路由上下文状态。
 * @param options 有界参数。
 * @returns 注入文本。
 */
export function buildRouterContextText(
  state: RouterEnvelopeContext,
  options: RouterContextOptions,
): string {
  const count = Math.max(0, options.recentTurns);
  const summaries = count ? state.summaries.slice(-count).reverse() : [];
  const lines = ["## 微信近期对话(最新在前, 摘录仅作指代线索)"];
  // 先保留最近问答和当前路由状态, 剩余空间按新到旧追加完整轮次.
  const turns = state.timeline?.length ? state.timeline : summaries.map(entry => {
    const status = `- ${entry.status}${entry.target ? ` -> ${entry.target}` : ""}`;
    if (!entry.exchange) return status;
    return status + "\n" + JSON.stringify({ 微信用户: entry.exchange.user, 微信回复: entry.exchange.assistant });
  });
  if (turns.length) lines.push(turns[0]);
  if (state.clarification) {
    lines.push(`未完成澄清: ${state.clarification.question}`);
    lines.push(`候选: ${state.clarification.candidates.join("、") || "无"}`);
  }
  lines.push(`默认工作目标: ${state.defaultTarget ?? "未设置"}`);
  let used = Buffer.byteLength(lines.join("\n"));
  for (const turn of turns.slice(1)) {
    used += 1 + Buffer.byteLength(turn);
    if (used > options.maxHistoryTokens) break;
    lines.push(turn);
  }
  // 保守按 UTF-8 字节数限制摘要, 包括澄清问题和候选标签.
  const budget = Math.max(0, options.maxHistoryTokens);
  const bytes = Buffer.from(lines.join("\n"));
  if (bytes.length <= budget) return bytes.toString();
  return bytes.subarray(0, budget).toString().replace(/\uFFFD$/u, "");
}

/**
 * 将全文裁到当前信封并注入有界摘要, 不修改原 transcript。
 *
 * 非路由轮次原样返回, 历史消息被丢弃但当前轮的工具调用链完整保留。
 *
 * @param messages 原始上下文消息。
 * @param state 持久化路由上下文状态。
 * @param options 有界参数。
 * @returns 裁剪后的消息列表; 非路由轮次返回原数组。
 */
export function buildRouterContextMessages<T extends RouterContextMessage>(
  messages: T[],
  state: RouterContextState,
  options: RouterContextOptions,
): T[] | undefined {
  const start = findRouterTurnIndex(messages);
  if (start < 0) {
    return undefined;
  }
  const injected = {
    role: "user",
    content: buildRouterContextText(state, options),
  } as T;
  return [injected, ...messages.slice(start)];
}

/**
 * 在微信路由轮次注册 context 钩子。
 *
 * 只在路由会话且存在受控轮次标记时裁剪, 不递归摘要, 不改变非路由轮次。
 *
 * @param pi Pi extension API。
 * @returns 无返回值。
 */
export function registerRouterContext(pi: ExtensionAPI, activeTurn: () => string | undefined): void {
  if (typeof pi.on !== "function") return;
  pi.on("context", (event) => {
    const id = activeTurn();
    if (!id) return;
    const start = findRouterTurnIndex(event.messages as unknown as RouterContextMessage[], id);
    // Hub 已在信封中放入有界摘要, 不重复注入或读取历史会话.
    if (start < 0) return { messages: [] };
    const messages = event.messages.slice(start);
    const envelope = messages[0];
    if (envelope.role !== "user") return { messages: [] };
    // 不改 transcript. 轮次 ID 仅留在扩展与 Hub 之间, 不打断模型可复用的前缀.
    const strip = (text: string) => text.replace(/^\[HUB_ROUTING_TURN:[A-Za-z0-9_-]+\]\s*/u, "");
    messages[0] = {
      ...envelope,
      content: typeof envelope.content === "string" ? strip(envelope.content) :
        envelope.content.map((block, index) => index === 0 && block.type === "text"
          ? { ...block, text: strip(block.text) } : block),
    };
    return { messages };
  });
}

/** 判断值是否为记录。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
