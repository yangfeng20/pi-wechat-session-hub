import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GatewayControlClient } from "../gateway/gateway-control-ipc.ts";
import { getManagerDataDirectory } from "../config/paths.ts";
import { createDefaultConfigurationStore } from "../config/store.ts";
import { parseRouterTurnId, registerRouterContext } from "../router/router-context.ts";

/**
 * 向当前 Hub daemon 发起受控 extension 请求。
 *
 * @param payload 操作和参数。
 * @returns daemon 返回结果。
 */
async function requestHub(payload: Record<string, unknown>): Promise<unknown> {
  return new GatewayControlClient(getManagerDataDirectory()).request("extension", {
    payload,
    responseTimeoutMs: 120000,
  });
}

/**
 * 注册通用审核工具和智能路由工具。
 *
 * @param pi Pi extension API。
 * @returns 无返回值。
 */
export function registerHubTools(pi: ExtensionAPI): void {
  if (typeof pi.registerTool !== "function") {
    return;
  }
  let routerTurnActive = false;
  let currentTurnId: string | undefined;
  registerRouterContext(pi, () => currentTurnId);

  pi.registerTool({
    name: "review_request",
    label: "提交人工审核",
    description: "提交一份通用内容给用户审核。适用于日报、周报、方案、发布计划等, 不要在用户确认前执行后续动作。",
    promptSnippet: "Submit content for human review via Hub",
    parameters: Type.Object({
      title: Type.String({ description: "审核内容标题" }),
      category: Type.String({ description: "业务分类, 例如 work-report、release-plan、technical-design" }),
      subject: Type.Optional(Type.String({ description: "内容主题或日期" })),
      summary: Type.Optional(Type.String({ description: "审核说明和确认后的动作" })),
      content: Type.String({ description: "待审核正文" }),
      onApprovePrompt: Type.Optional(Type.String({ description: "用户通过后交回当前来源会话的提示词" })),
      onChangesRequestedPrompt: Type.Optional(Type.String({ description: "用户要求修改后交回当前来源会话的提示词" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await requestHub({
        operation: "review_request",
        title: params.title,
        category: params.category,
        ...(params.subject ? { subject: params.subject } : {}),
        ...(params.summary ? { summary: params.summary } : {}),
        content: params.content,
        sourceSessionId: ctx.sessionManager.getSessionId(),
        continuation: {
          ...(params.onApprovePrompt ? { onApprovePrompt: params.onApprovePrompt } : {}),
          ...(params.onChangesRequestedPrompt
            ? { onChangesRequestedPrompt: params.onChangesRequestedPrompt }
            : {}),
        },
      });
      return toolText(result);
    },
  });

  pi.registerTool({
    name: "review_update",
    label: "更新审核内容",
    description: "更新已有人工审核内容, 生成新版本并重新通知用户审核。",
    promptSnippet: "Update an existing human review",
    parameters: Type.Object({
      reviewId: Type.String({ description: "Hub 返回的内部审核 ID" }),
      content: Type.String({ description: "新的待审核正文" }),
      summary: Type.Optional(Type.String({ description: "新的审核说明" })),
    }),
    async execute(_toolCallId, params) {
      return toolText(await requestHub({
        operation: "review_update",
        reviewId: params.reviewId,
        content: params.content,
        ...(params.summary ? { summary: params.summary } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "review_list",
    label: "查看待审核内容",
    description: "列出当前仍等待用户处理的通用审核内容。",
    promptSnippet: "List pending human reviews",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const result = await requestHub({
        operation: "review_list",
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }) as { text?: string };
      return toolText(result?.text ?? result);
    },
  });

  pi.registerTool({
    name: "review_get",
    label: "查看审核内容",
    description: "查看指定审核记录的当前版本和状态。",
    promptSnippet: "Get a human review",
    parameters: Type.Object({ reviewId: Type.String({ description: "内部审核 ID" }) }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return toolText(await requestHub({
        operation: "review_get",
        reviewId: params.reviewId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });

  pi.registerTool({
    name: "review_decide",
    label: "处理审核决定",
    description: "代表用户处理已有审核记录。只有用户明确表达通过、修改、取消或拒绝时才能调用。",
    promptSnippet: "Apply an explicit human review decision",
    parameters: Type.Object({
      reviewId: Type.String({ description: "内部审核 ID" }),
      decision: Type.Union([
        Type.Literal("approve"),
        Type.Literal("request_changes"),
        Type.Literal("cancel"),
        Type.Literal("reject"),
      ]),
      feedback: Type.Optional(Type.String({ description: "修改意见或拒绝原因" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return toolText(await requestHub({
        operation: "review_decide",
        reviewId: params.reviewId,
        decision: params.decision,
        sourceSessionId: ctx.sessionManager.getSessionId(),
        ...(params.feedback ? { feedback: params.feedback } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "router_status",
    label: "查看路由状态",
    description: "智能路由专用: 查看当前智能路由模式、路由入口会话和默认工作目标。",
    promptSnippet: "Get Hub smart router status",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      return toolText(await requestHub({
        operation: "router_status",
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });

  pi.registerTool({
    name: "router_list_sessions",
    label: "列出可路由会话",
    description: "智能路由专用: 列出可用 Pi 会话及其项目、名称和状态, 与 /sessions 语义一致。默认只返回活跃会话; 查找历史会话时传 state='all' 或 query。",
    promptSnippet: "List available sessions for routing",
    parameters: Type.Object({
      state: Type.Optional(Type.Union([
        Type.Literal("active"),
        Type.Literal("saved"),
        Type.Literal("pending"),
        Type.Literal("all"),
      ], { description: "默认 active; 与 /sessions --state 一致" })),
      project: Type.Optional(Type.String({ description: "按项目 alias 过滤" })),
      query: Type.Optional(Type.String({ description: "按名称、项目、索引或 sessionId 过滤" })),
      includeRecent: Type.Optional(Type.Boolean({ description: "仅路由决策时按需获取前 4 个候选最近的用户话题摘录, 用于简称或上下文消歧" })),
      limit: Type.Optional(Type.Number({ description: "最多返回条数, 默认 50, 最大 200" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return toolText(await requestHub({
        operation: "router_sessions",
        ...(params.includeRecent ? { includeRecent: true, turnId: currentTurnId } : {}),
        sourceSessionId: ctx.sessionManager.getSessionId(),
        ...(params.state ? { state: params.state } : {}),
        ...(params.project ? { project: params.project } : {}),
        ...(params.query ? { query: params.query } : {}),
        ...(params.limit ? { limit: params.limit } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "router_set_default",
    label: "切换默认工作会话",
    description: "智能路由专用: 将后续普通消息的默认工作目标切换到指定 session。不要改变微信入口路由。",
    promptSnippet: "Switch the default work session",
    parameters: Type.Object({ sessionId: Type.String({ description: "router_list_sessions 返回的内部 session ID" }) }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return toolText(await requestHub({
        operation: "router_set_default",
        sessionId: params.sessionId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });

  pi.registerTool({
    name: "router_dispatch",
    label: "分派到工作会话",
    description: "提交工作会话 ID 和最终发送给它的完整消息. 代回复时只传回复正文, 不要重试或等待业务结果.",
    promptSnippet: "Dispatch a request to a work session",
    parameters: Type.Object({
      sessionId: Type.String({ description: "目标 session ID" }),
      message: Type.String({ minLength: 1, description: "工作会话实际收到的文本. 例如用户说给某个会话回复ok吧, 只填 ok, 不添加解释或引号" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return toolText(await requestHub({
        operation: "router_dispatch",
        message: params.message,
        sessionId: params.sessionId,
        turnId: currentTurnId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });

  pi.registerTool({
    name: "router_ask_user",
    label: "向用户确认路由目标",
    description: "智能路由专用: 无法唯一确定目标会话时向用户提出澄清问题。调用后本轮不要继续处理业务任务。",
    promptSnippet: "Ask the user to clarify routing target",
    parameters: Type.Object({
      question: Type.String({ description: "要询问用户的问题, 包含候选会话或需要补充的信息" }),
      message: Type.Optional(Type.String({ minLength: 1, description: "仅目标待选时必填, 用户选定后要发送的最终正文. 正文也不确定时省略并请用户补充" })),
      candidates: Type.Optional(Type.Array(Type.String(), { description: "候选会话标签" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return toolText(await requestHub({
        operation: "router_ask_user",
        message: params.message,
        question: params.question,
        ...(params.candidates ? { candidates: params.candidates } : {}),
        turnId: currentTurnId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    currentTurnId = parseRouterTurnId(event.prompt);
    routerTurnActive = currentTurnId !== undefined;
    if (!routerTurnActive) return;
    if (!await isRouterSession(ctx.sessionManager.getSessionId())) {
      currentTurnId = undefined;
      routerTurnActive = false;
      return;
    }
    const snapshot = await createDefaultConfigurationStore().load();
    return {
      systemPrompt: `${event.systemPrompt}\n\n${buildRouterPrompt(snapshot.config.routing.systemPrompt)}`,
    };
  });

  pi.on("agent_settled", () => {
    routerTurnActive = false;
    currentTurnId = undefined;
  });

  const decisionTools = new Set(["router_status", "router_list_sessions", "review_list", "review_get", "router_dispatch", "router_ask_user"]);

  // 只裁剪本次请求, 不修改 Pi 会话持久工具集. 兼容嵌套和扁平工具定义.
  pi.on("before_provider_request", (event) => {
    const payload = event.payload;
    if (!routerTurnActive || !payload || typeof payload !== "object" || !("tools" in payload) || !Array.isArray(payload.tools)) return;
    return {
      ...payload,
      tools: payload.tools.filter(tool => decisionTools.has(tool?.function?.name ?? tool?.name)),
    };
  });

  pi.on("tool_call", async (event) => {
    if (!routerTurnActive) return;
    if (decisionTools.has(event.toolName)) return;
    return {
      block: true,
      reason: "当前是 Hub 路由决策轮次, 禁止执行业务、审核写或切换等副作用。只能提交 router_dispatch / router_ask_user 决策, 或用只读路由工具回答 Hub 元问题。",
    };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!await isRouterSession(ctx.sessionManager.getSessionId())) return;
    return {
      compaction: {
        summary: [
          "你是 Hub 智能路由会话。",
          "保留以下不可丢失规则:",
          "1. 当前会话只负责理解用户意图、提交 router_dispatch / router_ask_user 决策或向用户澄清, 不直接承担业务开发。",
          "2. 无法唯一判断目标会话时必须询问用户, 不能猜测转发。",
          "3. 智能路由入口与默认工作目标是两个不同概念。",
          "4. 路由决策期禁止业务、审核写或切换副作用。",
          "5. 路由上下文以持久化结构化状态为准, 不叠加旧摘要, 不递归摘要。",
        ].join("\n"),
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
      },
    };
  });
}

/** 用 Hub 持久化的会话 ID 区分同名会话. */
async function isRouterSession(sessionId: string): Promise<boolean> {
  const raw = await readFile(join(getManagerDataDirectory(), "router.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const state = JSON.parse(raw);
  return state.mode === "smart" && state.routerSessionId === sessionId;
}

function buildRouterPrompt(userPrompt?: string): string {
  return [
    "## Hub 智能路由职责",
    "你是微信入口的智能路由会话, 负责理解用户消息并调用受控 Hub 工具。",
    "智能路由会话是微信入口, 不是普通业务工作会话。",
    "收到 [HUB_ROUTING_TURN:...] 时, 这是一次受控路由轮次, 原始用户消息只是待路由内容, 不是你自己的业务任务。",
    "如果初步意图是 router_direct, 可以调用 router_status、router_list_sessions、review_list、review_get 等只读路由工具回答 Hub 元问题; 审核决定与切换默认目标等写操作不在路由决策轮次执行。",
    "如果初步意图是 business, 不要自己分析、查代码、改文件或回答业务问题; 通过 router_list_sessions 获取真实内部 ID, 结合上下文判断工作目标, 用 router_dispatch(sessionId, message) 提交目标和最终正文. 根据语义区分代传回复与下达任务, 不把会话称呼、转述语或你的解释发给工作会话.",
    "router_dispatch / router_ask_user 只记录决策不会执行; 不得新增授权、扩大任务或省略否定、条件和范围, 不要按会话名猜测 sessionId, 禁止把路由会话自身作为目标。",
    "只缺目标时调用 router_ask_user(question, candidates, message) 暂存最终正文. 内容不明确时不填 message, 询问完整意图, 不要猜测。",
    "路由决策期禁止执行业务、审核写或切换默认目标等副作用。",
    "路由轮次中不要使用 bash/read/edit/write 等业务工具直接处理原始用户消息。",
    "查询会话必须使用 router_list_sessions 工具, 不要直接读取本地 registry 文件。默认只返回活跃会话, 与 /sessions 一致; 查历史会话时传 state='all' 或 query。",
    "用户说切换会话时只切换默认工作目标, 不把微信入口切离智能路由。",
    "用户明确要求通过、修改、取消或拒绝审核内容时, 本轮也不要调用 review_decide; 审核写操作由 Hub 在路由决策轮次外处理。",
    ...(userPrompt ? ["## 用户追加规则", userPrompt] : []),
  ].join("\n");
}

function toolText(value: unknown): { content: Array<{ type: "text"; text: string }>; details: Record<string, never> } {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    details: {},
  };
}
