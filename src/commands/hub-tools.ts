import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GatewayControlClient } from "../gateway/gateway-control-ipc.ts";
import { getManagerDataDirectory } from "../config/paths.ts";
import { createDefaultConfigurationStore } from "../config/store.ts";
import { buildRouterPrompt } from "../router/intent-router.ts";
import { parseRouterTurnId, registerRouterContext } from "../router/router-context.ts";

/**
 * 向当前 Hub daemon 发起受控 extension 请求。
 *
 * @param payload 操作和参数。
 * @returns daemon 返回结果。
 */
export async function requestHub(payload: Record<string, unknown>): Promise<unknown> {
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
  let discussing = false;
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
      imagePath: Type.Optional(Type.String({ minLength: 1, description: "先发送的本机图片绝对路径" })),
      confirmSubmit: Type.Optional(Type.Boolean({ description: "仅接受微信明确回复确认提交, 不接受普通通过" })),
      parent: Type.Optional(Type.Object({ reviewId: Type.String({ minLength: 1 }), version: Type.Integer({ minimum: 1 }) },
        { description: "同一会话已批准的上一阶段审核和版本" })),
      onApprovePrompt: Type.Optional(Type.String({ description: "用户通过后交回当前来源会话的提示词" })),
      onChangesRequestedPrompt: Type.Optional(Type.String({ description: "用户要求修改后交回当前来源会话的提示词" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await requestHub({
        operation: params.imagePath || params.parent || params.confirmSubmit ? "review_stage" : "review_request",
        imagePath: params.imagePath,
        parent: params.parent,
        confirmSubmit: params.confirmSubmit,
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
      imagePath: Type.Optional(Type.String({ minLength: 1, description: "图片审核必须提供新版图片绝对路径" })),
      summary: Type.Optional(Type.String({ description: "新的审核说明" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return toolText(await requestHub({
        operation: params.imagePath ? "review_update_image" : "review_update",
        sourceSessionId: ctx.sessionManager.getSessionId(),
        imagePath: params.imagePath,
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
      version: Type.Integer({ minimum: 1, description: "用户明确决定的审核版本" }),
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
        version: params.version,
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
    description: "智能路由专用: 查看当前智能路由模式、路由入口会话和默认工作目标, 包含主会话状态和子代理运行数量.",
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
    description: "智能路由专用: 列出可用 Pi 会话及其项目、名称和状态, 与 /sessions 语义一致. active 仅表示在线, workerState 是主进程状态, runtimeState 是综合执行状态, subagentCount 是运行中子代理数. 默认只返回活跃会话; 查找历史会话时传 state='all' 或 query。",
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
      includeRecent: Type.Optional(Type.Boolean({ description: "按需核对所有活跃工作会话的近期问答, 非活跃会话每轮最多 4 个, 仅限路由决策" })),
      limit: Type.Optional(Type.Number({ description: "活跃会话默认全部返回, 无需指定 limit. 历史查询默认 50, 显式 limit 最大 200" })),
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
    name: "router_list_projects",
    label: "列出已授权项目",
    description: "智能路由专用: 列出已登记且位于授权根内的项目 alias 与显示名称, 不返回本地路径。",
    promptSnippet: "List authorized Hub projects",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      return toolText(await requestHub({
        operation: "router_list_projects",
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });

  pi.registerTool({
    name: "router_create_session",
    label: "创建会话",
    description: "智能路由专用: 在已授权项目中创建会话并可选发送初始任务。项目不明确时先询问用户, 不要猜测路径或默认项目。",
    promptSnippet: "Create a Hub session and optionally send its initial task",
    parameters: Type.Object({
      project: Type.String({ description: "router_list_projects 返回的已授权项目 alias" }),
      name: Type.Optional(Type.String({ description: "会话名称, 1-100 个字符" })),
      mode: Type.Optional(Type.Union([
        Type.Literal("background"),
        Type.Literal("ui"),
      ], { description: "默认 background; 仅用户明确要求前台/可见/UI 时用 ui" })),
      task: Type.Optional(Type.String({ minLength: 1, description: "新会话实际收到的初始任务正文, 去掉创建会话等转述; 没有任务则省略" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return decisionResult(currentTurnId, await requestHub({
        operation: "router_create_session",
        project: params.project,
        ...(params.name ? { name: params.name } : {}),
        ...(params.mode ? { mode: params.mode } : {}),
        ...(params.task ? { task: params.task } : {}),
        turnId: currentTurnId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });

  pi.registerTool({
    name: "router_resume_session",
    label: "恢复历史会话",
    description: "智能路由专用: 恢复历史工作会话并切换到默认工作目标, 可附带初始任务正文; 不重复创建会话。",
    promptSnippet: "Resume a saved Hub session and optionally send a task",
    parameters: Type.Object({
      sessionId: Type.String({ description: "router_list_sessions 返回的内部 session ID" }),
      task: Type.Optional(Type.String({ minLength: 1, description: "恢复后实际发送的任务正文; 仅恢复则省略" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return decisionResult(currentTurnId, await requestHub({
        operation: "router_resume_session",
        sessionId: params.sessionId,
        ...(params.task ? { task: params.task } : {}),
        turnId: currentTurnId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });

  pi.registerTool({
    name: "router_run_task",
    label: "运行独立任务",
    description: "仅智能路由提交一次明确的立即运行请求. 使用本轮目录中的任务 ID, 本次要求仅摘取用户原文.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, maxLength: 64 }),
      additionalInstructions: Type.Optional(Type.String({ maxLength: 2000 })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return decisionResult(currentTurnId, await requestHub({
        ...params, operation: "router_run_task", turnId: currentTurnId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });
  pi.registerTool({
    name: "router_review_decide",
    label: "回复微信审核",
    description: "关联本轮已送达的审核版本. 提问、讨论、附加条件用 discuss 原文续接, 不作决定. 明确的审核决定才用其他选项.",
    parameters: Type.Object({
      reviewId: Type.String(),
      version: Type.Integer({ minimum: 1 }),
      decision: Type.Union([Type.Literal("discuss"), Type.Literal("request_changes"), Type.Literal("approve"), Type.Literal("cancel"), Type.Literal("reject")]),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return decisionResult(currentTurnId, await requestHub({
        ...params, operation: "router_review_decide", turnId: currentTurnId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });
  pi.registerTool({
    name: "router_stop_session",
    label: "关闭工作会话",
    description: "智能路由专用: 关闭指定工作会话的全部前后台实例。会话忙碌时普通关闭会被拒绝; 只有用户明确要求强制关闭时才传 force=true。",
    promptSnippet: "Close a Hub work session without stopping the router entry",
    parameters: Type.Object({
      sessionId: Type.String({ description: "router_list_sessions 返回的内部 session ID" }),
      force: Type.Optional(Type.Boolean({ description: "仅当用户明确要求强制关闭/强制停止时传 true" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return decisionResult(currentTurnId, await requestHub({
        operation: "router_stop_session",
        sessionId: params.sessionId,
        ...(params.force === true ? { force: true } : {}),
        turnId: currentTurnId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
      }));
    },
  });

  pi.registerTool({
    name: "router_abort_session",
    label: "中断正在执行的任务",
    description: "智能路由专用: 仅中断指定工作会话正在执行的任务并保留会话活跃; 未指定目标时 smart 模式使用默认工作会话, direct 模式使用当前绑定会话。不能中断路由入口自身。",
    promptSnippet: "Abort the running task of a Hub work session",
    parameters: Type.Object({
      sessionId: Type.Optional(Type.String({ description: "可选目标 session ID; 省略时使用默认工作会话" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return decisionResult(currentTurnId, await requestHub({
        operation: "router_abort_session",
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        turnId: currentTurnId,
        sourceSessionId: ctx.sessionManager.getSessionId(),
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
      independent: Type.Optional(Type.Boolean({ description: "仅明确与待审稿无关的独立工作标为 true, 按微信原文投递" })),
      message: Type.String({ minLength: 1, description: "工作会话实际收到的文本. 例如用户说给某个会话回复ok吧, 只填 ok, 不添加解释或引号" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return decisionResult(currentTurnId, await requestHub({
        operation: "router_dispatch",
        independent: params.independent,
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
      return decisionResult(currentTurnId, await requestHub({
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
    // 新版 Pi 的自定义消息没有 prompt, 不继承上一轮路由权限.
    currentTurnId = "prompt" in event && typeof event.prompt === "string"
      ? parseRouterTurnId(event.prompt)
      : undefined;
    discussing = "prompt" in event && typeof event.prompt === "string" && event.prompt.startsWith("[HUB_REVIEW_DISCUSSION]\n");
    routerTurnActive = currentTurnId !== undefined;
    if (!routerTurnActive) return;
    if (!await isRouterSession(ctx.sessionManager.getSessionId())) {
      currentTurnId = undefined;
      routerTurnActive = false;
      return;
    }
    const snapshot = await createDefaultConfigurationStore().load();
    return {
      systemPrompt: buildRouterPrompt(snapshot.config.routing.systemPrompt),
    };
  });

  pi.on("agent_settled", () => {
    discussing = false;
    routerTurnActive = false;
    currentTurnId = undefined;
  });

  const decisionTools = new Set([
    "router_status",
    "router_list_sessions",
    "router_list_projects",
    "review_list",
    "review_get",
    "router_dispatch",
    "router_run_task",
    "router_review_decide",
    "router_ask_user",
    "router_create_session",
    "router_resume_session",
    "router_stop_session",
    "router_abort_session",
  ]);

  const discussionTools = new Set(["review_get", "read"]);
  const allowedTools = () => discussing ? discussionTools : routerTurnActive ? decisionTools : undefined;

  // 只裁剪本次请求, 不修改 Pi 会话持久工具集. 兼容嵌套和扁平工具定义.
  pi.on("before_provider_request", (event) => {
    const payload = event.payload;
    const allowed = allowedTools();
    if (!allowed || !payload || typeof payload !== "object" || !("tools" in payload) || !Array.isArray(payload.tools)) return;
    return {
      ...payload,
      tools: payload.tools.filter(tool => allowed.has(tool?.function?.name ?? tool?.name)),
    };
  });

  pi.on("tool_call", async (event) => {
    const allowed = allowedTools();
    if (!allowed || allowed.has(event.toolName)) return;
    if (discussing) return { block: true, reason: "审核讨论只允许读取资料和核实审核内容, 不执行操作." };
    return {
      block: true,
      reason: "当前是 Hub 路由决策轮次, 禁止执行业务、审核写或切换等副作用。只能提交受控路由决策, 或用只读路由工具回答 Hub 元问题。",
    };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!await isRouterSession(ctx.sessionManager.getSessionId())) return;
    return {
      compaction: {
        summary: [
          "你是 Hub 智能路由会话。",
          "保留以下不可丢失规则:",
          "1. 当前会话只负责理解用户意图、提交受控路由决策或向用户澄清, 不直接承担业务开发。",
          "2. 无法唯一判断目标会话时必须询问用户, 不能猜测转发。",
          "3. 智能路由入口与默认工作目标是两个不同概念。",
          "4. 路由决策期禁止业务、审核写或切换副作用。",
          "5. 会话创建、恢复、关闭和中断只能通过受控决策工具提交, 由 Hub 校验项目授权、忙碌状态和路由入口保护后执行。",
          "6. 路由上下文以持久化结构化状态为准, 不叠加旧摘要, 不递归摘要。",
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

/** 仅在 Hub 确认接收决策后使用 Pi 原生终止标记. 不取消运行中的会话. */
function decisionResult(turnId: string | undefined, result: unknown) {
  if (!turnId || !result || typeof result !== "object" || !("accepted" in result) || result.accepted !== true) {
    return toolText(result);
  }
  return { ...toolText(result), details: { acceptedTurnId: turnId }, terminate: true };
}

function toolText(value: unknown): { content: Array<{ type: "text"; text: string }>; details: Record<string, never> } {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    details: {},
  };
}
