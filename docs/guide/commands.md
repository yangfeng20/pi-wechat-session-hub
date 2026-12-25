# 命令速查

[返回首页](../../README.md) · [场景示例](examples.md)

## 按问题查帮助

在微信中直接发送下表左侧的指令. 查询帮助不会启动任务或切换会话.

| 微信帮助 | 可以查到什么 |
| --- | --- |
| `/help sessions` | 创建、回顾、中断和关闭会话, 查看图片 |
| `/help router` | 智能路由、目标确认和模型切换 |
| `/help task` | 配置文件、手动运行、暂停和重复执行的影响 |
| `/help review` | 只有一项或多项待审时如何修改、通过或取消 |
| `/help watch` | 识别子代理状态、处理容量不足 |
| `/help examples` | 按场景顺序发送哪些消息 |

## 本机命令

输入 `/wx` 并回车会打开交互式操作菜单; 输入 `/wx ` 可补全子命令. `/wechat-manager` 是兼容别名. Pi 本机的 Hub 命令统一位于 `/wx` 下, 不会注册全局 `/help`、`/projects` 或 `/status`.

| 命令 | 行为 |
|---|---|
| `/wx login` | 在本地 TUI 扫码, create-only 写入 Hub 自己的凭证 |
| `/wx start` | 幂等启动独立后台 Gateway; 首次使用时初始化当前目录授权 |
| `/wx status` | 查询后台连接、PID、会话数、项目和授权根目录, 当前终端自身的接入状态, 以及可见 UI 模式可用性 |
| `/wx roots` | 查看本机授权根目录 |
| `/wx roots add-current` | 授权当前 Pi session 目录及其子目录, 并接入当前会话 |
| `/wx roots add <绝对路径>` | 在本地 TUI 授权一个工作区根目录 |
| `/wx projects` | 查看自动识别和手动登记的项目 |
| `/wx stop` | 弹出二次确认; 确认后停止接收新消息并安全收尾 |
| `/wx restart` | 安全重启后台 Gateway, 等待新服务就绪; 服务已停止时启动服务 |
| `/wx autostart on` | 开启 Windows 当前用户登录后自动连接 |
| `/wx autostart off` | 关闭并移除 Windows 登录任务 |
| `/wx attachments` | 打开当前分支已保存的用户图片 |
| `/wx help` | 查看本机命令帮助 |

停止时, Gateway 先停止接收新微信消息, 再 drain 已入队 route 工作并等待正在处理的 Pi turn 收尾. `/wx stop` 在后台收尾期间提示"正在停止", 完成后再通知最终状态. `/wx restart` 会安全停止旧后台进程并启动新进程, 等待新服务就绪或报告失败; 它不会启动新旧并行 poller. 如果 daemon 非正常退出, durable queue 会保留未完成项; 这些项会在下次处理时被自动跳过并向微信回一条提示, 不会卡死后续消息. 需要重新执行时用 `/retry <message-id> --confirm`.

Windows 自动启动默认关闭; 开启后在当前用户登录 Windows 时使用已保存授权连接. 它不在 Windows 登录桌面前运行, 也不会在启动时弹出扫码窗口. 如果尚未完成微信授权或授权失效, 需要先在 Pi TUI 执行 `/wx login`. 非 Windows 平台执行 `/wx autostart on` 会被明确拒绝.

## 微信端命令

只解析支持的命令. 未知命令直接返回错误, 不会当作普通消息交给模型. 项目路径必须处于本机已授权的目录内.

```text
/new [--mode background|ui] [--project <alias>] [--name <名称>]
/sessions [--project <alias>] [--state active|saved|pending|all]
/resume <会话索引|名称>
/last [会话索引|名称]
/stop [会话索引|名称] [--force]
/abort [会话索引|名称]
/retry <message-id> --confirm
/router on|off|status
/renew
/task list
/task run <任务ID> [本次要求]
/router model [list|status|default|previous|关键词或完整provider/id|序号]
/watch [--all]
/status
/projects
/projects add <别名> --name <名称> --path <绝对路径>
/projects remove <别名>
/projects default <别名>
/help [sessions|router|task|review|watch|examples]
```

| 命令 | 是否改变状态 | 作用 |
|---|---|---|
| `/new` | 是 | 新建并选中工作会话 |
| `/sessions` | 否 | 一次列出 Hub 管理的全部匹配会话 |
| `/resume` | 是 | 切换工作目标, 智能模式下保留路由入口 |
| `/last` | **否** | 只读回顾目标会话最近一轮对话 |
| `/stop` | 是 | 关闭目标会话的全部前后台实例; 忙碌时普通关闭被拒绝, 仅 `--force` 明确授权才中断后关闭 |
| `/abort` | 是 | 仅中断目标会话正在执行的任务并保留会话活跃 |
| `/retry` | 是 | 重新执行指定消息, 可能产生副作用 |
| `/router on\|off\|status` | 是/否 | 开启、关闭或查看智能路由模式 |
| `/renew` | **否** | 续命通知通道并补发积压通知, 不触发会话与模型 |
| `/task list` | 否 | 查看独立任务及暂停状态 |
| `/task run <任务ID> [本次要求]` | 是 | 新建后台会话执行一次, 本次要求不写回定时计划, 不切换当前会话 |
| `/router model` | 视参数而定 | 查询或切换路由模型 |
| `/watch` | 否 | 默认总览「打开着」的会话; `--all` 查看全部历史会话 |
| `/status` | 否 | 展示 Hub、当前会话与 UI 模式可用性 |
| `/projects` | 否 | 列出已登记项目 |
| `/projects add`、`/projects remove`、`/projects default` | 是 | 登记、移除或选择默认项目 |
| `/help` | 否 | 查看命令帮助 |

## 会话切换

`/new` 默认在后台创建会话, 也可显式使用 `/new --mode ui` 在新 Windows Terminal tab 中创建可见 UI 会话. `/sessions` 默认列出 Hub 管理的全部活跃前台和后台会话, 一次回复展示全部匹配会话, 以 **markdown 表格**展示索引、标题、模式与状态, 当前微信路由在标题后标记为 `（当前）`, 表格下方汇总涉及的项目. 标题优先显示 session name; 未命名时使用 Pi `/resume` 同样采用的首条用户文本, 最长 32 个 Unicode 字符, 超出以 `...` 省略. `/resume 3` 把微信 route 切换到索引为 `3` 的会话. 如果切换目标的 agent 已处于 idle, 回复会附带最近一次回复预览; 超过 3800 个 Unicode 字符时只显示结尾并提示完整内容仍在会话中. 如果 agent 正在运行, 只确认切换, 不发送旧回复. 索引在会话排序变化后保持不变, 不因列表重排而复用.

`/router on` 会创建或恢复名为“智能路由”的后台 session, 保存当前 direct 工作会话, 并把微信 route 切到路由 session. smart 模式下, `/new` 创建会话并把默认工作目标切到新会话, `/resume` 恢复或复用目标会话并切换默认工作目标, 微信入口仍保持在智能路由. `/stop` 关闭指定工作会话的全部前后台实例, `/abort` 只中断正在执行的任务; 两者无参数时 smart 模式作用于默认工作会话, direct 模式作用于当前绑定会话. `/router off` 会把微信 route 直接切回默认工作目标; 没有可用目标时会清空 route, 不会把普通消息留在路由 session.

## 进度与状态

`/watch` 默认只展示**打开着**的会话(registry 中仍有 worker 实例)以及异常或断连会话; `/watch --all` 展开全部历史会话. 表格列包含索引、**最后提问**、**标题 / 项目**、状态与相对活动时间. 无标题时只显示项目名. 路由会话的最后提问展示原始用户消息, 不展示内部路由提示.

`/watch` 只读本机 pi-subagents 的异步运行记录. 主会话空闲但仍有子代理运行时显示 `🟣 子代理运行中 ×4`, 总览按会话单独统计. 主会话也在运行时显示 `🟢 运行中 (+4)`, 只计入运行中. 工作流容器不重复计数, 异常等状态优先展示. 插件未安装或状态记录不可读时仍展示主会话状态.

之所以按「是否还有 worker 实例」而非「会话状态」筛选, 是因为大量历史会话长期处于空闲状态, 若按状态展示会让总览被上百个早已关闭的会话淹没. 失败类型直接从 Pi transcript 的 `stopReason` 与 `errorMessage` 读取, 可识别周/5 小时/月额度、TPM 限流、网络错误、鉴权错误与上游合规拦截; 如果上游错误提供重置时间, 会原样显示.

只有真正需要用户处理的失败才算异常: 用户主动中断(`aborted`)归为「已中断」, 默认与空闲会话一起收起; 超过 24 小时的失败视为历史记录, 不再占据异常列表. 这样早已结束的会话不会永久显示为错误. 当前 worker 的 `running` 状态可直接读取, 但 Hub 没有独立的 turn 定时心跳, 因此不臆测“卡住”状态. `/status` 额外输出 `可见 UI 模式`; 平台不支持或缺少 `wt.exe` 时显示 `不可用` 及具体原因.
