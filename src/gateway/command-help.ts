/** 微信端只读帮助. 命令参数和错误提示共用同一份用法. */
const commands = {
  new: "/new [--mode background|ui] [--project <别名>] [--name <名称>]",
  sessions: "/sessions [--project <别名>] [--state active|saved|pending|all]",
  resume: "/resume <索引或名称>",
  last: "/last [索引或名称]",
  stop: "/stop [索引或名称] [--force]",
  abort: "/abort [索引或名称]",
  projects: "/projects",
  taskList: "/task list",
  taskRun: "/task run <任务ID> [本次要求]",
  router: "/router on|off|status",
  model: "/router model [list|status|default|previous|关键词或完整provider/id|序号]",
  watch: "/watch [--all]",
  status: "/status",
  renew: "/renew",
  retry: "/retry <message-id> --confirm",
};

export const ROUTER_MODEL_USAGE = commands.model;

export const HELP_TOPICS = {
  sessions: [
    "会话管理",
    "先用 `/sessions` 查活跃会话, `/sessions --state saved` 查已保存会话.",
    "`/projects` 查项目. 登记已授权项目: `/projects add <别名> --name <名称> --path <绝对路径>`.",
    "`/projects default <别名>` 设默认项目, `/projects remove <别名>` 移除登记.",
    "`/new --project demo --name 文档检查` 新建后台会话. 可见窗口需 Windows Terminal 和 `--mode ui`.",
    "`/last 12` 只读回顾, `/resume 12` 才切换工作目标.",
    "`/abort 12` 只中断本轮. `/stop 12` 关闭实例, 忙碌时拒绝关闭. `--force` 会中断后关闭.",
    "省略中断或关闭的目标时, 直连作用于绑定会话, 智能路由作用于默认工作会话.",
    "发送图片时可附问题. 在电脑端用 `/wx attachments` 查看当前分支的历史图片.",
  ],
  router: [
    "智能路由与模型",
    "`/router on` 开启后可说: 把这句话交给 #12: 检查文档链接. 目标不明确时按提示选编号.",
    "`/router status` 查看模式, `/router off` 回到默认工作会话直连.",
    "`/router model list` 查目录, `/router model 2` 按返回序号切换, `/router model previous` 切回上一个.",
    "`/router model default` 恢复默认路由模型. 切换路由模型不改变工作会话模型.",
    "附件交给目标会话处理, 请让文字说明包含目标和任务.",
  ],
  task: [
    "独立定时任务",
    "默认关闭. 在电脑上配置 `~/.pi/agent/wechat-session-manager/independent-tasks.json` (自定义目录以 PI_CODING_AGENT_DIR 为准), 需要已授权的项目和可用模型.",
    "`/task list` 查 ID 和暂停状态. 暂停时自动和手动运行都不可用.",
    "`/task run weekly-check 只查首页` 单独执行一次, 附加要求不改变定时计划或当前会话.",
    "智能路由可按手动短语识别自然语言请求, 例如: 帮我检查文档链接, 只查首页.",
    "重新发送会再执行一次. 受理不代表成功, 先用 `/watch` 和 `/last` 核对结果.",
    "配置示例: https://github.com/yangfeng20/pi-wechat-session-hub/blob/main/docs/decisions/independent-tasks.md",
  ],
  review: [
    "审核与修改",
    "智能模式可以直接追问内容, 如「第二条依据是什么?」. 讨论不算通过. 要求确认提交的通知请按提示单独回复.",
    "仅在收到待审核通知后回复. 只有一项时可发 `通过`、`修改: 补充测试结果`、`取消` 或 `拒绝`.",
    "多项时写明完整标题或通知中的固定编号, 如 `修改 1002: 缩短摘要`. 新版使用新编号, 不是列表位置.",
    "只有确认执行通知中说明的动作时才发 `通过 1002`. 通过会续接来源会话, 业务结果以最终回执为准.",
  ],
  watch: [
    "进度与后台容量",
    "`/watch` 查看打开和异常的会话, `/watch --all` 包含历史. 根据标题、项目和最后提问确认目标.",
    "🟢 运行中 (+2) 表示主会话和两个子代理都在工作. 🟣 子代理运行中 ×2 表示主会话空闲, 子代理仍在工作.",
    "🔴 异常时先发 `/last 12` 核对最近结果. `/retry` 可能重复执行, 不要盲目重试.",
    "后台空闲时可自动回收, 历史仍保留. 容量不足时先核对进度, 只关闭确认不用的空闲会话.",
  ],
  examples: [
    "常用场景",
    "回顾而不切换: 发 `/sessions` 找到编号, 再发 `/last 12`.",
    "同时处理多个项目: 发 `/router on`, 再说: 让 #12 只读检查文档.",
    "临时执行: 发 `/task list` 确认 ID, 再发 `/task run weekly-check`.",
    "修改草稿: 收到待审通知后发 `修改 1: 补充结论`, 等待新版.",
    "上面的编号、项目和任务 ID 均为示例, 请替换成实际值.",
  ],
};

export type HelpTopic = keyof typeof HELP_TOPICS;
export const HELP_USAGE = "/help [" + Object.keys(HELP_TOPICS).join("|") + "]";
export const GATEWAY_COMMAND_USAGE = "用法: " + [...Object.values(commands), HELP_USAGE].join(" | ");

export function isHelpTopic(value: string): value is HelpTopic {
  return Object.hasOwn(HELP_TOPICS, value);
}

function item(command: string, description: string): string {
  return "- `" + command + "` " + description;
}

export function gatewayHelp(topic?: HelpTopic): string {
  if (topic) {
    const [title, ...lines] = HELP_TOPICS[topic];
    return ["**" + title + "**", ...lines.map(line => "- " + line), "", "发送 `/help` 返回命令总览."].join("\n");
  }

  return [
    "**微信命令帮助**",
    "",
    "**会话命令**",
    item(commands.new, "创建会话"),
    item(commands.sessions, "查编号"),
    item(commands.last, "只读回顾"),
    item(commands.resume, "切换目标"),
    item(commands.abort, "只中断本轮"),
    item(commands.stop, "关闭会话, 强制关闭会中断任务"),
    "",
    "**项目命令与任务**",
    item(commands.projects, "列出项目, 管理方法见 /help sessions"),
    item(commands.taskList, "查独立任务"),
    item(commands.taskRun, "另开后台会话执行一次"),
    item(commands.router, "开关或查看智能路由"),
    item(commands.model, "查询或切换路由模型"),
    "",
    "**Hub 状态与队列**",
    item(commands.watch, "查看进度和子代理, --all 含历史"),
    item(commands.status, "查看连接和当前会话"),
    item(commands.renew, "恢复通知通道并补发积压通知"),
    item(commands.retry, "重新执行失败消息, 可能重复产生副作用"),
    "",
    "**按场景查看**",
    ...Object.entries(HELP_TOPICS).map(([key, [title]]) => item("/help " + key, title)),
  ].join("\n");
}
