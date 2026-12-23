# Pi 微信会话枢纽

[![npm](https://img.shields.io/npm/v/pi-wechat-session-hub?style=flat-square)](https://www.npmjs.com/package/pi-wechat-session-hub)
[![license](https://img.shields.io/npm/l/pi-wechat-session-hub?style=flat-square)](LICENSE)
[![node](https://img.shields.io/node/v/pi-wechat-session-hub?style=flat-square)](package.json)
[![Pi 版本兼容性](https://github.com/yangfeng20/pi-wechat-session-hub/actions/workflows/pi-compat.yml/badge.svg)](https://github.com/yangfeng20/pi-wechat-session-hub/actions/workflows/pi-compat.yml)

Pi WeChat Session Hub 是一个 Pi 扩展, 用微信管理本机多个 Pi 会话. Gateway 在独立后台进程中运行, 不依赖启动命令所在的 Pi TUI.

关闭所有 Pi TUI 后, 后台服务仍可通过微信收发消息; 在 Pi TUI 中用 `/resume` 恢复受管会话时, 会自动完成前后台 owner 交接, 微信消息随即进入可见终端.

**升级到 0.2.1:** 先等待在途任务结束. 更新后在各前台会话执行 `/reload`, 再执行一次 `/wx restart` 和 `/wx status`. 无需重新扫码. 回退前请先排空队列, 旧版不识别图文合并事件. 详见 [更新日志](CHANGELOG.md).

## 目录

- [特性](#特性)
- [系统要求](#系统要求)
- [安装](#安装)
- [首次使用](#首次使用)
- [架构与会话行为](#架构与会话行为)
- [本机命令](#本机命令)
- [微信端命令](#微信端命令)
- [智能路由与通用审核](#智能路由与通用审核)
- [接收微信附件](#接收微信附件)
- [在微信端找回上下文](#在微信端找回上下文)
- [配置](#配置)
- [安全与运行边界](#安全与运行边界)
- [常见问题](#常见问题)
- [开发与验证](#开发与验证)
- [更新日志](CHANGELOG.md)
- [许可证](#许可证)

## 特性

- 微信远程下发任务, 由本机 Pi 执行, 结果回到微信
- 会话常驻: Pi TUI 全部关闭后仍可在微信继续对话
- 定时唤醒与空闲回收: 仅对已授权项目中可核实的原生 pi-subagents `sessionOnly` schedule 提前恢复原会话; 空闲后台 worker 按阈值安全释放, 满载时只回收可安全释放者
- 前后台与多 runtime 接入: Pi 自己管理会话分支; Hub 只选择微信消息的目标 Pi runtime
- 可选智能路由模式: 微信入口固定进入路由会话, 路由会话通过受控工具分派到工作会话
- 通用人工审核: 任意 Pi session 可提交内容给微信审核, 支持通过、修改、取消和后续续接
- 多项目多会话: 每个项目可开多个会话, 稳定数字索引 + 会话名即可切换
- 恢复上下文: `/last` 只读回顾最近一轮对话, 不调模型不耗 token
- 严格安全边界: 授权根目录白名单, 未知命令 fail-closed, 审计不记录正文与凭证

## 系统要求

| 项 | 要求 | 说明 |
|---|---|---|
| 操作系统 | **Windows** | 可见 UI 模式依赖 Windows Terminal; 登录后自动启动使用当前用户 Run 注册表项 |
| Node.js | `>= 22.19.0` | 与 `package.json` 的 `engines` 一致 |
| Pi | `>= 0.85.1 < 2.0.0` | CI 矩阵覆盖 `0.85.1` / `1.0.0` / `1.3.0` |
| Windows Terminal | 建议安装 | 缺少 `wt.exe` 时阻塞可见 UI 操作, 后台模式仍可用 |
| PowerShell 7 | 建议安装 | 可见 UI tab 通过 `pwsh.exe` 启动固定脚本 |
| 微信 | iLink 能力账号 | 需能通过 `/wx login` 扫码授权 |

CI 在 `ubuntu-latest` 上跑 Pi 三版本兼容矩阵, 在 `windows-latest` 上额外覆盖 `0.85.1` 与 `1.3.0` 并验证真实平台的 `wt.exe` 探测逻辑.

### 平台限制的实际影响

非 Windows 平台, 或 Windows 上找不到 `wt.exe` 时:

- 扩展本身可以加载, `/wx login`、`/wx start`、`/wx status` 等本机命令可用
- 后台模式会话(`/new` 默认模式)完全可用
- **可见 UI 模式会被阻塞**: 微信端 `/new --mode ui`、`/resume` 到 UI 会话、`/wx autostart on` 都会返回明确原因并拒绝执行, 不会静默降级或产生半启动状态
- `/wx status` 与微信端 `/status` 会单独显示 `可见 UI 模式: 不可用 (原因)`, 便于提前判断

阻塞点位于 UI worker 启动前的平台与 `wt.exe` 能力校验, 因此不会留下孤儿窗口或未完成的 UI worker. 失败结果不缓存, 安装 Windows Terminal 后无需重启 daemon 即可重试.

## 安装

### 方式一: 从官方渠道安装(推荐普通用户)

Pi 会从 npm 或 git 拉取包并自动安装依赖, 扩展注册到用户级配置.

```bash
# 从 npm 安装, 最省事, 版本可追
pi install npm:pi-wechat-session-hub

# 固定版本, 避免升级带来的行为差异
pi install npm:pi-wechat-session-hub@0.2.1

# 从 GitHub 安装, 跟随默认分支, 适合追最新提交
pi install git:github.com/yangfeng20/pi-wechat-session-hub

# 固定到 tag 或 commit
pi install git:github.com/yangfeng20/pi-wechat-session-hub@v0.2.1
```

安装后:

```bash
pi list                                                    # 确认已在已安装包列表中
pi update --all                                            # 升级 Pi 与该包
pi remove npm:pi-wechat-session-hub                         # 卸载 npm 版本
pi remove git:github.com/yangfeng20/pi-wechat-session-hub   # 卸载 git 版本
```

> 只装到当前项目而非全局时, 在任意命令后加 `-l`, 包会写入 `.pi/settings.json`.

想临时试听不落盘, 用 `-e` 单次加载:

```bash
pi -e npm:pi-wechat-session-hub
```

### 方式二: 从源码本地开发安装

适合二次开发、调试与提交 PR.

```bash
git clone https://github.com/yangfeng20/pi-wechat-session-hub.git
cd pi-wechat-session-hub
npm install
npm run typecheck
npm test
```

三种加载方式, 按调试需求选择:

```bash
# A. 单次加载, 不改动任何设置, 最轻量
pi --extension ./extensions/wechat-session-hub.ts

# B. 把当前目录注册为本地包, 之后启动即生效(路径不会被复制)
pi install /absolute/path/to/pi-wechat-session-hub

# C. 项目级注册, 只对当前仓库生效
pi install -l .
```

方式 B/C 下修改源码后需要 `/reload` 或重启 Pi TUI; 若修改的是后台 daemon 代码, 还需 `/wx restart` 让新 daemon 生效.

## 首次使用

Node.js 需满足 `package.json` 中的最低版本. 首次使用顺序:

1. 在 Pi TUI 执行 `/wx login` 扫码授权.
2. 在 Pi TUI 执行 `/wx start` 启动后台服务. 如果 `allowedProjectRoots` 为空, Hub 会将当前 session 的 cwd 设为初始授权根, 并自动建立项目记录和默认项目.
3. 授权根内打开的 Pi session 会按当前文件夹名自动识别, 不需要逐个 `/projects add`. 如果后续要授权其他目录, 在本机 TUI 执行 `/wx roots add-current`, 或用 `/wx roots add <绝对路径>` 添加工作区根目录.

盘符根目录和用户主目录等过宽范围会要求本机确认. 授权根外的 Pi session 仍可在本机使用, 但不会接入 Hub; TUI 会提示如何添加授权根. Hub 不会扫描其他 session 文件.

配置和授权凭证保存在用户专属 Hub 目录, 仓库不包含账号凭证或授权 ID.

## 架构与会话行为

```text
Pi TUI A ─┐
Pi TUI B ─┼─ Pi 原生 session JSONL 树 (Pi 管理会话分支)
Pi RPC  ──┘
       ▲
       │ UI IPC / RPC
Hub daemon / Gateway <── iLink ── 微信
       └─ route(sessionId, instanceId) -> 一个选定 runtime
```

- `/wx start` 启动共享 daemon, 不绑定当前 Pi session. 关闭所有 Pi TUI 后, daemon 仍可通过微信收发消息.
- 每条微信 route 指向一个 Pi session 和一个具体 runtime, 不向打开同一 session 的所有 Pi 进程广播. 本机 TUI 接入目标 session 后, route 可切到该 TUI; TUI 关闭后, route 优先交给同 session 的其他已接入 runtime, 否则交给后台 RPC worker.
- Pi 原生 `/resume`、`/tree`、`/fork`、`/clone` 不由 Hub 拦截. `/tree` 留在同一个 session, 微信 route 不变; `/fork` 和 `/clone` 会创建新 session, 若操作来自当前 route 所连接的 TUI, route 随该 TUI 转到新 session.
- 新建微信会话默认在后台, 不自动打开 Windows Terminal tab. route、session JSONL 和稳定会话索引保留.
- Pi 自己管理同一 session 的多个运行时和分支; Hub 不阻止 Pi 本机切换或分支. session cwd 位于 `allowedProjectRoots` 内时会自动登记并纳入 Hub; 授权根外的会话仍可在本机使用, 但不接入微信管理.
- 当前 Pi TUI 已成功接入 Hub 时, footer 的扩展状态行会在 MCP 状态后显示 `🟢 微信: 已接入`; Gateway 重启或连接恢复期间显示 `🟡 微信: 连接中`, 确认未接入时显示 `⚪ 未接入`.
- Gateway 进程在线不代表当前 TUI 已接入. `/wx status` 会单独展示当前终端的接入状态、实例 ID、上次接入时间、重连失败次数和断开原因. Pi 本机切换会话后, bridge 会自动重新登记并恢复接入, 不需要重启 TUI.

### 后台生命周期与原生定时任务

Hub 的 Gateway 在持有 lease 期间以 10 秒有界轮询检查后台生命周期 (每轮默认最多唤醒 4 个、释放 4 个):

- 定时预唤醒只扫描已授权项目默认路径 `.pi/subagents/schedules/<id>/` 下的原生 schedule, 并逐项核对 `schedule.json`/`history.json` 与 session header: 必须是 `sessionOnly: true`, `cwd` 真实路径等于已授权项目, `ownerSessionFile` 是真实非软链接普通文件, 且在 registry 中唯一对应一个同项目、同 cwd、header id 一致的已登记会话. 软链接、损坏文件、cwd/owner 不一致、项目共享 schedule、暂停、已完成、已过期或有 `activeRunId` 的周期都会被跳过, 不会通过 schedule 路径启动未授权项目或任意文件.
- 对临近触发 (默认提前 2 分钟, `runtime.scheduleWakeLeadMs`) 且未来有效的 `sessionOnly` 周期, Hub 只做一件事: 如果该会话没有在线 owner, 通过现有后台恢复流程恢复原会话; 已在线则复用当前 owner. Hub 不调用 `schedule.run`/`schedule.run-due`, 不修改 schedule/history, 不手动重放任务, 也只由 Pi 原生计时器执行; 同一会话多个 schedule 同时临近时只恢复一次.
- 同一周期被 `/stop` 主动关闭后只抑制该周期, 不会立刻再次拉起; schedule 进入未来新周期后仍可正常预唤醒. 暂停、已完成和已过期周期不唤醒. 预唤醒后周期触发前实例异常退出时只做一次有限重试, 仍失败则停止该周期并去重告警, 后续周期不受影响.
- 普通后台 worker 空闲达到 `runtime.backgroundIdleReleaseMs` (默认 30 分钟) 才自动释放; 仅由定时预唤醒拉起的 worker 在对应周期进入终态、无其它工作且经过异步交接静默窗口 (默认 60 秒, 等待原生异步子任务回写) 后可安全释放. 判断使用真实活动而非仅 Hub 状态: worker 必须处于 idle, Pi RPC `get_state` 的 `isStreaming`/`isCompacting`/`pendingMessageCount` 必须全部可核实且空闲, 并监听非 Hub 发起的 agent 生命周期活动. 路由入口会话、未落盘 session、存在 UI owner、durable queue 有 queued/processing/failed/interrupted 项、审核记录处于 approved/revision_requested/executing、schedule 有额外运行活动、临近触发或状态不确定时一律保留.
- 释放与恢复复用 per-session 串行队列和实例身份校验; 关闭前在串行区内再次读取 `get_state` 并核对实例 ID, 仅优雅停止空闲 worker, 不中断 turn. 自动释放只移除 worker owner 和实例, 不清除微信 route、smart 默认目标或绑定; 与 `/stop` 主动关闭的语义保持区分. `/stop` 等显式关闭仍按原有生命周期处理.
- 空闲、定时任务结束和容量满载触发的自动回收都会检查本机 pi-subagents 异步任务. 排队中、运行中或刚结束仍在交接窗口内的任务会保护所属后台会话. 无法确认状态时暂停相关回收, 关闭前在会话串行区重新检查. 不影响手动 `/stop`.
- 后台容量上限同时约束新建(`/new`)与恢复(`resume`)后台会话; 满载时只尝试回收上述可安全释放实例, 不挤掉运行中、排队或用户正在使用的会话. 纯待审核不要求进程在线, 审核决定到达后再恢复. 无法回收时返回容量错误, 并通过通知服务发送有界去重告警.
- Gateway 启动/重启时只重新检查未来周期: 核查上次预唤醒/运行中的中断痕迹并发送 24 小时去重微信告警, 不重放执行结果不明的业务. 恢复残留实例时用 `processBirthId` 记录的启动时间核对操作系统进程启动时间: 明确是 PID 复用则只按已退出清理 registry; 无法探测或身份不明确时保守按存活处理并 fail-closed, 不会终止任何不明进程.
- 已知边界: 项目共享 schedule (非 `sessionOnly`) 不由 Hub 唤醒, 也不会为它保活会话; 若某个因 `sessionOnly` 被唤醒的会话在同一项目中由 Pi 原生调度器同时装载了共享 schedule, 仍遵循 Pi 原生共享调度行为. Hub 只支持默认 `.pi/subagents/schedules` 存储位置; 关机错过的 catchUp=none 重复任务按下一未来周期预唤醒, 过期单次任务不唤醒. 若同一会话有已过期的 latest 任务, 暂停自动拉起并告警, 由用户决定是否恢复. 已在线的原生计时器在休眠恢复后可能延迟执行, Hub 不能阻止 Pi 自行触发; 没有独立系统休眠事件钩子, 依赖恢复后的下轮扫描; Windows PID 启动时间探测依赖 PowerShell CIM, 探测失败时保守保留; `get_state` 缺少严格字段、history 损坏或 schedule 扫描不确定时一律不释放. 兼容性和实测范围见「开发与验证」.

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
| `/wx help` | 查看本机命令帮助 |

停止时, Gateway 先停止接收新微信消息, 再 drain 已入队 route 工作并等待正在处理的 Pi turn 收尾. `/wx stop` 在后台收尾期间提示"正在停止", 完成后再通知最终状态. `/wx restart` 会安全停止旧后台进程并启动新进程, 等待新服务就绪或报告失败; 它不会启动新旧并行 poller. 如果 daemon 非正常退出, durable queue 会保留未完成项; 这些项会在下次处理时被自动跳过并向微信回一条提示, 不会卡死后续消息. 需要重新执行时用 `/retry <message-id> --confirm`.

Windows 自动启动默认关闭; 开启后在当前用户登录 Windows 时使用已保存授权连接. 它不在 Windows 登录桌面前运行, 也不会在启动时弹出扫码窗口. 如果尚未完成微信授权或授权失效, 需要先在 Pi TUI 执行 `/wx login`. 非 Windows 平台执行 `/wx autostart on` 会被明确拒绝.

## 微信端命令

未知 slash command fail-closed, 不会任意透传 Pi 内置命令, 也不接受用户提供的 shell 或文件路径.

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
/watch [--all]
/status
/projects
/help
```

| 命令 | 是否改变状态 | 作用 |
|---|---|---|
| `/new` | 是 | 新建会话并绑定当前微信 route |
| `/sessions` | 否 | 一次列出 Hub 管理的全部匹配会话 |
| `/resume` | 是 | 把当前微信 route 切到目标会话 |
| `/last` | **否** | 只读回顾目标会话最近一轮对话 |
| `/stop` | 是 | 关闭目标会话的全部前后台实例; 忙碌时普通关闭被拒绝, 仅 `--force` 明确授权才中断后关闭 |
| `/abort` | 是 | 仅中断目标会话正在执行的任务并保留会话活跃 |
| `/retry` | 是 | 重新执行指定消息, 可能产生副作用 |
| `/router on|off|status` | 是/否 | 开启、关闭或查看智能路由模式 |
| `/renew` | **否** | 续命通知通道并补发积压通知, 不触发会话与模型 |
| `/watch` | 否 | 默认总览「打开着」的会话; `--all` 查看全部历史会话 |
| `/status` | 否 | 展示 Hub、当前会话与 UI 模式可用性 |
| `/projects` | 否 | 列出已登记项目 |
| `/help` | 否 | 查看命令帮助 |

`/new` 默认在后台创建会话, 也可显式使用 `/new --mode ui` 在新 Windows Terminal tab 中创建可见 UI 会话. `/sessions` 默认列出 Hub 管理的全部活跃前台和后台会话, 一次回复展示全部匹配会话, 以 **markdown 表格**展示索引、标题、模式与状态, 当前微信路由在标题后标记为 `（当前）`, 表格下方汇总涉及的项目. 标题优先显示 session name; 未命名时使用 Pi `/resume` 同样采用的首条用户文本, 最长 32 个 Unicode 字符, 超出以 `...` 省略. `/resume 3` 把微信 route 切换到索引为 `3` 的会话. 如果切换目标的 agent 已处于 idle, 回复会附带最近一次回复预览; 超过 3800 个 Unicode 字符时只显示结尾并提示完整内容仍在会话中. 如果 agent 正在运行, 只确认切换, 不发送旧回复. 索引在会话排序变化后保持不变, 不因列表重排而复用.

`/router on` 会创建或恢复名为“智能路由”的后台 session, 保存当前 direct 工作会话, 并把微信 route 切到路由 session. smart 模式下, `/new` 创建会话并把默认工作目标切到新会话, `/resume` 恢复或复用目标会话并切换默认工作目标, 微信入口仍保持在智能路由. `/stop` 关闭指定工作会话的全部前后台实例, `/abort` 只中断正在执行的任务; 两者无参数时 smart 模式作用于默认工作会话, direct 模式作用于当前绑定会话. `/router off` 会把微信 route 直接切回默认工作目标; 没有可用目标时会清空 route, 不会把普通消息留在路由 session.

`/watch` 默认只展示**打开着**的会话(registry 中仍有 worker 实例)以及异常或断连会话; `/watch --all` 展开全部历史会话. 表格列包含索引、**最后提问**、**标题 / 项目**、状态与相对活动时间. 无标题时只显示项目名. 路由会话的最后提问展示原始用户消息, 不展示内部路由提示.

`/watch` 只读本机 pi-subagents 的异步运行记录. 主会话空闲但仍有子代理运行时显示 `🟣 子代理运行中 ×4`, 总览按会话单独统计. 主会话也在运行时显示 `🟢 运行中 (+4)`, 只计入运行中. 工作流容器不重复计数, 异常等状态优先展示. 插件未安装或状态记录不可读时仍展示主会话状态.

之所以按「是否还有 worker 实例」而非「会话状态」筛选, 是因为大量历史会话长期处于空闲状态, 若按状态展示会让总览被上百个早已关闭的会话淹没. 失败类型直接从 Pi transcript 的 `stopReason` 与 `errorMessage` 读取, 可识别周/5 小时/月额度、TPM 限流、网络错误、鉴权错误与上游合规拦截; 如果上游错误提供重置时间, 会原样显示.

只有真正需要用户处理的失败才算异常: 用户主动中断(`aborted`)归为「已中断」, 默认与空闲会话一起收起; 超过 24 小时的失败视为历史记录, 不再占据异常列表. 这样早已结束的会话不会永久显示为错误. 当前 worker 的 `running` 状态可直接读取, 但 Hub 没有独立的 turn 定时心跳, 因此不臆测“卡住”状态. `/status` 额外输出 `可见 UI 模式`; 平台不支持或缺少 `wt.exe` 时显示 `不可用` 及具体原因.

## 接收微信附件

图片标识由 Gateway 在投递前生成. 修改 Gateway 代码后执行 `/wx restart`, 前台更新扩展用 `/reload`, 无需关闭会话. 排查图文拆分时查 `events.jsonl` 的 `wechat.inbound` 和 `wechat.dequeued`: 同一队列项的 `queueId` 相同, 可核对入站时间、合并结果和开始处理时间. 这里的入站时间是 Hub 收到消息的时间, 不是微信客户端发送时间.

Pi 终端里的新图文消息会显示 `📎 [微信图片 × 1]` 等标识. 在本机输入 `/wx attachments` 按时间和正文选择图片, 使用系统看图程序打开. 只读取当前会话分支保存的用户图片, 包括旧消息和本地粘贴图片, 不重新下载或调用模型. 预览临时副本在 5 分钟后或正常关闭会话时尝试清理. 历史图片以 Pi 保存的版本为准, 可能经过压缩. 普通文件、视频和语音不额外存档.

微信可能把同一次发送拆成多条消息. Hub 默认从首条入队起等待 1500ms, 将同一对话、同一会话绑定下相邻的 1 条文字和最多 3 张图片合并为一次请求. 支持图片先到、纯多图, 不拼接两段文字. 超过时间窗口、已有图文混排、非图片附件、命令和审核回复分开处理. 快速发送的无关文字与图片也可能被合并, 可以将 `runtime.imageMergeWindowMs` 设为 0 关闭, 或配置为 1-3000 毫秒.

- 直连模式直接交给绑定会话. 智能路由只向路由模型提供本条文字和附件类型, 不提供下载地址、原始文件名、转写或附件内容. 确认工作会话后才下载.
- 智能路由下可以直接说目标会话和任务. 如果没有明确的 #会话索引, 模型选好目标后仍需回复序号或 #索引确认. 待选记录在本地私有文件中暂存附件引用, 10 分钟失效, 完成或过期后的下一次更新清除. 请勿把附件和管理命令、审核决定混发.

在微信端用 `/new` 或 `/resume` 选中一个 Pi 会话，然后发送图片、语音、普通文件或视频。可以发送纯附件，也可以附带文字。后台 RPC 会话和已接入的 Pi TUI 都支持；微信回复仍为文本。

| 类型 | Pi 如何接收 |
|---|---|
| 图片 | 以图片输入交给视觉模型，支持 JPEG、PNG、GIF 和 WebP。文字模型无法看图；同条消息里可用的其他附件仍可处理。 |
| 语音 | 优先使用微信返回的转写；有可下载的音频时也提供本轮可读取的临时路径。Hub 不自行转写或转换音频。 |
| 普通文件、视频 | 下载到私有临时目录，并交给 Pi 按需读取。能理解的内容取决于模型和当前会话可用工具。Hub 不自动执行附件、解包或转码。 |

- 每条最多 4 个附件，其中最多 3 张图；图片单张最多 8 MiB、合计最多 10 MiB；其他附件单个最多 16 MiB，整条合计最多 32 MiB。下载失败的附件不会阻塞同条消息里有效的附件或后续消息。
- 只从微信 CDN 下载。临时文件仅在本轮有效；后续轮次需要读取原文件时请重发。Pi 仍可能把图片、语音转写和工具读到的内容保存到会话记录，并发送给模型服务商。
- 如果升级前 Gateway 已运行，执行 `/wx restart`，并重开或重新加载已打开的 Pi TUI。保留原配置时不用重新扫码。

接入参考：[腾讯微信后端 API 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md#cdn-媒体流程)。

## 通知入口: 从其他程序推送微信通知

其他 Pi 会话、脚本、CI 或任意程序可以把通知直接发到你的微信, **不经过会话队列、不触发模型、不耗 token**。

**Pi 会话内 (推荐)**: 安装本包后, 每个会话自动获得 `wx_notify` 工具, agent 识别到"微信通知我"等意图时会直接调用, 无需任何配置:

```text
你: "构建完微信通知我"
agent: (调用 wx_notify 工具) → 你的微信收到通知
```

**任意程序/脚本**: 用零依赖 CLI:

```bash
node "<包目录>/scripts/wx-notify.mjs" "构建完成" "beacon 项目编译通过, 耗时 2 分钟"
node "<包目录>/scripts/wx-notify.mjs" "CI 失败" "main 分支测试挂了" --source github-actions
```

成功时退出码 0; Hub 未启动、通道过期或被限流时返回非 0 并说明原因。

工作原理:

- CLI 通过本机 named pipe (Windows) / unix socket 连接 Hub daemon, 用 `notify-shared.key` 的 HMAC proof 鉴权, 不监听 TCP。
- Hub 复用你最近一条微信消息携带的 `context_token` 直接发送。
- 每条通知末尾都带「请勿直接回复」提示; 通知与会话完全隔离。

**24 小时窗口限制 (微信平台规则)**: 你超过 24 小时没和 Bot 聊过天, Bot 就无法主动发消息。Hub 的应对:

1. 距过期不足 4 小时时, Bot 会主动提醒你回复 `/renew` 续命 (每个周期最多一次)。
2. 过期后的通知默认**积压**在本地 (`notification.overflowPolicy: "queue"`), 你续命后自动补发; 超过 10 条合并为摘要, 单轮最多补 10 条, 避免触发微信风控。
3. 改为 `"drop"` 则过期通知直接拒绝, CLI 返回明确错误, 由调用方自行处理。

`/renew` 在微信端零副作用: 不进队列、不触发 Pi turn、不耗 token, 只续命并补发积压。

## 智能路由与通用审核

智能路由下, Hub 先识别管理指令和审核回复. 其他消息由路由会话通过只读工具查询, 用受控决策工具提交意图, Hub 校验后执行. 即使用户说出了会话名称, 也先由路由 AI 结合项目、名称和近期上下文判断目标. AI 同时决定目标和最终正文, 用 `router_dispatch(sessionId, message)` 提交分派; 会话管理使用 `router_list_projects` 查询已授权项目, 用 `router_create_session`、`router_resume_session`、`router_stop_session`、`router_abort_session` 提交创建、恢复、关闭和中断决策. Hub 校验轮次、目标、项目授权、忙碌状态和正文, 按决策原样投递, 不按规则剪切. 仅目标待确认时暂存 AI 正文, 选择后不重新生成. 无有效决策则澄清, 不直接投给默认会话. 路由会话的普通交互保留原有工具, 只有微信决策轮次限制业务工具和写操作.

会话生命周期决策的边界:

- `router_list_projects` 只返回已登记且仍在 `allowedProjectRoots` 内的项目 alias 与显示名称, 不返回本地路径.
- `router_create_session(project, name?, mode?, task?)` 默认创建后台会话; 只有用户明确要求前台/可见/UI 时才传 `mode=ui`. 项目不明确时必须先询问用户, 不接受任意路径, 也不会静默回退到默认项目. `task` 是新会话实际收到的任务正文, 不发送“创建会话”命令原文. 创建成功后切换 smart 默认工作目标, 微信入口不变.
- `router_resume_session(sessionId, task?)` 优先复用活跃实例, 离线时按保存的前台或后台模式恢复, 前台不可用时不自动降级; 可附带任务正文并切换默认工作目标, 微信入口不变.
- `router_stop_session(sessionId, force?)` 与 `/stop [索引或名称]` 关闭指定工作会话的全部前后台实例, 不触发前台退出后的后台接管; 复核无活跃实例后清理对应默认目标与失效 route 绑定, 已落盘会话仍可恢复, 无 transcript 的空会话明确提示不能恢复. 任一实例正在执行任务时拒绝普通关闭; 只有用户明确说强制关闭/强制停止或命令带 `--force` 才允许中断后关闭, Hub 不会仅凭 AI 的 `force` 参数放行.
- `router_abort_session(sessionId?)` 与 `/abort [索引或名称]` 仅中断正在执行的任务并保留会话活跃, 无任务时明确告知. smart 模式无参数目标是默认工作会话, direct 模式是当前绑定会话. 不能关闭或中断智能路由入口自身.
- `/abort` 与 `/stop` 作为优先控制命令在当前长任务等待期间立即处理, 不会排在业务回复之后造成死锁; 仍复用持久 messageId 去重, 其他普通消息保持原有 FIFO 顺序.

关闭智能路由后, 微信 route 直接绑定保存的默认工作目标. smart 模式中的会话创建、恢复和切换只修改默认工作目标, 不会把微信入口切离路由 session; 关闭工作会话会清理指向它的默认目标和失效绑定.

所有 Pi session 都可以调用通用审核工具:

- `review_request`: 创建待审核版本并通知微信.
- `review_update`: 更新内容并递增版本.
- `review_list` / `review_get`: 查询审核状态.
- `review_decide`: 处理明确的通过、修改、取消或拒绝决定.

审核记录保存在 Hub manager 目录的 `reviews.json`. 用户不需要输入内部审核 ID; 微信只有一条待审核内容时, `通过`、`修改: ...`、`取消` 即可. 多条记录时请用完整标题或序号, 例如 `通过 日报` 或 `修改 2: 补充测试结果`. 审核通过后, Hub 按记录保存的 continuation 恢复来源 Pi session.

日报和周报可以直接复用 Pi 原生 scheduled runs: 定时任务绑定指定的日报或周报 session, session 读取对应 skill 生成正文后调用 `review_request`. Hub 只负责保存审核、微信交互和审核后的续接, 不另建 cron 调度器.

### 智能路由的真实使用示例与默认继承

开启 `/router on` 后, 微信入口固定进入路由会话. 常见输入与实际行为:

| 你发送 | Hub 行为 |
|---|---|
| `继续排查短链问题` | 路由会话提交 #12 的内部会话 ID 后, Hub 把路由 AI 确定的正文投给 #12, 只投一次 |
| `交给 #12 处理这个问题` | 路由 AI 提交目标和正文, 目标与明确索引冲突时不投递 |
| `刚才搞路由的那个, 提交一下` | AI 判断任务, 工作会话只收到“提交一下” |
| `短链免登那个任务。回复ok吧。` | AI 选择短链免登会话, 发送 `ok`, 不转述为工单回复任务 |
| `短链排查和短链分析这两个会话帮我处理` | 名称歧义时回复候选, 只保留最近一次有效澄清; 回 `1` 或 `#12` 后投**原始问题**, 不把回复字面量当任务 |
| `查看默认目标` / `把默认目标设为 #12` | 确定性管理, 不调用模型; 只有唯一命中才修改默认目标 |
| `默认目标的配置是什么意思` | 普通业务问题, 不被默认管理命令拦截, 由路由 AI 判断目标 |
| `创建一个前台会话, 探索一下微信会话记录查询` | AI 确认授权项目后创建可见 UI 会话, 新会话只收到“探索一下微信会话记录查询”, 默认目标切到新会话, 微信入口不变 |
| `恢复短链那个会话, 继续排查` | AI 用 `router_resume_session` 恢复历史会话并投递“继续排查”, 不重复创建 |
| `关闭 #12` | 若 #12 正在执行任务则拒绝普通关闭; 只有“强制关闭 #12”才允许中断后关闭, 并清理默认目标与失效绑定 |
| `中断当前任务` | AI 用 `router_abort_session` 只中断默认工作会话的运行任务, 会话保持活跃 |

路由 AI 可用 `router_list_sessions(includeRecent=true)` 核对简称或模糊指代. 默认查询全部活跃会话, 除路由入口自身外均可提供摘录, 不按排名截断. 非活跃历史会话每轮最多读取 4 个. 同时最多读取 4 个文件, 每个只读文件末尾 256 KiB, 取最近最多 3 条用户首行摘录(每条最多 80 字符), 最多附上其中 2 条对应的助手最终回复(首尾摘录, 每条最多 120 字符). 摘录会进入路由模型请求, 仅作消歧线索, 不包含思考块、工具结果或中断回复. 敏感关键词过滤不能保证识别所有隐私信息.

默认工作目标持久保存, 供 AI 处理连续对话时参考. smart 模式下 `/resume`、`/new` 只切换或设置默认目标, 不会把微信入口切离路由会话; 关闭智能路由后 route 直接使用保存的默认目标. 原文中的 `#N` 只对当前消息生效, 不修改默认目标. `#1` 不会匹配候选 `#12`; 带新任务正文的 `#12` 作为新任务投递, 不当成历史澄清选择. 目标 owner 正在运行时, Hub 有界等待其空闲后再投递一次, 不会在忙时抢先提交或重复 prompt; 超时则明确告知未派发.

### 上下文预算与业务不重发

微信路由决策使用独立的固定系统提示词和受控路由工具集(状态/会话/项目查询、审核只读、分派、澄清、创建/恢复/关闭/中断会话), 保留 `routing.systemPrompt` 追加规则. 轮次 ID 仅用于本地身份及回执校验, 在请求模型前从信封首行移除, 不删除 Pi 原始历史. 当前消息放在摘要之后. 直接在 Pi 中聊天不启用这项裁剪.

Hub 确认接收分派或澄清后, 决策工具返回 Pi 原生终止标记, 通常省去一次确认推理. 并行工具批次只有全部结果允许终止时才会停止. 只读查询仍继续生成回答. 固定提示词有利于前缀复用, 不保证供应商跨轮缓存命中.

路由轮次只注入有界摘要, 由 `routing.context.recentTurns`(默认 5)和 `routing.context.maxHistoryTokens`(默认 2000)控制; 过期的澄清与待选不再参与匹配. 同一微信会话最近最多 5 轮可附带问题和回复摘录(分别最多 80 和 120 字符), 过滤常见敏感关键词, 不包含工具结果. 摘录随路由状态保存在本机, 按最新优先纳入预算. 追问上次 Hub 查询时, 优先根据微信对话重新查询, 不把其他工作会话的内容当作微信上一轮.

每条入站消息按 `messageId` 在 durable queue 中幂等去重, 处理完成或失败后不自动重投:

- 在去重窗口内, 同一 messageId 重放不会再投递. 用户主动重发相同文字会生成新 ID, 属于新的请求.
- 目标不存在(404)、模型失败或结果不确定时, 只给一次脱敏失败说明, 不自动改投其他目标, 也不重投原文
- `/retry <message-id> --confirm` 仅用于可恢复的队列项, 不能绕过已登记的路由投递记录. 结果未知时请先核对目标会话.
- 仅路由模型在尚未提交业务决策时可用兜底模型重试一次. 业务会话失败时可恢复原模型, 不自动重发原文.

### 模型选择与故障处理

路由会话默认沿用 Pi 模型, 不改全局设置. 可选 `routing.model` 含 `provider` 和 `id`, 只用于路由会话首次配置与恢复默认. 每个工作会话独立保存模型和兜底, 不继承路由会话的切换.

- 发 "路由现在用的什么模型?" 或 "有哪些模型可以用" 查看当前模型和目录.
- 发 "路由模型换成 HY4 Flash"、"日报会话换成免费的混元"、"把 #12 换成 DeepSeek" 或 "当前工作会话切回上一个模型". 目标不明请补充 #索引. 多个模型匹配时在 5 分钟内回序号选择. "免费" 只按目录标识筛选, 不代表实际计费承诺.
- 指令不依赖路由推理. 模型不可用时也可发 `/router model list`, 再发 `/router model 2`. `/router model` 查状态, `/router model previous` 切回上一个, `/router model default` 恢复配置或初始模型.
- 切换先由 Pi 回读核实, 首次真实应答才验证推理可用性. 不向工作会话发送探测消息. 路由上下文只带本轮信封和工具链, 历史摘要用 UTF-8 字节数保守限制, 预算不含系统提示词和工具定义, 不删除原始 Pi 会话记录.

### 审核使用与限制

仅 smart 模式: 微信入口按收发时间记录用户消息、实际发出的回复、通知与审核版本. 路由最多参考最近 10 条摘录, 另附最新可见待审稿的有限正文与其他待审标题. 审核正文只作参考, 不授予任何操作权限. 未发出的积压项、仅有标题的积压汇总或发送失败均不视为已通知. 在线升级前缺少送达记录的旧单须由来源会话重新通知新版本, 不自动批准或转发.

可直接回复“第二项去掉, 进度改成开发中”. 路由用 `router_review_decide` 提交意图, Hub 按原消息、同一入口、审核版本与入队时间复核, 原始意见仅续接审核来源. 意图不清、话题变化或存在多个候选时请指明完整审核标题. 待审期间如需操作其他会话, 请明确写出 #索引 或点名工作会话; 模型猜测的目标不能单独触发业务写入. direct 模式不注入上述上下文, 仍按下方固定格式处理审核, 其他消息直达绑定会话.

审核回复进入同一 durable queue 并按 `messageId` 去重, 重放旧“通过”不会误批下一单. 审核记录带版本号 `vN`; 认领时复核版本, 审核内容在消息排队期间变化时会拒绝旧回复. 纯文本回复不携带版本号, 请以最新通知为准. 多条待审核时必须写明标题或序号, 模糊批准不会执行. 歧义或没有待审核内容的回复只返回受控说明, 不会转交业务会话; 其他业务文本交由正常路由流程处理, 不被审核逻辑截断.

`review_decide` 在 store 写锁内原子比对 pending 与版本并落盘, 并发决定只有一个生效, 来源会话续接最多派发一次. 续接失败或结果不确定只记录脱敏原因, 不自动重投、不自动恢复副作用; 审核记录不设置自动过期后重新执行, 需要重做时由来源会话显式发起新请求.

## 在微信端找回上下文

从 PC TUI 切换到手机微信时, 往往不知道会话进行到哪里了. 补一条消息又可能让 agent 白跑一轮, 因此 `/last` 提供纯只读的上下文回顾:

```text
/last              查看当前微信路由会话的最近一轮对话
/last 3            查看索引为 3 的会话最近一轮对话
/last "调查错误"   按唯一会话名称查看
```

### 输出内容

```text
会话 #3 修复登录态失效 · 项目展示名
最后活动：10-29 14:04 · 后台

最近一轮对话
你：
<最近一条 user 提问, 最多 1200 字符, 保留开头>
AI：
<最近一条 assistant 回复, 最多 3800 字符, 保留结尾>

发送 /resume 3 可切换到此会话。
```

- 带选择器时未复现有会内固定尾行改为提示 `发送 /resume <索引> 可切换到此会话`; 无选择器时提示 `发送任意内容可继续对话`
- 提问超过 1200 个 Unicode 字符时截断并附 `[提问较长, 已截断。]`, 保留开头以便判断问了什么
- 回复超过 3800 个 Unicode 字符时截断, 标题标为 `AI（末段节选）` 并附 `[回复较长, 以上为结尾 3800 字; 完整内容仍保留在会话记录中。]`, 保留结尾以便看到结论与下一步
- 整条回复连同 header 受 **单条消息 2000 字上限**约束 (见下方“单条消息长度限制”)
- 工具输出与 thinking 推理 **不会** 进入摘要, 只展示用户提问与最终回复
- 会话正在运行时, 在 header 与正文之间插入 `⚠️ 该会话正在运行, 以下为目前已落盘的内容。`, 避免把中间步骤误读为最终结论
- assistant 尚未产生回复时显式输出 `AI：尚未产生回复。`

### 微信 markdown 渲染能力

2026-11-11 对真实微信客户端 (手机 + PC) 实测, 微信会按 markdown 渲染回复:

| 语法 | 手机 | PC | 说明 |
|---|---|---|---|
| 表格 | 支持 | 支持 | 带边框与列对齐, 无需横向滚动 |
| 无序/有序列表 | 支持 | 支持 | 块级元素, 每项独占一行 |
| 加粗 / 行内代码 | 支持 | 支持 | 行内代码渲染为灰底 |
| 分隔线 `---` | 支持 | 支持 | 渲染为横线 |
| 引用块 `>` | 保留换行 | **换行被吞** | 两端不一致, 避免使用 |
| 单换行 | **渲染为空格** | **渲染为空格** | 必须用空行或块级元素才能换行 |

关键约束: **单个 `\n` 会被当作空格合并进同一段落**。因此多行内容必须依赖空行分隔或块级元素 (列表项、表格行)。由于引用块在两端行为不一致, Hub 内部拼装的回复只用表格与列表。

### 单条消息长度限制

发往微信的回复必须满足两个约束, 均由 2026-11-11 对真实 iLink 服务端的实测得出:

| 约束 | 实测结果 |
|---|---|
| `item_list` 只能有 1 个 `text_item` | 2 个 item 时即使总长仅 30 字也返回 `ret=-2 prepare failed` |
| 请求体 UTF-8 字节数 ≤ 约 16800 | 16791 字节成功, 16926 字节返回 `ret=-2` |

实测数据 (中文正文, 单个 `text_item`):

```text
3100 汉字  JSON  9723 字节  ->  OK
4550 汉字  JSON 14073 字节  ->  OK
5275 汉字  JSON 16248 字节  ->  OK
5456 汉字  JSON 16791 字节  ->  OK   <- 实测成功上限
5501 汉字  JSON 16926 字节  ->  FAIL ret=-2
5637 汉字  JSON 17334 字节  ->  FAIL ret=-2
```

注意限制的是 **UTF-8 字节数而非字符数**: 一个汉字占 3 字节, ASCII 占 1 字节, 所以同一字节预算下中文能装的字数显著少于英文。

历史上 `sendText` 曾按 2000 **字符**切分为多个 `text_item`, 与上述两条约束直接冲突。由于此前没有任何回复超过 2000 字, 该切分分支从未执行, 直到放大 `/last` 摘要长度才首次触发 `api_error` 投递失败。

当前防护:

- `IlinkApiClient.sendText` 不再拆分正文, 始终只发 1 个 `text_item`, 并在发送前用真实 body 字节数校验, 越界则报 `message_too_long`
- `command-router.ts` 中 `MAX_SINGLE_MESSAGE_BYTES = 15000` 作为发往微信前的最后一道保险, 按 UTF-8 字节精确截断并附 `[回复过长, 已截断。]`
- `/last` 与 `/resume` 的文本上限按最坏情况字节预算取值, 保证连同 header 后仍低于上限
- 回归测试同时断言 router 层字节预算与 client 层单 `text_item` 约束

### 无记录与未绑定会话

| 场景 | 回复 |
|---|---|
| 当前 route 未绑定会话且未传选择器 | `当前微信路由没有绑定会话。使用 /sessions 查看列表, 或 /last <索引> 查看指定会话。` |
| 会话状态为 `pending` 且无任何 transcript | `该会话尚未写入任何对话记录。` |
| transcript 存在但读取失败 | `未能读取该会话的对话记录。` |

### 无副作用保证

`/last` 的读取策略是按需增窗, 不是固定只读末尾:

```text
初始读末尾 256 KB
  ↓ 窗口内已找到完整一轮 (user + assistant)
  ↓ 否则倍数扩大窗口重试
上限 8 MB
  ↓ 仍不命中(单条消息超大)
流式全文件扫描兜底, 保证结果正确
```

无论走哪条路径, `/last` 都不改变 route 绑定、不写入 transcript、不调用模型、不产生 durable queue 项, 因此无副作用且无额外 token 消耗. 尾部首行可能是半行, 总是丢弃以避免解析到截断的 JSON. 看完后可直接发送新指令, 或用 `/resume <索引>` 切换过去继续工作.

Pi TUI 的内置 `/resume` 始终由 Pi 自己处理, Hub extension 不再注册取消切换的钩子. 若恢复的 session 位于授权根内, bridge 会在切换后登记该 Pi runtime, 并按 route 规则连接微信; 未登记或授权范围外的 session 仍可由 Pi 本机恢复, 只是不会接入 Hub.

## 独立定时任务

可在 Hub 私有数据目录配置单次、每日或每周任务. 到点新建独立后台会话, 不切换微信当前会话. 微信发送 `/task list` 查看任务, `/task run <任务ID>` 单独运行一次, 不影响定时计划. 默认不启用, 详见[独立任务配置与恢复](docs/decisions/independent-tasks.md).

## 配置

默认配置位置:

```text
%USERPROFILE%\.pi\agent\wechat-session-manager.json
```

如果设置了 `PI_CODING_AGENT_DIR`, 配置保存在该目录下的 `wechat-session-manager.json`. 首次在 Pi TUI 执行 `/wx start` 时, Hub 会自动创建缺省配置并初始化当前 session 的授权根和项目记录. `allowedProjectRoots` 是安全边界, 一个根目录覆盖其子目录. 授权范围内的当前 Pi session 会按 cwd 文件夹名自动登记, 不需要逐个添加项目 alias, 也不会扫描其他目录或 Pi session 文件. 后续授权新工作区时, 可在本机 TUI 执行 `/wx roots add-current` 或 `/wx roots add <绝对路径>`. 示例:

```json
{
  "schemaVersion": 1,
  "autoStartOnWindowsLogon": false,
  "allowedProjectRoots": [],
  "projects": {},
  "wechat": {
    "authorizedUserId": ""
  },
  "notification": {
    "overflowPolicy": "queue"
  },
  "runtime": {
    "heartbeatIntervalMs": 5000,
    "staleAfterMs": 20000,
    "maxBackgroundWorkers": 4,
    "maxQueuePerSession": 20,
    "scheduleWakeLeadMs": 120000,
    "imageMergeWindowMs": 1500,
    "backgroundIdleReleaseMs": 1800000
  },
  "routing": {
    "mode": "direct",
    "routerSessionName": "智能路由",
    "routerProject": "demo",
    "context": { "recentTurns": 5, "maxHistoryTokens": 2000 }
  }
}
```

`notification.overflowPolicy` 控制通知通道 token 过期后的处理策略: `queue` 为积压待续命后补发 (默认), `drop` 为直接拒绝并返回错误。`runtime` 中 `scheduleWakeLeadMs` 为定时预唤醒提前量 (默认 120000 毫秒, 正整数), `backgroundIdleReleaseMs` 为普通后台空闲自动释放阈值 (默认 1800000 毫秒, 正整数); `maxBackgroundWorkers` 同时用于新建与恢复后台 worker. `routing.mode` 为 `direct` 或 `smart`; `routing.routerSessionName` 指定智能路由 session 名称, `routing.routerProject` 可指定其项目 alias. `routing.context` 控制路由轮次注入的有界摘要: `recentTurns` 默认 5 条, `maxHistoryTokens` 默认 2000. 详见「通知入口」与「上下文预算与业务不重发」章节.

缺省字段会使用安全默认值. 历史配置中的 `defaultMode` 字段为兼容旧配置保留, 不决定微信端 `/new` 的运行模式; `/new` 默认创建后台会话, 也可通过 `--mode ui` 显式创建可见 UI 会话. `wechat.credentialFile` 固定指向 manager 数据目录中的 `credentials.json`; reader 拒绝目录外路径、符号链接、未知 schema 或授权用户不匹配. QR 凭证只在文件不存在时 create-only 写入, 不读取或覆盖其他应用数据.

Windows 首次创建空 manager 目录时会关闭继承 ACL, 仅授权当前用户、SYSTEM 和 Administrators; 已有非空目录不会自动修改权限, 登录和启动时会验证目录树. POSIX 要求 manager 目录和凭证文件无 group/other 权限, 且父目录不能被 group/other 写入. 权限无法验证时 fail-closed.

## 安全与运行边界

- Pi session JSONL 是对话历史事实源; Gateway 不直接编辑 transcript.
- Gateway 通过 `manager.lock` 保证单实例. control IPC 使用当前 lease token 完成 HMAC challenge, UI attach 使用 manager 目录 ACL 保护的稳定随机 key; 在线状态由活跃 IPC 校验, 不依赖过期 `gateway.json`.
- route 绑定、会话索引和 worker owner 持久保存; session 恢复前重新验证项目路径是否仍位于 `allowedProjectRoots`.
- 审计事件不记录消息正文、模型输出或凭证。私有队列在处理或保留供重试时保存原消息、`replyContext` 和附件引用，不保存附件字节；完成后压缩移除 payload，并保留最近 1000 个 messageId 的 SHA-256 摘要用于去重。
- 智能路由使用独立 system prompt 和 `session_before_compact` 摘要; 路由模式、默认目标和审核记录由 Hub 结构化持久化, 不依赖模型记忆.
- Gateway control IPC 的 extension 请求仍使用 lease HMAC 认证, 仅允许本机受控的路由和审核操作.
- 通知入口使用 manager 目录 ACL 保护的 `notify-shared.key` HMAC 鉴权, 不监听 TCP; 通知积压仅存内存, 不落盘; 详见 ADR 0002.
- iLink `sendtyping` 仅提供 best-effort "正在输入"提示. Pi turn settled 后 Hub 发送一条完整最终回复, 不做 token 级微信流式回传.
- 关闭服务后不会自动登录或生成 QR. 自动启动仅由 `autoStartOnWindowsLogon` 和当前用户登录启动项控制.
- 可见 UI 模式在执行前校验平台和 `wt.exe`, 校验不通过即阻塞, 不产生半启动进程.
- 自动释放与定时预唤醒只作用于已授权项目和 registry 登记的真实会话文件, 不编辑 schedule/session 文件, 不终止任意进程; 无法确认空闲、任务完成或实例身份时一律保留.
- 定时唤醒与中断告警只发送脱敏后的项目 alias、schedule 摘要、状态与原因, 不包含会话正文、凭证或任意文件路径; 告警去重状态保存在 manager 目录的 `lifecycle-state.json` (仅当前 Gateway lease 可写).

## 常见问题

**Q: 非 Windows 系统能用吗?**
能装能用后台模式, 但不能创建可见 UI 会话. `/new` 用默认后台模式正常; `/new --mode ui`、`/wx autostart on` 会返回"仅支持 Windows"并拒绝执行.

**Q: 提示"未找到 Windows Terminal (wt.exe)"怎么办?**
从 Microsoft Store 安装 Windows Terminal, 或确认 `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe` 存在且在 PATH 中. 安装后不必重启 daemon, 直接重试即可(失败结果不缓存). 也可一直使用后台模式, 不依赖 `wt.exe`.

> Windows Terminal 常以 App Execution Alias 形式存在. 该目录权限受限, 对它执行 `Test-Path` / `existsSync` 会返回 false, 因此探测逻辑不依赖文件存在性, 而以 `where.exe` 解析结果与路径归属为准.

**Q: 扫码后 `/wx start` 报需要重新授权?**
凭证文件只在不存在时 create-only 写入, 不会覆盖. 若授权失效, 重新执行 `/wx login` 覆盖 Hub 自己的凭证文件即可.

**Q: 微信消息一直没回复?**
先 `/wx status` 看当前终端接入状态与未完成消息数. 单条消息处理或回复投递失败时, 该消息会被自动跳过, 微信会收到一条包含消息 ID 的提示, 后续消息不受影响; 需要重新执行时用 `/retry <message-id> --confirm`, 该操作可能产生副作用.

**Q: 为什么 `/sessions` 看不到我在别的目录开的会话?**
Hub 只管理 `allowedProjectRoots` 内的会话, 且不扫描本机其他 session 文件. 用 `/wx roots add <绝对路径>` 授权该目录后重新打开会话即可接入.

**Q: 安装时 npm 拉依赖失败?**
`pi install git:` 与 `npm install` 需要访问 npm registry. 可配置 npm 镜像, 或在 `settings.json` 中用 `npmCommand` 指定包装命令(如 `mise`、`asdf`).

**Q: `/last` 和 `/resume` 区别?**
`/last` 纯只读, 看完不动 route, 适合先确认上下文再决定下一步; `/resume` 会真实切换当前微信 route 并可能重启 Pi worker. 两者都支持索引和唯一名称选择器.

**Q: 升级后行为异常?**
执行 `pi update --all` 拉齐 Pi 与包版本, 然后 `/wx restart`. 版本兼容范围见 `package.json` 的 `piCompatibility`.

**Q: 二次开发后我的修改需要公开吗?**
本仓库使用 AGPL-3.0-or-later. 分发修改后的版本, 或将其作为网络服务提供给他人在线使用, 都需要以同等许可开放对应源码. 详见下方许可证章节.

## 开发与验证

**会话状态约定**: 微信命令和智能路由工具统一使用 `readSessionActivity`. `active` 只表示在线, 执行状态看 `runtimeState`. 新增状态时同步检查 `/watch`、`/sessions`、`/status`、`router_list_sessions`、`router_status` 和后台回收保护, 不用展示状态替代回收前的安全复核.

```bash
npm install
npm run typecheck
npm test
npm run test:pi-runtime
```

当前自动化测试覆盖配置/索引迁移、Gateway IPC 和 detached daemon 启动失败保护、Windows 登录任务参数、前后台 session handoff、durable queue、iLink fake transport、typing indicator、凭证隔离、UI 模式平台阻塞、worker 生命周期, 以及定时预唤醒/同周期关闭抑制/并发回滚/重启核查去重/空闲自动释放/容量回收/PID 复用恢复的正反与边界回归. `npm test` 使用 fake Pi/iLink 和隔离临时目录, 不访问真实微信服务、不启动真实 Windows Terminal, 也不调用模型或真实定时任务. 条件 ACL 集成测试默认跳过, 可单独启用:

```bash
PI_WECHAT_VERIFY_WINDOWS_ACL=1 node --experimental-transform-types --test --test-name-pattern="Windows manager ACL integration" tests/credential-store.test.ts
```

Pi RPC smoke 使用隔离配置检查扩展命令注册, 不访问真实账号凭证. 版本兼容范围和 CI 矩阵见 `package.json` 的 `piCompatibility` 与 `.github/workflows/pi-compat.yml`. 独立隔离验证: Pi 0.85.1 与 1.10.0 均能恢复会话、读取真实 `get_state` 并释放空闲实例. 原生定时触发使用 Pi 1.10.0 + pi-subagents 0.90.0 验证; 仓库内的旧 Pi 0.85.1 加载该插件缺少 `toToolDeclaration`, 不能用这一组合执行定时任务. 系统睡眠、断电和实际 PID 复用未做破坏性实测.

设计背景见 `docs/implementation-spec.md` 与 `docs/decisions/`.

## 许可证

本项目以 [GNU Affero General Public License v3.0 or later](LICENSE) 发布, SPDX 标识为 `AGPL-3.0-or-later`.

选择 AGPL 而非宽松许可, 是为了保证基于本项目的二次开发也持续开源:

- 修改并分发本项目或其衍生作品, 必须公开对应源码
- 将修改后的版本作为网络服务提供给他人使用, 同样必须提供源码
- 必须保留版权声明与许可证, 并用相同许可证发布衍生作品

若你的组织无法接受 AGPL 的传染性条款, 需要单独的商业授权, 请通过仓库 Issue 联系维护者.

## Link

[linuxdo](https://linux.do)
