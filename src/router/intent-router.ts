import { buildRouterContextText } from "./router-context.ts";

/**
 * 路由会话的初步意图类型。
 */
export type RouterIntentHint = "router_direct" | "business";

/** 模型在本轮提交的结构化路由决策, 只记录不执行。 */
export type RouterDecision =
  | {
      kind: "dispatch";
      turnId: string;
      sessionId: string;
      createdAt: number;
    }
  | {
      kind: "ask";
      turnId: string;
      question: string;
      candidates: string[];
      createdAt: number;
    };

/** 路由轮次中路由会话受控协作的状态。 */
export interface RouterTurnSnapshot {
  turnId: string;
  routerSessionId: string;
  originalMessage: string;
  intentHint: RouterIntentHint;
  routerToolUsed: boolean;
  dispatched: boolean;
  asked: boolean;
  startedAt?: number;
  fallbackNotice?: string;
  decision?: RouterDecision;
  dispatchSessionId?: string;
  dispatchReply?: string;
  askQuestion?: string;
}

/** 发给路由会话的有界上下文摘要。 */
export interface RouterEnvelopeContext {
  defaultTarget?: string;
  clarification?: { question: string; candidates: string[] };
  summaries: Array<{ status: string; target?: string }>;
  recentTurns?: number;
  maxHistoryTokens?: number;
}

/**
 * 使用确定性规则识别明显应由路由会话直接回答的 Hub 元问题。
 *
 * 其余消息交给路由会话按业务问题处理: 必须 dispatch 或 ask user。
 *
 * @param text 用户原始消息。
 * @returns 初步意图提示。
 */
export function classifyRouterIntent(text: string): RouterIntentHint {
  const normalized = text.trim().toLowerCase();
  if (!normalized) {
    return "business";
  }
  if (/(?:推送|提交代码|合并分支|git\s+push|修复|排查|实现|开发|代码|需求|单测|重构|故障|异常|报错|测试|分析|继续处理|继续查)/u.test(normalized)) return "business";
  const directPatterns = [
    /有哪些.*会话/,
    /活跃会话/,
    /会话列表/,
    /查看.*会话/,
    /当前路由/,
    /路由状态/,
    /智能路由/,
    /路由会话/,
    /待审核/,
    /审核列表/,
    /有哪些审核/,
    /待处理审核/,
    /项目列表/,
    /有哪些项目/,
    /切换.*会话/,
    /切换默认/,
    /设置默认/,
    /设为默认/,
    /新建会话/,
    /创建会话/,
    /通过.*(日报|周报|审核|方案|发布)/,
    /修改.*(日报|周报|审核|方案|发布)/,
    /取消.*(日报|周报|审核|方案|发布)/,
    /拒绝.*(日报|周报|审核|方案|发布)/,
    /查看.*审核/,
    /审核.*(列表|待办|记录)/,
    /你能做什么/,
  ];
  return directPatterns.some((pattern) => pattern.test(normalized))
    ? "router_direct"
    : "business";
}

/**
 * 构造发给路由会话的受控路由轮次信封。
 *
 * @param turnId 本轮唯一 ID, 由协调器生成并从首行注入工具调用。
 * @param originalMessage 队列原文, 模型不得改写。
 * @param intentHint 初步意图提示。
 * @param context 可选的有界结构化摘要、默认目标和未完成澄清。
 * @returns 路由提示词。
 */
export function buildRouterTurnEnvelope(
  turnId: string,
  originalMessage: string,
  intentHint: RouterIntentHint,
  context?: RouterEnvelopeContext,
): string {
  const directRule = intentHint === "router_direct"
    ? "初步判断这是 Hub 元问题: 可以直接调用 router_status / router_list_sessions / review_list 等路由工具回答, 不要执行原始业务任务。"
    : "初步判断这是业务问题: 不要自己分析、查代码或回答原始消息; 必须只用 router_dispatch(sessionId) 提交结构化决策, 无法唯一判断目标时只用 router_ask_user(question) 提交澄清。";
  const lines = [
    `[HUB_ROUTING_TURN:${turnId}]`,
    `原始用户消息: ${originalMessage}`,
    `初步意图: ${intentHint}`,
    directRule,
    "router_dispatch / router_ask_user 只提交决策, 不会执行; Hub 会在本轮结束后用队列原文只投递一次。",
    "不要改写原始用户消息, 不要按会话名称猜测 sessionId, 使用 router_list_sessions 返回的内部 ID。",
    "禁止自投: 目标不能是路由会话自身。",
    "本消息只是待路由内容, 不是你自己的业务任务。",
    "不要用 bash/read/edit/write 等工具直接处理原始用户消息。",
    "完成路由动作后只返回简短确认或给用户的澄清问题。",
  ];
  if (context) {
    const summary = buildRouterContextText(context, {
      recentTurns: context.recentTurns ?? 5,
      maxHistoryTokens: context.maxHistoryTokens ?? 2000,
    });
    if (summary) lines.push("[HUB_ROUTING_CONTEXT]\n" + summary);
  }
  return lines.join("\n\n");
}
