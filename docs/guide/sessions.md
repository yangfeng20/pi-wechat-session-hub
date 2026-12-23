# 会话与后台运行

[返回首页](../../README.md) · [场景示例](examples.md)

## 什么时候会回收后台实例?

普通后台会话默认空闲 30 分钟后进入回收检查. 独立任务成功结束一轮后, 空闲满 10 秒即可进入检查. 满载时优先检查已完成的独立任务, 不会因为缺少容量就强制结束正在执行的工作. 回收释放的是后台进程, 不删除历史.

- 只看进度: `/watch` 查运行状态, `/last 12` 核对结果.
- 接着做: `/sessions --state saved` 查找已保存会话, `/resume 12` 恢复它.
- 定时任务要从干净上下文开始: 选择[独立任务](../decisions/independent-tasks.md). 需要沿用指定历史会话时, 再考虑下方的 Pi 原生计划.

## 架构与会话行为

以一条发给工作会话的普通文字消息为例. Hub 先确认目标会话, 再从已接入的前后台实例中选择一个执行. 图中的两条执行路径是二选一, 不是同时投递.

```mermaid
flowchart TD
    accTitle: 普通微信消息如何进入 Pi 会话
    W(["微信消息"]) -->|iLink| G["Gateway 授权与去重"]
    G --> Q["持久化消息队列"]
    Q --> D{"当前模式"}
    D -->|直连| A["读取绑定会话"]
    D -->|智能| B["选择目标, 按需确认"]
    A --> C["核验目标并选择实例"]
    B --> C
    C -->|IPC| T["前台 Pi 终端"]
    C -->|RPC| P["后台 Pi 进程"]
    T --> S[("Pi 会话历史")]
    P --> S
```

同一会话的历史由 Pi 管理, 不依附于某个终端窗口. [智能路由如何确认目标](router.md) · [查看最近一轮对话](history.md)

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
- 已知边界: 项目共享 schedule (非 `sessionOnly`) 不由 Hub 唤醒, 也不会为它保活会话; 若某个因 `sessionOnly` 被唤醒的会话在同一项目中由 Pi 原生调度器同时装载了共享 schedule, 仍遵循 Pi 原生共享调度行为. Hub 只支持默认 `.pi/subagents/schedules` 存储位置; 关机错过的 catchUp=none 重复任务按下一未来周期预唤醒, 过期单次任务不唤醒. 若同一会话有已过期的 latest 任务, 暂停自动拉起并告警, 由用户决定是否恢复. 已在线的原生计时器在休眠恢复后可能延迟执行, Hub 不能阻止 Pi 自行触发; 没有独立系统休眠事件钩子, 依赖恢复后的下轮扫描; Windows PID 启动时间探测依赖 PowerShell CIM, 探测失败时保守保留; `get_state` 缺少严格字段、history 损坏或 schedule 扫描不确定时一律不释放. 兼容性和实测范围见[开发与验证](troubleshooting.md#开发与验证).
